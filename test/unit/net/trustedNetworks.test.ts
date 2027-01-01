/**
 * net/trustedNetworks.ts - valid_remote_host()'s allow-list for userd's privileged listeners
 *'s G2). The functional side (a refused peer never gets a byte
 * back) is in test/functional/hardening.test.ts.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { isTrustedHost, LOOPBACK_SUBNET, parseSubnet, subnetsFromConfig, trustedNetworksFromConfig } from '../../../src/net/trustedNetworks';

test('parseSubnet: CIDR and bare-host forms, with host bits masked off', () => {
  assert.deepEqual(parseSubnet('192.168.1.77/24'), { network: 0xc0a80100, mask: 0xffffff00 });
  assert.deepEqual(parseSubnet('10.0.0.5'), { network: 0x0a000005, mask: 0xffffffff });
  assert.deepEqual(parseSubnet('0.0.0.0/0'), { network: 0, mask: 0 });
  assert.deepEqual(parseSubnet('200.1.2.3/1'), { network: 0x80000000, mask: 0x80000000 }); // stays unsigned
});

test('parseSubnet: rejects malformed operator input instead of guessing', () => {
  for (const bad of ['', 'nope', '10.0.0.0/33', '10.0.0.0/abc', '::1/128', '256.0.0.0/8']) {
    assert.throws(() => parseSubnet(bad), Error, bad);
  }
});

test('isTrustedHost: matches plain and IPv4-mapped addresses; ::1 counts as loopback', () => {
  const lan = [LOOPBACK_SUBNET, parseSubnet('192.168.1.0/24')];
  assert.equal(isTrustedHost('127.0.0.1', lan), true);
  assert.equal(isTrustedHost('::ffff:127.0.0.1', lan), true);
  assert.equal(isTrustedHost('::1', lan), true);
  assert.equal(isTrustedHost('::ffff:192.168.1.200', lan), true);
  assert.equal(isTrustedHost('192.168.2.1', lan), false);
  assert.equal(isTrustedHost('8.8.8.8', lan), false);
});

test('isTrustedHost: refuses any real IPv6 peer and an unknown address, even with a match-everything list', () => {
  const everything = [parseSubnet('0.0.0.0/0')];
  assert.equal(isTrustedHost('2001:db8::1', everything), false);
  assert.equal(isTrustedHost(undefined, everything), false);
});

test('trustedNetworksFromConfig: loopback only by default, like the original\'s RUNNING_LOCALLY build', () => {
  assert.deepEqual(trustedNetworksFromConfig(undefined), [LOOPBACK_SUBNET]);
  assert.deepEqual(trustedNetworksFromConfig('  '), [LOOPBACK_SUBNET]);
});

test('trustedNetworksFromConfig: explicit subnets and the `lan` keyword are added to loopback', () => {
  const explicit = trustedNetworksFromConfig('10.0.0.0/8, 172.16.0.0/12');
  assert.deepEqual(explicit, [LOOPBACK_SUBNET, parseSubnet('10.0.0.0/8'), parseSubnet('172.16.0.0/12')]);

  const lan = trustedNetworksFromConfig('LAN');
  assert.deepEqual(lan[0], LOOPBACK_SUBNET);
  for (const subnet of lan.slice(1)) assert.equal(subnet.mask, 0xffffff00); // the original's class-C LAN

  assert.throws(() => trustedNetworksFromConfig('10.0.0.0/8, typo'), Error);
});

test('subnetsFromConfig: the listed subnets only, no loopback; unset = none', () => {
  assert.deepEqual(subnetsFromConfig(undefined), []);
  assert.deepEqual(subnetsFromConfig('172.30.0.0/24'), [parseSubnet('172.30.0.0/24')]);
});
