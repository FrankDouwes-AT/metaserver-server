/** One player connection to userd: framing, session encryption and the login state the handlers keep per socket. */

import type { Socket } from 'net';
import { PacketFramer } from '../net/packetFramer';
import { hostAddressToInt } from '../net/ipv4';
import { MAXIMUM_OUTGOING_BYTES, packetTypeName } from '../protocol/constants';
import { writeWithinCap } from '../net/outgoingCap';
import { buildPacket } from '../protocol/packets';
import { decodeSessionPayload, encodeSessionPayload } from '../protocol/sessionEncryption';
import { debugHexDump, debugLog } from '../debug';
import { isTrafficCaptureEnabled, openTrafficCapture, TRAFFIC_CAPTURE_MAXIMUM_PACKET_LENGTH } from '../trafficCapture';
import type { TrafficCaptureLog } from '../trafficCapture';
import { EncryptionType, ClientState, PacketType } from '../types';
import type { GameName, RawPacket } from '../types';

let nextConnectionId = 1;

export class ClientConnection {
  readonly id = nextConnectionId++;
  state = ClientState.AwaitingLogin;
  username = '';
  userId = 0;
  isGuest = true;
  applicationType = 0;
  /** The game of `applicationType` ("MYTH" is MYTH2), set with it at login. */
  game: GameName = 'MYTH2';
  countryCode = 0;
  authenticationType: EncryptionType = EncryptionType.Plaintext;
  salt: Buffer = Buffer.alloc(0);
  loginAttempts = 0;
  /** Set once login succeeds (guestToken() for guests, a real generateAuthenticationToken()
   * result for real accounts) and handed to the client in _user_successful_login_packet. */
  token: Buffer = Buffer.alloc(0);
  /** Set once the "_MYTHDEV" session-key handshake completes - see protocol/sessionEncryption.ts.
   * From then on every packet body (this connection's own and the peer's) is XOR-obfuscated. */
  sessionKey: Buffer | null = null;
  /** The client's own appearance/identity blob, as uploaded in `_login_packet`'s
   * `player_data`/`player_data_size` fields - set_myth_user_data/get_myth_user_data in the
   * original persist and immediately echo this back via
   * `_set_player_data_from_metaserver_packet` for real accounts. Once the login completes it's
   * replaced by the blob rebuilt from the account's persisted appearance on `PlayerRecord`
   *. */
  playerData: Buffer = Buffer.alloc(0);
  /** login_data.flags & LOGIN_RESET_PLAYER_DATA_FLAG - the "update server appearance"
   * checkbox, also forced on for an account's first login (UserServer.handlePasswordResponse). Set at login time
   * (UserServer.handleLogin), read once at sendSuccessfulLoginSequence to decide whether `playerData` above
   * overwrites the account's stored appearance or is discarded in favor of it (build_version excepted,
   * which is always read either way) - */
  resetPlayerData = false;
  /** login_data.flags & LOGIN_APPLICATION_IS_DEMO_FLAG: a demo client (rooms/demoRooms.ts). */
  isDemo = false;

  /** The unsent bytes past which send() disconnects the client (a test lowers it). */
  maximumOutgoingBytes = MAXIMUM_OUTGOING_BYTES;

  // Traffic capture raises the cap (trafficCapture.ts).
  private readonly framer = new PacketFramer(isTrafficCaptureEnabled() ? TRAFFIC_CAPTURE_MAXIMUM_PACKET_LENGTH : undefined);
  /** This connection's traffic capture file (TRAFFIC_CAPTURE=true), or null. */
  readonly capture: TrafficCaptureLog | null;
  /** Set after a framing error while capturing: every later byte is dumped raw, unparsed. */
  private captureRawMode = false;

  constructor(
    private readonly socket: Socket,
    private readonly onPacket: (conn: ClientConnection, packet: RawPacket) => void,
  ) {
    socket.on('data', (chunk: Buffer) => this.handleData(chunk));
    this.capture = openTrafficCapture('userd', this.id, this.remoteAddress, packetTypeName);
    socket.on('close', () => this.capture?.note('connection closed'));
  }

  private handleData(chunk: Buffer): void {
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
        console.error(`[conn ${this.id}] framing error: ${(err as Error).message} - traffic capture on, switching to raw capture`);
        this.capture.rawReceived(chunk, `chunk that hit a framing error: ${(err as Error).message}`);
        this.capture.rawReceived(this.framer.buffered, 'unframed bytes, from the bad header on');
        this.captureRawMode = true;
        return;
      }
      console.error(`[conn ${this.id}] framing error: ${(err as Error).message}`);
      debugHexDump(`[conn ${this.id}] raw bytes that failed to frame:`, chunk);
      this.socket.destroy();
      return;
    }

    for (const packet of packets) {
      let body = packet.body;
      if (this.sessionKey) {
        const decoded = decodeSessionPayload(body, this.sessionKey);
        if (!decoded) {
          this.capture?.rawReceived(body, 'session key checksum mismatch');
          console.error(`[conn ${this.id}] session key checksum mismatch, disconnecting`);
          debugHexDump(`[conn ${this.id}] undecodable session payload:`, body);
          this.socket.destroy();
          return;
        }
        body = decoded;
      }
      // DEBUG only: stdout to a file or pipe is synchronous, and this runs for every packet.
      debugLog(`[conn ${this.id}] <- ${packetTypeName(packet.type)} (${body.length} byte body)`);
      debugHexDump(`[conn ${this.id}] <- ${packetTypeName(packet.type)} body:`, body);
      this.capture?.received(packet.type, body);
      if (!this.dispatch({ type: packet.type, body })) return;
    }
  }

  /** A handler that throws (e.g. a decoder reading past the end of a truncated body) used to
   * escape the socket's 'data' listener as an uncaught exception and take the whole process -
   * every player, every room - down with it. Now it only costs this one connection, like the
   * original's `done = TRUE` disconnect on a bad packet. Returns false once the socket is gone. */
  private dispatch(packet: RawPacket): boolean {
    try {
      this.onPacket(this, packet);
      return true;
    } catch (err) {
      console.error(`[conn ${this.id}] error handling ${packetTypeName(packet.type)}, disconnecting: ${(err as Error).stack ?? err}`);
      this.socket.destroy();
      return false;
    }
  }

  send(type: PacketType, body: Buffer = Buffer.alloc(0)): void {
    this.capture?.sent(type, body);
    const outBody = this.sessionKey ? encodeSessionPayload(body, this.sessionKey) : body;
    const packet = buildPacket(type, outBody);
    debugLog(`[conn ${this.id}] -> ${packetTypeName(type)} (${packet.length} bytes)`);
    debugHexDump(`[conn ${this.id}] -> ${packetTypeName(type)} body:`, body);
    writeWithinCap(this.socket, packet, this.maximumOutgoingBytes, `conn ${this.id}`);
  }

  disconnect(): void {
    this.socket.end();
  }

  /** Immediately closes the underlying socket, unlike disconnect()'s graceful FIN - used on
   * server shutdown, since net.Server.close() alone never closes already-open sockets and
   * a half-closed connection waiting on an unresponsive peer would otherwise keep the
   * process alive indefinitely. */
  destroy(): void {
    this.socket.destroy();
  }

  get remoteAddress(): string {
    return `${this.socket.remoteAddress}:${this.socket.remotePort}`;
  }

  /** The raw peer and local address strings, for net/advertisedHost.ts. */
  get peerAddress(): string | undefined {
    return this.socket.remoteAddress;
  }

  get localAddress(): string | undefined {
    return this.socket.localAddress;
  }

  /** Client IP as a 32-bit integer, for baking into an authentication_token - see auth/token.ts
   * and net/ipv4.ts's hostAddressToInt() for what an IPv6 peer gets. */
  get host(): number {
    return hostAddressToInt(this.socket.remoteAddress ?? '0.0.0.0');
  }
}
