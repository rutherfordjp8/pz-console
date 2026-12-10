import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { createServer as createHttpsServer } from 'node:https';
import { Socket } from 'node:net';
import { randomBytes, scrypt, timingSafeEqual } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { spawn } from 'node:child_process';
import { promisify } from 'node:util';
import { setTimeout as delay } from 'node:timers/promises';
import { activity, activityFor } from './activity.js';
import { diagnostics, gameArgument, playerAccessCommand, playerReport, Schedules, type Job } from './operations.js';
import { configuredSource, installedVersion, latestCommit, updateProgress } from './updates.js';
import { lanSubnet } from './lan.js';
import { hostResources, instanceResources } from './resources.js';
import { browse, categories, item, workshopId, workshopTitles } from './workshop.js';

const env = process.env;
const secure = env.PZ_COOKIE_SECURE === '1';
const username = env.PZ_USERNAME ?? 'admin';
const [salt, digest, extra] = (env.PZ_PASSWORD_HASH ?? '').split(':');
if (!/^[a-f0-9]{32}$/.test(salt ?? '') || !/^[a-f0-9]{128}$/.test(digest ?? '') || extra !== undefined) {
  throw new Error('Set PZ_PASSWORD_HASH using deploy/password.mjs');
}
const scryptAsync = promisify(scrypt);
const expected = Buffer.from(digest, 'hex');
const sessions = new Map<string, number>();
const operations = new Map<string, { action: string }>();
let provisioning = false;
const errors = new Map<string, string>();
const editing = new Map<string, boolean>();
let attempts: number[] = [];
const lifetime = 8 * 3600_000;
const unitPrefix = 'zomboid@';
const instanceName = /^[a-z0-9][a-z0-9-]{0,39}$/;
const schedules = new Schedules(env.PZ_SCHEDULE_FILE);
const scheduling = new Set<string>();
let dashboardUpdating = false;
const registryPath = env.PZ_REGISTRY ?? '/etc/pz-console/instances.json';

type Instance = { name: string; ports: Record<string, number> };

function command(file: string, args: string[], input = '', timeout = 8000): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn(file, args, { stdio: ['pipe', 'pipe', 'pipe'], shell: false });
    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => {
      child.kill();
      reject(new Error('System command timed out'));
    }, timeout);
    child.stdout.setEncoding('utf8').on('data', (data: string) => {
      stdout += data;
      if (stdout.length > 2_000_000) {
        child.kill();
        reject(new Error('System command returned too much data'));
      }
    });
    child.stderr.setEncoding('utf8').on('data', (data: string) => { stderr = (stderr + data).slice(-6000); });
    child.stdin.on('error', () => {});
    child.on('error', error => { clearTimeout(timer); reject(error); });
    child.on('close', code => {
      clearTimeout(timer);
      if (code === 0) resolve(stdout);
      else reject(new Error(stderr.trim() || 'System command failed'));
    });
    child.stdin.end(input);
  });
}

function unit(name: string): string {
  return unitPrefix + name + '.service';
}

async function registry(): Promise<Instance[]> {
  const list = JSON.parse(await readFile(registryPath, 'utf8')) as Instance[];
  return list.map(({ name, ports }) => {
    if (!instanceName.test(name)) throw new Error('Invalid registered instance name');
    return { name, ports };
  });
}

async function status(name: string, metrics = false) {
  const raw = await command('/usr/bin/systemctl', [
    'show', unit(name), '--property=ActiveState,SubState,Result,LoadState,Job,InvocationID',
    ...(metrics ? ['--property=CPUUsageNSec,MemoryCurrent,TasksCurrent'] : []),
  ]);
  const data = Object.fromEntries(raw.trim().split('\n').map(line => line.split('=', 2)));
  const action = operations.get(name)?.action;
  const states: Record<string, string> = {
    active: 'running', activating: 'starting', reloading: 'starting',
    deactivating: 'stopping', inactive: 'stopped', failed: 'failed', maintenance: 'failed',
  };
  const loaded = data.LoadState === 'loaded';
  let state = loaded ? states[data.ActiveState] ?? 'failed' : 'unavailable';
  if (action === 'restart' && state === 'running') state = 'stopping';
  if (action === 'restart' && state === 'stopped') state = 'starting';
  const canCancel = loaded && data.ActiveState === 'activating' && action !== 'cancel' && action !== 'stop';
  if (action === 'cancel' && state === 'starting') state = 'stopping';
  return { state, canCancel, invocation: data.InvocationID, detail: loaded ? data.SubState : data.LoadState, result: data.Result,
    busy: Boolean(action || (data.Job && data.Job !== '0') || ['starting', 'stopping'].includes(state)),
    error: errors.get(name),
    resources: metrics ? instanceResources(name, data) : undefined,
  };
}

async function fileOperation(name: string, request: object, timeout?: number) {
  const raw = await command('/usr/bin/sudo', [
    '-n', '-u', 'patrick', '/usr/bin/python3', '-I', '/opt/pz-console/app/deploy/pz-instance.py', 'rpc', name,
  ], JSON.stringify(request), timeout);
  const reply = JSON.parse(raw);
  if (reply.error) throw new Error(reply.error);
  return reply.result;
}

async function exclusiveEdit<T>(name: string, change: () => Promise<T>, offline = false): Promise<T> {
  if (editing.has(name) || (offline && operations.has(name))) throw new Error('Another operation is already in progress');
  editing.set(name, offline);
  try {
    if (offline && (await status(name)).busy) throw new Error('Wait for the server operation to finish');
    return await change();
  } finally {
    editing.delete(name);
  }
}

async function lifecycle(name: string, action: string, confirmation: unknown, wait = false, actor = username) {
  if (action !== 'start' && confirmation !== name) throw new Error('Confirm the selected instance name');
  const current = await status(name);
  if (current.state === 'unavailable') throw new Error('The systemd unit is unavailable');
  if (action === 'cancel') {
    const active = operations.get(name)?.action;
    if (!current.canCancel || active === 'cancel' || active === 'stop') throw new Error('The server is no longer starting');
  } else {
    if (editing.get(name) || operations.has(name) || current.busy) throw new Error('Wait for the current operation to finish');
    if (action === 'start' && current.state === 'running') throw new Error('Server is already running');
    if (action === 'stop' && current.state === 'stopped') throw new Error('Server is already stopped');
  }
  const operation = { action };
  operations.set(name, operation);
  errors.delete(name);
  activity(name, action, 'requested', undefined, actor);
  const operationResult = (async () => {
    if (action === 'restart' && current.state === 'running') {
      await systemctl(name, 'stop');
      const stopped = await status(name);
      if (stopped.result !== 'success') throw new Error('The instance did not shut down cleanly. Check the game journal before starting.');
    }
    await systemctl(name, action === 'cancel' || action === 'stop' ? 'stop' : 'start');
  })()
    .then(() => activity(name, action, 'completed', undefined, actor))
    .catch(error => {
      if (operations.get(name) !== operation) {
        activity(name, action, 'superseded');
        return;
      }
      errors.set(name, error.message);
      activity(name, action, 'failed', error.message, actor);
      if (wait) throw error;
    })
    .finally(() => {
      if (operations.get(name) === operation) operations.delete(name);
    });
  if (wait) await operationResult;
}

async function provision(input: Record<string, unknown>) {
  const { name, port, udpPort, password, restore } = input;
  if (typeof name !== 'string' || !instanceName.test(name)) throw new Error('Use a lowercase name of up to 40 letters, numbers, or hyphens');
  if (!restore && (typeof password !== 'string' || !/^[!-~]{12,64}$/.test(password))) throw new Error('Use 12–64 printable ASCII characters without spaces for the game admin password');
  if (typeof port !== 'number' || typeof udpPort !== 'number' || !Number.isInteger(port)
      || !Number.isInteger(udpPort) || port < 1024 || udpPort < 1024 || port > 65535 || udpPort > 65535 || port === udpPort) {
    throw new Error('Use distinct port numbers between 1024 and 65535');
  }
  if (provisioning) throw new Error('Another server is being created');
  provisioning = true;
  const creation = restore ? 'restore test instance' : 'create';
  activity(name, creation, 'requested', undefined, username);
  try {
    const raw = await command('/usr/bin/sudo', [
      '-n', '/usr/bin/python3', '-I', '/opt/pz-console/app/deploy/register.py', '--dashboard-create',
    ], JSON.stringify({ name, port, udpPort, password, restore }), restore ? 1500_000 : 550_000);
    const reply = JSON.parse(raw);
    if (reply.error) throw new Error(reply.error);
    activity(name, creation, 'completed', undefined, username);
    return reply.result;
  } catch (error) {
    activity(name, creation, 'failed', error instanceof Error ? error.message : undefined, username);
    throw error;
  } finally {
    provisioning = false;
  }
}

function systemctl(name: string, verb: 'start' | 'stop') {
  return command('/usr/bin/sudo', ['-n', '/usr/bin/systemctl', verb, unit(name)], '', 37 * 60_000);
}

async function coldBackup(name: string, resume: boolean, actor: string) {
  const current = await status(name);
  if (editing.has(name) || operations.has(name) || current.busy || current.state === 'unavailable') {
    throw new Error('Wait until the instance is ready for maintenance');
  }
  const operation = { action: 'backup' };
  operations.set(name, operation);
  activity(name, 'backup', 'requested', undefined, actor);
  try {
    if (current.state === 'running') {
      await systemctl(name, 'stop');
      const stopped = await status(name);
      if (stopped.state !== 'stopped' || stopped.result !== 'success') throw new Error('The instance did not shut down cleanly');
    }
    const result = await fileOperation(name, { action: 'backupNow' }, 30 * 60_000);
    activity(name, 'backup', 'completed', result.id, actor);
    if (resume && current.state === 'running') {
      activity(name, 'start after backup', 'requested', undefined, actor);
      await systemctl(name, 'start');
      activity(name, 'start after backup', 'completed', undefined, actor);
    }
    return result;
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    errors.set(name, reason);
    activity(name, 'backup maintenance', 'failed', reason, actor);
    throw error;
  } finally {
    operations.delete(name);
  }
}

const playerRequests = new Map<string, Promise<ReturnType<typeof playerReport>>>();

function players(name: string) {
  const running = playerRequests.get(name);
  if (running) return running;
  const current = (async () => {
    const before = await fileOperation(name, { action: 'consoleOutput' });
    if (!before.ready) return null;
    const after = before.entries.at(-1)?.id ?? 0;
    await fileOperation(name, { action: 'consoleCommand', command: 'players' });
    let report = null;
    for (let attempt = 0; attempt < 12; attempt++) {
      await delay(350);
      const output = await fileOperation(name, { action: 'consoleOutput', after, stream: before.stream });
      if (!output.ready || output.stream !== before.stream) return null;
      report = playerReport(output.entries.map((entry: { line: string }) => entry.line));
      if (report && report.names.length === report.count) return report;
    }
    return report;
  })();
  playerRequests.set(name, current);
  return current.finally(() => playerRequests.delete(name));
}

async function playerAction(name: string, input: Record<string, unknown>) {
  const action = input.action;
  if (action === 'access-level') {
    if (input.confirmation !== name) throw new Error('Confirm the selected instance name');
    const { command, detail } = playerAccessCommand(input.player, input.level);
    await fileOperation(name, { action: 'consoleCommand', command });
    activity(name, 'change player access level', 'sent to game console', detail, username);
    return { sent: true };
  }
  if (action !== 'announce' && action !== 'kick' && action !== 'ban' && action !== 'allow' && action !== 'unallow'
    && action !== 'create-account') throw new Error('Unknown player action');
  const target = action === 'announce' ? undefined : gameArgument(input.player, 64);
  const verbs = { announce: 'servermsg', kick: 'kickuser', ban: 'banuser',
    allow: 'addusertowhitelist', unallow: 'removeuserfromwhitelist', 'create-account': 'adduser' };
  const args = action === 'announce' ? gameArgument(input.message)
    : action === 'create-account' ? target + ' ' + gameArgument(input.password, 64) : target;
  await fileOperation(name, { action: 'consoleCommand', command: verbs[action] + ' ' + args });
  activity(name, action, 'sent to game console', target, username);
  return { sent: true };
}

async function runJob(job: Job) {
  const name = job.instance;
  const state = await status(name);
  if (state.busy || state.state === 'unavailable') return;
  if (state.state !== 'running' && job.kind === 'restart') return;
  if (state.state === 'running' && job.onlyEmpty) {
    const report = await players(name).catch(() => null);
    if (job.status === 'cancelled') return;
    if (report?.count !== 0) {
      job.status = 'waiting';
      job.at = undefined;
      job.finalNotice = false;
      const note = report ? 'Waiting for players to leave' : 'Waiting for a verified player count';
      if (job.note !== note) { job.note = note; schedules.save(); }
      return;
    }
  }
  if (job.status === 'cancelled') return;
  if (job.kind === 'restart' && job.countdown && job.status === 'waiting') {
    await fileOperation(name, { action: 'consoleCommand', command: 'servermsg "Server restart in ' + job.countdown + ' seconds."' });
    if ((job as Job).status === 'cancelled') return;
    job.status = 'countdown';
    job.note = 'In-game countdown sent';
    job.at = Date.now() + job.countdown * 1000;
    schedules.save();
    return;
  }
  if (job.status === 'countdown' && Date.now() < (job.at ?? 0)) {
    const remaining = Math.ceil(((job.at ?? 0) - Date.now()) / 1000);
    if (remaining <= 10 && job.countdown > 10 && !job.finalNotice) {
      await fileOperation(name, { action: 'consoleCommand', command: 'servermsg "Server restart in ' + remaining + ' seconds."' });
      job.finalNotice = true;
      schedules.save();
    }
    return;
  }
  job.status = 'running';
  job.note = undefined;
  schedules.save();
  if (job.kind === 'backup') await coldBackup(name, true, job.actor);
  else await lifecycle(name, 'restart', name, true, job.actor);
  schedules.complete(job);
}

function runSchedules() {
  if (dashboardUpdating) return;
  for (const job of schedules.due(Date.now())) {
    if (scheduling.has(job.instance)) continue;
    scheduling.add(job.instance);
    void runJob(job).catch(error => {
      if (job.status === 'cancelled') return;
      const detail = error instanceof Error ? error.message : String(error);
      schedules.complete(job, detail);
      activity(job.instance, 'scheduled ' + job.kind, 'failed', detail, job.actor);
    }).finally(() => scheduling.delete(job.instance));
  }
}

setInterval(runSchedules, 5000).unref();

async function updaterRunning() {
  const state = await command('/usr/bin/systemctl', ['show', 'pz-console-update.service', '--property=ActiveState', '--value']);
  return ['active', 'activating', 'deactivating'].includes(state.trim());
}

async function queueDashboardUpdate() {
  if (dashboardUpdating) throw new Error('A dashboard update is already in progress');
  dashboardUpdating = true;
  try {
    if (await updaterRunning()) throw new Error('A dashboard update is already in progress');
    if (operations.size || scheduling.size || provisioning || editing.size) {
      throw new Error('Wait for the current server operation to finish before updating the dashboard');
    }
    await command('/usr/bin/sudo', ['-n', '/usr/bin/systemctl', 'start', '--no-block', 'pz-console-update.service']);
    activity('', 'dashboard update', 'requested', undefined, username);
    const timer = setInterval(() => {
      void updaterRunning().then(running => {
        if (running) return;
        clearInterval(timer);
        dashboardUpdating = false;
      }).catch(() => {
        clearInterval(timer);
        dashboardUpdating = false;
      });
    }, 3000);
    timer.unref();
  } catch (error) {
    dashboardUpdating = false;
    throw error;
  }
}

function json(res: ServerResponse, data: unknown, status = 200) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(data));
}

async function body(req: IncomingMessage) {
  let size = 0;
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    if ((size += chunk.length) > 60_000) throw new Error('Request is too large');
    chunks.push(chunk);
  }
  const data = JSON.parse(Buffer.concat(chunks).toString('utf8'));
  if (!data || typeof data !== 'object' || Array.isArray(data)) throw new Error('Expected JSON object');
  return data;
}

const files: Record<string, [string, string]> = {
  '/': ['index.html', 'text/html; charset=utf-8'],
  '/style.css': ['style.css', 'text/css; charset=utf-8'],
  '/app.js': ['app.js', 'text/javascript; charset=utf-8'],
};

async function handleRequest(req: IncomingMessage, res: ServerResponse, tls = false) {
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('Content-Security-Policy', "default-src 'self'; img-src 'self' data: https://images.steamusercontent.com; frame-ancestors 'none'; base-uri 'none'; form-action 'self'");
  try {
    const url = new URL(req.url ?? '/', 'http://localhost');
    const path = url.pathname;
    if (req.method === 'GET' && Object.hasOwn(files, path)) {
      const [file, type] = files[path];
      res.writeHead(200, { 'Content-Type': type });
      res.end(await readFile(new URL('../public/' + file, import.meta.url)));
      return;
    }
    const post = req.method === 'POST';
    if (post && (req.headers['x-pz-request'] !== '1' || !/^application\/json(?:;|$)/i.test(req.headers['content-type'] ?? ''))) {
      return json(res, { error: 'Expected a dashboard request' }, 403);
    }
    const now = Date.now();
    const token = req.headers.cookie?.match(/(?:^|;\s*)pz_session=([a-f0-9]{64})(?:;|$)/)?.[1] ?? '';
    const attributes = 'Path=/; HttpOnly; SameSite=Strict' + (secure || tls ? '; Secure' : '');
    if (path === '/api/login' && post) {
      attempts = attempts.filter(timestamp => timestamp > now - 60_000);
      if (attempts.length >= 8) return json(res, { error: 'Too many attempts. Try again in a minute.' }, 429);
      attempts.push(now);
      const input = await body(req);
      if (typeof input.password !== 'string' || input.password.length > 500) {
        return json(res, { error: 'Invalid login' }, 401);
      }
      const candidate = await scryptAsync(input.password, salt, expected.length) as Buffer;
      if (!timingSafeEqual(candidate, expected) || input.username !== username) {
        return json(res, { error: 'Invalid login' }, 401);
      }
      for (const [key, expiry] of sessions) if (expiry <= now) sessions.delete(key);
      sessions.delete(token);
      const key = randomBytes(32).toString('hex');
      sessions.set(key, now + lifetime);
      res.setHeader('Set-Cookie', 'pz_session=' + key + '; Max-Age=28800; ' + attributes);
      return json(res, { ok: true });
    }
    if ((sessions.get(token) ?? 0) <= now) return json(res, { error: 'Sign in to continue' }, 401);
    if (path === '/api/logout' && post) {
      sessions.delete(token);
      res.setHeader('Set-Cookie', 'pz_session=; Max-Age=0; ' + attributes);
      return json(res, { ok: true });
    }
    if (path === '/api/updates' && req.method === 'GET') {
      const source = await configuredSource();
      const checking = url.searchParams.get('check') === '1';
      const [progress, running, latest] = await Promise.all([
        updateProgress(), source ? updaterRunning().catch(() => false) : false,
        source && checking ? latestCommit(source) : null,
      ]);
      return json(res, { installed: installedVersion, source, progress, running, latest,
        available: Boolean(latest && latest.commit !== installedVersion?.commit) });
    }
    if (path === '/api/updates' && post) {
      const input = await body(req);
      if (input.confirmation !== 'dashboard-update') throw new Error('Confirm the dashboard update');
      const source = await configuredSource();
      if (!source) throw new Error('Configure a public GitHub repository on Debian first');
      const latest = await latestCommit(source);
      if (latest.commit === installedVersion?.commit) throw new Error('The dashboard already runs this GitHub commit');
      await queueDashboardUpdate();
      return json(res, { accepted: true }, 202);
    }
    if (path === '/api/resources' && req.method === 'GET') return json(res, await hostResources());
    if (path === '/api/instances' && post) {
      if (dashboardUpdating) throw new Error('Wait for the dashboard update to finish before creating a server');
      const input = await body(req);
      return json(res, await provision({ ...input, restore: undefined }), 201);
    }
    if (path === '/api/instances' && req.method === 'GET') {
      const list = await registry();
      return json(res, { categories, instances: await Promise.all(list.map(async instance => ({
        ...instance, ...await status(instance.name, true).catch(error => ({ state: 'unavailable', error: error.message, busy: true })),
      }))) });
    }
    if (path === '/api/workshop/titles' && req.method === 'GET') {
      return json(res, await workshopTitles(url.searchParams.getAll('id')));
    }
    if (path === '/api/workshop' && req.method === 'GET') return json(res, await browse(url.searchParams));
    const route = path.match(/^\/api\/instances\/([a-z0-9][a-z0-9-]{0,39})\/(config|logs|activity|mod-status|item|start|stop|restart|cancel|cache|console|maintenance|history|preview|players|suggest-order|workshop-downloads)$/);
    if (route) {
      const [, name, action] = route;
      if (!(await registry()).some(entry => entry.name === name)) return json(res, { error: 'Instance is not registered' }, 404);
      if (req.method === 'GET') {
        if (action === 'config') return json(res, await fileOperation(name, { action: 'view' }));
        if (action === 'workshop-downloads') {
          const requested = url.searchParams.getAll('id');
          if (!requested.length || requested.length > 30) throw new Error('Request between 1 and 30 Workshop IDs');
          const ids = [...new Set(requested.map(workshopId))];
          return json(res, await fileOperation(name, { action: 'workshopDownloads', ids }));
        }
        if (action === 'maintenance') {
          return json(res, { ...await fileOperation(name, { action: 'maintenance' }), jobs: schedules.list(name) });
        }
        if (action === 'history' || action === 'preview') return json(res, await fileOperation(name, { action }));
        if (action === 'players') {
          const current = await status(name);
          return json(res, current.state === 'running' ? await players(name).catch(() => null) : null);
        }
        if (action === 'mod-status') {
          const current = await status(name);
          if (current.state !== 'running') return json(res, { mods: [], workshop: [] });
          return json(res, await fileOperation(name, { action: 'activeMods', invocation: current.invocation }));
        }
        if (action === 'console') {
          const stream = url.searchParams.get('stream');
          const after = Number(url.searchParams.get('after') ?? 0);
          if (!Number.isSafeInteger(after) || after < 0 || (stream !== null && !/^[a-f0-9]{16}$/.test(stream))) {
            throw new Error('Invalid game console position');
          }
          return json(res, await fileOperation(name, { action: 'consoleOutput', stream, after }));
        }
        if (action === 'activity') return json(res, { entries: activityFor(name) });
        if (action === 'logs') {
          const [output, build] = await Promise.all([
            command('/usr/bin/sudo', ['-n', '/usr/bin/journalctl', '--no-pager', '-o', 'cat', '-n', '220', '-u', unit(name)]),
            fileOperation(name, { action: 'buildInfo' }).catch(() => ({})),
          ]);
          const lines = output.trimEnd().split('\n');
          const boundary = lines.reduce((last, line, index) => /^Starting Project Zomboid dedicated server/i.test(line) ? index : last, 0);
          const currentLines = lines.slice(boundary);
          return json(res, {
            lines: lines.slice(-130),
            diagnostics: diagnostics(currentLines),
            version: build.startup?.version ?? [...lines].reverse().map(line => /\bversion\s*[:=]\s*(42\.\d+(?:\.\d+)?)\b/i.exec(line)?.[1]).find(Boolean),
            steamBuild: build.steamBuild,
            installedBuildChanged: Boolean(build.steamBuild && build.startup?.steamBuild && build.steamBuild !== build.startup.steamBuild),
            issues: currentLines.filter(line => /error|exception|failed|traceback|address already in use/i.test(line)).slice(-20),
            workshop: currentLines.filter(line => /workshop|download/i.test(line)).slice(-35),
          });
        }
        if (action === 'item') {
          const id = workshopId(url.searchParams.get('id'));
          const [metadata, catalog] = await Promise.all([
            item(id).catch(error => ({ id, title: 'Workshop item ' + id, url: 'https://steamcommunity.com/sharedfiles/filedetails/?id=' + id,
              compatibility: 'Unknown', modIds: [], dependencies: [], notice: error.message })),
            fileOperation(name, { action: 'catalog', id }),
          ]);
          return json(res, { ...metadata, catalog });
        }
      }
      if (post) {
        const input = await body(req);
        if (action === 'players') return json(res, await playerAction(name, input));
        if (action === 'suggest-order') {
          return json(res, await fileOperation(name, {
            action: 'suggestOrder', revision: input.revision, modOrder: input.modOrder,
          }));
        }
        if (action === 'maintenance') {
          if (dashboardUpdating && ['backup', 'restore'].includes(input.action)) throw new Error('Wait for the dashboard update to finish');
          if (input.confirmation !== name) throw new Error('Confirm the selected instance name');
          if (input.action === 'schedule') {
            const job = schedules.add(name, input as Parameters<Schedules['add']>[1], username);
            activity(name, 'schedule ' + job.kind, 'created', undefined, username);
            return json(res, job, 201);
          }
          if (input.action === 'cancel') {
            const job = schedules.cancel(name, input.id);
            activity(name, 'schedule ' + job.kind, 'cancelled', undefined, username);
            return json(res, job);
          }
          if (input.action === 'backup') {
            if (scheduling.has(name)) throw new Error('Another maintenance job is in progress');
            const job = schedules.add(name, { kind: 'backup', due: Date.now(), onlyEmpty: false }, username);
            // An on-demand backup explicitly stops the instance and leaves it stopped.
            scheduling.add(name);
            job.status = 'running';
            schedules.save();
            void coldBackup(name, false, username).then(
              () => schedules.complete(job),
              error => schedules.complete(job, error instanceof Error ? error.message : String(error)),
            ).finally(() => scheduling.delete(name));
            return json(res, job, 202);
          }
          if (input.action === 'restore') {
            const restored = await provision({ ...input, restore: { source: name, backup: input.backup } });
            return json(res, restored, 201);
          }
          throw new Error('Unknown maintenance action');
        }
        if (action === 'console') {
          if (typeof input.command !== 'string' || Buffer.byteLength(input.command) > 1000) {
            throw new Error('Enter a game command up to 1000 bytes');
          }
          const result = await fileOperation(name, { action: 'consoleCommand', command: input.command });
          activity(name, 'game console command', 'sent', undefined, username);
          return json(res, result);
        }
        if (action === 'config') {
          return json(res, await exclusiveEdit(name, async () => {
            const edit = input.workshop;
            if (edit && ['install', 'enable', 'configure'].includes(edit.action)) {
              const id = workshopId(edit.id);
              const current = await fileOperation(name, { action: 'view' });
              if (input.revision !== current.revision) throw new Error('Settings changed. Reload this instance and try again.');
              if (!current.workshop.includes(id)) await item(id);
              edit.id = id;
            }
            return fileOperation(name, { ...input, action: 'stage', actor: username });
          }));
        }
        if (action === 'cache') {
          if (input.confirmation !== name) throw new Error('Confirm the selected instance name');
          return json(res, await exclusiveEdit(name, async () => {
            if (!['stopped', 'failed'].includes((await status(name)).state)) throw new Error('Stop the instance before clearing its cache');
            return fileOperation(name, { action: 'deleteCache', id: workshopId(input.id) });
          }, true));
        }
        if (['start', 'stop', 'restart', 'cancel'].includes(action)) {
          try {
            await lifecycle(name, action, input.confirmation);
          } catch (error) {
            activity(name, action, 'rejected', error instanceof Error ? error.message : undefined);
            throw error;
          }
          return json(res, { accepted: true }, 202);
        }
      }
    }
    json(res, { error: 'Route not found' }, 404);
  } catch (error) {
    if (res.headersSent) res.destroy();
    else json(res, { error: error instanceof Error ? error.message : 'Request failed' }, 400);
  }
}

const host = env.PZ_HOST ?? '127.0.0.1';
const port = Number(env.PZ_PORT ?? '8080');
if (!['127.0.0.1', '::1', 'localhost'].includes(host)) {
  throw new Error('The HTTP listener requires a loopback address. Configure HTTPS for LAN access.');
}
createServer((req, res) => void handleRequest(req, res))
  .listen(port, host, () => console.log('PZ Console listening on %s:%d', host, port));

async function listenOnLan(address: string) {
  const prefix = Number(env.PZ_LAN_PREFIX);
  const lanPort = Number(env.PZ_LAN_PORT ?? '8443');
  if (!Number.isInteger(lanPort) || lanPort < 1024 || lanPort > 65535) throw new Error('Invalid LAN port');
  const allows = lanSubnet(address, prefix);
  const bundle = await readFile(env.PZ_LAN_PEM ?? '/etc/pz-console/lan/tls.pem');
  const server = createHttpsServer({ key: bundle, cert: bundle, minVersion: 'TLSv1.2' }, (req, res) => {
    if (!allows(req.socket.remoteAddress)) {
      res.writeHead(403).end();
      return;
    }
    void handleRequest(req, res, true);
  });
  server.prependListener('connection', socket => {
    if (!(socket instanceof Socket) || !allows(socket.remoteAddress)) socket.destroy();
  });
  server.on('error', error => console.error('LAN HTTPS listener failed:', error.message));
  server.listen(lanPort, address, () => console.log('PZ Console LAN HTTPS listening on %s:%d (/%d clients)', address, lanPort, prefix));
}

if (env.PZ_LAN_ADDRESS) {
  void listenOnLan(env.PZ_LAN_ADDRESS).catch(error => console.error('LAN HTTPS listener failed:', error.message));
}
