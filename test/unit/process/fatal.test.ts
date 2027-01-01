import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { installFatalHandlers } from '../../../src/process/fatal';
import { LAST_CRASH_FILE } from '../../../src/process/crashRecord';
import type { CrashRecord, FatalProcess } from '../../../src/types';

/** A stand-in for `process`: records the listeners and every exit code. */
function fakeProcess(): FatalProcess & { listeners: Map<string, (reason: unknown) => void>; exits: number[] } {
  const listeners = new Map<string, (reason: unknown) => void>();
  const exits: number[] = [];
  return {
    listeners,
    exits,
    on(event, listener) {
      listeners.set(event, listener);
    },
    exit(code) {
      exits.push(code);
    },
  };
}

function withDir(fn: (dir: string) => void): void {
  const dir = mkdtempSync(join(tmpdir(), 'fatal-'));
  try {
    fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test('an uncaught exception: crash record, close, then exit 1, in that order', () => {
  withDir((dir) => {
    const proc = fakeProcess();
    const order: string[] = [];
    installFatalHandlers({ dataDir: dir, close: () => order.push(`close, exits so far ${proc.exits.length}`), process: proc });
    proc.listeners.get('uncaughtException')!(new Error('boom'));
    assert.deepEqual(order, ['close, exits so far 0']);
    assert.deepEqual(proc.exits, [1]);
    const record = JSON.parse(readFileSync(join(dir, LAST_CRASH_FILE), 'utf8')) as CrashRecord;
    assert.equal(record.kind, 'exception');
    assert.equal(record.message, 'boom');
  });
});

test('an unhandled rejection is recorded as one, with a non-Error reason as its string', () => {
  withDir((dir) => {
    const proc = fakeProcess();
    installFatalHandlers({ dataDir: dir, close: () => {}, process: proc });
    proc.listeners.get('unhandledRejection')!('nope');
    const record = JSON.parse(readFileSync(join(dir, LAST_CRASH_FILE), 'utf8')) as CrashRecord;
    assert.equal(record.kind, 'rejection');
    assert.equal(record.message, 'nope');
    assert.deepEqual(proc.exits, [1]);
  });
});

test('close() throwing still exits 1', () => {
  const proc = fakeProcess();
  installFatalHandlers({ dataDir: null, close: () => { throw new Error('close failed'); }, process: proc });
  proc.listeners.get('uncaughtException')!(new Error('boom'));
  assert.deepEqual(proc.exits, [1]);
});

test('a second fatal while closing goes straight to exit, without a second close or record', () => {
  withDir((dir) => {
    const proc = fakeProcess();
    let closes = 0;
    const fatal = installFatalHandlers({
      dataDir: dir,
      close: () => {
        closes++;
        fatal('deaf-listener', new Error('second'));
      },
      process: proc,
    });
    fatal('exception', new Error('first'));
    assert.equal(closes, 1);
    assert.deepEqual(proc.exits, [1, 1]);
    assert.equal((JSON.parse(readFileSync(join(dir, LAST_CRASH_FILE), 'utf8')) as CrashRecord).message, 'first');
  });
});
