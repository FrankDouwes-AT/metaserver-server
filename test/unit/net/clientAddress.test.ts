/**
 * net/clientAddress.ts - the client behind an HTTP request: X-Forwarded-For only from a trusted
 * proxy. The functional side (throttles and the admin gate per client) is in
 * web/tests/functional/webClientAddress.test.ts.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { IncomingMessage } from 'http';
import { clientAddress } from '../../../src/net/clientAddress';
import { parseSubnet } from '../../../src/net/trustedNetworks';

const PROXIES = [parseSubnet('172.30.0.0/24')];

function request(peer: string | undefined, forwardedFor?: string | string[]): IncomingMessage {
  return { socket: { remoteAddress: peer }, headers: forwardedFor === undefined ? {} : { 'x-forwarded-for': forwardedFor } } as unknown as IncomingMessage;
}

test('clientAddress: X-Forwarded-For is read from a trusted proxy peer', () => {
  assert.equal(clientAddress(request('172.30.0.2', '203.0.113.7'), PROXIES), '203.0.113.7');
  assert.equal(clientAddress(request('::ffff:172.30.0.2', '203.0.113.7'), PROXIES), '203.0.113.7');
});

test('clientAddress: the right-most entry is the one the proxy appended', () => {
  assert.equal(clientAddress(request('172.30.0.2', '10.9.9.9, 203.0.113.7'), PROXIES), '203.0.113.7');
  assert.equal(clientAddress(request('172.30.0.2', ['10.9.9.9', '203.0.113.7']), PROXIES), '203.0.113.7');
  assert.equal(clientAddress(request('172.30.0.2', '2001:db8::1'), PROXIES), '2001:db8::1');
  assert.equal(clientAddress(request('172.30.0.2', '::ffff:203.0.113.7'), PROXIES), '203.0.113.7');
});

test('clientAddress: a spoofed X-Forwarded-For from an untrusted peer is ignored', () => {
  assert.equal(clientAddress(request('198.51.100.4', '127.0.0.1'), PROXIES), '198.51.100.4');
  assert.equal(clientAddress(request('::ffff:198.51.100.4', '172.30.0.9'), PROXIES), '198.51.100.4');
  assert.equal(clientAddress(request('127.0.0.1', '203.0.113.7'), []), '127.0.0.1');
});

test('clientAddress: a trusted proxy peer with no (or an empty) header is the client itself', () => {
  assert.equal(clientAddress(request('172.30.0.2'), PROXIES), '172.30.0.2');
  assert.equal(clientAddress(request('172.30.0.2', ' , '), PROXIES), '172.30.0.2');
  assert.equal(clientAddress(request(undefined), PROXIES), '');
});
