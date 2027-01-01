/**
 * Ported from common/authentication.c's generate_authentication_token()/authenticate_token()
 *.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { authenticateToken, generateAuthenticationToken, guestToken, GUEST_TOKEN, isDemoGuestToken, isGuestToken, tokenApplicationVersion, tokenGame, withApplicationVersion } from '../../../src/auth/token';
import { GAME_NAMES, MAXIMUM_HANDOFF_TOKEN_SIZE, TOKEN_FLAG_ALLOW_ALL_ROOMS, TOKEN_FLAG_DEMO } from '../../../src/protocol/constants';


test('isGuestToken: true only for the exact 32-byte all-zero token', () => {
  assert.equal(isGuestToken(GUEST_TOKEN), true);
  assert.equal(isGuestToken(Buffer.alloc(32)), true);
  assert.equal(isGuestToken(Buffer.alloc(31)), false); // wrong length
  const almostZero = Buffer.alloc(32);
  almostZero[31] = 1;
  assert.equal(isGuestToken(almostZero), false);
});

test('generateAuthenticationToken + authenticateToken round-trip', () => {
  const now = Math.floor(Date.now() / 1000);
  const token = generateAuthenticationToken(0x7f000001, 42, now + 3600);
  assert.equal(token.length, MAXIMUM_HANDOFF_TOKEN_SIZE);

  const payload = authenticateToken(0x7f000001, now, token);
  assert.ok(payload);
  assert.equal(payload.hostAddress, 0x7f000001);
  assert.equal(payload.userId, 42);
  assert.equal(payload.expirationTime, now + 3600);
});

test('generateAuthenticationToken + authenticateToken: host survives addresses at or above 128.0.0.0 (regression - ipv4ToInt() is unsigned, so these overflowed a signed int32 write and crashed userd on login)', () => {
  const now = Math.floor(Date.now() / 1000);
  const token = generateAuthenticationToken(0xc0a8010a, 42, now + 3600); // 192.168.1.10
  const payload = authenticateToken(0xc0a8010a, now, token);
  assert.ok(payload);
  assert.equal(payload.hostAddress, 0xc0a8010a);
});

test('authenticateToken: rejects a token presented from a different host', () => {
  const now = Math.floor(Date.now() / 1000);
  const token = generateAuthenticationToken(0x7f000001, 42, now + 3600);
  assert.equal(authenticateToken(0x0a000001, now, token), null);
});

test('authenticateToken: rejects an expired token', () => {
  const now = Math.floor(Date.now() / 1000);
  const token = generateAuthenticationToken(0x7f000001, 42, now - 1);
  assert.equal(authenticateToken(0x7f000001, now, token), null);
});

test('authenticateToken: rejects a non-positive user id', () => {
  const now = Math.floor(Date.now() / 1000);
  const token = generateAuthenticationToken(0x7f000001, 0, now + 3600);
  assert.equal(authenticateToken(0x7f000001, now, token), null);
});

test('authenticateToken: rejects a wrong-length buffer', () => {
  assert.equal(authenticateToken(0x7f000001, 0, Buffer.alloc(16)), null);
});

test('token flags (demo, staff) round-trip through byte 12; a token without flags decodes to none', () => {
  const now = Math.floor(Date.now() / 1000);
  const both = generateAuthenticationToken(0x7f000001, 42, now + 3600, TOKEN_FLAG_DEMO | TOKEN_FLAG_ALLOW_ALL_ROOMS);
  assert.equal(authenticateToken(0x7f000001, now, both)!.flags, TOKEN_FLAG_DEMO | TOKEN_FLAG_ALLOW_ALL_ROOMS);
  assert.equal(authenticateToken(0x7f000001, now, generateAuthenticationToken(0x7f000001, 42, now + 3600))!.flags, 0);
});

test('guestToken: a guest token of every game, with and without the demo flag, and nothing else counts as one', () => {
  for (const game of GAME_NAMES) {
    for (const demo of [false, true]) {
      const token = guestToken(game, demo);
      assert.equal(token.length, MAXIMUM_HANDOFF_TOKEN_SIZE);
      assert.equal(isGuestToken(token), true);
      assert.equal(isDemoGuestToken(token), demo);
      assert.equal(tokenGame(token), game);
    }
  }
  assert.equal(isDemoGuestToken(GUEST_TOKEN), false);
  const withUser = guestToken('MYTH1');
  withUser[11] = 1; // a user id: a real token, not a guest's
  assert.equal(isGuestToken(withUser), false);
  const trailing = guestToken('MYTH1');
  trailing[31] = 1;
  assert.equal(isGuestToken(trailing), false);
});

test('the game round-trips through byte 13 of a real token; none recorded reads as MYTH2', () => {
  const now = Math.floor(Date.now() / 1000);
  for (const game of GAME_NAMES) {
    assert.equal(authenticateToken(0x7f000001, now, generateAuthenticationToken(0x7f000001, 42, now + 3600, 0, game))!.game, game);
  }
  assert.equal(authenticateToken(0x7f000001, now, generateAuthenticationToken(0x7f000001, 42, now + 3600))!.game, 'MYTH2');
  const unknown = generateAuthenticationToken(0x7f000001, 42, now + 3600);
  unknown[13] = 200;
  assert.equal(authenticateToken(0x7f000001, now, unknown)!.game, 'MYTH2');
  unknown[13] = GAME_NAMES.length + 1; // the retired fourth game's byte
  assert.equal(authenticateToken(0x7f000001, now, unknown)!.game, 'MYTH2');
  assert.equal(tokenGame(Buffer.alloc(32)), 'MYTH2');
});

test('the applicationVersion rides in bytes 14-17 of a real or guest token, above the int16 and uint16 ranges too; none recorded is 0', () => {
  const now = Math.floor(Date.now() / 1000);
  const real = generateAuthenticationToken(0x7f000001, 42, now + 3600, TOKEN_FLAG_DEMO, 'MYTH3');
  assert.equal(authenticateToken(0x7f000001, now, real)!.applicationVersion, 0);
  for (const version of [1, 2185, 32768, 70000, 0x7fffffff]) {
    const stamped = withApplicationVersion(real, version);
    const payload = authenticateToken(0x7f000001, now, stamped)!;
    assert.deepEqual([payload.applicationVersion, payload.userId, payload.flags, payload.game], [version, 42, TOKEN_FLAG_DEMO, 'MYTH3']);
    const guest = withApplicationVersion(guestToken('MYTH1', true), version);
    assert.deepEqual([isGuestToken(guest), isDemoGuestToken(guest), tokenGame(guest), tokenApplicationVersion(guest)], [true, true, 'MYTH1', version]);
  }
  assert.equal(tokenApplicationVersion(real), 0, 'withApplicationVersion copies, it does not change the token it was given');
  assert.equal(tokenApplicationVersion(GUEST_TOKEN), 0);
  const trailing = withApplicationVersion(guestToken('MYTH2'), 5);
  trailing[18] = 1; // past the version: not a guest's
  assert.equal(isGuestToken(trailing), false);
});
