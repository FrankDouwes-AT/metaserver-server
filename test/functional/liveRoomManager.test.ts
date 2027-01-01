/**
 * LiveRoomManager (src/rooms/LiveRoomManager.ts) - starting every room straight from the
 * database in-process, the way index.ts does at boot, instead of a test manually spinning up
 * one RoomServer at a time via startTestRoom().
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'net';
import { findFreePortRange, startTestUserd, TEST_LISTEN_HOST, waitUntil, withUserd } from '../helpers/testHarness';
import { joinRoom, login } from '../helpers/flows';
import { ProtocolClient } from '../helpers/protocolClient';
import { DEFAULT_MAXIMUM_PLAYERS_PER_ROOM } from '../../src/rooms/LiveRoomManager';
import { decodeServerMessageData } from '../../src/protocol/packets';
import { PacketType, ServerMessageCode } from '../../src/types';

test('start(): boots every room already in the database, reachable by a real client with no per-room setup', async () => {
  await withUserd({}, async (userd) => {
    userd.liveRooms.start(userd.db.roomsList);
    await waitUntil(() => userd.db.liveRooms.has(0) && userd.db.liveRooms.has(1));

    const { rooms, token, client: userdClient } = await login(userd.userServer.port, { username: 'guest' });
    const room0 = rooms.find((r) => r.roomId === 0);
    assert.ok(room0);

    const { playerId, client } = await joinRoom(room0.port, token, 'guest1');
    assert.ok(playerId >= 0x40000000);
    client.end();
    userdClient.end();
  });
});

test('startRoom(): starting an already-running roomId again is a no-op, not a crash or a second listener', async () => {
  await withUserd({}, async (userd) => {
    const entry = userd.db.findRoomListEntry(0);
    assert.ok(entry);

    userd.liveRooms.startRoom(entry);
    await waitUntil(() => userd.db.liveRooms.has(0));
    const firstAddress = userd.db.liveRooms.get(0);

    userd.liveRooms.startRoom(entry);
    // No new registration to wait for - assert the live entry is still the same one.
    assert.deepEqual(userd.db.liveRooms.get(0), firstAddress);
  });
});

test('basePort (ROOM_BASE_PORT): each room binds base + roomId, and that is the port userd advertises', async () => {
  const base = await findFreePortRange(3);
  await withUserd({ roomBasePort: base }, async (userd) => {
    userd.liveRooms.start(userd.db.roomsList);
    await waitUntil(() => [0, 1, 2].every((id) => userd.db.liveRooms.has(id)));
    for (const id of [0, 1, 2]) assert.equal(userd.db.liveRooms.get(id)?.port, base + id);

    const { rooms, token, client: userdClient } = await login(userd.userServer.port, { username: 'guest' });
    const room0 = rooms.find((r) => r.roomId === 0);
    assert.equal(room0?.port, base);
    const { client } = await joinRoom(base, token, 'guest1');
    client.end();
    userdClient.end();
  });
});

test('basePort: a room whose port is taken fails on its own (no crash, no other port), and can be retried', async () => {
  const base = await findFreePortRange(2);
  const squatter = createServer();
  await new Promise<void>((resolve) => squatter.listen(base + 1, TEST_LISTEN_HOST, resolve));
  const userd = await startTestUserd({ roomBasePort: base });
  try {
    userd.liveRooms.start(userd.db.roomsList.filter((e) => e.roomId <= 1));
    await waitUntil(() => userd.db.liveRooms.has(0));
    await waitUntil(() => !userd.liveRooms.isRunning(1));
    assert.equal(userd.db.liveRooms.has(1), false);

    // Once the port is free again, starting the room again works (it wasn't left half-registered).
    await new Promise((resolve) => squatter.close(resolve));
    const entry1 = userd.db.findRoomListEntry(1);
    assert.ok(entry1);
    userd.liveRooms.startRoom(entry1);
    await waitUntil(() => userd.db.liveRooms.has(1));
    assert.equal(userd.db.liveRooms.get(1)?.port, base + 1);
  } finally {
    squatter.close();
    userd.close();
  }
});

test('basePort: base + roomId above 65535 is refused up front instead of binding somewhere else', async () => {
  await withUserd({ roomBasePort: 65535 }, async (userd) => {
    const entry1 = userd.db.findRoomListEntry(1);
    assert.ok(entry1);
    assert.throws(() => userd.liveRooms.startRoom(entry1), /65536/);
    assert.equal(userd.liveRooms.isRunning(1), false);
    // start() logs and skips the bad room rather than aborting every room after it.
    assert.doesNotThrow(() => userd.liveRooms.start([entry1]));
  });
});

test('a room with its own maximumPlayers reports it at room login and enforces it at accept time; a room without one keeps the global default', async () => {
  // The per-host pending cap (G59) is raised: every filler comes from loopback.
  await withUserd({ roomMaxPendingPerHost: 32 }, async (userd) => {
    const small = { ...userd.db.findRoomListEntry(0)!, roomId: 9, maximumPlayers: 1 };
    userd.db.addRoomListEntry(small);
    userd.liveRooms.startRoom(small);
    userd.liveRooms.startRoom(userd.db.findRoomListEntry(1)!);
    await waitUntil(() => userd.db.liveRooms.has(9) && userd.db.liveRooms.has(1));

    const { token, client: userdClient } = await login(userd.userServer.port, { username: 'guest' });
    const inSmall = await joinRoom(userd.db.liveRooms.get(9)!.port, token, 'guest1');
    assert.equal(inSmall.maximumPlayers, 1);
    const inDefault = await joinRoom(userd.db.liveRooms.get(1)!.port, token, 'guest2');
    assert.equal(inDefault.maximumPlayers, DEFAULT_MAXIMUM_PLAYERS_PER_ROOM);

    // Accept-time cap is maximumPlayers + ROOM_PLAYER_LIMIT_SLOP (15): 1 joined + 15 more sockets fill it.
    const fillers: ProtocolClient[] = [];
    for (let i = 0; i < 15; i++) fillers.push(await ProtocolClient.connect(userd.db.liveRooms.get(9)!.port, TEST_LISTEN_HOST));
    const refused = await ProtocolClient.connect(userd.db.liveRooms.get(9)!.port, TEST_LISTEN_HOST);
    const rejection = await refused.waitFor(PacketType.ServerMessage);
    assert.equal(decodeServerMessageData(rejection.body).code, ServerMessageCode.RoomFull);

    for (const filler of fillers) filler.end();
    inSmall.client.end();
    inDefault.client.end();
    userdClient.end();
  });
});
