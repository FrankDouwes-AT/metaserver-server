import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { prepared, STATEMENT_CACHE_SIZE } from '../../../src/db/statementCache';

test('prepared: the same SQL on the same database is prepared once; another database gets its own', () => {
  const a = new DatabaseSync(':memory:');
  const b = new DatabaseSync(':memory:');
  a.exec('CREATE TABLE t (x INTEGER)');
  b.exec('CREATE TABLE t (x INTEGER)');
  const insert = prepared(a, 'INSERT INTO t (x) VALUES (?)');
  assert.equal(prepared(a, 'INSERT INTO t (x) VALUES (?)'), insert);
  assert.notEqual(prepared(b, 'INSERT INTO t (x) VALUES (?)'), insert);
  insert.run(1);
  prepared(a, 'INSERT INTO t (x) VALUES (?)').run(2);
  assert.deepEqual(prepared(a, 'SELECT x FROM t ORDER BY x').all().map((r) => r.x), [1, 2]);
  a.close();
  b.close();
});

test('prepared: past STATEMENT_CACHE_SIZE distinct statements the least recently used is dropped, and prepared again when needed', () => {
  const db = new DatabaseSync(':memory:');
  const first = prepared(db, 'SELECT 0');
  for (let i = 1; i < STATEMENT_CACHE_SIZE; i++) prepared(db, `SELECT ${i}`);
  assert.equal(prepared(db, 'SELECT 0'), first, 'still cached, and now the most recently used');
  prepared(db, `SELECT ${STATEMENT_CACHE_SIZE}`); // one over: drops SELECT 1, the least recently used
  assert.equal(prepared(db, 'SELECT 0'), first);
  const again = prepared(db, 'SELECT 1');
  assert.equal((again.get() as Record<string, number>)['1'], 1, 'a dropped statement is simply prepared again');
  db.close();
});
