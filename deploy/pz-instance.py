#!/usr/bin/python3
"""Game-user entry point for systemd and the dashboard's restricted file operations."""
import contextlib
import fcntl
import hashlib
import importlib.util
import json
import os
import re
import select
import shutil
import signal
import socket
import socketserver
import subprocess
import sys
import tempfile
import threading
import time
from collections import deque
from pathlib import Path
from secrets import token_hex

MAINTENANCE = importlib.util.spec_from_file_location('maintenance', Path(__file__).with_name('maintenance.py'))
maintenance = importlib.util.module_from_spec(MAINTENANCE)
MAINTENANCE.loader.exec_module(maintenance)
MOD_ORDER = importlib.util.spec_from_file_location('mod_order', Path(__file__).with_name('mod_order.py'))
mod_order = importlib.util.module_from_spec(MOD_ORDER)
MOD_ORDER.loader.exec_module(mod_order)


REGISTRY = Path('/etc/pz-console/instances.json')
SERVER_FIELDS = {
    'PublicName': str, 'PublicDescription': str, 'MaxPlayers': (1, 100),
    'Public': bool, 'Open': bool, 'PauseEmpty': bool, 'PVP': bool, 'UPnP': bool,
    'HoursForLootRespawn': (0, 2147483647),
}
SANDBOX_FIELDS = {
    'Zombies': (1, 6), 'DayLength': (1, 27), 'StartMonth': (1, 12),
    'WaterShut': (1, 9), 'ElecShut': (1, 9), 'LootRespawn': (1, 5),
    'HoursForLootRespawn': (0, 2147483647),
    'MultiHitZombies': bool, 'EnableVehicles': bool,
}
NAME = re.compile(r'[a-z0-9][a-z0-9-]{0,39}')
ITEM = re.compile(r'[1-9][0-9]{0,19}')
MOD = re.compile(r'[^\\;\x00-\x1f\x7f=]{1,150}')
PORT_IN_USE = re.compile(r'\bConnection Startup Failed\.\s*Code:\s*5\b', re.I)
GAME_VERSION = re.compile(r'\bversion\s*[:=]\s*(42\.\d+(?:\.\d+)?)\b', re.I)
READY = re.compile(r'\bSERVER STARTED\b', re.I)


def atomic(path, content):
    with tempfile.NamedTemporaryFile(dir=path.parent, delete=False) as output:
        tmp = Path(output.name)
        try:
            if path.exists():
                os.fchmod(output.fileno(), path.stat().st_mode & 0o777)
            output.write(content.encode())
            output.flush()
            os.fsync(output.fileno())
            tmp.replace(path)
            fd = os.open(path.parent, os.O_RDONLY | os.O_DIRECTORY)
            try:
                os.fsync(fd)
            finally:
                os.close(fd)
        finally:
            tmp.unlink(missing_ok=True)


def read(path, default=None):
    try:
        return path.read_bytes().decode('utf-8')
    except FileNotFoundError:
        if default is not None:
            return default
        raise


# Skip Lua strings and comments when locating fields in the outer SandboxVars table.
LUA_TOKEN = re.compile(
    r'(?P<long>(?:--)?\[(?P<depth>=*)\[[\s\S]*?\](?P=depth)\])'
    r'|--[^\r\n]*|"(?:\\[\s\S]|[^"\\])*"|\x27(?:\\[\s\S]|[^\x27\\])*\x27'
    r'|[{}]'
)


def lua_field_positions(text):
    depth = 0
    table_seen = False
    active = 0
    for token in LUA_TOKEN.finditer(text):
        if depth == 1:
            yield active, token.start()
        if token[0] == '{':
            if depth == 0:
                if table_seen or not re.search(r'SandboxVars\s*=\s*$', text[:token.start()]):
                    break
                table_seen = True
            depth += 1
        elif token[0] == '}':
            depth -= 1
            if depth == 0:
                break
        active = token.end()


def setting(text, key, lua=False, value=None):
    if lua:
        match = re.compile(r'^([ \t]*' + re.escape(key) + r'[ \t]*=[ \t]*)(true|false|-?[0-9]+)([ \t]*,?[ \t]*(?:--[^\r\n]*)?)(?=\r?$)', re.M)
    else:
        match = re.compile(r'^([ \t]*' + re.escape(key) + r'[ \t]*=[ \t]*)([^\r\n]*?)([ \t]+[#;][^\r\n]*|[ \t]*)(?=\r?$)', re.M)
    if lua:
        spans = list(lua_field_positions(text))
        matches = [entry for entry in match.finditer(text)
                   if any(start <= entry.start(2) < end for start, end in spans)]
    else:
        matches = list(match.finditer(text))
    if len(matches) > 1:
        raise ValueError(f'Ambiguous setting {key}')
    if value is None:
        return matches[0][2] if matches else None
    if matches:
        start, end = matches[0].span(2)
        return text[:start] + value + text[end:]
    raise ValueError(f'{key} is missing from the generated config')


def field(value, spec):
    if spec is bool and type(value) is bool:
        return str(value).lower()
    if isinstance(spec, tuple) and type(value) is int and spec[0] <= value <= spec[1]:
        return str(value)
    if spec is str and isinstance(value, str) and len(value) <= 250 and not re.search(r'[\x00-\x1f\x7f]|\s[#;]|^\s|\s$', value):
        return value
    raise ValueError('Invalid setting value')


def item_id(value):
    if not isinstance(value, str) or not ITEM.fullmatch(value) or int(value) > 2**64 - 1:
        raise ValueError('Invalid Workshop ID')
    return value


def mod_id(value):
    if not isinstance(value, str) or not MOD.fullmatch(value) or value != value.strip():
        raise ValueError('Invalid in-game mod ID')
    return value


def entries(text):
    return list(filter(None, (text or '').split(';')))


class Instance:
    def __init__(self, name):
        if not NAME.fullmatch(name):
            raise ValueError('Invalid instance name')
        registry = json.loads(read(REGISTRY))
        config = next((entry for entry in registry if entry['name'] == name), None)
        if config is None:
            raise ValueError('Instance is not registered')
        self.name = name
        self.config = config
        self.install = Path(config['installDir'])
        self.cache = self.install / 'steamapps/workshop/content/108600'
        self.data = Path(config['dataDir'])
        self.state = self.data / '.pz-console'
        self.state.mkdir(mode=0o700, exist_ok=True)
        self.ini = self.data / 'Server' / f'{name}.ini'
        self.lua = self.data / 'Server' / f'{name}_SandboxVars.lua'

    @contextlib.contextmanager
    def lock(self, name, flags=fcntl.LOCK_EX):
        with (self.state / name).open('a') as handle:
            fcntl.flock(handle, flags)
            yield

    def pending(self):
        return json.loads(read(self.state / 'pending.json', '{}'))

    def applied(self):
        return json.loads(read(self.state / 'applied.json', '{}'))

    def documents(self, changes):
        ini, lua = read(self.ini), read(self.lua, '')
        for key, value in changes.get('server', {}).items():
            ini = setting(ini, key, value=value)
        for key, value in changes.get('sandbox', {}).items():
            lua = setting(lua, key, lua=True, value=value)
        return ini, lua

    def check_ports(self, ini):
        for key, expected in self.config['ports'].items():
            actual = setting(ini, key)
            if key == 'RCONPort' and not setting(ini, 'RCONPassword'):
                continue
            if actual != str(expected):
                raise ValueError(f'{key} in {self.ini.name} must be {expected}; found {actual}')
        if setting(ini, 'RCONPassword') and 'RCONPort' not in self.config['ports']:
            raise ValueError('Register RCONPort before enabling RCON')

    def view(self):
        changes = self.pending()
        applied = self.applied()
        ini, lua = self.documents(changes)
        workshop = entries(setting(ini, 'WorkshopItems'))
        enabled = entries(setting(ini, 'Mods'))
        revision = hashlib.sha256(json.dumps([ini, lua, changes, applied]).encode()).hexdigest()
        return {
            'revision': revision, 'pending': bool(changes.get('server') or changes.get('sandbox')),
            'pendingFields': {kind: list(changes.get(kind, {})) for kind in ('server', 'sandbox')},
            'server': {key: setting(ini, key) for key in SERVER_FIELDS},
            'sandbox': {key: setting(lua, key, lua=True) for key in SANDBOX_FIELDS},
            'shutoffDays': {
                'WaterShut': setting(lua, 'WaterShutModifier', lua=True),
                'ElecShut': setting(lua, 'ElecShutModifier', lua=True),
            },
            'workshop': workshop, 'mods': enabled, 'maps': entries(setting(ini, 'Map')),
            'appliedWorkshop': applied.get('workshop'), 'appliedMods': applied.get('mods'),
            'mappings': changes.get('mappings', {}),
            'steamBuild': self.steam_build(),
            'hasWorld': (self.data / 'Saves/Multiplayer' / self.name).exists(),
        }

    def downloaded_items(self, items):
        if not isinstance(items, list) or not 1 <= len(items) <= 30:
            raise ValueError('Request between 1 and 30 Workshop IDs')
        ids = list(dict.fromkeys(item_id(item) for item in items))
        if self.cache.resolve() != self.cache:
            return []
        downloaded = []
        for item in ids:
            directory = self.cache / item
            if directory.is_symlink() or not directory.is_dir():
                continue
            try:
                if next(directory.iterdir(), None) is not None:
                    downloaded.append(item)
            except FileNotFoundError:
                # Steam may replace the item directory while downloading.
                continue
        return downloaded

    def catalog(self, item):
        base = self.cache / item_id(item) / 'mods'
        if base.resolve() != base:
            return {}
        result = {}
        for pattern in ('*/mod.info', '*/common/mod.info', '*/42*/mod.info'):
            for path in base.glob(pattern):
                try:
                    if not path.resolve().is_relative_to(base.resolve()) or path.stat().st_size > 100_000:
                        continue
                    content = path.read_text(errors='replace')
                    ident = mod_id(setting(content, 'id'))
                    result[ident] = list(dict.fromkeys([
                        *result.get(ident, []), *filter(None, re.split(r'[;,]\s*', setting(content, 'require') or '')),
                    ]))
                except (OSError, ValueError):
                    continue
        return result

    def steam_build(self):
        manifest = read(self.install / 'steamapps/appmanifest_380870.acf', '')
        match = re.search(r'"buildid"\s+"([0-9]+)"', manifest, re.I)
        return match[1] if match else None

    def active_mods(self, invocation):
        applied = self.applied()
        if applied.get('invocation') and applied['invocation'] != invocation:
            return {'mods': [], 'workshop': []}
        mods = list(dict.fromkeys(token.lstrip('\\') for token in applied.get('mods', [])))
        if not mods:
            return {'mods': [], 'workshop': []}
        enabled = set(mods)
        mappings = applied.get('mappings')
        if mappings is None:
            mappings = self.pending().get('mappings', {})
        workshop = []
        for item in applied.get('workshop', []):
            if not ITEM.fullmatch(item):
                continue
            try:
                identified = enabled.intersection(mappings.get(item, [])) or enabled.intersection(self.catalog(item))
            except (OSError, ValueError):
                continue
            if identified:
                workshop.append(item)
        return {'mods': mods, 'workshop': workshop}

    def editable_snapshot(self, pending):
        ini, lua = self.documents(pending)
        return {
            'server': {key: setting(ini, key) for key in [*SERVER_FIELDS, 'Mods', 'WorkshopItems', 'Map']},
            'sandbox': {key: setting(lua, key, lua=True) for key in SANDBOX_FIELDS},
            'mappings': pending.get('mappings', {}).copy(),
        }

    def preview(self):
        current = self.view()
        applied = self.applied()
        ini = read(self.ini)
        before_mods = applied.get('mods', entries(setting(ini, 'Mods')))
        before_items = applied.get('workshop', entries(setting(ini, 'WorkshopItems')))
        after_mods = current['mods']
        after_items = current['workshop']
        enabled = {token.lstrip('\\') for token in after_mods}
        missing = {}
        for item in after_items:
            if not ITEM.fullmatch(item):
                continue
            for mod, dependencies in self.catalog(item).items():
                if mod in enabled:
                    needed = [dependency.lstrip('\\') for dependency in dependencies if dependency.lstrip('\\') not in enabled]
                    if needed:
                        missing[mod] = needed
        return {
            'beforeMods': before_mods, 'afterMods': after_mods,
            'addedMods': [token for token in after_mods if token not in before_mods],
            'removedMods': [token for token in before_mods if token not in after_mods],
            'addedItems': [item for item in after_items if item not in before_items],
            'removedItems': [item for item in before_items if item not in after_items],
            'reordered': [token for token in before_mods if token in after_mods] !=
                         [token for token in after_mods if token in before_mods],
            'missing': missing, 'baselineRecorded': 'mods' in applied,
        }

    def order_request(self, request, current):
        if request.get('revision') != current['revision']:
            raise ValueError('Settings changed. Reload this instance and try again.')
        ordered = request.get('modOrder')
        if (not isinstance(ordered, list) or len(ordered) != len(current['mods'])
                or any(not isinstance(token, str) for token in ordered)
                or sorted(ordered) != sorted(current['mods'])):
            raise ValueError('Reorder the existing enabled mods without adding or removing IDs')
        return ordered

    def suggest_order(self, request):
        current = self.view()
        ordered = self.order_request(request, current)
        startup = json.loads(read(self.state / 'startup.json', '{}'))
        if startup.get('steamBuild') and startup['steamBuild'] != current['steamBuild']:
            version = None
        else:
            version = startup.get('version')
            if not version:
                applied = self.applied()
                if not applied.get('steamBuild') or applied['steamBuild'] == current['steamBuild']:
                    version = applied.get('version')
        roots = [self.cache / item / 'mods' for item in current['workshop'] if ITEM.fullmatch(item)]
        roots.append(self.data / 'mods')
        metadata, ambiguous = mod_order.scan(roots, version, setting, mod_id)
        suggestion = mod_order.recommend(ordered, metadata, ambiguous)
        suggestion['version'] = version
        return suggestion

    def stage(self, request):
        current = self.view()
        if request.get('revision') != current['revision']:
            raise ValueError('Settings changed. Reload this instance and try again.')
        next_state = self.pending()
        before = self.editable_snapshot(next_state)
        restore = request.get('restoreHistory')
        if restore is not None:
            saved = next((entry['before'] for entry in next_state.get('history', []) if entry['id'] == restore), None)
            if saved is None:
                raise ValueError('Configuration history entry was not found')
            mod_fields = ('Mods', 'WorkshopItems', 'Map')
            if (current['hasWorld'] and any(saved['server'].get(key) != before['server'].get(key) for key in mod_fields)
                    and request.get('confirmed') is not True):
                raise ValueError('Confirm that restoring the previous mod configuration can affect this world')
            for kind in ('server', 'sandbox'):
                for key, value in saved[kind].items():
                    if value is not None and before[kind].get(key) is not None and before[kind][key] != value:
                        next_state.setdefault(kind, {})[key] = value
            next_state['mappings'] = saved.get('mappings', {})
        for kind, schema in [('server', SERVER_FIELDS), ('sandbox', SANDBOX_FIELDS)]:
            for key, value in request.get(kind, {}).items():
                if key not in schema:
                    raise ValueError('Unsupported setting')
                formatted = field(value, schema[key])
                if current[kind][key] != formatted:
                    next_state.setdefault(kind, {})[key] = formatted
        if 'modOrder' in request:
            if 'workshop' in request:
                raise ValueError('Save mod order and Workshop changes separately')
            ordered = self.order_request(request, current)
            if ordered != current['mods']:
                server = next_state.setdefault('server', {})
                if ordered == entries(setting(read(self.ini), 'Mods')):
                    server.pop('Mods', None)
                else:
                    server['Mods'] = ';'.join(ordered)
        if 'workshop' in request:
            self.stage_workshop(current, next_state, request['workshop'])
        after = self.editable_snapshot(next_state)
        diff = [{'section': kind, 'key': key, 'before': value, 'after': after[kind][key]}
                for kind in ('server', 'sandbox') for key, value in before[kind].items()
                if value != after[kind][key]]
        if diff:
            record = {'id': str(time.time_ns()), 'time': int(time.time()), 'actor': request.get('actor', 'operator'),
                      'before': before, 'diff': diff}
            next_state['history'] = [record, *next_state.get('history', [])][:30]
        atomic(self.state / 'pending.json', json.dumps(next_state))
        return self.view()

    def stage_workshop(self, current, next_state, edit):
        item = item_id(edit['id'])
        action = edit['action']
        if action not in ('install', 'enable', 'disable', 'remove', 'configure'):
            raise ValueError('Invalid Workshop action')

        def read_ids(key):
            values = edit.get(key, [])
            if not isinstance(values, list) or len(values) > 150:
                raise ValueError('Invalid mod selection')
            return list(dict.fromkeys(map(mod_id, values)))

        chosen = read_ids('ids')
        if action in ('enable', 'disable') and not chosen:
            raise ValueError('Select at least one in-game ID')
        mappings = next_state.setdefault('mappings', {})
        known = list(dict.fromkeys([*self.catalog(item), *mappings.get(item, [])]))
        managed = read_ids('managedIds') if action == 'configure' else []
        workshop = current['workshop'].copy()
        mods = current['mods'].copy()
        enabled = {token.lstrip('\\') for token in mods}
        removals = set()
        if action == 'remove':
            removals = {*known, *chosen}
        elif action == 'disable':
            removals = set(chosen)
        elif action == 'configure' and item in workshop:
            removals = set(managed).difference(chosen)

        if action in ('disable', 'remove') and item not in workshop:
            raise ValueError('This item is outside the configured Workshop list')
        if action == 'remove' and mods and not removals and edit.get('confirmedUnmapped') is not True:
            raise ValueError('Identify the enabled IDs from this item or confirm it has none')
        if (action == 'remove' or removals.intersection(enabled)) and current['hasWorld'] and edit.get('confirmed') is not True:
            raise ValueError('Confirm that disabling or removing mods can damage this world')

        removing_enabled = removals.intersection(enabled)
        if removing_enabled:
            for other in workshop:
                if other == item or not ITEM.fullmatch(other):
                    continue
                linked = {*mappings.get(other, []), *self.catalog(other)}
                if linked.intersection(removing_enabled):
                    raise ValueError(f'A selected in-game ID is also provided by installed item {other}')
            mods = [token for token in mods if token.lstrip('\\') not in removing_enabled]

        if action == 'remove':
            workshop = [value for value in workshop if value != item]
            mappings.pop(item, None)
        else:
            mappings[item] = list(dict.fromkeys([*known, *managed, *chosen]))
            if action in ('install', 'enable', 'configure') and item not in workshop:
                workshop.append(item)
            if action in ('enable', 'configure'):
                mods.extend('\\' + key for key in chosen if key not in enabled)

        server = next_state.setdefault('server', {})
        if workshop != current['workshop']:
            server['WorkshopItems'] = ';'.join(workshop)
        if mods != current['mods']:
            server['Mods'] = ';'.join(mods)

    def prepare(self):
        changes = self.pending()
        ini, lua = self.documents(changes)
        self.check_ports(ini)
        for path, desired in ((self.ini, ini), (self.lua, lua)):
            before = read(path, '')
            if before != desired:
                backup = self.state / f'{path.name}.{time.time_ns()}.bak'
                atomic(backup, before)
                atomic(path, desired)
        return changes, {
            'workshop': entries(setting(ini, 'WorkshopItems')),
            'mods': entries(setting(ini, 'Mods')),
            'started': int(time.time()),
            'invocation': os.environ.get('INVOCATION_ID'),
            'mappings': changes.get('mappings', {}),
            'steamBuild': self.steam_build(),
        }

    def delete_cache(self, item):
        item = item_id(item)
        current = self.view()
        if item in current['workshop'] or item in (current['appliedWorkshop'] or []) or item in entries(setting(read(self.ini), 'WorkshopItems')):
            raise ValueError('Remove the item and apply the change before clearing its cache')
        if self.cache.resolve() != self.cache or self.cache.is_symlink():
            raise ValueError('Expected a private, non-symlinked Workshop cache')
        cached = self.cache / item
        if cached.is_symlink() or not cached.is_dir():
            raise ValueError('Cached item directory was not found')
        quarantine = self.cache.parent / f'.pz-console-removed-{item}-{time.time_ns()}'
        cached.rename(quarantine)
        try:
            shutil.rmtree(quarantine)
        except OSError as error:
            raise ValueError(f'Cache moved aside but deletion failed: {quarantine.name}') from error


def notify(message):
    address = os.environ.get('NOTIFY_SOCKET')
    if address:
        with socket.socket(socket.AF_UNIX, socket.SOCK_DGRAM) as sock:
            sock.sendto(message.encode(), '\0' + address[1:] if address.startswith('@') else address)


def console_command(value):
    if not isinstance(value, str) or re.search(r'[\x00-\x1f\x7f-\x9f\u2028\u2029]', value):
        raise ValueError('Enter a single game console command')
    command = value.strip().removeprefix('/').lstrip()
    if not command or len(command.encode()) > 1000:
        raise ValueError('Enter a game command up to 1000 bytes')
    verb = command.split(maxsplit=1)[0].strip('\'"').casefold()
    if verb in {'exit', 'quit', 'restart', 'shutdown', 'stop'}:
        raise ValueError('Use the dashboard Stop or Restart button for game shutdown')
    return command


class GameConsole:
    def __init__(self, ready, send):
        self.ready = ready
        self.send = send
        self.lock = threading.RLock()
        self.stream = token_hex(8)
        self.entries = deque(maxlen=160)
        self.sequence = 0

    def _append(self, line):
        self.sequence += 1
        text = line.rstrip('\r\n')
        if len(text) > 3000:
            text = text[:3000] + '…'
        self.entries.append({'id': self.sequence, 'line': text})

    def record(self, line):
        with self.lock:
            self._append(line)

    def handle(self, request):
        with self.lock:
            action = request.get('action')
            if action == 'consoleOutput':
                after = request.get('after', 0)
                if request.get('stream') != self.stream or type(after) is not int or after < 0:
                    after = 0
                return {'stream': self.stream, 'ready': self.ready(),
                        'entries': [entry for entry in self.entries if entry['id'] > after]}
            if action == 'consoleCommand':
                command = console_command(request.get('command'))
                if not self.ready():
                    raise ValueError('Wait for the game to finish starting before sending commands')
                try:
                    self.send(command + '\n')
                except (BrokenPipeError, BlockingIOError) as error:
                    raise ValueError('The game console is busy or has closed its input') from error
                self._append('> Command sent from the dashboard')
                return {'sent': True}
            raise ValueError('Unknown game console action')

    @contextlib.contextmanager
    def listen(self, runtime):
        if not runtime:
            yield
            return
        path = Path(runtime) / 'console.sock'
        path.unlink(missing_ok=True)
        console = self

        class Handler(socketserver.StreamRequestHandler):
            timeout = 2

            def handle(self):
                try:
                    packet = self.rfile.readline(4097)
                    if not packet or len(packet) > 4096:
                        raise ValueError('Invalid game console request')
                    request = json.loads(packet)
                    if not isinstance(request, dict):
                        raise ValueError('Invalid game console request')
                    reply = {'result': console.handle(request)}
                except (ValueError, OSError) as error:
                    reply = {'error': str(error)}
                try:
                    self.wfile.write(json.dumps(reply, ensure_ascii=False).encode() + b'\n')
                except OSError:
                    pass

        with socketserver.UnixStreamServer(str(path), Handler) as server:
            path.chmod(0o600)
            worker = threading.Thread(target=server.serve_forever, kwargs={'poll_interval': .1}, daemon=True)
            worker.start()
            try:
                yield
            finally:
                server.shutdown()
                worker.join()
                path.unlink(missing_ok=True)


def console_rpc(path, request):
    try:
        with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as client:
            client.settimeout(4)
            client.connect(str(path))
            client.sendall(json.dumps(request, ensure_ascii=False).encode() + b'\n')
            with client.makefile('rb') as response:
                reply = json.loads(response.readline(2_000_001))
    except (FileNotFoundError, ConnectionRefusedError) as error:
        raise ValueError('Game console offline. Start the instance with the updated systemd unit to connect.') from error
    if 'error' in reply:
        raise ValueError(reply['error'])
    return reply['result']


def remaining_changes(prepared, latest):
    remaining = {'mappings': latest.get('mappings', {})}
    if latest.get('history'):
        remaining['history'] = latest['history']
    for kind in ('server', 'sandbox'):
        unapplied = {key: value for key, value in latest.get(kind, {}).items()
                     if prepared.get(kind, {}).get(key) != value}
        if unapplied:
            remaining[kind] = unapplied
    return remaining


def serve(instance):
    with instance.lock('game.lock', fcntl.LOCK_EX | fcntl.LOCK_NB):
        stopping = False
        ready = False
        game = None

        def send(text):
            os.write(game.stdin.fileno(), text.encode())

        console = GameConsole(lambda: ready and not stopping and game.poll() is None, send)

        def request_shutdown():
            if game is None or game.poll() is not None:
                return
            try:
                if ready:
                    with console.lock:
                        if select.select([], [game.stdin], [], 2)[1]:
                            send('save\nquit\n')
                        else:
                            print('Game console input did not drain for save and quit', flush=True)
                else:
                    os.killpg(game.pid, signal.SIGTERM)
                    signal.setitimer(signal.ITIMER_REAL, 15)
            except OSError:
                pass

        def finish_cancel(*_):
            if game is not None:
                try:
                    os.killpg(game.pid, signal.SIGKILL)
                except ProcessLookupError:
                    pass

        def stop(*_):
            nonlocal stopping
            if stopping:
                return
            stopping = True
            notify('STOPPING=1\nSTATUS=' + ('Saving and shutting down' if ready else 'Cancelling startup'))
            request_shutdown()

        signal.signal(signal.SIGTERM, stop)
        signal.signal(signal.SIGALRM, finish_cancel)
        with instance.lock('config.lock'):
            staged = instance.pending()
            pending = staged.get('server', {})
            old = instance.applied()
            build = instance.steam_build()
            mod_changes = set(pending).intersection({'Mods', 'WorkshopItems', 'Map'})
            build_changed = build and old.get('steamBuild') and build != old['steamBuild']
            next_ini, _ = instance.documents(staged)
            instance.check_ports(next_ini)
            workshop = entries(setting(next_ini, 'WorkshopItems'))
            if (mod_changes or build_changed or workshop) and (instance.data / 'Saves/Multiplayer' / instance.name).is_dir():
                reason = ('before applying game update' if build_changed else 'before mod changes' if mod_changes
                          else 'before Steam Workshop check on startup')
                backup = maintenance.backup(instance, reason, atomic)
                print(f"Backup complete: {backup['id']}", flush=True)
            changes, applied = instance.prepare()
            atomic(instance.state / 'startup.json', json.dumps({'steamBuild': build, 'invocation': applied.get('invocation')}))
        if stopping:
            return 0
        bootstrap = instance.state / 'first-admin-password'
        password = read(bootstrap, '')
        game = subprocess.Popen(
            ['./start-server.sh', '-servername', instance.name, '-cachedir=' + str(instance.data)],
            cwd=instance.install, stdin=subprocess.PIPE, stdout=subprocess.PIPE,
            stderr=subprocess.STDOUT, text=True, errors='replace', bufsize=1, start_new_session=True,
        )
        os.set_blocking(game.stdin.fileno(), False)
        if stopping:
            request_shutdown()
        startup_failed = False
        with console.listen(os.environ.get('RUNTIME_DIRECTORY')):
            for line in game.stdout:
                output = line.replace(password, '[redacted]') if password else line
                print(output, end='', flush=True)
                console.record(output)
                version = GAME_VERSION.search(line)
                if version and not applied.get('version'):
                    applied['version'] = version[1]
                    atomic(instance.state / 'startup.json', json.dumps({
                        'version': version[1], 'steamBuild': build, 'invocation': applied.get('invocation'),
                    }))
                if stopping or startup_failed:
                    continue
                if not ready and PORT_IN_USE.search(line):
                    ports = instance.config['ports']
                    print(
                        f"Zomboid startup failed: RakNet code 5 means a game port is already in use. "
                        f"Check UDP listeners on {ports['DefaultPort']} and {ports['UDPPort']} (for example, an old tmux server).",
                        flush=True,
                    )
                    startup_failed = True
                    request_shutdown()
                    continue
                if not ready and ('Enter new administrator password:' in line or 'Confirm the password:' in line):
                    if not password:
                        print('Zomboid startup failed: game is prompting for an initial admin password. Initialize this instance in an interactive game console.', flush=True)
                        startup_failed = True
                        request_shutdown()
                        continue
                    send(password + '\n')
                if not ready and READY.search(line):
                    ready = True
                    with instance.lock('config.lock'):
                        latest = instance.pending()
                        atomic(instance.state / 'applied.json', json.dumps(applied))
                        atomic(instance.state / 'pending.json', json.dumps(remaining_changes(changes, latest)))
                        bootstrap.unlink(missing_ok=True)
                    if not stopping:
                        notify('READY=1\nSTATUS=Server ready')
        code = game.wait()
        signal.setitimer(signal.ITIMER_REAL, 0)
        if startup_failed or not stopping:
            return 1
        return code if ready else 0


def main():
    mode, name = sys.argv[1:]
    instance = Instance(name)
    if mode == 'serve':
        return serve(instance)
    if mode == 'backup':
        with instance.lock('game.lock', fcntl.LOCK_EX | fcntl.LOCK_NB), instance.lock('config.lock'):
            print(json.dumps(maintenance.backup(instance, 'operator backup', atomic)))
        return 0
    if mode == 'restore':
        request = json.loads(sys.stdin.buffer.read(4097))
        target, ports, new_name = Path(request['target']), request['ports'], request['name']
        expected = Path('/var/lib/pz-servers') / new_name / 'data'
        if not NAME.fullmatch(new_name) or target != expected or target.resolve() != expected:
            raise ValueError('Restore target must be a fresh managed data directory')
        maintenance.restore(instance, request['backup'], target, new_name)
        ini = target / 'Server' / f'{new_name}.ini'
        content = read(ini)
        for key, value in {**ports, 'Public': 'false', 'Open': 'false', 'UPnP': 'false', 'RCONPassword': ''}.items():
            if setting(content, key) is None:
                content += f'\n{key}={value}\n'
            else:
                content = setting(content, key, value=str(value))
        atomic(ini, content)
        return 0
    if mode != 'rpc':
        raise ValueError('Invalid entry point')
    request = json.loads(sys.stdin.buffer.read(65537))
    action = request['action']
    if action in ('consoleOutput', 'consoleCommand'):
        result = console_rpc(Path('/run') / f'zomboid-{name}' / 'console.sock', request)
    elif action == 'workshopDownloads':
        result = instance.downloaded_items(request.get('ids'))
    elif action == 'backupNow':
        with instance.lock('game.lock', fcntl.LOCK_EX | fcntl.LOCK_NB), instance.lock('config.lock'):
            result = maintenance.backup(instance, 'dashboard backup', atomic)
    elif action == 'deleteCache':
        with instance.lock('game.lock', fcntl.LOCK_EX | fcntl.LOCK_NB), instance.lock('config.lock'):
            instance.delete_cache(request['id'])
            result = {'deleted': True}
    else:
        with instance.lock('config.lock'):
            if action == 'view':
                result = instance.view()
            elif action == 'maintenance':
                result = {'backups': maintenance.backups(instance), 'steamBuild': instance.steam_build(),
                          'startup': json.loads(read(instance.state / 'startup.json', '{}'))}
            elif action == 'buildInfo':
                result = {'steamBuild': instance.steam_build(),
                          'startup': json.loads(read(instance.state / 'startup.json', '{}'))}
            elif action == 'preview':
                result = instance.preview()
            elif action == 'suggestOrder':
                result = instance.suggest_order(request)
            elif action == 'history':
                result = [{key: value for key, value in entry.items() if key != 'before'}
                          for entry in instance.pending().get('history', [])]
            elif action == 'catalog':
                result = instance.catalog(request['id'])
            elif action == 'activeMods':
                result = instance.active_mods(request.get('invocation'))
            elif action == 'stage':
                result = instance.stage(request)
            else:
                raise ValueError('Invalid file operation')
    print(json.dumps({'result': result}))
    return 0


if __name__ == '__main__':
    try:
        sys.exit(main())
    except (ValueError, OSError, KeyError, StopIteration, TypeError) as error:
        if len(sys.argv) > 1 and sys.argv[1] == 'rpc':
            print(json.dumps({'error': str(error)}))
            sys.exit(0)
        print(f'Zomboid startup failed: {error}', file=sys.stderr)
        sys.exit(1)
