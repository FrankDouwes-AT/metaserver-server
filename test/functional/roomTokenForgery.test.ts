/**
 * F1 regression (security audit 2027-01-02): a room must not admit a client on a forged authentication token. Before
 * the token was HMAC-signed (auth/token.ts), anyone who could reach a room port could hand it a token naming any
 * account - including an admin's - and be logged in as that account with no password. The room now rejects any token
 * without a valid tag, so only a token userd actually issued (signed with the shared secret) is admitted.
 *
 * Driven over a real socket via joinRoom(), against a real RoomServer (test/helpers/testHarness.ts).
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { withUserdRoom } from '../helpers/testHarness';
import { joinRoom, login, LoginRejected } from '../helpers/flows';
import { generateAuthenticationToken } from '../../src/auth/token';

const LOOPBACK = 0x7f000001; // 127.0.0.1, what joinRoom connects from
const hourFromNow = () => Math.floor(Date.now() / 1000) + 3600;

test('a room rejects a token forged for another account (no valid tag), and one signed with the wrong secret', async () => {
  await withUserdRoom(async ({ userd, room }) => {
    const victim = userd.db.players.create('victim', 'the-real-password');

    // The old attack: craft a token naming the victim's id, then strip the tag (what a pre-hardening token looked
    // like, and all an attacker without the secret can produce).
    const untagged = generateAuthenticationToken(LOOPBACK, victim.playerId, hourFromNow(), userd.tokenSecret);
    untagged.fill(0, 18);
    await assert.rejects(joinRoom(room.playerPort, untagged, 'victim'), LoginRejected, 'an untagged token must be refused');

    // A tag computed with a secret the attacker guessed is no better.
    const wrongSecret = generateAuthenticationToken(LOOPBACK, victim.playerId, hourFromNow(), Buffer.alloc(32, 0xff));
    await assert.rejects(joinRoom(room.playerPort, wrongSecret, 'victim'), LoginRejected, 'a wrong-secret tag must be refused');
  });
});

test('a room still admits a genuine token userd issued for the account', async () => {
  await withUserdRoom(async ({ userd, room }) => {
    userd.db.players.create('player', 'pw');
    const { token, playerId } = await login(userd.userServer.port, { username: 'player', password: 'pw' }).then(async (r) => ({
      token: r.token,
      playerId: r.userId,
    }));
    const joined = await joinRoom(room.playerPort, token, 'player');
    assert.equal(joined.playerId, playerId);
    joined.client.end();
  });
});
