const $ = id => document.getElementById(id);
let selected = '';
let instances = [];
let config;
let tab = 'game-console';
let operationsTab = 'game-console';
const operationsViews = new Set(['game-console', 'players', 'maintenance', 'resources']);
let updateData;
let pendingUpdateCheck = false;
let mode = 'featured';
let page = 1;
let pages = 0;
let viewToken = 0;
let searchToken = 0;
let workshopDownloads = {};
let itemToken = 0;
let currentItem;
let session = false;
let syncing = false;
let resourceRequest = false;
let resourceReceived = 0;
let confirmOpen = false;
let consoleView = { entries: [] };
const workshopNames = new Map();
const requestedNames = new Map();
const orderDrafts = new Map();
const orderRequests = new Set();
let modActivity = {};
const featureRequests = new Map();
let restoreSelection;
let permissionsInstance;

function element(tag, content, className) {
  const node = document.createElement(tag);
  if (content != null) node.textContent = content;
  if (className) node.className = className;
  return node;
}

function message(text, error = false) {
  $('message').hidden = !text;
  $('message').textContent = text;
  $('message').className = error ? 'error' : '';
}

async function api(path, data, signal) {
  const response = await fetch('/api/' + path, data === undefined ? { signal } : {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-PZ-Request': '1' },
    body: JSON.stringify(data),
  });
  const result = await response.json();
  if (response.status === 401 && path !== 'login') showLogin();
  if (!response.ok) throw new Error(result.error ?? 'Request failed');
  return result;
}

function endpoint(action, name = selected) {
  return 'instances/' + encodeURIComponent(name) + '/' + action;
}

function showLogin() {
  session = false;
  ++viewToken;
  ++searchToken;
  ++itemToken;
  $('item-dialog').close();
  currentItem = undefined;
  resetConsole();
  $('confirm').close();
  $('create-dialog').close();
  $('restore-dialog').close();
  $('player-permissions-dialog').close();
  $('login').hidden = false;
  $('dashboard').hidden = true;
  $('logout').hidden = true;
  $('dashboard-version').hidden = true;
}

function showDashboard() {
  session = true;
  $('login').hidden = true;
  $('dashboard').hidden = false;
  $('logout').hidden = false;
  showTab(tabFromLocation(), false);
  if (tab !== 'updates') void refreshUpdates();
}

function tabFromLocation() {
  const view = $(location.hash.slice(1));
  return view?.parentElement === $('dashboard') && view.classList.contains('tab') ? view.id : 'game-console';
}

function showTab(next, record = true) {
  if (record && location.hash !== '#' + next) history.pushState(null, '', '#' + next);
  tab = next;
  const operations = operationsViews.has(next);
  if (operations) operationsTab = next;
  $('operations-nav').hidden = !operations;
  for (const link of $('navigation').querySelectorAll('a')) {
    const group = link.dataset.page === 'operations';
    if (group) link.setAttribute('href', '#' + operationsTab);
    if (group ? operations : link.dataset.tab === next) link.setAttribute('aria-current', 'page');
    else link.removeAttribute('aria-current');
  }
  for (const link of $('operations-nav').querySelectorAll('a')) {
    if (link.dataset.tab === next) link.setAttribute('aria-current', 'location');
    else link.removeAttribute('aria-current');
  }
  for (const panel of document.querySelectorAll('#dashboard > .tab')) panel.hidden = panel.id !== next;
  if (next === 'workshop') {
    if (!$('results').childElementCount) void search();
    else void refreshWorkshopDownloads();
  }
  if (next === 'updates') void refreshUpdates();
  if (next === 'game-console') void refreshLogs().catch(error => message(error.message, true));
  if (next === 'mods') {
    renderWorkshopItems();
    refreshModHighlights();
  }
  if (next === 'game-console') void refreshConsole();
  if (['maintenance', 'players', 'settings', 'mods'].includes(next)) void refreshFeature(next);
  if (next === 'resources') {
    renderResourceInstances();
    void refreshResources();
  }
}

function list(target, items, fallback = '') {
  $(target).replaceChildren(...(items.length ? items : [fallback]).filter(Boolean).map(value => element('li', value)));
}

async function select(name) {
  if (name !== selected) {
    resetConsole();
    $('player-permissions-dialog').close();
  }
  selected = name;
  if (tab === 'game-console') void refreshConsole();
  $('instance').value = name;
  $('item-dialog').close();
  currentItem = undefined;
  ++itemToken;
  config = undefined;
  showOrderSuggestion('');
  $('journal').textContent = '';
  $('problems').hidden = true;
  $('downloads').hidden = true;
  $('activity-panel').hidden = !name;
  $('startup-diagnostics').hidden = true;
  $('build-status').textContent = '';
  $('backup-list').replaceChildren();
  $('jobs-list').replaceChildren();
  $('last-backup').textContent = '';
  $('online-players').replaceChildren();
  $('player-count').textContent = '';
  $('config-history').replaceChildren();
  $('mod-preview-lines').textContent = '';
  $('mod-failures').hidden = true;
  renderConfig();
  renderInstances();
  const token = ++viewToken;
  if (!name) return;
  try {
    const data = await api(endpoint('config', name));
    if (token !== viewToken) return;
    config = data;
    renderConfig();
    if (tab === 'game-console') await refreshLogs();
    else void refreshFeature(tab);
  } catch (error) {
    if (token === viewToken) message(error.message, true);
  }
}

function stateLabel(state) {
  return ({ running: 'Ready to join', starting: 'Starting', stopping: 'Stopping',
    stopped: 'Stopped', failed: 'Failed', unavailable: 'Unavailable' })[state] ?? state;
}

function renderInstances() {
  const picker = $('instance');
  const labels = instances.map(({ name, state }) => name + ' · ' + stateLabel(state));
  if (picker.length !== instances.length || instances.some(({ name }, index) =>
    picker.options[index].value !== name || picker.options[index].text !== labels[index])) {
    picker.replaceChildren(...instances.map(({ name }, index) => new Option(labels[index], name)));
  }
  if (picker.value !== selected) picker.value = selected;
  $('instances').replaceChildren(...instances.map(instance => {
    const row = element('li');
    const button = element('button', instance.name + ' · ', 'secondary');
    button.append(element('span', stateLabel(instance.state), 'status ' + instance.state));
    button.setAttribute('aria-pressed', String(selected === instance.name));
    button.onclick = () => void select(instance.name);
    row.append(button);
    return row;
  }));
  const active = instances.find(instance => instance.name === selected);
  const status = $('selected-status');
  status.hidden = !active;
  status.textContent = active ? stateLabel(active.state) : '';
  status.className = active ? 'status ' + active.state : '';
  for (const button of $('actions').querySelectorAll('[data-action]')) {
    if (button.dataset.action === 'cancel') {
      button.hidden = !active?.canCancel;
      button.disabled = !active?.canCancel;
      continue;
    }
    button.disabled = !active || active.state === 'unavailable' || active.busy || (button.dataset.action === 'start' && active.state === 'running')
      || (button.dataset.action === 'stop' && active.state === 'stopped');
  }
  $('operation').textContent = active?.error ?? '';
  $('operation').hidden = !active?.error;
}

async function sync() {
  if (syncing) return;
  syncing = true;
  try {
    const previous = instances.find(instance => instance.name === selected);
    const { instances: updated, categories } = await api('instances');
    instances = updated;
    if (tab === 'mods') refreshModHighlights();
    if (tab === 'resources') renderResourceInstances();
    if (!session) showDashboard();
    if ($('categories').options.length === 1) {
      for (const category of categories) $('categories').add(element('option', category));
    }
    const active = instances.find(instance => instance.name === selected);
    if (!active) {
      if (instances.length) await select(instances[0].name);
      else {
        renderInstances();
        $('journal').textContent = 'No instances are registered.';
      }
    } else {
      renderInstances();
      if ((previous?.busy || previous?.invocation !== active.invocation)
        && !active.busy && !$('settings-form').matches(':focus-within') && !$('item-dialog').open) {
        const name = selected;
        const data = await api(endpoint('config', name));
        if (selected === name) {
          config = data;
          renderConfig();
        }
      }
      if (tab === 'game-console') await refreshLogs();
    }
  } finally {
    syncing = false;
  }
}

function bytes(value) {
  if (value == null) return '—';
  if (value < 1024 ** 3) return (value / 1024 ** 2).toFixed(0) + ' MiB';
  return (value / 1024 ** 3).toFixed(1) + ' GiB';
}

function duration(seconds) {
  if (seconds < 60) return Math.floor(seconds) + 's';
  if (seconds < 3600) return Math.floor(seconds / 60) + 'm';
  const hours = Math.floor(seconds / 3600);
  return hours < 24 ? hours + 'h ' + Math.floor(seconds / 60 % 60) + 'm' : Math.floor(hours / 24) + 'd ' + hours % 24 + 'h';
}

function percent(value) {
  return value == null ? '—' : value.toFixed(1) + '%';
}

function meterCard(title, value, fraction, note) {
  const card = element('article', null, 'resource-card');
  card.append(element('h3', title), element('strong', value));
  if (fraction !== null) {
    const meter = element('meter');
    meter.max = 1;
    meter.value = Math.min(1, Math.max(0, fraction));
    meter.high = .9;
    meter.optimum = 0;
    meter.setAttribute('aria-label', title);
    card.append(meter);
  }
  if (note) card.append(element('small', note));
  return card;
}

function renderResourceInstances() {
  const rows = instances.map(instance => {
    const row = element('tr');
    const label = element('th', instance.name);
    label.scope = 'row';
    row.append(label, element('td', stateLabel(instance.state), 'status ' + instance.state),
      element('td', percent(instance.resources?.cpu)), element('td', bytes(instance.resources?.memory)),
      element('td', instance.resources?.tasks?.toLocaleString() ?? '—'));
    return row;
  });
  if (!rows.length) {
    const row = element('tr');
    const cell = element('td', 'No registered game instances');
    cell.colSpan = 5;
    row.append(cell);
    rows.push(row);
  }
  $('resource-instances').replaceChildren(...rows);
}

async function refreshResources() {
  if (resourceRequest) return;
  resourceRequest = true;
  try {
    const data = await api('resources', undefined, AbortSignal.timeout(8000));
    resourceReceived = Date.now();
    const usedMemory = Math.max(0, data.memory.total - data.memory.available);
    const cards = [
      meterCard('CPU', percent(data.cpu), data.cpu == null ? null : data.cpu / 100,
        data.cores + ' logical cores · load ' + data.load.map(value => value.toFixed(2)).join(' / ')),
      meterCard('Memory', bytes(usedMemory) + ' / ' + bytes(data.memory.total),
        usedMemory / data.memory.total, bytes(data.memory.available) + ' available'),
    ];
    if (data.memory.swapTotal) {
      const usedSwap = data.memory.swapTotal - data.memory.swapFree;
      cards.push(meterCard('Swap', bytes(usedSwap) + ' / ' + bytes(data.memory.swapTotal), usedSwap / data.memory.swapTotal));
    } else if (data.memory.swapTotal === 0) cards.push(meterCard('Swap', 'No swap configured', null));
    for (const disk of data.disks) {
      if (disk.total <= 0) continue;
      cards.push(meterCard('Storage · ' + disk.path, bytes(disk.available) + ' free',
        1 - disk.available / disk.total, bytes(disk.total) + ' capacity'));
    }
    cards.push(meterCard('Host uptime', data.uptime == null ? 'Unavailable' : duration(data.uptime), null));
    $('resource-cards').replaceChildren(...cards);
    $('resources-status').textContent = 'Updated ' + new Date(data.sampledAt).toLocaleTimeString();
    $('resources-status').className = '';
    $('suspend-status').hidden = !data.suspendSupported;
    $('suspend-status').textContent = data.lastSuspend
      ? data.lastSuspend.detail + ' · ' + new Date(data.lastSuspend.time).toLocaleString()
      : 'No host suspend recorded by the dashboard.';
  } catch {
    $('resources-status').textContent = resourceReceived
      ? 'Host readings unavailable. Showing the last available sample.'
      : 'Host readings unavailable. Waiting for the first sample.';
    $('resources-status').className = 'error';
  } finally {
    resourceRequest = false;
  }
}

$('resources-refresh').onclick = () => {
  void refreshResources();
  void sync().catch(error => message(error.message, true));
};

const fields = {
  DayLength: {
    label: 'Day length', type: 'number',
    help: 'Real time needed for one in-game day. Longer days give players more time before nightfall.',
    options: ['15 minutes', '30 minutes', '1 hour', '1 hour 30 minutes',
      ...Array.from({ length: 22 }, (_, index) => (index + 2) + ' hours'), 'Real time (24 hours)'],
  },
  StartMonth: {
    label: 'Starting month', type: 'number',
    help: 'Sets the starting season for a new world, affecting weather and growing conditions.',
    options: ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'],
  },
  WaterShut: {
    label: 'Water shutoff window', type: 'number',
    help: 'The preset window for when plumbing stops supplying fresh water.',
    options: ['Instant', '0–30 days', '0–2 months', '0–6 months', '0–1 year', '0–5 years', '2–6 months', '6–12 months', 'Disabled'],
  },
  ElecShut: {
    label: 'Electricity shutoff window', type: 'number',
    help: 'The preset window for when the power grid goes down. Generators can supply power afterward.',
    options: ['Instant', '14–30 days', '14 days–2 months', '14 days–6 months', '14 days–1 year', '14 days–5 years', '2–6 months', '6–12 months', 'Disabled'],
  },
  Zombies: {
    label: 'Zombie population', type: 'number',
    help: 'Sets the zombie count tier. Advanced population multipliers also affect how many zombies spawn.',
    options: ['Insane', 'Very high', 'High', 'Normal', 'Low', 'None'],
  },
  LootRespawn: {
    label: 'Loot respawn preset', type: 'number',
    help: 'The legacy interval for eligible looted containers to refill.',
    options: ['Never', 'Every day', 'Every week', 'Every month', 'Every two months'],
  },
  HoursForLootRespawn: {
    label: 'Hours for loot respawn', type: 'number', min: 0, max: 2147483647,
    help: 'In-game hours before eligible looted containers can refill. Use 0 to disable respawn or 72 for three in-game days.',
  },
  MultiHitZombies: {
    label: 'Weapon multi-hit', type: 'boolean',
    help: 'Allows compatible melee weapons to hit more than one zombie per swing.',
  },
  EnableVehicles: {
    label: 'Enable vehicles', type: 'boolean',
    help: 'Controls whether vehicles spawn in the world.',
  },
  PauseEmpty: {
    label: 'Pause when empty', type: 'boolean',
    help: 'Pauses world time while nobody is connected. The server stays online.',
  },
  PublicName: {
    label: 'Public name', type: 'text',
    help: 'Name players see in the game’s public server list.',
  },
  PublicDescription: {
    label: 'Public description', type: 'text',
    help: 'Description shown with your game server listing, such as the server’s rules or play style.',
  },
  MaxPlayers: {
    label: 'Max players', type: 'number', min: 1, max: 100,
    help: 'Maximum number of players who can be connected to the game at once.',
  },
  Public: {
    label: 'List publicly', type: 'boolean',
    help: 'Shows the game in the public multiplayer browser. Players with the address can still connect if other access rules allow it.',
  },
  Open: {
    label: 'Allow new player accounts', type: 'boolean',
    help: 'On lets new players create an account when joining. Off requires an existing allowlisted account.',
  },
  PVP: {
    label: 'Player vs. player', type: 'boolean',
    help: 'Allows players to attack each other, subject to the game server’s safety settings.',
  },
  UPnP: {
    label: 'Automatic router port mapping (UPnP)', type: 'boolean',
    help: 'Asks a compatible router to forward the game ports. This setting applies to the game.',
  },
};

function settingLabel(key) {
  return fields[key]?.label ?? key;
}

function settingValueLabel(key, value) {
  if (value == null) return '—';
  const field = fields[key];
  if (field?.type === 'boolean') return value === 'true' ? 'On' : value === 'false' ? 'Off' : value;
  return field?.options?.[Number(value) - 1] ?? value;
}

function settingInput(key, value) {
  const field = fields[key];
  const options = field.type === 'boolean' ? [['true', 'On'], ['false', 'Off']]
    : field.options?.map((label, index) => [String(index + 1), label]);
  if (options) {
    const input = element('select');
    if (!options.some(([option]) => option === value)) options.unshift([value, 'Current value (' + value + ')']);
    for (const [optionValue, optionLabel] of options) {
      const option = element('option', optionLabel);
      option.value = optionValue;
      input.add(option);
    }
    return input;
  }
  const input = element('input');
  input.type = field.type;
  if (field.type === 'text') input.maxLength = 250;
  else {
    input.required = true;
    input.min = field.min;
    input.max = field.max;
    input.step = '1';
  }
  return input;
}

function renderConfig() {
  $('pending').hidden = !config;
  $('pending').classList.toggle('has-changes', Boolean(config?.pending));
  $('pending').textContent = config?.pending ? 'Changes saved · apply with Start or Restart' : 'No changes queued';
  $('settings-form').querySelector('button').disabled = !config;
  $('fields').replaceChildren();
  const groups = {
    Gameplay: ['DayLength', 'StartMonth', 'WaterShut', 'ElecShut', 'MultiHitZombies', 'EnableVehicles', 'PauseEmpty'],
    Loot: ['HoursForLootRespawn', 'LootRespawn'],
    Zombies: ['Zombies'],
    Multiplayer: ['PublicName', 'PublicDescription', 'MaxPlayers', 'Public', 'Open', 'PVP', 'UPnP'],
  };
  for (const [title, keys] of Object.entries(groups)) {
    if (!config) break;
    const group = element('fieldset');
    group.append(element('legend', title));
    for (const key of keys) {
      if (key === 'LootRespawn' && config.sandbox.HoursForLootRespawn != null) continue;
      const kind = config.sandbox[key] != null ? 'sandbox' : 'server';
      const value = config[kind][key];
      if (value == null) continue;
      const field = fields[key];
      const container = element('div', null, 'setting-field');
      const label = element('label', field.label);
      const input = settingInput(key, value);
      input.id = 'setting-' + key;
      label.htmlFor = input.id;
      input.name = key;
      input.dataset.type = field.type;
      input.dataset.kind = kind;
      input.value = value;
      const help = element('small', field.help, 'setting-help');
      help.id = input.id + '-help';
      const cutoff = config.shutoffDays?.[key];
      if (cutoff != null) {
        help.append(' Saved cutoff day value: ' + cutoff + '. Changing the window leaves this value as-is.');
      }
      input.setAttribute('aria-describedby', help.id);
      container.append(label, input, help);
      if (config.pendingFields?.[kind]?.includes(key)) container.append(element('small', 'Pending restart', 'pending'));
      group.append(container);
    }
    if (group.children.length > 1) $('fields').append(group);
  }
  renderSettingDiff();
  renderWorkshopItems();
  renderModOrder();
  list('map-order', config?.maps ?? [], 'No maps listed');
  const applied = config?.appliedMods;
  $('applied').textContent = applied == null
    ? 'No successful systemd start recorded.'
    : 'Recorded from the Mods setting when the game started.';
  $('applied-mods').replaceChildren(...(applied ?? []).map(token => {
    const row = element('li');
    const name = modEntryName(token);
    name.classList.add('applied-mod-row');
    row.append(name);
    return row;
  }));
  if (applied?.length === 0) list('applied-mods', [], 'No enabled mods');
  if (tab === 'mods') {
    refreshModHighlights();
    if ($('mod-preview').open) void refreshFeature('mods');
  }
  if (tab === 'settings') void refreshFeature('settings');
  if (tab === 'workshop') void refreshWorkshopDownloads();
}

function displayModId(token) {
  return token.replace(/^\\+/, '');
}

function activeModMark() {
  const mark = element('span', '✓', 'active-mod-mark');
  mark.setAttribute('role', 'img');
  mark.setAttribute('aria-label', 'Enabled in the running configuration');
  mark.hidden = true;
  return mark;
}

function modEntryName(token) {
  const name = element('span', displayModId(token), 'mod-entry-name');
  name.dataset.modId = displayModId(token);
  name.append(activeModMark());
  return name;
}

function updateModHighlights() {
  $('active-mod-legend').hidden = !modActivity.mods?.size;
  for (const entry of $('mods').querySelectorAll('[data-mod-id], [data-workshop-id]')) {
    const { modId, workshopId } = entry.dataset;
    const active = Boolean(modId ? modActivity.mods?.has(modId) : modActivity.workshop?.has(workshopId));
    const row = entry.closest('.order-row') ?? entry;
    row.classList.toggle('active-mod-entry', active);
    entry.querySelector('.active-mod-mark').hidden = !active;
    if (entry.tagName === 'BUTTON') {
      const title = entry.querySelector('.workshop-title').textContent;
      entry.setAttribute('aria-label', title + ', Workshop ID ' + workshopId + (active ? ', enabled in the running configuration' : ''));
    }
  }
}

function refreshModHighlights() {
  const instance = instances.find(entry => entry.name === selected);
  const key = config && instance?.state === 'running' ? selected + ':' + (instance.invocation ?? '') : undefined;
  if (key !== modActivity.key) {
    const request = { key };
    modActivity = request;
    if (key) {
      void api(endpoint('mod-status'), undefined, AbortSignal.timeout(10_000)).then(status => {
        if (modActivity !== request) return;
        request.mods = new Set(status.mods);
        request.workshop = new Set(status.workshop);
        updateModHighlights();
      }).catch(() => {
        if (modActivity === request) modActivity = {};
      });
    }
  }
  updateModHighlights();
}

function workshopItemList(target, ids, clickable, fallback) {
  const rows = ids.map(id => {
    const row = element('li');
    const title = workshopNames.get(id) ?? 'Workshop item';
    const name = element(clickable ? 'button' : 'span', null,
      clickable ? 'workshop-item-name secondary' : 'applied-mod-row');
    name.dataset.workshopId = id;
    if (clickable) {
      name.type = 'button';
      name.onclick = () => void openItem(id);
    }
    name.append(element('span', title, 'workshop-title'), activeModMark(), element('small', id, 'workshop-id'));
    row.append(name);
    return row;
  });
  if (!rows.length && fallback) rows.push(element('li', fallback, 'mod-note'));
  $(target).replaceChildren(...rows);
}

function renderWorkshopItems(loadNames = true) {
  const configured = config?.workshop ?? [];
  const applied = config?.appliedWorkshop;
  workshopItemList('configured', configured, true, 'No configured Workshop items');
  $('applied-workshop-heading').hidden = !applied?.length;
  workshopItemList('applied-workshop', applied ?? [], false, '');
  if (loadNames && tab === 'mods') void loadWorkshopNames([...new Set([...configured, ...(applied ?? [])])]);
}

async function loadWorkshopNames(ids) {
  const now = Date.now();
  const missing = ids.filter(id => !workshopNames.has(id) && (requestedNames.get(id) ?? 0) <= now);
  for (const id of missing) requestedNames.set(id, now + 60_000);
  for (let offset = 0; offset < missing.length; offset += 30) {
    const params = new URLSearchParams();
    for (const id of missing.slice(offset, offset + 30)) params.append('id', id);
    try {
      const names = await api('workshop/titles?' + params, undefined, AbortSignal.timeout(9000));
      for (const [id, title] of Object.entries(names)) workshopNames.set(id, title);
      if (tab === 'mods' && session) {
        for (const entry of $('mods').querySelectorAll('[data-workshop-id]')) {
          const title = names[entry.dataset.workshopId];
          if (title) entry.querySelector('.workshop-title').textContent = title;
        }
        updateModHighlights();
      }
    } catch {
      // Keep the item available by its ID while Steam is unreachable.
    }
  }
}

function sameOrder(left, right) {
  return left?.length === right?.length && (left ?? []).every((token, index) => token === right[index]);
}

function renderModOrder(focus) {
  const mods = config?.mods ?? [];
  let draft = orderDrafts.get(selected);
  const changed = draft && !sameOrder(draft.original, mods);
  if (changed && config) {
    orderDrafts.delete(selected);
    draft = undefined;
  }
  const order = config && draft ? draft.order : mods;
  const dirty = !sameOrder(order, mods);
  const sorting = orderRequests.has(selected);
  $('order-actions').hidden = mods.length < 2;
  $('suggest-order').disabled = sorting || Boolean(draft?.saving);
  $('save-order').disabled = !dirty || sorting || Boolean(draft?.saving);
  $('reset-order').disabled = !dirty || sorting || Boolean(draft?.saving);
  $('order-status').textContent = dirty
    ? 'Unsaved order. Save it to use it on the next start or restart.'
    : changed && config ? 'Enabled mods changed. Review the current order before editing again.'
      : config?.appliedMods && sameOrder(mods, config.appliedMods)
        ? 'Matches the configuration used at the last successful start.'
        : 'This is the Mods order the game will receive on the next start.';
  $('mod-order').replaceChildren(...order.map((token, index) => {
    const row = element('li');
    const layout = element('div', null, 'order-row');
    const controls = element('div', null, 'order-controls');
    const label = displayModId(token);
    for (const [direction, text] of [[-1, 'Up'], [1, 'Down']]) {
      const button = element('button', text, 'secondary');
      button.type = 'button';
      button.dataset.direction = direction;
      button.setAttribute('aria-label', 'Move ' + label + ' ' + text.toLowerCase());
      const target = index + direction;
      button.disabled = sorting || Boolean(draft?.saving) || target < 0 || target >= order.length;
      button.onclick = () => {
        const updated = [...order];
        [updated[index], updated[target]] = [updated[target], updated[index]];
        orderDrafts.set(selected, { original: mods, order: updated });
        showOrderSuggestion('');
        renderModOrder({ index: target, direction });
      };
      controls.append(button);
    }
    if (mods.length < 2) controls.hidden = true;
    layout.append(modEntryName(token), controls);
    row.append(layout);
    return row;
  }));
  if (!order.length) list('mod-order', [], 'No enabled mods');
  updateModHighlights();
  if (focus) {
    const row = $('mod-order').children[focus.index];
    const moved = row?.querySelector('[data-direction="' + focus.direction + '"]:enabled');
    (moved ?? row?.querySelector('button:enabled'))?.focus();
  }
}

function showOrderSuggestion(text, notes = []) {
  const status = $('order-suggestion-status');
  status.textContent = text;
  status.hidden = !text;
  $('order-suggestion-details').hidden = !notes.length;
  $('order-suggestion-details').open = Boolean(notes.length);
  list('order-suggestion-notes', notes);
}

$('suggest-order').onclick = async () => {
  const name = selected;
  const revision = config?.revision;
  const draft = orderDrafts.get(name);
  if (!config || orderRequests.has(name) || draft?.saving) return;
  const original = config.mods;
  const order = draft?.order ?? original;
  orderRequests.add(name);
  showOrderSuggestion('Reading load-order rules from the installed mods…');
  renderModOrder();
  try {
    const result = await api(endpoint('suggest-order', name), { revision, modOrder: order });
    if (name !== selected) return;
    if (revision !== config?.revision || draft !== orderDrafts.get(name)) {
      showOrderSuggestion('The mod configuration changed. Run the suggestion again.');
      return;
    }
    const notes = [];
    if (result.cycle.length) notes.push('Conflicting order rules form a cycle: ' + result.cycle.join(' → '));
    for (const [mod, requirements] of Object.entries(result.missing)) {
      notes.push(mod + ' requires ' + requirements.join(', ') + ', which are absent from the enabled list.');
    }
    for (const [left, right] of result.conflicts) notes.push(left + ' and ' + right + ' declare an incompatibility.');
    if (result.ambiguous.length) notes.push('Conflicting metadata for: ' + result.ambiguous.join(', ') + '.');
    if (result.unknown.length) notes.push('No readable Build 42 metadata for: ' + result.unknown.join(', ') + '.');
    if (!result.version) notes.push('Game build unavailable. Used rules that agree across the available metadata.');
    if (result.cycle.length) {
      showOrderSuggestion('Review the conflicting rules before reordering.', notes);
    } else if (!result.rules) {
      showOrderSuggestion('No ordering rules found between the enabled mods.', notes);
    } else if (sameOrder(order, result.order)) {
      showOrderSuggestion('The current order already follows the available rules.', notes);
    } else {
      if (sameOrder(original, result.order)) {
        orderDrafts.delete(name);
        showOrderSuggestion('The suggested order matches the saved configuration.', notes);
      } else {
        orderDrafts.set(name, { original, order: result.order });
        showOrderSuggestion('Suggested order shown above. Review it, then choose Save load order.', notes);
      }
    }
  } catch (error) {
    if (name === selected) showOrderSuggestion(error.message);
  } finally {
    orderRequests.delete(name);
    if (name === selected) renderModOrder();
  }
};

$('reset-order').onclick = () => {
  orderDrafts.delete(selected);
  showOrderSuggestion('');
  renderModOrder();
};

$('save-order').onclick = async () => {
  const name = selected;
  const draft = orderDrafts.get(name);
  if (!config || !draft || draft.saving || !sameOrder(draft.original, config.mods)) return;
  draft.saving = true;
  renderModOrder();
  try {
    const saved = await api(endpoint('config', name), { revision: config.revision, modOrder: draft.order });
    orderDrafts.delete(name);
    if (name === selected) {
      config = saved;
      showOrderSuggestion('');
      renderConfig();
    }
    message('Mod order saved for ' + name + '. It takes effect on the next start or restart.');
  } catch (error) {
    message(error.message, true);
  } finally {
    draft.saving = false;
    if (name === selected) renderModOrder();
  }
};

function updateConsoleButtons() {
  const { ready, sending } = consoleView;
  $('console-command').disabled = !ready;
  $('send-console-command').disabled = !ready || sending || !$('console-command').value.trim();
  $('check-mod-updates').disabled = !ready || sending;
}

function resetConsole() {
  consoleView = { entries: [] };
  $('console-output').textContent = 'No console output yet.';
  $('console-command').value = '';
  $('console-status').textContent = 'Waiting for game console.';
  $('console-status').className = '';
  $('console-feedback').textContent = '';
  updateConsoleButtons();
}

async function refreshConsole() {
  const name = selected;
  const view = consoleView;
  if (!session || !name || view.polling) return;
  view.polling = true;
  try {
    const params = new URLSearchParams({ after: String(view.entries.at(-1)?.id ?? 0) });
    if (view.stream) params.set('stream', view.stream);
    const data = await api(endpoint('console', name) + '?' + params, undefined, AbortSignal.timeout(7500));
    if (view !== consoleView || name !== selected) return;
    const output = $('console-output');
    const nearBottom = output.scrollHeight - output.scrollTop - output.clientHeight < 40;
    const restarted = view.stream !== data.stream;
    if (restarted) view.entries = [];
    view.stream = data.stream;
    view.ready = data.ready;
    if (restarted || data.entries.length) {
      view.entries = view.entries.concat(data.entries).slice(-250);
      output.textContent = view.entries.map(entry => entry.line).join('\n') || 'No console output yet.';
      if (nearBottom || restarted) output.scrollTop = output.scrollHeight;
    }
    $('console-status').textContent = data.ready ? 'Connected to ' + name : 'Connected to ' + name + ' · waiting for the game';
    $('console-status').className = '';
  } catch (error) {
    if (view === consoleView) {
      view.ready = false;
      const instance = instances.find(entry => entry.name === name);
      const unavailable = error.message.startsWith('Game console offline.');
      $('console-status').textContent = unavailable && instance?.state === 'running'
        ? name + ' is ready to join. Its command console is unavailable. If the game was running during the update, use Restart now when you’re ready.'
        : unavailable && instance?.state === 'starting'
          ? 'Waiting for the game command console during startup.'
          : unavailable && instance?.state === 'stopped'
            ? 'Start ' + name + ' to use its command console.'
            : error.message;
      $('console-status').className = unavailable && ['starting', 'stopped'].includes(instance?.state) ? '' : 'error';
    }
  } finally {
    view.polling = false;
    if (view === consoleView) updateConsoleButtons();
  }
}

async function sendConsoleCommand(command, fromInput = false) {
  const name = selected;
  const view = consoleView;
  if (!view.ready || view.sending || !command.trim()) return;
  view.sending = true;
  $('console-feedback').textContent = '';
  updateConsoleButtons();
  try {
    await api(endpoint('console', name), { command });
    if (view !== consoleView) return;
    if (fromInput) {
      if ($('console-command').value === command) $('console-command').value = '';
      $('console-command').focus();
    }
    $('console-feedback').textContent = 'Command sent. The response will appear in the live output.';
    $('console-feedback').className = '';
    void refreshConsole();
  } catch (error) {
    if (view !== consoleView) return;
    $('console-feedback').textContent = error.message;
    $('console-feedback').className = 'error';
  } finally {
    view.sending = false;
    if (view === consoleView) updateConsoleButtons();
  }
}

$('console-command').oninput = updateConsoleButtons;
$('console-form').onsubmit = event => {
  event.preventDefault();
  void sendConsoleCommand($('console-command').value, true);
};
$('check-mod-updates').onclick = () => void sendConsoleCommand('checkModsNeedUpdate');

async function refreshLogs() {
  const name = selected;
  if (!name) return;
  const [journal, activity] = await Promise.allSettled([
    api(endpoint('logs', name)), api(endpoint('activity', name)),
  ]);
  if (name !== selected) return;
  $('activity-panel').hidden = false;
  $('activity').textContent = activity.status === 'fulfilled'
    ? activity.value.entries.slice().reverse().map(entry => {
      const time = new Date(entry.time).toLocaleString();
      return time + '  ' + entry.action + ' · ' + entry.outcome + (entry.actor ? ' · ' + entry.actor : '')
        + (entry.detail ? '\n' + entry.detail : '');
    }).join('\n') || 'No dashboard operations recorded yet.'
    : activity.reason.message;
  if (journal.status === 'rejected') {
    $('journal').textContent = journal.reason.message;
    return;
  }
  const logs = journal.value;
  const build = [logs.version ? 'Project Zomboid ' + logs.version : '', logs.steamBuild ? 'Steam build ' + logs.steamBuild : ''].filter(Boolean);
  if (logs.installedBuildChanged) build.push('Installed Steam build differs from the last launch');
  $('build-status').textContent = build.length ? build.join(' · ') : 'Game version appears when available in the startup log.';
  $('startup-diagnostics').hidden = !logs.diagnostics?.length;
  $('diagnostic-lines').replaceChildren(...(logs.diagnostics ?? []).map(entry => {
    const details = element('div');
    details.append(element('strong', entry.kind + (entry.id ? ' · Workshop ' + entry.id : '')),
      element('pre', entry.line));
    return details;
  }));
  $('journal').textContent = logs.lines.join('\n') || 'No journal output for this instance yet.';
  $('issues').textContent = logs.issues.join('\n');
  $('problems').hidden = !logs.issues.length;
  $('workshop-log').textContent = logs.workshop.join('\n');
  $('downloads').hidden = !logs.workshop.length;
}

function confirm(title, description, action, preview = '') {
  if (confirmOpen) return Promise.resolve(false);
  confirmOpen = true;
  const dialog = $('confirm');
  $('confirm-title').textContent = title;
  $('confirm-text').textContent = description;
  $('confirm-preview').textContent = preview;
  $('confirm-preview').hidden = !preview;
  $('confirm-action').textContent = action;
  dialog.returnValue = 'cancel';
  dialog.showModal();
  return new Promise(resolve => dialog.addEventListener('close', () => {
    confirmOpen = false;
    resolve(dialog.returnValue === 'yes');
  }, { once: true }));
}

async function control(button) {
  const name = selected;
  const action = button.dataset.action;
  if (!name || button.disabled) return;
  const verb = action === 'cancel' ? 'Cancel startup' : action[0].toUpperCase() + action.slice(1);
  const descriptions = {
    cancel: 'This interrupts the current launch. Saved settings and mod changes stay queued.',
    restart: 'The game will save, shut down, and load any queued changes.',
    stop: 'The game will save and shut down.',
  };
  let preview = '';
  if (['start', 'restart'].includes(action) && config?.pending) {
    try { preview = previewText(await api(endpoint('preview', name))); }
    catch (error) { return message(error.message, true); }
  }
  if ((action !== 'start' || preview) && !await confirm(verb + (action === 'cancel' ? ' for ' : ' ') + name + '?',
    descriptions[action] ?? 'The game will apply the queued changes.', verb, preview)) return;
  if (selected !== name) return;
  button.disabled = true;
  try {
    await api(endpoint(action, name), { confirmation: name });
    message(verb + ' requested for ' + name + '.');
    await sync();
  } catch (error) {
    message(error.message, true);
  } finally {
    renderInstances();
  }
}

function steamLink(id, label = 'Steam Workshop') {
  const link = element('a', label);
  link.href = 'https://steamcommunity.com/sharedfiles/filedetails/?id=' + encodeURIComponent(id);
  link.target = '_blank';
  link.rel = 'noopener noreferrer';
  return link;
}

async function search() {
  const token = ++searchToken;
  $('results-status').textContent = 'Loading Workshop…';
  const params = new URLSearchParams(new FormData($('search-form')));
  params.set('mode', mode);
  params.set('page', String(page));
  $('previous').disabled = true;
  $('next').disabled = true;
  $('results').replaceChildren();
  try {
    const found = await api('workshop?' + params);
    if (token !== searchToken) return;
    pages = found.pages;
    const count = found.total.toLocaleString();
    $('results-status').textContent = found.items.length
      ? (mode === 'featured' ? 'Trending this week · ' : '') + count + ' matching items'
      : 'No items on this page. Try another page or change the filters.';
    $('page').textContent = pages ? 'Page ' + page + ' of ' + pages : '';
    $('previous').disabled = page <= 1;
    $('next').disabled = page >= pages;
    $('results').replaceChildren(...found.items.map(card));
    void refreshWorkshopDownloads();
  } catch (error) {
    if (token === searchToken) $('results-status').textContent = error.message;
  }
}

function renderWorkshopBadges(cards, downloaded) {
  const configured = new Set(config?.workshop);
  const applied = new Set(config?.appliedWorkshop);
  for (const card of cards) {
    const id = card.dataset.workshopId;
    const cached = downloaded?.has(id) ?? false;
    const installed = cached && applied.has(id);
    card.classList.toggle('workshop-downloaded', cached);
    const badge = card.querySelector('.workshop-badge');
    const label = installed ? (configured.has(id) ? 'Installed' : 'Installed · removal queued')
      : cached ? (configured.has(id) ? 'Downloaded · install queued' : 'Downloaded')
        : configured.has(id) && !applied.has(id) ? 'Download queued' : '';
    badge.hidden = !label;
    badge.classList.toggle('workshop-badge-cached', cached);
    badge.replaceChildren();
    if (installed) {
      const check = element('span', '✓');
      check.setAttribute('aria-hidden', 'true');
      badge.append(check, ' ');
    }
    badge.append(label);
  }
}

async function refreshWorkshopDownloads() {
  const cards = [...$('results').children];
  const name = selected;
  if (!session || !cards.length || !name || !config) {
    workshopDownloads = {};
    renderWorkshopBadges(cards);
    return;
  }
  const instance = instances.find(entry => entry.name === name);
  const key = [name, searchToken, config.revision, instance?.invocation, instance?.state].join(':');
  if (workshopDownloads.key !== key) workshopDownloads = { key };
  const activity = workshopDownloads;
  renderWorkshopBadges(cards, activity.ids);
  const interval = instance?.state === 'starting' ? 5_000 : 20_000;
  if (activity.loading || Date.now() - (activity.checked ?? 0) < interval) return;
  activity.loading = true;
  const params = new URLSearchParams();
  for (const card of cards) params.append('id', card.dataset.workshopId);
  try {
    const items = await api(endpoint('workshop-downloads', name) + '?' + params, undefined, AbortSignal.timeout(8000));
    if (workshopDownloads !== activity || !session || selected !== name) return;
    activity.ids = new Set(items);
    renderWorkshopBadges(cards, activity.ids);
  } catch {
    // Browsing and mod controls remain available if cache status cannot be checked.
  } finally {
    activity.checked = Date.now();
    activity.loading = false;
  }
}

function card(item) {
  workshopNames.set(item.id, item.title);
  const article = element('article', null, 'card');
  article.dataset.workshopId = item.id;
  if (item.image) {
    const image = element('img');
    image.alt = '';
    image.src = item.image;
    image.loading = 'lazy';
    article.append(image);
  } else article.append(element('div', null, 'placeholder'));
  const content = element('div', null, 'card-content');
  const badge = element('span', null, 'workshop-badge');
  badge.hidden = true;
  content.append(element('h3', item.title), element('small', item.id, 'workshop-id'), element('small', item.compatibility), badge);
  if (item.description) content.append(element('p', item.description.slice(0, 105) + (item.description.length > 105 ? '…' : '')));
  const stats = [item.subscribers == null ? '' : item.subscribers.toLocaleString() + ' subscribers',
    item.updated ? 'Updated ' + new Date(item.updated * 1000).toLocaleDateString() : ''].filter(Boolean);
  if (stats.length) content.append(element('small', stats.join(' · ')));
  const actions = element('div', null, 'actions');
  const button = element('button', 'View mod', 'secondary');
  button.onclick = () => void openItem(item.id);
  actions.append(button, steamLink(item.id, 'Steam'));
  content.append(actions);
  article.append(content);
  return article;
}

async function openItem(input) {
  if (!selected || !config) return message('Select an initialized server first.', true);
  const token = ++itemToken;
  currentItem = undefined;
  $('item-title').textContent = 'Loading Workshop item…';
  $('item-id').textContent = '';
  $('item-meta').replaceChildren();
  $('item-notice').textContent = '';
  $('item-details').hidden = true;
  $('extra-ids').value = '';
  $('unmapped').checked = false;
  $('item-other-actions').open = false;
  if (!$('item-dialog').open) $('item-dialog').showModal();
  try {
    const item = await api(endpoint('item') + '?' + new URLSearchParams({ id: input }));
    if (token !== itemToken || !$('item-dialog').open) return;
    const installed = config.workshop.includes(item.id);
    const ids = [...new Set([...item.modIds, ...Object.keys(item.catalog), ...(config.mappings[item.id] ?? [])])];
    const enabled = new Set(config.mods.map(displayModId));
    currentItem = { ...item, installed, ids, enabled, revision: config.revision, hasWorld: config.hasWorld };
    if (!item.notice) workshopNames.set(item.id, item.title);
    $('item-title').textContent = workshopNames.get(item.id) ?? 'Workshop item';
    $('item-id').textContent = item.id;
    const state = installed
      ? config.appliedWorkshop?.includes(item.id) ? 'Configured' : 'Configured for next start'
      : 'Outside saved configuration';
    $('item-meta').append(document.createTextNode(item.compatibility + ' · ' + state + ' · '), steamLink(item.id));
    $('item-notice').textContent = item.notice ?? '';
    $('item-ids').replaceChildren(...ids.map(id => {
      const label = element('label', null, 'item-mod-option');
      const check = element('input');
      check.type = 'checkbox';
      check.value = id;
      check.checked = !installed || enabled.has(id);
      const text = element('span', id);
      const dependencies = item.catalog[id] ?? [];
      if (dependencies.length) text.append(element('small', 'Requires ' + dependencies.map(displayModId).join(', '), 'mod-note'));
      label.append(check, text);
      return label;
    }));
    if (!ids.length) $('item-ids').append(element('p', installed
      ? 'No in-game IDs found. Reopen after the item downloads, or enter IDs from the author.'
      : 'No in-game IDs found. Queue a download or enter IDs from the author.'));
    $('manual-mod-ids').open = !ids.length;
    $('select-item-mods').hidden = ids.length < 2;
    $('dependencies').replaceChildren(...item.dependencies.map(dependency => {
      const li = element('li');
      li.append(steamLink(dependency.id, dependency.title), document.createTextNode(config.workshop.includes(dependency.id) ? ' · configured' : ' · missing'));
      const button = element('button', 'Inspect', 'secondary');
      button.onclick = () => void openItem(dependency.id);
      li.append(' ', button);
      return li;
    }));
    if (!item.dependencies.length) list('dependencies', [], 'None listed by Steam');
    $('unmapped-label').hidden = !installed || !enabled.size || Boolean(ids.length);
    $('remove-item').hidden = !installed;
    $('item-details').hidden = false;
    renderItemPlan();
  } catch (error) {
    if (token === itemToken) {
      $('item-title').textContent = 'Workshop lookup failed';
      $('item-notice').textContent = error.message;
    }
  }
}

function itemSelection() {
  const checks = [...$('item-ids').querySelectorAll('input')];
  const manual = $('extra-ids').value.split('\n').map(value => displayModId(value.trim())).filter(Boolean);
  const chosen = [...new Set([...checks.filter(check => check.checked).map(check => check.value), ...manual])];
  const disabling = currentItem.ids.filter(id => currentItem.enabled.has(id) && !chosen.includes(id));
  const enabling = chosen.filter(id => !currentItem.enabled.has(id));
  return { checks, chosen, manual, disabling, enabling };
}

function renderItemPlan() {
  if (!currentItem || !config) return;
  const { installed, id, saving } = currentItem;
  const { checks, chosen, disabling, enabling } = itemSelection();
  $('select-item-mods').textContent = checks.every(check => check.checked) ? 'Clear selection' : 'Select all';
  $('save-item').hidden = !installed && !chosen.length;
  $('download-item').hidden = installed;
  $('download-item').classList.toggle('secondary', Boolean(chosen.length));
  $('save-item').textContent = installed ? 'Save enabled mods' : 'Queue download and enable';
  $('save-item').disabled = Boolean(saving || (installed && !disabling.length && !enabling.length));
  $('download-item').disabled = Boolean(saving);
  $('remove-item').disabled = Boolean(saving);
  const active = instances.find(instance => instance.name === selected);
  const removableCache = !installed && !config.appliedWorkshop?.includes(id) && ['stopped', 'failed'].includes(active?.state);
  $('clear-item-cache').disabled = Boolean(saving || !removableCache);
  $('clear-item-cache').title = removableCache ? '' : 'Stop the server and apply item removal before deleting its cache.';
  if (installed) {
    const changes = [
      enabling.length ? 'Enable ' + enabling.length : '',
      disabling.length ? (enabling.length ? 'disable ' : 'Disable ') + disabling.length : '',
    ].filter(Boolean);
    $('item-plan').textContent = changes.length
      ? changes.join(', ') + ' on the next start or restart.'
        + (enabling.length ? ' Newly enabled IDs go to the end of the load order.' : '')
      : 'Checked mods are enabled in the saved configuration. Uncheck to disable on the next start or restart.';
  } else {
    $('item-plan').textContent = chosen.length
      ? 'On the next start, Steam downloads the item and the server enables the ' + chosen.length + ' selected in-game ' + (chosen.length === 1 ? 'mod.' : 'mods.')
      : 'On the next start, Steam downloads the item. No in-game mods will be enabled.';
  }
}

async function modAction(button) {
  if (!currentItem || !config || currentItem.saving) return;
  const model = currentItem;
  const { id, revision, hasWorld } = model;
  const name = selected;
  const action = button.dataset.modAction;
  const { chosen, disabling, manual } = itemSelection();
  let confirmed = false;
  if (action === 'cache') {
    const title = workshopNames.get(id) ?? 'Workshop item ' + id;
    if (!await confirm('Delete cached files for ' + title + '?', 'This deletes this item’s cached files for ' + name + '.', 'Delete cached files')) return;
  } else if ((action === 'remove' || (action === 'configure' && disabling.length)) && hasWorld) {
    confirmed = await confirm('Change mods for ' + name + '?', 'Disabling or removing mods can damage an existing world. Back up the world before applying this change.', 'Save change');
    if (!confirmed) return;
  }
  if (currentItem !== model || selected !== name || model.saving) return;
  model.saving = true;
  renderItemPlan();
  try {
    if (action === 'cache') {
      await api(endpoint('cache', name), { id, confirmation: name });
      workshopDownloads = {};
      if (tab === 'workshop') void refreshWorkshopDownloads();
    } else {
      const ids = action === 'remove' ? [...new Set([...model.ids, ...manual])] : action === 'install' ? [] : chosen;
      const data = await api(endpoint('config', name), { revision, workshop: {
        id, action, ids, managedIds: model.ids, confirmed, confirmedUnmapped: $('unmapped').checked,
      } });
      if (name === selected) {
        config = data;
        renderConfig();
      }
    }
    if (currentItem === model) $('item-dialog').close();
    const feedback = {
      cache: 'Cache files deleted for ' + name + '.',
      install: 'Download queued for the next start or restart. No mods enabled.',
      remove: 'Removal queued for the next start or restart.',
      configure: model.installed ? 'Enabled mods saved for the next start or restart.' : 'Download and selected mods queued for the next start or restart.',
    };
    message(feedback[action]);
  } catch (error) {
    if (currentItem === model) $('item-notice').textContent = error.message;
  } finally {
    model.saving = false;
    if (currentItem === model) renderItemPlan();
  }
}

$('login-form').onsubmit = async event => {
  event.preventDefault();
  const form = event.currentTarget;
  try {
    await api('login', Object.fromEntries(new FormData(form)));
    form.reset();
    message('');
    await sync();
  } catch (error) {
    message(error.message, true);
  }
};
$('logout').onclick = async () => {
  try {
    await api('logout', {});
    showLogin();
    message('');
  } catch (error) {
    message(error.message, true);
  }
};
$('new-server').onclick = () => $('create-dialog').showModal();
$('create-form').onsubmit = async event => {
  event.preventDefault();
  const form = event.currentTarget;
  const button = form.querySelector('button');
  const fields = new FormData(form);
  const input = Object.fromEntries(fields);
  input.port = Number(fields.get('port'));
  input.udpPort = Number(fields.get('udpPort'));
  button.disabled = true;
  $('create-status').className = '';
  $('create-status').textContent = 'Copying the game installation. This can take a few minutes.';
  try {
    const created = await api('instances', input);
    form.reset();
    $('create-dialog').close();
    message(created.name + ' created. Select Start when you’re ready.');
    const result = await api('instances');
    instances = result.instances;
    await select(created.name);
  } catch (error) {
    $('create-status').className = 'error';
    $('create-status').textContent = error.message;
    message(error.message, true);
  } finally {
    delete input.password;
    button.disabled = false;
  }
};
$('instance').onchange = event => void select(event.target.value);
function followTab(event) {
  const link = event.target.closest('a');
  if (!link || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
  event.preventDefault();
  showTab(link.dataset.page === 'operations' ? operationsTab : link.dataset.tab);
}

$('navigation').onclick = followTab;
$('operations-nav').onclick = followTab;
window.addEventListener('hashchange', () => {
  const next = tabFromLocation();
  if (session && next !== tab) showTab(next, false);
});
$('go-workshop').onclick = () => showTab('workshop');
$('actions').onclick = event => { if (event.target.dataset.action) void control(event.target); };
$('refresh').onclick = () => void sync().catch(error => message(error.message, true));
$('modes').onclick = event => {
  if (!event.target.dataset.mode) return;
  mode = event.target.dataset.mode;
  for (const button of $('modes').querySelectorAll('button')) button.setAttribute('aria-pressed', String(button.dataset.mode === mode));
  $('period').hidden = mode !== 'popular';
  page = 1;
  void search();
};
$('search-form').onsubmit = event => { event.preventDefault(); page = 1; void search(); };
$('search-form').onchange = event => {
  if (event.target.tagName === 'SELECT') { page = 1; void search(); }
};
$('previous').onclick = () => { if (page > 1) { page--; void search(); } };
$('next').onclick = () => { if (page < pages) { page++; void search(); } };
$('lookup-form').onsubmit = event => {
  event.preventDefault();
  void openItem(new FormData(event.currentTarget).get('item'));
};
$('select-item-mods').onclick = () => {
  const { checks } = itemSelection();
  const selectAll = checks.some(check => !check.checked);
  for (const check of checks) check.checked = selectAll;
  renderItemPlan();
};
$('item-ids').onchange = renderItemPlan;
$('extra-ids').oninput = renderItemPlan;
$('item-details').onclick = event => { if (event.target.dataset.modAction) void modAction(event.target); };
$('settings-form').onsubmit = async event => {
  event.preventDefault();
  if (!config) return;
  const name = selected;
  const data = { revision: config.revision, server: {}, sandbox: {} };
  for (const input of $('fields').querySelectorAll('[name]')) {
    const kind = input.dataset.kind;
    if (input.value === config[kind][input.name]) continue;
    data[kind][input.name] = input.dataset.type === 'boolean' ? input.value === 'true'
      : input.dataset.type === 'number' ? Number(input.value) : input.value;
  }
  try {
    const saved = await api(endpoint('config', name), data);
    if (selected === name) {
      config = saved;
      renderConfig();
    }
    message(saved.pending ? 'Settings saved for ' + name + '.' : 'No settings changed.');
  } catch (error) {
    message(error.message, true);
  }
};
void sync().catch(error => {
  if (session || error.message !== 'Sign in to continue') message(error.message, true);
});
setInterval(() => {
  if (!session) return;
  if (tab === 'resources' && resourceReceived && Date.now() - resourceReceived > 15_000) {
    $('resources-status').textContent = 'Readings are stale. Waiting for the host to respond.';
    $('resources-status').className = 'error';
  }
  if (tab === 'resources') void refreshResources();
  if (tab === 'maintenance' || tab === 'players') void refreshFeature(tab);
  if (tab === 'workshop') void refreshWorkshopDownloads();
  if (tab === 'updates' && updateData?.running) void refreshUpdates();
  void sync().catch(error => {
    if (tab !== 'resources') message(error.message, true);
  });
}, 5000);

setInterval(() => { if (tab === 'game-console') void refreshConsole(); }, 2000);

function previewText(preview, empty = '') {
  const lines = [];
  const items = [
    ['Enable mods', preview.addedMods.map(displayModId)], ['Disable mods', preview.removedMods.map(displayModId)],
    ['Add Workshop items', preview.addedItems], ['Remove Workshop items', preview.removedItems],
  ];
  for (const [label, values] of items) if (values.length) lines.push(label + ' · ' + values.join(', '));
  if (preview.reordered || preview.addedMods.length || preview.removedMods.length) {
    lines.push('Previous order: ' + preview.beforeMods.map(displayModId).join(' → '),
      'Next order: ' + preview.afterMods.map(displayModId).join(' → '));
  }
  for (const [mod, dependency] of Object.entries(preview.missing)) lines.push(mod + ' requires ' + dependency.join(', '));
  if (lines.length && !preview.baselineRecorded) lines.unshift('Compared with the current files. No successful start has been recorded.');
  return lines.join('\n') || empty;
}

function renderSettingDiff() {
  const changed = [];
  for (const input of $('fields').querySelectorAll('[name]')) {
    const previous = config?.[input.dataset.kind]?.[input.name];
    if (previous !== undefined && input.value !== previous) {
      changed.push(settingLabel(input.name) + ' · ' + settingValueLabel(input.name, previous) + ' → ' + settingValueLabel(input.name, input.value));
    }
  }
  $('setting-diff').hidden = !changed.length;
  $('setting-diff-lines').textContent = changed.join('\n');
}

$('fields').oninput = renderSettingDiff;
$('mod-preview').ontoggle = () => { if ($('mod-preview').open) void refreshFeature('mods'); };

function renderHistory(records) {
  $('config-history').replaceChildren(...records.map(entry => {
    const details = element('details');
    details.append(element('summary', new Date(entry.time * 1000).toLocaleString() + ' · ' + entry.actor),
      element('pre', entry.diff.map(change =>
        settingLabel(change.key) + ' · ' + settingValueLabel(change.key, change.before) + ' → ' + settingValueLabel(change.key, change.after)).join('\n')));
    const restore = element('button', 'Restore values before this edit', 'secondary');
    restore.onclick = async () => {
      const name = selected;
      if (!config || !await confirm('Restore prior configuration for ' + name + '?',
        'The restore can change enabled mods and settings. Review the resulting preview before starting the game.', 'Queue restore')) return;
      if (name !== selected) return;
      try {
        const restored = await api(endpoint('config', name), { revision: config.revision, restoreHistory: entry.id, confirmed: true });
        if (name === selected) { config = restored; renderConfig(); }
        message('Prior settings queued for ' + name + '.');
      } catch (error) { message(error.message, true); }
    };
    details.append(restore);
    return details;
  }));
  if (!records.length) $('config-history').textContent = 'No dashboard edits recorded.';
}

function renderMaintenance(data) {
  const { backups, jobs } = data;
  $('last-backup').textContent = backups.length
    ? 'Last successful backup · ' + new Date(backups[0].created).toLocaleString()
    : 'No successful backup recorded.';
  $('backup-list').replaceChildren(...backups.map(backup => {
    const row = element('li', new Date(backup.created).toLocaleString() + ' · ' + bytes(backup.bytes) + ' · ' + backup.reason);
    const button = element('button', 'Restore to test server', 'secondary');
    button.onclick = () => {
      restoreSelection = { source: selected, backup: backup.id };
      $('restore-source').textContent = selected + ' · ' + new Date(backup.created).toLocaleString();
      $('restore-feedback').textContent = '';
      $('restore-form').reset();
      $('restore-dialog').showModal();
    };
    row.append(button);
    return row;
  }));
  if (!backups.length) list('backup-list', [], 'No backups yet');
  $('jobs-list').replaceChildren(...jobs.map(job => {
    const role = job.kind === 'backup' ? 'Backup' : 'Restart';
    const row = element('li', role + ' · ' + job.status + ' · ' + new Date(job.at ?? job.due).toLocaleString()
      + (job.repeatHours ? ' · every ' + job.repeatHours + ' hours' : '') + (job.note ? ' · ' + job.note : ''));
    if (['waiting', 'countdown'].includes(job.status)) {
      const button = element('button', 'Cancel', 'secondary');
      button.onclick = () => void maintenanceAction({ action: 'cancel', id: job.id });
      row.append(button);
    }
    return row;
  }));
  if (!jobs.length) list('jobs-list', [], 'No scheduled work');
}

function renderPlayers(report) {
  $('player-count').textContent = report
    ? report.count + ' online' + (report.names.length < report.count ? ' · Some names unavailable' : '')
    : 'Player count unavailable. The running game needs the updated console.';
  $('online-players').replaceChildren(...(report?.names ?? []).map(player => {
    const row = element('li', player);
    const actions = element('div', null, 'actions');
    for (const [action, title] of [['allow', 'Allow'], ['kick', 'Kick'], ['ban', 'Ban']]) {
      const button = element('button', title, action === 'ban' ? 'danger' : 'secondary');
      button.onclick = () => void sendPlayerAction({ action, player });
      actions.append(button);
    }
    const permissions = element('button', 'Change permissions', 'secondary');
    permissions.setAttribute('aria-label', 'Change permissions for ' + player);
    permissions.onclick = () => openPlayerPermissions(player);
    actions.append(permissions);
    row.append(actions);
    return row;
  }));
}

async function refreshFeature(view) {
  const routes = { maintenance: 'maintenance', players: 'players', settings: 'history', mods: 'preview' };
  const name = selected;
  if (!name || !routes[view] || (view === 'mods' && !$('mod-preview').open)) return;
  const key = name + ':' + view;
  if (featureRequests.has(key)) return featureRequests.get(key);
  const request = (async () => {
    try {
      const result = await api(endpoint(routes[view], name));
      if (name !== selected || tab !== view) return;
      if (view === 'maintenance') renderMaintenance(result);
      if (view === 'players') renderPlayers(result);
      if (view === 'settings') renderHistory(result);
      if (view === 'mods') {
        $('mod-preview-lines').textContent = previewText(result, 'No mod changes queued.');
        const logs = await api(endpoint('logs', name)).catch(() => null);
        if (name !== selected || tab !== view) return;
        const failures = logs?.diagnostics?.filter(entry => ['Workshop', 'Mod load', 'Lua checksum'].includes(entry.kind)) ?? [];
        $('mod-failures').hidden = !failures.length;
        $('mod-failure-lines').textContent = failures.map(entry =>
          entry.kind + (entry.id ? ' · Workshop ' + entry.id : '') + '\n' + entry.line).join('\n\n');
      }
    } catch (error) {
      if (selected === name && tab === view) message(error.message, true);
    }
  })();
  featureRequests.set(key, request);
  try { await request; } finally { featureRequests.delete(key); }
}

async function maintenanceAction(input, name = selected) {
  if (!name) return;
  try {
    const reply = await api(endpoint('maintenance', name), { ...input, confirmation: name });
    if (name === selected) void refreshFeature('maintenance');
    return reply;
  } catch (error) {
    message(error.message, true);
  }
}

$('backup-now').onclick = async () => {
  const name = selected;
  if (!name) return;
  const running = instances.find(instance => instance.name === name)?.state === 'running';
  if (!await confirm('Back up ' + name + '?', running
    ? 'The game will save and shut down for the backup. It will stay stopped until you start it.'
    : 'Create a backup from the stopped server files.', 'Back up now')) return;
  if (await maintenanceAction({ action: 'backup' }, name)) message('Backup requested for ' + name + '.');
};

$('schedule-form').onchange = () => {
  const restart = $('schedule-form').elements.kind.value === 'restart';
  $('schedule-repeat-label').hidden = restart;
  $('schedule-countdown-label').hidden = !restart;
};

$('schedule-form').onsubmit = async event => {
  event.preventDefault();
  const name = selected;
  if (!name) return;
  const fields = new FormData(event.currentTarget);
  const kind = fields.get('kind');
  const onlyEmpty = fields.has('empty');
  const due = fields.get('time') ? new Date(fields.get('time')).getTime() : Date.now();
  const options = { action: 'schedule', kind, due, onlyEmpty,
    repeatHours: kind === 'backup' ? Number(fields.get('repeat')) : 0,
    countdown: kind === 'restart' ? Number(fields.get('countdown')) : 0 };
  if (!await confirm('Schedule ' + kind + ' for ' + name + '?',
    onlyEmpty ? 'Maintenance will wait for a verified empty server.' : 'Maintenance can interrupt connected players.',
    'Schedule')) return;
  if (await maintenanceAction(options, name)) message('Maintenance scheduled for ' + name + '.');
};

$('restore-form').onsubmit = async event => {
  event.preventDefault();
  if (!restoreSelection) return;
  const form = event.currentTarget;
  const values = Object.fromEntries(new FormData(form));
  const button = form.querySelector('button');
  button.disabled = true;
  $('restore-feedback').textContent = 'Restoring the world and copying the game installation…';
  try {
    const restored = await api(endpoint('maintenance', restoreSelection.source), {
      action: 'restore', confirmation: restoreSelection.source, backup: restoreSelection.backup,
      name: values.name, port: Number(values.port), udpPort: Number(values.udpPort),
    });
    $('restore-dialog').close();
    message(restored.name + ' restored and stopped. Start it to verify the copy.');
    await sync();
  } catch (error) {
    $('restore-feedback').textContent = error.message;
  } finally {
    button.disabled = false;
  }
};

async function sendPlayerAction(input) {
  const name = selected;
  if (!name) return;
  if (input.action === 'access-level') {
    if (!await confirm('Set ' + input.player + ' to ' + input.label + '?',
      'This changes their in-game access on ' + name + '.', 'Change permissions')) return;
  } else if (['kick', 'ban', 'unallow'].includes(input.action) && !await confirm(
    input.action + ' ' + input.player + ' on ' + name + '?', 'The command will be sent to the running game.', 'Send command')) return;
  if (name !== selected || !session) return;
  try {
    const { label, ...request } = input;
    await api(endpoint('players', name), { ...request, confirmation: name });
    message(input.action === 'access-level'
      ? 'Sent the ' + label + ' change for ' + input.player + '. Check Game console for the result.'
      : 'Player command sent. See Game console for the result.');
    if (name === selected) void refreshFeature('players');
    return true;
  } catch (error) {
    message(error.message, true);
  }
}

const levelHelp = {
  user: 'Normal player access. Use this to remove an elevated role.',
  priority: 'The game’s priority-player role.',
  observer: 'The game’s observer staff role.',
  gm: 'The game master staff role.',
  moderator: 'Staff access for moderation.',
  admin: 'Full administration of this game server.',
};

function openPlayerPermissions(player = '') {
  const server = instances.find(entry => entry.name === selected);
  if (!server || server.state !== 'running') return message('Start the selected game server to change permissions.', true);
  permissionsInstance = server.name;
  const form = $('player-permissions-form');
  $('player-permissions-instance').textContent = 'Server · ' + permissionsInstance;
  form.reset();
  form.elements.player.value = player;
  form.elements.player.readOnly = Boolean(player);
  $('player-level-help').textContent = 'Choose a role for this exact game username.';
  $('player-permissions-dialog').showModal();
  (player ? form.elements.level : form.elements.player).focus();
}

$('change-player-permissions').onclick = () => openPlayerPermissions();
$('player-permissions-form').elements.level.onchange = event => {
  $('player-level-help').textContent = levelHelp[event.target.value] ?? 'Choose a role for this exact game username.';
};
$('player-permissions-form').onsubmit = async event => {
  event.preventDefault();
  if (permissionsInstance !== selected) return;
  const form = event.currentTarget;
  const player = form.elements.player.value.trim();
  const { value: level, selectedOptions } = form.elements.level;
  if (!player || !Object.hasOwn(levelHelp, level)) return;
  const button = form.querySelector('button');
  button.disabled = true;
  try {
    if (await sendPlayerAction({ action: 'access-level', player, level, label: selectedOptions[0].textContent })) {
      $('player-permissions-dialog').close();
    }
  } finally {
    button.disabled = false;
  }
};

$('refresh-players').onclick = () => void refreshFeature('players');
$('announce-form').onsubmit = async event => {
  event.preventDefault();
  const form = event.currentTarget;
  if (await sendPlayerAction({ action: 'announce', message: new FormData(form).get('message') })) form.reset();
};
$('allowlist-form').onsubmit = async event => {
  event.preventDefault();
  const form = event.currentTarget;
  const fields = new FormData(form);
  if (await sendPlayerAction({ action: event.submitter?.value, player: fields.get('player'), password: fields.get('password') })) form.reset();
};

function renderUpdates() {
  if (!updateData) return;
  const { installed, source, latest, progress, running } = updateData;
  const commitLabel = commit => commit.slice(0, 12);
  const label = installed ? commitLabel(installed.commit) : 'Local build';
  $('dashboard-version').textContent = label;
  $('dashboard-version').hidden = !session;
  $('installed-version').textContent = label;
  $('update-source').textContent = source
    ? source.repository + ' · ' + source.branch : 'GitHub updates need to be configured on Debian';
  $('check-updates').disabled = !source || pendingUpdateCheck || running;
  $('latest-version-label').hidden = !latest;
  $('latest-version').hidden = !latest;
  $('latest-version').replaceChildren();
  if (latest) {
    const link = element('a', commitLabel(latest.commit));
    link.href = latest.url;
    link.target = '_blank';
    link.rel = 'noopener noreferrer';
    $('latest-version').append(link);
  }
  const newer = latest && latest.commit !== installed?.commit;
  $('apply-update').hidden = !newer;
  $('apply-update').disabled = pendingUpdateCheck || running;
  $('update-progress').textContent = progress?.detail ?? '';
  $('update-progress').className = progress?.state === 'failed' ? 'error' : 'mod-note';
}

async function refreshUpdates(check = false) {
  if (!session || pendingUpdateCheck) return;
  if (check) {
    pendingUpdateCheck = true;
    $('update-feedback').textContent = 'Checking GitHub…';
    renderUpdates();
  }
  try {
    const result = await api('updates' + (check ? '?check=1' : ''), undefined, AbortSignal.timeout(12000));
    if (!session) return;
    if (!check && updateData?.source?.repository === result.source?.repository
      && updateData?.source?.branch === result.source?.branch) result.latest = updateData?.latest;
    updateData = result;
    if (check) $('update-feedback').textContent = result.available
      ? 'A GitHub update is ready to install.' : 'You are up to date.';
  } catch (error) {
    if (session && tab === 'updates') $('update-feedback').textContent = error.message;
  } finally {
    if (check) pendingUpdateCheck = false;
    renderUpdates();
  }
}

$('check-updates').onclick = () => void refreshUpdates(true);
$('apply-update').onclick = async () => {
  if (!await confirm('Install the latest GitHub dashboard update?',
    'The dashboard will build and test the latest commit on the configured branch, then restart. Sign in again after it returns.',
    'Install update')) return;
  try {
    await api('updates', { confirmation: 'dashboard-update' });
    updateData.running = true;
    $('update-feedback').textContent = 'Update requested. The dashboard will restart after the build passes.';
    renderUpdates();
    void refreshUpdates();
  } catch (error) {
    $('update-feedback').textContent = error.message;
  }
};
