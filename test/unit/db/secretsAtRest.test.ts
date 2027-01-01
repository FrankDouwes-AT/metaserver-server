/**
 * Passwords encrypted at rest (src/db/secretsAtRest.ts, the stores, DbContext): the raw
 * columns never hold plaintext, records still do, a database from before encryption is
 * converted once, and a wrong key stops startup. With PASSWORD_ENCRYPTION_ENABLED off the
 * columns stay plaintext, and an encrypted database is refused.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { openDatabase } from '../../../src/db/database';
import { OrderStore } from '../../../src/db/orderStore';
import { PlayerStore } from '../../../src/db/playerStore';
import { decryptStoredSecrets, rotateStoredSecrets, secureStoredSecrets } from '../../../src/db/secretsAtRest';
import { passwordKeyFromBytes } from '../../../src/auth/passwordKey';
import { DbContext } from '../../../src/server/DbContext';
import { PASSWORD_ENCRYPTION_ENABLED } from '../../../src/auth/constants';
import { TEST_PASSWORD_KEY } from '../../helpers/passwordKey';
import type { SecretColumnRow } from '../../../src/types';

function withTempDb(fn: (file: string) => void): void {
  const dir = mkdtempSync(join(tmpdir(), 'metaserver-secrets-'));
  try {
    fn(join(dir, 'metaserver.db'));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function rawColumn(db: DatabaseSync, table: string, column: string, id: number): string {
  return (db.prepare(`SELECT id, ${column} AS value FROM ${table} WHERE id = ?`).get(id) as unknown as SecretColumnRow).value;
}

/** A database as it was before encryption at rest: plaintext columns, no settings flag. */
function writeLegacyDatabase(file: string): void {
  const db = openDatabase(file);
  new PlayerStore(db, TEST_PASSWORD_KEY).create('alice', 'x');
  new PlayerStore(db, TEST_PASSWORD_KEY).create('bob', 'x');
  new OrderStore(db, TEST_PASSWORD_KEY).create('Clan', 'x', 'x', '', '', '');
  db.prepare("UPDATE players SET password = 'alicepw' WHERE id = 1").run();
  db.prepare("UPDATE players SET password = 'v1:looks:encrypted' WHERE id = 2").run();
  db.prepare("UPDATE orders SET maintenance_password = 'boss', member_password = 'member' WHERE id = 1").run();
  db.close();
}

test('PlayerStore writes ciphertext and reads back the plaintext, on create and update', () => {
  const db = openDatabase(':memory:');
  const players = new PlayerStore(db, TEST_PASSWORD_KEY);
  const alice = players.create('alice', 'hunter2');
  assert.match(rawColumn(db, 'players', 'password', alice.playerId), /^v1:/);
  assert.ok(!rawColumn(db, 'players', 'password', alice.playerId).includes('hunter2'));
  assert.equal(players.findByLogin('alice')!.password, 'hunter2');

  alice.password = 'newpass';
  players.update(alice);
  assert.ok(!rawColumn(db, 'players', 'password', alice.playerId).includes('newpass'));
  assert.equal(players.findById(alice.playerId)!.password, 'newpass');
  assert.equal(players.all()[0]!.password, 'newpass');
});

test('OrderStore writes both order passwords as ciphertext and reads back the plaintext', () => {
  const db = openDatabase(':memory:');
  const orders = new OrderStore(db, TEST_PASSWORD_KEY);
  const order = orders.create('Clan', 'bosspw', 'memberpw', '', '', '');
  assert.match(rawColumn(db, 'orders', 'maintenance_password', order.orderId), /^v1:/);
  assert.match(rawColumn(db, 'orders', 'member_password', order.orderId), /^v1:/);
  const found = orders.findByName('clan')!;
  assert.equal(found.maintenancePassword, 'bosspw');
  assert.equal(found.memberPassword, 'memberpw');
});

test('a ciphertext copied into another player row does not decrypt', () => {
  const db = openDatabase(':memory:');
  const players = new PlayerStore(db, TEST_PASSWORD_KEY);
  players.create('alice', 'alicepw');
  players.create('mallory', 'mallorypw');
  db.prepare('UPDATE players SET password = (SELECT password FROM players WHERE id = 2) WHERE id = 1').run();
  assert.throws(() => players.findById(1), /failed authentication/);
});

test('opening a database from before encryption encrypts every password once, in place', () => {
  withTempDb((file) => {
    writeLegacyDatabase(file);

    const ctx = new DbContext({ databaseFile: file, passwordKey: TEST_PASSWORD_KEY });
    try {
      assert.equal(ctx.encryptedSecretCount, 4);
      assert.equal(ctx.players.findByLogin('alice')!.password, 'alicepw');
      // A plaintext password that happens to look like a ciphertext is still encrypted.
      assert.equal(ctx.players.findByLogin('bob')!.password, 'v1:looks:encrypted');
      assert.equal(ctx.orders.findByName('Clan')!.maintenancePassword, 'boss');
      assert.equal(ctx.orders.findByName('Clan')!.memberPassword, 'member');
    } finally {
      ctx.close();
    }

    const raw = new DatabaseSync(file);
    try {
      for (const [table, column, plain] of [['players', 'password', 'alicepw'], ['orders', 'maintenance_password', 'boss'], ['orders', 'member_password', 'member']] as const) {
        const value = rawColumn(raw, table, column, 1);
        assert.match(value, /^v1:/);
        assert.ok(!value.includes(plain));
      }
    } finally {
      raw.close();
    }

    const reopened = new DbContext({ databaseFile: file, passwordKey: TEST_PASSWORD_KEY });
    try {
      assert.equal(reopened.encryptedSecretCount, 0, 'no second pass');
      assert.equal(reopened.players.findByLogin('alice')!.password, 'alicepw');
    } finally {
      reopened.close();
    }
  });
});

test('rows the stores already encrypted before the flag existed are left alone', () => {
  const db = openDatabase(':memory:');
  new PlayerStore(db, TEST_PASSWORD_KEY).create('alice', 'alicepw');
  assert.equal(secureStoredSecrets(db, TEST_PASSWORD_KEY), 0);
  assert.equal(new PlayerStore(db, TEST_PASSWORD_KEY).findByLogin('alice')!.password, 'alicepw');
});

test('a fresh database gets the flag and key check, so a wrong key is caught even with no players', () => {
  withTempDb((file) => {
    new DbContext({ databaseFile: file, passwordKey: TEST_PASSWORD_KEY }).close();
    const other = passwordKeyFromBytes(Buffer.alloc(32, 9));
    assert.throws(() => new DbContext({ databaseFile: file, passwordKey: other }), /password encryption key does not match this database/);
  });
});

test('a wrong key stops startup and leaves the database untouched', () => {
  withTempDb((file) => {
    writeLegacyDatabase(file);
    new DbContext({ databaseFile: file, passwordKey: TEST_PASSWORD_KEY }).close();
    const before = new DatabaseSync(file);
    const stored = rawColumn(before, 'players', 'password', 1);
    before.close();

    const other = passwordKeyFromBytes(Buffer.alloc(32, 9));
    assert.throws(() => new DbContext({ databaseFile: file, passwordKey: other }), /does not match this database/);

    const after = new DatabaseSync(file);
    try {
      assert.equal(rawColumn(after, 'players', 'password', 1), stored);
    } finally {
      after.close();
    }
  });
});

test('PASSWORD_ENCRYPTION_ENABLED defaults to on', () => {
  assert.equal(PASSWORD_ENCRYPTION_ENABLED, true);
  withTempDb((file) => {
    const ctx = new DbContext({ databaseFile: file, passwordKey: TEST_PASSWORD_KEY });
    try {
      assert.equal(ctx.passwordEncryption, true);
    } finally {
      ctx.close();
    }
  });
});

test('encryption on with no key stops startup', () => {
  withTempDb((file) => {
    assert.throws(() => new DbContext({ databaseFile: file }), /password encryption is on, but no password key/);
    assert.throws(() => new DbContext({ databaseFile: file, passwordEncryption: true }), /no password key/);
  });
});

test('encryption off: stores write and read plaintext, need no key, and the database is not marked encrypted', () => {
  withTempDb((file) => {
    const ctx = new DbContext({ databaseFile: file, passwordEncryption: false });
    try {
      assert.equal(ctx.passwordEncryption, false);
      assert.equal(ctx.encryptedSecretCount, 0);
      ctx.players.create('alice', 'alicepw');
      ctx.orders.create('Clan', 'boss', 'member', '', '', '');
      assert.equal(ctx.players.findByLogin('alice')!.password, 'alicepw');
      assert.equal(ctx.orders.findByName('Clan')!.memberPassword, 'member');
    } finally {
      ctx.close();
    }

    const raw = new DatabaseSync(file);
    try {
      assert.equal(rawColumn(raw, 'players', 'password', 1), 'alicepw');
      assert.equal(rawColumn(raw, 'orders', 'maintenance_password', 1), 'boss');
      assert.equal(rawColumn(raw, 'orders', 'member_password', 1), 'member');
      assert.equal(raw.prepare("SELECT value FROM server_settings WHERE key = 'secrets_encrypted'").get(), undefined);
    } finally {
      raw.close();
    }
  });
});

test('turning encryption on later encrypts what was stored while it was off', () => {
  withTempDb((file) => {
    const off = new DbContext({ databaseFile: file, passwordEncryption: false });
    off.players.create('alice', 'alicepw');
    off.close();

    const on = new DbContext({ databaseFile: file, passwordKey: TEST_PASSWORD_KEY, passwordEncryption: true });
    try {
      assert.equal(on.encryptedSecretCount, 1);
      assert.equal(on.players.findByLogin('alice')!.password, 'alicepw');
    } finally {
      on.close();
    }
  });
});

test('encryption off refuses an encrypted database and leaves it untouched', () => {
  withTempDb((file) => {
    const on = new DbContext({ databaseFile: file, passwordKey: TEST_PASSWORD_KEY });
    on.players.create('alice', 'alicepw');
    on.close();
    const before = new DatabaseSync(file);
    const stored = rawColumn(before, 'players', 'password', 1);
    before.close();

    assert.throws(() => new DbContext({ databaseFile: file, passwordEncryption: false }), /holds encrypted passwords, but password encryption is off/);
    // Even with a key at hand: off means off, it never reads ciphertext as a password.
    assert.throws(() => new DbContext({ databaseFile: file, passwordKey: TEST_PASSWORD_KEY, passwordEncryption: false }), /password encryption is off/);

    const after = new DatabaseSync(file);
    try {
      assert.equal(rawColumn(after, 'players', 'password', 1), stored);
    } finally {
      after.close();
    }
  });
});

/** An encrypted database with alice (player 1), bob (player 2) and the order Clan, under TEST_PASSWORD_KEY. */
function writeEncryptedDatabase(file: string): void {
  writeLegacyDatabase(file);
  new DbContext({ databaseFile: file, passwordKey: TEST_PASSWORD_KEY }).close();
}

function rawColumns(file: string): string[] {
  const raw = new DatabaseSync(file);
  try {
    return [rawColumn(raw, 'players', 'password', 1), rawColumn(raw, 'players', 'password', 2), rawColumn(raw, 'orders', 'maintenance_password', 1), rawColumn(raw, 'orders', 'member_password', 1)];
  } finally {
    raw.close();
  }
}

const NEW_KEY = passwordKeyFromBytes(Buffer.alloc(32, 9));

test('rotateStoredSecrets re-encrypts every password and the key check under the new key; the old key no longer opens it', () => {
  withTempDb((file) => {
    writeEncryptedDatabase(file);
    const db = openDatabase(file);
    assert.equal(rotateStoredSecrets(db, TEST_PASSWORD_KEY, NEW_KEY), 4);
    db.close();

    for (const value of rawColumns(file)) assert.match(value, new RegExp(`^v1:${NEW_KEY.id}:`));
    const ctx = new DbContext({ databaseFile: file, passwordKey: NEW_KEY });
    try {
      assert.equal(ctx.encryptedSecretCount, 0);
      assert.equal(ctx.players.findByLogin('alice')!.password, 'alicepw');
      assert.equal(ctx.players.findByLogin('bob')!.password, 'v1:looks:encrypted');
      assert.equal(ctx.orders.findByName('Clan')!.maintenancePassword, 'boss');
      assert.equal(ctx.orders.findByName('Clan')!.memberPassword, 'member');
    } finally {
      ctx.close();
    }
    assert.throws(() => new DbContext({ databaseFile: file, passwordKey: TEST_PASSWORD_KEY }), /does not match this database/);
  });
});

test('rotateStoredSecrets refuses a plaintext database, a wrong current key and the same key, changing nothing', () => {
  withTempDb((file) => {
    writeLegacyDatabase(file);
    const plain = openDatabase(file);
    assert.throws(() => rotateStoredSecrets(plain, TEST_PASSWORD_KEY, NEW_KEY), /not encrypted/);
    plain.close();
  });
  withTempDb((file) => {
    writeEncryptedDatabase(file);
    const before = rawColumns(file);
    const db = openDatabase(file);
    assert.throws(() => rotateStoredSecrets(db, NEW_KEY, TEST_PASSWORD_KEY), /does not match this database/);
    assert.throws(() => rotateStoredSecrets(db, TEST_PASSWORD_KEY, passwordKeyFromBytes(Buffer.alloc(32, 7))), /same as the current one/);
    db.close();
    assert.deepEqual(rawColumns(file), before);
  });
});

test('a value that does not decrypt rolls the whole rotation back and names its row', () => {
  withTempDb((file) => {
    writeEncryptedDatabase(file);
    const db = openDatabase(file);
    // Alice's ciphertext in bob's row: its AAD names row 1, so it fails there.
    db.prepare('UPDATE players SET password = (SELECT password FROM players WHERE id = 1) WHERE id = 2').run();
    db.close();
    const before = rawColumns(file);

    const again = openDatabase(file);
    assert.throws(() => rotateStoredSecrets(again, TEST_PASSWORD_KEY, NEW_KEY), /players\.password of row 2/);
    assert.throws(() => decryptStoredSecrets(again, TEST_PASSWORD_KEY), /players\.password of row 2/);
    again.close();
    assert.deepEqual(rawColumns(file), before, 'alice, rewritten before the failure, is back as she was');
    const check = openDatabase(file);
    assert.equal(secureStoredSecrets(check, TEST_PASSWORD_KEY), 0, 'still encrypted under the old key check');
    check.close();
  });
});

test('decryptStoredSecrets stores plaintext again and drops the flag and key check, so encryption off opens it', () => {
  withTempDb((file) => {
    writeEncryptedDatabase(file);
    const db = openDatabase(file);
    assert.throws(() => decryptStoredSecrets(db, NEW_KEY), /does not match this database/);
    assert.equal(decryptStoredSecrets(db, TEST_PASSWORD_KEY), 4);
    assert.throws(() => decryptStoredSecrets(db, TEST_PASSWORD_KEY), /not encrypted/);
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM server_settings WHERE key IN ('secrets_encrypted', 'password_key_check')").get()!.n, 0);
    db.close();

    assert.deepEqual(rawColumns(file), ['alicepw', 'v1:looks:encrypted', 'boss', 'member']);
    const ctx = new DbContext({ databaseFile: file, passwordEncryption: false });
    try {
      assert.equal(ctx.players.findByLogin('alice')!.password, 'alicepw');
    } finally {
      ctx.close();
    }
  });
});
