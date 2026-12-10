import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { diagnostics, gameArgument, playerAccessCommand, playerReport, Schedules } from '../dist/operations.js';

test('requires an explicit player count and extracts names from the game response', () => {
  assert.equal(playerReport(['Chat: x: Players connected (0):']), null);
  assert.deepEqual(playerReport(['LOG  : General f:0 st:600> Players connected (0):']), { count: 0, names: [] });
  assert.deepEqual(playerReport(['LOG  : General f:0 st:601> Players connected (2):', '-alice', '-bob']),
    { count: 2, names: ['alice', 'bob'] });
  assert.throws(() => gameArgument('user" -ip'), /quotes/);
  assert.equal(gameArgument('User Name'), '"User Name"');
});

test('builds a scoped game permission command for each built-in access level', () => {
  for (const level of ['user', 'priority', 'observer', 'gm', 'moderator', 'admin']) {
    const result = playerAccessCommand('Player Name', level);
    assert.equal(result.command, 'setaccesslevel "Player Name" "' + level + '"');
    assert.equal(result.detail, '"Player Name" → ' + level);
  }
  assert.throws(() => playerAccessCommand('Alice', 'admin\nplayers'), /supported game access level/);
  assert.throws(() => playerAccessCommand('Alice', 'overseer'), /supported game access level/);
  assert.throws(() => playerAccessCommand('Alice" moderator', 'user'), /quotes/);
});

test('classifies Workshop ID, version, and Lua checksum evidence', () => {
  const result = diagnostics(['map loading', 'Workshop: item state DownloadPending -> Fail ID=1234567890',
    'client version mismatch', 'Lua checksum differs', 'required mod Library not found']);
  assert.deepEqual(result.map(event => [event.kind, event.id]), [
    ['Mod load', undefined], ['Lua checksum', undefined], ['Version mismatch', undefined], ['Workshop', '1234567890'],
  ]);
});

test('persists scheduled backups and does not rerun interrupted maintenance', () => {
  const temporary = mkdtempSync(join(tmpdir(), 'pz-operations-'));
  try {
    const path = join(temporary, 'schedules.json');
    const schedules = new Schedules(path);
    const pending = schedules.add('alpha', { kind: 'backup', due: 0, repeatHours: 24 }, 'owner');
    assert.equal(new Schedules(path).due(1)[0].id, pending.id);
    pending.status = 'running';
    schedules.save();
    assert.equal(new Schedules(path).list('alpha')[0].status, 'failed');
    assert.equal(new Schedules(path).due(1).length, 0);
    schedules.complete(pending);
    assert.equal(schedules.list('alpha').find(job => job.id !== pending.id).status, 'waiting');
  } finally {
    rmSync(temporary, { recursive: true, force: true });
  }
});
