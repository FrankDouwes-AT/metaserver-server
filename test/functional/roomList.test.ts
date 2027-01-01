/**
 * Room list refreshes for players already sitting in a room's
 * "Room list refreshes" section. The original only ever handed a client its room list at
 * userd login here too until this was ported: users_new/main.c's send_room_list_to_rooms
 * pushes _rs_room_list_packet to every room (forced when a room registers, otherwise at most
 * every TICKS_BEFORE_UPDATING_ROOM_LIST on a room's status update), and room_new re-sends each
 * of its clients their own filtered copy (send_room_list_to_client, room_new/server_code.c).
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { connect, type Socket } from 'net';
import { once } from 'events';
import { networkInterfaces } from 'os';
import { startTestRoom, startTestUserd, waitUntil, type TestUserd, withUserd } from '../helpers/testHarness';
import { joinRoom, login } from '../helpers/flows';
import { decodeRoomListData } from '../../src/protocol/packets';
import { encodeRsLoginData, encodeRsUpdateRoomDataData } from '../../src/protocol/roomLink/packets';
import { buildShortPacket } from '../../src/protocol/shortHeader';
import { PacketType, RoomLinkPacketType } from '../../src/types';
import { tryIpv4ToInt } from '../../src/net/ipv4';

/** A bare room-link client standing in for a RoomServer, so a test can send RsUpdateRoomData
 * on demand instead of waiting out RoomServer's own 30-second status timer. */
async function connectFakeRoom(userd: TestUserd, roomId: number, playerPort: number): Promise<Socket> {
  const socket = connect(userd.roomLinkServer.port, '127.0.0.1');
  socket.on('data', () => {}); // userd's RsLoginSuccessful/pings/etc. - not under test here
  socket.on('error', () => {});
  await once(socket, 'connect');
  socket.write(buildShortPacket(RoomLinkPacketType.RsLogin, encodeRsLoginData({ port: playerPort, identifier: roomId, password: userd.roomPassword })));
  await waitUntil(() => userd.db.liveRooms.has(roomId));
  return socket;
}

test('a player gets their own filtered room list pushed through the room right after joining it (send_room_list_to_client, room_new/server_code.c) - previously a client only ever received one, at userd login', async () => {
  await withUserd({}, async (userd) => {
    const room0 = await startTestRoom(userd, 0);
    try {
      const room1 = await startTestRoom(userd, 1);
      try {
        const room2 = await startTestRoom(userd, 2); // MYTH3-only (DEFAULT_ROOMS_LST) - must be filtered out for a MYTH2 client
        try {
          userd.db.players.create('alice', 'pw');
          const { token, client: userdClient } = await login(userd.userServer.port, { username: 'alice', password: 'pw', application: 'MYTH2' });
          const { client } = await joinRoom(room1.playerPort, token, 'alice');

          // This packet is only safe for a real client AFTER the room's _login_successful_msg
          // (a _room_list_packet still in the client's initial-connect state makes it switch
          // rooms again - see the doc section above). It is by construction: the room sends
          // that message before RsPlayerEnterRoom, and userd's list only follows that.
          const rooms = decodeRoomListData((await client.waitFor(PacketType.RoomList)).body);
          assert.deepEqual(rooms.map((r) => r.roomId).sort(), [0, 1]);
          assert.equal(rooms.find((r) => r.roomId === 1)?.port, room1.playerPort);

          client.end();
          userdClient.end();
        } finally {
          room2.stop();
        }
      } finally {
        room1.stop();
      }
    } finally {
      room0.stop();
    }
  });
});

test('a room coming online pushes players already sitting in another room an updated list that includes it (send_room_list_to_rooms(TRUE) from handle_rs_login_packet, users_new/main.c)', async () => {
  await withUserd({}, async (userd) => {
    const room0 = await startTestRoom(userd, 0);
    try {
      userd.db.players.create('alice', 'pw');
      const { token, client: userdClient } = await login(userd.userServer.port, { username: 'alice', password: 'pw' });
      const { client } = await joinRoom(room0.playerPort, token, 'alice');
      const onArrival = decodeRoomListData((await client.waitFor(PacketType.RoomList)).body);
      assert.deepEqual(onArrival.map((r) => r.roomId), [0]);

      const room1 = await startTestRoom(userd, 1);
      try {
        const afterRegistration = decodeRoomListData((await client.waitFor(PacketType.RoomList)).body);
        assert.deepEqual(afterRegistration.map((r) => r.roomId).sort(), [0, 1]);
        assert.equal(afterRegistration.find((r) => r.roomId === 1)?.port, room1.playerPort);

        client.end();
        userdClient.end();
      } finally {
        room1.stop();
      }
    } finally {
      room0.stop();
    }
  });
});

test('the broadcast checks roster rooms per player: a tournament room coming online is pushed to a roster player, not to anyone else (performance-wins.md C2)', async () => {
  const roomsList = ['MYTH2 0 0 0 -1 99 0', 'MYTH2 1 0 0 -1 99 1'].join('\n');
  await withUserd({ roomsList }, async (userd) => {
    const room0 = await startTestRoom(userd, 0);
    try {
      const [bobId] = ['bob', 'carol'].map((name) => userd.db.players.create(name, 'pw').playerId);
      userd.db.rosters.set(1, 'solo', 1, [{ playerId: bobId!, entrantId: 1 }]);
      const seated = [];
      for (const name of ['bob', 'carol']) {
        const { token, client: userdClient } = await login(userd.userServer.port, { username: name, password: 'pw' });
        const { client } = await joinRoom(room0.playerPort, token, name);
        assert.deepEqual(decodeRoomListData((await client.waitFor(PacketType.RoomList)).body).map((r) => r.roomId), [0]);
        seated.push({ client, userdClient });
      }
      const [bob, carol] = seated as [(typeof seated)[0], (typeof seated)[0]];

      const room1 = await startTestRoom(userd, 1);
      try {
        assert.deepEqual(decodeRoomListData((await bob.client.waitFor(PacketType.RoomList)).body).map((r) => r.roomId).sort(), [0, 1]);
        assert.deepEqual(decodeRoomListData((await carol.client.waitFor(PacketType.RoomList)).body).map((r) => r.roomId), [0]);
        for (const p of seated) {
          p.client.end();
          p.userdClient.end();
        }
      } finally {
        room1.stop();
      }
    } finally {
      room0.stop();
    }
  });
});

test('a room\'s status update inside the throttle window does not re-push room lists (send_room_list_to_rooms(FALSE) only sends once TICKS_BEFORE_UPDATING_ROOM_LIST has passed since the last send)', async () => {
  const userd = await startTestUserd(); // default 45-second window
  try {
    const room0 = await startTestRoom(userd, 0);
    try {
      userd.db.players.create('alice', 'pw');
      const { token, client: userdClient } = await login(userd.userServer.port, { username: 'alice', password: 'pw' });
      const { client } = await joinRoom(room0.playerPort, token, 'alice');
      await client.waitFor(PacketType.RoomList); // arrival

      const fakeRoom = await connectFakeRoom(userd, 1, 54321);
      try {
        await client.waitFor(PacketType.RoomList); // forced push for the registration itself

        fakeRoom.write(buildShortPacket(RoomLinkPacketType.RsUpdateRoomData, encodeRsUpdateRoomDataData({ playerCount: 7, gameCount: 2 })));
        await waitUntil(() => userd.db.liveRooms.get(1)?.playerCount === 7); // processed...
        await assert.rejects(client.waitFor(PacketType.RoomList, 200)); // ...but throttled

        client.end();
        userdClient.end();
      } finally {
        fakeRoom.destroy();
      }
    } finally {
      room0.stop();
    }
  } finally {
    userd.close();
  }
});

test('a room\'s status update outside the throttle window re-pushes room lists with the new counts, including a room port above the signed int16 range', async () => {
  await withUserd({ roomListUpdateIntervalMs: 0 }, async (userd) => {
    const room0 = await startTestRoom(userd, 0);
    try {
      userd.db.players.create('alice', 'pw');
      const { token, client: userdClient } = await login(userd.userServer.port, { username: 'alice', password: 'pw' });
      const { client } = await joinRoom(room0.playerPort, token, 'alice');
      await client.waitFor(PacketType.RoomList); // arrival

      const fakeRoom = await connectFakeRoom(userd, 1, 54321);
      try {
        await client.waitFor(PacketType.RoomList); // forced push for the registration itself

        fakeRoom.write(buildShortPacket(RoomLinkPacketType.RsUpdateRoomData, encodeRsUpdateRoomDataData({ playerCount: 7, gameCount: 2 })));
        const refreshed = decodeRoomListData((await client.waitFor(PacketType.RoomList)).body);
        const fake = refreshed.find((r) => r.roomId === 1);
        assert.equal(fake?.playerCount, 7);
        assert.equal(fake?.gameCount, 2);
        assert.equal(fake?.port, 54321);

        client.end();
        userdClient.end();
      } finally {
        fakeRoom.destroy();
      }
    } finally {
      room0.stop();
    }
  });
});

/** This machine's first non-loopback IPv4 address, for tests that need a client to reach
 * userd the way a LAN player would. undefined on a machine with none (some CI sandboxes). */
function lanAddress(): string | undefined {
  for (const addresses of Object.values(networkInterfaces())) {
    for (const info of addresses ?? []) {
      if (info.family === 'IPv4' && !info.internal) return info.address;
    }
  }
  return undefined;
}

const LAN_ADDRESS = lanAddress();
const NO_LAN = LAN_ADDRESS === undefined ? 'no non-loopback IPv4 interface on this machine' : false;
const CONFIGURED_HOST = 0xcb007105; // 203.0.113.5

test('a client that reached userd over a LAN interface sees in-process rooms at that interface\'s address, at login and in the in-room refresh - not 127.0.0.1', { skip: NO_LAN }, async () => {
  const lan = LAN_ADDRESS!;
  // Only the listeners this test's client reaches over the LAN address bind it.
  await withUserd({ userServerHost: lan }, async (userd) => {
    const room0 = await startTestRoom(userd, 0, undefined, { playerHost: lan });
    try {
      userd.db.players.create('alice', 'pw');
      const { token, rooms, client: userdClient } = await login(userd.userServer.port, { username: 'alice', password: 'pw', host: lan });
      assert.equal(rooms.find((r) => r.roomId === 0)?.host, tryIpv4ToInt(lan));

      const { client } = await joinRoom(room0.playerPort, token, 'alice', lan);
      const refreshed = decodeRoomListData((await client.waitFor(PacketType.RoomList)).body);
      assert.equal(refreshed.find((r) => r.roomId === 0)?.host, tryIpv4ToInt(lan));

      client.end();
      userdClient.end();
    } finally {
      room0.stop();
    }
  });
});

test('with ADVERTISED_HOST set, a non-loopback client sees in-process rooms at that address', { skip: NO_LAN }, async () => {
  const lan = LAN_ADDRESS!;
  await withUserd({ advertisedHost: CONFIGURED_HOST, userServerHost: lan }, async (userd) => {
    const room0 = await startTestRoom(userd, 0, undefined, { playerHost: lan });
    try {
      userd.db.players.create('alice', 'pw');
      const { token, rooms, client: userdClient } = await login(userd.userServer.port, { username: 'alice', password: 'pw', host: lan });
      assert.equal(rooms.find((r) => r.roomId === 0)?.host, CONFIGURED_HOST);

      const { client } = await joinRoom(room0.playerPort, token, 'alice', lan);
      const refreshed = decodeRoomListData((await client.waitFor(PacketType.RoomList)).body);
      assert.equal(refreshed.find((r) => r.roomId === 0)?.host, CONFIGURED_HOST);

      client.end();
      userdClient.end();
    } finally {
      room0.stop();
    }
  });
});

test('a client on this same machine (loopback) still sees 127.0.0.1, even with ADVERTISED_HOST set - so a local player never depends on NAT hairpinning', async () => {
  await withUserd({ advertisedHost: CONFIGURED_HOST }, async (userd) => {
    const room0 = await startTestRoom(userd, 0);
    try {
      const { rooms, client: userdClient } = await login(userd.userServer.port, { username: 'guest' });
      assert.equal(rooms.find((r) => r.roomId === 0)?.host, 0x7f000001);
      userdClient.end();
    } finally {
      room0.stop();
    }
  });
});
