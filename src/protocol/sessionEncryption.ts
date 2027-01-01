/**
 * Port of common/DiffieHellman.cpp + common/encodePackets.cpp's "_MYTHDEV" session-key handshake and packet
 * obfuscation. Not `NO_ENCRYPTION`-guarded on the client side (unlike this port's server default assumed in) - real
 * Myth II clients send `_session_key_packet` unprompted and stall waiting for the server's reply, then scramble every
 * packet body after that using this XOR scheme. See userd's `handle_session_key_packet`/`decrypt_data`/`encrypt_data`
 * (users_new/main.c) and the identical logic in room_new/server_code.c for the client<->room socket.
 *
 * The DH exchange runs as 4 independent 15-bit keypairs (nPrime < 32768) packed into the
 * 8-byte public/private/session "keys" as four little-endian uint16s - this isn't a single
 * wider DH exchange, it's exactly four small ones, per encodePackets.cpp's getPublicKey/
 * getSessionKey loops.
 */

import { randomInt } from 'crypto';
import {
  SESSION_KEY_CHECK_1,
  SESSION_KEY_CHECK_2,
  SESSION_KEY_DH_GENERATOR,
  SESSION_KEY_DH_PRIME,
  SESSION_KEY_NUM_ROUNDS,
  SESSION_KEY_SIZE,
} from './constants';
import type { DhKeyPair } from '../types';

/** base^exponent mod modulus by square-and-multiply (~15 steps for a 15-bit exponent; was a
 * loop of `exponent` multiplications). The modulus is below 2^16, so every product stays below 2^32: exact in a double. */
export function powerMod(base: number, exponent: number, modulus: number): number {
  let result = 1 % modulus;
  let square = base % modulus;
  for (let rest = exponent; rest > 0; rest = Math.floor(rest / 2)) {
    if (rest % 2 === 1) result = (result * square) % modulus;
    square = (square * square) % modulus;
  }
  return result;
}

export function generateDhKeyPair(): DhKeyPair {
  const publicKey = Buffer.alloc(SESSION_KEY_SIZE);
  const privateKey = Buffer.alloc(SESSION_KEY_SIZE);
  for (let slot = 0; slot < SESSION_KEY_SIZE / 2; slot++) {
    const priv = randomInt(SESSION_KEY_DH_PRIME - 1);
    const pub = powerMod(SESSION_KEY_DH_GENERATOR, priv, SESSION_KEY_DH_PRIME);
    privateKey.writeUInt16LE(priv, slot * 2);
    publicKey.writeUInt16LE(pub, slot * 2);
  }
  return { publicKey, privateKey };
}

/** Combine our private key halves with the peer's public key halves into the shared session key. */
export function deriveSessionKey(myPrivateKey: Buffer, theirPublicKey: Buffer): Buffer {
  const sessionKey = Buffer.alloc(SESSION_KEY_SIZE);
  for (let slot = 0; slot < SESSION_KEY_SIZE / 2; slot++) {
    const priv = myPrivateKey.readUInt16LE(slot * 2);
    const theirPub = theirPublicKey.readUInt16LE(slot * 2);
    sessionKey.writeUInt16LE(powerMod(theirPub, priv, SESSION_KEY_DH_PRIME), slot * 2);
  }
  return sessionKey;
}

function xorAt(buf: Buffer, index: number, value: number): void {
  buf.writeUInt8(buf.readUInt8(index) ^ value, index);
}

function xorScramble(buf: Buffer, sessionKey: Buffer): void {
  const size = buf.length;
  for (let iteration = SESSION_KEY_NUM_ROUNDS - 1; iteration >= 0; iteration--) {
    for (let i = 0; i < size; i++) {
      xorAt(buf, i, buf.readUInt8((i + 1 + iteration) % size));
      xorAt(buf, (i + 2) % size, buf.readUInt8(i));
    }
    for (let i = size - 1; i >= 0; i--) {
      xorAt(buf, i, buf.readUInt8((i + size - 1 - iteration) % size));
      xorAt(buf, (i + size - 1 - 2) % size, buf.readUInt8(i));
    }
  }
  for (let i = 0; i < size; i++) {
    xorAt(buf, i, sessionKey.readUInt8(i % SESSION_KEY_SIZE));
  }
}

function xorUnscramble(buf: Buffer, sessionKey: Buffer): void {
  const size = buf.length;
  for (let i = 0; i < size; i++) {
    xorAt(buf, i, sessionKey.readUInt8(i % SESSION_KEY_SIZE));
  }
  for (let iteration = 0; iteration < SESSION_KEY_NUM_ROUNDS; iteration++) {
    for (let i = 0; i < size; i++) {
      xorAt(buf, (i + size - 1 - 2) % size, buf.readUInt8(i));
      xorAt(buf, i, buf.readUInt8((i + size - 1 - iteration) % size));
    }
    for (let i = size - 1; i >= 0; i--) {
      xorAt(buf, (i + 2) % size, buf.readUInt8(i));
      xorAt(buf, i, buf.readUInt8((i + 1 + iteration) % size));
    }
  }
}

/** Wraps `data` with random salt + checksum bytes, then XOR-scrambles the whole thing. */
export function encodeSessionPayload(data: Buffer, sessionKey: Buffer): Buffer {
  const buf = Buffer.concat([
    Buffer.alloc(4),
    SESSION_KEY_CHECK_1,
    data,
    SESSION_KEY_CHECK_2,
    Buffer.alloc(4),
  ]);
  buf.writeUInt32LE(randomInt(0x100000000), 0);
  buf.writeUInt32LE(randomInt(0x100000000), buf.length - 4);
  xorScramble(buf, sessionKey);
  return buf;
}

/** Reverses encodeSessionPayload(), or returns null if the checksum bytes don't match. */
export function decodeSessionPayload(data: Buffer, sessionKey: Buffer): Buffer | null {
  const buf = Buffer.from(data);
  xorUnscramble(buf, sessionKey);

  const size = buf.length;
  const check1Start = 4;
  const check2Start = size - SESSION_KEY_CHECK_2.length - 4;
  if (
    !buf.subarray(check1Start, check1Start + SESSION_KEY_CHECK_1.length).equals(SESSION_KEY_CHECK_1) ||
    !buf.subarray(check2Start, check2Start + SESSION_KEY_CHECK_2.length).equals(SESSION_KEY_CHECK_2)
  ) {
    return null;
  }

  return buf.subarray(check1Start + SESSION_KEY_CHECK_1.length, check2Start);
}
