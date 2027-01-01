/** The capture files on disk: list, read, delete. Pure fs (no module state / __dirname), so any
 * consumer can import it; trafficCapture.ts re-exports it. */

import { existsSync, lstatSync, readdirSync, readFileSync, unlinkSync } from 'fs';
import { join } from 'path';
import type { StoredFileRecord } from './types';

/** What openTrafficCapture names its files: `<iso stamp>-<kind>-<connection id>.log`. */
export const CAPTURE_FILE_PATTERN = /^[A-Za-z0-9_-]+\.log$/;

/** True for a bare capture file name that is a regular file (not a symlink) in `dir`. */
export function isCaptureFile(dir: string, file: string): boolean {
  if (!CAPTURE_FILE_PATTERN.test(file)) return false;
  try {
    return lstatSync(join(dir, file)).isFile();
  } catch {
    return false;
  }
}

/** Every capture file in `dir`, newest first; [] when the directory doesn't exist. */
export function listCaptures(dir: string): StoredFileRecord[] {
  if (!existsSync(dir)) return [];
  const records: StoredFileRecord[] = [];
  for (const file of readdirSync(dir)) {
    if (!isCaptureFile(dir, file)) continue;
    const stat = lstatSync(join(dir, file));
    records.push({ file, size: stat.size, modifiedAt: Math.floor(stat.mtimeMs / 1000) });
  }
  // File names start with the start time, so they sort chronologically too.
  return records.sort((a, b) => b.modifiedAt - a.modifiedAt || (a.file < b.file ? 1 : a.file > b.file ? -1 : 0));
}

/** A capture file's bytes, or null for a name that isn't a capture file in `dir` (no paths accepted). */
export function readCapture(dir: string, file: string): Buffer | null {
  const path = capturePath(dir, file);
  return path ? readFileSync(path) : null;
}

/** Where a capture file is, or null for a name that isn't one in `dir`. */
export function capturePath(dir: string, file: string): string | null {
  return isCaptureFile(dir, file) ? join(dir, file) : null;
}

/** Deletes one capture file; false for a name that isn't one (nothing else is ever touched). */
export function deleteCapture(dir: string, file: string): boolean {
  if (!isCaptureFile(dir, file)) return false;
  unlinkSync(join(dir, file));
  return true;
}

/** Deletes every capture file in `dir`; returns how many. */
export function deleteAllCaptures(dir: string): number {
  return listCaptures(dir).filter((record) => deleteCapture(dir, record.file)).length;
}
