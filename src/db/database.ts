/**
 * Opens the shared SQLite database (Node's built-in `node:sqlite`) and makes sure the server's tables exist
 * (db/schema.ts). Every store shares this one connection -
 */

import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'fs';
import { dirname } from 'path';
import { setupServerSchema } from './schema';

export function openDatabase(filePath: string): DatabaseSync {
  mkdirSync(dirname(filePath), { recursive: true });
  const db = new DatabaseSync(filePath);
  // No full disk sync per commit, and readers (the webadmin CLI, the web process) don't block
  // writers. busy_timeout: two processes write this file, a writer waits for the other instead of failing.
  db.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA busy_timeout = 5000;');
  setupServerSchema(db);
  return db;
}

/** Wraps `fn` in a SQLite transaction - every store's `update()`/`create()` touches the base
 * row plus one or more child tables (delete-then-reinsert),
 * and those must land atomically. Rolls back and rethrows on any error. Inside an already
 * open transaction (a scored game saves several players and its history in one), `fn` just
 * runs as part of it. */
export function withTransaction<T>(db: DatabaseSync, fn: () => T): T {
  if (db.isTransaction) return fn();
  db.exec('BEGIN');
  try {
    const result = fn();
    db.exec('COMMIT');
    return result;
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
}
