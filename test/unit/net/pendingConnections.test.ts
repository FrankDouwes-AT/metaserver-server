/** net/pendingConnections.ts - the per-host cap on sockets that haven't logged in (tcp-hardening-plan.md T3, T4). */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { hostKey, PendingConnectionLimit } from '../../../src/net/pendingConnections';

test('hostKey: IPv4 as is, IPv4-mapped unwrapped, IPv6 by its /64', () => {
  assert.equal(hostKey('203.0.113.7'), '203.0.113.7');
  assert.equal(hostKey('::ffff:203.0.113.7'), '203.0.113.7');
  assert.equal(hostKey('2001:db8:1:2:aaaa::1'), '2001:db8:1:2::/64');
  assert.equal(hostKey('2001:0db8:0001:0002:bbbb:cccc:dddd:eeee'), '2001:db8:1:2::/64');
  assert.equal(hostKey('2001:db8::1'), '2001:db8:0:0::/64');
  assert.equal(hostKey('::1'), '0:0:0:0::/64');
  assert.equal(hostKey(undefined), '');
});

test('PendingConnectionLimit: per host up to the maximum; releasing frees a place, once', () => {
  const limit = new PendingConnectionLimit(2);
  const a = limit.admit('203.0.113.7')!;
  assert.ok(limit.admit('::ffff:203.0.113.7'));
  assert.equal(limit.admit('203.0.113.7'), null);
  assert.ok(limit.admit('198.51.100.4'), 'another host is unaffected');
  assert.equal(limit.size, 3);
  a();
  a();
  assert.equal(limit.size, 2);
  assert.ok(limit.admit('203.0.113.7'));
  assert.equal(limit.admit('203.0.113.7'), null);
});

test('PendingConnectionLimit: addresses in one IPv6 /64 share a count', () => {
  const limit = new PendingConnectionLimit(1);
  assert.ok(limit.admit('2001:db8:1:2::a'));
  assert.equal(limit.admit('2001:db8:1:2::b'), null);
  assert.ok(limit.admit('2001:db8:1:3::a'));
});
