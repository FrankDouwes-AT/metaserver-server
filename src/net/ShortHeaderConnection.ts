/**
 * Thin per-socket wrapper shared by the room-link and web-admin listeners (both use the
 * 4-byte short header - see protocol/shortHeader.ts). Unlike server/ClientConnection.ts
 * (which knows the client PacketType enum and logs type names), callers here already build
 * complete wire buffers with buildRoomLinkPacket()/buildWebResponse() and just hand them to
 * send(), since the two protocols don't share a packet-type enum to log by name.
 */

import type { Socket } from 'net';
import { ShortHeaderFramer } from './shortHeaderFramer';
import { SHORT_HEADER_SIZE } from '../protocol/shortHeader';
import { hostAddressToInt } from './ipv4';
import { openTrafficCapture } from '../trafficCapture';
import type { TrafficCaptureLog } from '../trafficCapture';
import type { RawPacket, TrafficCaptureKind } from '../types';

let nextConnectionId = 1;

export class ShortHeaderConnection {
  readonly id = nextConnectionId++;

  private readonly framer = new ShortHeaderFramer();
  /** This connection's traffic capture file (TRAFFIC_CAPTURE=true, trafficCapture.ts), or null. */
  private readonly capture: TrafficCaptureLog | null;

  /** `captureKind`/`typeName` name this connection's traffic capture file and its packets. */
  constructor(
    private readonly socket: Socket,
    private readonly onPacket: (conn: ShortHeaderConnection, packet: RawPacket) => void,
    private readonly onFramingError?: (conn: ShortHeaderConnection, error: Error) => void,
    captureKind?: TrafficCaptureKind,
    typeName: (type: number) => string = (type) => `Type(${type})`,
  ) {
    socket.on('data', (chunk: Buffer) => this.handleData(chunk));
    this.capture = captureKind ? openTrafficCapture(captureKind, this.id, this.remoteAddress, typeName) : null;
    socket.on('close', () => this.capture?.note('connection closed'));
  }

  private handleData(chunk: Buffer): void {
    let packets: RawPacket[];
    try {
      packets = this.framer.push(chunk);
    } catch (err) {
      this.capture?.rawReceived(chunk, `chunk that hit a framing error: ${(err as Error).message}`);
      this.onFramingError?.(this, err as Error);
      this.socket.destroy();
      return;
    }

    for (const packet of packets) {
      this.capture?.received(packet.type, packet.body);
      // See ClientConnection.dispatch() - a throwing handler costs this connection only.
      try {
        this.onPacket(this, packet);
      } catch (err) {
        console.error(`[short-header ${this.id}] error handling packet type ${packet.type}, disconnecting: ${(err as Error).stack ?? err}`);
        this.socket.destroy();
        return;
      }
    }
  }

  send(buffer: Buffer): void {
    // A whole packet, header included (buildShortPacket and friends).
    if (this.capture && buffer.length >= SHORT_HEADER_SIZE) this.capture.sent(buffer.readInt16BE(0), buffer.subarray(SHORT_HEADER_SIZE));
    this.socket.write(buffer);
  }

  disconnect(): void {
    this.socket.end();
  }

  /** Immediately closes the underlying socket - see ClientConnection.destroy()'s doc comment. */
  destroy(): void {
    this.socket.destroy();
  }

  get remoteAddress(): string {
    return `${this.socket.remoteAddress}:${this.socket.remotePort}`;
  }

  get host(): number {
    return hostAddressToInt(this.socket.remoteAddress ?? '0.0.0.0');
  }
}
