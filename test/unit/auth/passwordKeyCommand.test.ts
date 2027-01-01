/**
 * `password-key rotate | decrypt` (src/auth/passwordKeyCommand.ts) against a real data directory: where the new key
 * goes, what is refused, and that a refusal changes nothing.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { DATABASE_FILE, runPasswordKeyCommand } from '../../../src/auth/passwordKeyCommand';
import { DEFAULT_PASSWORD_KEY_FILE, generatePasswordKeyText, parsePasswordKey } from '../../../src/auth/passwordKey';
import { DbContext } from '../../../src/server/DbContext';
import type { PasswordKey } from '../../../src/types';

/** A data directory with a database holding alice's password ("alicepw") under `keyText`. */
function withDataDir(keyText: string, fn: (dir: string) => void): void {
  const dir = mkdtempSync(join(tmpdir(), 'metaserver-keycmd-'));
  try {
    const ctx = new DbContext({ databaseFile: join(dir, DATABASE_FILE), passwordKey: parsePasswordKey(keyText, 'test') });
    ctx.players.create('alice', 'alicepw');
    ctx.close();
    fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function run(argv: string[], dir: string, env: NodeJS.ProcessEnv = {}): { code: number; out: string } {
  const lines: string[] = [];
  const code = runPasswordKeyCommand(argv, { env, dataDir: dir, print: (line) => lines.push(line) });
  return { code, out: lines.join('\n') };
}

function alicePassword(dir: string, key: PasswordKey | null): string {
  const ctx = key ? new DbContext({ databaseFile: join(dir, DATABASE_FILE), passwordKey: key }) : new DbContext({ databaseFile: join(dir, DATABASE_FILE), passwordEncryption: false });
  try {
    return ctx.players.findByLogin('alice')!.password;
  } finally {
    ctx.close();
  }
}

const keyIn = (file: string): PasswordKey => parsePasswordKey(readFileSync(file, 'utf8'), file);

test('rotate with the default key file: a fresh key takes the file\'s place, the old one is kept as .old-<id>', () => {
  const oldText = generatePasswordKeyText();
  withDataDir(oldText, (dir) => {
    const file = join(dir, DEFAULT_PASSWORD_KEY_FILE);
    writeFileSync(file, `${oldText}\n`, { mode: 0o600 });
    const oldKey = keyIn(file);

    const { code, out } = run(['rotate'], dir);
    assert.equal(code, 0, out);
    const newKey = keyIn(file);
    assert.notEqual(newKey.id, oldKey.id);
    assert.equal(statSync(file).mode & 0o777, 0o600);
    assert.deepEqual(keyIn(`${file}.old-${oldKey.id}`), oldKey);
    assert.ok(!existsSync(`${file}.new`));
    assert.match(out, /Re-encrypted 1 stored passwords/);
    assert.ok(!out.includes(readFileSync(file, 'utf8').trim()), 'the new key is not printed');
    assert.equal(alicePassword(dir, newKey), 'alicepw');
    assert.throws(() => alicePassword(dir, oldKey), /does not match/);
  });
});

test('rotate with PASSWORD_KEY_FILE uses NEW_PASSWORD_ENCRYPTION_KEY when it is set', () => {
  const oldText = generatePasswordKeyText();
  const newText = generatePasswordKeyText();
  withDataDir(oldText, (dir) => {
    const file = join(dir, 'elsewhere.key');
    writeFileSync(file, oldText);
    assert.equal(run(['rotate'], dir, { PASSWORD_KEY_FILE: file, NEW_PASSWORD_ENCRYPTION_KEY: newText }).code, 0);
    assert.deepEqual(keyIn(file), parsePasswordKey(newText, 'new'));
    assert.equal(alicePassword(dir, parsePasswordKey(newText, 'new')), 'alicepw');
  });
});

test('rotate with PASSWORD_ENCRYPTION_KEY needs NEW_PASSWORD_ENCRYPTION_KEY, and never prints a key', () => {
  const oldText = generatePasswordKeyText();
  const newText = generatePasswordKeyText();
  withDataDir(oldText, (dir) => {
    const refused = run(['rotate'], dir, { PASSWORD_ENCRYPTION_KEY: oldText });
    assert.equal(refused.code, 1);
    assert.match(refused.out, /NEW_PASSWORD_ENCRYPTION_KEY first[\s\S]*Nothing was changed/);
    assert.equal(alicePassword(dir, parsePasswordKey(oldText, 'old')), 'alicepw');

    const done = run(['rotate'], dir, { PASSWORD_ENCRYPTION_KEY: oldText, NEW_PASSWORD_ENCRYPTION_KEY: newText });
    assert.equal(done.code, 0, done.out);
    assert.match(done.out, /set PASSWORD_ENCRYPTION_KEY to the NEW_PASSWORD_ENCRYPTION_KEY value/);
    assert.ok(!done.out.includes(newText) && !done.out.includes(oldText));
    assert.equal(alicePassword(dir, parsePasswordKey(newText, 'new')), 'alicepw');
    assert.ok(!existsSync(join(dir, DEFAULT_PASSWORD_KEY_FILE)), 'no key file appears');
  });
});

test('a leftover <key file>.new from an interrupted run is never overwritten, and nothing changes', () => {
  const oldText = generatePasswordKeyText();
  withDataDir(oldText, (dir) => {
    const file = join(dir, DEFAULT_PASSWORD_KEY_FILE);
    writeFileSync(file, oldText);
    writeFileSync(`${file}.new`, 'leftover');
    const { code, out } = run(['rotate'], dir);
    assert.equal(code, 1);
    assert.match(out, /EEXIST[\s\S]*Nothing was changed/);
    assert.equal(readFileSync(`${file}.new`, 'utf8'), 'leftover');
    assert.equal(readFileSync(file, 'utf8'), oldText);
    assert.equal(alicePassword(dir, parsePasswordKey(oldText, 'old')), 'alicepw');
  });
});

test('a wrong key is refused and the .new file it wrote is removed again', () => {
  withDataDir(generatePasswordKeyText(), (dir) => {
    const file = join(dir, DEFAULT_PASSWORD_KEY_FILE);
    const wrong = generatePasswordKeyText();
    writeFileSync(file, wrong);
    const { code, out } = run(['rotate'], dir);
    assert.equal(code, 1);
    assert.match(out, /does not match this database[\s\S]*Nothing was changed/);
    assert.ok(!existsSync(`${file}.new`));
    assert.equal(readFileSync(file, 'utf8'), wrong);
  });
});

test('no key anywhere is refused without creating one; no database, or a bad command, too', () => {
  withDataDir(generatePasswordKeyText(), (dir) => {
    const { code, out } = run(['decrypt'], dir);
    assert.equal(code, 1);
    assert.match(out, /no password key/);
    assert.ok(!existsSync(join(dir, DEFAULT_PASSWORD_KEY_FILE)));

    assert.equal(run([], dir).code, 2);
    assert.equal(run(['rotate', 'extra'], dir).code, 2);
    assert.match(run(['spin'], dir).out, /usage: password-key rotate \| decrypt/);
  });
  const empty = mkdtempSync(join(tmpdir(), 'metaserver-keycmd-'));
  try {
    assert.match(run(['rotate'], empty, { PASSWORD_ENCRYPTION_KEY: generatePasswordKeyText() }).out, /no database at/);
  } finally {
    rmSync(empty, { recursive: true, force: true });
  }
});

test('decrypt stores the passwords in plaintext again and says to turn PASSWORD_ENCRYPTION_ENABLED off', () => {
  const text = generatePasswordKeyText();
  withDataDir(text, (dir) => {
    const { code, out } = run(['decrypt'], dir, { PASSWORD_ENCRYPTION_KEY: text });
    assert.equal(code, 0, out);
    assert.match(out, /Decrypted 1 stored passwords[\s\S]*PASSWORD_ENCRYPTION_ENABLED to false/);
    assert.equal(alicePassword(dir, null), 'alicepw');
  });
});
