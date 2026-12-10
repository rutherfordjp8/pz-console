import assert from 'node:assert/strict';
import test from 'node:test';
import { hostResources, instanceResources, linuxMemory, suspendGap } from '../dist/resources.js';

test('calculates memory from available RAM and swap', () => {
  assert.deepEqual(linuxMemory('MemTotal: 2000 kB\nMemFree: 500 kB\nMemAvailable: 1100 kB\nSwapTotal: 400 kB\nSwapFree: 250 kB\n'), {
    total: 2_048_000, available: 1_126_400, swapTotal: 409_600, swapFree: 256_000,
  });
});

test('reports per-core CPU, skips short resamples and resets after an invocation changes', () => {
  const unit = { ActiveState: 'active', InvocationID: 'boot-a', CPUUsageNSec: '0', MemoryCurrent: '1048576', TasksCurrent: '8' };
  assert.deepEqual(instanceResources('test-instance', unit, 1_000_000_000n), { cpu: null, memory: 1048576, tasks: 8 });
  unit.CPUUsageNSec = '3000000000';
  assert.equal(instanceResources('test-instance', unit, 3_000_000_000n).cpu, 150);
  assert.equal(instanceResources('test-instance', unit, 3_000_001_000n).cpu, 150);
  unit.InvocationID = 'boot-b';
  assert.equal(instanceResources('test-instance', unit, 4_000_000_000n).cpu, null);
  unit.ActiveState = 'inactive';
  assert.deepEqual(instanceResources('test-instance', unit, 5_000_000_000n), { cpu: null, memory: null, tasks: null });
});

test('distinguishes suspend time from an ordinary delayed sample', () => {
  assert.equal(suspendGap({ boot: 90, awake: 70 }, { boot: 500, awake: 480 }), 0);
  assert.equal(suspendGap({ boot: 90, awake: 70 }, { boot: 500, awake: 75 }), 405);
});

test('returns live host resources with usable counters', async () => {
  const host = await hostResources();
  assert.ok(host.cores > 0);
  assert.ok(host.uptime === null || host.uptime > 0);
  assert.ok(host.memory.total >= host.memory.available);
  assert.ok(host.disks.some(disk => disk.path === '/' && disk.total > 0));
});
