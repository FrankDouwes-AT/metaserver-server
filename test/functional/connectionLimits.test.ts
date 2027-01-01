/**
 * Not in the original - net/pendingConnections.ts T3, T4): one host may hold at
 * most MAX_PENDING_CONNECTIONS_PER_HOST sockets that have not finished logging in, on userd's login port and on each
 * room's player port. Logged-in clients never count, so players behind one NAT are not limited.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { connect, Socket } from 'net';
import { TEST_LISTEN_HOST, waitUntil, withUserd, withUserdRoom } from '../helpers/testHarness';
import { login } from '../helpers/flows';
import { MAX_PENDING_CONNECTIONS_PER_HOST } from '../../src/net/pendingConnections';

function rawConnect(port: number): Promise<Socket> {
  return new Promise((resolve, reject) => {
    const socket = connect(port, TEST_LISTEN_HOST);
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

async function openSilent(port: number, count: number, sockets: Socket[]): Promise<void> {
  for (let i = 0; i < count; i++) {
    const socket = await rawConnect(port);
    socket.on('error', () => {});
    sockets.push(socket);
  }
}

test('userd: one host past the pending-socket limit is cut off at accept; logged-in clients do not count (T4)', async () => {
  await withUserd({}, async (userd) => {
    userd.db.players.create('alice', 'pw1');
    userd.db.players.create('bob', 'pw2');
    const sockets: Socket[] = [];
    const alice = await login(userd.userServer.port, { username: 'alice', password: 'pw1' });
    const bob = await login(userd.userServer.port, { username: 'bob', password: 'pw2' });
    try {
      await openSilent(userd.userServer.port, MAX_PENDING_CONNECTIONS_PER_HOST, sockets);
      await waitUntil(() => userd.userServer.pendingConnections.size === MAX_PENDING_CONNECTIONS_PER_HOST);
      const extra = await rawConnect(userd.userServer.port);
      extra.on('error', () => {});
      await closed(extra);
      assert.equal(userd.userServer.pendingConnections.size, MAX_PENDING_CONNECTIONS_PER_HOST);
      // A pending socket that goes frees its place.
      sockets.shift()!.destroy();
      await waitUntil(() => userd.userServer.pendingConnections.size === MAX_PENDING_CONNECTIONS_PER_HOST - 1);
      await openSilent(userd.userServer.port, 1, sockets);
      await waitUntil(() => userd.userServer.pendingConnections.size === MAX_PENDING_CONNECTIONS_PER_HOST);
      assert.equal(sockets.some((s) => s.destroyed), false);
    } finally {
      for (const socket of sockets) socket.destroy();
      alice.client.destroy();
      bob.client.destroy();
    }
  });
});

test('room: one host past the pending-socket limit is cut off at accept and cannot fill the room (T3)', async () => {
  await withUserdRoom(async ({ room }) => {
    const sockets: Socket[] = [];
    try {
      await openSilent(room.playerPort, MAX_PENDING_CONNECTIONS_PER_HOST, sockets);
      await waitUntil(() => room.pendingConnections.size === MAX_PENDING_CONNECTIONS_PER_HOST);
      const extra = await rawConnect(room.playerPort);
      extra.on('error', () => {});
      await closed(extra);
      assert.equal(room.isFull, false);
    } finally {
      for (const socket of sockets) socket.destroy();
    }
  });
});
