/**
 * Same job as net/packetFramer.ts, but for the 4-byte `{ type; length }` header (see
 * protocol/shortHeader.ts) shared by the room-link and web-admin protocols, instead of the
 * client protocol's 8-byte header with the 0xDEAD identifier.
 */

import { decodeShortHeader, SHORT_HEADER_SIZE } from '../protocol/shortHeader';
import type { RawPacket } from '../types';

// There's no MAXIMUM_PACKET_LENGTH equivalent documented for these protocols in the
// original; reuse the client protocol's bound as a sane sanity limit against a corrupt length.
const MAXIMUM_SHORT_PACKET_LENGTH = 32767;

export class ShortHeaderFramer {
  private buffer: Buffer = Buffer.alloc(0);

  push(chunk: Buffer): RawPacket[] {
    // Nothing buffered (the usual case): use the chunk as is, no copy.
    this.buffer = this.buffer.length === 0 ? chunk : Buffer.concat([this.buffer, chunk]);

    const packets: RawPacket[] = [];

    while (this.buffer.length >= SHORT_HEADER_SIZE) {
      const header = decodeShortHeader(this.buffer.subarray(0, SHORT_HEADER_SIZE));

      if (header.length < SHORT_HEADER_SIZE || header.length > MAXIMUM_SHORT_PACKET_LENGTH) {
        throw new Error(`packet length ${header.length} out of bounds`);
      }

      if (this.buffer.length < header.length) break;

      packets.push({ type: header.type, body: this.buffer.subarray(SHORT_HEADER_SIZE, header.length) });
      this.buffer = this.buffer.subarray(header.length);
    }

    return packets;
  }
}
