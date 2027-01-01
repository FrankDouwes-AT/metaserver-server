/**
 * Where the password encryption key comes from (src/auth/passwordKey.ts).
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { DEFAULT_PASSWORD_KEY_FILE, generatePasswordKeyText, loadPasswordKey, parsePasswordKey } from '../../../src/auth/passwordKey';

function withTempDir(fn: (dir: string) => void): void {
  const dir = mkdtempSync(join(tmpdir(), 'metaserver-passwordkey-'));
  try {
    fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test('parses 64 hex characters and base64 of 32 bytes to the same key', () => {
  const bytes = Buffer.alloc(32, 0xab);
  const fromHex = parsePasswordKey(bytes.toString('hex'), 'test');
  const fromBase64 = parsePasswordKey(`  ${bytes.toString('base64')}\n`, 'test');
  assert.deepEqual(fromHex.bytes, bytes);
  assert.deepEqual(fromBase64, fromHex);
  assert.match(fromHex.id, /^[0-9a-f]{8}$/);
});

test('rejects a key of the wrong length or format', () => {
  for (const bad of ['', 'short', Buffer.alloc(16).toString('hex'), Buffer.alloc(31).toString('base64'), 'z'.repeat(64)]) {
    assert.throws(() => parsePasswordKey(bad, 'PASSWORD_ENCRYPTION_KEY'), /PASSWORD_ENCRYPTION_KEY must be 32 bytes/);
  }
});

test('generatePasswordKeyText gives a parseable, fresh key each time', () => {
  const a = generatePasswordKeyText();
  assert.equal(parsePasswordKey(a, 'test').bytes.length, 32);
  assert.notEqual(a, generatePasswordKeyText());
});

test('PASSWORD_ENCRYPTION_KEY wins over a key file and writes nothing', () => {
  withTempDir((dir) => {
    const text = generatePasswordKeyText();
    const loaded = loadPasswordKey({ PASSWORD_ENCRYPTION_KEY: text, PASSWORD_KEY_FILE: join(dir, 'missing') }, dir);
    assert.equal(loaded.source, 'env');
    assert.deepEqual(loaded.key, parsePasswordKey(text, 'test'));
    assert.throws(() => statSync(join(dir, DEFAULT_PASSWORD_KEY_FILE)));
  });
});

test('PASSWORD_KEY_FILE is read; a missing one throws instead of generating', () => {
  withTempDir((dir) => {
    const file = join(dir, 'secret');
    const text = generatePasswordKeyText();
    writeFileSync(file, `${text}\n`);
    assert.deepEqual(loadPasswordKey({ PASSWORD_KEY_FILE: file }, dir), { key: parsePasswordKey(text, 'test'), source: 'file', file });
    assert.throws(() => loadPasswordKey({ PASSWORD_KEY_FILE: join(dir, 'nope') }, dir));
  });
});

test('with neither set, generates <dataDir>/password.key with mode 0600 once, then reuses it', () => {
  withTempDir((root) => {
    const dir = join(root, 'data');
    const first = loadPasswordKey({}, dir);
    const file = join(dir, DEFAULT_PASSWORD_KEY_FILE);
    assert.equal(first.source, 'generated');
    assert.equal(first.file, file);
    assert.equal(statSync(file).mode & 0o777, 0o600);

    const second = loadPasswordKey({}, dir);
    assert.equal(second.source, 'file');
    assert.deepEqual(second.key, first.key);
    assert.deepEqual(parsePasswordKey(readFileSync(file, 'utf8'), 'test'), first.key);
  });
});

test('a malformed key file throws', () => {
  withTempDir((dir) => {
    writeFileSync(join(dir, DEFAULT_PASSWORD_KEY_FILE), 'not a key');
    assert.throws(() => loadPasswordKey({}, dir), /must be 32 bytes/);
  });
});
