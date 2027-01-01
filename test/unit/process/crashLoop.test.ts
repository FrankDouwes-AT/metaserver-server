import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { checkCrashLoop, CRASH_LOOP_FILE, crashLoopOptionsFromEnv, startNotice } from '../../../src/process/crashLoop';
import { consumeCrashRecord, crashRecordFor, LAST_CRASH_FILE, writeCrashRecord } from '../../../src/process/crashRecord';
import type { CrashKind } from '../../../src/types';

const HOUR = 60 * 60_000;
const OPTIONS = { maxRestarts: 3, windowMs: HOUR };

function withDir(fn: (dir: string) => void): void {
  const dir = mkdtempSync(join(tmpdir(), 'crash-loop-'));
  try {
    fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** A process that died at `at` (left last-crash.json), then the next start: its decision, then the record consumed
 * the way startMetaserver() does unless it halted. */
function crashAndStart(dir: string, at: number, kind: CrashKind = 'exception') {
  writeCrashRecord(dir, { ...crashRecordFor(kind, new Error(`boom at ${at}`), at), at: new Date(at).toISOString() });
  const decision = checkCrashLoop(dir, { ...OPTIONS, now: at + 1000 });
  if (decision.action !== 'halt') consumeCrashRecord(dir);
  return decision;
}

test('three crashes in an hour restart; the fourth halts and leaves last-crash.json for the resume', () => {
  withDir((dir) => {
    const t0 = Date.parse('2026-10-08T10:00:00Z');
    assert.equal(checkCrashLoop(dir, { ...OPTIONS, now: t0 }).action, 'start');
    assert.deepEqual([1, 2, 3].map((i) => crashAndStart(dir, t0 + i * 60_000)).map((d) => [d.action, d.crashes]), [
      ['start', 1],
      ['start', 2],
      ['start', 3],
    ]);
    const halt = crashAndStart(dir, t0 + 4 * 60_000);
    assert.equal(halt.action, 'halt');
    assert.equal(halt.crashes, 4);
    assert.ok(existsSync(join(dir, LAST_CRASH_FILE)));
    assert.equal(JSON.parse(readFileSync(join(dir, CRASH_LOOP_FILE), 'utf8')).halted, true);
  });
});

test("admin restarts don't count, and crashes older than the window don't either", () => {
  withDir((dir) => {
    const t0 = Date.parse('2026-10-08T10:00:00Z');
    crashAndStart(dir, t0);
    crashAndStart(dir, t0 + 60_000);
    crashAndStart(dir, t0 + 2 * 60_000, 'manual');
    crashAndStart(dir, t0 + 3 * 60_000, 'manual');
    assert.equal(crashAndStart(dir, t0 + 4 * 60_000).crashes, 3);
    // An hour after the first two, only the last one is in the window.
    const later = crashAndStart(dir, t0 + 4 * 60_000 + HOUR - 30_000);
    assert.deepEqual([later.action, later.crashes], ['start', 2]);
  });
});

test("the start after a halt resumes, and only crashes after it count", () => {
  withDir((dir) => {
    const t0 = Date.parse('2026-10-08T10:00:00Z');
    for (let i = 0; i < 4; i++) crashAndStart(dir, t0 + i * 60_000);
    // The operator's restart: the halted process exits on SIGTERM, leaving no new record.
    const resume = checkCrashLoop(dir, { ...OPTIONS, now: t0 + 10 * 60_000 });
    assert.equal(resume.action, 'resume');
    assert.equal(resume.previous?.message, `boom at ${t0 + 3 * 60_000}`);
    consumeCrashRecord(dir);
    const next = crashAndStart(dir, t0 + 11 * 60_000);
    assert.deepEqual([next.action, next.crashes], ['start', 1]);
  });
});

test('startNotice: nothing for a plain start; a line for a crash, an admin restart, a halt and a resume', () => {
  const base = { crashes: 2, maxRestarts: 3, windowMs: HOUR };
  const crash = { ...crashRecordFor('stall', new Error('x'.repeat(500)), Date.now()), at: '2026-10-08T10:00:00.000Z' };
  assert.equal(startNotice({ ...base, action: 'start', previous: null }), null);
  const crashLine = startNotice({ ...base, action: 'start', previous: crash }) ?? '';
  assert.match(crashLine, /restarted after a crash \(stall at 2026-10-08T10:00:00.000Z: x+\.\.\.\)/);
  assert.match(crashLine, /Crashes in the last 60 minutes: 2; it stops restarting after 3/);
  assert.ok(crashLine.length < 500);
  assert.equal(startNotice({ ...base, action: 'start', previous: { ...crash, kind: 'manual', actor: 'frank' } }), 'The metaserver restarted (requested by frank).');
  assert.match(startNotice({ ...base, crashes: 4, action: 'halt', previous: crash }) ?? '', /crashed 4 times in 60 minutes and has stopped restarting/);
  assert.match(startNotice({ ...base, action: 'resume', previous: crash }) ?? '', /running again/);
});

test('crashLoopOptionsFromEnv: defaults, overrides, and a bad value stops startup', () => {
  assert.deepEqual(crashLoopOptionsFromEnv({}), { maxRestarts: 3, windowMs: HOUR });
  assert.deepEqual(crashLoopOptionsFromEnv({ CRASH_LOOP_MAX_RESTARTS: '5', CRASH_LOOP_WINDOW_MINUTES: '30' }), { maxRestarts: 5, windowMs: 30 * 60_000 });
  assert.throws(() => crashLoopOptionsFromEnv({ CRASH_LOOP_MAX_RESTARTS: 'lots' }), /CRASH_LOOP_MAX_RESTARTS/);
});
