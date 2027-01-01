/** The cap on bytes waiting unsent in a client's socket (protocol/constants.ts MAXIMUM_OUTGOING_BYTES). */

import type { Socket } from 'net';

/** Writes `packet`; when the socket's unsent bytes then pass `limit`, logs and destroys it (the original's queue overflow).
 * Returns false when it did. */
export function writeWithinCap(socket: Socket, packet: Buffer, limit: number, label: string): boolean {
  socket.write(packet);
  if (socket.writableLength <= limit) return true;
  console.error(`[${label}] ${socket.writableLength} bytes waiting unsent (limit ${limit}), the client stopped reading: disconnecting`);
  socket.destroy();
  return false;
}
