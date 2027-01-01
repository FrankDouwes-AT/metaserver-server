/**
 * Brings the stored passwords under encryption at rest (auth/secretBox.ts) and checks the
 * configured key against the database. Run by DbContext right after openDatabase(), since
 * runMigrations() has no key.
 *
 *   - `settings.secrets_encrypted = '1'` marks a database whose password columns are all
 *     encrypted. An explicit flag rather than sniffing for the `v1:` prefix, since a plaintext
 *     password may well start with that.
 *   - `settings.password_key_check` holds an encrypted sentinel. Decrypting it at startup turns a
 *     wrong or missing key into one clear error instead of every login failing.
 *
 * With encryption off (PASSWORD_ENCRYPTION_ENABLED = false, no key) the columns stay
 * plaintext, and an already encrypted database is refused rather than read as plaintext.
 *
 * rotateStoredSecrets / decryptStoredSecrets are the offline key follow-ups (auth/passwordKeyCommand.ts), run with the
 * server stopped: each checks the key, then rewrites every column in one transaction, so a value that fails leaves the
 * database as it was.
 */

import type { DatabaseSync } from 'node:sqlite';
import { decryptSecret, encryptSecret, secretAad } from '../auth/secretBox';
import { withTransaction } from './database';
import type { PasswordKey, SecretColumnRow, SettingsValueRow } from '../types';

export const SECRETS_ENCRYPTED_KEY = 'secrets_encrypted';
export const PASSWORD_KEY_CHECK_KEY = 'password_key_check';
const KEY_CHECK_PLAINTEXT = 'metaserver password key check';
const KEY_CHECK_AAD = secretAad('settings', PASSWORD_KEY_CHECK_KEY, 0);

/** Every encrypted column; each table's row id is `id`. */
export const ENCRYPTED_COLUMNS: ReadonlyArray<{ table: string; column: string }> = [
  { table: 'players', column: 'password' },
  { table: 'orders', column: 'maintenance_password' },
  { table: 'orders', column: 'member_password' },
];

function decryptsWith(value: string, key: PasswordKey, aad: string): boolean {
  try {
    decryptSecret(value, key, aad);
    return true;
  } catch {
    return false;
  }
}

function isMarkedEncrypted(db: DatabaseSync): boolean {
  return (db.prepare('SELECT value FROM server_settings WHERE key = ?').get(SECRETS_ENCRYPTED_KEY) as SettingsValueRow | undefined)?.value === '1';
}

/** Throws unless `key` decrypts the database's key check. */
function assertKeyMatches(db: DatabaseSync, key: PasswordKey): void {
  const check = db.prepare('SELECT value FROM server_settings WHERE key = ?').get(PASSWORD_KEY_CHECK_KEY) as SettingsValueRow | undefined;
  if (!check) throw new Error(`the database is marked encrypted but has no ${PASSWORD_KEY_CHECK_KEY}`);
  try {
    if (decryptSecret(check.value, key, KEY_CHECK_AAD) !== KEY_CHECK_PLAINTEXT) throw new Error('key check mismatch');
  } catch (err) {
    throw new Error(`the password encryption key does not match this database: ${(err as Error).message}`);
  }
}

/** Rewrites every encrypted column with `rewrite(stored, aad)`, in the caller's transaction. A value that fails names its row. */
function rewriteColumns(db: DatabaseSync, rewrite: (stored: string, aad: string) => string): number {
  let count = 0;
  for (const { table, column } of ENCRYPTED_COLUMNS) {
    const rows = db.prepare(`SELECT id, ${column} AS value FROM ${table}`).all() as unknown as SecretColumnRow[];
    const update = db.prepare(`UPDATE ${table} SET ${column} = ? WHERE id = ?`);
    for (const row of rows) {
      let next: string;
      try {
        next = rewrite(row.value, secretAad(table, column, row.id));
      } catch (err) {
        throw new Error(`${table}.${column} of row ${row.id}: ${(err as Error).message}`);
      }
      update.run(next, row.id);
      count++;
    }
  }
  return count;
}

const setSettingSql = 'INSERT INTO server_settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value';

/** Re-encrypts every stored password and the key check from `oldKey` to `newKey`, in one transaction. Returns how many
 * values it rewrote. Throws, changing nothing, when the database isn't encrypted, `oldKey` doesn't match it, or the
 * keys are the same. */
export function rotateStoredSecrets(db: DatabaseSync, oldKey: PasswordKey, newKey: PasswordKey): number {
  if (!isMarkedEncrypted(db)) throw new Error('the database is not encrypted: there is no key to rotate');
  assertKeyMatches(db, oldKey);
  if (oldKey.bytes.equals(newKey.bytes)) throw new Error('the new key is the same as the current one');
  return withTransaction(db, () => {
    const count = rewriteColumns(db, (stored, aad) => encryptSecret(decryptSecret(stored, oldKey, aad), newKey, aad));
    db.prepare(setSettingSql).run(PASSWORD_KEY_CHECK_KEY, encryptSecret(KEY_CHECK_PLAINTEXT, newKey, KEY_CHECK_AAD));
    return count;
  });
}

/** Turns an encrypted database back to plaintext passwords, as the original stored them, in one transaction: the
 * columns, then the flag and the key check are removed. Returns how many values it decrypted. Throws, changing nothing,
 * when the database isn't encrypted or `key` doesn't match it. */
export function decryptStoredSecrets(db: DatabaseSync, key: PasswordKey): number {
  if (!isMarkedEncrypted(db)) throw new Error('the database is not encrypted: there is nothing to decrypt');
  assertKeyMatches(db, key);
  return withTransaction(db, () => {
    const count = rewriteColumns(db, (stored, aad) => decryptSecret(stored, key, aad));
    db.prepare('DELETE FROM server_settings WHERE key IN (?, ?)').run(PASSWORD_KEY_CHECK_KEY, SECRETS_ENCRYPTED_KEY);
    return count;
  });
}

/** Encrypts a not-yet-encrypted database in one transaction, or checks the key of an
 * encrypted one. `key` null means encryption is off: a plaintext database is left alone, an
 * encrypted one throws. Returns how many values it encrypted (0 when there was nothing to do). */
export function secureStoredSecrets(db: DatabaseSync, key: PasswordKey | null): number {
  const encrypted = isMarkedEncrypted(db);
  if (!key) {
    if (encrypted) {
      throw new Error('the database holds encrypted passwords, but password encryption is off (PASSWORD_ENCRYPTION_ENABLED in src/auth/constants.ts): turn it back on and set the key');
    }
    return 0;
  }
  if (encrypted) {
    assertKeyMatches(db, key);
    return 0;
  }

  return withTransaction(db, () => {
    let count = 0;
    for (const { table, column } of ENCRYPTED_COLUMNS) {
      const rows = db.prepare(`SELECT id, ${column} AS value FROM ${table}`).all() as unknown as SecretColumnRow[];
      const update = db.prepare(`UPDATE ${table} SET ${column} = ? WHERE id = ?`);
      for (const row of rows) {
        const aad = secretAad(table, column, row.id);
        // A store already writes ciphertext before the flag exists (a fresh database's first
        // rows). A plaintext value can't pass GCM authentication, so this never skips one.
        if (decryptsWith(row.value, key, aad)) continue;
        update.run(encryptSecret(row.value, key, aad), row.id);
        count++;
      }
    }
    const setSetting = db.prepare(setSettingSql);
    setSetting.run(PASSWORD_KEY_CHECK_KEY, encryptSecret(KEY_CHECK_PLAINTEXT, key, KEY_CHECK_AAD));
    setSetting.run(SECRETS_ENCRYPTED_KEY, '1');
    return count;
  });
}
