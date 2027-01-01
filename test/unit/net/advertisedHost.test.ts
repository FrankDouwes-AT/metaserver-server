/**
 * net/advertisedHost.ts - which address an in-process room is advertised as in a client's
 * _room_list_packet's G6). The functional side (what a real login
 * over a LAN interface receives) is in test/functional/roomList.test.ts.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { advertisedHostForClient, advertisedHostFromConfig } from '../../../src/net/advertisedHost';

test('advertisedHostFromConfig: unset or blank means "use the interface the client reached us on"', () => {
  assert.equal(advertisedHostFromConfig(undefined), undefined);
  assert.equal(advertisedHostFromConfig(''), undefined);
  assert.equal(advertisedHostFromConfig('   '), undefined);
});

test('advertisedHostFromConfig: an IPv4 literal, stored unsigned', () => {
  assert.equal(advertisedHostFromConfig('203.0.113.5'), 0xcb007105);
  assert.equal(advertisedHostFromConfig(' 10.0.0.1 '), 0x0a000001);
});

test('advertisedHostFromConfig: rejects anything that is not a routable-looking IPv4 literal, so a typo stops startup', () => {
  for (const bad of ['nope', 'example.com', '256.0.0.1', '10.0.0.0/8', '::1', '2001:db8::1', '127.0.0.1', '0.0.0.0']) {
    assert.throws(() => advertisedHostFromConfig(bad), Error, bad);
  }
});

test('advertisedHostForClient: a loopback client keeps the loopback address, even with a configured host', () => {
  for (const remote of ['127.0.0.1', '::ffff:127.0.0.1', '::1', '127.4.5.6']) {
    assert.equal(advertisedHostForClient(remote, '127.0.0.1', undefined), undefined, remote);
    assert.equal(advertisedHostForClient(remote, '127.0.0.1', 0xcb007105), undefined, remote);
  }
});

test('advertisedHostForClient: a remote client gets the configured host when there is one', () => {
  assert.equal(advertisedHostForClient('192.168.1.50', '192.168.1.24', 0xcb007105), 0xcb007105);
});

test('advertisedHostForClient: otherwise the local address of the client\'s own userd socket', () => {
  assert.equal(advertisedHostForClient('192.168.1.50', '192.168.1.24', undefined), 0xc0a80118);
  assert.equal(advertisedHostForClient('::ffff:192.168.1.50', '::ffff:192.168.1.24', undefined), 0xc0a80118);
});

test('advertisedHostForClient: no usable IPv4 local address leaves the registered host alone', () => {
  assert.equal(advertisedHostForClient('2001:db8::2', '2001:db8::1', undefined), undefined);
  assert.equal(advertisedHostForClient('192.168.1.50', undefined, undefined), undefined);
  assert.equal(advertisedHostForClient(undefined, '192.168.1.24', undefined), undefined);
});
