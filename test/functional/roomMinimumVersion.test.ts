/**
 * The room-side minimum client version check (RoomServer.versionAllowed; minimum-game-version-plan.md step 9): userd
 * records the client's applicationVersion in the token, and a room refuses a token below its game's minimum with
 * code 2, so a minimum raised through the API also stops tokens issued before it.
 */

import { api } from '../helpers/apiClient';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { startTestRoom, withUserd, withUserdRoom } from '../helpers/testHarness';
import { joinAs, joinRoom, login, LoginRejected, roomLinkBarrier } from '../helpers/flows';
import { generateAuthenticationToken, withApplicationVersion } from '../../src/auth/token';
import { ServerMessageCode } from '../../src/types';
import type { TestUserd } from '../helpers/testHarness';

const ROOMS = ['MYTH2 0 0 0 -1 99 0', 'MYTH 1 0 0 -1 99 0'].join('\n');

const tooOld = (err: unknown): boolean => err instanceof LoginRejected && err.code === ServerMessageCode.LoginFailedInvalidVersion;

async function putVersions(userd: TestUserd, versions: Record<string, number>): Promise<number> {
  return (await api(userd, 'PUT', '/minimum-versions', versions)).status;
}

test('a minimum raised through the API reaches the room: a token issued before it below the minimum is refused with code 2, a new login at it gets in, other games are untouched', async () => {
  await withUserdRoom(async ({ userd, room }) => {
    const watcher = await joinAs(userd, room.playerPort, 'watcher');
    userd.db.players.create('alice', 'pw');
    const old = await login(userd.userServer.port, { username: 'alice', password: 'pw', applicationVersion: 2184 });
    const oldGuest = await login(userd.userServer.port, { username: 'guest', applicationVersion: 2184 });
    const otherGame = await login(userd.userServer.port, { username: 'alice', password: 'pw', application: 'MYTH1', applicationVersion: 2184 });

    assert.equal(await putVersions(userd, { MYTH1: 0, MYTH2: 2185, MYTH3: 0 }), 200);
    // Everything userd sent the room before this round trip, the new minimums included, has been handled.
    await roomLinkBarrier(watcher);

    await assert.rejects(joinRoom(room.playerPort, old.token, 'alice'), tooOld);
    await assert.rejects(joinRoom(room.playerPort, oldGuest.token, 'guest'), tooOld);
    const fresh = await login(userd.userServer.port, { username: 'alice', password: 'pw', applicationVersion: 2185 });
    (await joinRoom(room.playerPort, fresh.token, 'alice')).client.end();
    (await joinRoom(room.playerPort, otherGame.token, 'alice1')).client.end();
    for (const client of [watcher.client, watcher.userdClient, old.client, oldGuest.client, otherGame.client, fresh.client]) client.end();
  }, { roomsList: ROOMS });
});

test('a room registering after the minimum was set gets it from userd; a token from before the version was recorded (0) is refused, above the int16 range too', async () => {
  await withUserd({ roomsList: ROOMS }, async (userd) => {
    userd.db.minimumVersions.set('MYTH2', 70000);
    const room = await startTestRoom(userd, 0);
    try {
      userd.db.players.create('watcher', 'pw');
      const { token, client } = await login(userd.userServer.port, { username: 'watcher', password: 'pw', applicationVersion: 70000 });
      const watcher = await joinRoom(room.playerPort, token, 'watcher');
      await roomLinkBarrier(watcher);

      const bob = userd.db.players.create('bob', 'pw');
      const stale = generateAuthenticationToken(0x7f000001, bob.playerId, Math.floor(Date.now() / 1000) + 3600, userd.tokenSecret, 0, 'MYTH2');
      await assert.rejects(joinRoom(room.playerPort, stale, 'bob'), tooOld);
      await assert.rejects(joinRoom(room.playerPort, withApplicationVersion(stale, 69999), 'bob'), tooOld);
      (await joinRoom(room.playerPort, withApplicationVersion(stale, 70000), 'bob')).client.end();
      watcher.client.end();
      client.end();
    } finally {
      room.stop();
    }
  });
});
