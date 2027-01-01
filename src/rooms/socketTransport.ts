/**
 * A room member's TCP socket: the 8-byte packet_header framing, the "_MYTHDEV" session-key
 * encryption and the traffic capture. What RoomConnection used to do itself; the web members
 * (webTransport.ts) are the other RoomTransport.
 */

import type { Socket } from 'net';
import { PacketFramer } from '../net/packetFramer';
import { hostAddressToInt } from '../net/ipv4';
import { packetTypeName, ROOM_MAXIMUM_OUTGOING_BYTES, ROOM_MAXIMUM_PACKET_SIZE } from '../protocol/constants';
import { writeWithinCap } from '../net/outgoingCap';
import { buildPacket } from '../protocol/packets';
import { decodeSessionPayload, encodeSessionPayload } from '../protocol/sessionEncryption';
import { debugHexDump } from '../debug';
import { isTrafficCaptureEnabled, openTrafficCapture, TRAFFIC_CAPTURE_MAXIMUM_PACKET_LENGTH } from '../trafficCapture';
import type { TrafficCaptureLog } from '../trafficCapture';
import type { PacketType, RawPacket, RoomTransport } from '../types';

let lastConnectionId = 0;

/** The next room connection id, shared by every kind of transport so ids never repeat. */
export function nextConnectionId(): number {
  return ++lastConnectionId;
}

export class SocketTransport implements RoomTransport {
  readonly id = nextConnectionId();
  readonly capture: TrafficCaptureLog | null;
  readonly isWebMember = false;
  /** Set once the "_MYTHDEV" session-key handshake completes - see server/ClientConnection.ts. */
  sessionKey: Buffer | null = null;
  /** The unsent bytes past which send() disconnects the client (a test lowers it). */
  maximumOutgoingBytes = ROOM_MAXIMUM_OUTGOING_BYTES;

  // ROOM_MAXIMUM_PACKET_SIZE, not the userd socket's larger MAXIMUM_PACKET_LENGTH -. Traffic capture raises the cap
  // (trafficCapture.ts).
  private readonly framer = new PacketFramer(isTrafficCaptureEnabled() ? TRAFFIC_CAPTURE_MAXIMUM_PACKET_LENGTH : ROOM_MAXIMUM_PACKET_SIZE);
  /** Set after a framing error while capturing: every later byte is dumped raw, unparsed. */
  private captureRawMode = false;

  constructor(private readonly socket: Socket) {
    this.capture = openTrafficCapture('room', this.id, this.remoteAddress, packetTypeName);
    socket.on('close', () => this.capture?.note('connection closed'));
  }

  listen(onPacket: (packet: RawPacket) => boolean, onActivity: () => void): void {
    this.socket.on('data', (chunk: Buffer) => this.handleData(chunk, onPacket, onActivity));
  }

  private handleData(chunk: Buffer, onPacket: (packet: RawPacket) => boolean, onActivity: () => void): void {
    onActivity();

    if (this.captureRawMode) {
      this.capture?.rawReceived(chunk, 'after framing error');
      return;
    }

    let packets: RawPacket[];
    try {
      packets = this.framer.push(chunk);
    } catch (err) {
      // While capturing, keep the connection and dump its bytes instead.
      if (this.capture) {
        console.error(`[room-conn ${this.id}] framing error: ${(err as Error).message} - traffic capture on, switching to raw capture`);
        this.capture.rawReceived(chunk, `chunk that hit a framing error: ${(err as Error).message}`);
        this.capture.rawReceived(this.framer.buffered, 'unframed bytes, from the bad header on');
        this.captureRawMode = true;
        return;
      }
      console.error(`[room-conn ${this.id}] framing error: ${(err as Error).message}`);
      debugHexDump(`[room-conn ${this.id}] raw bytes that failed to frame:`, chunk);
      this.socket.destroy();
      return;
    }

    for (const packet of packets) {
      let body = packet.body;
      if (this.sessionKey) {
        const decoded = decodeSessionPayload(body, this.sessionKey);
        if (!decoded) {
          this.capture?.rawReceived(body, 'session key checksum mismatch');
          console.error(`[room-conn ${this.id}] session key checksum mismatch, disconnecting`);
          debugHexDump(`[room-conn ${this.id}] undecodable session payload:`, body);
          this.socket.destroy();
          return;
        }
        body = decoded;
      }
      console.log(`[room-conn ${this.id}] <- ${packetTypeName(packet.type)} (${body.length} byte body)`);
      debugHexDump(`[room-conn ${this.id}] <- ${packetTypeName(packet.type)} body:`, body);
      this.capture?.received(packet.type, body);
      if (!onPacket({ type: packet.type, body })) return;
    }
  }

  send(type: PacketType, body: Buffer): void {
    this.capture?.sent(type, body);
    const outBody = this.sessionKey ? encodeSessionPayload(body, this.sessionKey) : body;
    const packet = buildPacket(type, outBody);
    debugHexDump(`[room-conn ${this.id}] -> ${packetTypeName(type)} (${packet.length} bytes):`, body);
    writeWithinCap(this.socket, packet, this.maximumOutgoingBytes, `room-conn ${this.id}`);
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
