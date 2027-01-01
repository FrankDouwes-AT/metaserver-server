/**
 * The test helper itself: ProtocolClient.waitFor()'s timeout path. Driven over a real socket
 * against a bare TCP server (not userd/a room) so the only thing under test is the helper.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'net';
import type { Server, Socket } from 'net';
import { ProtocolClient } from '../helpers/protocolClient';
import { buildPacket } from '../../src/protocol/packets';
import { PacketType } from '../../src/types';

test('a waitFor() that timed out does not swallow the next matching packet', async () => {
  let serverSide: Socket | undefined;
  const server: Server = createServer((socket) => {
    serverSide = socket;
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const client = await ProtocolClient.connect((server.address() as { port: number }).port);
  try {
    await assert.rejects(client.waitFor(PacketType.RoomList, 50), /timed out/);

    serverSide!.write(buildPacket(PacketType.RoomList));
    // Before the fix the timed-out waiter was never deregistered, so it took this packet
    // and resolved its already-rejected promise - leaving nothing for this call to find.
    const packet = await client.waitFor(PacketType.RoomList, 1000);
    assert.equal(packet.type, PacketType.RoomList);
  } finally {
    client.destroy();
    serverSide?.destroy();
    server.close();
  }
});
