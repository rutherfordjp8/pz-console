import { randomUUID } from 'node:crypto';
import { readFileSync, renameSync, writeFileSync } from 'node:fs';

type Status = 'waiting' | 'countdown' | 'running' | 'complete' | 'failed' | 'cancelled';
export type Job = {
  id: string; instance: string; kind: 'restart' | 'backup'; due: number;
  repeatHours: number; onlyEmpty: boolean; countdown: number; status: Status;
  actor: string; at?: number; note?: string; finalNotice?: boolean;
};

export function playerReport(lines: string[]) {
  for (let index = lines.length - 1; index >= 0; index--) {
    const response = lines[index].replace(/^\s*LOG\s*:\s*General\b[^>]*>\s*/i, '');
    const match = /^\s*Players connected\s*\((\d+)\)\s*:\s*(.*)/i.exec(response);
    if (!match) continue;
    const count = Number(match[1]);
    if (!Number.isSafeInteger(count) || count > 1000) continue;
    const names = [match[2], ...lines.slice(index + 1, index + 1 + count)]
      .flatMap(line => line.split(/<LINE>|<br\s*\/?>/i))
      .map(line => line.replace(/^.*?>\s*(?=-)/, '').match(/^\s*-\s*(.+?)\s*$/)?.[1])
      .filter((name): name is string => Boolean(name));
    return { count, names: [...new Set(names)].slice(0, count) };
  }
  return null;
}

export function gameArgument(input: unknown, limit = 160) {
  if (typeof input !== 'string' || !input.trim() || input.length > limit || /["\\\x00-\x1f\x7f-\x9f\u2028\u2029]/.test(input)) {
    throw new Error('Enter text without quotes, backslashes or control characters');
  }
  return '"' + input.trim() + '"';
}

const accessLevels = new Set(['user', 'priority', 'observer', 'gm', 'moderator', 'admin']);

export function playerAccessCommand(player: unknown, level: unknown) {
  if (typeof level !== 'string' || !accessLevels.has(level)) throw new Error('Choose a supported game access level');
  const target = gameArgument(player, 64);
  return {
    command: 'setaccesslevel ' + target + ' "' + level + '"',
    detail: target + ' → ' + level,
  };
}

export function diagnostics(lines: string[]) {
  const relevant = [];
  for (const line of lines) {
    const workshop = /workshop.*(fail|error|not found|timed out|version.*different)/i.test(line);
    const checksum = /checksum.*(differ|mismatch|fail|error)|anti.cheat.*type\s*12/i.test(line);
    const version = /version.*(mismatch|different|does not match|incompatible)|wrong.*version/i.test(line);
    const dependency = /required mod.*(not found|missing)|mod.*failed to load/i.test(line);
    const startup = /RakNet.*code\s*5|Connection Startup Failed|OutOfMemoryError|startup failed|Server Terminated|start operation timed out/i.test(line);
    if (!(workshop || checksum || version || dependency || startup)) continue;
    const id = workshop ? (line.match(/\b(?:ID|publishedfileid)\s*[:=]?\s*(\d{6,20})\b/i)?.[1]
      ?? line.match(/\b108600\/(\d{6,20})\b/)?.[1]) : undefined;
    relevant.push({ kind: workshop ? 'Workshop' : checksum ? 'Lua checksum' : version ? 'Version mismatch' : dependency ? 'Mod load' : 'Startup', id, line });
  }
  return relevant.slice(-20).reverse();
}

export class Schedules {
  private jobs: Job[] = [];
  constructor(private path?: string) {
    if (!path) return;
    try {
      this.jobs = JSON.parse(readFileSync(path, 'utf8')) as Job[];
      let changed = false;
      for (const entry of this.jobs) {
        if (entry.status !== 'running') continue;
        entry.status = 'failed';
        entry.note = 'Dashboard restarted during this operation. Check the instance and activity log.';
        changed = true;
      }
      if (changed) this.save();
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
  }

  save() {
    if (!this.path) return;
    writeFileSync(this.path + '.new', JSON.stringify(this.jobs), { mode: 0o600 });
    renameSync(this.path + '.new', this.path);
  }

  list(instance: string) {
    return this.jobs.filter(job => job.instance === instance).slice().reverse();
  }

  due(now: number) {
    return this.jobs.filter(job => (job.status === 'waiting' && job.due <= now) || job.status === 'countdown');
  }

  add(instance: string, input: { kind: unknown; due: unknown; repeatHours?: unknown; onlyEmpty?: unknown; countdown?: unknown }, actor: string) {
    const { kind, due, repeatHours = 0, onlyEmpty = true, countdown = 0 } = input;
    if ((kind !== 'backup' && kind !== 'restart') || typeof due !== 'number' || !Number.isSafeInteger(due) || due < 0
      || typeof repeatHours !== 'number' || !Number.isInteger(repeatHours) || repeatHours < 0 || repeatHours > 720
      || typeof onlyEmpty !== 'boolean' || typeof countdown !== 'number' || !Number.isInteger(countdown)
      || countdown < 0 || countdown > 900 || (kind === 'restart' && repeatHours !== 0)) {
      throw new Error('Invalid maintenance schedule');
    }
    if (this.list(instance).filter(job => ['waiting', 'countdown', 'running'].includes(job.status)).length >= 10) {
      throw new Error('Cancel an existing job before scheduling more maintenance');
    }
    const job: Job = { id: randomUUID(), instance, kind, due, repeatHours, onlyEmpty, countdown, status: 'waiting', actor };
    this.jobs.push(job);
    this.save();
    return job;
  }

  cancel(instance: string, id: unknown) {
    const job = this.jobs.find(entry => entry.instance === instance && entry.id === id);
    if (!job || !['waiting', 'countdown'].includes(job.status)) throw new Error('This job can no longer be cancelled');
    job.status = 'cancelled';
    this.save();
    return job;
  }

  complete(job: Job, error?: string) {
    job.status = error ? 'failed' : 'complete';
    job.note = error;
    if (!error && job.repeatHours) {
      this.jobs.push({ ...job, id: randomUUID(), due: Date.now() + job.repeatHours * 3600_000,
        at: undefined, note: undefined, status: 'waiting' });
    }
    const finished = this.jobs.filter(entry => ['failed', 'complete', 'cancelled'].includes(entry.status)).slice(-100);
    this.jobs = this.jobs.filter(entry => !['failed', 'complete', 'cancelled'].includes(entry.status) || finished.includes(entry));
    this.save();
  }
}
