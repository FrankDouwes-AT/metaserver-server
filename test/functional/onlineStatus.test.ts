/**
 * Online status: userd tracks who's online in a runtime set (DbContext.onlinePlayerIds, the
 * original's online_player_data[].logged_in_flag), never by room id - room 0 is a real room.
 * Leaving keeps the player's last room id, like handle_rs_player_leave_room_packet
 * (users_new/main.c:2880-2893). The HTML web admin shows the online set, not the room id.
 */

import { api } from '../helpers/apiClient';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { startTestRoom, waitUntil, withUserd, withUserdRoom } from '../helpers/testHarness';
import { joinAs, joinRoom, login } from '../helpers/flows';
import { decodePlayerSearchListData, encodePlayerSearchQueryData } from '../../src/protocol/roomProtocol';
import { PacketType } from '../../src/types';
import type { Socket } from 'net';

test('leaving a room marks the player offline but keeps their last room id, like the original', async () => {
  await withUserdRoom(async ({ userd, room }) => { // not room 0, a new account's default roomId
    const bob = await joinAs(userd, room.playerPort, 'bob');
    await waitUntil(() => userd.db.onlinePlayerIds.has(bob.playerId));
    assert.equal(userd.db.players.findById(bob.playerId)!.roomId, 1);

    bob.client.end();
    await waitUntil(() => !userd.db.onlinePlayerIds.has(bob.playerId));
    assert.equal(userd.db.players.findById(bob.playerId)!.roomId, 1);

    bob.userdClient.end();
  }, {}, 1);
});

test('the API shows a player in room 0 as online, and as offline once they leave', async () => {
  await withUserdRoom(async ({ userd, room }) => { // the trap: roomId 0 used to render as "-"
    userd.db.players.create('never', 'pw'); // never logged in
    const alice = await joinAs(userd, room.playerPort, 'alice');
    await waitUntil(() => userd.db.onlinePlayerIds.has(alice.playerId));

    const online = await api(userd, 'GET', `/players/${alice.playerId}`);
    assert.equal(online.json.online, true);
    assert.equal(online.json.roomId, 0);
    assert.deepEqual((await api(userd, 'GET', '/players/online')).json.playerIds, [alice.playerId]);

    alice.client.end();
    await waitUntil(() => !userd.db.onlinePlayerIds.has(alice.playerId));

    const offline = await api(userd, 'GET', `/players/${alice.playerId}`);
    assert.equal(offline.json.online, false);
    assert.equal(offline.json.roomId, 0, 'the last room is kept');
    assert.equal(JSON.stringify(offline.json).includes('"password"'), false);

    alice.userdClient.end();
  });
});

test('Player Search lists online players only, in account id order whatever order they came online in', async () => {
  await withUserdRoom(async ({ userd, room }) => {
    for (const name of ['amber', 'anna', 'alexis', 'bert']) userd.db.players.create(name, 'pw');
    const online: Awaited<ReturnType<typeof joinAs>>[] = [];
    // alexis (the later account) comes online before amber; anna stays offline; bert and zed don't match.
    for (const name of ['alexis', 'amber', 'bert']) {
      const { token, client } = await login(userd.userServer.port, { username: name, password: 'pw' });
      online.push({ ...(await joinRoom(room.playerPort, token, name)), userdClient: client });
    }
    const zed = await joinAs(userd, room.playerPort, 'zed');
    online.push(zed);
    await waitUntil(() => online.every((p) => userd.db.onlinePlayerIds.has(p.playerId)));

    zed.client.send(PacketType.PlayerSearchQuery, encodePlayerSearchQueryData('a'));
    const results = decodePlayerSearchListData((await zed.client.waitFor(PacketType.PlayerSearchList)).body);
    assert.deepEqual(results.map((r) => userd.db.players.findById(r.playerId)!.login), ['amber', 'alexis']);
    for (const p of online) {
      p.client.end();
      p.userdClient.end();
    }
  });
});

test('a room whose link to userd dies without sending its leaves marks its players offline; another room\'s stay online', async () => {
  await withUserd({}, async (userd) => {
    const [crashing, other] = [await startTestRoom(userd, 0), await startTestRoom(userd, 1)];
    try {
      const bob = await joinAs(userd, crashing.playerPort, 'bob');
      const carol = await joinAs(userd, other.playerPort, 'carol');
      await waitUntil(() => userd.db.onlinePlayerIds.has(bob.playerId) && userd.db.onlinePlayerIds.has(carol.playerId));

      // A crash, not RoomServer.stop() (which sends a leave per player first).
      (crashing as unknown as { roomLinkSocket: Socket }).roomLinkSocket.destroy();
      await waitUntil(() => !userd.db.onlinePlayerIds.has(bob.playerId));
      assert.equal(userd.db.onlinePlayerIds.has(carol.playerId), true);
      assert.equal(userd.db.players.findById(bob.playerId)!.roomId, 0, 'the last room id is kept');
      for (const p of [bob, carol]) {
        p.client.end();
        p.userdClient.end();
      }
    } finally {
      crashing.stop();
      other.stop();
    }
  });
});
