import type { BuddyEntry, MythPlayerAppearance } from './database';
import type { GameName, MinimumApplicationVersions } from './packets';
import type { RoomInfo } from './roomList';
import type { GameScoreReport, PlayerInfoData, UpdateBuddyData, UpdatePlayerInformationData } from './roomProtocol';
import type { GameNames } from './scoring';

// ---------------------------------------------------------------------------------------
// Room link protocol (common/room_packets.h "rs_*" packets, userd <-> roomd) - 4-byte
// room_packet_header framing, NOT the 8-byte 0xDEAD packet_header used by clients. Only the
// subset this port implements is modeled here.
// ---------------------------------------------------------------------------------------

export interface RoomLinkHeader {
  type: number;
  /** Total packet length in bytes, header included. */
  length: number;
}

// NOTE: this is an internal-only protocol (both ends are this port's own code), so unlike
// PacketType in the client-facing protocol these numeric values don't need to match the
// original room_packets.h enum - they just need to be unique. Grouped by direction for
// readability only.
export enum RoomLinkPacketType {
  // ---- userd -> roomd ----
  RsLoginSuccessful = 0,
  RsLoginFailure = 1,
  RsPing = 2,
  RsUpdateBuddyResponse = 3,
  RsPlayerQueryResponse = 4,
  RsPlayerInfoReply = 5,
  RsGlobalMessage = 6,
  RsMotdChanged = 7,
  RsUpdateOrderStatus = 8,
  RsPlayerRoomList = 9,
  RsClientRanking = 10,
  RsAnnounce = 11,
  RsKickPlayer = 12,
  RsMinimumVersionsChanged = 13,

  // ---- roomd -> userd ----
  RsLogin = 100,
  RsUpdateRoomData = 101,
  RsPlayerEnterRoom = 102,
  RsPlayerLeaveRoom = 103,
  RsUpdateBuddy = 104,
  RsPlayerQuery = 105,
  RsPlayerInfoRequest = 106,
  RsScoreGame = 107,
  RsUpdatePlayerInformation = 108,
  RsRequestAnnounce = 109,
  RsRoomMutedChanged = 110,
}

export interface RsLoginData {
  port: number;
  identifier: number;
  password: string;
}

export interface RsLoginSuccessfulData {
  identifier: number;
  rankedRoom: boolean;
  /** RoomListEntry.tournamentRoom, sent as-is like the original's `short tournament_room`. */
  tournamentRoom: number;
  motd: string;
  /** The room's persisted `.mute` state (rooms.muted); this port's own addition. */
  muted: boolean;
  /** The per-game minimum client versions (minimumVersionStore), re-checked at room login; this port's own addition. */
  minimumVersions: MinimumApplicationVersions;
}

export interface RsLoginFailureData {
  errorCode: number;
}

/** "short status" push, sent by roomd to userd every ROOM_STATUS_UPDATE_INTERVAL_SECONDS. */
export interface RsUpdateRoomDataData {
  playerCount: number;
  gameCount: number;
}

/** The body of both RsPlayerEnterRoom and RsPlayerLeaveRoom. */
export interface RsPlayerRoomData {
  playerId: number;
  roomId: number;
}

/** UpdateBuddyData tagged with the sender's player id (RoomServer.handleUpdateBuddy). */
export interface RsUpdateBuddyData extends UpdateBuddyData {
  playerId: number;
}

export interface RsUpdateBuddyResponseData {
  playerId: number;
  buddies: BuddyEntry[];
}

/** Discriminates what a _rs_player_query_packet is searching for - exactly one of these
 * fields is set, mirroring handle_rs_player_query_packet's dispatch in the original. */
export enum PlayerQueryType {
  Buddy = 0,
  Order,
  Search,
}

export interface RsPlayerQueryData {
  playerId: number;
  /** The requester's game: whose score sets the results' caste and ranking come from. */
  game: GameName;
  queryType: PlayerQueryType;
  /** PlayerQueryType.Buddy */
  buddyIds: number[];
  /** PlayerQueryType.Order */
  orderId: number;
  /** PlayerQueryType.Search */
  searchString: string;
}

/** One buddy/order/player-search result, userd -> roomd. Extends MythPlayerAppearance because
 * the room rebuilds each entry's player_data blob from these fields exactly the way
 * make_packed_player_data() (users_new/users.c) packs it from the stored record: full
 * appearance header, then name and team_name as two NUL-terminated strings. */
export interface PlayerQueryResultEntry extends MythPlayerAppearance {
  playerId: number;
  login: string;
  /** Also the blob's order icon byte, alongside metaserver_player_aux_data.order. */
  orderIndex: number;
  /** aux_data.caste = ranked_score.rank (0-16, see Caste) - also the blob's
   * caste_bitmap_index byte. Not -1: the original never NONEs it out for query results. */
  caste: number;
  /** aux_data.ranking = ranked_score.numerical_rank. A long on the wire - can exceed 32767. */
  ranking: number;
  /** The room this player is currently logged into, 0 if offline - matches
   * metaserver_player_aux_data.room_id, which _buddy_list_packet reuses for these results. */
  roomId: number;
}

export interface RsPlayerQueryResponseData {
  playerId: number;
  queryType: PlayerQueryType;
  results: PlayerQueryResultEntry[];
}

export interface RsPlayerInfoRequestData {
  /** The room connection asking (who the reply gets routed back to) - NOT necessarily the
   * same as requestedPlayerId; only equal for the self-lookup done at room login. */
  requesterId: number;
  requestedPlayerId: number;
  /** The requester's game: the score set shown, and the population its ranks are out of. */
  game: GameName;
}

export interface RsPlayerInfoReplyData extends PlayerInfoData {
  /** The requester (see RsPlayerInfoRequestData.requesterId), not the looked-up player -
   * matches the original's rs_player_info_reply_packet.player_id, which roomd uses only to
   * route the reply back, never to identify whose stats these are. */
  playerId: number;
  /** Only meaningful for the self-lookup done at room login (see RoomServer.handleRoomLogin) -
   * cached on the requester's RoomConnection so a later _buddy_query_packet doesn't need its
   * own round trip to learn the requester's own buddy ids, matching the original's
   * client->buddies (set_client_player_information in room_new/server_code.c). */
  buddies: BuddyEntry[];
}

/** Pushes a chat-style message from userd to one specific player already logged into a room
 * (e.g. a system notice). */
export interface RsGlobalMessageData {
  playerId: number;
  message: string;
}

/** Pushes a MOTD change from userd to every currently-connected room (userd -> roomd,
 * fire-and-forget) - matches build_rs_motd_changed_packet/handle_change_motd. Only updates
 * each room's stored MOTD for future logins; it does not chat-broadcast to players already
 * in the room (the original doesn't either). */
export interface RsMotdChangedData {
  motd: string;
}

/** The per-game minimum client versions changed in the web admin (userd -> roomd, every connected room). Applies to
 * the next room login, like the MOTD: players already in a room stay. This port's own addition. */
export interface RsMinimumVersionsChangedData {
  minimumVersions: MinimumApplicationVersions;
}

/** Pushes an operator announcement from userd to every currently-connected room (userd ->
 * roomd, fire-and-forget), delivered at once to every player already there - unlike RsMotdChangedData above, which
 * only affects the next login. This port's own addition: the original has no working path for this (its
 * _rs_public_announcement_packet plumbing is dead code that nothing ever builds), so there's no original wire shape
 * to match - this reuses RsMotdChangedData's single-string layout. Each room delivers it with RoomServer.sendSystem
 * (see RoomServer.sendSystem), the same _message_of_the_day_packet mechanism as the MOTD itself. */
export interface RsAnnounceData {
  message: string;
}

/** userd -> roomd: remove this player from the room at once (a ban): the room tells them `message`,
 * then drops them like a kick, whether they came in with the game or from the site. Not in the
 * original. */
export interface RsKickPlayerData {
  playerId: number;
  message: string;
}

// RsRequestAnnounce (roomd -> userd) also carries an RsAnnounceData: a room asks userd to broadcast `message` to
// every currently-connected room, right now - the request half of the in-room `.announce` admin command
// (rooms/remoteCommands.ts). userd relays it straight back out via RoomLinkServer.broadcastAnnounce, the same path
// the webadmin `an`/`announce` command and `change_motd`'s `pushNow` use. This port's own addition.

/** roomd -> userd: the room's `.mute` state changed, so userd persists it (rooms.muted) and
 * hands it back in RsLoginSuccessful the next time the room registers. This port's own
 * addition - */
export interface RsRoomMutedChangedData {
  muted: boolean;
}

/** One order member's live online/offline status - struct order_member
 * (users_new/bungie_net_player.h): `{ unsigned long player_id; boolean online; }`. Shared by
 * the internal RsUpdateOrderStatus push and the client-facing _update_order_member_list_packet
 * it triggers (encodeOrderMemberListData/decodeOrderMemberListData in roomProtocol.ts). */
export interface OrderMemberStatus {
  playerId: number;
  online: boolean;
}

/** _rs_update_order_status_packet (userd -> roomd, fire-and-forget): pushes an order's whole
 * member roster, with each member's current online status, to the one room a specific member
 * is connected to - sent to EVERY currently-online member of the order whenever any member's
 * own online status changes (room enter/leave), matching
 * handle_rs_player_enter_room_packet's/handle_rs_player_leave_room_packet's order-status
 * cascade (users_new/main.c) - see RoomLinkServer.refreshOrderMembersOf. `playerId` is who
 * this particular push is *for* (roomd's find_client_from_player_id routes on it) - not
 * itself one of `members`' identifying fields. */
export interface RsUpdateOrderStatusData {
  playerId: number;
  members: OrderMemberStatus[];
}

/** userd -> roomd: one player's already-filtered room list, relayed by the room to that
 * player as a _room_list_packet. The original sends rooms the raw list instead
 * (_rs_room_list_packet) and filters per client room-side (send_room_list_to_client); this
 * port filters userd-side, where every filter input already lives */
export interface RsPlayerRoomListData {
  playerId: number;
  rooms: RoomInfo[];
}

/** struct player_stats (common/stats.h), the 32-byte summary userd hands rooms. The fields
 * are filled from the player's ranked score by get_user_game_data (users_new/users.c:1348);
 * `unitsKilled`, `unitsLost` and `updatesSinceLastGamePlayed` are always 0 there. */
export interface PlayerStats {
  score: number;
  pointsKilled: number;
  pointsLost: number;
  unitsKilled: number;
  unitsLost: number;
  updatesSinceLastGamePlayed: number;
  gamesPlayed: number;
  firstPlaceWins: number;
  lastPlaceWins: number;
  caste: number;
  defaultRoom: number;
}

/** userd -> roomd: rs_client_ranking_packet (common/room_packets.h:192), sent to each
 * player's room after a scored game so the room can refresh its cached caste
 *. `flags` is always 0, as in the original. */
export interface RsClientRankingData {
  playerId: number;
  flags: number;
  /** The game whose score set `stats` is; a room ignores it for a player running another game. */
  game: GameName;
  stats: PlayerStats;
}

/** The room's game classification (room_new/games.h:13-22), from the room's ranked and
 * tournament flags and whether the game was hosted as an order game (add_game_to_room,
 * room_new/server_code.c:2034-2075). userd scores the ranked and unranked classifications alike
 * (db/gameEvaluator.ts's isScoredClassification), as game_evaluator.c:71-72 does. The numbering is the
 * original's. */
export enum GameClassification {
  UnrankedNormal = 0,
  UnrankedOrder = 1,
  RankedNormal = 2,
  RankedOrder = 3,
  TournamentNormal = 4,
  TournamentOrder = 5,
}

/** enum game_ended_code (common/metaserver_common_structs.h:177-181): how a game ended, from
 * the standings' game_ended_code. Only a normally ended game changes points
 * (db/gameEvaluator.ts). */
export enum GameEndedCode {
  Normally = 0,
  WithServerLoss = 1,
  WithPlayerQuit = 2,
}

/** roomd -> userd, fire-and-forget: an agreed game, sent once two game members' reports
 * agree (RoomServer.handleGameScore). Carries the game's classification, the room's roster
 * and both agreeing reports' raw standings; userd merges, scores and stores them
 * (db/gameEvaluator.ts, db/scoredGameStore.ts). The wire layout is this port's own, not
 * rs_score_game_packet's. Its GameNames are the
 * game's map and the host's game name from its game data ('' when unreadable or from an
 * old-build room) and the film saved for it (rooms/filmStore.ts, '' when none). */
export interface RsScoreGameData extends GameNames {
  gameClassification: GameClassification;
  /** The host's game: the score set the game counts in. */
  game: GameName;
  /** The game's roster at scoring time (RoomGame.playerIds), guests included. Only roster
   * players receive points. */
  rosterIds: number[];
  /** The two agreeing reports, the earlier one first. */
  reports: GameScoreReport[];
  /** A demo client was on the roster: userd voids the game (rooms/demoRooms.ts). */
  demo: boolean;
}

/** _rs_update_player_information_packet (roomd -> userd, fire-and-forget): the raw
 * UpdatePlayerInformationData body forwarded unchanged, prefixed with the player id - mirrors
 * common/room_packets.c's build_rs_update_player_information_packet. */
export interface RsUpdatePlayerInformationData extends UpdatePlayerInformationData {
  playerId: number;
}
