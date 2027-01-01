/**
 * The game-search daemon (game_search_new equivalent) - a cross-room "find a game" search
 * index. Rooms register once (gs_login) then stream create/change/remove updates (gs_update)
 * for every hosted game; any client can query across all rooms (gs_query) and get back up to
 * MAXIMUM_GAME_SEARCH_RESPONSES matches (gs_query_response).
 *
 * DEVIATION from the original: the original's internal game
 * list is a flat linked list keyed only by creating_player_id, with no expiry at all - a
 * stale entry from a crashed room lives forever. This port instead keys entries by
 * (roomId, gameId) and ties every entry's lifetime to the connection that registered it: if
 * a room's socket closes (crash, restart, stop()) without sending an explicit remove, all of
 * that connection's games are dropped rather than lingering indefinitely. Query matching
 * itself (and its own deviations) lives in gameSearchMatch.ts.
 */

import { createServer, Server } from 'net';
import { ShortHeaderConnection } from '../net/ShortHeaderConnection';
import { resolvedPort } from '../net/resolvedPort';
import { isTrustedHost, LOOPBACK_SUBNET } from '../net/trustedNetworks';
import { MAXIMUM_GAME_SEARCH_RESPONSES } from '../protocol/gameSearch/constants';
import { decodeGsLoginData, decodeGsQueryData, decodeGsUpdateData, encodeGsQueryResponseData } from '../protocol/gameSearch/packets';
import { decodeGameDescription } from '../protocol/roomProtocol';
import { buildShortPacket } from '../protocol/shortHeader';
import { canFindAcross } from '../rooms/demoRooms';
import { matchesGameSearchQuery } from './gameSearchMatch';
import { enumTypeName } from '../trafficCapture';
import { ListVerb, GameSearchPacketType } from '../types';
import type { GameSearchListener, GsQueryData, GsQueryResponseData, GsQueryResultEntry, GsUpdateData, Ipv4Subnet, RawPacket, StoredGame, ListenerErrorHandler } from '../types';
import { watchListenerErrors } from '../net/listenerErrors';

function gameKey(roomId: number, gameId: number): string {
  return `${roomId}:${gameId}`;
}

export class GameSearchServer {
  private readonly server: Server;
  /** Set by startMetaserver(): a listener error after listen goes to the fatal path (net/listenerErrors.ts). */
  onListenerError: ListenerErrorHandler | undefined;
  private readonly connections = new Set<ShortHeaderConnection>();
  private readonly games = new Map<string, StoredGame>();
  /** The room each connection registered as (GsLogin): the asker's room for the demo-room filter. */
  private readonly roomIdByConnection = new Map<number, number>();
  private readonly ownedKeysByConnection = new Map<number, Set<string>>();
  private boundPort = 0;

  constructor(
    private readonly requestedPort: number,
    /** Told about every game coming, changing and going (game alerts for a website, via the event feed). */
    private readonly listener?: GameSearchListener,
    /** Only the rooms (this process, or hosts in TRUSTED_NETWORKS) use this socket; anyone else could list or delete games. */
    private readonly trustedNetworks: Ipv4Subnet[] = [LOOPBACK_SUBNET],
  ) {
    // noDelay: no Nagle, so a small reply isn't held back waiting on the previous packet's ACK.
    this.server = createServer({ noDelay: true }, (socket) => {
      if (!isTrustedHost(socket.remoteAddress, this.trustedNetworks)) {
        console.warn(`[game-search] refused connection from untrusted host ${socket.remoteAddress}`);
        socket.destroy();
        return;
      }
      const conn = new ShortHeaderConnection(
        socket,
        (c, p) => this.handlePacket(c, p),
        (c, err) => console.error(`[game-search ${c.id}] framing error: ${err.message}`),
        'game-search',
        enumTypeName(GameSearchPacketType),
      );
      this.connections.add(conn);
      socket.on('close', () => {
        this.connections.delete(conn);
        this.forgetConnection(conn.id);
      });
      socket.on('error', (err) => console.error(`[game-search ${conn.id}] socket error: ${err.message}`));
    });
    watchListenerErrors(this.server, 'game search', () => this.onListenerError);
  }

  /** The actual bound port - only meaningful after listen()'s callback has fired. */
  get port(): number {
    return this.boundPort;
  }

  /** `onListening` fires once `.port` is actually meaningful - used by index.ts to know when
   * it's safe to start rooms that connect to this server (rooms/LiveRoomManager.ts), since a
   * requested port isn't necessarily the bound one until this callback runs (0 = OS-assigned,
   * used by tests). `host`: see UserServer.listen(). */
  listen(onListening?: () => void, host?: string): void {
    this.server.listen(this.requestedPort, host, () => {
      this.boundPort = resolvedPort(this.server);
      console.log(`game search listening on port ${this.boundPort}`);
      onListening?.();
    });
  }

  /** net.Server.close() alone never closes already-open connections - see
   * WebAdminServer.close()'s doc comment for why this destroys them explicitly. */
  close(): void {
    for (const conn of this.connections) conn.destroy();
    this.server.close();
  }

  private handlePacket(conn: ShortHeaderConnection, packet: RawPacket): void {
    switch (packet.type as GameSearchPacketType) {
      case GameSearchPacketType.GsLogin:
        // Range-checked only in the original; here the room id is kept for the demo-room filter.
        this.roomIdByConnection.set(conn.id, decodeGsLoginData(packet.body).roomId);
        break;

      case GameSearchPacketType.GsUpdate:
        this.handleUpdate(conn, decodeGsUpdateData(packet.body));
        break;

      case GameSearchPacketType.GsQuery: {
        const data = decodeGsQueryData(packet.body);
        conn.send(buildShortPacket(GameSearchPacketType.GsQueryResponse, encodeGsQueryResponseData(this.query(data, this.roomIdByConnection.get(conn.id) ?? -1))));
        break;
      }

      default:
        console.log(`[game-search ${conn.id}] unhandled request type ${packet.type}`);
    }
  }

  private handleUpdate(conn: ShortHeaderConnection, data: GsUpdateData): void {
    const key = gameKey(data.roomId, data.game.gameId);

    if (data.verb === ListVerb.Delete) {
      this.forgetGame(key);
      return;
    }

    const known = this.games.has(key);
    const description = decodeGameDescription(data.game.gameData);
    this.games.set(key, {
      roomId: data.roomId,
      ranked: data.ranked,
      game: data.game,
      ownerConnectionId: conn.id,
      description,
    });
    let owned = this.ownedKeysByConnection.get(conn.id);
    if (!owned) {
      owned = new Set();
      this.ownedKeysByConnection.set(conn.id, owned);
    }
    owned.add(key);
    const opened = { roomId: data.roomId, gameId: data.game.gameId, creatingPlayerId: data.game.creatingPlayerId, application: data.application, description, started: data.started };
    if (known) this.listener?.gameChanged(opened);
    else this.listener?.gameAdded(opened);
  }

  /** `queryingRoomId`: the room that relayed the query (-1 if it never sent GsLogin: not a demo room). */
  private query(data: GsQueryData, queryingRoomId: number): GsQueryResponseData {
    const results: GsQueryResultEntry[] = [];
    for (const game of this.games.values()) {
      if (results.length >= MAXIMUM_GAME_SEARCH_RESPONSES) break;
      if (!canFindAcross(queryingRoomId, data.allowAllRooms, game.roomId)) continue;
      if (!matchesGameSearchQuery(game.description, game.ranked, data)) continue;
      results.push({ roomId: game.roomId, ranked: game.ranked, game: game.game });
    }
    return { playerId: data.playerId, results };
  }

  private forgetGame(key: string): void {
    const game = this.games.get(key);
    if (!game) return;
    this.games.delete(key);
    this.ownedKeysByConnection.get(game.ownerConnectionId)?.delete(key);
    this.listener?.gameRemoved(game.roomId, game.game.gameId);
  }

  private forgetConnection(connectionId: number): void {
    this.roomIdByConnection.delete(connectionId);
    const owned = this.ownedKeysByConnection.get(connectionId);
    if (!owned) return;
    for (const key of owned) {
      const game = this.games.get(key);
      this.games.delete(key);
      if (game) this.listener?.gameRemoved(game.roomId, game.game.gameId);
    }
    this.ownedKeysByConnection.delete(connectionId);
  }
}
