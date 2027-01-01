/**
 * Account bans, after users_new/main.c: handle_lock_account_packet (`:1963-1975`),
 * handle_unlock_account_packet (`:2013-2015`) and the auto-unban in handle_login_packet
 * (`:1095-1104`). Shared by the binary web-admin protocol (server/WebAdminServer.ts), the
 * HTML admin UI (webadmin/httpAdminServer.ts) and the login path (server/UserServer.ts).
 * These only change the record; callers persist it.
 */

import type { PlayerRecord } from '../types';

/** The original's `NONE` in the `long` banned_time/ban_duration fields. */
const BAN_FIELD_NONE = -1;

/** What a room tells a player it removes because their account was just locked. */
export const ACCOUNT_LOCKED_MESSAGE = 'Your account has been locked.';

export const INVALID_BAN_DURATION = 'invalid ban duration';

/** lock_account: returns the original's failure string for a duration of 0 or less (or a
 * non-number, which the HTML form can send), else bans and returns null. */
export function lockPlayer(player: PlayerRecord, banDurationSeconds: number, nowSeconds = Math.floor(Date.now() / 1000)): string | null {
  if (!Number.isInteger(banDurationSeconds) || banDurationSeconds <= 0) return INVALID_BAN_DURATION;
  player.isBanned = true;
  player.bannedTime = nowSeconds;
  player.banDuration = banDurationSeconds;
  player.timesBanned += 1;
  return null;
}

/** Longest ban the 32-bit duration field holds (~68 years): a closed account never expires. */
export const CLOSED_ACCOUNT_BAN_SECONDS = 2147483647;

/** A ban that never expires (the web's "close my account"). Only changes the record. */
export function banForever(player: PlayerRecord, nowSeconds = Math.floor(Date.now() / 1000)): void {
  player.isBanned = true;
  player.bannedTime = nowSeconds;
  player.banDuration = CLOSED_ACCOUNT_BAN_SECONDS;
}

/** unlock_account resets both fields to 0. */
export function unlockPlayer(player: PlayerRecord): void {
  player.isBanned = false;
  player.bannedTime = 0;
  player.banDuration = 0;
}

/** The original's test, `(now - banned_time) > ban_duration`, with no guard for a duration of
 * 0 or less: lock_account never stores one, so a legacy one just expires at the next login. */
export function banHasExpired(player: PlayerRecord, nowSeconds = Math.floor(Date.now() / 1000)): boolean {
  return nowSeconds - player.bannedTime > player.banDuration;
}

/** The login-time auto-unban resets both fields to NONE, unlike unlock_account's 0. */
export function liftExpiredBan(player: PlayerRecord): void {
  player.isBanned = false;
  player.bannedTime = BAN_FIELD_NONE;
  player.banDuration = BAN_FIELD_NONE;
}
