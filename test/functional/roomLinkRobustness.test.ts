/**
 * Regression tests for G38:
 * - a second room registering with an id that's already live no longer silently overwrites
 *   the first room's mapping;
 * - an unknown room-link packet type disconnects the connection, like handle_room_data
 *   (users_new/main.c:2249-2251).
 * The score-field overflow part of G38 is covered by the "survive values above the signed
 * int16 range" tests in test/unit/protocol/roomLink.test.ts.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { connect, Socket } from 'net';
import { startTestRoom, waitUntil, withUserd } from '../helpers/testHarness';
import { encodeRsLoginData, decodeRsLoginFailureData } from '../../src/protocol/roomLink/packets';
import { buildShortPacket } from '../../src/protocol/shortHeader';
import { ShortHeaderFramer } from '../../src/net/shortHeaderFramer';
import { RoomLinkPacketType } from '../../src/types';
import type { RawPacket } from '../../src/types';

function rawConnect(port: number): Promise<Socket> {
  return new Promise((resolve, reject) => {
    const socket = connect(port, '127.0.0.1');
    socket.once('connect', () => resolve(socket));
    socket.once('error', reject);
  });
}

function closed(socket: Socket): Promise<void> {
  return new Promise((resolve) => {
    if (socket.destroyed) return resolve();
    socket.once('close', () => resolve());
  });
}

test('a second room registering with an already-live id is rejected, not silently swapped in', async () => {
  await withUserd({}, async (userd) => {
    const first = await startTestRoom(userd, 0);
    try {
      const before = userd.db.liveRooms.get(0);
      assert.ok(before);

      const socket = await rawConnect(userd.roomLinkServer.port);
      const framer = new ShortHeaderFramer();
      const packets: RawPacket[] = [];
      socket.on('data', (chunk: Buffer) => packets.push(...framer.push(chunk)));
      try {
        socket.write(buildShortPacket(RoomLinkPacketType.RsLogin, encodeRsLoginData({ port: 12345, identifier: 0, password: userd.roomPassword })));
        await closed(socket);

        const failure = packets.find((p) => p.type === RoomLinkPacketType.RsLoginFailure);
        assert.ok(failure, 'the second registration should get RsLoginFailure, not RsLoginSuccessful');
        assert.notEqual(decodeRsLoginFailureData(failure!.body).errorCode, undefined);

        // The first room's mapping is untouched: still the same connection, same port.
        const after = userd.db.liveRooms.get(0);
        assert.equal(after!.port, before!.port);
        assert.notEqual(after!.port, 12345);
      } finally {
        if (!socket.destroyed) socket.destroy();
      }
    } finally {
      first.stop();
    }
  });
});

test('an unknown room-link packet type disconnects the connection', async () => {
  await withUserd({}, async (userd) => {
    const socket = await rawConnect(userd.roomLinkServer.port);
    try {
      socket.write(buildShortPacket(RoomLinkPacketType.RsLogin, encodeRsLoginData({ port: 1, identifier: 0, password: userd.roomPassword })));
      const framer = new ShortHeaderFramer();
      const packets: RawPacket[] = [];
      socket.on('data', (chunk: Buffer) => packets.push(...framer.push(chunk)));
      await waitUntil(() => packets.some((p) => p.type === RoomLinkPacketType.RsLoginSuccessful));

      socket.write(buildShortPacket(9999)); // not a real RoomLinkPacketType
      await closed(socket);
    } finally {
      if (!socket.destroyed) socket.destroy();
    }
  });
});
