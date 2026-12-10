import importlib.util
import json
from pathlib import Path
import shutil
import tempfile
from types import SimpleNamespace
import unittest
from unittest.mock import patch

SCRIPT = Path(__file__).resolve().parents[1] / 'deploy/register.py'
SPEC = importlib.util.spec_from_file_location('register', SCRIPT)
register = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(register)


class RegistrationTests(unittest.TestCase):
    def test_provision_copies_only_an_installation_and_keeps_existing_registry_and_world(self):
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary).resolve()
            template = root / 'existing-install'
            template.mkdir()
            (template / 'start-server.sh').write_text('launcher')
            live = root / 'live-data'
            live.mkdir()
            (live / 'world').write_text('existing-world')
            registry = root / 'etc' / 'instances.json'
            registry.parent.mkdir()
            existing = {'name': 'um450-test', 'dataDir': str(live), 'installDir': str(template),
                        'ports': {'DefaultPort': 16261, 'UDPPort': 16262}}
            registry.write_text(json.dumps([existing]))
            base = root / 'managed'
            request = {'name': 'scratch', 'port': 17261, 'udpPort': 17262, 'password': 'disposable-password'}

            def copy(args, **options):
                self.assertEqual(args[:5], ['/usr/sbin/runuser', '-u', 'patrick', '--', '/usr/bin/rsync'])
                self.assertIn('--exclude=/steamapps/workshop/', args)
                self.assertEqual(args[-2], str(template) + '/')
                shutil.copy2(template / 'start-server.sh', Path(args[-1]) / 'start-server.sh')

            with (
                patch.object(register, 'SOURCE', template),
                patch.object(register, 'MANAGED', base),
                patch.object(register.pz, 'REGISTRY', registry),
                patch.object(register.pwd, 'getpwnam', return_value=SimpleNamespace(pw_uid=1, pw_gid=1)),
                patch.object(register.os, 'chown'),
                patch.object(register, 'persist', side_effect=lambda records: registry.write_text(json.dumps(records))),
                patch.object(register.subprocess, 'run', side_effect=copy) as command,
                patch.object(Path, 'stat', autospec=True, side_effect=self.root_stat(base)),
            ):
                self.assertEqual(register.create(request), {'name': 'scratch'})
                with self.assertRaisesRegex(ValueError, 'Port conflict'):
                    register.create({**request, 'name': 'other'})
                command.assert_called_once()
            self.assertEqual(json.loads(registry.read_text())[0], existing)
            self.assertEqual((live / 'world').read_text(), 'existing-world')
            self.assertIn('UPnP=false', (base / 'scratch/data/Server/scratch.ini').read_text())
            self.assertEqual((base / 'scratch/data/.pz-console/first-admin-password').stat().st_mode & 0o777, 0o600)

    @staticmethod
    def root_stat(base):
        original = Path.stat

        def stat(path, *args, **kwargs):
            result = original(path, *args, **kwargs)
            if path == base:
                return SimpleNamespace(st_uid=0, st_mode=result.st_mode)
            return result

        return stat
