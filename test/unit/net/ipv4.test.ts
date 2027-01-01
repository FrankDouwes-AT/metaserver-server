/**
 * ipv4ToInt() feeds the host field of an authentication_token,
 * so it must produce the same integer for a socket's plain and IPv4-mapped-IPv6 address forms.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { hostAddressToInt, ipv4ToInt, tryIpv4ToInt } from '../../../src/net/ipv4';

test('converts a plain IPv4 address to its 32-bit integer form', () => {
  assert.equal(ipv4ToInt('127.0.0.1'), 0x7f000001);
  assert.equal(ipv4ToInt('0.0.0.0'), 0);
  assert.equal(ipv4ToInt('255.255.255.255'), 0xffffffff);
});

test('strips the ::ffff: IPv4-mapped-IPv6 prefix Node reports on dual-stack sockets', () => {
  assert.equal(ipv4ToInt('::ffff:127.0.0.1'), ipv4ToInt('127.0.0.1'));
});

test('throws on a non-IPv4 address rather than silently returning garbage', () => {
  assert.throws(() => ipv4ToInt('not an ip'));
  assert.throws(() => ipv4ToInt('999.0.0.1')); // octet out of range
  assert.throws(() => ipv4ToInt('::1')); // real IPv6, not a mapped IPv4
});

test('tryIpv4ToInt: null instead of a throw for non-IPv4 input, with ::1 treated as 127.0.0.1', () => {
  assert.equal(tryIpv4ToInt('10.1.2.3'), 0x0a010203);
  assert.equal(tryIpv4ToInt('::ffff:10.1.2.3'), 0x0a010203);
  assert.equal(tryIpv4ToInt('::1'), 0x7f000001);
  assert.equal(tryIpv4ToInt('fe80::1'), null);
  assert.equal(tryIpv4ToInt('999.0.0.1'), null);
});

test('hostAddressToInt: never throws on an IPv6 peer (regression - ipv4ToInt() on the login path crashed userd for any IPv6 client)', () => {
  assert.equal(hostAddressToInt('192.168.1.10'), 0xc0a8010a);
  assert.equal(hostAddressToInt('::1'), 0x7f000001);

  const a = hostAddressToInt('2001:db8::1');
  assert.ok(Number.isInteger(a) && a >= 0 && a <= 0xffffffff); // fits the token's unsigned host field
  assert.equal(hostAddressToInt('2001:db8::1'), a); // stable, so a token still validates at the room
  assert.equal(hostAddressToInt('2001:DB8::1'), a); // case-insensitive, like the address itself
  assert.notEqual(hostAddressToInt('2001:db8::2'), a); // distinct peers stay distinct
});
