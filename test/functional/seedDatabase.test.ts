/** `npm run db:seed` runs to the end against an empty data directory and leaves a usable demo database. */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

test('db:seed fills players, orders, rooms and score history', () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'metaserver-seed-'));
  try {
    const tsx = join(__dirname, '..', '..', 'node_modules', '.bin', 'tsx');
    const result = spawnSync(tsx, [join(__dirname, '..', '..', 'scripts', 'seedDatabase.ts')], { env: { ...process.env, METASERVER_DATA_DIR: dataDir }, encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr);
    const db = new DatabaseSync(join(dataDir, 'metaserver.db'));
    try {
      const count = (table: string): number => (db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n;
      assert.equal(count('players'), 116);
      assert.equal(count('orders'), 8);
      assert.ok(count('rooms') >= 2);
      assert.ok(count('player_score_revisions') > 0);
      assert.ok(db.prepare("SELECT value FROM server_settings WHERE key = 'rank_snapshot_day'").get());
    } finally {
      db.close();
    }
  } finally {
    rmSync(dataDir, { recursive: true, force: true });
  }
});
