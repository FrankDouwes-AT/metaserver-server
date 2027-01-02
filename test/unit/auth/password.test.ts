/**
 * Ported algorithm: common/authentication.c's encrypt_password()/passwords_match() - see
 * for the byte-level research this is based on.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { determineAuthenticationType, encryptPassword, passwordsMatch } from '../../../src/auth/password';
import { EncryptionType } from '../../../src/types';

test('Plaintext: password plus a trailing NUL, nothing else', () => {
  const result = encryptPassword('hunter2', Buffer.alloc(16), EncryptionType.Plaintext);
  assert.deepEqual(result, Buffer.from('hunter2\0', 'ascii'));
});

test('MD5: short password (< 16 bytes) is fully XORed against the salt before hashing', () => {
  const password = 'hunter2'; // 7 bytes
  const salt = Buffer.from('0123456789abcdef', 'ascii'); // 16 bytes

  const xored = Buffer.from(password, 'ascii');
  for (let i = 0; i < xored.length; i++) xored[i] = xored[i]! ^ salt[i]!;
  const expected = createHash('md5').update(xored).digest('hex');

  const result = encryptPassword(password, salt, EncryptionType.Md5);
  assert.equal(result.toString('ascii'), expected);
  assert.equal(result.length, 32); // MD5_MAXIMUM_ENCRYPTED_PASSWORD_SIZE
});

test('MD5: only the first 16 bytes of a long password are XORed, the rest hash unmodified', () => {
  // 20-byte password: bytes 0-15 get XORed with the 16-byte salt, bytes 16-19 do not,
  // exactly matching the original's `index < MAXIMUM_SALT_SIZE` loop bound (see
  //.
  const password = 'abcdefghijklmnopqrst'; // 20 bytes
  const salt = Buffer.from('ZYXWVUTSRQPONMLK', 'ascii'); // 16 bytes

  const buffer = Buffer.alloc(20);
  Buffer.from(password, 'ascii').copy(buffer);
  for (let i = 0; i < 16; i++) buffer[i] = buffer[i]! ^ salt[i]!;
  const expected = createHash('md5').update(buffer).digest('hex');

  const result = encryptPassword(password, salt, EncryptionType.Md5);
  assert.equal(result.toString('ascii'), expected);
});

test('MD5: empty password hashes an all-zero-XORed-with-nothing (zero-length) buffer', () => {
  const salt = Buffer.alloc(16, 7);
  const expected = createHash('md5').update(Buffer.alloc(0)).digest('hex');
  assert.equal(encryptPassword('', salt, EncryptionType.Md5).toString('ascii'), expected);
});

test('MD5: hashing stops at the first byte where password and salt bytes are equal hashes strlen(buffer) bytes)', () => {
  // password[3] === salt[3] ('d'), so the XOR leaves a 0 at index 3 and the original's
  // strlen-based md5sum() hashes only bytes 0-2.
  const password = 'abcdefgh';
  const salt = Buffer.from('XYZdWVUTSRQPONML', 'ascii');

  const xored = Buffer.from(password, 'ascii');
  for (let i = 0; i < xored.length; i++) xored[i] = xored[i]! ^ salt[i]!;
  const expected = createHash('md5').update(xored.subarray(0, 3)).digest('hex');

  assert.equal(encryptPassword(password, salt, EncryptionType.Md5).toString('ascii'), expected);
  assert.equal(passwordsMatch(password, Buffer.from(expected, 'ascii'), salt, EncryptionType.Md5), true);
});

test('MD5: a zero at the very first byte hashes the empty string', () => {
  const salt = Buffer.from('hZYXWVUTSRQPONML', 'ascii'); // salt[0] === 'h'
  const expected = createHash('md5').update(Buffer.alloc(0)).digest('hex');
  assert.equal(encryptPassword('hunter2', salt, EncryptionType.Md5).toString('ascii'), expected);
});

test('MD5: a zero inside the XORed prefix of a long password drops the unXORed tail too', () => {
  const password = 'abcdefghijklmnopqrst'; // 20 bytes, 16-19 never XORed
  const salt = Buffer.from('ZYXWVUTSRQPONMoK', 'ascii'); // salt[14] === password[14] === 'o'

  const buffer = Buffer.from(password, 'ascii');
  for (let i = 0; i < 16; i++) buffer[i] = buffer[i]! ^ salt[i]!;
  const expected = createHash('md5').update(buffer.subarray(0, 14)).digest('hex');

  assert.equal(encryptPassword(password, salt, EncryptionType.Md5).toString('ascii'), expected);
});

test('Simple encryption throws - never implemented upstream, never reached in practice', () => {
  assert.throws(() => encryptPassword('x', Buffer.alloc(16), EncryptionType.Simple));
});

test('passwordsMatch: true for the same password/salt/type, false for any mismatch', () => {
  const salt = Buffer.from('saltsaltsaltsalt', 'ascii');
  const encrypted = encryptPassword('correct horse', salt, EncryptionType.Md5);

  assert.equal(passwordsMatch('correct horse', encrypted, salt, EncryptionType.Md5), true);
  assert.equal(passwordsMatch('wrong password', encrypted, salt, EncryptionType.Md5), false);
  assert.equal(passwordsMatch('correct horse', encrypted, Buffer.alloc(16, 1), EncryptionType.Md5), false);
  assert.equal(passwordsMatch('correct horse', encrypted, salt, EncryptionType.Plaintext), false);
});

test('passwordsMatch: a client buffer with correct-then-trailing-garbage bytes still matches (regression - a real client zero-pads its _password_response_packet body to a fixed 64-byte buffer)', () => {
  const salt = Buffer.alloc(16, 3);
  const encrypted = encryptPassword('hunter2', salt, EncryptionType.Md5); // 32 hex-char bytes
  const padded = Buffer.concat([encrypted, Buffer.alloc(32)]); // zero-padded to 64 bytes, like a real client
  assert.equal(passwordsMatch('hunter2', padded, salt, EncryptionType.Md5), true);

  // trailing bytes need not even be zero - only the leading expected.length bytes are checked,
  // exactly like the original's memcmp(..., size).
  const paddedWithJunk = Buffer.concat([encrypted, Buffer.from('not zero but ignored')]);
  assert.equal(passwordsMatch('hunter2', paddedWithJunk, salt, EncryptionType.Md5), true);
});

test('passwordsMatch: rejects a truncated client buffer (too short to contain the full encrypted password)', () => {
  const salt = Buffer.alloc(16, 3);
  const encrypted = encryptPassword('hunter2', salt, EncryptionType.Plaintext);
  assert.equal(passwordsMatch('hunter2', encrypted.subarray(0, encrypted.length - 1), salt, EncryptionType.Plaintext), false);
});

test('determineAuthenticationType: clamps to the highest supported type', () => {
  assert.equal(determineAuthenticationType(99), EncryptionType.Md5);
  assert.equal(determineAuthenticationType(EncryptionType.Md5), EncryptionType.Md5);
});

test('determineAuthenticationType: never drops below the MD5 floor, whatever the client declares (F2 - no plaintext password on the wire)', () => {
  // The shipped client answers the scheme the challenge names, so challenging MD5 is transparent to it.
  assert.equal(determineAuthenticationType(EncryptionType.Plaintext), EncryptionType.Md5);
  assert.equal(determineAuthenticationType(EncryptionType.Simple), EncryptionType.Md5);
  assert.equal(determineAuthenticationType(0), EncryptionType.Md5);
});

test('determineAuthenticationType: the floor can be relaxed to support a legacy plaintext-only client (downgrading Simple to Plaintext, which was never implemented)', () => {
  assert.equal(determineAuthenticationType(EncryptionType.Plaintext, EncryptionType.Plaintext), EncryptionType.Plaintext);
  assert.equal(determineAuthenticationType(EncryptionType.Simple, EncryptionType.Plaintext), EncryptionType.Plaintext);
  assert.equal(determineAuthenticationType(EncryptionType.Md5, EncryptionType.Plaintext), EncryptionType.Md5);
});
