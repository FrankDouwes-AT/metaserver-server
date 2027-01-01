/**
 * The crash record: `<data>/last-crash.json`,
 * written synchronously as the process goes down (fatal.ts, the watchdog's worker, the admin's restart),
 * then logged and moved to `<data>/crashes/<time>.json` at the next start, where the admin's Server page
 * reads it. Every function here swallows file errors: a crash record must never cause a crash.
 */

import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { CrashKind, CrashRecord } from '../types';
import { repoPath } from '../paths';

export const LAST_CRASH_FILE = 'last-crash.json';
export const CRASHES_DIR = 'crashes';
/** How many old records crashes/ keeps. */
export const KEPT_CRASH_RECORDS = 20;

/** The server package's version (metaserver/package.json). */
export function packageVersion(): string {
  try {
    return (JSON.parse(readFileSync(repoPath('package.json'), 'utf8')) as { version?: string }).version ?? 'unknown';
  } catch {
    return 'unknown';
  }
}

/** A record for `error` (an Error or anything thrown), now. */
export function crashRecordFor(kind: CrashKind, error: unknown, startedAt: number, actor?: string): CrashRecord {
  const message = error instanceof Error ? error.message : String(error);
  return {
    at: new Date().toISOString(),
    kind,
    message,
    ...(error instanceof Error && error.stack ? { stack: error.stack } : {}),
    ...(actor ? { actor } : {}),
    uptimeSeconds: Math.round((Date.now() - startedAt) / 1000),
    version: packageVersion(),
  };
}

/** Writes last-crash.json (sync); a failure is logged and ignored. */
export function writeCrashRecord(dataDir: string | null, record: CrashRecord): void {
  if (!dataDir) return;
  try {
    mkdirSync(dataDir, { recursive: true });
    writeFileSync(join(dataDir, LAST_CRASH_FILE), `${JSON.stringify(record, null, 2)}\n`);
  } catch (err) {
    console.error(`couldn't write the crash record: ${(err as Error).message}`);
  }
}

function readRecord(file: string): CrashRecord | null {
  try {
    const record = JSON.parse(readFileSync(file, 'utf8')) as CrashRecord;
    return typeof record.at === 'string' && typeof record.kind === 'string' ? record : null;
  } catch {
    return null;
  }
}

/** The record the previous process left, still in last-crash.json (not consumed yet); null when there is none. */
export function pendingCrashRecord(dataDir: string | null): CrashRecord | null {
  if (!dataDir) return null;
  const file = join(dataDir, LAST_CRASH_FILE);
  return existsSync(file) ? readRecord(file) : null;
}

/** At startup: the record the previous process left, logged and moved to crashes/ (keeping the newest
 * KEPT_CRASH_RECORDS). An unreadable file is deleted. Null when there is none. */
export function consumeCrashRecord(dataDir: string | null): CrashRecord | null {
  if (!dataDir) return null;
  const file = join(dataDir, LAST_CRASH_FILE);
  if (!existsSync(file)) return null;
  const record = readRecord(file);
  try {
    if (!record) {
      console.warn(`ignored an unreadable ${file}`);
      unlinkSync(file);
      return null;
    }
    const why = record.kind === 'manual' ? `a restart requested by ${record.actor ?? 'the admin'}` : record.kind;
    console.warn(`restarted after ${why} at ${record.at}: ${record.message}`);
    const dir = join(dataDir, CRASHES_DIR);
    mkdirSync(dir, { recursive: true });
    renameSync(file, join(dir, `${record.at.replace(/:/g, '-')}.json`));
    for (const old of crashFiles(dir).slice(KEPT_CRASH_RECORDS)) unlinkSync(join(dir, old));
  } catch (err) {
    console.error(`couldn't move the crash record: ${(err as Error).message}`);
  }
  return record;
}

/** crashes/'s file names, newest first (the names are ISO times). */
function crashFiles(dir: string): string[] {
  try {
    return readdirSync(dir).filter((name) => name.endsWith('.json')).sort().reverse();
  } catch {
    return [];
  }
}

/** The kept records, newest first (the Server page). */
export function listCrashRecords(dataDir: string | null): CrashRecord[] {
  if (!dataDir) return [];
  const dir = join(dataDir, CRASHES_DIR);
  return crashFiles(dir).map((name) => readRecord(join(dir, name))).filter((record): record is CrashRecord => record !== null);
}

/** Crashes (not manual restarts) among `records` in the `windowMs` before `now`. */
export function recentCrashCount(records: CrashRecord[], now = Date.now(), windowMs = 24 * 60 * 60_000): number {
  return records.filter((record) => record.kind !== 'manual' && now - Date.parse(record.at) <= windowMs).length;
}
