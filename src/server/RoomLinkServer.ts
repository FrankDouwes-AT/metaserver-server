/**
 * The room-link listener: userd's side of the userd <-> roomd connection (room_new/*.c's
 * "connect_to_user_daemon" on the other end - see rooms/RoomServer.ts). Handles room
 * registration, the periodic short status push, and the buddy/order/player-info queries
 * roomd proxies on behalf of its connected players.
 *
 * DEVIATION: the original's room-server registration password (-r CLI flag, default
 * "login") also gates this in this port (`roomPassword` below), but unlike the original
 * there's no dynamic room-id assignment - the connecting room must specify a roomId that
 * already has a database entry (db/roomsStore.ts).
 *
 * Connections are only accepted from trusted networks (net/trustedNetworks.ts), and only
 * RsLogin is honoured before a room has registered - see the constructor and handlePacket.
 */

import { createServer, Server } from 'net';
import { ShortHeaderConnection } from '../net/ShortHeaderConnection';
import { resolvedPort } from '../net/resolvedPort';
import { isTrustedHost, LOOPBACK_SUBNET } from '../net/trustedNetworks';
import type { DbContext } from './DbContext';
import {
  decodeRsLoginData,
  decodeRsPlayerEnterRoomData,
  decodeRsPlayerInfoRequestData,
  decodeRsPlayerLeaveRoomData,
  decodeRsPlayerQueryData,
  decodeRsRequestAnnounceData,
  decodeRsRoomMutedChangedData,
  decodeRsScoreGameData,
  decodeRsUpdateBuddyData,
  decodeRsUpdatePlayerInformationData,
  decodeRsUpdateRoomDataData,
  encodeRsLoginFailureData,
  encodeRsLoginSuccessfulData,
  encodeRsAnnounceData,
  encodeRsKickPlayerData,
  encodeRsClientRankingData,
  encodeRsGlobalMessageData,
  encodeRsMotdChangedData,
  encodeRsMinimumVersionsChangedData,
  encodeRsPlayerInfoReplyData,
  encodeRsPlayerQueryResponseData,
  encodeRsPlayerRoomListData,
  encodeRsUpdateBuddyResponseData,
  encodeRsUpdateOrderStatusData,
} from '../protocol/roomLink/packets';
import { buildShortPacket } from '../protocol/shortHeader';
import {
  applyGameEvaluation,
  countRepeatGames,
  evaluateGame,
  MIN_RANKED_PLAYERS,
  countFinishedPlayers,
  divisorFor,
  isGuestPlayerId,
  isScoredClassification,
  isScoredOrderClassification,
  isTournamentClassification,
  isUnrankedClassification,
  ladderOf,
  mergeReports,
  opponentsOf,
  REPEAT_WINDOW_SECONDS,
} from '../db/gameEvaluator';
import { ACCOUNT_LOCKED_MESSAGE, banHasExpired, liftExpiredBan } from '../db/bans';
import { createScoreSet, ensureScoreSet, scoreSetFor } from '../db/scoreSets';
import { buildOrderGame } from '../db/orderGame';
import { checkRosterGame } from '../db/rosterGame';
import { MAXIMUM_BUDDIES, MAXIMUM_DESCRIPTION_LENGTH, STEFANS_MAXIMUM_ORDER_MEMBERS } from '../db/constants';
import { ROOM_LIST_UPDATE_INTERVAL_SECONDS, ROOM_PING_INTERVAL_SECONDS } from '../protocol/roomLink/constants';
import { MYTH_TICKS_PER_SECOND } from '../protocol/constants';
import { findPlayerAvailableRooms } from '../rooms/availability';
import { canFindAcross, isDemoRoom, isRankedRoom } from '../rooms/demoRooms';
import { enumTypeName } from '../trafficCapture';
import { BuddyStatus, PlayerQueryType, RoomLinkPacketType, ScoredGameOutcome } from '../types';
import type {
  GameNames,
  BuddyEntry,
  GameName,
  GameClassification,
  GameScoreReport,
  Ipv4Subnet,
  LiveRoom,
  OrderRecord,
  PlayerQueryResultEntry,
  PlayerRecord,
  RawPacket,
  RsPlayerQueryData,
  ScoredGame,
  ScoreSet,
  RosterRoomTest,
  ListenerErrorHandler,
} from '../types';
import { watchListenerErrors } from '../net/listenerErrors';

export class RoomLinkServer {
  private readonly server: Server;
  /** Set by startMetaserver(): a listener error after listen goes to the fatal path (net/listenerErrors.ts). */
  onListenerError: ListenerErrorHandler | undefined;
  private readonly connectionsByRoomId = new Map<number, LiveRoom>();
  private pingTimer: ReturnType<typeof setInterval> | undefined;
  /** send_room_list_to_rooms' `last_update_ticks` - see broadcastRoomLists. */
  private lastRoomListBroadcastAt = 0;
  private boundPort = 0;
  /** Set at the start of close() - see the 'close' handler below for why the bulk cleanup it
   * guards needs to be skippable, not just the reconnect-loop-prevention this flag protects
   * against elsewhere in this codebase (RoomServer.stopped). */
  private stopped = false;

  /** Finished players a ranked game needs to score (MIN_RANKED_PLAYERS); tests lower it to keep two-player fixtures. */
  minimumRankedPlayers = MIN_RANKED_PLAYERS;

  constructor(
    private readonly requestedPort: number,
    private readonly db: DbContext,
    private readonly roomPassword: string,
    /** TICKS_BEFORE_UPDATING_ROOM_LIST - overridable so tests needn't wait out 45 seconds. */
    private readonly roomListUpdateIntervalMs = ROOM_LIST_UPDATE_INTERVAL_SECONDS * 1000,
    /** valid_remote_host()'s allow-list - see net/trustedNetworks.ts. index.ts passes the
     * configured set (TRUSTED_NETWORKS); the default is loopback only. */
    private readonly trustedNetworks: Ipv4Subnet[] = [LOOPBACK_SUBNET],
  ) {
    // noDelay: no Nagle, so a small reply isn't held back waiting on the previous packet's ACK.
    this.server = createServer({ noDelay: true }, (socket) => {
      // users_new/main.c's handle_incoming_connections(): a _room_client_type connection from
      // outside the trusted networks is closed straight after accept(), before a byte is read.
      if (!isTrustedHost(socket.remoteAddress, this.trustedNetworks)) {
        console.warn(`[room-link] refused connection from untrusted host ${socket.remoteAddress}`);
        socket.destroy();
        return;
      }
      const conn = new ShortHeaderConnection(
        socket,
        (c, p) => this.handlePacket(c, p),
        (c, err) => console.error(`[room-link ${c.id}] framing error: ${err.message}`),
        'room-link',
        enumTypeName(RoomLinkPacketType),
      );
      console.log(`[room-link ${conn.id}] connected from ${conn.remoteAddress}`);

      socket.on('close', () => {
        // close() below destroys every connection, which fires this same handler
        // asynchronously, by which point db.close() (index.ts's shutdown sequence, or a
        // test's finally block) may already have run - the bulk cleanup's DB reads/writes
        // would throw "database is not open" as an uncaught exception otherwise. Harmless to
        // skip entirely during an intentional shutdown: nothing will query this state again.
        if (this.stopped) return;
        for (const [roomId, live] of this.connectionsByRoomId) {
          if (live.connection === conn) {
            this.connectionsByRoomId.delete(roomId);
            this.db.liveRooms.delete(roomId);
            console.log(`[room-link ${conn.id}] room ${roomId} disconnected`);
            // Backstop for a room that dies without cleanly sending RsPlayerLeaveRoom for
            // each of its players first (a crash, not the graceful RoomServer.stop() path) -
            // without this, those players would stay marked online here forever. Like a
            // normal leave, this keeps their last roomId.
            for (const playerId of this.db.players.idsInRoom(roomId)) this.db.onlinePlayerIds.delete(playerId);
          }
        }
      });
      socket.on('error', (err) => console.error(`[room-link ${conn.id}] socket error: ${err.message}`));
    });
    watchListenerErrors(this.server, 'room link', () => this.onListenerError);
  }

  /** The actual bound port - only meaningful after listen()'s callback has fired. */
  get port(): number {
    return this.boundPort;
  }

  /** `onListening` fires once `.port` is actually meaningful - used by index.ts to know when
   * it's safe to start rooms that connect back here (rooms/LiveRoomManager.ts), since a
   * requested port isn't necessarily the bound one until this callback runs (0 = OS-assigned,
   * used by tests). `host`: see UserServer.listen(). */
  listen(onListening?: () => void, host?: string): void {
    this.server.listen(this.requestedPort, host, () => {
      this.boundPort = resolvedPort(this.server);
      console.log(`userd listening on port ${this.boundPort} (room link)`);
      onListening?.();
    });
    this.pingTimer = setInterval(() => this.pingAllRooms(), ROOM_PING_INTERVAL_SECONDS * 1000);
  }

  /** net.Server.close() alone never closes already-open connections - see
   * UserServer.close()'s doc comment for why this destroys them explicitly. */
  close(): void {
    this.stopped = true; // must be set before destroying connections - see their 'close' handler above
    if (this.pingTimer) clearInterval(this.pingTimer);
    for (const { connection } of this.connectionsByRoomId.values()) connection.destroy();
    this.server.close();
  }

  private pingAllRooms(): void {
    for (const { connection } of this.connectionsByRoomId.values()) {
      connection.send(buildShortPacket(RoomLinkPacketType.RsPing));
    }
  }

  /** send_room_list_to_rooms() (users_new/main.c): refreshes the room list of every player
   * currently sitting in a room. Forced when a room registers; otherwise (a room's status
   * update) only once roomListUpdateIntervalMs has passed since the last send. The original
   * pushes the raw list to each room, which filters per client (send_room_list_to_client); this
   * port filters here instead - see RsPlayerRoomListData. Guests are never online here (rooms
   * don't report them), so they keep the list they got at userd login. */
  /** Sends every online player their room list again (a roster changed who may enter which room). */
  refreshRoomLists(): void {
    this.broadcastRoomLists(true);
  }

  private broadcastRoomLists(force: boolean): void {
    const now = Date.now();
    if (!force && now - this.lastRoomListBroadcastAt < this.roomListUpdateIntervalMs) return;
    this.lastRoomListBroadcastAt = now;
    // Each roster room's eligible players, worked out once for the whole broadcast rather than per player
    //; same answers as db.testRosterRoom.
    const eligible = new Map<number, Set<number>>();
    const testRosterRoom: RosterRoomTest = (playerId, roomId) => {
      if (playerId === undefined) return false;
      let players = eligible.get(roomId);
      if (!players) eligible.set(roomId, (players = this.db.rosters.eligiblePlayersOfRoom(roomId)));
      return players.has(playerId);
    };
    for (const playerId of this.db.onlinePlayerIds) this.sendRoomListTo(playerId, testRosterRoom);
  }

  /** One player's own filtered room list, via whichever room they're sitting in. Silently a
   * no-op without a remembered login context (DbContext.roomListContexts) or a live room. */
  private sendRoomListTo(playerId: number, testRosterRoom: RosterRoomTest = this.db.testRosterRoom): void {
    const context = this.db.roomListContexts.get(playerId);
    const player = context && this.db.players.roomListPlayer(playerId);
    if (!context || !player) return;
    const live = this.connectionsByRoomId.get(player.roomId);
    if (!live) return;

    const rooms = findPlayerAvailableRooms([...this.db.liveRooms.values()], player, context, testRosterRoom, this.db.roomListPolicy);
    live.connection.send(buildShortPacket(RoomLinkPacketType.RsPlayerRoomList, encodeRsPlayerRoomListData({ playerId, rooms })));
  }

  /** Matches send_room_packet_to_all_connected_rooms()'s use in handle_change_motd: pushed
   * to every currently-connected room so future logins there see the new MOTD, independent
   * of whatever a room's own registration handshake sent it at connect time. */
  broadcastMotdChanged(motd: string): void {
    const body = buildShortPacket(RoomLinkPacketType.RsMotdChanged, encodeRsMotdChangedData({ motd }));
    for (const { connection } of this.connectionsByRoomId.values()) connection.send(body);
  }

  /** This port's own addition: the per-game minimum client versions changed (web admin), pushed to every connected
   * room so its next room login is checked against them (RoomServer.handleRoomLogin). */
  broadcastMinimumVersions(): void {
    const body = buildShortPacket(RoomLinkPacketType.RsMinimumVersionsChanged, encodeRsMinimumVersionsChangedData({ minimumVersions: this.db.minimumVersions.get() }));
    for (const { connection } of this.connectionsByRoomId.values()) connection.send(body);
  }

  /** This port's own addition - unlike
   * broadcastMotdChanged above, this reaches players already in a room, not just future
   * joiners: each RoomServer delivers it at once via sendSystem() (
   * "System messages"). The original has no working equivalent - see RsAnnounceData's doc
   * comment. */
  broadcastAnnounce(message: string): void {
    const body = buildShortPacket(RoomLinkPacketType.RsAnnounce, encodeRsAnnounceData({ message }));
    for (const { connection } of this.connectionsByRoomId.values()) connection.send(body);
  }

  /** Removes a player from whichever room they are in, client or site member alike (a ban):
   * every room is asked, and the one that has them tells them `message` and drops them. */
  kickPlayerEverywhere(playerId: number, message: string): void {
    const body = buildShortPacket(RoomLinkPacketType.RsKickPlayer, encodeRsKickPlayerData({ playerId, message }));
    for (const { connection } of this.connectionsByRoomId.values()) connection.send(body);
  }

  private handlePacket(conn: ShortHeaderConnection, packet: RawPacket): void {
    // DEVIATION (hardening): nothing but RsLogin is honoured until this socket has registered
    // a room. The original's handle_room_data() dispatches every rs_* packet regardless, which
    // let any socket that reached this port score games, move players between rooms or edit
    // buddy lists without knowing the room password.
    if (packet.type !== RoomLinkPacketType.RsLogin && this.roomIdForConnection(conn) === undefined) {
      console.warn(`[room-link ${conn.id}] dropped packet type ${packet.type}: not logged in (no RsLogin yet)`);
      return;
    }
    switch (packet.type) {
      case RoomLinkPacketType.RsLogin:
        this.handleRsLogin(conn, packet.body);
        break;
      case RoomLinkPacketType.RsUpdateRoomData:
        this.handleRsUpdateRoomData(conn, packet.body);
        break;
      case RoomLinkPacketType.RsPlayerEnterRoom:
        this.handleRsPlayerEnterRoom(packet.body);
        break;
      case RoomLinkPacketType.RsPlayerLeaveRoom:
        this.handleRsPlayerLeaveRoom(packet.body);
        break;
      case RoomLinkPacketType.RsUpdateBuddy:
        this.handleRsUpdateBuddy(conn, packet.body);
        break;
      case RoomLinkPacketType.RsPlayerQuery:
        this.handleRsPlayerQuery(conn, packet.body);
        break;
      case RoomLinkPacketType.RsPlayerInfoRequest:
        this.handleRsPlayerInfoRequest(conn, packet.body);
        break;
      case RoomLinkPacketType.RsScoreGame:
        this.handleRsScoreGame(conn, packet.body);
        break;
      case RoomLinkPacketType.RsUpdatePlayerInformation:
        this.handleRsUpdatePlayerInformation(packet.body);
        break;
      case RoomLinkPacketType.RsRequestAnnounce: {
        // The .announce in-room command's request half (rooms/remoteCommands.ts) - relay it
        // straight back out to every currently-connected room, same as the webadmin
        // an/announce command and change_motd's pushNow.
        const { message } = decodeRsRequestAnnounceData(packet.body);
        this.broadcastAnnounce(message);
        break;
      }
      case RoomLinkPacketType.RsRoomMutedChanged: {
        const roomId = this.roomIdForConnection(conn);
        if (roomId !== undefined) this.db.setRoomMuted(roomId, decodeRsRoomMutedChangedData(packet.body).muted);
        break;
      }
      default:
        // handle_room_data (users_new/main.c:2249-2251): an unrecognised packet type closes
        // the connection instead of being ignored.
        console.warn(`[room-link ${conn.id}] disconnecting: unknown packet type ${packet.type}`);
        conn.disconnect();
    }
  }

  private roomIdForConnection(conn: ShortHeaderConnection): number | undefined {
    for (const [roomId, live] of this.connectionsByRoomId) {
      if (live.connection === conn) return roomId;
    }
    return undefined;
  }

  private handleRsLogin(conn: ShortHeaderConnection, body: Buffer): void {
    const login = decodeRsLoginData(body);

    if (login.password !== this.roomPassword) {
      conn.send(buildShortPacket(RoomLinkPacketType.RsLoginFailure, encodeRsLoginFailureData({ errorCode: 0 })));
      conn.disconnect();
      return;
    }

    const entry = this.db.findRoomListEntry(login.identifier);
    if (!entry) {
      conn.send(buildShortPacket(RoomLinkPacketType.RsLoginFailure, encodeRsLoginFailureData({ errorCode: 1 })));
      conn.disconnect();
      return;
    }

    // The original lets a second room registering under an in-use id take a different, free
    // slot (dynamic assignment - not reproduced here, see the class doc comment's DEVIATION).
    // Without that, the closest faithful behavior is to refuse the second registration rather
    // than silently overwriting the first room's connection/liveRooms entry, which would orphan
    // the first room's players (still connected to it, but invisible to userd).
    if (this.connectionsByRoomId.has(entry.roomId)) {
      conn.send(buildShortPacket(RoomLinkPacketType.RsLoginFailure, encodeRsLoginFailureData({ errorCode: 2 })));
      conn.disconnect();
      return;
    }

    this.connectionsByRoomId.set(entry.roomId, { roomId: entry.roomId, connection: conn });
    this.db.liveRooms.set(entry.roomId, { entry, host: conn.host, port: login.port, playerCount: 0, gameCount: 0 });

    conn.send(
      buildShortPacket(
        RoomLinkPacketType.RsLoginSuccessful,
        encodeRsLoginSuccessfulData({
          identifier: entry.roomId,
          rankedRoom: isRankedRoom(entry),
          tournamentRoom: entry.tournamentRoom,
          motd: this.db.motd.get(),
          muted: this.db.isRoomMuted(entry.roomId),
          minimumVersions: this.db.minimumVersions.get(),
        }),
      ),
    );
    console.log(`[room-link ${conn.id}] room ${entry.roomId} registered (player port ${login.port})`);

    // handle_rs_login_packet: send_room_list_to_rooms(TRUE) - forced, so players already in
    // other rooms see the new one right away.
    this.broadcastRoomLists(true);
  }

  private handleRsUpdateRoomData(conn: ShortHeaderConnection, body: Buffer): void {
    const roomId = this.roomIdForConnection(conn);
    if (roomId === undefined) return;

    const status = decodeRsUpdateRoomDataData(body);
    const live = this.db.liveRooms.get(roomId);
    if (live) {
      live.playerCount = status.playerCount;
      live.gameCount = status.gameCount;
    }

    // handle_rs_update_room_data_packet/handle_rs_status_packet: send_room_list_to_rooms(FALSE)
    // - throttled, see broadcastRoomLists.
    this.broadcastRoomLists(false);
  }

  private handleRsPlayerEnterRoom(body: Buffer): void {
    const { playerId, roomId } = decodeRsPlayerEnterRoomData(body);
    const player = this.db.players.findById(playerId);
    if (!player) return;

    // The room trusts its token, which lives 2 days: a banned account holding an old one is
    // kicked on entry. An expired ban is lifted here, as at login.
    if (player.isBanned) {
      if (banHasExpired(player)) {
        liftExpiredBan(player);
        this.db.players.update(player);
      } else {
        this.connectionsByRoomId.get(roomId)?.connection.send(
          buildShortPacket(RoomLinkPacketType.RsKickPlayer, encodeRsKickPlayerData({ playerId, message: ACCOUNT_LOCKED_MESSAGE })),
        );
        return;
      }
    }

    player.roomId = roomId;
    this.db.players.update(player);
    this.db.onlinePlayerIds.add(playerId);

    // send_room_list_to_client on arrival (room_new): the list this player got at userd login
    // may be stale by now. Only safe for a real client once it has seen this room's
    // _login_successful_msg - a _room_list_packet in its initial-connect state makes it switch
    // rooms again - and it always has: RoomServer.finishLogin sends that message before
    // RsPlayerEnterRoom, and this reply can only follow it on the player's socket.
    this.sendRoomListTo(playerId);

    const live = this.connectionsByRoomId.get(roomId);
    if (live) {
      live.connection.send(
        buildShortPacket(
          RoomLinkPacketType.RsUpdateBuddyResponse,
          encodeRsUpdateBuddyResponseData({ playerId, buddies: this.withOnlineStatus(player.buddies, player) }),
        ),
      );
    }

    // handle_rs_player_enter_room_packet's second half (users_new/main.c): everyone who has
    // `player` back in their OWN buddy list, and is themselves online, gets their buddy list
    // re-pushed too - not just `player`'s own view - so they see `player` flip online live.
    this.refreshOnlineBuddiesOf(player, false);
    this.refreshOrderMembersOf(player);
  }

  private handleRsPlayerLeaveRoom(body: Buffer): void {
    const { playerId, roomId } = decodeRsPlayerLeaveRoomData(body);
    const player = this.db.players.findById(playerId);
    if (!player) return;

    // handle_rs_player_leave_room_packet: `if (player.room_id != packet->room_id) return` - a
    // leave from a room the player has already moved out of is stale. Rooms reach userd over
    // separate connections, so on a room switch the new room's enter can arrive before the old
    // room's leave; acting on that leave would mark a player who's sitting in the new room
    // offline (regression - see room.test.ts's stale-leave test).
    if (player.roomId !== roomId) return;

    // Only the online flag is cleared: the original's update_player_information(..., FALSE,
    // &player) keeps room_id as the player's last room (main.c:2893). Nothing reads roomId
    // without checking db.onlinePlayerIds first.
    this.db.onlinePlayerIds.delete(playerId);

    // handle_rs_player_leave_room_packet's cascading refresh - same idea as the enter-room
    // case above, but faithfully reproducing the original's own quirk: it stops at the FIRST
    // online buddy who has `player` back in their list, rather than notifying all of them
    // (see handle_rs_player_leave_room_packet's `break` right after `if (send_update)`,
    // unlike the enter-room handler's equivalent loop, which has no such break).
    this.refreshOnlineBuddiesOf(player, true);
    this.refreshOrderMembersOf(player);
  }

  /** Shared cascading half of handle_rs_player_enter_room_packet/
   * handle_rs_player_leave_room_packet (users_new/main.c): when `player`'s online status just
   * changed, every one of THEIR buddies who is (a) currently online and (b) has `player` back
   * in their own buddy list (any status - only playerId is checked, matching the original)
   * gets their own buddy list re-sent, so they see `player` come online/go offline without
   * having to re-open their buddy list themselves. `stopAfterFirstMatch` reproduces the
   * leave-room handler's own early-break quirk - see its call site above. */
  private refreshOnlineBuddiesOf(player: PlayerRecord, stopAfterFirstMatch: boolean): void {
    for (const entry of player.buddies) {
      // Online first: an offline buddy (most of them) costs no record load.
      if (!this.db.onlinePlayerIds.has(entry.playerId)) continue;
      const buddy = this.db.players.findById(entry.playerId);
      if (!buddy) continue;
      if (!buddy.buddies.some((b) => b.playerId === player.playerId)) continue;

      const live = this.connectionsByRoomId.get(buddy.roomId);
      if (live) {
        live.connection.send(
          buildShortPacket(
            RoomLinkPacketType.RsUpdateBuddyResponse,
            encodeRsUpdateBuddyResponseData({ playerId: buddy.playerId, buddies: this.withOnlineStatus(buddy.buddies, buddy) }),
          ),
        );
      }
      if (stopAfterFirstMatch) break;
    }
  }

  /** handle_rs_player_enter_room_packet's/handle_rs_player_leave_room_packet's order-status
   * cascade (users_new/main.c): if `player` belongs to an order (orderIndex 0 means "no
   * order" here, exactly like get_first_player_in_order(0, ...) returning nothing in the
   * original), every currently-online member of that order gets the WHOLE roster - every
   * member's playerId plus current online status - re-pushed to whatever room they're
   * connected to. Unlike the buddy cascade above, the original has no early-break quirk
   * here - both the enter-room and leave-room versions of this loop notify every online
   * member, so this port doesn't need a stopAfterFirstMatch equivalent. */
  /** The roster as `viewer` sees it: members across the demo-room boundary show offline. */
  private orderStatuses(members: PlayerRecord[], viewer: PlayerRecord): { playerId: number; online: boolean }[] {
    const allowAll = viewer.isAdmin || viewer.isBungieEmployee;
    return members.map((m) => ({ playerId: m.playerId, online: this.isVisibleOnline(viewer.roomId, allowAll, m.playerId) }));
  }

  private refreshOrderMembersOf(player: PlayerRecord): void {
    if (!player.orderIndex) return;

    const members = this.db.players.membersOfOrder(player.orderIndex).slice(0, STEFANS_MAXIMUM_ORDER_MEMBERS);

    for (const member of members) {
      if (!this.db.onlinePlayerIds.has(member.playerId)) continue;
      const live = this.connectionsByRoomId.get(member.roomId);
      if (!live) continue;
      const statuses = this.orderStatuses(members, member);

      live.connection.send(
        buildShortPacket(
          RoomLinkPacketType.RsUpdateOrderStatus,
          encodeRsUpdateOrderStatusData({ playerId: member.playerId, members: statuses }),
        ),
      );
    }
  }

  /** update_player_information(): the original memcpy's the incoming city/state/country/quote
   * blob straight into a fixed-size buffer with no bounds check - this port truncates each
   * field to MAXIMUM_DESCRIPTION_LENGTH instead of reproducing that overflow risk. */
  private handleRsUpdatePlayerInformation(body: Buffer): void {
    const { playerId, city, state, country, quote } = decodeRsUpdatePlayerInformationData(body);
    const player = this.db.players.findById(playerId);
    if (!player) return;

    player.city = city.slice(0, MAXIMUM_DESCRIPTION_LENGTH);
    player.state = state.slice(0, MAXIMUM_DESCRIPTION_LENGTH);
    player.country = country.slice(0, MAXIMUM_DESCRIPTION_LENGTH);
    player.quote = quote.slice(0, MAXIMUM_DESCRIPTION_LENGTH);
    this.db.players.update(player);
  }

  /** update_buddy_list(): a one-sided add/remove, not a request/accept workflow. Adding
   * marks the other side Active if they already have this player as a buddy too, else
   * Unacknowledged; removing demotes the other side back to Unacknowledged. Nothing changes
   * unless both player records exist (users.c:606-674), and an add is dropped once all
   * MAXIMUM_BUDDIES slots are full (modify_buddy_list, users.c:570-604). The reply is sent
   * either way. */
  private handleRsUpdateBuddy(conn: ShortHeaderConnection, body: Buffer): void {
    const { playerId, buddyId, add } = decodeRsUpdateBuddyData(body);
    const player = this.db.players.findById(playerId);
    if (!player) return;
    const buddy = this.db.players.findById(buddyId);

    if (buddy) {
      const alreadyListed = player.buddies.some((b) => b.playerId === buddyId);
      if (add) {
        // The original still promotes the other side to Active when a reciprocal add is dropped
        // for a full list, leaving a one-sided Active entry. This port drops the whole add.
        const full = !alreadyListed && player.buddies.length >= MAXIMUM_BUDDIES;
        const reciprocal = buddy.buddies.some((b) => b.playerId === playerId);
        if (!full) {
          upsertBuddy(player, buddyId, reciprocal ? BuddyStatus.Active : BuddyStatus.Unacknowledged);
          if (reciprocal) upsertBuddy(buddy, playerId, BuddyStatus.Active);
        }
      } else if (alreadyListed) {
        player.buddies = player.buddies.filter((b) => b.playerId !== buddyId);
        const buddyEntry = buddy.buddies.find((b) => b.playerId === playerId);
        if (buddyEntry) buddyEntry.status = BuddyStatus.Unacknowledged;
      }

      this.db.players.update(player);
      this.db.players.update(buddy);
    }

    conn.send(
      buildShortPacket(
        RoomLinkPacketType.RsUpdateBuddyResponse,
        encodeRsUpdateBuddyResponseData({ playerId, buddies: this.withOnlineStatus(player.buddies, player) }),
      ),
    );

    // handle_rs_update_buddy_packet's second half (users_new/main.c): if the OTHER player is
    // online (anywhere on the server, not just this same room), push them their own refreshed
    // buddy list plus a "wants to be your buddy!"/"no longer wants to be your buddy ..." system
    // notice - silently a no-op if they're offline or their room's connection has dropped,
    // matching find_room_client_from_room_id() returning NULL in the original.
    if (buddy && this.db.onlinePlayerIds.has(buddy.playerId)) {
      const live = this.connectionsByRoomId.get(buddy.roomId);
      if (live) {
        live.connection.send(
          buildShortPacket(
            RoomLinkPacketType.RsUpdateBuddyResponse,
            encodeRsUpdateBuddyResponseData({ playerId: buddy.playerId, buddies: this.withOnlineStatus(buddy.buddies, buddy) }),
          ),
        );
        live.connection.send(
          buildShortPacket(
            RoomLinkPacketType.RsGlobalMessage,
            encodeRsGlobalMessageData({ playerId: buddy.playerId, message: makeUpdateBuddyMessage(player, add) }),
          ),
        );
      }
    }
  }

  /** Whether `viewer` (who sits in `viewerRoomId`) may see `targetId` as online: online at all,
   * and not across the demo-room boundary (rooms/demoRooms.ts). */
  private isVisibleOnline(viewerRoomId: number, viewerAllowAll: boolean, targetId: number): boolean {
    if (!this.db.onlinePlayerIds.has(targetId)) return false;
    const target = this.db.players.findById(targetId);
    return !!target && canFindAcross(viewerRoomId, viewerAllowAll, target.roomId);
  }

  /** `viewer` owns the list: their own room and staff flag decide who they see as online. */
  private withOnlineStatus(buddies: BuddyEntry[], viewer: PlayerRecord): BuddyEntry[] {
    return buddies.map((entry) => {
      // NOT buddy.roomId !== 0 (regression - see DbContext.onlinePlayerIds's doc comment): room id 0 is
      // itself a real, registered room, so a buddy sitting in it looked "offline" under that
      // check.
      const online = this.isVisibleOnline(viewer.roomId, viewer.isAdmin || viewer.isBungieEmployee, entry.playerId);
      if (entry.status === BuddyStatus.Active || entry.status === BuddyStatus.Offline) {
        return { ...entry, status: online ? BuddyStatus.Active : BuddyStatus.Offline };
      }
      return entry;
    });
  }

  private handleRsPlayerQuery(conn: ShortHeaderConnection, body: Buffer): void {
    const query = decodeRsPlayerQueryData(body);
    // build_rs_player_query_response_packet (common/room_packets.c) skips the requester's own
    // entry for every query type - after query_user_database has already capped the list at
    // MAXIMUM_PLAYER_SEARCH_RESPONSES, so filtering after resolvePlayerQuery's cap matches it.
    // Demo rooms (rooms/demoRooms.ts): the requester's room is the connection's, their staff flag
    // is from their record (a guest has none).
    const viewerRoomId = this.roomIdForConnection(conn) ?? 0;
    const viewer = this.db.players.findById(query.playerId);
    const viewerAllowAll = !!viewer && (viewer.isAdmin || viewer.isBungieEmployee);
    const results = this.resolvePlayerQuery(query)
      .filter((entry) => entry.playerId !== query.playerId)
      // A search drops what the viewer may not find; buddy and order lists keep the entry but
      // report it offline (no room to go to), as they're still that player's buddies and members.
      .filter((entry) => query.queryType !== PlayerQueryType.Search || canFindAcross(viewerRoomId, viewerAllowAll, entry.roomId))
      .map((entry) =>
        query.queryType !== PlayerQueryType.Search && this.db.onlinePlayerIds.has(entry.playerId) && !canFindAcross(viewerRoomId, viewerAllowAll, entry.roomId)
          ? { ...entry, roomId: 0 }
          : entry,
      );
    conn.send(
      buildShortPacket(
        RoomLinkPacketType.RsPlayerQueryResponse,
        encodeRsPlayerQueryResponseData({ playerId: query.playerId, queryType: query.queryType, results }),
      ),
    );
  }

  private resolvePlayerQuery(query: RsPlayerQueryData): PlayerQueryResultEntry[] {
    const MAX_RESULTS = 50;

    switch (query.queryType) {
      case PlayerQueryType.Buddy:
        return query.buddyIds
          .map((id) => this.db.players.findById(id))
          .filter((p): p is PlayerRecord => !!p)
          .map((p) => this.toQueryResultEntry(p, query.game));

      case PlayerQueryType.Order:
        return this.db.players
          .membersOfOrder(query.orderId)
          .slice(0, MAX_RESULTS)
          .map((p) => this.toQueryResultEntry(p, query.game));

      case PlayerQueryType.Search: {
        // query_user_database's player-search branch (users_new/users.c) only ever calls add_player_to_response_list
        // for an entry whose online_player_data[].logged_in_flag is set - unlike the Order/Buddy branches just above,
        // which add every matched player_id unconditionally, online or not. So an offline account must never surface
        // in a search result here, even though it correctly does for Buddy/Order. (This was first blamed for a real
        // Myth II client crashing on "go to" an offline result; that crash turned out to be a client-side bug
        // unrelated to the result data - but online-only is still what the
        // original does.) See DbContext.onlinePlayerIds's doc comment for why this checks that instead of `roomId !==
        // 0` (regression - room id 0 is itself a real, registered room, so an online player sitting in it was wrongly
        // excluded too). Only the online players are loaded, in id order (the order a whole-table read gave).
        const needle = query.searchString.toLowerCase();
        const results: PlayerQueryResultEntry[] = [];
        for (const playerId of [...this.db.onlinePlayerIds].sort((a, b) => a - b)) {
          if (results.length === MAX_RESULTS) break;
          const p = this.db.players.findById(playerId);
          if (p && (p.login.includes(needle) || p.name.toLowerCase().includes(needle))) results.push(this.toQueryResultEntry(p, query.game));
        }
        return results;
      }

      default:
        return [];
    }
  }

  /** `game`: the requester's, whose score set the result's caste and ranking come from. */
  private toQueryResultEntry(player: PlayerRecord, game: GameName): PlayerQueryResultEntry {
    const { rankedScore } = scoreSetFor(player, game);
    return {
      playerId: player.playerId,
      login: player.login,
      name: player.name,
      teamName: player.teamName,
      iconIndex: player.iconIndex,
      primaryColor: player.primaryColor,
      secondaryColor: player.secondaryColor,
      buildVersion: player.buildVersion,
      orderIndex: player.orderIndex,
      caste: rankedScore.rank,
      ranking: rankedScore.numericalRank,
      roomId: player.roomId,
    };
  }

  private handleRsPlayerInfoRequest(conn: ShortHeaderConnection, body: Buffer): void {
    const { requesterId, requestedPlayerId, game } = decodeRsPlayerInfoRequestData(body);
    const player = this.db.players.findById(requestedPlayerId);
    if (!player) return;

    // The requested player's set for the requester's game (live), and the server-wide summary of the players (and every
    // order) with one: kept from the last rerank (DbContext.statsRankSummary).
    const order = player.orderIndex ? this.db.orders.findById(player.orderIndex) : undefined;
    const { players: playerRanking, orders: orderRanking } = this.db.statsRankSummary(game);
    const playerSet = scoreSetFor(player, game);
    const orderSet = order ? scoreSetFor(order, game) : createScoreSet();

    conn.send(
      buildShortPacket(
        RoomLinkPacketType.RsPlayerInfoReply,
        encodeRsPlayerInfoReplyData({
          playerId: requesterId,
          login: player.login,
          name: player.name,
          isAdmin: player.isAdmin,
          isBungieEmployee: player.isBungieEmployee,
          orderIndex: player.orderIndex,
          orderName: order?.name ?? '',
          iconIndex: player.iconIndex,
          primaryColor: player.primaryColor,
          secondaryColor: player.secondaryColor,
          city: player.city,
          state: player.state,
          country: player.country,
          quote: player.quote,
          unrankedScore: playerSet.unrankedScore,
          rankedScore: playerSet.rankedScore,
          rankedScoresByGameType: playerSet.rankedScoresByGameType,
          orderUnrankedScore: orderSet.unrankedScore,
          orderRankedScore: orderSet.rankedScore,
          orderRankedScoresByGameType: orderSet.rankedScoresByGameType,
          totalRankedPlayers: playerRanking.total,
          totalRankedOrders: orderRanking.total,
          rankedGameData: playerRanking.overall,
          rankedGameDataByGameType: playerRanking.byGameType,
          orderRankedGameData: orderRanking.overall,
          orderRankedGameDataByGameType: orderRanking.byGameType,
          buddies: this.withOnlineStatus(player.buddies, player),
        }),
      ),
    );
  }

  /** handle_rs_score_game_packet + bungie_net_game_evaluate (users_new/main.c:2266-2388,
   * game_evaluator.c), with the Elo-style scoring that replaces the original's +3/-1: the room has already checked
   * that two reports agree (RoomServer.handleGameScore) and forwards both raw. A tournament room's game scores the
   * tournament ladder, only while its tournament runs and only through the tournament gate (db/tournamentGame.ts):
   * otherwise it isn't stored, or is stored as discarded. Otherwise this loads every roster player first, merges the
   * reports and scores the whole game from ratings taken before anyone changes (db/gameEvaluator.ts), then saves the
   * players and the game's scored_* history in one transaction. A game that didn't end normally, or lasted under two
   * minutes (MIN_GAME_TICKS), is stored but changes no player.
   *
   * Deviations: a roster player id that isn't in the database is scored as an unknown
   * player (average rating, no points), where the original drops the whole game; a game with
   * an invalid team count, or without a single known player in it, is dropped entirely; and
   * the port stamps lastGameTime/lastRankedGameTime, which nothing in the original ever
   * writes.
   *
   * Like the original, this doesn't rerank: castes and numerical ranks only move on the 15-minute timer
   * (db/rankingRecompute.ts's scheduleRankingRecompute), and so do the scoring averages behind the divisor.
   * Afterwards each scored player's room gets an RsClientRanking with their stored caste, as in main.c:2365-2387
   * - so it reflects the last timed pass, not this game. */
  private handleRsScoreGame(conn: ShortHeaderConnection, body: Buffer): void {
    const { gameClassification, game: gameName, rosterIds, reports, demo, mapName, gameName: hostGameName, filmFile } = decodeRsScoreGameData(body);
    const orderGame = isScoredOrderClassification(gameClassification);
    const tournamentGame = isTournamentClassification(gameClassification);
    if ((!isScoredClassification(gameClassification) && !orderGame && !tournamentGame) || reports.length === 0) return;
    // Never scored: a game in a demo room, or with a demo client on the roster (rooms/demoRooms.ts).
    const roomId = this.roomIdForConnection(conn);
    if (demo || (roomId !== undefined && isDemoRoom(roomId))) return;
    const merged = mergeReports(reports, rosterIds);
    if (!merged) return;
    if (orderGame) return this.scoreOrderGame(merged, gameName, gameClassification, reports, roomId, { mapName, gameName: hostGameName, filmFile });

    // A tournament-bucket game: only in a room with a roster, and only between its players.
    let game = merged;
    let tournamentId: number | undefined;
    if (tournamentGame) {
      const roster = roomId === undefined ? undefined : this.db.rosters.find(roomId);
      // A room without a roster, or one whose games don't count yet (practice), scores and stores nothing.
      if (!roster || !roster.scored) return;
      tournamentId = roster.ref;
      const check = checkRosterGame(merged, roster.players, new Set(), roster.mode);
      if (check.discard) {
        this.db.scoredGames.insert({
          scoredAt: Math.floor(Date.now() / 1000),
          roomId: roomId ?? 0,
          classification: gameClassification,
          game: gameName,
          reports,
          timeElapsed: merged.timeElapsed,
          evaluation: { scored: false, outcome: ScoredGameOutcome.Discarded, totalDivisor: divisorFor(this.db.scoringAverages[gameName].tournament), gameTypeDivisor: null, results: [] },
          tournamentId,
          discard: { reason: check.discard, playerId: check.playerId },
          mapName,
          gameName: hostGameName,
          filmFile,
        });
        return;
      }
      game = check.game;
    }

    const records = new Map<number, PlayerRecord>();
    for (const playerId of game.rosterIds) {
      if (isGuestPlayerId(playerId) || !game.players.some((p) => p.playerId === playerId)) continue;
      const record = this.db.players.findById(playerId);
      if (record) records.set(playerId, record);
    }
    if (records.size === 0) return;

    // A roster player's set normally exists from their login; one without is created here, at the bottom
    // of the ladder like a new set at login.
    let setCount = this.db.players.countWithScores(gameName);
    const sets = new Map<number, ScoreSet>();
    for (const [playerId, record] of records) {
      if (!record.scores[gameName]) setCount++;
      sets.set(playerId, ensureScoreSet(record, gameName, setCount));
    }

    const now = Math.floor(Date.now() / 1000);
    const repeatGames = new Map<number, number>();
    // Tournament games have no repeated-opponent rule: every game counts fully.
    for (const playerId of tournamentGame ? [] : records.keys()) {
      const previous = this.db.scoredGames.recentOpponentSets(playerId, gameName, now - REPEAT_WINDOW_SECONDS, gameClassification);
      repeatGames.set(playerId, countRepeatGames(opponentsOf(game, playerId), previous));
    }
    const ladder = ladderOf(gameClassification);
    // The map of the month: a ranked game on it, started while it was featured, scores
    // times the featured-map factor. The start is the end less the game's length (the report doesn't carry it); the map is
    // matched by the host's map name.
    const featured = ladder === 'ranked' && !tournamentGame ? this.db.mapFactors.factorFor(mapName, now - Math.round(game.timeElapsed / MYTH_TICKS_PER_SECOND)) : undefined;
    const minimumPlayers = ladder === 'ranked' ? this.minimumRankedPlayers : 0;
    const evaluation = evaluateGame(game, sets, this.db.scoringAverages[gameName], repeatGames, ladder, minimumPlayers, minimumPlayers > 0 ? countFinishedPlayers(game) : 0, featured ? featured.factor : 1);

    const scored = this.db.transaction(() => {
      // The game's id first: each score revision points at it.
      const gameId = this.db.scoredGames.insert({
        scoredAt: now,
        roomId: roomId ?? 0,
        classification: gameClassification,
        game: gameName,
        reports,
        timeElapsed: game.timeElapsed,
        evaluation,
        tournamentId,
        mapName,
        gameName: hostGameName,
        filmFile,
        featuredMapId: featured?.ref,
      });
      const changed = applyGameEvaluation(game, sets, evaluation, ladder);
      for (const playerId of changed) {
        const player = records.get(playerId)!;
        player.lastGameTime = now;
        if (ladder === 'ranked') player.lastRankedGameTime = now;
        this.db.players.update(player, { kind: 'game', gameId });
      }
      return { changed, gameId };
    });
    this.db.events.emit('game.scored', { gameId: scored.gameId, roomId: roomId ?? 0, outcome: evaluation.outcome, ref: tournamentId ?? null });
    // The tournament ladder isn't on the wire: no RsClientRanking after a tournament game.
    if (!tournamentGame) for (const playerId of scored.changed) this.sendClientRanking(playerId, gameName);
  }

  /** An order game (db/orderGame.ts): scores the orders on the teams with the normal rules, into the host's game's set of
   * each order. Not valid (a team that isn't one order's members, fewer than two orders, a repeated order) = no change and
   * nothing stored, like any game that isn't scored. The players' own scores don't change. */
  private scoreOrderGame(game: ScoredGame, gameName: GameName, classification: GameClassification, reports: GameScoreReport[], roomId: number | undefined, names: GameNames): void {
    const orderOf = new Map<number, number>();
    for (const playerId of game.rosterIds) {
      if (isGuestPlayerId(playerId)) continue;
      const player = this.db.players.findById(playerId);
      if (player) orderOf.set(playerId, player.orderIndex);
    }
    const orderGame = buildOrderGame(game, orderOf);
    if (!orderGame) return;
    const minimumPlayers = isUnrankedClassification(classification) ? 0 : this.minimumRankedPlayers;
    const finishedPlayers = countFinishedPlayers(game);

    const orders = new Map<number, OrderRecord>();
    for (const orderId of orderGame.rosterIds) {
      const order = this.db.orders.findById(orderId);
      if (!order || order.deleted) return; // an order that is gone: nothing to score
      orders.set(orderId, order);
    }

    const now = Math.floor(Date.now() / 1000);
    const repeatGames = new Map<number, number>();
    for (const orderId of orders.keys()) {
      const previous = this.db.scoredGames.recentOrderOpponentSets(orderId, gameName, now - REPEAT_WINDOW_SECONDS, classification);
      repeatGames.set(orderId, countRepeatGames(opponentsOf(orderGame, orderId), previous));
    }
    const sets = new Map([...orders].map(([orderId, order]) => [orderId, order.scores[gameName] ?? (order.scores[gameName] = createScoreSet())]));
    const ladder = ladderOf(classification);
    const evaluation = evaluateGame(orderGame, sets, this.db.orderScoringAverages[gameName], repeatGames, ladder, minimumPlayers, finishedPlayers);

    this.db.transaction(() => {
      const gameId = this.db.scoredGames.insert({ scoredAt: now, roomId: roomId ?? 0, classification, game: gameName, reports, timeElapsed: orderGame.timeElapsed, evaluation, ...names });
      for (const orderId of applyGameEvaluation(orderGame, sets, evaluation, ladder)) this.db.orders.update(orders.get(orderId)!, { kind: 'game', gameId });
    });
  }

  /** build_rs_client_ranking_packet to the player's room, with get_user_game_data's stats
   * (users_new/users.c:1348). The original looks the room up by the stored room_id alone;
   * this port also needs the player to be online, since room id 0 is a real room. */
  private sendClientRanking(playerId: number, game: GameName): void {
    const player = this.db.players.findById(playerId);
    if (!player || !this.db.onlinePlayerIds.has(playerId)) return;
    const live = this.connectionsByRoomId.get(player.roomId);
    if (!live) return;

    const score = scoreSetFor(player, game).rankedScore;
    live.connection.send(
      buildShortPacket(
        RoomLinkPacketType.RsClientRanking,
        encodeRsClientRankingData({
          playerId,
          flags: 0,
          game,
          stats: {
            score: score.points,
            pointsKilled: score.damageInflicted,
            pointsLost: score.damageReceived,
            unitsKilled: 0,
            unitsLost: 0,
            updatesSinceLastGamePlayed: 0,
            gamesPlayed: score.gamesPlayed,
            firstPlaceWins: score.wins,
            lastPlaceWins: score.losses,
            caste: score.rank,
            defaultRoom: player.roomId,
          },
        }),
      ),
    );
  }
}

/** make_update_buddy_string() (users_new/main.c): "Name(login) wants to be your buddy!" on
 * add, "...no longer wants to be your buddy ..." on remove - `player` is whoever initiated the
 * add/remove, not the one receiving the notice. */
function makeUpdateBuddyMessage(player: PlayerRecord, add: boolean): string {
  const playerName = `${player.name}(${player.login})`;
  return add ? `${playerName} wants to be your buddy!` : `${playerName} no longer wants to be your buddy ...`;
}

function upsertBuddy(player: PlayerRecord, buddyId: number, status: BuddyStatus): void {
  const existing = player.buddies.find((b) => b.playerId === buddyId);
  if (existing) {
    existing.status = status;
  } else {
    player.buddies.push({ playerId: buddyId, status });
  }
}
