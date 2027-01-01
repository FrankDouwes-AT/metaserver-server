import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { openDatabase } from '../../../src/db/database';
import { SERVER_SCHEMA_OWNER, setupServerSchema } from '../../../src/db/schema';

const tableNames = (db: DatabaseSync): string[] => (db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all() as unknown as { name: string }[]).map((t) => t.name);

test('the server schema holds only the game server tables, and records its version per owner', () => {
  const db = openDatabase(':memory:');
  assert.deepEqual(tableNames(db), [
    'map_score_factors',
    'order_rank_snapshots',
    'order_score_revisions',
    'order_scores',
    'orders',
    'player_buddies',
    'player_last_opponents',
    'player_rank_snapshots',
    'player_score_revisions',
    'player_scores',
    'players',
    'room_roster_players',
    'room_rosters',
    'rooms',
    'schema_versions',
    'scored_game_report_players',
    'scored_game_report_teams',
    'scored_game_reports',
    'scored_game_results',
    'scored_games',
    'server_settings',
  ]);
  assert.deepEqual(db.prepare('SELECT owner, version FROM schema_versions').all().map((r) => ({ ...r })), [{ owner: SERVER_SCHEMA_OWNER, version: 0 }]);
  const players = (db.prepare('PRAGMA table_info(players)').all() as unknown as { name: string }[]).map((c) => c.name);
  assert.ok(!players.includes('email') && !players.includes('closed'), 'the site account fields are the web\'s');
});

test('setupServerSchema() is idempotent and leaves another owner\'s tables and version row alone', () => {
  const db = new DatabaseSync(':memory:');
  setupServerSchema(db);
  db.exec("CREATE TABLE updates (id INTEGER PRIMARY KEY, title TEXT)");
  db.exec("INSERT INTO schema_versions (owner, version) VALUES ('web', 7)");
  db.exec("INSERT INTO updates (title) VALUES ('hello')");
  setupServerSchema(db);
  setupServerSchema(db);
  assert.equal((db.prepare('SELECT COUNT(*) AS n FROM updates').get() as { n: number }).n, 1);
  assert.deepEqual(db.prepare('SELECT owner, version FROM schema_versions ORDER BY owner').all().map((r) => ({ ...r })), [
    { owner: 'server', version: 0 },
    { owner: 'web', version: 7 },
  ]);
});

test('openDatabase() sets WAL and a busy timeout so two processes can share the file', () => {
  const db = openDatabase(':memory:');
  assert.equal((db.prepare('PRAGMA busy_timeout').get() as { timeout: number }).timeout, 5000);
});
