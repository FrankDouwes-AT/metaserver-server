/**
 * A minimal, promise-based client for the 8-byte-header client protocol (used by both the
 * userd login socket and every room's player socket and
 *. Deliberately independent of src/client/testClient.ts, which is
 * an interactive REPL, not a reusable library - this is what test/functional/*.test.ts
 * build on to script full login/room/chat sequences without arbitrary sleeps.
 */

import { connect, Socket } from 'net';
import { PacketFramer } from '../../src/net/packetFramer';
import { buildPacket } from '../../src/protocol/packets';
import { PacketType } from '../../src/types';
import type { RawPacket } from '../../src/types';
import { DEFAULT_WAIT_TIMEOUT_MS } from './testHarness';

export class ProtocolClient {
  private readonly framer = new PacketFramer();
  private readonly queue: RawPacket[] = [];
  private readonly waiters: { types: Set<PacketType>; resolve: (p: RawPacket) => void }[] = [];
  closed = false;

  private constructor(private readonly socket: Socket) {
    socket.on('data', (chunk: Buffer) => {
      for (const packet of this.framer.push(chunk)) this.deliver(packet);
    });
    socket.on('close', () => {
      this.closed = true;
    });
  }

  static connect(port: number, host = '127.0.0.1'): Promise<ProtocolClient> {
    return new Promise((resolve, reject) => {
      const socket = connect(port, host);
      socket.once('connect', () => resolve(new ProtocolClient(socket)));
      socket.once('error', reject);
    });
  }

  private deliver(packet: RawPacket): void {
    const waiterIndex = this.waiters.findIndex((w) => w.types.has(packet.type));
    if (waiterIndex !== -1) {
      const waiter = this.waiters.splice(waiterIndex, 1)[0]!;
      waiter.resolve(packet);
    } else {
      this.queue.push(packet);
    }
  }

  send(type: PacketType, body?: Buffer): void {
    this.socket.write(buildPacket(type, body));
  }

  /** Resolves with the next packet of one of `types` - checking already-buffered packets
   * first, then waiting for a new one. Rejects if none arrives within `timeoutMs`. */
  waitFor(types: PacketType | PacketType[], timeoutMs = DEFAULT_WAIT_TIMEOUT_MS): Promise<RawPacket> {
    const typeSet = new Set(Array.isArray(types) ? types : [types]);

    const bufferedIndex = this.queue.findIndex((p) => typeSet.has(p.type));
    if (bufferedIndex !== -1) {
      const packet = this.queue.splice(bufferedIndex, 1)[0]!;
      return Promise.resolve(packet);
    }

    return new Promise((resolve, reject) => {
      // The timeout must remove this exact object from `waiters` - a stale waiter left behind
      // would silently consume the next matching packet meant for a later waitFor().
      const waiter = {
        types: typeSet,
        resolve: (p: RawPacket) => {
          clearTimeout(timer);
          resolve(p);
        },
      };
      const timer = setTimeout(() => {
        const index = this.waiters.indexOf(waiter);
        if (index !== -1) this.waiters.splice(index, 1);
        reject(new Error(`timed out waiting for packet type(s) [${[...typeSet].join(', ')}]`));
      }, timeoutMs);

      this.waiters.push(waiter);
    });
  }

  /** How many already-received packets of `types` are sitting unconsumed. Only meaningful
   * after a barrier: a reply the server sent after whatever should (not) have arrived, on
   * this same ordered socket. */
  queued(types: PacketType | PacketType[]): number {
    const typeSet = new Set(Array.isArray(types) ? types : [types]);
    return this.queue.filter((p) => typeSet.has(p.type)).length;
  }

  /** Drops already-received packets of `types` for which `matches(packet)` holds (all of them
   * without it), so a waitFor() later doesn't pick up one meant for another test step. Same
   * barrier caveat as queued(). */
  discardQueued(types: PacketType | PacketType[], matches: (packet: RawPacket) => boolean = () => true): void {
    const typeSet = new Set(Array.isArray(types) ? types : [types]);
    for (let i = this.queue.length - 1; i >= 0; i--) {
      if (typeSet.has(this.queue[i]!.type) && matches(this.queue[i]!)) this.queue.splice(i, 1);
    }
  }

  end(): void {
    this.socket.end();
  }

  destroy(): void {
    this.socket.destroy();
  }
}
