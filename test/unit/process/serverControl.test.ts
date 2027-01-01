import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { formatDelay, ServerControl } from '../../../src/process/serverControl';
import { LAST_CRASH_FILE } from '../../../src/process/crashRecord';
import type { CrashRecord } from '../../../src/types';

test('formatDelay', () => {
  assert.equal(formatDelay(300_000), '5 minutes');
  assert.equal(formatDelay(60_000), '1 minute');
  assert.equal(formatDelay(10_000), '10 seconds');
  assert.equal(formatDelay(1000), '1 second');
});

test('not supervised: a restart is refused', () => {
  const control = new ServerControl({ dataDir: null, announce: () => {} });
  assert.equal(control.supervised, false);
  assert.throws(() => control.requestRestart('admin', 0, ''), /supervisor/);
  assert.equal(control.pending(), undefined);
});

test('"Now": runs once the response is sent (runImmediateRestart), writes the manual record, only once', () => {
  const dir = mkdtempSync(join(tmpdir(), 'server-control-'));
  try {
    let restarts = 0;
    const announced: string[] = [];
    const control = new ServerControl({ dataDir: dir, announce: (m) => announced.push(m), onRestartRequested: () => restarts++, immediateDelayMs: 60_000 });
    control.requestRestart('admin', 0, 'new build');
    assert.equal(restarts, 0);
    assert.deepEqual(announced, []);
    control.runImmediateRestart();
    control.runImmediateRestart();
    assert.equal(restarts, 1);
    const record = JSON.parse(readFileSync(join(dir, LAST_CRASH_FILE), 'utf8')) as CrashRecord;
    assert.equal(record.kind, 'manual');
    assert.equal(record.actor, 'admin');
    assert.equal(record.message, 'new build');
    control.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a delayed restart is announced at once; a delayed one is not run by runImmediateRestart; cancel tells the rooms', () => {
  const announced: string[] = [];
  let restarts = 0;
  const control = new ServerControl({ dataDir: null, announce: (m) => announced.push(m), onRestartRequested: () => restarts++ });
  control.requestRestart('admin', 300, 'patch');
  assert.deepEqual(announced, ['Server restarting in 5 minutes: patch']);
  assert.equal(control.pending()?.actor, 'admin');
  control.runImmediateRestart();
  assert.equal(restarts, 0);
  assert.equal(control.cancelRestart('admin'), true);
  assert.deepEqual(announced, ['Server restarting in 5 minutes: patch', 'Server restart cancelled']);
  assert.equal(control.pending(), undefined);
  assert.equal(control.cancelRestart('admin'), false);
});

test('a second request replaces the first', () => {
  const announced: string[] = [];
  const control = new ServerControl({ dataDir: null, announce: (m) => announced.push(m), onRestartRequested: () => {} });
  control.requestRestart('a', 300, '');
  control.requestRestart('b', 60, '');
  assert.equal(control.pending()?.actor, 'b');
  assert.deepEqual(announced, ['Server restarting in 5 minutes', 'Server restarting in 1 minute']);
  control.close();
  assert.equal(control.pending(), undefined);
});
