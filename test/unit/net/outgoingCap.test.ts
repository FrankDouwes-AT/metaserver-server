import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, connect } from 'net';
import type { Socket } from 'net';
import { once } from 'events';
import { writeWithinCap } from '../../../src/net/outgoingCap';
import { ClientConnection } from '../../../src/server/ClientConnection';
import { SocketTransport } from '../../../src/rooms/socketTransport';
import { PacketType } from '../../../src/types';
import { waitUntil } from '../../helpers/testHarness';

/** A connected pair: the server-side socket under test and a client that reads only when told to. */
async function pair(): Promise<{ server: Socket; client: Socket; close: () => void }> {
  const listener = createServer();
  listener.listen(0, '127.0.0.1');
  await once(listener, 'listening');
  const accepted = once(listener, 'connection');
  const client = connect((listener.address() as { port: number }).port, '127.0.0.1');
  const [server] = (await accepted) as [Socket];
  client.on('error', () => {});
  server.on('error', () => {});
  return { server, client, close: () => { client.destroy(); server.destroy(); listener.close(); } };
}

test('writeWithinCap: a reader that keeps up is untouched; one that stops reading is destroyed once its unsent bytes pass the limit (performance-wins.md N2)', async () => {
  const { server, client, close } = await pair();
  try {
    assert.equal(writeWithinCap(server, Buffer.alloc(100), 1000, 'test'), true);
    client.pause();
    // Loopback buffers swallow a lot before write() starts to queue, so keep writing until the limit trips.
    let alive = true;
    for (let i = 0; i < 2000 && alive; i++) alive = writeWithinCap(server, Buffer.alloc(64 * 1024), 1000, 'test');
    assert.equal(alive, false);
    assert.equal(server.destroyed, true);
  } finally {
    close();
  }
});

test('ClientConnection.send and SocketTransport.send disconnect a client that stopped reading', async () => {
  for (const kind of ['userd', 'room'] as const) {
    const { server, client, close } = await pair();
    try {
      const conn = kind === 'userd' ? new ClientConnection(server, () => {}) : new SocketTransport(server);
      conn.maximumOutgoingBytes = 10_000;
      conn.send(PacketType.RoomList, Buffer.alloc(10));
      assert.equal(server.destroyed, false, `${kind}: a small send is fine`);
      client.pause();
      for (let i = 0; i < 2000 && !server.destroyed; i++) conn.send(PacketType.RoomList, Buffer.alloc(30_000));
      await waitUntil(() => server.destroyed);
    } finally {
      close();
    }
  }
});
