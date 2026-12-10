import { readFileSync } from 'node:fs';
import { stat, statfs } from 'node:fs/promises';
import { cpus, freemem, loadavg, totalmem, uptime } from 'node:os';
import { activity, activityFor } from './activity.js';

const interval = 5000;
type CpuSample = { time: bigint; usage: bigint; invocation: string; percent: number | null };
const instances = new Map<string, CpuSample>();

function counter(input: string | undefined): bigint | null {
  if (!input || !/^\d+$/.test(input)) return null;
  const value = BigInt(input);
  return value < (1n << 64n) - 1n ? value : null;
}

export function cpuPercent(before: CpuSample, time: bigint, usage: bigint, invocation: string) {
  if (time <= before.time || usage < before.usage || invocation !== before.invocation) return null;
  return Number(usage - before.usage) / Number(time - before.time) * 100;
}

export function instanceResources(name: string, unit: Record<string, string>, time = process.hrtime.bigint()) {
  const active = ['active', 'activating', 'deactivating', 'reloading'].includes(unit.ActiveState);
  const usage = active ? counter(unit.CPUUsageNSec) : null;
  const memory = active ? counter(unit.MemoryCurrent) : null;
  const processes = active ? counter(unit.TasksCurrent) : null;
  const invocation = unit.InvocationID ?? '';
  let percent = null;
  if (usage === null) instances.delete(name);
  else {
    const previous = instances.get(name);
    if (previous && invocation === previous.invocation && usage >= previous.usage && time - previous.time < 1_000_000_000n) {
      percent = previous.percent;
    } else {
      if (previous) percent = cpuPercent(previous, time, usage, invocation);
      instances.set(name, { time, usage, invocation, percent });
    }
  }
  return { cpu: percent, memory: memory === null ? null : Number(memory), tasks: processes === null ? null : Number(processes) };
}

export function linuxMemory(text: string) {
  const values = Object.fromEntries([...text.matchAll(/^(\w+):\s+(\d+) kB$/gm)].map(match => [match[1], Number(match[2]) * 1024]));
  if (!values.MemTotal || values.MemAvailable === undefined) return null;
  return {
    total: values.MemTotal, available: values.MemAvailable,
    swapTotal: values.SwapTotal ?? 0, swapFree: values.SwapFree ?? 0,
  };
}

export function suspendGap(previous: { boot: number; awake: number }, current: { boot: number; awake: number }) {
  return Math.max(0, (current.boot - previous.boot) - (current.awake - previous.awake));
}

function clocks() {
  const awake = Number(process.hrtime.bigint()) / 1e9;
  try {
    const boot = Number(readFileSync('/proc/uptime', 'utf8').split(' ')[0]);
    return Number.isFinite(boot) ? { boot, awake } : null;
  } catch {
    return null;
  }
}

let previousClocks = clocks();
let hostCpu = { cores: 0, idle: 0, total: 0, percent: null as number | null };

function sample() {
  const cores = cpus();
  let idle = 0;
  let total = 0;
  for (const { times } of cores) {
    idle += times.idle;
    total += times.user + times.nice + times.sys + times.irq + times.idle;
  }
  const elapsed = total - hostCpu.total;
  const percent = hostCpu.cores === cores.length && elapsed > 0
    ? Math.min(100, Math.max(0, (1 - (idle - hostCpu.idle) / elapsed) * 100)) : null;
  hostCpu = { cores: cores.length, idle, total, percent };

  const current = clocks();
  if (current && previousClocks) {
    const seconds = suspendGap(previousClocks, current);
    if (seconds >= 3) {
      activity('', 'host suspend', 'detected', `Host resumed after about ${Math.round(seconds)} seconds suspended`);
    }
  }
  previousClocks = current;
}

sample();
setInterval(sample, interval).unref();

async function diskUsage() {
  const knownPaths = ['/', '/home/patrick', '/home', '/var/lib/pz-servers', '/var/lib'];
  const results = await Promise.all(knownPaths.map(async path => {
    try {
      const [metadata, filesystem] = await Promise.all([stat(path), statfs(path)]);
      return {
        path, device: metadata.dev,
        total: filesystem.blocks * filesystem.bsize,
        available: filesystem.bavail * filesystem.bsize,
      };
    } catch {
      return null;
    }
  }));
  return results.flatMap((disk, index) => disk && !results.slice(0, index).some(other => other?.device === disk.device)
    ? [{ path: disk.path, total: disk.total, available: disk.available }] : []);
}

function hostUptime() {
  const sample = clocks();
  if (sample) return sample.boot;
  try {
    return uptime();
  } catch {
    return null;
  }
}

export async function hostResources() {
  let memory = null;
  try {
    memory = linuxMemory(readFileSync('/proc/meminfo', 'utf8'));
  } catch {
    // Use the portable counters when running the dashboard off Linux.
  }
  return {
    sampledAt: new Date().toISOString(), cpu: hostCpu.percent, cores: hostCpu.cores,
    load: loadavg().slice(0, 3), uptime: hostUptime(),
    memory: memory ?? { total: totalmem(), available: freemem(), swapTotal: null, swapFree: null },
    disks: await diskUsage(), suspendSupported: previousClocks !== null, lastSuspend: activityFor('').at(-1) ?? null,
  };
}
