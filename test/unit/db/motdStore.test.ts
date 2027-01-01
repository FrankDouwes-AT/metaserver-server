import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { openDatabase } from '../../../src/db/database';
import { MotdStore } from '../../../src/db/motdStore';

function memoryDb(): DatabaseSync {
  const db = new DatabaseSync(':memory:');
  db.exec('CREATE TABLE server_settings (key TEXT PRIMARY KEY, value TEXT NOT NULL)');
  return db;
}

test('get(): empty string when nothing has been set yet', () => {
  assert.equal(new MotdStore(memoryDb()).get(), '');
});

test('set()/get(): round trips and persists to disk', () => {
  const dir = mkdtempSync(join(tmpdir(), 'metaserver-motdstore-'));
  try {
    const file = join(dir, 'metaserver.db');
    const store = new MotdStore(openDatabase(file));
    store.set('Welcome to the server!');
    assert.equal(store.get(), 'Welcome to the server!');

    const reloaded = new MotdStore(openDatabase(file));
    assert.equal(reloaded.get(), 'Welcome to the server!');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
