import assert from 'node:assert/strict';
import test from 'node:test';
import { lanSubnet } from '../dist/lan.js';

test('LAN binds a private subnet and allows only clients on the assigned subnet', () => {
  const allows = lanSubnet('192.168.20.7', 22);
  assert.equal(allows('192.168.23.12'), true);
  for (const outsider of ['192.168.24.1', '127.0.0.1', '1.1.1.1', '::1', undefined]) {
    assert.equal(allows(outsider), false);
  }
  assert.throws(() => lanSubnet('0.0.0.0', 0), /private/);
  assert.throws(() => lanSubnet('192.168.20.7', 15), /private/);
  assert.throws(() => lanSubnet('172.32.0.1', 24), /private/);
  assert.throws(() => lanSubnet('10.0.0.1', NaN), /private/);
});
