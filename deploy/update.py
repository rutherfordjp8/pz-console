#!/usr/bin/python3
"""Build and activate a commit from the operator-configured public GitHub branch."""
import argparse
from datetime import datetime, timezone
import fcntl
import json
import os
from pathlib import Path, PurePosixPath
import pwd
import re
import shutil
import subprocess
import sys
import tarfile
import tempfile
import time
from uuid import uuid4

CONFIG = Path('/etc/pz-console/update.json')
STATE = Path('/var/lib/pz-console-update')
INSTALL = Path('/opt/pz-console')
APP = INSTALL / 'app'
RELEASES = INSTALL / 'releases'
BUILD_USER = 'pz-console-build'
SHA = re.compile(r'[a-f0-9]{40}')
REPOSITORY = re.compile(r'[A-Za-z0-9][A-Za-z0-9-]{0,38}/[A-Za-z0-9_.-]{1,100}')
BRANCH = re.compile(r'[A-Za-z0-9][A-Za-z0-9._/-]{0,79}')


def source_settings(repository, branch):
    if not isinstance(repository, str) or not REPOSITORY.fullmatch(repository) or repository.split('/')[-1] in ('.', '..'):
        raise ValueError('Use a GitHub repository in OWNER/REPO format')
    if not isinstance(branch, str) or not BRANCH.fullmatch(branch) or '..' in branch or any(
        part.startswith('.') or part.endswith(('.', '.lock')) or not part for part in branch.split('/')
    ):
        raise ValueError('Invalid deployment branch')
    return {'repository': repository, 'branch': branch}


def save_json(target, value):
    with tempfile.NamedTemporaryFile(mode='w', dir=target.parent, delete=False) as output:
        temporary = Path(output.name)
        try:
            json.dump(value, output)
            output.write('\n')
            output.flush()
            os.fsync(output.fileno())
            temporary.chmod(0o644)
            temporary.replace(target)
        finally:
            temporary.unlink(missing_ok=True)


def stamp():
    return datetime.now(timezone.utc).isoformat()


def progress(state, detail, commit=None):
    record = {'state': state, 'detail': detail, 'time': stamp()}
    if commit:
        record['commit'] = commit
    save_json(STATE / 'status.json', record)
    print(detail, flush=True)


def run(args, **kwargs):
    return subprocess.run(args, check=True, **kwargs)


def as_builder(home, cwd, args, **kwargs):
    return run([
        '/usr/sbin/runuser', '-u', BUILD_USER, '--', '/usr/bin/env', '-i',
        'HOME=' + str(home), 'PATH=/usr/bin:/bin', 'GIT_TERMINAL_PROMPT=0',
        'GIT_CONFIG_NOSYSTEM=1', *args,
    ], cwd=cwd, **kwargs)


def extract_release(payload, target):
    total, count = 0, 0
    with tarfile.open(fileobj=payload, mode='r|') as archive:
        for member in archive:
            name = PurePosixPath(member.name)
            count += 1
            total += member.size
            if (count > 3000 or total > 100_000_000 or name.is_absolute() or '..' in name.parts
                    or not name.parts or name.parts[0] not in ('dist', 'public', 'deploy', 'package.json')
                    or (name.parts[0] == 'package.json' and len(name.parts) != 1)):
                raise ValueError('The build archive contains an unexpected path or size')
            destination = target.joinpath(*name.parts)
            if member.isdir():
                destination.mkdir(mode=0o755, parents=True, exist_ok=True)
                destination.chmod(0o755)
            elif member.isfile():
                destination.parent.mkdir(mode=0o755, parents=True, exist_ok=True)
                with archive.extractfile(member) as source, destination.open('xb') as output:
                    shutil.copyfileobj(source, output)
                destination.chmod(0o644)
            else:
                raise ValueError('The build archive contains a symbolic link or special file')
    for expected in ('dist/server.js', 'public/index.html', 'deploy/pz-instance.py', 'package.json'):
        if not (target / expected).is_file():
            raise ValueError(f'The build archive is missing {expected}')


def point_at(target):
    link = INSTALL / ('.app-' + uuid4().hex)
    try:
        link.symlink_to(target, target_is_directory=True)
        link.replace(APP)
    finally:
        link.unlink(missing_ok=True)


def dashboard_ready():
    previous = None
    stable = 0
    for _ in range(14):
        result = run(['/usr/bin/systemctl', 'show', 'pz-console.service', '--property=ActiveState,MainPID'],
                     text=True, capture_output=True, timeout=10)
        props = dict(line.split('=', 1) for line in result.stdout.splitlines() if '=' in line)
        pid = props.get('MainPID')
        if props.get('ActiveState') == 'active' and pid not in (None, '0'):
            stable = stable + 1 if pid == previous else 1
            if stable >= 3:
                return
        else:
            stable = 0
        previous = pid
        time.sleep(1)
    raise ValueError('The dashboard did not stay active after restart')


def activate(release, commit):
    if APP.is_symlink():
        previous = APP.resolve(strict=True)
    elif APP.is_dir():
        previous = RELEASES / ('local-' + uuid4().hex[:12])
        APP.rename(previous)
    else:
        raise ValueError('Publish the dashboard on Debian before running the updater')

    try:
        point_at(release)
        progress('restarting', 'Restarting the dashboard service', commit)
        run(['/usr/bin/systemctl', 'restart', 'pz-console.service'], timeout=60)
        dashboard_ready()
    except Exception as error:
        point_at(previous)
        run(['/usr/bin/systemctl', 'restart', 'pz-console.service'], timeout=60)
        dashboard_ready()
        raise ValueError('The new dashboard failed its startup check. The previous version was restored.') from error


def update():
    config = source_settings(**json.loads(CONFIG.read_text()))
    uid = pwd.getpwnam(BUILD_USER)
    RELEASES.mkdir(mode=0o755, exist_ok=True)
    progress('fetching', 'Fetching GitHub branch ' + config['branch'])
    url = 'https://github.com/' + config['repository'] + '.git'
    commit = None
    with tempfile.TemporaryDirectory(prefix='build-', dir=STATE) as temporary:
        home = Path(temporary)
        os.chown(home, uid.pw_uid, uid.pw_gid)
        checkout = home / 'source'
        as_builder(home, home, ['/usr/bin/git', '-c', 'http.followRedirects=false', 'clone', '--depth', '1', '--single-branch',
                                '--branch', config['branch'], '--', url, str(checkout)], timeout=180)
        commit = as_builder(home, checkout, ['/usr/bin/git', 'rev-parse', 'HEAD'],
                            text=True, stdout=subprocess.PIPE, timeout=20).stdout.strip()
        if not SHA.fullmatch(commit):
            raise ValueError('Git did not return a valid commit')
        version = {'commit': commit, 'builtAt': stamp(), **config}
        try:
            installed = json.loads((APP / 'version.json').read_text())
        except (FileNotFoundError, ValueError):
            installed = {}
        if installed.get('commit') == commit:
            progress('complete', 'Dashboard already runs this commit', commit)
            return
        progress('building', 'Building and testing the dashboard', commit)
        as_builder(home, checkout, ['/usr/bin/npm', 'ci', '--ignore-scripts'], timeout=360)
        as_builder(home, checkout, ['/usr/bin/npm', 'test'], timeout=360)
        with tempfile.TemporaryDirectory(prefix='.release-', dir=RELEASES) as staging:
            root = Path(staging)
            target = root / 'app'
            target.mkdir(mode=0o755)
            with tempfile.TemporaryFile(dir=root) as payload:
                as_builder(home, checkout, ['/usr/bin/tar', '-cf', '-', '--exclude=__pycache__', '--exclude=*.pyc', '--', 'dist', 'public', 'deploy', 'package.json'],
                           stdout=payload, timeout=60)
                payload.seek(0)
                extract_release(payload, target)
            save_json(target / 'version.json', version)
            release = RELEASES / (commit[:12] + '-' + uuid4().hex[:8])
            target.rename(release)
        activate(release, commit)
        progress('complete', 'Dashboard update installed', commit)


def configure(repository, branch):
    config = source_settings(repository, branch)
    try:
        pwd.getpwnam(BUILD_USER)
    except KeyError:
        run(['/usr/sbin/useradd', '--system', '--user-group', '--no-create-home',
             '--shell', '/usr/sbin/nologin', BUILD_USER])
    save_json(CONFIG, config)
    print('Dashboard updates configured for ' + config['repository'] + ' (' + config['branch'] + ').')


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    sub = parser.add_subparsers(dest='action', required=True)
    setup = sub.add_parser('configure')
    setup.add_argument('repository')
    setup.add_argument('--branch', default='main')
    sub.add_parser('update')
    args = parser.parse_args()
    if os.geteuid() != 0:
        parser.error('Run as root')
    if args.action == 'configure':
        configure(args.repository, args.branch)
        return
    STATE.mkdir(mode=0o755, exist_ok=True)
    with (STATE / 'update.lock').open('a') as lock:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        try:
            update()
        except (OSError, ValueError, KeyError, subprocess.SubprocessError, tarfile.TarError) as error:
            progress('failed', str(error))
            raise SystemExit(1) from error


if __name__ == '__main__':
    main()
