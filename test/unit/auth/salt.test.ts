import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'crypto';
import { generateSalt, generateSaltFor } from '../../../src/auth/salt';
import { encryptPassword } from '../../../src/auth/password';
import { EncryptionType } from '../../../src/types';
import { MAXIMUM_SALT_SIZE } from '../../../src/auth/constants';

test('generateSalt: MAXIMUM_SALT_SIZE (16) bytes, matching common/authentication.h', () => {
  assert.equal(generateSalt().length, MAXIMUM_SALT_SIZE);
});

test('generateSalt: different on every call (a real CSPRNG, not the original\'s weak once-seeded PRNG)', () => {
  const salts = new Set(Array.from({ length: 20 }, () => generateSalt().toString('hex')));
  assert.equal(salts.size, 20);
});

test('generateSaltFor: no salt byte equals the password byte it is XORed with, so the MD5 input never stops early (T1)', () => {
  for (const password of ['a', 'aaaaaaaaaaaaaaa', 'hunter2', 'x'.repeat(40)]) {
    const bytes = Buffer.from(password, 'ascii');
    for (let i = 0; i < 2000; i++) {
      const salt = generateSaltFor(password);
      assert.equal(salt.length, MAXIMUM_SALT_SIZE);
      for (let k = 0; k < Math.min(bytes.length, MAXIMUM_SALT_SIZE); k++) assert.notEqual(salt[k], bytes[k], `${password} byte ${k}`);
    }
  }
});

test('generateSaltFor: md5("") never matches a real password (the  truncation attack, T1)', () => {
  const empty = createHash('md5').update('').digest('hex');
  for (let i = 0; i < 2000; i++) {
    const salt = generateSaltFor('hunter2');
    assert.notEqual(encryptPassword('hunter2', salt, EncryptionType.Md5).toString('ascii'), empty);
  }
});

test('generateSaltFor: the bytes past the password are still random', () => {
  const salts = new Set(Array.from({ length: 20 }, () => generateSaltFor('ab').toString('hex')));
  assert.equal(salts.size, 20);
});
