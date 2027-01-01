/**
 * Crashes and restarts (src/process/, "Crashes and restarts"): the
 * watchdog killing a blocked process, a listener error after listen reaching the fatal path, a room that
 * can't bind being started again on its own, and the admin's Server page (crash records, restart button).
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { findFreePortRange, startTestUserd, TEST_LISTEN_HOST, waitUntil, withUserd, withUserdRoom } from '../helpers/testHarness';
import { joinRoom, login } from '../helpers/flows';
import { api } from '../helpers/apiClient';
import { repoPath } from '../../src/paths';
import { consumeCrashRecord, crashRecordFor, LAST_CRASH_FILE, writeCrashRecord } from '../../src/process/crashRecord';
import { decodeMessageOfTheDayData } from '../../src/protocol/packets';
import { PacketType } from '../../src/types';
import type { CrashRecord } from '../../src/types';

/** Runs test/fixtures/process/watchdogChild.ts in `mode` and resolves with how it ended. */
function runWatchdogChild(dataDir: string, mode: 'stall' | 'responsive'): Promise<{ code: number | null; signal: NodeJS.Signals | null }> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['--import', 'tsx', join('test', 'fixtures', 'process', 'watchdogChild.ts'), dataDir, mode], { cwd: repoPath(), stdio: ['ignore', 'ignore', 'ignore'] });
    child.once('error', reject);
    child.once('exit', (code, signal) => resolve({ code, signal }));
  });
}

async function withTempDir(fn: (dir: string) => Promise<void>): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), 'crash-restart-'));
  try {
    await fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test('watchdog: a process whose event loop blocks is SIGKILLed and leaves a stall record', async () => {
  await withTempDir(async (dir) => {
    const { signal } = await runWatchdogChild(dir, 'stall');
    assert.equal(signal, 'SIGKILL');
    const record = JSON.parse(readFileSync(join(dir, LAST_CRASH_FILE), 'utf8')) as CrashRecord;
    assert.equal(record.kind, 'stall');
    assert.match(record.message, /blocked for \d+ ms/);
  });
});

test('watchdog: a responsive process is left alone and exits normally', async () => {
  await withTempDir(async (dir) => {
    const { code, signal } = await runWatchdogChild(dir, 'responsive');
    assert.equal(signal, null);
    assert.equal(code, 0);
    assert.equal(existsSync(join(dir, LAST_CRASH_FILE)), false);
  });
});

test('a listener error after listen goes to onListenerError; with none it is rethrown as before', async () => {
  await withUserd({}, async (userd) => {
    const seen: string[] = [];
    userd.userServer.onListenerError = (name, error) => seen.push(`${name}: ${error.message}`);
    userd.userServer['server'].emit('error', new Error('EMFILE'));
    assert.deepEqual(seen, ['userd: EMFILE']);

    userd.gameSearchServer.onListenerError = undefined;
    assert.throws(() => userd.gameSearchServer['server'].emit('error', new Error('EMFILE')), /EMFILE/);
  });
});

test('room restart: a room whose port is held is started again on its own once the port is free', async () => {
  const base = await findFreePortRange(2);
  const squatter = createServer();
  await new Promise<void>((resolve) => squatter.listen(base + 1, TEST_LISTEN_HOST, resolve));
  let squatterOpen = true;
  const userd = await startTestUserd({ roomBasePort: base, roomRestartBaseMs: 50, roomRestartMaxMs: 200 });
  try {
    userd.liveRooms.start(userd.db.roomsList.filter((e) => e.roomId <= 1));
    await waitUntil(() => userd.liveRooms.pendingRestart(1) !== undefined);
    // Retried with a growing attempt count while the port stays taken.
    await waitUntil(() => (userd.liveRooms.pendingRestart(1)?.attempt ?? 0) >= 2);
    assert.equal(userd.liveRooms.isRunning(1), false);

    await new Promise((resolve) => squatter.close(resolve));
    squatterOpen = false;
    await waitUntil(() => userd.db.liveRooms.has(1));
    assert.equal(userd.db.liveRooms.get(1)?.port, base + 1);
    assert.equal(userd.liveRooms.pendingRestart(1), undefined);
  } finally {
    userd.close();
    if (squatterOpen) squatter.close();
  }
});

test('room restart: stopRoom() during the backoff cancels it, and the API shows the pending restart', async () => {
  const base = await findFreePortRange(2);
  const squatter = createServer();
  await new Promise<void>((resolve) => squatter.listen(base + 1, TEST_LISTEN_HOST, resolve));
  const userd = await startTestUserd({ roomBasePort: base, roomRestartBaseMs: 60_000 });
  try {
    userd.liveRooms.start(userd.db.roomsList.filter((e) => e.roomId === 1));
    await waitUntil(() => userd.liveRooms.pendingRestart(1) !== undefined);
    const reply = await api(userd, 'GET', '/rooms/1');
    assert.equal(reply.status, 200);
    assert.equal(reply.json.pendingRestart.attempt, 1);

    userd.liveRooms.stopRoom(1);
    assert.equal(userd.liveRooms.pendingRestart(1), undefined);
  } finally {
    userd.close();
    squatter.close();
  }
});

test('the API restarts one room: stops it and starts it again', async () => {
  await withUserd({}, async (userd) => {
    userd.liveRooms.start(userd.db.roomsList.filter((e) => e.roomId === 0));
    await waitUntil(() => userd.db.liveRooms.has(0));
    const before = userd.liveRooms.get(0);
    assert.equal((await api(userd, 'POST', '/rooms/0/restart')).status, 202);
    assert.notEqual(userd.liveRooms.get(0), before);
    await waitUntil(() => userd.db.liveRooms.has(0));
  });
});

test('GET /crashes: the last crash record', async () => {
  await withUserd({}, async (userd) => {
    assert.deepEqual((await api(userd, 'GET', '/crashes')).json.records, []);

    writeCrashRecord(userd.dataDir, crashRecordFor('exception', new Error('database is locked'), Date.now() - 120_000));
    consumeCrashRecord(userd.dataDir);
    const { records } = (await api(userd, 'GET', '/crashes')).json;
    assert.equal(records.length, 1);
    assert.equal(records[0].kind, 'exception');
    assert.match(records[0].message, /database is locked/);
  });
});

test('POST /restart, not supervised: it is refused', async () => {
  await withUserd({}, async (userd) => {
    const status = await api(userd, 'GET', '/status');
    assert.equal(status.json.supervised, false);
    const refused = await api(userd, 'POST', '/restart', { delaySeconds: 0 });
    assert.equal(refused.status, 409);
    assert.match(refused.json.error, /not run under a supervisor/);
  });
});

test('POST /restart with no delay: the restart runs once the response was sent', async () => {
  let restarts = 0;
  await withUserd({ onRestartRequested: () => restarts++ }, async (userd) => {
    assert.equal((await api(userd, 'GET', '/status')).json.supervised, true);
    assert.equal((await api(userd, 'POST', '/restart', { delaySeconds: 0, message: 'new build' })).status, 202);
    // The harness's fallback delay is 5 s: this resolving sooner shows the response's finish ran it.
    await waitUntil(() => restarts === 1, 3000);
    const record = JSON.parse(readFileSync(join(userd.dataDir, LAST_CRASH_FILE), 'utf8')) as CrashRecord;
    assert.equal(record.kind, 'manual');
    assert.equal(record.message, 'new build');
  });
});

test('POST /restart, delayed: every room is told now, it shows pending, and DELETE calls it off', async () => {
  let restarts = 0;
  await withUserdRoom(async ({ userd, room }) => {
    const a = await login(userd.userServer.port, { username: 'guest' });
    const alice = await joinRoom(room.playerPort, a.token, 'alice');

    const scheduled = await api(userd, 'POST', '/restart', { delaySeconds: 300, message: 'patch day' });
    assert.equal(scheduled.status, 202);
    assert.ok(scheduled.json.pending);
    assert.equal(decodeMessageOfTheDayData((await alice.client.waitFor(PacketType.MessageOfTheDay)).body), 'Server restarting in 5 minutes: patch day');

    const cancelled = await api(userd, 'DELETE', '/restart', {});
    assert.equal(cancelled.json.cancelled, true);
    assert.equal(decodeMessageOfTheDayData((await alice.client.waitFor(PacketType.MessageOfTheDay)).body), 'Server restart cancelled');
    assert.equal(userd.serverControl.pending(), undefined);
    assert.equal(restarts, 0);
    alice.client.end();
    a.client.end();
  }, { onRestartRequested: () => restarts++ });
});
