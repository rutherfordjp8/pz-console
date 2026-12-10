import assert from 'node:assert/strict';
import test from 'node:test';
import { latestCommit, updateSource } from '../dist/updates.js';

test('validates the operator-configured GitHub repository and branch', () => {
  assert.deepEqual(updateSource({ repository: 'account/pz-console', branch: 'release/stable' }),
    { repository: 'account/pz-console', branch: 'release/stable' });
  assert.equal(updateSource({}), null);
  for (const value of [
    { repository: 'https://example.com/a/b', branch: 'main' },
    { repository: 'account/..', branch: 'main' },
    { repository: 'account/pz-console', branch: 'release/../main' },
    { repository: 'account/pz-console', branch: 'main.lock' },
  ]) assert.throws(() => updateSource(value), /Invalid GitHub update configuration/);
});

test('checks GitHub for the commit behind the configured branch', async context => {
  const commit = 'ab'.repeat(20);
  context.mock.method(globalThis, 'fetch', async (url, options) => {
    assert.equal(url, 'https://api.github.com/repos/account/pz-console/commits/release%2Fstable');
    assert.equal(options.redirect, 'error');
    return new Response(JSON.stringify({ sha: commit }));
  });
  assert.deepEqual(await latestCommit({ repository: 'account/pz-console', branch: 'release/stable' }),
    { commit, url: 'https://github.com/account/pz-console/commit/' + commit });
});
