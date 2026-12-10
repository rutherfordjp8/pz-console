#!/usr/bin/python3
"""Register a game installation or provision a fresh, isolated world."""
import argparse
import contextlib
import importlib.util
import json
import os
from pathlib import Path
import pwd
import re
import shutil
import subprocess
import sys
import tempfile

spec = importlib.util.spec_from_file_location('pz_instance', Path(__file__).with_name('pz-instance.py'))
pz = importlib.util.module_from_spec(spec)
spec.loader.exec_module(pz)

MANAGED = Path('/var/lib/pz-servers')
SOURCE = Path('/home/patrick/pzserver')
PROVISION_RULE = 'pz-console ALL=(root) NOPASSWD: /usr/bin/python3 -I /opt/pz-console/app/deploy/register.py --dashboard-create'


def validate(instances, name, data, install, ports):
    if not isinstance(name, str) or not pz.NAME.fullmatch(name):
        raise ValueError('Use a lowercase alphanumeric name with optional hyphens')
    if (len(set(ports.values())) != len(ports)
            or any(type(port) is not int or not 1024 <= port <= 65535 for port in ports.values())):
        raise ValueError('Use distinct port numbers between 1024 and 65535')
    if data.is_relative_to(install) or install.is_relative_to(data):
        raise ValueError('Data and installation directories must be separate')
    for item in instances:
        if item['name'] == name:
            raise ValueError('Server name is already registered')
        if set(ports.values()).intersection(item['ports'].values()):
            raise ValueError(f"Port conflict with {item['name']}")
        for path in (data, install):
            for other in (Path(item['dataDir']), Path(item['installDir'])):
                if path.is_relative_to(other) or other.is_relative_to(path):
                    raise ValueError(f"Directory overlap with {item['name']}")


def persist(instances):
    rules = [PROVISION_RULE, 'pz-console ALL=(root) NOPASSWD: /usr/bin/systemctl start --no-block pz-console-update.service']
    for item in instances:
        name = item['name']
        unit = f'zomboid@{name}.service'
        rules.append(f'pz-console ALL=(patrick) NOPASSWD: /usr/bin/python3 -I /opt/pz-console/app/deploy/pz-instance.py rpc {name}')
        for action in ('start', 'stop', 'restart'):
            rules.append(f'pz-console ALL=(root) NOPASSWD: /usr/bin/systemctl {action} {unit}')
        rules.append(f'pz-console ALL=(root) NOPASSWD: /usr/bin/journalctl --no-pager -o cat -n 220 -u {unit}')
    with tempfile.NamedTemporaryFile(dir='/etc/sudoers.d') as temp:
        temp.write(('\n'.join(rules) + '\n').encode())
        temp.flush()
        subprocess.run(['/usr/sbin/visudo', '-qcf', temp.name], check=True)
        pz.atomic(Path('/etc/sudoers.d/60-pz-console'), Path(temp.name).read_text())
        os.chmod('/etc/sudoers.d/60-pz-console', 0o440)
    pz.atomic(pz.REGISTRY, json.dumps(instances, indent=2) + '\n')
    os.chmod(pz.REGISTRY, 0o644)


@contextlib.contextmanager
def registry_lock():
    pz.REGISTRY.parent.mkdir(mode=0o755, exist_ok=True)
    with (pz.REGISTRY.parent / 'registry.lock').open('a') as lock:
        pz.fcntl.flock(lock, pz.fcntl.LOCK_EX)
        yield json.loads(pz.read(pz.REGISTRY, '[]'))


def add(instances, name, data, install, ports):
    persist([*instances, {'name': name, 'dataDir': str(data), 'installDir': str(install), 'ports': ports}])


def create(request):
    if not isinstance(request, dict):
        raise ValueError('Expected a server creation request')
    name = request.get('name')
    if not isinstance(name, str) or not pz.NAME.fullmatch(name):
        raise ValueError('Use a lowercase alphanumeric name with optional hyphens')
    restore = request.get('restore')
    if restore is not None:
        if (not isinstance(restore, dict) or not isinstance(restore.get('source'), str)
                or not pz.NAME.fullmatch(restore['source']) or not isinstance(restore.get('backup'), str)
                or not pz.maintenance.ARCHIVE_ID.fullmatch(restore['backup'])):
            raise ValueError('Invalid recovery source or backup ID')
    password = request.get('password')
    if restore is None and (not isinstance(password, str) or not re.fullmatch(r'[!-~]{12,64}', password)):
        raise ValueError('Use 12–64 printable ASCII characters without spaces for the game admin password')
    ports = {'DefaultPort': request.get('port'), 'UDPPort': request.get('udpPort')}
    MANAGED.mkdir(mode=0o755, exist_ok=True)
    if MANAGED.resolve() != MANAGED or MANAGED.stat().st_uid != 0 or MANAGED.stat().st_mode & 0o022:
        raise ValueError('Managed server parent must be a root-owned, non-writable directory')
    base = MANAGED / name
    data, install = base / 'data', base / 'install'
    user = pwd.getpwnam('patrick')
    with registry_lock() as instances:
        validate(instances, name, data, install, ports)
        original = next((item for item in instances if restore and item['name'] == restore['source']), None)
        if restore and not original:
            raise ValueError('Backup source instance is not registered')
        source = (Path(original['installDir']) if original else SOURCE).resolve(strict=True)
        if not (source / 'start-server.sh').is_file():
            raise ValueError('The template installation is missing start-server.sh')
        base.mkdir(mode=0o755)
        try:
            for directory in (data, install, data / 'Server', data / '.pz-console'):
                directory.mkdir(mode=0o700)
            if restore:
                for path in (data / 'Server', data / '.pz-console', data, install):
                    os.chown(path, user.pw_uid, user.pw_gid)
                outcome = subprocess.run([
                    '/usr/sbin/runuser', '-u', 'patrick', '--', '/usr/bin/python3', '-I',
                    '/opt/pz-console/app/deploy/pz-instance.py', 'restore', restore['source'],
                ], input=json.dumps({'backup': restore['backup'], 'name': name,
                                     'target': str(data), 'ports': ports}),
                    text=True, capture_output=True, timeout=900)
                if outcome.returncode:
                    raise ValueError(outcome.stderr.strip() or 'Backup extraction failed')
            else:
                ini = (
                    f'DefaultPort={ports["DefaultPort"]}\nUDPPort={ports["UDPPort"]}\n'
                    'Public=false\nOpen=false\nUPnP=false\nPVP=false\nPauseEmpty=true\n'
                    f'PublicName={name}\nPublicDescription=\nMaxPlayers=16\nHoursForLootRespawn=0\n'
                    'WorkshopItems=\nMods=\nMap=Muldraugh, KY\n'
                )
                ini_path = data / 'Server' / f'{name}.ini'
                password_path = data / '.pz-console' / 'first-admin-password'
                pz.atomic(ini_path, ini)
                pz.atomic(password_path, password)
                for path in (ini_path, password_path, data / 'Server', data / '.pz-console', data, install):
                    os.chown(path, user.pw_uid, user.pw_gid)
            subprocess.run([
                '/usr/sbin/runuser', '-u', 'patrick', '--', '/usr/bin/rsync', '-a',
                '--exclude=/steamapps/workshop/', str(source) + '/', str(install) + '/',
            ], check=True, timeout=540)
            add(instances, name, data, install, ports)
        except Exception:
            shutil.rmtree(base)
            raise
    return {'name': name}


def main():
    if os.geteuid() != 0:
        raise ValueError('Run as root')
    if sys.argv[1:] == ['--dashboard-create']:
        request = json.loads(sys.stdin.buffer.read(4097))
        print(json.dumps({'result': create(request)}))
        return
    if sys.argv[1:] == ['--refresh-permissions']:
        with registry_lock() as instances:
            persist(instances)
        return
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('name')
    parser.add_argument('data_dir', type=Path)
    parser.add_argument('install_dir', type=Path)
    args = parser.parse_args()
    if not pz.NAME.fullmatch(args.name):
        raise ValueError('Use a lowercase alphanumeric name with optional hyphens')
    data, install = args.data_dir.resolve(strict=True), args.install_dir.resolve(strict=True)
    if not (install / 'start-server.sh').is_file():
        raise ValueError('Install the dedicated server in the installation directory first')
    ini = pz.read(data / 'Server' / f'{args.name}.ini')
    keys = ['DefaultPort', 'UDPPort']
    if pz.setting(ini, 'RCONPassword'):
        keys.append('RCONPort')
    ports = {}
    for key in keys:
        value = pz.setting(ini, key)
        if value is None or not value.isdecimal():
            raise ValueError(f'Invalid port for {key}')
        ports[key] = int(value)
    with registry_lock() as instances:
        validate(instances, args.name, data, install, ports)
        add(instances, args.name, data, install, ports)
    print(f'Registered {args.name}. No server was started.')


if __name__ == '__main__':
    try:
        main()
    except (ValueError, OSError, subprocess.SubprocessError) as error:
        if sys.argv[1:] == ['--dashboard-create']:
            print(json.dumps({'error': str(error)}))
        else:
            sys.exit(str(error))
