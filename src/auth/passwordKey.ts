/**
 * Finds the key auth/secretBox.ts encrypts stored passwords with, in this order:
 *   1. PASSWORD_ENCRYPTION_KEY: 32 bytes as 64 hex characters or base64.
 *   2. PASSWORD_KEY_FILE: a file holding the same.
 *   3. Neither: <dataDir>/password.key, created (mode 0600) when missing. index.ts warns about
 *      this case, since a backup of the data directory then holds both the key and the database.
 * A malformed key throws, which stops startup.
 */

import { createHash, randomBytes } from 'crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'fs';
import { join } from 'path';
import type { LoadedPasswordKey, PasswordKey } from '../types';

export const PASSWORD_KEY_SIZE = 32;
export const DEFAULT_PASSWORD_KEY_FILE = 'password.key';

export function passwordKeyFromBytes(bytes: Buffer): PasswordKey {
  if (bytes.length !== PASSWORD_KEY_SIZE) throw new Error(`a password key must be ${PASSWORD_KEY_SIZE} bytes, got ${bytes.length}`);
  return { id: createHash('sha256').update(bytes).digest('hex').slice(0, 8), bytes };
}

/** Parses 64 hex characters or base64 of 32 bytes; throws on anything else. */
export function parsePasswordKey(text: string, source: string): PasswordKey {
  const trimmed = text.trim();
  if (/^[0-9a-fA-F]{64}$/.test(trimmed)) return passwordKeyFromBytes(Buffer.from(trimmed, 'hex'));
  if (/^[A-Za-z0-9+/]+={0,2}$/.test(trimmed)) {
    const bytes = Buffer.from(trimmed, 'base64');
    if (bytes.length === PASSWORD_KEY_SIZE) return passwordKeyFromBytes(bytes);
  }
  throw new Error(`${source} must be ${PASSWORD_KEY_SIZE} bytes as 64 hex characters or base64 (generate one with: npm run password-key:generate)`);
}

/** A fresh random key, base64-encoded. */
export function generatePasswordKeyText(): string {
  return randomBytes(PASSWORD_KEY_SIZE).toString('base64');
}

/** The configured key, the same way loadPasswordKey looks, but never creates one: undefined when there is none. */
export function findPasswordKey(env: NodeJS.ProcessEnv, dataDir: string): LoadedPasswordKey | undefined {
  if (env.PASSWORD_ENCRYPTION_KEY) {
    return { key: parsePasswordKey(env.PASSWORD_ENCRYPTION_KEY, 'PASSWORD_ENCRYPTION_KEY'), source: 'env' };
  }
  if (env.PASSWORD_KEY_FILE) {
    const file = env.PASSWORD_KEY_FILE;
    return { key: parsePasswordKey(readFileSync(file, 'utf8'), `PASSWORD_KEY_FILE (${file})`), source: 'file', file };
  }
  const file = join(dataDir, DEFAULT_PASSWORD_KEY_FILE);
  if (existsSync(file)) {
    return { key: parsePasswordKey(readFileSync(file, 'utf8'), file), source: 'file', file };
  }
  return undefined;
}

export function loadPasswordKey(env: NodeJS.ProcessEnv, dataDir: string): LoadedPasswordKey {
  const found = findPasswordKey(env, dataDir);
  if (found) return found;
  const file = join(dataDir, DEFAULT_PASSWORD_KEY_FILE);
  mkdirSync(dataDir, { recursive: true });
  const text = generatePasswordKeyText();
  writeFileSync(file, `${text}\n`, { mode: 0o600, flag: 'wx' });
  return { key: parsePasswordKey(text, file), source: 'generated', file };
}
