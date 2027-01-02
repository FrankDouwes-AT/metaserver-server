/**
 * The per-server secret that authentication tokens are signed with (auth/token.ts). Found, in order:
 *   1. AUTH_TOKEN_SECRET: 32 bytes as 64 hex characters or base64.
 *   2. AUTH_TOKEN_SECRET_FILE: a file holding the same.
 *   3. Neither: <dataDir>/auth-token.key, created (mode 0600) when missing.
 *
 * userd (which signs) and every room (which verifies) must use the same secret. They run in one process and are handed
 * it from metaserver.ts, so in practice there is one secret per server. Persisting it means tokens issued before a
 * restart still verify afterwards (they live ~2 days), so a `tsx watch` restart or a deploy doesn't kick everyone out
 * of room joins; it also lets a future split-process deployment share it via the file. A malformed secret throws,
 * which stops startup. The secret only signs short-lived tokens - it is not the password-encryption key - but a backup
 * of the data directory still holds it alongside the database, so prefer the env var in production.
 */

import { randomBytes } from 'crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'fs';
import { join } from 'path';
import type { LoadedTokenSecret } from '../types';

export const TOKEN_SECRET_SIZE = 32;
export const DEFAULT_TOKEN_SECRET_FILE = 'auth-token.key';

/** Parses 64 hex characters or base64 of 32 bytes; throws on anything else. */
export function parseTokenSecret(text: string, source: string): Buffer {
  const trimmed = text.trim();
  if (/^[0-9a-fA-F]{64}$/.test(trimmed)) return Buffer.from(trimmed, 'hex');
  if (/^[A-Za-z0-9+/]+={0,2}$/.test(trimmed)) {
    const bytes = Buffer.from(trimmed, 'base64');
    if (bytes.length === TOKEN_SECRET_SIZE) return bytes;
  }
  throw new Error(`${source} must be ${TOKEN_SECRET_SIZE} bytes as 64 hex characters or base64`);
}

/** A fresh random secret, base64-encoded. */
export function generateTokenSecretText(): string {
  return randomBytes(TOKEN_SECRET_SIZE).toString('base64');
}

export function loadTokenSecret(env: NodeJS.ProcessEnv, dataDir: string): LoadedTokenSecret {
  if (env.AUTH_TOKEN_SECRET) {
    return { secret: parseTokenSecret(env.AUTH_TOKEN_SECRET, 'AUTH_TOKEN_SECRET'), source: 'env' };
  }
  if (env.AUTH_TOKEN_SECRET_FILE) {
    const file = env.AUTH_TOKEN_SECRET_FILE;
    return { secret: parseTokenSecret(readFileSync(file, 'utf8'), `AUTH_TOKEN_SECRET_FILE (${file})`), source: 'file', file };
  }
  const file = join(dataDir, DEFAULT_TOKEN_SECRET_FILE);
  if (existsSync(file)) {
    return { secret: parseTokenSecret(readFileSync(file, 'utf8'), file), source: 'file', file };
  }
  mkdirSync(dataDir, { recursive: true });
  const text = generateTokenSecretText();
  writeFileSync(file, `${text}\n`, { mode: 0o600, flag: 'wx' });
  return { secret: parseTokenSecret(text, file), source: 'generated', file };
}
