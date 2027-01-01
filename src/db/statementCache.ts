/**
 * Prepared statements, prepared once per database connection and reused: the stores used to
 * call `db.prepare()` on every call, which parses and plans the SQL each time. Keyed by the SQL text. A few queries are
 * built per call (an `IN (?, ?, ...)` per list length, a column list), so the cache is capped and drops the least
 * recently used. Safe to share: node:sqlite's `all()`/`get()`/`run()` finish before returning, and no store changes a
 * statement's settings or iterates one.
 */

import type { DatabaseSync, StatementSync } from 'node:sqlite';

export const STATEMENT_CACHE_SIZE = 512;

const caches = new WeakMap<DatabaseSync, Map<string, StatementSync>>();

/** `db.prepare(sql)`, prepared on first use and reused after. */
export function prepared(db: DatabaseSync, sql: string): StatementSync {
  let cache = caches.get(db);
  if (!cache) {
    cache = new Map();
    caches.set(db, cache);
  }
  const hit = cache.get(sql);
  if (hit) {
    // Most recently used last, so the first entry is the one to drop.
    cache.delete(sql);
    cache.set(sql, hit);
    return hit;
  }
  const statement = db.prepare(sql);
  cache.set(sql, statement);
  if (cache.size > STATEMENT_CACHE_SIZE) cache.delete(cache.keys().next().value!);
  return statement;
}
