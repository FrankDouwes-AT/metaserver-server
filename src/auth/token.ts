/**
 * The 32-byte authentication_token handed to a client on successful login
 * (_user_successful_login_packet) and presented back to roomd on room login
 * (_room_login_packet). Ported from generate_authentication_token() / authenticate_token()
 * in common/authentication.c -
 *
 * The original packs three native `long`s (client IP, expiration time, user id) into the
 * token's first 12 bytes in the *host's own* byte order, and never runs them through
 * byteswap_packet - so the token is only ever meaningful to a process using the same byte
 * order that generated it (or, more precisely, to the very server that issued it). Since
 * roomd and userd share the same authentication.c in the original, and in this port share
 * the same code too, this is a self-consistent, non-portable-by-design format we're free to
 * pick our own layout for. We keep the same field order as the original (ip, expiry,
 * user id) for readability, but write them big-endian like every other field in this port,
 * use byte 12 for TOKEN_FLAG_* bits (demo client, staff), byte 13 for the game and bytes 14-17 for the client's
 * applicationVersion (re-checked by the room).
 *
 * DEVIATION (hardening, not in the original): the original is NOT cryptographically authenticated (no HMAC/secret) -
 * authenticate_token() just decodes the fields and trusts them, so anyone who can reach a room port can hand it a
 * token naming ANY user id (and the staff/all-rooms flags) and be admitted as that account, no password. That is fine
 * on the trusted LAN the original assumed, but play-myth.online exposes room ports to the internet. So this port signs
 * the security-relevant fields (bytes 0-13: ip, expiry, user id, flags, game) with HMAC-SHA256 keyed by a per-server
 * secret (auth/tokenSecret.ts), and writes the first TOKEN_MAC_SIZE bytes of the tag into the previously-unused bytes
 * 18-31. authenticateToken() recomputes the tag and rejects any token whose tag doesn't match, in constant time. The
 * token is opaque to the client (it only stores and echoes the 32 bytes back to a room - the byte-swap table stops
 * before the token field), so this is invisible on the wire. The applicationVersion (bytes 14-17) stays OUTSIDE the
 * MAC on purpose: userd stamps it AFTER the token is signed (withApplicationVersion, from the version packet), and it
 * is a client-compatibility gate the room re-checks against the current minimum, not a privilege - and a forged
 * version is moot anyway, since a token with no valid tag is rejected outright.
 */

import { createHmac, timingSafeEqual } from 'crypto';
import { GAME_NAMES, MAXIMUM_HANDOFF_TOKEN_SIZE, TOKEN_FLAG_DEMO } from '../protocol/constants';
import type { AuthenticationTokenPayload, GameName } from '../types';

const TOKEN_FLAGS_OFFSET = 12;
/** Byte 13: the game the login was made with, as its index in GAME_NAMES + 1 (0 = not recorded,
 * read as MYTH2). */
const TOKEN_GAME_OFFSET = 13;
/** Bytes 14-17: the client's version_control applicationVersion (int32 BE), so a room can hold it against the
 * current minimum. 0 = not recorded (a token from before). */
const TOKEN_VERSION_OFFSET = 14;
const TOKEN_FIELDS_END = 18;
/** Bytes 18-31: HMAC-SHA256(secret, bytes 0-13) truncated to 14 bytes. Zero on a guest token (and on any
 * pre-hardening token), which authenticateToken() never sees - guests take the isGuestToken() path instead. */
const TOKEN_MAC_OFFSET = TOKEN_FIELDS_END;
const TOKEN_MAC_SIZE = MAXIMUM_HANDOFF_TOKEN_SIZE - TOKEN_FIELDS_END; // 14

/** The tag over a token's security-relevant fields (bytes 0-13: ip, expiry, user id, flags, game), keyed by the
 * per-server secret. The applicationVersion (bytes 14-17) and the tag region itself (18-31) are excluded. */
function tokenMac(token: Buffer, tokenSecret: Buffer): Buffer {
  return createHmac('sha256', tokenSecret).update(token.subarray(0, TOKEN_VERSION_OFFSET)).digest().subarray(0, TOKEN_MAC_SIZE);
}

/** get_guest_user_token() / global_guest_token: the all-zero 32-byte token, a guest of no recorded game (MYTH2). */
export const GUEST_TOKEN: Buffer = Buffer.alloc(MAXIMUM_HANDOFF_TOKEN_SIZE);

function gameByte(game: GameName): number {
  return GAME_NAMES.indexOf(game) + 1;
}

/** The game a token's byte 13 names; MYTH2 for 0 (an old or hand-made token) and for anything unknown. */
export function tokenGame(token: Buffer): GameName {
  return GAME_NAMES[token[TOKEN_GAME_OFFSET]! - 1] ?? 'MYTH2';
}

/** The applicationVersion a token carries (bytes 14-17); 0 when it wasn't recorded. */
export function tokenApplicationVersion(token: Buffer): number {
  return token.length >= TOKEN_FIELDS_END ? token.readInt32BE(TOKEN_VERSION_OFFSET) : 0;
}

/** A copy of `token` carrying `applicationVersion`: userd learns it from the version packet, after the token is made. */
export function withApplicationVersion(token: Buffer, applicationVersion: number): Buffer {
  const copy = Buffer.from(token);
  copy.writeInt32BE(applicationVersion, TOKEN_VERSION_OFFSET);
  return copy;
}

/** The guest token of a client running `game`, a demo client's with the demo flag in byte 12 (rooms/demoRooms.ts):
 * all zero except the flags and game bytes (and the version, once userd has it). */
export function guestToken(game: GameName, isDemo = false): Buffer {
  const token = Buffer.alloc(MAXIMUM_HANDOFF_TOKEN_SIZE);
  token[TOKEN_FLAGS_OFFSET] = isDemo ? TOKEN_FLAG_DEMO : 0;
  token[TOKEN_GAME_OFFSET] = gameByte(game);
  return token;
}

/** guest_token(): a guest's token has no ip, expiry or user id (bytes 0-11) and nothing after the
 * flags, game and version bytes; those vary with the client. */
export function isGuestToken(token: Buffer): boolean {
  return token.length === MAXIMUM_HANDOFF_TOKEN_SIZE && token.subarray(0, TOKEN_FLAGS_OFFSET).every((b) => b === 0) && token.subarray(TOKEN_FIELDS_END).every((b) => b === 0);
}

export function isDemoGuestToken(token: Buffer): boolean {
  return isGuestToken(token) && (token[TOKEN_FLAGS_OFFSET]! & TOKEN_FLAG_DEMO) !== 0;
}

/** `flags`: TOKEN_FLAG_* bits, written to byte 12 (0 = none, which is what the old zero padding meant); `game` to byte
 * 13. Signed with `tokenSecret` (bytes 18-31); see the file header. */
export function generateAuthenticationToken(hostAddress: number, userId: number, expirationTime: number, tokenSecret: Buffer, flags = 0, game: GameName = 'MYTH2'): Buffer {
  const token = Buffer.alloc(MAXIMUM_HANDOFF_TOKEN_SIZE);
  token.writeUInt32BE(hostAddress, 0); // ipv4ToInt's range is unsigned - 128.0.0.0 and up overflow an int32
  token.writeInt32BE(expirationTime, 4);
  token.writeInt32BE(userId, 8);
  token[TOKEN_FLAGS_OFFSET] = flags;
  token[TOKEN_GAME_OFFSET] = gameByte(game);
  tokenMac(token, tokenSecret).copy(token, TOKEN_MAC_OFFSET);
  return token;
}

/** authenticate_token(): decodes and validates a token against the presenting connection's
 * host address and the current time. Returns null on any failure (bad signature, wrong host, expired, or a
 * non-positive user id). The signature check (DEVIATION - see the file header) is what makes the user id and flags
 * trustworthy: without it a client could name any account. Guests never reach here (isGuestToken() first). */
export function authenticateToken(hostAddress: number, currentTime: number, token: Buffer, tokenSecret: Buffer): AuthenticationTokenPayload | null {
  if (token.length !== MAXIMUM_HANDOFF_TOKEN_SIZE) return null;

  const presentedMac = token.subarray(TOKEN_MAC_OFFSET);
  if (!timingSafeEqual(presentedMac, tokenMac(token, tokenSecret))) return null;

  const payload: AuthenticationTokenPayload = {
    hostAddress: token.readUInt32BE(0), // must match the unsigned conn.host it's compared against below
    expirationTime: token.readInt32BE(4),
    userId: token.readInt32BE(8),
    flags: token[TOKEN_FLAGS_OFFSET]!,
    game: tokenGame(token),
    applicationVersion: tokenApplicationVersion(token),
  };

  if (payload.hostAddress !== hostAddress) return null;
  if (currentTime > payload.expirationTime) return null;
  if (payload.userId <= 0) return null;

  return payload;
}
