/**
 * Constants from common/authentication.h.
 */

import type { LoginPolicy } from '../types';

export const MAXIMUM_SALT_SIZE = 16;
export const MAXIMUM_ENCRYPTED_PASSWORD_SIZE = MAXIMUM_SALT_SIZE; // 16, plaintext/simple path
export const MD5_MAXIMUM_ENCRYPTED_PASSWORD_SIZE = 32; // hex chars, no NUL
export const EXTENDED_MAXIMUM_ENCRYPTED_PASSWORD_SIZE = 64;

export const TIME_IN_SECONDS = 60;
export const TIME_IN_MINUTES = TIME_IN_SECONDS * 60;
export const TIME_IN_HOURS = TIME_IN_MINUTES * 60;
export const TIME_IN_DAYS = 24 * TIME_IN_HOURS;

export const AUTHENTICATION_EXPIRATION_TIME = 2 * TIME_IN_DAYS;

export const NUMBER_OF_ENCRYPTION_TYPES = 3; // Plaintext, Simple, Md5 (ENABLE_MD5_SUPPORT build)

// MAXIMUM_BAD_LOGIN_ATTEMPTS from users_new/main.c - one failed password attempt disconnects.
export const MAXIMUM_BAD_LOGIN_ATTEMPTS = 1;

// Not in the original - see auth/loginThrottle.ts. A login name or source IP with this many failures in the
// window is rejected without the password even being checked.
export const LOGIN_THROTTLE_MAX_ATTEMPTS = 5;
export const LOGIN_THROTTLE_WINDOW_MS = 10 * 60_000;

/** Not in the original, which stores passwords in plaintext: encrypt stored player and order
 * passwords at rest (auth/secretBox.ts, db/secretsAtRest.ts). Never changes the wire. `false`
 * stores plaintext, like the original, and needs no key; it refuses to open a database that
 * is already encrypted. */
export const PASSWORD_ENCRYPTION_ENABLED = true;

/** Not in the original: the defaults for types.ts's LoginPolicy. */
export const DEFAULT_LOGIN_POLICY: LoginPolicy = { loginsClosed: false, allowGuests: true };
