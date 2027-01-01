/**
 * The web-admin CLI (webadmin/webdClient.ts, this port's webd_new) against web_new/webd_new.c
 * (porting-status.md G37): the 20-second response timeout, the checks on the reply's packet
 * type and response_type, and the original's messages.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'net';
import type { Server, Socket } from 'net';
import { withUserd } from '../helpers/testHarness';
import { runWebdCommand } from '../../src/webadmin/webdClient';
import { buildWebResponse } from '../../src/protocol/webAdmin/packets';
import { buildShortPacket } from '../../src/protocol/shortHeader';
import { WebOperationCode } from '../../src/types';

async function run(port: number, argv: string[], timeoutMs?: number): Promise<{ code: number; lines: string[] }> {
  const lines: string[] = [];
  const code = await runWebdCommand(argv, { host: '127.0.0.1', port, timeoutMs, print: (line) => lines.push(line) });
  return { code, lines };
}

/** A stand-in userd that answers every request with `reply` (or never, if it's null). */
async function fakeUserd(reply: Buffer | null): Promise<{ server: Server; port: number; sockets: Set<Socket> }> {
  const sockets = new Set<Socket>();
  const server = createServer((socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
    socket.once('data', () => {
      if (reply) socket.write(reply);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  return { server, port: address.port, sockets };
}

function closeFake(fake: { server: Server; sockets: Set<Socket> }): void {
  for (const socket of fake.sockets) socket.destroy();
  fake.server.close();
}

test('new_user success prints success and the id; a failure prints only "failure"', async () => {
  await withUserd({}, async (userd) => {
    const created = await run(userd.webAdminServer.port, ['nu', 'alice', 'pw']);
    assert.deepEqual(created, { code: 0, lines: ['success', `player_id: ${userd.db.players.findByLogin('alice')!.playerId}`] });
    assert.deepEqual(await run(userd.webAdminServer.port, ['nu', 'alice', 'pw']), { code: 0, lines: ['failure'] });
  });
});

test('a failure with a reason prints "failure" and then the reason', async () => {
  await withUserd({}, async (userd) => {
    assert.deepEqual(await run(userd.webAdminServer.port, ['ua', 'nobody']), {
      code: 0,
      lines: ['failure', 'could not find a player with that login name'],
    });
  });
});

test('no reply within the timeout prints the original\'s timeout error', async () => {
  const fake = await fakeUserd(null);
  try {
    assert.deepEqual(await run(fake.port, ['qm'], 200), { code: 0, lines: ['error: timed out while waiting for response from userd'] });
  } finally {
    closeFake(fake);
  }
});

test('a reply for a different command is rejected as the wrong type of response', async () => {
  // query_motd is request type 0, so its response type is 101; this answers as change_motd.
  const fake = await fakeUserd(buildWebResponse(102, WebOperationCode.Success));
  try {
    assert.deepEqual(await run(fake.port, ['qm']), { code: 0, lines: ['error: received the wrong type of response'] });
  } finally {
    closeFake(fake);
  }
});

test('a reply that isn\'t a web server response packet is rejected', async () => {
  const fake = await fakeUserd(buildShortPacket(7, Buffer.alloc(8)));
  try {
    assert.deepEqual(await run(fake.port, ['qm']), { code: 0, lines: ['error: received an unknown packet type'] });
  } finally {
    closeFake(fake);
  }
});

test('argument, command and connection errors use the original\'s messages and exit 1', async () => {
  assert.deepEqual(await run(1, ['nu', 'alice']), { code: 1, lines: ['error: command new_user takes 2 arguments'] });
  assert.deepEqual(await run(1, ['bogus']), { code: 1, lines: ['error: bogus is not a valid command'] });

  const fake = await fakeUserd(null);
  const port = fake.port;
  closeFake(fake);
  assert.deepEqual(await run(port, ['qm']), { code: 1, lines: ["error: can't connect to socket"] });

  const usage = await run(1, []);
  assert.equal(usage.code, 1);
  assert.equal(usage.lines[0], 'usage: webadmin qm (query_motd command)');
  assert.equal(usage.lines[1], '       webadmin cm motd [push] (change_motd command)');
  assert.equal(usage.lines[2], '       webadmin nu login password (new_user command)');
});

test('cm\'s optional push flag (this port\'s own extension, new-features.md\'s "Global instant announce"): 0, 1 or 3+ args all fail; 1 or 2 args both succeed', async () => {
  await withUserd({}, async (userd) => {
    assert.deepEqual(await run(userd.webAdminServer.port, ['cm']), {
      code: 1,
      lines: ['error: command change_motd takes 1 to 2 arguments'],
    });
    assert.deepEqual(await run(userd.webAdminServer.port, ['cm', 'hi', 'push', 'extra']), {
      code: 1,
      lines: ['error: command change_motd takes 1 to 2 arguments'],
    });
    assert.deepEqual(await run(userd.webAdminServer.port, ['cm', 'plain']), { code: 0, lines: ['success'] });
    assert.equal(userd.db.motd.get(), 'plain');
    assert.deepEqual(await run(userd.webAdminServer.port, ['cm', 'pushed', 'push']), { code: 0, lines: ['success'] });
    assert.equal(userd.db.motd.get(), 'pushed');
  });
});
