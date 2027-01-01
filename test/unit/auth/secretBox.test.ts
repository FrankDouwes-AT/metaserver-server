/**
 * Encryption at rest for stored passwords (src/auth/secretBox.ts).
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { decryptSecret, encryptSecret, openSecret, sealSecret, secretAad } from '../../../src/auth/secretBox';
import { passwordKeyFromBytes } from '../../../src/auth/passwordKey';
import { TEST_PASSWORD_KEY } from '../../helpers/passwordKey';

const AAD = secretAad('players', 'password', 1);

test('round-trips a password', () => {
  const stored = encryptSecret('hunter2', TEST_PASSWORD_KEY, AAD);
  assert.equal(decryptSecret(stored, TEST_PASSWORD_KEY, AAD), 'hunter2');
});

test('round-trips empty, maximum-length, non-ASCII and colon-containing values', () => {
  for (const plain of ['', 'P'.repeat(15), 'pässwördÿ', 'v1:abc:def']) {
    assert.equal(decryptSecret(encryptSecret(plain, TEST_PASSWORD_KEY, AAD), TEST_PASSWORD_KEY, AAD), plain);
  }
});

test('the stored value carries the version and key id, and never the plaintext', () => {
  const stored = encryptSecret('hunter2', TEST_PASSWORD_KEY, AAD);
  assert.ok(stored.startsWith(`v1:${TEST_PASSWORD_KEY.id}:`));
  assert.ok(!stored.includes('hunter2'));
});

test('encrypting the same password twice gives different values', () => {
  assert.notEqual(encryptSecret('hunter2', TEST_PASSWORD_KEY, AAD), encryptSecret('hunter2', TEST_PASSWORD_KEY, AAD));
});

test('a value bound to another row or column does not decrypt', () => {
  const stored = encryptSecret('hunter2', TEST_PASSWORD_KEY, AAD);
  assert.throws(() => decryptSecret(stored, TEST_PASSWORD_KEY, secretAad('players', 'password', 2)), /failed authentication/);
  assert.throws(() => decryptSecret(stored, TEST_PASSWORD_KEY, secretAad('orders', 'member_password', 1)), /failed authentication/);
});

test('a flipped byte anywhere in the payload is rejected', () => {
  const stored = encryptSecret('hunter2', TEST_PASSWORD_KEY, AAD);
  const prefix = stored.slice(0, stored.lastIndexOf(':') + 1);
  const payload = Buffer.from(stored.slice(prefix.length), 'base64');
  for (let i = 0; i < payload.length; i++) {
    const tampered = Buffer.from(payload);
    tampered[i]! ^= 1;
    assert.throws(() => decryptSecret(prefix + tampered.toString('base64'), TEST_PASSWORD_KEY, AAD), `byte ${i}`);
  }
});

test('a different key is reported by key id', () => {
  const other = passwordKeyFromBytes(Buffer.alloc(32, 9));
  const stored = encryptSecret('hunter2', TEST_PASSWORD_KEY, AAD);
  assert.throws(() => decryptSecret(stored, other, AAD), new RegExp(`encrypted with password key ${TEST_PASSWORD_KEY.id}`));
});

test('a different key with a forged key id still fails authentication', () => {
  const other = passwordKeyFromBytes(Buffer.alloc(32, 9));
  const stored = encryptSecret('hunter2', TEST_PASSWORD_KEY, AAD).replace(TEST_PASSWORD_KEY.id, other.id);
  assert.throws(() => decryptSecret(stored, other, AAD), /failed authentication/);
});

test('a plaintext value is not an encrypted secret', () => {
  assert.throws(() => decryptSecret('hunter2', TEST_PASSWORD_KEY, AAD), /not an encrypted secret/);
  assert.throws(() => decryptSecret(`v1:${TEST_PASSWORD_KEY.id}:`, TEST_PASSWORD_KEY, AAD), /too short/);
});

test('sealSecret / openSecret encrypt with a key and pass plaintext through without one', () => {
  const sealed = sealSecret('hunter2', TEST_PASSWORD_KEY, AAD);
  assert.match(sealed, /^v1:/);
  assert.equal(openSecret(sealed, TEST_PASSWORD_KEY, AAD), 'hunter2');
  assert.equal(sealSecret('hunter2', null, AAD), 'hunter2');
  assert.equal(openSecret('hunter2', null, AAD), 'hunter2');
});
