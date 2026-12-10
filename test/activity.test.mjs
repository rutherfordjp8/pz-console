import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

test('dashboard activity survives a fresh Node process and stays scoped to the instance', () => {
  const dir = mkdtempSync(join(tmpdir(), 'pz-activity-'));
  const env = { ...process.env, PZ_ACTIVITY_LOG: join(dir, 'activity.log') };
  try {
    execFileSync(process.execPath, ['--input-type=module', '-e', `
      import { activity } from './dist/activity.js';
      activity('alpha', 'start', 'requested');
      activity('beta', 'stop', 'requested');
      activity('alpha', 'cancel', 'completed');
    `], { env });
    const raw = execFileSync(process.execPath, ['--input-type=module', '-e', `
      import { activityFor } from './dist/activity.js';
      console.log(JSON.stringify(activityFor('alpha')));
    `], { env, encoding: 'utf8' });
    assert.deepEqual(JSON.parse(raw).map(entry => entry.action), ['start', 'cancel']);
    assert.equal(readFileSync(env.PZ_ACTIVITY_LOG, 'utf8').trim().split('\n').length, 3);
  } finally {
    rmSync(dir, { recursive: true });
  }
});
