/**
 * Encryption at rest for stored passwords (players.password, orders.*_password). Purely internal: the stores encrypt
 * on write and decrypt on read, so every record in memory - and so everything on the wire - still carries the
 * plaintext. Not a hash, because the MD5 login challenge needs the plaintext on every login.
 *
 * Stored format: `v1:<keyId>:<base64(iv ‖ tag ‖ ciphertext)>`, AES-256-GCM with a random
 * 12-byte IV per write. The AAD names the table, column and row (`players.password:42`), so a
 * ciphertext copied into another row or column doesn't decrypt.
 */

import { createCipheriv, createDecipheriv, randomBytes } from 'crypto';
import type { PasswordKey } from '../types';

const VERSION = 'v1';
const CIPHER = 'aes-256-gcm';
const IV_SIZE = 12;
const TAG_SIZE = 16;

/** The AAD every stored secret is bound to. */
export function secretAad(table: string, column: string, rowId: number): string {
  return `${table}.${column}:${rowId}`;
}

export function encryptSecret(plain: string, key: PasswordKey, aad: string): string {
  const iv = randomBytes(IV_SIZE);
  const cipher = createCipheriv(CIPHER, key.bytes, iv, { authTagLength: TAG_SIZE });
  cipher.setAAD(Buffer.from(aad, 'utf8'));
  const ciphertext = Buffer.concat([cipher.update(plain, 'utf8'), cipher.final()]);
  return `${VERSION}:${key.id}:${Buffer.concat([iv, cipher.getAuthTag(), ciphertext]).toString('base64')}`;
}

/** What a store writes: the ciphertext, or the plaintext itself with encryption off (no key). */
export function sealSecret(plain: string, key: PasswordKey | null, aad: string): string {
  return key ? encryptSecret(plain, key, aad) : plain;
}

/** The inverse of sealSecret(). */
export function openSecret(stored: string, key: PasswordKey | null, aad: string): string {
  return key ? decryptSecret(stored, key, aad) : stored;
}

/** Throws on a malformed value, a different key, a different AAD, or any tampering. */
export function decryptSecret(stored: string, key: PasswordKey, aad: string): string {
  const [version, keyId, payload, ...rest] = stored.split(':');
  if (version !== VERSION || payload === undefined || rest.length > 0) {
    throw new Error(`not an encrypted secret (${aad})`);
  }
  if (keyId !== key.id) {
    throw new Error(`${aad} is encrypted with password key ${keyId}, but the configured key is ${key.id}`);
  }
  const bytes = Buffer.from(payload, 'base64');
  if (bytes.length < IV_SIZE + TAG_SIZE) throw new Error(`encrypted secret too short (${aad})`);
  const decipher = createDecipheriv(CIPHER, key.bytes, bytes.subarray(0, IV_SIZE), { authTagLength: TAG_SIZE });
  decipher.setAAD(Buffer.from(aad, 'utf8'));
  decipher.setAuthTag(bytes.subarray(IV_SIZE, IV_SIZE + TAG_SIZE));
  try {
    return Buffer.concat([decipher.update(bytes.subarray(IV_SIZE + TAG_SIZE)), decipher.final()]).toString('utf8');
  } catch {
    throw new Error(`encrypted secret failed authentication (${aad}): tampered, or the wrong key`);
  }
}
