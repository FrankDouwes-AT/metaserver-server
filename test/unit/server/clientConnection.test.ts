import { mock, test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import type { Socket } from 'node:net';
import { ClientConnection } from '../../../src/server/ClientConnection';
import { buildPacket } from '../../../src/protocol/packets';
import { isDebugEnabled } from '../../../src/debug';
import { PacketType } from '../../../src/types';

/** Just enough of a socket for ClientConnection: 'data' in, write() out. */
function fakeSocket(): Socket & { written: Buffer[] } {
  const socket = new EventEmitter() as Socket & { written: Buffer[] };
  socket.written = [];
  Object.assign(socket, {
    remoteAddress: '127.0.0.1',
    remotePort: 1234,
    write: (chunk: Buffer) => socket.written.push(chunk),
    destroy: () => undefined,
  });
  return socket;
}

test('packets in and out write no log line unless DEBUG is on (performance-wins.md stdout can be synchronous)', () => {
  const log = mock.method(console, 'log', () => undefined);
  try {
    const socket = fakeSocket();
    const received: PacketType[] = [];
    const conn = new ClientConnection(socket, (_c, packet) => received.push(packet.type));
    socket.emit('data', buildPacket(PacketType.Login, Buffer.alloc(4)));
    conn.send(PacketType.RoomList, Buffer.alloc(4));

    assert.deepEqual(received, [PacketType.Login]);
    assert.equal(socket.written.length, 1);
    const packetLines = log.mock.calls.filter((call) => String(call.arguments.join(' ')).includes(`[conn ${conn.id}]`));
    assert.equal(packetLines.length, isDebugEnabled() ? 4 : 0);
  } finally {
    log.mock.restore();
  }
});
