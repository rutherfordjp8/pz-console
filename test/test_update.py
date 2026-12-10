import importlib.util
import io
from pathlib import Path
import tarfile
import tempfile
import unittest
from unittest.mock import patch

script = Path(__file__).resolve().parents[1] / 'deploy/update.py'
spec = importlib.util.spec_from_file_location('pz_update', script)
update = importlib.util.module_from_spec(spec)
spec.loader.exec_module(update)


def payload(files):
    result = io.BytesIO()
    with tarfile.open(fileobj=result, mode='w') as archive:
        for name, text in files.items():
            member = tarfile.TarInfo(name)
            data = text.encode()
            member.size = len(data)
            archive.addfile(member, io.BytesIO(data))
    result.seek(0)
    return result


class UpdateTests(unittest.TestCase):
    def test_extracts_runtime_files_and_rejects_path_traversal(self):
        with tempfile.TemporaryDirectory() as tmp:
            target = Path(tmp)
            required = {'public/index.html': 'html', 'dist/server.js': 'app',
                        'deploy/pz-instance.py': 'helper', 'package.json': '{}'}
            update.extract_release(payload(required), target)
            self.assertEqual((target / 'dist/server.js').read_text(), 'app')
            with self.assertRaisesRegex(ValueError, 'unexpected path'):
                update.extract_release(payload({'public/../outside': 'unexpected'}), target)
            self.assertFalse((target / 'outside').exists())

    def test_failed_dashboard_restart_points_back_to_the_previous_release(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            releases = root / 'releases'
            releases.mkdir()
            app = root / 'app'
            app.mkdir()
            (app / 'marker').write_text('original')
            new = releases / 'new'
            new.mkdir()
            (new / 'marker').write_text('new')
            with (
                patch.object(update, 'APP', app), patch.object(update, 'INSTALL', root),
                patch.object(update, 'RELEASES', releases), patch.object(update, 'progress'),
                patch.object(update, 'dashboard_ready', side_effect=[ValueError('failed'), None]),
                patch.object(update, 'run') as service,
            ):
                with self.assertRaisesRegex(ValueError, 'previous version was restored'):
                    update.activate(new, 'a' * 40)
                self.assertEqual(service.call_count, 2)
                self.assertTrue(all(call.args[0] == ['/usr/bin/systemctl', 'restart', 'pz-console.service']
                                    for call in service.call_args_list))
            self.assertEqual((app / 'marker').read_text(), 'original')
