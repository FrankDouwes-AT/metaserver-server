/**
 * Reassembles the byte stream from a TCP socket into discrete packets.
 *
 * The original C server buffers incoming bytes into a per-connection circular_queue and
 * pulls packets back out with get_next_packet_from_queue() (common/network_queues.c), which
 * peeks the header's length field and waits until that many bytes have arrived. Node's `net`
 * module already gives us a byte stream via 'data' events, so a plain growing Buffer stands
 * in for that circular queue.
 */

import { HEADER_SIZE, MAXIMUM_PACKET_LENGTH, PACKET_IDENTIFIER } from '../protocol/constants';
import { decodeHeader } from '../protocol/packets';
import type { RawPacket } from '../types';

export class PacketFramer {
  private buffer: Buffer = Buffer.alloc(0);

  /** `maxPacketLength` defaults to the userd/login-socket cap (MAXIMUM_PACKET_LENGTH); the
   * room socket uses its own smaller ROOM_MAXIMUM_PACKET_SIZE (see rooms/RoomConnection.ts). Either way, an oversized
   * packet ends the connection the same way
   * a bad identifier does - see the callers' framing-error handling. */
  constructor(private readonly maxPacketLength: number = MAXIMUM_PACKET_LENGTH) {}

  /** Bytes received but not yet returned as a packet - for traffic capture's framing-error
   * dump (trafficCapture.ts). */
  get buffered(): Buffer {
    return this.buffer;
  }

  /** Feeds newly-received bytes in and returns every complete packet now available. */
  push(chunk: Buffer): RawPacket[] {
    // Nothing buffered (the usual case): use the chunk as is, no copy.
    this.buffer = this.buffer.length === 0 ? chunk : Buffer.concat([this.buffer, chunk]);

    const packets: RawPacket[] = [];

    while (this.buffer.length >= HEADER_SIZE) {
      const header = decodeHeader(this.buffer.subarray(0, HEADER_SIZE));

      if (header.identifier !== PACKET_IDENTIFIER) {
        throw new Error(`bad packet identifier 0x${header.identifier.toString(16)}`);
      }
      if (header.length < HEADER_SIZE || header.length > this.maxPacketLength) {
        throw new Error(`packet length ${header.length} out of bounds`);
      }

      if (this.buffer.length < header.length) break; // rest of the packet hasn't arrived yet

      packets.push({ type: header.type, body: this.buffer.subarray(HEADER_SIZE, header.length) });
      this.buffer = this.buffer.subarray(header.length);
    }

    return packets;
  }
}
