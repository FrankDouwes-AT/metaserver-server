import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { MinimumVersionStore } from '../../../src/db/minimumVersionStore';

function store(): MinimumVersionStore {
  const db = new DatabaseSync(':memory:');
  db.exec('CREATE TABLE server_settings (key TEXT PRIMARY KEY, value TEXT NOT NULL)');
  return new MinimumVersionStore(db);
}

test('get(): every game defaults to 0', () => {
  assert.deepEqual(store().get(), { MYTH1: 0, MYTH2: 0, MYTH3: 0 });
});

test('set()/get(): round trips one game without touching the others', () => {
  const s = store();
  s.set('MYTH3', 70000);
  assert.deepEqual(s.get(), { MYTH1: 0, MYTH2: 0, MYTH3: 70000 });
});

test('seed(): fills a game with no row, never overwrites an existing one', () => {
  const s = store();
  s.set('MYTH1', 5);
  s.seed({ MYTH1: 9, MYTH3: 7 });
  assert.deepEqual(s.get(), { MYTH1: 5, MYTH2: 0, MYTH3: 7 });
});
