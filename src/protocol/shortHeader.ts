/**
 * The 4-byte `{ short type; short length; }` header (common/room_packets.h's
 * room_packet_header) - shared verbatim by three unrelated protocols in the original: the
 * room-link protocol (userd <-> roomd), the game-search protocol, and the web-admin
 * protocol (webd_new <-> userd). This port implements the first and third; both build on
 * this shared codec/framer rather than duplicating it, matching how the original genuinely
 * reuses one struct for all of them.
 */

import { PacketReader, PacketWriter } from './binary';
import type { RoomLinkHeader } from '../types';

export const SHORT_HEADER_SIZE = 4;

export function encodeShortHeader(type: number, bodyLength: number): Buffer {
  return new PacketWriter().writeInt16(type).writeInt16(SHORT_HEADER_SIZE + bodyLength).toBuffer();
}

export function decodeShortHeader(buffer: Buffer): RoomLinkHeader {
  const r = new PacketReader(buffer);
  return { type: r.readInt16(), length: r.readInt16() };
}

export function buildShortPacket(type: number, body: Buffer = Buffer.alloc(0)): Buffer {
  return Buffer.concat([encodeShortHeader(type, body.length), body]);
}
