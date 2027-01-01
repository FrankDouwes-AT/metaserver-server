/**
 * Room names (porting-status.md G28b): the welcome line names the room from room_names[]
 * (src/rooms/roomNames.ts), the same name the Myth client shows for that id.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { startTestRoom, waitUntil, withUserd } from '../helpers/testHarness';
import { login } from '../helpers/flows';
import { api } from '../helpers/apiClient';
import { ProtocolClient } from '../helpers/protocolClient';
import { decodeMessageOfTheDayData } from '../../src/protocol/packets';
import { encodeRoomLoginData } from '../../src/protocol/roomProtocol';
import { PacketType } from '../../src/types';

test('registering a room through the API starts it, and the room list names it', async () => {
  await withUserd({}, async (userd) => {
    const res = await api(userd, 'POST', '/rooms', { roomId: 11, applicationNames: ['MYTH2'] });
    assert.equal(res.status, 201);
    await waitUntil(() => userd.db.liveRooms.has(11));
    const { rooms, client } = await login(userd.userServer.port, { username: 'guest' });
    client.end();
    assert.ok(rooms.some((r) => r.roomId === 11));
  });
});

test('the API lists a room with its live state', async () => {
  await withUserd({ roomsList: ['MYTH2 0 0 0 -1 99 0', 'MYTH2 1 0 0 -1 99 0'].join('\n') }, async (userd) => {
    const room = await startTestRoom(userd, 1);
    try {
      const list = (await api(userd, 'GET', '/rooms')).json.rooms as Array<{ roomId: number; connected: boolean }>;
      assert.deepEqual(list.map((r) => [r.roomId, r.connected]), [[0, false], [1, true]]);
    } finally {
      room.stop();
    }
  });
});

test('entering a room first shows "Welcome to <room name>.", then the MOTD', async () => {
  await withUserd({ roomsList: ['MYTH2 0 0 0 -1 99 0', 'MYTH2 31 0 0 -1 99 0', 'MYTH2 90 0 0 -1 99 0'].join('\n') }, async (userd) => {
    userd.db.motd.set('read the rules');
    for (const [roomId, welcome] of [[0, 'Welcome to Ash.'], [31, 'Welcome to Brazil 1.'], [90, undefined]] as const) {
      const room = await startTestRoom(userd, roomId);
      try {
        const { token, client: userdClient } = await login(userd.userServer.port, { username: 'guest' });
        const client = await ProtocolClient.connect(room.playerPort);
        client.send(PacketType.RoomLogin, encodeRoomLoginData({ token, name: 'alice' }));
        // A room past the name table (90) has no welcome, so the MOTD is its only notice.
        const expected = welcome === undefined ? ['read the rules'] : [welcome, 'read the rules'];
        const texts: string[] = [];
        for (let i = 0; i < expected.length; i++) texts.push(decodeMessageOfTheDayData((await client.waitFor(PacketType.MessageOfTheDay)).body));
        assert.deepEqual(texts, expected);
        client.end();
        userdClient.end();
      } finally {
        room.stop();
      }
    }
  });
});
