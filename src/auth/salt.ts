/**
 * The original's get_random_salt (common/authentication.c) seeds libc's srand once with the current wall-clock second
 * and draws salt bytes from random - a weak, predictable, non-cryptographic PRNG. Since salt generation is a purely
 * server-internal detail (the client only ever sees the resulting bytes, never how they were produced), this port
 * deliberately deviates and uses a real CSPRNG instead.
 */

import { randomBytes, randomInt } from 'crypto';
import { MAXIMUM_SALT_SIZE } from './constants';

export function generateSalt(): Buffer {
  return randomBytes(MAXIMUM_SALT_SIZE);
}

/**
 * A salt for an account whose password is known (userd's challenge, after the login lookup): no salt byte equals the
 * password byte it is XORed with, so `password XOR salt` has no zero and xorPasswordWithSalt (auth/password.ts)
 * always hashes the whole password. That closes the truncation hole (`md5("")` accepted whenever `password[0] ==
 * salt[0]`, ~1 login in 256), and makes the original's stop-at-the-first-zero hashing and a full-length hash agree,
 * so a client doing either logs in. The client only XORs and hashes what it is sent, so it can't tell; a byte is
 * redrawn uniformly from the other 255 values.
 */
export function generateSaltFor(password: string): Buffer {
  const salt = generateSalt();
  const bytes = Buffer.from(password, 'ascii');
  for (let i = 0; i < Math.min(bytes.length, MAXIMUM_SALT_SIZE); i++) {
    if (salt[i] === bytes[i]) salt[i] = (bytes[i]! + 1 + randomInt(255)) & 0xff;
  }
  return salt;
}
