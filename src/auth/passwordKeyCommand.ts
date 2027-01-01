/**
 * The offline password-key follow-ups, run with the server
 * stopped: `rotate` re-encrypts every stored password under a new key, `decrypt` turns the database back to plaintext.
 * The work is db/secretsAtRest.ts's, in one transaction; this finds the key the server would use and puts the new one
 * where the server will look for it. Entry: passwordKeyCli.ts.
 *
 *   - Key in a file (PASSWORD_KEY_FILE or <dataDir>/password.key): the new key (NEW_PASSWORD_ENCRYPTION_KEY, else a
 *     fresh one) is written to `<file>.new` before the database changes, then takes the file's place; the old key stays
 *     as `<file>.old-<key id>` for backups taken before the rotation.
 *   - Key in PASSWORD_ENCRYPTION_KEY: NEW_PASSWORD_ENCRYPTION_KEY is required, so the new key is already stored
 *     somewhere (.env) before the database depends on it; nothing is generated and printed.
 */

import { existsSync, renameSync, rmSync, writeFileSync } from 'fs';
import { join } from 'path';
import { openDatabase } from '../db/database';
import { decryptStoredSecrets, rotateStoredSecrets } from '../db/secretsAtRest';
import { findPasswordKey, generatePasswordKeyText, parsePasswordKey } from './passwordKey';
import type { DatabaseSync } from 'node:sqlite';
import type { LoadedPasswordKey, PasswordKeyCommandOptions } from '../types';

export const DATABASE_FILE = 'metaserver.db';

/** The database is already re-encrypted, but the key files couldn't be swapped: the message says where the new key is. */
class KeyFileSwapError extends Error {}

const USAGE = [
  'usage: password-key rotate | decrypt   (stop the server first)',
  '  rotate   re-encrypt every stored password under a new key (NEW_PASSWORD_ENCRYPTION_KEY, or a fresh one for a key file)',
  '  decrypt  store the passwords in plaintext again, as the original did',
];

/** Runs one command; returns the process exit code (0 done, 1 failed with nothing changed, 2 usage). */
export function runPasswordKeyCommand(argv: string[], options: PasswordKeyCommandOptions): number {
  const { env, dataDir, print } = options;
  const [command] = argv;
  if (argv.length !== 1 || (command !== 'rotate' && command !== 'decrypt')) {
    USAGE.forEach((line) => print(line));
    return 2;
  }
  const databaseFile = join(dataDir, DATABASE_FILE);
  if (!existsSync(databaseFile)) {
    print(`error: no database at ${databaseFile} (METASERVER_DATA_DIR)`);
    return 1;
  }
  let db: DatabaseSync | undefined;
  try {
    const current = findPasswordKey(env, dataDir);
    if (!current) throw new Error(`no password key: neither PASSWORD_ENCRYPTION_KEY, PASSWORD_KEY_FILE nor ${join(dataDir, 'password.key')}`);
    db = openDatabase(databaseFile);
    if (command === 'rotate') rotate(db, current, env, print);
    else decrypt(db, current, print);
    return 0;
  } catch (err) {
    print(`error: ${(err as Error).message}`);
    if (!(err instanceof KeyFileSwapError)) print('Nothing was changed.');
    return 1;
  } finally {
    db?.close();
  }
}

function rotate(db: DatabaseSync, current: LoadedPasswordKey, env: NodeJS.ProcessEnv, print: (line: string) => void): void {
  const given = env.NEW_PASSWORD_ENCRYPTION_KEY?.trim();
  if (current.source === 'env') {
    if (!given) {
      throw new Error('the key is in PASSWORD_ENCRYPTION_KEY: put the new one in NEW_PASSWORD_ENCRYPTION_KEY first (npm run password-key:generate), so it is stored before the database depends on it');
    }
    const next = parsePasswordKey(given, 'NEW_PASSWORD_ENCRYPTION_KEY');
    const count = rotateStoredSecrets(db, current.key, next);
    print(`Re-encrypted ${count} stored passwords with key ${next.id} (was ${current.key.id}).`);
    print('Now set PASSWORD_ENCRYPTION_KEY to the NEW_PASSWORD_ENCRYPTION_KEY value and remove NEW_PASSWORD_ENCRYPTION_KEY, then start the server.');
    print(`Backups taken before now still need the old key (${current.key.id}).`);
    return;
  }

  const file = current.file!;
  const text = given || generatePasswordKeyText();
  const next = parsePasswordKey(text, given ? 'NEW_PASSWORD_ENCRYPTION_KEY' : 'the generated key');
  const pending = `${file}.new`;
  // 'wx': a leftover from an interrupted run is never overwritten; it may be the only copy of a key.
  writeFileSync(pending, `${text}\n`, { mode: 0o600, flag: 'wx' });
  let count: number;
  try {
    count = rotateStoredSecrets(db, current.key, next);
  } catch (err) {
    rmSync(pending);
    throw err;
  }
  const old = `${file}.old-${current.key.id}`;
  try {
    renameSync(file, old);
    renameSync(pending, file);
  } catch (err) {
    throw new KeyFileSwapError(
      `the database is re-encrypted with key ${next.id}, but the key files could not be swapped (${(err as Error).message}): the new key is in ${pending}, the old one in ${existsSync(old) ? old : file}. Put the new key in ${file} before starting the server.`,
    );
  }
  print(`Re-encrypted ${count} stored passwords with key ${next.id} (was ${current.key.id}); ${file} holds the new key.`);
  print(`The old key is in ${old}: backups taken before now need it. Move it off the machine, or delete it once they don't matter.`);
}

function decrypt(db: DatabaseSync, current: LoadedPasswordKey, print: (line: string) => void): void {
  const count = decryptStoredSecrets(db, current.key);
  print(`Decrypted ${count} stored passwords: the database now holds them in plaintext.`);
  print('Before starting the server, set PASSWORD_ENCRYPTION_ENABLED to false in src/auth/constants.ts and rebuild; with it on, the next start encrypts them again.');
  print(`The key (${current.key.id}${current.file ? `, ${current.file}` : ''}) is no longer used by this database; keep it while backups taken before now matter.`);
}
