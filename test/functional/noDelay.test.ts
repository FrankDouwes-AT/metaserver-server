/**
 * Nagle is off on every game socket (performance-wins.md N1): a small reply must not wait for the previous packet's ACK
 * (~40 ms on Linux, up to ~200 ms elsewhere with delayed ACKs).
 */

import { mock, test } from 'node:test';
import assert from 'node:assert/strict';
import { Socket } from 'net';
import type { Server } from 'net';
import { startTestRoom, waitUntil, withUserd } from '../helpers/testHarness';

const serverOf = (owner: object): Server => (owner as { server: Server }).server;

test('every TCP server accepts with noDelay, and a room sets it on its links to userd and game search', async () => {
  await withUserd({}, async (userd) => {
    for (const [name, owner] of Object.entries({ userd: userd.userServer, roomLink: userd.roomLinkServer, gameSearch: userd.gameSearchServer, webAdmin: userd.webAdminServer })) {
      assert.equal((serverOf(owner) as Server & { noDelay: boolean }).noDelay, true, name);
    }
    const noDelay = mock.method(Socket.prototype, 'setNoDelay');
    try {
      const room = await startTestRoom(userd, 0);
      try {
        assert.equal((serverOf(room) as Server & { noDelay: boolean }).noDelay, true, 'room player port');
        const links = room as unknown as { roomLinkSocket: Socket | null; gameSearchSocket: Socket | null };
        await waitUntil(() => links.roomLinkSocket !== null && links.gameSearchSocket !== null);
        for (const [name, socket] of [['to userd', links.roomLinkSocket], ['to game search', links.gameSearchSocket]] as const) {
          assert.ok(noDelay.mock.calls.some((call) => call.this === socket && call.arguments[0] === true), name);
        }
      } finally {
        room.stop();
      }
    } finally {
      noDelay.mock.restore();
    }
  });
});
