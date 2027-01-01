import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  consumeCrashRecord,
  crashRecordFor,
  CRASHES_DIR,
  KEPT_CRASH_RECORDS,
  LAST_CRASH_FILE,
  listCrashRecords,
  recentCrashCount,
  writeCrashRecord,
} from '../../../src/process/crashRecord';
import type { CrashRecord } from '../../../src/types';

function withDir(fn: (dir: string) => void): void {
  const dir = mkdtempSync(join(tmpdir(), 'crash-record-'));
  try {
    fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test('crashRecordFor: an Error keeps its message and stack, anything else its string; uptime and version are filled in', () => {
  const record = crashRecordFor('exception', new Error('boom'), Date.now() - 65_000);
  assert.equal(record.kind, 'exception');
  assert.equal(record.message, 'boom');
  assert.match(record.stack ?? '', /boom/);
  assert.equal(record.uptimeSeconds, 65);
  assert.notEqual(record.version, '');
  const rejection = crashRecordFor('rejection', 42, Date.now(), 'admin');
  assert.equal(rejection.message, '42');
  assert.equal(rejection.stack, undefined);
  assert.equal(rejection.actor, 'admin');
});

test('write, then consume at the next start: the record is returned and moved to crashes/', () => {
  withDir((dir) => {
    const record = crashRecordFor('stall', new Error('blocked'), Date.now());
    writeCrashRecord(dir, record);
    assert.ok(existsSync(join(dir, LAST_CRASH_FILE)));

    assert.equal(consumeCrashRecord(dir)?.message, 'blocked');
    assert.equal(existsSync(join(dir, LAST_CRASH_FILE)), false);
    assert.deepEqual(listCrashRecords(dir).map((r) => r.kind), ['stall']);
    // Nothing left for the start after that.
    assert.equal(consumeCrashRecord(dir), null);
  });
});

test('crashes/ keeps the newest KEPT_CRASH_RECORDS, listed newest first', () => {
  withDir((dir) => {
    for (let i = 0; i < KEPT_CRASH_RECORDS + 3; i++) {
      const record: CrashRecord = { ...crashRecordFor('exception', new Error(`crash ${i}`), Date.now()), at: new Date(Date.UTC(2026, 9, 1, 0, i)).toISOString() };
      writeCrashRecord(dir, record);
      consumeCrashRecord(dir);
    }
    assert.equal(readdirSync(join(dir, CRASHES_DIR)).length, KEPT_CRASH_RECORDS);
    const records = listCrashRecords(dir);
    assert.equal(records[0]!.message, `crash ${KEPT_CRASH_RECORDS + 2}`);
    assert.equal(records[records.length - 1]!.message, 'crash 3');
  });
});

test('an unreadable last-crash.json is ignored and removed; an unreadable kept one is skipped', () => {
  withDir((dir) => {
    writeFileSync(join(dir, LAST_CRASH_FILE), 'not json');
    assert.equal(consumeCrashRecord(dir), null);
    assert.equal(existsSync(join(dir, LAST_CRASH_FILE)), false);
    mkdirSync(join(dir, CRASHES_DIR));
    writeFileSync(join(dir, CRASHES_DIR, '2026-01-01.json'), '{');
    assert.deepEqual(listCrashRecords(dir), []);
  });
});

test('no data dir: nothing is written or read', () => {
  writeCrashRecord(null, crashRecordFor('exception', new Error('x'), Date.now()));
  assert.equal(consumeCrashRecord(null), null);
  assert.deepEqual(listCrashRecords(null), []);
});

test('recentCrashCount: crashes in the window, manual restarts not counted', () => {
  const now = Date.parse('2026-10-07T12:00:00Z');
  const at = (iso: string, kind: CrashRecord['kind']): CrashRecord => ({ at: iso, kind, message: '', uptimeSeconds: 0, version: '1' });
  const records = [at('2026-10-07T11:00:00Z', 'exception'), at('2026-10-07T10:00:00Z', 'manual'), at('2026-10-06T13:00:00Z', 'stall'), at('2026-10-05T12:00:00Z', 'exception')];
  assert.equal(recentCrashCount(records, now), 2);
});
