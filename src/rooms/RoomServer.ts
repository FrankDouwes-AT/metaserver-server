/**
 * TCP port equivalent of roomd_new (spaghetti/room_new/*.c) for ONE room. Owns a
 * player-facing listener (client protocol, 8-byte header) and a single outbound connection
 * to userd's room-link port (4-byte header) for registration, status, ping, and
 * buddy/order/player-info/scoring queries.
 *
 * One process (userd itself) runs every RoomServer instance - one per database entry, see
 * rooms/LiveRoomManager.ts - the same way the original's MULTI_ROOM mode runs one
 * global_room_data per room inside a single roomd_new process, except this port goes further
 * and folds that process into userd itself rather than keeping it separate.
 */

import { roomCountryNotice } from './countries';
import { isDemoRoom, isRankedRoom, mayEnterRoom, roomDemoNotice } from './demoRooms';
import { connect as connectTcp, createServer, Server, Socket } from 'net';
import { MAX_PENDING_CONNECTIONS_PER_HOST, PendingConnectionLimit } from '../net/pendingConnections';
import { RoomConnection } from './RoomConnection';
import { SocketTransport } from './socketTransport';
import { handleRemoteCommand } from './remoteCommands';
import { roomLabel, roomWelcome } from './roomNames';
import { classifyGame, sameScoreReport } from './gameStandings';
import { rankedRuleBreak } from './rankedRules';
import { ShortHeaderFramer } from '../net/shortHeaderFramer';
import { resolvedPort } from '../net/resolvedPort';
import { authenticateToken, isDemoGuestToken, isGuestToken, tokenApplicationVersion, tokenGame } from '../auth/token';
import {
  AUX_PLAYER_ANONYMOUS,
  AUX_PLAYER_BUNGIE_ICON,
  AUX_PLAYER_IS_ADMIN,
  CHAT_MESSAGE_DIRECTED_FLAG,
  FIRST_GUEST_PLAYER_ID,
  GAME_SCORE_PACKET_SIZE,
  GAME_SEARCH_QUERY_HEADER_SIZE,
  MAXIMUM_METASERVER_GAME_DATA_SIZE,
  MAXIMUM_METASERVER_PLAYER_DATA_SIZE,
  NETWORK_GAME_NAME_LENGTH,
  NETWORK_MAP_NAME_LENGTH,
  packetTypeName,
  SESSION_KEY_SIZE,
  TOKEN_FLAG_ALLOW_ALL_ROOMS,
  TOKEN_FLAG_DEMO,
} from '../protocol/constants';
import { buildPacket, encodeMessageOfTheDayData, encodeRoomListData, encodeServerMessageData, encodeYouJustGotBlammedSuckaData } from '../protocol/packets';
import { deriveSessionKey, generateDhKeyPair } from '../protocol/sessionEncryption';
import {
  decodeCreateGameData,
  decodeGameDescription,
  decodeGamePlayerListData,
  decodeGamePlayerTeamListData,
  decodeGameScoreData,
  clearDirectedDataEcho,
  decodeDirectedMessageData,
  decodeMythPlayerPrimaryColor,
  stampDirectedDataSender,
  decodeChatMessageData,
  decodeGameSearchQueryData,
  decodePlayerInfoQueryData,
  decodePlayerSearchQueryData,
  decodeRoomLoginData,
  decodeSetPlayerModeData,
  decodeStartGameData,
  decodeUpdateBuddyData,
  decodeUpdatePlayerInformationData,
  encodeBuddyListData,
  encodeChatMessageData,
  encodeDirectedMessageData,
  encodeGameListData,
  encodeOrderListData,
  encodeOrderMemberListData,
  encodePlayerInfoData,
  encodePlayerListData,
  encodePlayerSearchListData,
  encodeRoomLoginSuccessfulData,
  encodeSetPlayerDataFromMetaserverData,
  encodeUpdatePlayerBuddyListData,
} from '../protocol/roomProtocol';
import { buildShortPacket } from '../protocol/shortHeader';
import { decodeGsQueryResponseData, encodeGsLoginData, encodeGsQueryData, encodeGsUpdateData } from '../protocol/gameSearch/packets';
import {
  decodeRsAnnounceData,
  decodeRsGlobalMessageData,
  decodeRsKickPlayerData,
  decodeRsLoginFailureData,
  decodeRsLoginSuccessfulData,
  decodeRsMotdChangedData,
  decodeRsMinimumVersionsChangedData,
  decodeRsPlayerInfoReplyData,
  decodeRsPlayerQueryResponseData,
  decodeRsUpdateBuddyResponseData,
  decodeRsClientRankingData,
  decodeRsPlayerRoomListData,
  decodeRsUpdateOrderStatusData,
  encodeRsLoginData,
  encodeRsPlayerEnterRoomData,
  encodeRsPlayerInfoRequestData,
  encodeRsPlayerLeaveRoomData,
  encodeRsPlayerQueryData,
  encodeRsRequestAnnounceData,
  encodeRsRoomMutedChangedData,
  encodeRsScoreGameData,
  encodeRsUpdateBuddyData,
  encodeRsUpdatePlayerInformationData,
  encodeRsUpdateRoomDataData,
} from '../protocol/roomLink/packets';
import { ROOM_STATUS_UPDATE_INTERVAL_SECONDS } from '../protocol/roomLink/constants';
import { debugLog } from '../debug';
import { captureTokenHost } from '../trafficCapture';
import { buildFilmFile, declaredFilmHeaderSize, randomFilmTagId } from './filmFile';
import { dedupeFilms, saveFilmInBackground } from './filmStore';
import { GameClassification, ListVerb, GameSearchPacketType, GsTriState, PacketType, PlayerMode, PlayerQueryType, RoomClientState, RoomLinkPacketType, ServerMessageCode } from '../types';
import type { ChatMessageData, FilmGameNames, GameListEntry, GameName, GameRecord, LiveGame, MinimumApplicationVersions, PlayerListEntry, RawPacket, RoomServerOptions, WebGameState, WebMemberJoin } from '../types';
import { toWebGame } from './webTransport';
import type { WebTransport } from './webTransport';

// ping_client (room_new/server_code.c:523-541): DELAY_BEFORE_PINGING and
// NUMBER_OF_PINGS_BEFORE_DROPPING. A client silent for one idle period gets a ping, and the
// clock restarts, so pings go 15s apart and the fourth due one drops it instead: ~60s.
const MUTED_NOTICE = 'This room is muted.';
const WEB_TAKEOVER_NOTICE = 'You entered this room from the game.';
const PING_IDLE_THRESHOLD_MS = 15_000;
const PING_CHECK_INTERVAL_MS = 1_000;
const MAXIMUM_MISSED_PINGS = 3;
// DEAF_DELAY_BEFORE_DROPPING (room_new/server_code.c:81): a deaf client is never pinged, and
// is dropped once it has sent nothing for this long.
const DEAF_TIMEOUT_MS = 7 * 60_000;

// roomd_new.c's ROOM_PLAYER_LIMIT_SLOP: the accept-time cap is maximumPlayers + this slop,
// not maximumPlayers itself - room for connections that haven't finished logging in yet
// (and so don't count toward "players" from the client's point of view) without permanently
// locking out a room that's merely full of half-connected sockets.
const ROOM_PLAYER_LIMIT_SLOP = 15;

// DEVIATION (hardening): how long a player socket may stay connected without completing
// room login. The original never times these out on their own - but because they count
// toward the ROOM_PLAYER_LIMIT_SLOP cap above, ~maximumPlayers+15 idle sockets that never
// send a byte would lock the room for everyone. A real
// client sends _room_login_packet immediately after connecting, so this is generous.
const ROOM_LOGIN_TIMEOUT_MS = 30_000;

// Not in the original: caps on a film streamed to a Films room. A real film header
// is 2600 bytes, and a 3-minute game's stream about 18 KB; a long game is a few hundred KB.
const MAXIMUM_FILM_HEADER_SIZE = 64 * 1024;
const MAXIMUM_FILM_SIZE = 16 * 1024 * 1024;

// Guest room player ids are synthesized locally (the original's find_guest_user_id(),
// starting at 0x80000000 and incrementing). Kept well above any
// real player id, which are sequential starting at 1 (db/playerStore.ts).
let nextGuestPlayerId = FIRST_GUEST_PLAYER_ID;

export class RoomServer {
  readonly roomId: number;
  readonly clients = new Map<number, RoomConnection>();
  readonly games = new Map<number, GameRecord>();

  /** Every currently-open player socket, logged in or not - the equivalent of the original's
   * first_client linked list (walked by current_client_count()). `clients` only holds
   * logged-in players, which isn't enough to reproduce the accept-time room-full check below. */
  private readonly connections = new Set<RoomConnection>();
  /** The site members' transports, for pushWebGameState. */
  private readonly webTransports = new Map<RoomConnection, WebTransport>();
  /** Not in the original: sockets not logged in yet, at most MAX_PENDING_CONNECTIONS_PER_HOST per host (net/pendingConnections.ts). */
  readonly pendingConnections: PendingConnectionLimit;
  /** Each pending socket's release (PendingConnectionLimit.admit), called with clearLoginDeadline. */
  private readonly pendingReleases = new Map<RoomConnection, () => void>();
  /** Pending ROOM_LOGIN_TIMEOUT_MS timers, one per connection still in AwaitingLogin. */
  private readonly loginDeadlines = new Map<RoomConnection, ReturnType<typeof setTimeout>>();

  private readonly server: Server;
  private roomLinkSocket: Socket | null = null;
  private readonly roomLinkFramer = new ShortHeaderFramer();
  private gameSearchSocket: Socket | null = null;
  private readonly gameSearchFramer = new ShortHeaderFramer();
  private readonly pendingPlayerInfo = new Map<number, RoomConnection>();
  private motd = '';
  private muted = false;
  /** The per-game minimum client versions from userd (RsLoginSuccessful, RsMinimumVersionsChanged), held against the
   * version in a client's token at room login. None until registered. */
  private minimumVersions: MinimumApplicationVersions = { MYTH1: 0, MYTH2: 0, MYTH3: 0 };
  private nextGameId = 1;
  private pingTimer: ReturnType<typeof setInterval> | undefined;
  private statusTimer: ReturnType<typeof setInterval> | undefined;
  private reconnectTimer: ReturnType<typeof setTimeout> | undefined;
  private gameSearchReconnectTimer: ReturnType<typeof setTimeout> | undefined;
  private boundPlayerPort = 0;
  private stopped = false;
  /** RoomListEntry.films, changeable while running (setFilms). */
  private filmsEnabled: boolean;

  constructor(private readonly options: RoomServerOptions) {
    this.roomId = options.entry.roomId;
    this.filmsEnabled = options.entry.films;
    this.pendingConnections = new PendingConnectionLimit(options.maxPendingPerHost ?? MAX_PENDING_CONNECTIONS_PER_HOST);
    // noDelay: no Nagle, so a small reply isn't held back waiting on the previous packet's ACK.
    this.server = createServer({ noDelay: true }, (socket) => this.acceptPlayer(socket));
  }

  /** The actual bound player-facing port - only meaningful after start()'s listen callback
   * has fired. Matches options.playerPort unless that was 0 (OS-assigned, used by tests -
   * see net/resolvedPort.ts); this is also what gets registered with userd, so a dynamic
   * port is usable end to end, not just locally observable. */
  get playerPort(): number {
    return this.boundPlayerPort;
  }

  start(): void {
    // Without this, a bind failure on a fixed port (ROOM_BASE_PORT) is an unhandled
    // 'error' event and takes the whole process - every other room and userd - down with it.
    this.server.once('error', (err) => {
      console.error(`room ${roomLabel(this.roomId)} can't listen on port ${this.options.playerPort}: ${err.message}`);
      this.stop();
      this.options.onListenError?.(err);
    });
    this.server.listen(this.options.playerPort, this.options.playerHost, () => {
      this.boundPlayerPort = resolvedPort(this.server);
      console.log(`room ${roomLabel(this.roomId)} listening on port ${this.boundPlayerPort} (players)`);
      this.connectToUserd();
      if (this.options.gameSearchPort) this.connectToGameSearch();
    });
    this.pingTimer = setInterval(() => this.pingIdleClients(), this.options.pingCheckIntervalMs ?? PING_CHECK_INTERVAL_MS);
    this.statusTimer = setInterval(() => this.sendStatusUpdate(), ROOM_STATUS_UPDATE_INTERVAL_SECONDS * 1000);
  }

  /** net.Server.close() alone never closes already-open connections - see
   * UserServer.close()'s doc comment (src/server/UserServer.ts) for why every connected
   * player and the userd room-link socket are destroyed explicitly here.
   *
   * REGRESSION FIXED HERE: every currently logged-in (non-guest) client's RsPlayerLeaveRoom
   * is now sent to userd BEFORE roomLinkSocket is torn down. Previously this only happened
   * via each player connection's 'close' handler (handleDisconnect) - which fires
   * asynchronously, after this function returns - by which point roomLinkSocket had already
   * been destroyed synchronously a few lines below, silently dropping every one of those
   * writes. The result: a player's PlayerRecord.roomId stayed stuck at whatever room they
   * were last in, on every room shutdown/restart (including tsx watch's restart-on-save
   * during development, not just a real crash) - visible as a false "still online in room X"
   * in buddy/order/player-search results (PlayerQueryResultEntry.roomId) until that specific
   * player happened to log into a room again. Sending it here, then using `.end()` (not
   * `.destroy()`) on roomLinkSocket, lets these queued writes actually flush before the
   * socket closes - safe to wait on (unlike a real disconnect()) because the peer is this
   * same process's own RoomLinkServer, still running at this point in the shutdown sequence
   * (see index.ts: `liveRooms.stop()` runs before `roomLinkServer.close()`). */
  stop(): void {
    this.stopped = true; // must be set before destroying roomLinkSocket - see its 'close' handler below
    if (this.pingTimer) clearInterval(this.pingTimer);
    if (this.statusTimer) clearInterval(this.statusTimer);
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    if (this.gameSearchReconnectTimer) clearTimeout(this.gameSearchReconnectTimer);
    for (const deadline of this.loginDeadlines.values()) clearTimeout(deadline);
    this.loginDeadlines.clear();
    for (const conn of this.clients.values()) {
      if (!conn.isGuest) {
        this.sendToUserd(RoomLinkPacketType.RsPlayerLeaveRoom, encodeRsPlayerLeaveRoomData({ playerId: conn.playerId, roomId: this.roomId }));
      }
    }
    for (const conn of this.connections) conn.destroy('The room was stopped.');
    this.roomLinkSocket?.end();
    this.gameSearchSocket?.destroy();
    this.server.close();
  }

  // ---------------------------------------------------------------------------------------
  // userd room-link connection
  // ---------------------------------------------------------------------------------------

  private connectToUserd(): void {
    const socket = connectTcp(this.options.userdRoomPort, this.options.userdHost, () => {
      console.log(`room ${this.roomId} connecting to userd at ${this.options.userdHost}:${this.options.userdRoomPort}`);
      socket.write(
        buildShortPacket(
          RoomLinkPacketType.RsLogin,
          encodeRsLoginData({ port: this.boundPlayerPort, identifier: this.roomId, password: this.options.roomPassword }),
        ),
      );
    });
    socket.setNoDelay(true); // no Nagle, like the servers' accepted sockets

    socket.on('data', (chunk: Buffer) => {
      let packets: RawPacket[];
      try {
        packets = this.roomLinkFramer.push(chunk);
      } catch (err) {
        console.error(`room ${this.roomId} room-link framing error: ${(err as Error).message}`);
        socket.destroy();
        return;
      }
      for (const packet of packets) this.handleUserdPacket(packet);
    });

    socket.on('close', () => {
      this.roomLinkSocket = null;
      // stop destroys this socket as part of shutdown, which also fires 'close' - without this check that would
      // schedule a reconnect attempt moments after being told to stop, and the process would never exit.
      if (this.stopped) return;
      console.log(`room ${this.roomId} lost connection to userd, retrying in 5s`);
      this.reconnectTimer = setTimeout(() => this.connectToUserd(), 5000);
    });
    socket.on('error', (err) => console.error(`room ${this.roomId} room-link socket error: ${err.message}`));

    this.roomLinkSocket = socket;
  }

  // ---------------------------------------------------------------------------------------
  // game-search connection (optional - see RoomServerOptions.gameSearchPort)
  // ---------------------------------------------------------------------------------------

  private connectToGameSearch(): void {
    const host = this.options.gameSearchHost ?? this.options.userdHost;
    const port = this.options.gameSearchPort!;

    const socket = connectTcp(port, host, () => {
      console.log(`room ${this.roomId} connecting to game search at ${host}:${port}`);
      socket.write(buildShortPacket(GameSearchPacketType.GsLogin, encodeGsLoginData({ roomId: this.roomId })));
    });
    socket.setNoDelay(true); // no Nagle, like the servers' accepted sockets

    // The only thing the daemon ever sends back is a gs_query_response for a query this
    // room relayed on a player's behalf (handleGameSearchQuery).
    socket.on('data', (chunk: Buffer) => {
      let packets: RawPacket[];
      try {
        packets = this.gameSearchFramer.push(chunk);
      } catch (err) {
        console.error(`room ${this.roomId} game-search framing error: ${(err as Error).message}`);
        socket.destroy();
        return;
      }
      for (const packet of packets) {
        if (packet.type === GameSearchPacketType.GsQueryResponse) this.handleGameSearchResponse(packet.body);
        else console.log(`room ${this.roomId} unhandled game-search packet type ${packet.type}`);
      }
    });

    socket.on('close', () => {
      this.gameSearchSocket = null;
      // Same reconnect-loop guard as connectToUserd()'s 'close' handler - see its comment.
      if (this.stopped) return;
      console.log(`room ${this.roomId} lost connection to game search, retrying in 5s`);
      this.gameSearchReconnectTimer = setTimeout(() => this.connectToGameSearch(), 5000);
    });
    socket.on('error', (err) => console.error(`room ${this.roomId} game-search socket error: ${err.message}`));

    this.gameSearchSocket = socket;
  }

  private sendGameSearchUpdate(verb: ListVerb, game: GameListEntry, ranked: boolean, application: GameName, started: boolean): void {
    if (!this.gameSearchSocket) return;
    this.gameSearchSocket.write(
      buildShortPacket(GameSearchPacketType.GsUpdate, encodeGsUpdateData({ verb, roomId: this.roomId, ranked, game, application, started })),
    );
  }

  /** gs_query_response -> _game_list_pref_packet, to whichever player asked
   * (roomd_new.c's handle_gs_query_response_packet): each match's aux data and full
   * game-data blob, in exactly _game_list_packet's entry layout. Like the original, nothing is
   * sent for zero matches (its daemon never replies to one), or if the asker has left. */
  private handleGameSearchResponse(body: Buffer): void {
    const { playerId, results } = decodeGsQueryResponseData(body);
    const conn = this.clients.get(playerId);
    if (!conn || results.length === 0) return;
    this.sendUnlessDeaf(conn, PacketType.GameListPref, encodeGameListData(results.map((r) => ({ verb: ListVerb.Add, game: r.game }))));
  }

  private handleUserdPacket(packet: RawPacket): void {
    switch (packet.type) {
      case RoomLinkPacketType.RsLoginSuccessful: {
        const data = decodeRsLoginSuccessfulData(packet.body);
        this.motd = data.motd;
        this.muted = data.muted; // persisted by userd, so a restarted room comes back muted
        this.minimumVersions = data.minimumVersions;
        console.log(`room ${this.roomId} registered with userd (ranked=${data.rankedRoom}, tournament=${data.tournamentRoom})`);
        break;
      }
      case RoomLinkPacketType.RsLoginFailure: {
        const { errorCode } = decodeRsLoginFailureData(packet.body);
        console.error(`room ${this.roomId} rejected by userd (error ${errorCode})`);
        break;
      }
      case RoomLinkPacketType.RsPing:
        break; // liveness only; nothing to reply with
      case RoomLinkPacketType.RsMotdChanged: {
        // Matches change_room_motd(): only affects future logins, not players already here.
        const { motd } = decodeRsMotdChangedData(packet.body);
        this.motd = motd;
        break;
      }
      case RoomLinkPacketType.RsMinimumVersionsChanged:
        // Like the MOTD: the next room login is checked against them; players already here stay.
        this.minimumVersions = decodeRsMinimumVersionsChangedData(packet.body).minimumVersions;
        break;
      case RoomLinkPacketType.RsAnnounce: {
        // This port's own addition - unlike
        // RsMotdChanged above, delivered to everyone already here, right now.
        const { message } = decodeRsAnnounceData(packet.body);
        for (const client of this.clients.values()) this.sendSystem(client, message);
        break;
      }
      case RoomLinkPacketType.RsPlayerInfoReply: {
        // info.playerId is always the REQUESTER (see RsPlayerInfoReplyData's doc comment),
        // never the looked-up player - this reply serves two different callers that share
        // the same round trip: the background self-lookup kicked off in handleRoomLogin
        // (see its comment), and an explicit Stats-button PlayerInfoQuery below.
        const info = decodeRsPlayerInfoReplyData(packet.body);
        const pendingSelfLookup = this.pendingPlayerInfo.get(info.playerId);
        if (pendingSelfLookup) {
          this.pendingPlayerInfo.delete(info.playerId);
          pendingSelfLookup.isAdmin = info.isAdmin;
          pendingSelfLookup.isBungieEmployee = info.isBungieEmployee;
          pendingSelfLookup.orderIndex = info.orderIndex;
          pendingSelfLookup.caste = info.rankedScore.rank;
          pendingSelfLookup.buddies = info.buddies;
          // This reply races handleSetPlayerData's first-upload broadcast (see
          // handleRealLogin's comment above) - a real client uploads _set_player_data
          // immediately after login, without waiting for this round trip, so the room's
          // very first PlayerList Add for this player is usually built from the connection's
          // still-default fields (caste 0/Dagger, isAdmin false, ...). If that broadcast
          // already went out, correct everyone's cached view now with a Change; if it
          // hasn't happened yet, toPlayerListEntry will just pick up the real values
          // whenever it does, and this is a no-op.
          if (pendingSelfLookup.dataSet) this.broadcastPlayerList(ListVerb.Change, pendingSelfLookup);
        } else {
          const requester = this.clients.get(info.playerId);
          if (requester) this.sendUnlessDeaf(requester, PacketType.PlayerInfo, encodePlayerInfoData(info));
        }
        break;
      }
      case RoomLinkPacketType.RsPlayerQueryResponse: {
        const response = decodeRsPlayerQueryResponseData(packet.body);
        const requester = this.clients.get(response.playerId);
        if (!requester) break;
        switch (response.queryType) {
          case PlayerQueryType.Buddy:
            this.sendUnlessDeaf(requester, PacketType.BuddyList, encodeBuddyListData(response.results));
            break;
          case PlayerQueryType.Order:
            this.sendUnlessDeaf(requester, PacketType.OrderList, encodeOrderListData(response.results));
            break;
          case PlayerQueryType.Search:
            this.sendUnlessDeaf(requester, PacketType.PlayerSearchList, encodePlayerSearchListData(response.results));
            break;
        }
        break;
      }
      case RoomLinkPacketType.RsUpdateBuddyResponse: {
        // update_client_buddy_list() (room_new/server_code.c): only reaches a client that's
        // locally connected to THIS room - if the updated player is elsewhere (a different
        // room, or offline), this silently no-ops, matching the original.
        const { playerId, buddies } = decodeRsUpdateBuddyResponseData(packet.body);
        const client = this.clients.get(playerId);
        if (!client) break;
        client.buddies = buddies;
        this.sendUnlessDeaf(client, PacketType.UpdatePlayerBuddyList, encodeUpdatePlayerBuddyListData(buddies));
        break;
      }
      case RoomLinkPacketType.RsGlobalMessage: {
        // send_room_message_to_player() (room_new/roomd_new.c's _rs_global_message_packet
        // case): the buddy-add/remove "X wants to be your buddy!" notice userd pushes to the
        // OTHER player, delivered exactly like every other system notice (sendSystem) -
        // silently no-ops if that player isn't connected to THIS room, matching the original's
        // find_client_from_player_id() lookup.
        const { playerId, message } = decodeRsGlobalMessageData(packet.body);
        const client = this.clients.get(playerId);
        if (client) this.sendSystem(client, message);
        break;
      }
      case RoomLinkPacketType.RsKickPlayer: {
        // A ban (not in the original): out of the room now, whether the account is here
        // with the game or from the site. Silently a no-op if they aren't in THIS room.
        const { playerId, message } = decodeRsKickPlayerData(packet.body);
        const client = this.clients.get(playerId);
        if (!client) break;
        this.sendSystem(client, message);
        this.kickPlayer(client, message);
        break;
      }
      case RoomLinkPacketType.RsUpdateOrderStatus: {
        // roomd_new.c's _rs_update_order_status_packet case -> send_order_update_to_player():
        // pushes the whole order roster (every member's id + online status) to the one member
        // this push is for, as _update_order_member_list_packet - silently a no-op if they're
        // not connected to THIS room, matching find_client_from_player_id().
        const { playerId, members } = decodeRsUpdateOrderStatusData(packet.body);
        const client = this.clients.get(playerId);
        if (client) this.sendUnlessDeaf(client, PacketType.UpdateOrderMemberList, encodeOrderMemberListData(members));
        break;
      }
      case RoomLinkPacketType.RsPlayerRoomList: {
        // send_room_list_to_client (room_new/server_code.c), with the per-client filtering
        // already done userd-side (see RsPlayerRoomListData) - just relay it, silently a no-op
        // if that player has left this room since.
        const { playerId, rooms } = decodeRsPlayerRoomListData(packet.body);
        const client = this.clients.get(playerId);
        if (client) this.sendUnlessDeaf(client, PacketType.RoomList, encodeRoomListData(rooms));
        break;
      }
      case RoomLinkPacketType.RsClientRanking: {
        // set_client_ranking (room_new/server_code.c:294-344), after a scored game: a changed
        // caste goes to that player as a _set_player_data_from_metaserver_packet
        // (send_message_to_player_in_room with their own id, so skipped while deaf). In this
        // one packet `ranking` is NONE'd along with `caste` for a guest or in an unranked
        // room, unlike toPlayerListEntry. The cached caste is updated either way.
        //
        // DEVIATION: everyone else in the room also gets a PlayerList Change for the player.
        // The original stops at the self-directed packet, so the rest of the room kept showing
        // the old caste until that player's next Change broadcast.
        const { playerId, stats, game } = decodeRsClientRankingData(packet.body);
        const client = this.clients.get(playerId);
        // Another game's caste: this client shows the one of the game it runs.
        if (!client || client.game !== game) break;
        const changed = client.caste !== stats.caste && client.dataSet;
        client.caste = stats.caste;
        if (changed) {
          const shown = client.isGuest || !isRankedRoom(this.options.entry) ? -1 : stats.caste;
          const entry = { ...this.toPlayerListEntry(client), ranking: shown, caste: shown };
          this.sendUnlessDeaf(client, PacketType.SetPlayerDataFromMetaserver, encodeSetPlayerDataFromMetaserverData(entry));
          this.broadcastPlayerList(ListVerb.Change, client, client);
        }
        break;
      }
      default:
        break;
    }
  }

  private sendToUserd(type: RoomLinkPacketType, body?: Buffer): void {
    this.roomLinkSocket?.write(buildShortPacket(type, body));
  }

  /** Logs unconditionally (not gated by DEBUG=true - see src/debug.ts) whenever a packet is
   * silently discarded by a guard instead of producing any reply. A dropped packet with no
   * log line is exactly what made a real client's stuck-forever room join hard to diagnose
   * here once already - a state-guard rejection left no trace at all, so from the logs
   * alone it looked like the server had simply done nothing in response to a valid packet. */
  private dropped(conn: RoomConnection, type: PacketType, reason: string): void {
    console.warn(`[room ${this.roomId}] conn ${conn.id} dropped ${packetTypeName(type)}: ${reason}`);
  }

  /** _user_not_logged_in_msg (ServerMessageCode.UserNotLoggedIn): the original's shared
   * rejection for a packet that requires room login sent before it, on server_code.c's
   * generic packet-handling path. Two handlers are deliberately not
   * routed through this: handleSetPlayerMode (sends the same message itself, from its own,
   * already-verified doc comment) and handleRequestFullUpdate (verified against the original
   * to reply with nothing at all pre-login, not this message). */
  private rejectNotLoggedIn(conn: RoomConnection, type: PacketType): void {
    this.dropped(conn, type, `not logged in yet (state=${RoomClientState[conn.state]})`);
    conn.send(PacketType.ServerMessage, encodeServerMessageData(ServerMessageCode.UserNotLoggedIn));
  }

  private sendStatusUpdate(): void {
    const playerCount = this.clients.size;
    const gameCount = this.games.size;
    this.sendToUserd(RoomLinkPacketType.RsUpdateRoomData, encodeRsUpdateRoomDataData({ playerCount, gameCount }));
  }

  // ---------------------------------------------------------------------------------------
  // player connections
  // ---------------------------------------------------------------------------------------

  private acceptPlayer(socket: Socket): void {
    // Matches handle_new_client() in the original: this is an accept-time cap on ALL open
    // connections (logged in or not), checked before any packet is even read - see
    // ROOM_PLAYER_LIMIT_SLOP's comment above.
    if (this.connections.size >= this.options.maximumPlayers + ROOM_PLAYER_LIMIT_SLOP) {
      socket.end(buildPacket(PacketType.ServerMessage, encodeServerMessageData(ServerMessageCode.RoomFull)));
      return;
    }
    // Before the slot cap counts it: one host's silent sockets can't fill the room.
    const release = this.pendingConnections.admit(socket.remoteAddress);
    if (!release) {
      console.warn(`[room ${this.roomId}] refused connection from ${socket.remoteAddress}: too many not logged in yet from that host`);
      socket.on('error', () => {});
      socket.destroy();
      return;
    }

    const conn = new RoomConnection(new SocketTransport(socket), (c, p) => this.handlePlayerPacket(c, p));
    this.connections.add(conn);
    this.pendingReleases.set(conn, release);
    console.log(`[room ${this.roomId}] conn ${conn.id} connected from ${conn.remoteAddress}`);

    // See ROOM_LOGIN_TIMEOUT_MS. destroy(), not disconnect(): a graceful end() would leave the
    // socket (and its slot) alive for as long as the peer declines to close its own half.
    const loginTimeoutMs = this.options.loginTimeoutMs ?? ROOM_LOGIN_TIMEOUT_MS;
    this.loginDeadlines.set(
      conn,
      setTimeout(() => {
        this.loginDeadlines.delete(conn);
        if (conn.state === RoomClientState.LoggedIn) return;
        console.log(`[room ${this.roomId}] conn ${conn.id} dropped - no room login within ${loginTimeoutMs}ms`);
        conn.destroy();
      }, loginTimeoutMs),
    );

    socket.on('close', () => this.handleDisconnect(conn));
    socket.on('error', (err) => console.error(`[room ${this.roomId}] conn ${conn.id} socket error: ${err.message}`));
  }

  // ---------------------------------------------------------------------------------------
  // web members (the site's room chat, webadmin/webRooms.ts)
  // ---------------------------------------------------------------------------------------

  /** Whether the accept-time cap (maximumPlayers + ROOM_PLAYER_LIMIT_SLOP) is reached. */
  get isFull(): boolean {
    return this.connections.size >= this.options.maximumPlayers + ROOM_PLAYER_LIMIT_SLOP;
  }

  /** The games hosted here right now, as the site shows them (GET /games/live). */
  liveGames(): LiveGame[] {
    return [...this.games.values()].map((game) => ({
      ...toWebGame(toGameListEntry(game), game.game === 'MYTH2'),
      ...webGameState(game),
      roomId: this.roomId,
      game: game.game,
    }));
  }

  /** Whether the account is in the room with a game client (not as a site member). */
  hasClient(playerId: number): boolean {
    const member = this.clients.get(playerId);
    return member !== undefined && !member.isWeb;
  }

  /** Enters a site visitor like a game client that logged in and uploaded its appearance: the same
   * finishLogin, self-lookup and handleSetPlayerData, so the room treats them as any member.
   * Admission (caste, country, ban, ...) is the caller's (webadmin/webRoomAdmission.ts), as userd's
   * is for a client; only what the room itself decides is checked here. */
  joinWebMember(transport: WebTransport, join: WebMemberJoin): { conn: RoomConnection } | { refused: string } {
    if (this.stopped) return { refused: 'That room is not running.' };
    if (this.isFull) return { refused: 'The room is full.' };
    if (this.clients.has(join.playerId)) return { refused: 'You are already in this room.' };

    const conn = new RoomConnection(transport, (c, p) => this.handlePlayerPacket(c, p));
    transport.selfPlayerId = join.playerId;
    transport.game = join.game;
    transport.onClose(() => this.handleDisconnect(conn));
    conn.isGuest = false;
    conn.allowAllRooms = join.allowAllRooms;
    conn.game = join.game;
    conn.playerId = join.playerId;
    this.connections.add(conn);
    this.finishLogin(conn, join.name);
    this.requestSelfInfo(conn);
    this.handleSetPlayerData(conn, join.playerData);
    transport.joining = false;
    this.webTransports.set(conn, transport);
    for (const game of this.games.values()) this.pushWebGameState(game);
    return { conn };
  }

  /** A site member's chat line, through the packet path a client's would take (handleChat): commands,
   * gag and mute apply as for anyone. `whisper` sends it as a private message (D12a). */
  chatFrom(conn: RoomConnection, chat: ChatMessageData, whisper?: { targetPlayerId: number; localEcho: boolean }): void {
    if (whisper) this.handleChat(conn, encodeDirectedMessageData({ ...chat, ...whisper }), true);
    else this.handleChat(conn, encodeChatMessageData(chat), false);
  }

  /** A site member leaves (their own request, the gateway's timers): Delete to the room, RsPlayerLeaveRoom to userd. */
  leave(conn: RoomConnection): void {
    conn.disconnect();
  }

  private clearLoginDeadline(conn: RoomConnection): void {
    // Logged in or gone: no longer pending either.
    this.pendingReleases.get(conn)?.();
    this.pendingReleases.delete(conn);
    const deadline = this.loginDeadlines.get(conn);
    if (deadline === undefined) return;
    clearTimeout(deadline);
    this.loginDeadlines.delete(conn);
  }

  private handleDisconnect(conn: RoomConnection): void {
    this.connections.delete(conn);
    this.webTransports.delete(conn);
    this.clearLoginDeadline(conn);
    if (conn.state === RoomClientState.LoggedIn) this.leaveRoom(conn);
    else {
      // Logged unconditionally (unlike leaveRoom's own log line, which names the player) so a connection that never
      // finishes room login, or that closes after already logging out (see LoggedOut/), still leaves a visible trace
      // instead of silently vanishing.
      console.log(`[room ${this.roomId}] conn ${conn.id} disconnected (state=${RoomClientState[conn.state]})`);
    }
  }

  /** remove_client_from_room's room-membership teardown (game/roster cleanup, in that order,
   * and the RsPlayerLeaveRoom notice to userd): run either when the socket actually closes (handleDisconnect) or, on
   * an explicit _logout_packet that leaves the socket open - so it's idempotent against running twice for the same
   * conn (a real logout followed
   * by the client's own socket close). */
  private leaveRoom(conn: RoomConnection): void {
    if (conn.state !== RoomClientState.LoggedIn) return;
    conn.state = RoomClientState.LoggedOut;

    this.clients.delete(conn.playerId);
    console.log(`[room ${this.roomId}] ${conn.name} (${conn.playerId}) left`);
    // Game first, then the player, like remove_client_from_room. Skipped during stop(): the
    // game-search socket is already destroyed, and the daemon drops this room's games itself.
    if (!this.stopped) this.handleRemoveGame(conn);
    // Nobody saw a player that never uploaded its data (a client kicked on entry).
    if (conn.dataSet) this.broadcastPlayerList(ListVerb.Delete, conn);

    // During stop() (see its doc comment), every logged-in client's RsPlayerLeaveRoom is
    // already sent proactively before roomLinkSocket is closed - this handler still runs
    // afterward (each conn.destroy() there fires this same 'close' handler), so skip sending
    // it again into an already-ended socket.
    if (!conn.isGuest && !this.stopped) {
      this.sendToUserd(RoomLinkPacketType.RsPlayerLeaveRoom, encodeRsPlayerLeaveRoomData({ playerId: conn.playerId, roomId: this.roomId }));
    }
  }

  private handlePlayerPacket(conn: RoomConnection, packet: RawPacket): void {
    switch (packet.type) {
      case PacketType.RoomLogin:
        this.handleRoomLogin(conn, packet.body);
        break;
      case PacketType.SetPlayerData:
        this.handleSetPlayerData(conn, packet.body);
        break;
      case PacketType.RoomBroadcast:
        this.handleChat(conn, packet.body, false);
        break;
      case PacketType.DirectedData:
        this.handleChat(conn, packet.body, true);
        break;
      case PacketType.SetPlayerMode:
        this.handleSetPlayerMode(conn, packet.body);
        break;
      case PacketType.RequestFullUpdate:
        this.handleRequestFullUpdate(conn);
        break;
      case PacketType.CreateGame:
        this.handleCreateGame(conn, packet.body);
        break;
      case PacketType.RemoveGame:
        this.handleRemoveGame(conn);
        break;
      case PacketType.GamePlayerList:
        this.handleGamePlayerList(conn, packet.body);
        break;
      case PacketType.StartGame:
        this.handleStartGame(conn, packet.body);
        break;
      case PacketType.ResetGame:
        this.handleResetGame(conn);
        break;
      case PacketType.GameScore:
        this.handleGameScore(conn, packet.body);
        break;
      case PacketType.GamePlayerTeamList:
        this.handleGamePlayerTeamList(conn, packet.body);
        break;
      case PacketType.FilmHeader:
        this.handleFilmHeader(conn, packet.body);
        break;
      case PacketType.FilmCommand:
        this.handleFilmCommand(conn, packet.body);
        break;
      case PacketType.FilmEnd:
        this.handleFilmEnd(conn, packet.body);
        break;
      case PacketType.PlayerInfoQuery:
        this.handlePlayerInfoQuery(conn, packet.body);
        break;
      case PacketType.BuddyQuery:
        this.handleBuddyQuery(conn);
        break;
      case PacketType.UpdateBuddy:
        this.handleUpdateBuddy(conn, packet.body);
        break;
      case PacketType.OrderQuery:
        this.handleOrderQuery(conn);
        break;
      case PacketType.PlayerSearchQuery:
        this.handlePlayerSearchQuery(conn, packet.body);
        break;
      case PacketType.UpdatePlayerInformation:
        this.handleUpdatePlayerInformation(conn, packet.body);
        break;
      case PacketType.GameSearchQuery:
        this.handleGameSearchQuery(conn, packet.body);
        break;
      case PacketType.Keepalive:
        break; // RoomConnection.handleData already reset the idle/missed-ping tracking
      case PacketType.Logout:
        // server_code.c: remove_client_from_room's teardown runs (see leaveRoom), then
        // _logout_successful_msg, with the socket itself left open - the client closes its
        // own side afterward. This port used to just disconnect it.
        this.leaveRoom(conn);
        conn.send(PacketType.ServerMessage, encodeServerMessageData(ServerMessageCode.LogoutSuccessful));
        break;
      case PacketType.SessionKey:
        this.handleSessionKey(conn, packet.body);
        break;
      default:
        // server_code.c:1326-1351: an unrecognized packet type disconnects the client.
        // This port used to just log it and keep the connection open.
        // Traffic capture keeps the client instead - it's what's being watched (trafficCapture.ts).
        if (conn.capture) {
          console.log(`[room ${this.roomId}] conn ${conn.id} unknown packet type ${packetTypeName(packet.type)} - traffic capture on, keeping connection`);
          conn.capture.note(`unknown packet type ${packet.type} kept (would have disconnected)`);
          break;
        }
        console.log(`[room ${this.roomId}] conn ${conn.id} unknown packet type ${packetTypeName(packet.type)}, disconnecting`);
        conn.disconnect();
    }
  }

  /** "_MYTHDEV" session-key handshake - see server/UserServer.ts's identical handler and
   * protocol/sessionEncryption.ts. room_new/server_code.c does this on the client<->room
   * socket too, independently of userd's login socket. */
  private handleSessionKey(conn: RoomConnection, body: Buffer): void {
    const theirPublicKey = body.subarray(0, SESSION_KEY_SIZE);
    const { publicKey, privateKey } = generateDhKeyPair();
    const sessionKey = deriveSessionKey(privateKey, theirPublicKey);
    conn.send(PacketType.SessionKey, publicKey);
    conn.sessionKey = sessionKey;
  }

  private handleRoomLogin(conn: RoomConnection, body: Buffer): void {
    if (conn.state !== RoomClientState.AwaitingLogin) {
      this.dropped(conn, PacketType.RoomLogin, `already ${RoomClientState[conn.state]}`);
      return;
    }

    const { token, name } = decodeRoomLoginData(body);
    debugLog(`[room ${this.roomId}] conn ${conn.id} decoded room_login_data: name="${name}" isGuestToken=${isGuestToken(token)}`);

    if (isGuestToken(token)) {
      if (!this.versionAllowed(conn, tokenGame(token), tokenApplicationVersion(token))) return;
      if (!this.admit(conn, isDemoGuestToken(token), false)) return;
      conn.game = tokenGame(token);
      conn.isGuest = true;
      conn.playerId = nextGuestPlayerId++;
      this.finishLogin(conn, name || `guest${conn.playerId}`);
      return;
    }

    // While capturing traffic the token isn't pinned to its address (trafficCapture.ts).
    const payload = authenticateToken(captureTokenHost(token, conn.host), Math.floor(Date.now() / 1000), token, this.options.tokenSecret);
    if (!payload) {
      console.log(`[room ${this.roomId}] conn ${conn.id} rejected: invalid/expired authentication token`);
      conn.send(PacketType.ServerMessage, encodeServerMessageData(ServerMessageCode.LoginFailedBadUserOrPassword));
      conn.disconnect();
      return;
    }

    if (!this.versionAllowed(conn, payload.game, payload.applicationVersion)) return;
    if (!this.admit(conn, (payload.flags & TOKEN_FLAG_DEMO) !== 0, (payload.flags & TOKEN_FLAG_ALLOW_ALL_ROOMS) !== 0)) return;
    conn.isGuest = false;
    conn.game = payload.game;
    conn.playerId = payload.userId;
    this.finishLogin(conn, name);

    // Matches the original exactly: login completes synchronously for real accounts too
    // (_room_login_successful_packet only ever needed playerId/maximumPlayers - see
    // build_room_login_successful_packet) - the account's display name/admin flag/order/
    // caste are fetched from userd as a fire-and-forget background request
    // (build_rs_request_ranking_packet in the original) that does NOT block completing
    // login, resolved later in handleUserdPacket's RsPlayerInfoReply case.
    //
    // This used to block finishLogin on this round trip instead. A real client sends
    // _set_player_data_packet immediately after _room_login_packet, without waiting for
    // _room_login_successful_packet - blocking here created a race where that packet
    // arrived while conn.state was still AwaitingLogin and got silently dropped by
    // handleSetPlayerData's login-state guard, leaving the client stuck with no reply at
    // all.
    this.requestSelfInfo(conn);
  }

  /** The background lookup of the account's admin flag, order, caste and buddies (see handleRoomLogin's
   * comment), answered in handleUserdPacket's RsPlayerInfoReply case. */
  private requestSelfInfo(conn: RoomConnection): void {
    this.pendingPlayerInfo.set(conn.playerId, conn);
    this.sendToUserd(
      RoomLinkPacketType.RsPlayerInfoRequest,
      encodeRsPlayerInfoRequestData({ requesterId: conn.playerId, requestedPlayerId: conn.playerId, game: conn.game }),
    );
  }

  /** The room-side minimum version check (not in the original): userd checks the
   * version at login, but a token lives 2 days (a guest's has no expiry), so a minimum raised since is checked again
   * here, against the version userd recorded in the token. Same refusal as userd's: code 2, then a disconnect. A token
   * from before the version was recorded carries 0, so it only passes while its game has no minimum. */
  private versionAllowed(conn: RoomConnection, game: GameName, applicationVersion: number): boolean {
    const minimum = this.minimumVersions[game];
    if (applicationVersion >= minimum) return true;
    console.log(`[room ${this.roomId}] conn ${conn.id} rejected: ${game} application version ${applicationVersion} (minimum ${minimum})`);
    conn.send(PacketType.ServerMessage, encodeServerMessageData(ServerMessageCode.LoginFailedInvalidVersion));
    conn.disconnect();
    return false;
  }

  /** Demo-room admission (rooms/demoRooms.ts), from what userd put in the token: a demo client
   * only enters a demo room, anyone else only a regular one, staff either. Refuses with a
   * ServerMessage and a disconnect; records staff for the game-search relay. */
  private admit(conn: RoomConnection, isDemo: boolean, allowAllRooms: boolean): boolean {
    if (!mayEnterRoom(this.roomId, isDemo, allowAllRooms)) {
      console.log(`[room ${this.roomId}] conn ${conn.id} rejected: ${isDemo ? 'demo' : 'regular'} client may not enter this room`);
      conn.send(PacketType.ServerMessage, encodeServerMessageData(ServerMessageCode.UnknownGameType));
      conn.disconnect();
      return false;
    }
    conn.allowAllRooms = allowAllRooms;
    conn.isDemo = isDemo;
    return true;
  }

  private finishLogin(conn: RoomConnection, name: string): void {
    // Matches player_in_room() in the original's handle_room_login: the same account can't
    // be in the same room from two connections at once. Rejects the *new* connection only -
    // the existing session is untouched, and (per the original) this doesn't disconnect the
    // new socket, just leaves it in AwaitingLogin so it can retry.
    //
    // Not in the original (web members): a game client wins over the same account's site
    // member, who is kicked, so a browser tab never locks anyone out of the game.
    const existing = this.clients.get(conn.playerId);
    if (existing?.isWeb && !conn.isWeb) this.kickPlayer(existing, WEB_TAKEOVER_NOTICE);
    else if (existing) {
      conn.send(PacketType.ServerMessage, encodeServerMessageData(ServerMessageCode.AccountAlreadyLoggedIn));
      return;
    }

    conn.name = name;
    conn.state = RoomClientState.LoggedIn;
    this.clients.set(conn.playerId, conn);
    this.clearLoginDeadline(conn);

    conn.send(PacketType.RoomLoginSuccessful, encodeRoomLoginSuccessfulData({ playerId: conn.playerId, maximumPlayers: this.options.maximumPlayers }));

    // Matches the original's handle_room_login: on success, response_code is set to
    // _login_successful_msg and unconditionally passed through send_response(), which sends
    // a _server_message_packet - this isn't just cosmetic, a real client's login state
    // machine waits for it before it will proceed past the login screen.
    conn.send(PacketType.ServerMessage, encodeServerMessageData(ServerMessageCode.LoginSuccessful));

    // Player-list and game-list sync (telling others about this player, and this player about everyone else including
    // themselves) does NOT happen here - it happens once this connection's first _set_player_data_packet arrives
    // (handleSetPlayerData), exactly like the original's handle_set_player_data. A player is invisible to everyone
    // (including themselves) in the room's player list until they've uploaded their own data -
    

    this.sendSystem(conn, roomWelcome(this.roomId));
    this.sendSystem(conn, this.motd);
    this.sendSystem(conn, roomCountryNotice(this.options.entry.countryCode));
    this.sendSystem(conn, roomDemoNotice(this.roomId));
    if (this.muted) this.sendSystem(conn, MUTED_NOTICE);

    console.log(`[room ${this.roomId}] ${conn.name} (${conn.playerId}) logged in${conn.isGuest ? ' as guest' : ''}`);

    if (!conn.isGuest) {
      this.sendToUserd(RoomLinkPacketType.RsPlayerEnterRoom, encodeRsPlayerEnterRoomData({ playerId: conn.playerId, roomId: this.roomId }));
    }
  }

  private broadcastPlayerList(verb: ListVerb, player: RoomConnection, except?: RoomConnection): void {
    const body = encodePlayerListData([{ verb, player: this.toPlayerListEntry(player) }]);
    for (const client of this.clients.values()) {
      if (client !== except) this.sendUnlessDeaf(client, PacketType.PlayerList, body);
    }
  }

  /** synchronize_player_list(client, player_id, 0, _add_player_verb): everyone in the room as
   * Adds, in one packet, sent only if it isn't empty. Matches synchronize_player_list's
   * `if(player->player_data_size)` guard: a client who hasn't uploaded any data of their own
   * yet is skipped entirely, not included with an empty blob - "because you could get a
   * player list packet before you are logged in" per the original's own comment. */
  private sendFullPlayerList(conn: RoomConnection): void {
    const everyone = [...this.clients.values()].filter((c) => c.dataSet).map((c) => ({ verb: ListVerb.Add, player: this.toPlayerListEntry(c) }));
    if (everyone.length > 0) this.sendUnlessDeaf(conn, PacketType.PlayerList, encodePlayerListData(everyone));
  }

  /** synchronize_game_list(client, player_id, 0, _add_game_verb): every game in the room as
   * Adds, in one packet, sent only if there is at least one. */
  private sendFullGameList(conn: RoomConnection): void {
    if (this.games.size === 0) return;
    const games = [...this.games.values()].map((game) => ({ verb: ListVerb.Add, game: toGameListEntry(game) }));
    this.sendUnlessDeaf(conn, PacketType.GameList, encodeGameListData(games));
  }

  /** metaserver_player_aux_data field-filling, matching handle_set_player_data/
   * synchronize_player_list in the original: `ranking` is unconditionally the player's own
   * caste, `caste` is NONE'd out for a guest or in an unranked room. */
  private toPlayerListEntry(conn: RoomConnection): PlayerListEntry {
    let flags = 0;
    if (conn.isAdmin) flags |= AUX_PLAYER_IS_ADMIN;
    if (conn.isGuest) flags |= AUX_PLAYER_ANONYMOUS;
    if (conn.isBungieEmployee) flags |= AUX_PLAYER_BUNGIE_ICON;

    return {
      playerId: conn.playerId,
      flags,
      ranking: conn.caste,
      roomId: this.roomId,
      caste: conn.isGuest || !isRankedRoom(this.options.entry) ? -1 : conn.caste,
      order: conn.orderIndex,
      playerData: conn.playerData,
    };
  }

  /** _set_player_data_packet (client -> room): the client's own opaque appearance/identity
   * blob (see PlayerListEntry's doc comment). Stores it (RoomConnection.screenName reads the
   * screen name back out of it for name-based remote commands), then matches
   * handle_set_player_data's two branches in the original exactly:
   *
   * - **First time** (conn.dataSet was false - mirrors CLIENT_DATA_SET): tells every OTHER
   *   client in the room about this newcomer (their data is already populated at this
   *   point, so - unlike this port's old room-login-time broadcast - existing clients never
   *   see an empty blob for a new player), batch-sends THIS client a single player_list
   *   packet covering everyone in the room including their own now-complete entry (a real
   *   client needs to see itself in a player list to consider the room joined), then
   *   confirms with a self-directed set_player_data_from_metaserver_packet echo.
   * - **Later calls** (e.g. changed appearance mid-session): just a PlayerList Change
   *   broadcast to everyone including the sender - no separate self-echo this time. */
  private handleSetPlayerData(conn: RoomConnection, body: Buffer): void {
    if (conn.state !== RoomClientState.LoggedIn) {
      this.rejectNotLoggedIn(conn, PacketType.SetPlayerData);
      return;
    }
    if (body.length > MAXIMUM_METASERVER_PLAYER_DATA_SIZE) {
      // matches the original's bounds check
      this.dropped(conn, PacketType.SetPlayerData, `body too large (${body.length} > ${MAXIMUM_METASERVER_PLAYER_DATA_SIZE} bytes)`);
      return;
    }

    conn.playerData = body;

    if (!conn.dataSet) {
      conn.dataSet = true;
      this.broadcastPlayerList(ListVerb.Add, conn, conn);
      this.sendFullPlayerList(conn);
      // synchronize_game_list comes here, not at room login (server_code.c:1573).
      this.sendFullGameList(conn);
      this.sendUnlessDeaf(conn, PacketType.SetPlayerDataFromMetaserver, encodeSetPlayerDataFromMetaserverData(this.toPlayerListEntry(conn)));
    } else {
      this.broadcastPlayerList(ListVerb.Change, conn);
    }
  }

  /** _set_player_mode_packet: the client's own deafness toggle, the only thing that sets or
   * clears isDeaf (handle_set_player_mode_packet, room_new/server_code.c:1812). A real client
   * goes deaf when it leaves the lobby for a game and back to listening when it returns. Like
   * the original, a mode outside PlayerMode disconnects the client, and a client that isn't
   * logged in yet gets _user_not_logged_in_msg. */
  private handleSetPlayerMode(conn: RoomConnection, body: Buffer): void {
    if (conn.state !== RoomClientState.LoggedIn) {
      conn.send(PacketType.ServerMessage, encodeServerMessageData(ServerMessageCode.UserNotLoggedIn));
      return;
    }
    const { mode } = decodeSetPlayerModeData(body);
    if (mode !== PlayerMode.Listening && mode !== PlayerMode.Deaf) {
      console.log(`[room ${this.roomId}] conn ${conn.id} sent an invalid player mode ${mode}, disconnecting`);
      conn.destroy();
      return;
    }
    conn.isDeaf = mode === PlayerMode.Deaf;
    console.log(`[room ${this.roomId}] ${conn.name} (${conn.playerId}) set their deafness to ${conn.isDeaf}`);
  }

  /** _request_full_update_packet: re-sends the whole player list, then the whole game
   * list, like handle_request_full_update_packet/send_full_update_to_client
   * (room_new/server_code.c:1850-1872, :2302-2314). A deaf client gets nothing, and one that
   * isn't logged in only gets a log line - no reply and no disconnect, as in the original. */
  private handleRequestFullUpdate(conn: RoomConnection): void {
    if (conn.state !== RoomClientState.LoggedIn) {
      this.dropped(conn, PacketType.RequestFullUpdate, 'not logged in');
      return;
    }
    if (conn.isDeaf) return;
    this.sendFullPlayerList(conn);
    this.sendFullGameList(conn);
  }

  // ---------------------------------------------------------------------------------------
  // chat / remote commands
  // ---------------------------------------------------------------------------------------

  private handleChat(conn: RoomConnection, body: Buffer, directed: boolean): void {
    if (conn.state !== RoomClientState.LoggedIn) {
      this.rejectNotLoggedIn(conn, directed ? PacketType.DirectedData : PacketType.RoomBroadcast);
      return;
    }

    // Spoof-proofing: always overwrite the sender id with the connection's real playerId,
    // exactly like handle_room_broadcast_packet in the original.
    if (directed) {
      const data = decodeDirectedMessageData(body);
      // The target of a command is the inner chat packet's selected_player_id, not the
      // whisper's recipient (handle_directed_data_packet hands the chat body to
      // handle_remote_command, server_code.c:1765-1775).
      if (data.message.startsWith('.')) {
        if (handleRemoteCommand(this, conn, data.message, data.selectedPlayerId)) return;
      }
      const blocked = this.chatBlockedReason(conn);
      if (blocked) {
        this.sendSystem(conn, blocked);
        return;
      }
      // Relayed as the client's own packet, sender id stamped: to a non-deaf target,
      // and echoed with local_echo cleared even if that target is gone.
      const relayed = stampDirectedDataSender(body, conn.playerId);
      const target = this.clients.get(data.targetPlayerId);
      if (target) this.sendUnlessDeaf(target, PacketType.DirectedData, relayed);
      if (data.localEcho && data.targetPlayerId !== conn.playerId) {
        this.sendUnlessDeaf(conn, PacketType.DirectedData, clearDirectedDataEcho(relayed));
      }
    } else {
      const data = decodeChatMessageData(body);
      if (data.message.startsWith('.')) {
        if (handleRemoteCommand(this, conn, data.message, data.selectedPlayerId)) return;
      }
      const blocked = this.chatBlockedReason(conn);
      if (blocked) {
        this.sendSystem(conn, blocked);
        return;
      }
      // Only the id: the client's own playerName goes out as sent, like the original.
      const outgoing = encodeChatMessageData({ ...data, playerId: conn.playerId });
      for (const client of this.clients.values()) {
        this.sendUnlessDeaf(client, PacketType.RoomBroadcast, outgoing);
      }
    }
  }

  /** Why `conn`'s room chat or whisper must not go out, or null if it may. A gag is the more
   * specific reason, so it wins over the room mute; admins are exempt from the mute. */
  private chatBlockedReason(conn: RoomConnection): string | null {
    if (conn.isGagged) return 'You have been gagged.';
    if (this.muted && !conn.isAdmin) return MUTED_NOTICE;
    return null;
  }

  /** Used both for admin/system notices and for command replies - always private to one
   * conn. Matches send_room_message_to_player(): a dedicated _message_of_the_day_packet
   * (NOT a chat packet - the original uses this same mechanism for the room's actual MOTD
   * and for every remote-command reply/gag/kick notice alike), gated on the target not
   * being deaf (see sendUnlessDeaf) and a non-empty message. A real client can't parse
   * this port's simplified chat encoding, so sending these as
   * _room_broadcast_packet - as this port previously did - left every system notice
   * unparseable by a real client. */
  sendSystem(conn: RoomConnection, text: string): void {
    if (!text) return;
    this.sendUnlessDeaf(conn, PacketType.MessageOfTheDay, encodeMessageOfTheDayData(text));
  }

  /** The `.announce` admin command's request half (rooms/remoteCommands.ts) - this port's own
   * addition, no original equivalent. Asks userd
   * to broadcast `message` back out to every currently-connected room, including this one, the
   * same way RoomLinkServer.broadcastAnnounce() already does for the webadmin an/announce
   * command and change_motd's pushNow. Fire-and-forget, like every other roomd -> userd push. */
  requestAnnounce(message: string): void {
    this.sendToUserd(RoomLinkPacketType.RsRequestAnnounce, encodeRsRequestAnnounceData({ message }));
  }

  /** send_message_to_player_in_room() (room_new/server_code.c:627): every push the room
   * makes on its own - chat, player/game list sync, notices, query replies - skips a deaf
   * client. Direct replies to the client's own request that the original sends with
   * add_packet_to_outgoing_buffer (server messages, login, the session key) use conn.send. */
  private sendUnlessDeaf(conn: RoomConnection, type: PacketType, body: Buffer): void {
    if (!conn.isDeaf) conn.send(type, body);
  }

  /** `.message` - send_chat_message's directed case (room_new/server_code.c:2611-2670): a
   * _room_broadcast_packet built by the room in the sender's primary color, pushed to the
   * target even if deaf and echoed to the sender. Runs before any gag check, so a gagged
   * player can still use it. */
  sendMessage(from: RoomConnection, to: RoomConnection, text: string): void {
    const chat = encodeChatMessageData({
      playerId: from.playerId,
      playerName: from.screenName,
      message: text,
      color: decodeMythPlayerPrimaryColor(from.playerData),
      flags: CHAT_MESSAGE_DIRECTED_FLAG,
      selectedPlayerId: to.playerId,
    });
    to.send(PacketType.RoomBroadcast, chat);
    if (to !== from) from.send(PacketType.RoomBroadcast, chat);
  }

  get isMuted(): boolean {
    return this.muted;
  }

  /** `.mute` - this port's own addition. Kept
   * on the room rather than the connection, so it outlives rejoins, and persisted by userd
   * (rooms.muted), so it outlives a room restart too. */
  setMuted(muted: boolean, by: string): void {
    if (this.muted === muted) return;
    this.muted = muted;
    this.sendToUserd(RoomLinkPacketType.RsRoomMutedChanged, encodeRsRoomMutedChangedData({ muted }));
    console.log(`[room ${this.roomId}] ${muted ? 'muted' : 'unmuted'} by ${by}`);
    const notice = muted ? 'An admin has muted this room.' : 'This room is no longer muted.';
    for (const client of this.clients.values()) this.sendSystem(client, notice);
  }

  gagPlayer(target: RoomConnection, gag: boolean): void {
    target.isGagged = gag;
  }

  /** boot_player (server_code.c:900-920): _you_just_got_blammed_sucka_packet with the reason,
   * sent even to a deaf client, then the drop. The original drops a booted client at its next
   * ping pass; this port ends the socket right away, which still flushes the packet first. */
  kickPlayer(target: RoomConnection, reason: string): void {
    target.isBooted = true;
    target.send(PacketType.YouJustGotBlammedSucka, encodeYouJustGotBlammedSuckaData(reason));
    target.disconnect();
    // Out of the room's lists now, not when the peer gets round to closing its socket.
    this.leaveRoom(target);
  }

  // ---------------------------------------------------------------------------------------
  // games
  // ---------------------------------------------------------------------------------------

  private handleCreateGame(conn: RoomConnection, body: Buffer): void {
    if (conn.state !== RoomClientState.LoggedIn) {
      this.rejectNotLoggedIn(conn, PacketType.CreateGame);
      return;
    }
    const data = decodeCreateGameData(body);
    // Matches the original's upper bound (MAXIMUM_METASERVER_GAME_DATA_SIZE) - unlike the
    // original, this doesn't enforce the 512-byte minimum, since this port's own test
    // client doesn't build a real Myth-engine game-data blob (see CreateGameData's doc
    // comment).
    if (data.gameData.length > MAXIMUM_METASERVER_GAME_DATA_SIZE) {
      this.dropped(conn, PacketType.CreateGame, `gameData too large (${data.gameData.length} > ${MAXIMUM_METASERVER_GAME_DATA_SIZE} bytes)`);
      return;
    }

    const existing = [...this.games.values()].find((g) => g.creatingPlayerId === conn.playerId);
    const game: GameRecord = existing ?? {
      gameId: this.nextGameId++,
      creatingPlayerId: conn.playerId,
      host: conn.host,
      port: data.port,
      order: data.order,
      version: 0,
      gameData: data.gameData,
      playerIds: [conn.playerId],
      ranked: isRankedRoom(this.options.entry),
      game: conn.game,
      classification: GameClassification.UnrankedNormal,
      startedAt: null,
      gameTimeInSeconds: null,
      scoreReports: new Map(),
      scoreReported: false,
      teams: [],
      film: null,
      filmFile: '',
    };
    game.port = data.port;
    game.gameData = data.gameData;
    // add_game_to_room and change_game_in_room both (re)classify from the packet's `order`
    // (room_new/server_code.c:2034-2137), so a change can turn an order game into a normal one.
    game.order = data.order;
    // Not in the original: a ranked room's game that breaks the ranked rules (rooms/rankedRules.ts; the client only
    // enforces them in its own host dialog) is classified unranked, so it never moves ranked points.
    const tournament = this.options.entry.tournamentRoom !== 0;
    const ruleBreak = isRankedRoom(this.options.entry) && !tournament ? rankedRuleBreak(data.gameData) : undefined;
    const ranked = isRankedRoom(this.options.entry) && !ruleBreak;
    // Logged when it changes; the host resends CreateGame with every change of the game.
    if (ruleBreak && (!existing || existing.ranked)) console.log(`[room ${this.roomId}] game ${game.gameId} is unranked: it breaks the ranked-room rules (${ruleBreak})`);
    game.ranked = ranked;
    game.classification = classifyGame(game.ranked, tournament, data.order);

    this.games.set(game.gameId, game);
    conn.gameId = game.gameId;
    this.broadcastGameList(existing ? ListVerb.Change : ListVerb.Add, game);
    if (!existing) this.sendStatusUpdate(); // the open-game count changed: tell userd now, not at the next timer tick
  }

  /** Remove, start and reset (below) all act on conn.gameId, which only the game's creator
   * has (see RoomConnection.gameId), so they're host-only, like the original's
   * handle_remove_game_packet/handle_start_game_packet/handle_reset_game_packet. Also run
   * when the host leaves (handleDisconnect). */
  private handleRemoveGame(conn: RoomConnection): void {
    const game = this.games.get(conn.gameId);
    if (!game) return;
    this.discardFilm(game, 'the game was removed');
    this.games.delete(game.gameId);
    conn.gameId = 0;
    this.broadcastGameList(ListVerb.Delete, game);
    this.sendStatusUpdate();
  }

  /** _game_player_list_packet: the host's roster for its game - which is what decides who
   * may report that game's score (handleGameScore), so it's guarded like
   * handle_game_player_list_packet (room_new/server_code.c): the sender must be logged in, a
   * sender already in a game always targets that game, and only players currently logged in
   * to this room are added (get_logged_in_player_id_stats); re-setting it clears any score
   * reports (reset_player_list).
   *
   * DEVIATION (hardening): additionally, only the game's own creator may set its roster. The
   * original lets any logged-in player with no game of their own rewrite any game's roster by
   * id - which would let two outsiders write themselves into a game and then "agree" on its
   * score. */
  private handleGamePlayerList(conn: RoomConnection, body: Buffer): void {
    if (conn.state !== RoomClientState.LoggedIn) {
      this.rejectNotLoggedIn(conn, PacketType.GamePlayerList);
      return;
    }
    const { gameId, playerIds } = decodeGamePlayerListData(body);
    const game = this.games.get(conn.gameId || gameId);
    if (!game) return;
    if (game.creatingPlayerId !== conn.playerId) {
      this.dropped(conn, PacketType.GamePlayerList, `not the host of game ${game.gameId}`);
      return;
    }
    game.playerIds = [...new Set(playerIds)].filter((playerId) => this.clients.has(playerId));
    game.scoreReports.clear();
    // No game-list Change: the roster isn't part of a game-list entry, and
    // handle_game_player_list_packet broadcasts nothing (server_code.c:1874-1915).
    this.pushWebGameState(game);
  }

  /** handle_start_game_packet (room_new/server_code.c:1943-1990): stamps the start time and
   * keeps game_time_in_seconds as the game's length, or NONE (null here) when it isn't > 0 -
   * an infinite game. toGameListEntry turns the two into seconds_remaining. */
  private handleStartGame(conn: RoomConnection, body: Buffer): void {
    const game = this.games.get(conn.gameId);
    if (!game) return;
    const { gameTimeInSeconds } = decodeStartGameData(body);
    // A new start is a new film: the host streams its header right after this packet.
    this.discardFilm(game, 'the game was started again');
    game.teams = [];
    game.startedAt = Date.now();
    game.gameTimeInSeconds = gameTimeInSeconds > 0 ? gameTimeInSeconds : null;
    // Not in the original (it sends game search nothing on a start): game alerts need to know the game is no
    // longer open. The room's own clients get no game-list change, as before.
    this.sendGameSearchUpdate(ListVerb.Change, toGameListEntry(game), game.ranked, game.game, true);
    this.pushWebGameState(game);
  }

  private handleResetGame(conn: RoomConnection): void {
    const game = this.games.get(conn.gameId);
    if (!game) return;
    game.startedAt = null;
    game.gameTimeInSeconds = null;
    this.discardFilm(game, 'the game was reset');
    // reset_game_for_new_round(): a new round starts with a clean slate of reports and can be
    // scored again.
    game.scoreReports.clear();
    game.scoreReported = false;
    game.filmFile = '';
    this.pushWebGameState(game);
  }

  /** _game_score_packet: one game member's own report of the result. Matches
   * handle_game_score_packet + report_standings_for_game (room_new/server_code.c, games.c) and
   * find_good_standings_for_game (users_new/game_evaluator.c): the sender must be logged in
   * and on the game's roster, only their first report per round counts, and the game is only
   * scored - forwarded to userd, once - when two members' reports agree. The room forwards
   * both agreeing reports' raw standings, the earlier first, with the roster; userd does the
   * scoring itself, including skipping unranked, order and tournament games (RsScoreGameData in
   * types.ts).
   *
   * The body is the real game_id + bungie_net_game_standings. A body
   * shorter than the struct is dropped rather than decoded, and doesn't use up the sender's
   * report.
   *
   * Deviations (hardening): agreement also requires the same team membership and places (the
   * original only compares game_ended_code/version/player count - see sameScoreReport); only
   * real accounts' reports count toward agreement (a guest socket is free, so one account
   * plus one guest could otherwise farm points); and a lone report never scores, even in a
   * one-player game (the original's player_count == 1 shortcut). */
  private handleGameScore(conn: RoomConnection, body: Buffer): void {
    if (conn.state !== RoomClientState.LoggedIn) {
      this.rejectNotLoggedIn(conn, PacketType.GameScore);
      return;
    }
    if (body.length < GAME_SCORE_PACKET_SIZE) {
      this.dropped(conn, PacketType.GameScore, `body is ${body.length} bytes, expected ${GAME_SCORE_PACKET_SIZE}`);
      return;
    }
    const data = decodeGameScoreData(body);
    const game = this.games.get(conn.gameId || data.gameId);
    if (!game) {
      this.dropped(conn, PacketType.GameScore, `no such game ${conn.gameId || data.gameId}`);
      return;
    }
    if (!game.playerIds.includes(conn.playerId)) {
      this.dropped(conn, PacketType.GameScore, `not a player in game ${game.gameId}`);
      return;
    }
    if (game.scoreReported) {
      this.dropped(conn, PacketType.GameScore, `game ${game.gameId} already scored`);
      return;
    }
    if (game.scoreReports.has(conn.playerId)) {
      this.dropped(conn, PacketType.GameScore, `already reported game ${game.gameId}`);
      return;
    }
    if (conn.isGuest) {
      this.dropped(conn, PacketType.GameScore, 'guest reports do not count toward scoring');
      return;
    }

    const report = { reporterId: conn.playerId, standings: data.standings };
    game.scoreReports.set(conn.playerId, report);

    const agreed = [...game.scoreReports.values()].find((other) => other.reporterId !== conn.playerId && sameScoreReport(other.standings, report.standings));
    if (!agreed) return;

    game.scoreReported = true;
    // A demo room never scores: the reports are accepted (the client expects no reply) but nothing
    // is forwarded. A demo client on the roster of a regular room voids the game at userd.
    if (isDemoRoom(this.roomId)) return;
    const demo = game.playerIds.some((playerId) => this.clients.get(playerId)?.isDemo);
    // A roster player running another game than the host's gets nothing, like a player off the roster
    //: they still count toward team size from the standings.
    const rosterIds = game.playerIds.filter((playerId) => this.clients.get(playerId)?.game === game.game);
    const { gameName, mapName } = this.describeGame(game);
    this.sendToUserd(
      RoomLinkPacketType.RsScoreGame,
      encodeRsScoreGameData({
        gameClassification: game.classification,
        game: game.game,
        rosterIds,
        reports: [agreed, report],
        demo,
        mapName: mapName.slice(0, NETWORK_MAP_NAME_LENGTH),
        gameName: gameName.slice(0, NETWORK_GAME_NAME_LENGTH),
        filmFile: game.filmFile,
      }),
    );
  }

  // ---------------------------------------------------------------------------------------
  // films (not in the original - Myth II 1.8.x)
  // ---------------------------------------------------------------------------------------

  /** Whether this room advertises itself as a Films room from now on. */
  setFilms(films: boolean): void {
    this.filmsEnabled = films;
  }

  get films(): boolean {
    return this.filmsEnabled;
  }

  /** _game_player_team_list_packet (123): each game member's copy of the roster with teams,
   * sent right after the start - kept for the game's film record. Only a player on the
   * game's roster may send it, and only roster players are kept. Nothing is sent back. */
  private handleGamePlayerTeamList(conn: RoomConnection, body: Buffer): void {
    if (conn.state !== RoomClientState.LoggedIn) {
      this.rejectNotLoggedIn(conn, PacketType.GamePlayerTeamList);
      return;
    }
    const data = decodeGamePlayerTeamListData(body);
    const game = this.games.get(conn.gameId || data.gameId);
    if (!game || !game.playerIds.includes(conn.playerId)) {
      this.dropped(conn, PacketType.GamePlayerTeamList, `not a player in game ${conn.gameId || data.gameId}`);
      return;
    }
    game.teams = data.players.filter((player) => game.playerIds.includes(player.playerId));
  }

  /** The host's own game, while it may stream a film: logged in, hosting (conn.gameId is only
   * ever the creator's), started. */
  private filmGame(conn: RoomConnection, type: PacketType): GameRecord | null {
    if (conn.state !== RoomClientState.LoggedIn) {
      this.rejectNotLoggedIn(conn, type);
      return null;
    }
    const game = this.games.get(conn.gameId);
    if (!game || game.startedAt === null) {
      this.dropped(conn, type, 'not the host of a started game');
      return null;
    }
    return game;
  }

  /** FilmHeader (204): a chunk of the film header, which starts a film in a Films room.
   * Rejected past MAXIMUM_FILM_HEADER_SIZE, or after the header's declared size. */
  private handleFilmHeader(conn: RoomConnection, body: Buffer): void {
    const game = this.filmGame(conn, PacketType.FilmHeader);
    if (!game) return;
    if (!game.film) {
      if (!this.filmsEnabled) {
        this.dropped(conn, PacketType.FilmHeader, 'this is not a Films room');
        return;
      }
      game.film = { headerChunks: [], headerBytes: 0, commandChunks: [], commandBytes: 0, startedAt: Date.now(), failed: false };
    }
    const film = game.film;
    if (film.failed) return;
    if (film.commandChunks.length > 0) {
      this.failFilm(game, 'a header chunk arrived after the commands had started');
      return;
    }
    film.headerChunks.push(Buffer.from(body));
    film.headerBytes += body.length;
    const declared = declaredFilmHeaderSize(Buffer.concat(film.headerChunks));
    if (film.headerBytes > MAXIMUM_FILM_HEADER_SIZE || (declared !== null && film.headerBytes > declared)) {
      this.failFilm(game, `the header grew to ${film.headerBytes} bytes (declared ${declared ?? '?'}, limit ${MAXIMUM_FILM_HEADER_SIZE})`);
    }
  }

  /** FilmCommand (205): commands as the game runs, about ten a second. Without a film in
   * progress (not a Films room, or it failed) they're ignored quietly - there are thousands. */
  private handleFilmCommand(conn: RoomConnection, body: Buffer): void {
    const game = this.filmGame(conn, PacketType.FilmCommand);
    const film = game?.film;
    if (!game || !film || film.failed) return;
    film.commandChunks.push(Buffer.from(body));
    film.commandBytes += body.length;
    if (film.headerBytes + film.commandBytes > MAXIMUM_FILM_SIZE) this.failFilm(game, `the film passed ${MAXIMUM_FILM_SIZE} bytes`);
  }

  /** FilmEnd (206): the film's length in ticks. Builds and saves the film (FILMS_DIR); a
   * stream that doesn't make a valid film is logged and dropped. */
  private handleFilmEnd(conn: RoomConnection, body: Buffer): void {
    const game = this.filmGame(conn, PacketType.FilmEnd);
    const film = game?.film;
    if (!game || !film) return;
    game.film = null;
    if (film.failed) return;
    if (body.length < 4) {
      this.dropped(conn, PacketType.FilmEnd, `body is ${body.length} bytes, expected 4`);
      return;
    }
    const lengthTicks = body.readUInt32BE(0);
    const { gameName, mapName, gameType } = this.describeGame(game);
    let bytes: Buffer;
    try {
      bytes = buildFilmFile({
        header: Buffer.concat(film.headerChunks),
        commandChunks: film.commandChunks,
        lengthTicks,
        name: gameName || `Room ${roomLabel(this.roomId)} game ${game.gameId}`,
        tagId: randomFilmTagId(),
      });
    } catch (err) {
      console.warn(`[room ${this.roomId}] film of game ${game.gameId} not saved: ${(err as Error).message}`);
      return;
    }
    if (!this.options.filmsDir) {
      console.log(`[room ${this.roomId}] film of game ${game.gameId} received (${bytes.length} bytes), not saved: no FILMS_DIR`);
      return;
    }
    const filmsDir = this.options.filmsDir;
    try {
      // Written in the background; the name is known now, for the score report.
      const { record, written } = saveFilmInBackground(filmsDir, bytes, {
        roomId: this.roomId,
        gameId: game.gameId,
        gameName,
        mapName,
        game: game.game,
        gameType,
        hostPlayerId: game.creatingPlayerId,
        playerIds: [...game.playerIds],
        teams: [...game.teams],
        lengthTicks,
        startedAt: Math.floor(film.startedAt / 1000),
        endedAt: Math.floor(Date.now() / 1000),
      });
      game.filmFile = record.file;
      written.then(
        () => {
          console.log(`[room ${this.roomId}] film of game ${game.gameId} saved: ${record.file} (${bytes.length} bytes, ${lengthTicks} ticks)`);
          // Another copy of this game may already be saved ("Duplicates"). Caught here: a throw
          // in this callback would be an unhandled rejection.
          try {
            for (const duplicate of dedupeFilms(filmsDir)) {
              console.log(`[room ${this.roomId}] duplicate film deleted: ${duplicate.file} (${duplicate.size} bytes, ${duplicate.lengthTicks} ticks)`);
            }
          } catch (err) {
            console.error(`[room ${this.roomId}] removing duplicate films failed: ${(err as Error).message}`);
          }
        },
        (err: Error) => console.error(`[room ${this.roomId}] film of game ${game.gameId} not saved: ${err.message}`),
      );
    } catch (err) {
      console.error(`[room ${this.roomId}] film of game ${game.gameId} not saved: ${(err as Error).message}`);
    }
  }

  /** The game's name, map and game type from its game data, or empty strings and null if it can't be read. */
  private describeGame(game: GameRecord): FilmGameNames {
    try {
      const { gameName, mapName, scoring } = decodeGameDescription(game.gameData);
      return { gameName, mapName, gameType: scoring };
    } catch {
      return { gameName: '', mapName: '', gameType: null };
    }
  }

  /** Stops keeping a film's data; the rest of its stream is ignored until FilmEnd. */
  private failFilm(game: GameRecord, reason: string): void {
    if (!game.film) return;
    console.warn(`[room ${this.roomId}] film of game ${game.gameId} dropped: ${reason}`);
    game.film = { ...game.film, headerChunks: [], commandChunks: [], failed: true };
  }

  /** Drops a film in progress, e.g. when its game ends without a FilmEnd. */
  private discardFilm(game: GameRecord, reason: string): void {
    if (game.film && !game.film.failed) console.log(`[room ${this.roomId}] film of game ${game.gameId} dropped: ${reason}`);
    game.film = null;
  }

  /** The Stats-button request (_player_info_query_packet) - fire-and-forget to userd, same
   * as the self-lookup in handleRoomLogin, just parameterized by an arbitrary target instead
   * of always conn.playerId. The reply is matched back to `conn` in handleUserdPacket's
   * RsPlayerInfoReply case via requesterId, not tracked here. */
  private handlePlayerInfoQuery(conn: RoomConnection, body: Buffer): void {
    if (conn.state !== RoomClientState.LoggedIn) {
      this.rejectNotLoggedIn(conn, PacketType.PlayerInfoQuery);
      return;
    }
    const { requestedPlayerId } = decodePlayerInfoQueryData(body);
    this.sendToUserd(
      RoomLinkPacketType.RsPlayerInfoRequest,
      encodeRsPlayerInfoRequestData({ requesterId: conn.playerId, requestedPlayerId, game: conn.game }),
    );
  }

  /** _buddy_query_packet: fire-and-forget to userd, like handlePlayerInfoQuery above - the
   * reply is matched back to `conn` in handleUserdPacket's RsPlayerQueryResponse case via
   * playerId. conn.buddies is populated by the self-lookup at room login (handleRoomLogin),
   * matching the original's client->buddies (see BuddyEntry's doc comment on RoomConnection). */
  private handleBuddyQuery(conn: RoomConnection): void {
    if (conn.state !== RoomClientState.LoggedIn) {
      this.rejectNotLoggedIn(conn, PacketType.BuddyQuery);
      return;
    }
    this.sendToUserd(
      RoomLinkPacketType.RsPlayerQuery,
      encodeRsPlayerQueryData({
        playerId: conn.playerId,
        game: conn.game,
        queryType: PlayerQueryType.Buddy,
        buddyIds: conn.buddies.map((b) => b.playerId),
        orderId: 0,
        searchString: '',
      }),
    );
  }

  /** _update_buddy_packet: the add/remove request from a real client - fire-and-forget to
   * userd, like handleBuddyQuery above, tagging on conn.playerId (the wire body carries only
   * buddyId/add, see UpdateBuddyData's doc comment). The reply comes back asynchronously as
   * RoomLinkPacketType.RsUpdateBuddyResponse (see handleUserdPacket), matching the original's
   * handle_update_buddy_packet (room_new/server_code.c). */
  private handleUpdateBuddy(conn: RoomConnection, body: Buffer): void {
    if (conn.state !== RoomClientState.LoggedIn) {
      this.rejectNotLoggedIn(conn, PacketType.UpdateBuddy);
      return;
    }
    const { buddyId, add } = decodeUpdateBuddyData(body);
    this.sendToUserd(RoomLinkPacketType.RsUpdateBuddy, encodeRsUpdateBuddyData({ playerId: conn.playerId, buddyId, add }));
  }

  /** _order_query_packet: fire-and-forget to userd, like handleBuddyQuery above. The original's
   * build_order_query_packet takes an `order` parameter but never actually writes it to the
   * wire (handle_order_query_packet in room_new/server_code.c ignores the client-supplied body
   * entirely and forwards client->order, its own connection-side order membership, instead) -
   * conn.orderIndex is this port's equivalent, set at room login. */
  private handleOrderQuery(conn: RoomConnection): void {
    if (conn.state !== RoomClientState.LoggedIn) {
      this.rejectNotLoggedIn(conn, PacketType.OrderQuery);
      return;
    }
    this.sendToUserd(
      RoomLinkPacketType.RsPlayerQuery,
      encodeRsPlayerQueryData({
        playerId: conn.playerId,
        game: conn.game,
        queryType: PlayerQueryType.Order,
        buddyIds: [],
        orderId: conn.orderIndex,
        searchString: '',
      }),
    );
  }

  /** _player_search_query_packet: fire-and-forget to userd, like handleBuddyQuery above - the
   * only one of the three query packets that carries a client-supplied body (a NUL-terminated
   * search string, see decodePlayerSearchQueryData's doc comment). */
  private handlePlayerSearchQuery(conn: RoomConnection, body: Buffer): void {
    if (conn.state !== RoomClientState.LoggedIn) {
      this.rejectNotLoggedIn(conn, PacketType.PlayerSearchQuery);
      return;
    }
    this.sendToUserd(
      RoomLinkPacketType.RsPlayerQuery,
      encodeRsPlayerQueryData({
        playerId: conn.playerId,
        game: conn.game,
        queryType: PlayerQueryType.Search,
        buddyIds: [],
        orderId: 0,
        searchString: decodePlayerSearchQueryData(body),
      }),
    );
  }

  /** _update_player_information_packet: the Player Info dialog's save action - fire-and-forget
   * to userd, like handlePlayerInfoQuery/handleBuddyQuery above. Unlike the original (which
   * doesn't gate this packet at all), this port requires being logged in first, matching every
   * other per-player mutation this port handles. */
  private handleUpdatePlayerInformation(conn: RoomConnection, body: Buffer): void {
    if (conn.state !== RoomClientState.LoggedIn) {
      this.rejectNotLoggedIn(conn, PacketType.UpdatePlayerInformation);
      return;
    }
    const { city, state, country, quote } = decodeUpdatePlayerInformationData(body);
    this.sendToUserd(
      RoomLinkPacketType.RsUpdatePlayerInformation,
      encodeRsUpdatePlayerInformationData({ playerId: conn.playerId, city, state, country, quote }),
    );
  }

  /** _game_search_query_packet: relayed as-is to the game-search daemon, tagged with the
   * asker's player id so its reply can be routed back (handleGameSearchResponse) - the
   * original's handle_game_search_query_packet. Searches every room registered with the
   * daemon, not just this one. */
  private handleGameSearchQuery(conn: RoomConnection, body: Buffer): void {
    if (conn.state !== RoomClientState.LoggedIn) {
      this.rejectNotLoggedIn(conn, PacketType.GameSearchQuery);
      return;
    }
    if (body.length < GAME_SEARCH_QUERY_HEADER_SIZE) {
      this.dropped(conn, PacketType.GameSearchQuery, `body too short (${body.length} < ${GAME_SEARCH_QUERY_HEADER_SIZE} bytes)`);
      return;
    }
    if (!this.gameSearchSocket) {
      this.dropped(conn, PacketType.GameSearchQuery, 'not connected to the game-search daemon');
      return;
    }
    const query = { playerId: conn.playerId, ranked: GsTriState.DontCare, allowAllRooms: conn.allowAllRooms || conn.isAdmin || conn.isBungieEmployee, ...decodeGameSearchQueryData(body) };
    this.gameSearchSocket.write(buildShortPacket(GameSearchPacketType.GsQuery, encodeGsQueryData(query)));
  }

  /** Tells the site members what a game-list entry doesn't carry: started, ranked and the roster (not in the original,
   * a game client is told none of it). */
  private pushWebGameState(game: GameRecord): void {
    const state = webGameState(game);
    for (const transport of this.webTransports.values()) transport.applyGameState(game.gameId, state);
  }

  private broadcastGameList(verb: ListVerb, game: GameRecord): void {
    const entry = toGameListEntry(game);
    const body = encodeGameListData([{ verb, game: entry }]);
    for (const client of this.clients.values()) this.sendUnlessDeaf(client, PacketType.GameList, body);
    if (verb !== ListVerb.Delete) this.pushWebGameState(game);
    this.sendGameSearchUpdate(verb, entry, game.ranked, game.game, game.startedAt !== null);
  }

  // ---------------------------------------------------------------------------------------
  // ping / idle handling (DELAY_BEFORE_PINGING=15s, NUMBER_OF_PINGS_BEFORE_DROPPING=3,
  // DEAF_DELAY_BEFORE_DROPPING=7min - ping_client in room_new/server_code.c)
  // ---------------------------------------------------------------------------------------

  private pingIdleClients(): void {
    const now = Date.now();
    const idleMs = this.options.pingIdleMs ?? PING_IDLE_THRESHOLD_MS;
    const deafTimeoutMs = this.options.deafTimeoutMs ?? DEAF_TIMEOUT_MS;
    for (const client of this.clients.values()) {
      if (client.isDeaf) {
        if (now - client.lastPingAt > deafTimeoutMs) {
          console.log(`[room ${this.roomId}] dropping ${client.name} (${client.playerId}) - deaf and silent for ${deafTimeoutMs}ms`);
          client.disconnect();
        }
        continue;
      }
      if (now - client.lastPingAt <= idleMs) continue;

      client.lastPingAt = now;
      client.missedPings += 1;
      if (client.missedPings > MAXIMUM_MISSED_PINGS) {
        console.log(`[room ${this.roomId}] dropping ${client.name} (${client.playerId}) - unresponsive`);
        client.disconnect();
        continue;
      }
      client.send(PacketType.Keepalive);
    }
  }
}

/** What a game-list entry doesn't say: started, ranked and the roster. */
function webGameState(game: GameRecord): WebGameState {
  return { started: game.startedAt !== null, ranked: game.ranked, playerIds: [...game.playerIds] };
}

function toGameListEntry(game: GameRecord): GameListEntry {
  // server_code.c:2245-2250: the game's length minus the time since it started, or -1
  // (NONE) for an infinite game. Deviations: a not-yet-started or reset game is NONE too (the
  // original computes from a stale or zero start tick, giving garbage), and a timed game that
  // runs over reports 0 rather than going negative, where -1 would read as NONE. Game search
  // gets the same value; the original's add_new_game/change_registered_game skip the NONE
  // check.
  const secondsRemaining =
    game.startedAt === null || game.gameTimeInSeconds === null
      ? -1
      : Math.max(0, game.gameTimeInSeconds - Math.floor((Date.now() - game.startedAt) / 1000));

  return {
    gameId: game.gameId,
    host: game.host,
    port: game.port,
    version: game.version,
    secondsRemaining,
    creatingPlayerId: game.creatingPlayerId,
    gameData: game.gameData,
  };
}

