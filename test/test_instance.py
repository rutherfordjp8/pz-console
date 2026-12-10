import importlib.util
import json
import os
from pathlib import Path
import signal
import subprocess
import sys
import tempfile
import time
import unittest

SCRIPT = Path(__file__).resolve().parents[1] / 'deploy/pz-instance.py'
SPEC = importlib.util.spec_from_file_location('pz_instance', SCRIPT)
pz = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(pz)

INI = '# title comment\r\nPublicName=Original  # preserve this\r\nUnknown=keep-me\r\nDefaultPort={port}\r\nUDPPort={udp}\r\nWorkshopItems=101;102\r\nMods=\\First;\\Second\r\nMap=Custom;Muldraugh, KY\r\n'
LUA = 'SandboxVars = {\r\n    --[[\r\n    Zombies = 5,\r\n    ]]\r\n    Zombies = 4, -- preserve this\r\n    Nested = {\r\n        Zombies = 2,\r\n    },\r\n}\r\n'


class InstanceTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name).resolve()
        old_registry = pz.REGISTRY
        pz.REGISTRY = self.root / 'registry.json'
        self.addCleanup(setattr, pz, 'REGISTRY', old_registry)
        records = []
        for name, port in [('alpha', 16261), ('beta', 16361)]:
            data = self.root / name
            install = self.root / (name + '-install')
            (data / 'Server').mkdir(parents=True)
            (data / 'Saves/Multiplayer' / name).mkdir(parents=True)
            (data / 'Server' / f'{name}.ini').write_bytes(INI.format(port=port, udp=port+1).encode())
            (data / 'Server' / f'{name}_SandboxVars.lua').write_bytes(LUA.encode())
            install.mkdir()
            entry = install / 'start-server.sh'
            entry.write_text('#!/bin/sh\necho "*** SERVER STARTED ****"\nwhile IFS= read -r command; do\n  printf "%s\\n" "$command" >> commands.log\n  [ "$command" != quit ] || exit 0\ndone\n')
            entry.chmod(0o700)
            records.append({'name': name, 'dataDir': str(data), 'installDir': str(install),
                            'ports': {'DefaultPort': port, 'UDPPort': port + 1}})
        pz.REGISTRY.write_text(json.dumps(records))

    def test_build42_preset_maxima_and_sandbox_loot_hours_preserve_saved_cutoffs(self):
        alpha = pz.Instance('alpha')
        alpha.lua.write_text('SandboxVars = {\n    DayLength = 4,\n    WaterShut = 2,\n'
                             '    ElecShut = 2,\n    WaterShutModifier = 14,\n    ElecShutModifier = -1,\n'
                             '    HoursForLootRespawn = 0,\n}\n')
        current = alpha.view()
        self.assertEqual(current['shutoffDays'], {'WaterShut': '14', 'ElecShut': '-1'})
        desired = {'DayLength': 27, 'WaterShut': 9, 'ElecShut': 9, 'HoursForLootRespawn': 72}
        saved = alpha.stage({'revision': current['revision'], 'sandbox': desired})
        self.assertEqual(saved['sandbox']['DayLength'], '27')
        self.assertEqual(saved['sandbox']['HoursForLootRespawn'], '72')
        self.assertEqual(saved['shutoffDays'], current['shutoffDays'])
        alpha.prepare()
        self.assertIn('ElecShutModifier = -1', pz.read(alpha.lua))
        self.assertIn('WaterShutModifier = 14', pz.read(alpha.lua))
        self.assertIn('HoursForLootRespawn = 72', pz.read(alpha.lua))

    def test_staging_and_atomic_apply_preserve_unknown_text_order_and_crlf(self):
        alpha = pz.Instance('alpha')
        before = pz.read(alpha.ini)
        revision = alpha.view()['revision']
        staged = alpha.stage({'revision': revision, 'server': {'PublicName': 'Changed'},
                              'sandbox': {'Zombies': 3},
                              'workshop': {'id': '103', 'action': 'enable', 'ids': ['Third', 'Fourth']}})
        self.assertTrue(staged['pending'])
        self.assertEqual(before, pz.read(alpha.ini))
        self.assertEqual(staged['mods'], ['\\First', '\\Second', '\\Third', '\\Fourth'])
        self.assertEqual(staged['maps'], ['Custom', 'Muldraugh, KY'])
        with self.assertRaisesRegex(ValueError, 'Settings changed'):
            alpha.stage({'revision': revision})
        alpha.prepare()
        self.assertIn('PublicName=Changed  # preserve this\r\nUnknown=keep-me\r\n', pz.read(alpha.ini))
        self.assertEqual(pz.read(alpha.lua), LUA.replace('Zombies = 4', 'Zombies = 3'))
        backups = list(alpha.state.glob('alpha.ini.*.bak'))
        self.assertEqual([pz.read(path) for path in backups], [before])
        self.assertEqual(pz.Instance('beta').view()['workshop'], ['101', '102'])

    def test_cold_backup_preserves_running_configuration_and_restores_as_a_separate_world(self):
        alpha = pz.Instance('alpha')
        world = alpha.data / 'Saves/Multiplayer/alpha'
        (world / 'players.db').write_bytes(b'character records')
        (alpha.data / 'db').mkdir()
        (alpha.data / 'db/alpha.db').write_bytes(b'account records')
        (alpha.data / 'db/beta.db').write_bytes(b'other instance')
        alpha.stage({'revision': alpha.view()['revision'], 'server': {'PublicName': 'Queued name'},
                     'workshop': {'id': '105', 'action': 'configure', 'ids': ['NewMod']}})
        backup = pz.maintenance.backup(alpha, 'test', pz.atomic)
        self.assertEqual(pz.maintenance.backups(alpha)[0]['id'], backup['id'])
        restored = self.root / 'restored'
        pz.maintenance.restore(alpha, backup['id'], restored, 'trial')
        self.assertEqual((restored / 'Saves/Multiplayer/trial/players.db').read_bytes(), b'character records')
        self.assertEqual((restored / 'db/trial.db').read_bytes(), b'account records')
        self.assertFalse((restored / 'db/beta.db').exists())
        self.assertIn('PublicName=Original', pz.read(restored / 'Server/trial.ini'))
        self.assertIn('WorkshopItems=101;102', pz.read(restored / 'Server/trial.ini'))
        self.assertEqual(alpha.view()['workshop'], ['101', '102', '105'])
        archive = pz.maintenance.backup_path(alpha, backup['id'])
        with archive.open('ab') as damaged:
            damaged.write(b'corruption')
        with self.assertRaisesRegex(ValueError, 'checksum failed'):
            pz.maintenance.restore(alpha, backup['id'], self.root / 'broken', 'trial')

    def test_supervisor_backs_up_the_previous_mods_before_applying_staged_changes(self):
        alpha = pz.Instance('alpha')
        alpha.stage({'revision': alpha.view()['revision'], 'workshop': {'id': '105', 'action': 'configure', 'ids': ['NewMod']}})
        process = self.launch_supervisor('alpha')
        self.wait_for_file(alpha.state / 'applied.json')
        process.send_signal(signal.SIGTERM)
        self.assertEqual(process.wait(5), 0)
        previous = pz.maintenance.backups(alpha)[0]
        self.assertEqual(previous['reason'], 'before mod changes')
        restored = self.root / 'restored'
        pz.maintenance.restore(alpha, previous['id'], restored, 'trial')
        self.assertEqual(pz.setting(pz.read(restored / 'Server/trial.ini'), 'WorkshopItems'), '101;102')
        self.assertEqual(alpha.applied()['workshop'], ['101', '102', '105'])

    def test_mod_preview_reports_missing_dependencies_and_history_can_restore_prior_settings(self):
        alpha = pz.Instance('alpha')
        mod_info = alpha.cache / '103' / 'mods' / 'Third' / '42' / 'mod.info'
        mod_info.parent.mkdir(parents=True)
        mod_info.write_text('id=Third\nrequire=\\MissingLibrary\n')
        updated = alpha.stage({'revision': alpha.view()['revision'], 'actor': 'owner', 'server': {'PublicName': 'New'},
                               'workshop': {'id': '103', 'action': 'configure', 'ids': ['Third']}})
        preview = alpha.preview()
        self.assertEqual(preview['addedItems'], ['103'])
        self.assertEqual(preview['missing'], {'Third': ['MissingLibrary']})
        entry = alpha.pending()['history'][0]
        self.assertEqual(entry['actor'], 'owner')
        self.assertTrue(any(row['key'] == 'PublicName' and row['before'] == 'Original' for row in entry['diff']))
        request = {'revision': updated['revision'], 'restoreHistory': entry['id']}
        with self.assertRaisesRegex(ValueError, 'Confirm'):
            alpha.stage(request)
        restored = alpha.stage({**request, 'confirmed': True})
        self.assertEqual(restored['server']['PublicName'], 'Original')
        self.assertEqual(restored['workshop'], ['101', '102'])

    def test_workshop_download_indicators_use_only_the_selected_physical_cache(self):
        alpha, beta = pz.Instance('alpha'), pz.Instance('beta')
        for instance, ident in [(alpha, '101'), (beta, '102')]:
            directory = instance.cache / ident
            directory.mkdir(parents=True)
            (directory / 'content').write_text('cached')
        (alpha.cache / '103').mkdir()
        (alpha.cache / '104').symlink_to(beta.cache / '102', target_is_directory=True)
        self.assertEqual(alpha.downloaded_items(['101', '102', '103', '104', '101']), ['101'])
        self.assertEqual(beta.downloaded_items(['101', '102']), ['102'])
        with self.assertRaisesRegex(ValueError, 'Invalid Workshop ID'):
            alpha.downloaded_items(['../102'])

    def test_active_mods_uses_the_applied_snapshot_and_only_marks_enabled_workshop_items(self):
        alpha = pz.Instance('alpha')
        mod_info = alpha.cache / '101' / 'mods' / 'First' / '42' / 'mod.info'
        mod_info.parent.mkdir(parents=True)
        mod_info.write_text('id=First\n')
        pz.atomic(alpha.state / 'applied.json', json.dumps({
            'invocation': 'old-launch',
            'mods': ['\\First', '\\Mapped'],
            'workshop': ['101', '102', '104'],
            'mappings': {'104': ['Mapped']},
        }))
        pz.atomic(alpha.state / 'pending.json', json.dumps({
            'server': {'Mods': '\\Queued', 'WorkshopItems': '103'},
            'mappings': {'102': ['First'], '103': ['Queued']},
        }))
        self.assertEqual(alpha.active_mods('old-launch'), {'mods': ['First', 'Mapped'], 'workshop': ['101', '104']})
        self.assertEqual(alpha.active_mods('new-launch'), {'mods': [], 'workshop': []})
        pz.atomic(alpha.state / 'applied.json', json.dumps({'mods': ['\\First'], 'workshop': ['101']}))
        self.assertEqual(alpha.active_mods('legacy-launch'), {'mods': ['First'], 'workshop': ['101']})

    def test_suggested_order_uses_the_matching_build_and_keeps_changes_in_the_draft(self):
        alpha = pz.Instance('alpha')
        for relative, text in {
            '101/mods/First/42.20/mod.info': 'id=First\nrequire=\\Second,\\Missing\nloadModBefore=\\Third\n',
            '101/mods/First/42.24/mod.info': 'id=First\nloadModBefore=\\Second\n',
            '102/mods/Second/common/mod.info': 'id=Second\n',
        }.items():
            path = alpha.cache / relative
            path.parent.mkdir(parents=True)
            path.write_text(text)
        third = alpha.data / 'mods/Third/common/mod.info'
        third.parent.mkdir(parents=True)
        third.write_text('id=Third\nloadModAfter=\\Second,\\Optional\nincompatible=\\First\n')
        pz.atomic(alpha.state / 'startup.json', json.dumps({'version': '42.22.2'}))
        staged = alpha.stage({'revision': alpha.view()['revision'], 'workshop': {
            'id': '103', 'action': 'configure', 'ids': ['Third', 'Unknown'],
        }})
        order = ['\\First', '\\Third', '\\Second', '\\Unknown']
        before = pz.read(alpha.state / 'pending.json')
        result = alpha.suggest_order({'revision': staged['revision'], 'modOrder': order})
        self.assertEqual(result['order'], ['\\Second', '\\First', '\\Third', '\\Unknown'])
        self.assertEqual(result['missing'], {'First': ['Missing']})
        self.assertEqual(result['conflicts'], [('First', 'Third')])
        self.assertEqual(result['unknown'], ['Unknown'])
        self.assertEqual(pz.read(alpha.state / 'pending.json'), before)
        with self.assertRaisesRegex(ValueError, 'without adding or removing'):
            alpha.suggest_order({'revision': staged['revision'], 'modOrder': ['\\First']})

    def test_suggested_order_preserves_the_draft_on_cycles_or_conflicting_metadata(self):
        alpha = pz.Instance('alpha')
        for relative, text in {
            '101/mods/First/42.20/mod.info': 'id=First\nrequire=\\Second\n',
            '101/mods/First/42.24/mod.info': 'id=First\n',
            '102/mods/Second/common/mod.info': 'id=Second\nloadModAfter=\\First\n',
        }.items():
            path = alpha.cache / relative
            path.parent.mkdir(parents=True)
            path.write_text(text)
        config = alpha.view()
        request = {'revision': config['revision'], 'modOrder': config['mods']}
        unknown_build = alpha.suggest_order(request)
        self.assertEqual(unknown_build['ambiguous'], ['First'])
        pz.atomic(alpha.state / 'startup.json', json.dumps({'version': '42.22.2'}))
        cycle = alpha.suggest_order(request)
        self.assertEqual(cycle['cycle'], ['First', 'Second', 'First'])
        self.assertEqual(cycle['order'], config['mods'])

    def test_mod_order_accepts_only_a_permutation_and_leaves_last_launch_unchanged(self):
        alpha = pz.Instance('alpha')
        before = pz.read(alpha.ini)
        pz.atomic(alpha.state / 'applied.json', json.dumps({'mods': ['\\First', '\\Second']}))
        initial = alpha.view()
        for invalid in [['\\First'], ['\\First', '\\Unknown'], ['\\First', '\\First']]:
            with self.assertRaisesRegex(ValueError, 'Reorder the existing'):
                alpha.stage({'revision': initial['revision'], 'modOrder': invalid})
        staged = alpha.stage({'revision': initial['revision'], 'modOrder': ['\\Second', '\\First']})
        self.assertEqual(staged['mods'], ['\\Second', '\\First'])
        self.assertEqual(staged['appliedMods'], ['\\First', '\\Second'])
        self.assertEqual(staged['maps'], initial['maps'])
        self.assertEqual(staged['workshop'], initial['workshop'])
        self.assertEqual(pz.read(alpha.ini), before)
        reverted = alpha.stage({'revision': staged['revision'], 'modOrder': initial['mods']})
        self.assertFalse(reverted['pending'])
        alpha.stage({'revision': reverted['revision'], 'modOrder': staged['mods']})
        alpha.prepare()
        self.assertEqual(pz.setting(pz.read(alpha.ini), 'Mods'), '\\Second;\\First')

    def test_workshop_checkbox_selection_stages_download_and_reconciles_only_presented_ids(self):
        alpha = pz.Instance('alpha')
        downloaded = alpha.stage({'revision': alpha.view()['revision'],
                                  'workshop': {'id': '104', 'action': 'install'}})
        self.assertEqual(downloaded['workshop'], ['101', '102', '104'])
        self.assertEqual(downloaded['mods'], ['\\First', '\\Second'])
        installed = alpha.stage({'revision': downloaded['revision'], 'workshop': {
            'id': '103', 'action': 'configure', 'ids': ['Third', 'Fourth']}})
        self.assertEqual(installed['workshop'], ['101', '102', '104', '103'])
        self.assertEqual(installed['mods'], ['\\First', '\\Second', '\\Third', '\\Fourth'])
        change = {'revision': installed['revision'], 'workshop': {
            'id': '103', 'action': 'configure', 'managedIds': ['Third', 'Fourth'], 'ids': ['Fourth', 'Fifth']}}
        with self.assertRaisesRegex(ValueError, 'Confirm'):
            alpha.stage(change)
        change['workshop']['confirmed'] = True
        updated = alpha.stage(change)
        self.assertEqual(updated['mods'], ['\\First', '\\Second', '\\Fourth', '\\Fifth'])
        self.assertEqual(updated['workshop'], installed['workshop'])
        self.assertIn('Mods=\\First;\\Second', pz.read(alpha.ini))

    def test_removal_requires_confirmation_and_does_not_delete_shared_id_from_other_instance(self):
        alpha, beta = pz.Instance('alpha'), pz.Instance('beta')
        cache_a, cache_b = alpha.cache / '101', beta.cache / '101'
        cache_a.mkdir(parents=True)
        cache_b.mkdir(parents=True)
        change = {'revision': alpha.view()['revision'], 'workshop': {'id': '101', 'action': 'remove', 'ids': ['First']}}
        with self.assertRaisesRegex(ValueError, 'Confirm'):
            alpha.stage(change)
        change['workshop']['confirmed'] = True
        self.assertEqual(alpha.stage(change)['mods'], ['\\Second'])
        with self.assertRaisesRegex(ValueError, 'apply'):
            alpha.delete_cache('101')
        alpha.prepare()
        alpha.delete_cache('101')
        self.assertFalse(cache_a.exists())
        self.assertTrue(cache_b.exists())
        self.assertIn('101', beta.view()['workshop'])

    def launch_supervisor(self, name, stdout=subprocess.DEVNULL, runtime=None):
        command = 'import runpy,sys,pathlib; p=runpy.run_path(sys.argv[1]); p["Instance"].__init__.__globals__["REGISTRY"]=pathlib.Path(sys.argv[2]); sys.exit(p["serve"](p["Instance"](sys.argv[3])))'
        env = os.environ.copy()
        if runtime is not None:
            env['RUNTIME_DIRECTORY'] = str(runtime)
        process = subprocess.Popen([sys.executable, '-c', command, str(SCRIPT), str(pz.REGISTRY), name],
                                   stdout=stdout, env=env)
        def clean():
            if process.poll() is None:
                process.kill()
            process.wait()
        self.addCleanup(clean)
        return process

    def wait_for_file(self, path):
        deadline = time.monotonic() + 5
        while not path.exists() and time.monotonic() < deadline:
            time.sleep(.02)
        self.assertTrue(path.exists())

    def test_cancel_accepts_staged_edits_during_a_hung_launch(self):
        alpha = pz.Instance('alpha')
        (alpha.install / 'start-server.sh').write_text(
            '#!/bin/sh\ntouch booting\nexec sleep 120\n'
        )
        process = self.launch_supervisor('alpha')
        self.wait_for_file(alpha.install / 'booting')
        alpha.stage({'revision': alpha.view()['revision'], 'server': {'PublicName': 'Queued'}})
        process.send_signal(signal.SIGTERM)
        self.assertEqual(process.wait(5), 0)
        self.assertFalse((alpha.state / 'applied.json').exists())
        self.assertEqual(alpha.view()['server']['PublicName'], 'Queued')
        self.assertIn('PublicName=Original', pz.read(alpha.ini))

    def test_raknet_port_conflict_fails_without_waiting_for_the_game_to_exit(self):
        alpha = pz.Instance('alpha')
        (alpha.install / 'start-server.sh').write_text(
            '#!/bin/sh\necho "ERROR: Mannequin zone missing properties"\n'
            'echo "java.net.ConnectException: Connection Startup Failed. Code: 5 at UdpEngine"\n'
            'exec sleep 120\n'
        )
        process = self.launch_supervisor('alpha', stdout=subprocess.PIPE)
        stdout, _ = process.communicate(timeout=5)
        self.assertEqual(process.returncode, 1)
        self.assertIn(b'a game port is already in use', stdout)
        self.assertIn(b'16261 and 16262', stdout)
        self.assertFalse((alpha.state / 'applied.json').exists())

    def test_startup_uses_admin_prompts_and_retains_edits_it_has_not_applied(self):
        alpha = pz.Instance('alpha')
        alpha.stage({'revision': alpha.view()['revision'], 'server': {'PublicName': 'First launch'}})
        (alpha.state / 'first-admin-password').write_text('a-test-password')
        (alpha.install / 'start-server.sh').write_text(
            '#!/bin/sh\necho "Enter new administrator password:"\nread first\n'
            'echo "Confirm the password:"\nread second\n'
            '[ "$first" = "a-test-password" ] && [ "$first" = "$second" ] || exit 1\n'
            'touch booting\nwhile [ ! -f ready ]; do sleep .02; done\n'
            'echo "*** SERVER STARTED ****"\nwhile read command; do [ "$command" != quit ] || exit 0; done\n'
        )
        process = self.launch_supervisor('alpha')
        self.wait_for_file(alpha.install / 'booting')
        alpha.stage({'revision': alpha.view()['revision'], 'server': {'PublicName': 'Next launch'}})
        (alpha.install / 'ready').touch()
        self.wait_for_file(alpha.state / 'applied.json')
        process.send_signal(signal.SIGTERM)
        self.assertEqual(process.wait(5), 0)
        self.assertFalse((alpha.state / 'first-admin-password').exists())
        self.assertEqual(alpha.pending()['server'], {'PublicName': 'Next launch'})
        self.assertEqual(len(alpha.pending()['history']), 2)
        self.assertIn('PublicName=First launch', pz.read(alpha.ini))

    def test_console_forwards_one_game_command_and_returns_incremental_output(self):
        alpha = pz.Instance('alpha')
        (alpha.install / 'start-server.sh').write_text(
            '#!/bin/sh\necho "*** SERVER STARTED ****"\n'
            'while IFS= read -r command; do\n'
            '  [ "$command" != quit ] || exit 0\n'
            '  printf "Game received %s\\n" "$command"\n'
            'done\n'
        )
        with tempfile.TemporaryDirectory(dir='/tmp') as runtime:
            with pz.socket.socket(pz.socket.AF_UNIX, pz.socket.SOCK_STREAM) as probe:
                try:
                    probe.bind(str(Path(runtime) / 'probe.sock'))
                except PermissionError:
                    self.skipTest('This environment does not permit binding Unix sockets')
            path = Path(runtime) / 'console.sock'
            process = self.launch_supervisor('alpha', runtime=runtime)
            self.wait_for_file(alpha.state / 'applied.json')
            self.assertEqual(path.stat().st_mode & 0o777, 0o600)
            start = pz.console_rpc(path, {'action': 'consoleOutput'})
            self.assertTrue(start['ready'])
            for command in ('players\nquit', '/quit', 'servermsg a\x00b'):
                with self.assertRaises(ValueError):
                    pz.console_rpc(path, {'action': 'consoleCommand', 'command': command})
            reply = pz.console_rpc(path, {'action': 'consoleCommand', 'command': '/checkModsNeedUpdate'})
            self.assertTrue(reply['sent'])
            deadline = time.monotonic() + 4
            while time.monotonic() < deadline:
                tail = pz.console_rpc(path, {'action': 'consoleOutput', 'stream': start['stream'],
                                             'after': start['entries'][-1]['id']})
                lines = [entry['line'] for entry in tail['entries']]
                if 'Game received checkModsNeedUpdate' in lines:
                    break
                time.sleep(.02)
            self.assertEqual(lines, ['> Command sent from the dashboard', 'Game received checkModsNeedUpdate'])
            process.send_signal(signal.SIGTERM)
            self.assertEqual(process.wait(5), 0)
            self.assertFalse(path.exists())

    def test_two_supervisors_receive_save_then_quit_independently(self):
        alpha, beta = self.launch_supervisor('alpha'), self.launch_supervisor('beta')
        for name in ('alpha', 'beta'):
            self.wait_for_file(self.root / name / '.pz-console/applied.json')
        alpha.send_signal(signal.SIGTERM)
        self.assertEqual(alpha.wait(5), 0)
        self.assertIsNone(beta.poll())
        self.assertEqual((self.root / 'alpha-install/commands.log').read_text(), 'save\nquit\n')
        self.assertFalse((self.root / 'beta-install/commands.log').exists())
        beta.send_signal(signal.SIGTERM)
        self.assertEqual(beta.wait(5), 0)
        self.assertEqual((self.root / 'beta-install/commands.log').read_text(), 'save\nquit\n')


if __name__ == '__main__':
    unittest.main()
