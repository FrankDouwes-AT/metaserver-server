/**
 * Password encryption, ported from common/authentication.c's encrypt_password / passwords_match.
 *
 * Two of the original's three schemes are reproduced faithfully. _simple_encryption's
 * algorithm was never released by Bungie and is an empty/no-op stub upstream too - the
 * original never actually reaches it in practice because determineAuthenticationType()
 * downgrades it to Plaintext, and this port does the same (called from server/UserServer.ts).
 */

import { createHash } from 'crypto';
import { EncryptionType } from '../types';
import { EXTENDED_MAXIMUM_ENCRYPTED_PASSWORD_SIZE, MAXIMUM_SALT_SIZE, MINIMUM_AUTHENTICATION_TYPE, NUMBER_OF_ENCRYPTION_TYPES } from './constants';

/** determine_authentication_type_for_login(): clamps the client's declared maximum to the strongest scheme both sides
 * support, downgrading Simple to Plaintext since it was never implemented (see encryptPassword() below). DEVIATION
 * (F2, see MINIMUM_AUTHENTICATION_TYPE): the result is then raised to at least `minimumType`, so the server never
 * issues a weaker (plaintext) challenge than the floor even if the client asks for one. With the default floor (MD5)
 * the shipped client is unaffected - it answers whatever the challenge names - while a plaintext password can no
 * longer be coaxed onto the wire. */
export function determineAuthenticationType(clientMaxAuthentication: number, minimumType: EncryptionType = MINIMUM_AUTHENTICATION_TYPE): EncryptionType {
  const clamped = Math.min(clientMaxAuthentication, NUMBER_OF_ENCRYPTION_TYPES - 1) as EncryptionType;
  const supported = clamped === EncryptionType.Simple ? EncryptionType.Plaintext : clamped;
  return Math.max(supported, minimumType) as EncryptionType;
}

/**
 * Reproduces the original's buffer prep for MD5 hashing: a 64-byte zero-filled buffer with
 * the password copied in, XORed byte-by-byte against the salt for min(passwordLength, 16)
 * bytes, then truncated at the first zero byte. md5sum() (common/md5.c:422) hashes
 * strlen(buffer) bytes, so wherever a password byte equals its salt byte the XOR leaves a 0
 * and the hash stops there. With no such byte this is just the
 * password's own length.
 */
function xorPasswordWithSalt(password: string, salt: Buffer): Buffer {
  const buffer = Buffer.alloc(EXTENDED_MAXIMUM_ENCRYPTED_PASSWORD_SIZE);
  const passwordBytes = Buffer.from(password, 'ascii');
  passwordBytes.copy(buffer);

  const xorLength = Math.min(MAXIMUM_SALT_SIZE, passwordBytes.length);
  for (let i = 0; i < xorLength; i++) {
    buffer.writeUInt8(buffer.readUInt8(i) ^ salt.readUInt8(i), i);
  }

  const firstZero = buffer.indexOf(0);
  return buffer.subarray(0, Math.min(passwordBytes.length, firstZero === -1 ? passwordBytes.length : firstZero));
}

/** Encrypts a (plaintext, as stored in our user database) password the way a client would
 * for the given challenge type, so it can be compared byte-for-byte against what a real
 * client sends back in a _password_response_packet. */
export function encryptPassword(password: string, salt: Buffer, type: EncryptionType): Buffer {
  switch (type) {
    case EncryptionType.Plaintext:
      // encrypt_password() does `strcpy(result, password)`; passwords_match() then compares
      // strlen(password)+1 bytes, i.e. the password plus its NUL terminator.
      return Buffer.concat([Buffer.from(password, 'ascii'), Buffer.from([0])]);

    case EncryptionType.Md5: {
      const hex = createHash('md5').update(xorPasswordWithSalt(password, salt)).digest('hex');
      return Buffer.from(hex, 'ascii'); // 32 ascii hex chars, matches MD5_MAXIMUM_ENCRYPTED_PASSWORD_SIZE
    }

    case EncryptionType.Simple:
    default:
      throw new Error(
        `password encryption type ${type} (Simple) has no implementation`,
      );
  }
}

/** Ported from passwords_match(): re-encrypts the server's stored password with the same
 * salt/type and compares to what the client sent, using a length derived only from the
 * *stored* side (`size` in the original) - trailing bytes in the client's buffer beyond
 * that are ignored, exactly like the original's `memcmp(password_buffer,
 * encrypted_password, size)`.
 *
 * This is not optional fidelity: a real client's `_password_response_packet` body is a
 * fixed-size, zero-padded `EXTENDED_MAXIMUM_ENCRYPTED_PASSWORD_SIZE` (64-byte) buffer, not a
 * tightly-sized one - only this port's own test client happens to send exactly
 * `expected.length` bytes. An earlier version of this function required the lengths to
 * match exactly ("stricter, not more lenient"), which rejected every real client's
 * correctly-encrypted MD5 password because of its own trailing zero padding */
export function passwordsMatch(
  storedPassword: string,
  encryptedFromClient: Buffer,
  salt: Buffer,
  type: EncryptionType,
): boolean {
  const expected = encryptPassword(storedPassword, salt, type);
  return encryptedFromClient.length >= expected.length && expected.equals(encryptedFromClient.subarray(0, expected.length));
}
