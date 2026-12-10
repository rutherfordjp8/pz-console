"""Cold archives and safe test-world extraction."""
from datetime import datetime, timezone
import hashlib
import json
import os
from pathlib import Path, PurePosixPath
import re
import shutil
import tarfile
import tempfile
from uuid import uuid4

ARCHIVE_ID = re.compile(r'[0-9]{8}T[0-9]{6}Z-[a-f0-9]{8}')


def backup_path(instance, ident):
    if not isinstance(ident, str) or not ARCHIVE_ID.fullmatch(ident):
        raise ValueError('Invalid backup ID')
    return instance.state / 'backups' / (ident + '.tar.gz')


def included(name, path):
    parts = path.parts
    if parts[:3] == ('Saves', 'Multiplayer', name):
        return len(parts) >= 3
    if len(parts) != 2:
        return False
    if parts[0] == 'Server':
        return parts[1].startswith((name + '.', name + '_'))
    if parts[0] == 'db':
        return parts[1] in {name + '.db' + suffix for suffix in ('', '-wal', '-shm', '-journal')}
    return False


def archive_inputs(instance):
    for folder in ('Server', 'db'):
        directory = instance.data / folder
        if directory.is_dir():
            for source in sorted(directory.iterdir()):
                if included(instance.name, source.relative_to(instance.data)):
                    yield source
    world = instance.data / 'Saves/Multiplayer' / instance.name
    if world.exists() or world.is_symlink():
        yield world


def backup(instance, reason, atomic):
    now = datetime.now(timezone.utc)
    ident = now.strftime('%Y%m%dT%H%M%SZ-') + uuid4().hex[:8]
    target = backup_path(instance, ident)
    target.parent.mkdir(mode=0o700, exist_ok=True)
    if not instance.ini.is_file():
        raise ValueError('Server configuration is missing; a backup was not created')

    def safe_input(member):
        if not (member.isfile() or member.isdir()):
            raise ValueError(f'Unsupported file in backup: {member.name}')
        if member.isfile():
            # Hard linked inputs are archived as full regular files.
            member.mode &= 0o700
        return member

    with tempfile.NamedTemporaryFile(dir=target.parent, delete=False) as temporary:
        partial = Path(temporary.name)
    try:
        with tarfile.open(partial, 'w:gz', dereference=True) as archive:
            for source in archive_inputs(instance):
                source_path = source.relative_to(instance.data)
                if source.resolve() != source or any(path.is_symlink() for path in source.rglob('*')):
                    raise ValueError(f'Backup requires a physical file or directory: {source_path}')
                archive.add(source, arcname=source_path.as_posix(), filter=safe_input)
        with partial.open('rb') as finished:
            checksum = hashlib.file_digest(finished, 'sha256').hexdigest()
            os.fsync(finished.fileno())
        partial.replace(target)
        result = {'id': ident, 'created': now.isoformat(), 'reason': reason, 'bytes': target.stat().st_size,
                  'sha256': checksum}
        atomic(target.with_suffix('.json'), json.dumps(result))
        return result
    finally:
        partial.unlink(missing_ok=True)


def backups(instance):
    directory = instance.state / 'backups'
    result = []
    for metadata in sorted(directory.glob('*.tar.json'), reverse=True):
        try:
            entry = json.loads(metadata.read_text())
            if backup_path(instance, entry['id']).is_file():
                result.append(entry)
        except (ValueError, OSError, KeyError):
            continue
    return result


def restore(instance, ident, target, name):
    source = backup_path(instance, ident)
    if not source.is_file() or source.is_symlink():
        raise ValueError('Backup archive was not found')
    metadata = json.loads(source.with_suffix('.json').read_text())
    if metadata.get('id') != ident:
        raise ValueError('Backup metadata does not match the selected archive')
    with source.open('rb') as archive_file:
        checksum = hashlib.file_digest(archive_file, 'sha256').hexdigest()
    if checksum != metadata.get('sha256'):
        raise ValueError('Backup checksum failed')
    with tarfile.open(source, 'r:gz') as archive:
        for member in archive:
            old = PurePosixPath(member.name)
            if old.is_absolute() or '..' in old.parts or not included(instance.name, old):
                raise ValueError('Backup has an unexpected path')
            parts = list(old.parts)
            index = 2 if parts[0] == 'Saves' else 1
            parts[index] = name + parts[index][len(instance.name):]
            destination = target.joinpath(*parts)
            if member.isdir():
                destination.mkdir(mode=0o700, parents=True, exist_ok=True)
            elif member.isfile():
                destination.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
                with archive.extractfile(member) as contents, destination.open('xb') as output:
                    shutil.copyfileobj(contents, output, 1024 * 1024)
                destination.chmod(0o600)
            else:
                raise ValueError('Backup contains an unsupported entry')
    if not (target / 'Server' / f'{name}.ini').is_file():
        raise ValueError('Backup does not contain the server configuration')
