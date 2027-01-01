/**
 * Per-player connection of a room, over a RoomTransport: a game client's socket (same 8-byte
 * packet_header framing as userd's player socket) or a site
 * visitor (webTransport.ts). Tracks room-scoped state instead of login state - see
 * server/ClientConnection.ts for the userd equivalent.
 */

import { packetTypeName } from '../protocol/constants';
import { extractScreenName } from '../protocol/roomProtocol';
import { RoomClientState, PacketType } from '../types';
import type { BuddyEntry, GameName, RawPacket, RoomTransport } from '../types';
import type { TrafficCaptureLog } from '../trafficCapture';

export class RoomConnection {
  readonly id: number;
  state = RoomClientState.AwaitingLogin;
  playerId = 0;
  /** The name from _room_login_packet, like the original's client->name. Never replaced by
   * the screen name or the account's stored name; see screenName. */
  name = '';
  isGuest = true;
  isAdmin = false;
  /** From the login token (TOKEN_FLAG_ALLOW_ALL_ROOMS): staff, known at admission unlike isAdmin. */
  allowAllRooms = false;
  /** From the login token (TOKEN_FLAG_DEMO): a demo client, never counted in a scored game. */
  isDemo = false;
  /** From the login token (byte 13): the game this client runs, the score set it is shown and
   * the one a game it hosts counts in. A guest's too; MYTH2 for a token that records none. */
  game: GameName = 'MYTH2';
  isBungieEmployee = false;
  orderIndex = 0;
  /** NONE until the self-lookup reply sets it, and NONE for a guest for good, like
   * create_client's `client->caste = NONE` (room_new/server_code.c:182). */
  caste = -1;
  /** Cached from the self-lookup at room login (see RoomServer.handleRoomLogin) - lets
   * handleBuddyQuery answer a later _buddy_query_packet without its own round trip to learn
   * the requester's own buddy ids, matching the original's client->buddies. */
  buddies: BuddyEntry[] = [];
  /** The game this player created and hosts, or 0 - the original's client->game_id, which is
   * only ever set by create_game, never for the rest of a game's roster. So it's also what
   * makes remove/start/reset host-only. */
  gameId = 0;
  /** Mirrors CLIENT_DEAF: set and cleared only by the client's own _set_player_mode_packet
   * (RoomServer.handleSetPlayerMode), not by hosting or joining a game. A deaf client gets
   * none of the room's pushes (RoomServer.sendUnlessDeaf) and isn't pinged. */
  isDeaf = false;
  /** The client's own opaque appearance/identity blob, uploaded via _set_player_data_packet
   * and empty until then - see protocol/roomProtocol.ts's PlayerListEntry doc comment. */
  playerData: Buffer = Buffer.alloc(0);
  /** Mirrors CLIENT_DATA_SET: whether _set_player_data_packet has been received at least
   * once - gates handleSetPlayerData's one-time "sync with everyone in the room" batch. */
  dataSet = false;
  /** The Myth screen name inside playerData, falling back to the login name before the first
   * upload. The original reads it out of player_data the same way whenever it needs it
   * (get_client_screen_name, client_has_screen_name). */
  get screenName(): string {
    return extractScreenName(this.playerData) ?? this.name;
  }
  isGagged = false;
  isBooted = false;
  /** The original's last_ping_ticks: reset by any packet from the client and by each ping
   * sent (RoomServer.pingIdleClients), so pings go out one idle period apart. */
  lastPingAt = Date.now();
  missedPings = 0;
  /** `transport` carries the packets: a socket (SocketTransport) or the site (WebTransport, which
   * never receives any - web members act through RoomServer's methods). */
  constructor(
    private readonly transport: RoomTransport,
    onPacket: (conn: RoomConnection, packet: RawPacket) => void,
  ) {
    this.id = transport.id;
    transport.listen(
      (packet) => this.dispatch(packet, onPacket),
      () => {
        this.lastPingAt = Date.now();
        this.missedPings = 0;
      },
    );
  }

  /** The "_MYTHDEV" session key, once its handshake completes (a socket's; the site has none). */
  get sessionKey(): Buffer | null {
    return this.transport.sessionKey;
  }

  set sessionKey(key: Buffer | null) {
    this.transport.sessionKey = key;
  }

  /** This connection's traffic capture file (TRAFFIC_CAPTURE=true), or null. */
  get capture(): TrafficCaptureLog | null {
    return this.transport.capture;
  }

  /** A handler that throws (e.g. a decoder reading past the end of a truncated body) used to
   * escape the socket's 'data' listener as an uncaught exception and take the whole process -
   * every player, every room - down with it. Now it only costs this one connection, like the
   * original's `done = TRUE` disconnect on a bad packet. Returns false once the connection is gone. */
  private dispatch(packet: RawPacket, onPacket: (conn: RoomConnection, packet: RawPacket) => void): boolean {
    try {
      onPacket(this, packet);
      return true;
    } catch (err) {
      console.error(`[room-conn ${this.id}] error handling ${packetTypeName(packet.type)}, disconnecting: ${(err as Error).stack ?? err}`);
      this.transport.destroy();
      return false;
    }
  }

  send(type: PacketType, body: Buffer = Buffer.alloc(0)): void {
    this.transport.send(type, body);
  }

  disconnect(): void {
    this.transport.disconnect();
  }

  /** Immediately closes the underlying transport - see ClientConnection.destroy()'s doc comment. */
  destroy(reason?: string): void {
    this.transport.destroy(reason);
  }

  /** A site visitor (WebTransport) rather than a game client. */
  get isWeb(): boolean {
    return this.transport.isWebMember;
  }

  get remoteAddress(): string {
    return this.transport.remoteAddress;
  }

  get host(): number {
    return this.transport.host;
  }
}
