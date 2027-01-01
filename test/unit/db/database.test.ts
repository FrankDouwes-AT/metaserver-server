import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openDatabase } from '../../../src/db/database';
import { GAME_NAMES } from '../../../src/protocol/constants';

test('a fresh database allows exactly the Myth games in every game CHECK constraint', () => {
  const db = openDatabase(':memory:');
  const tables = db.prepare("SELECT name, sql FROM sqlite_master WHERE type = 'table' AND sql LIKE '%CHECK (game IN%'").all() as unknown as { name: string; sql: string }[];
  assert.ok(tables.length > 0);
  const expected = `(${GAME_NAMES.map((game) => `'${game}'`).join(', ')})`;
  assert.deepEqual([...GAME_NAMES], ['MYTH1', 'MYTH2', 'MYTH3']);
  for (const { name, sql } of tables) assert.ok(sql.includes(`CHECK (game IN ${expected})`), name);
});

test('player_scores refuses a game that is not one of the Myth games', () => {
  const db = openDatabase(':memory:');
  db.exec('PRAGMA foreign_keys = OFF');
  const columns = (db.prepare('PRAGMA table_info(player_scores)').all() as unknown as { name: string }[]).map((c) => c.name);
  const insert = (game: string) => db.prepare(`INSERT INTO player_scores (${columns.join(', ')}) VALUES (${columns.map((c) => (c === 'game' ? '?' : '0')).join(', ')})`).run(game);
  insert('MYTH3');
  assert.throws(() => insert('MYTH4'), /CHECK/);
});
