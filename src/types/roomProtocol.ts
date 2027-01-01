import type { GameRankData, RgbColor, ScoreDatum, ScoreSet } from './database';
import { GsTriState } from './gameSearch';

// ---------------------------------------------------------------------------------------
// Room daemon (room_new/*.c), client-facing protocol -
//
// Every body here - `ChatMessageData`/`DirectedMessageData`, `PlayerListEntry`, room login,
// set-player-data, game list/hosting and `GameScoreData` - is the real byte-exact wire
// format, since a real client needs each of them (chat and game scoring were the last to be
// fixed.). The packet
// type ids and the outer 8-byte packet_header framing are faithful throughout.
// ---------------------------------------------------------------------------------------

export enum RoomClientState {
  AwaitingLogin,
  LoggedIn,
  /** Sent _logout_packet: removed from the room (game/roster cleanup already ran, see
   * RoomServer.leaveRoom) but the socket itself is left open, unlike every other terminal
   * state here - the client is expected to close its own side next. */
  LoggedOut,
}

// room_login_data (client -> room, packet type _room_login_packet)
export interface RoomLoginData {
  token: Buffer;
  name: string;
}

// room_login_successful_packet (room -> client)
export interface RoomLoginSuccessfulData {
  playerId: number;
  maximumPlayers: number;
}

export interface ChatMessageData {
  playerId: number;
  playerName: string;
  message: string;
  color: RgbColor;
  /** myth_metaserver_chat_packet.flags - CHAT_MESSAGE_DIRECTED_FLAG when the sender had a
   * player selected in their room-list UI, 0 for ordinary public chat. The real client
   * uses this (together with `selectedPlayerId`) to decide whether to show the message at
   * all, since the server broadcasts every chat packet to the whole room regardless -
   * see handle_room_broadcast_packet (room_new/server_code.c:1353-1389) and
   * send_chat_message (room_new/server_code.c:2611-2647). */
  flags: number;
  /** myth_metaserver_chat_packet.selected_player_id - the player id the sender had
   * selected, or NONE (-1) for ordinary public chat. */
  selectedPlayerId: number;
}

export interface DirectedMessageData extends ChatMessageData {
  targetPlayerId: number;
  localEcho: boolean;
}

/** _add_player_verb/_delete_player_verb/_change_player_verb and _add_game_verb/_delete_game_verb/
 * _change_game_verb (metaserver_common_structs.h): two C enums with the same numbering, the verb of
 * metaserver_player_aux_data and of metaserver_game_aux_data. These exact numeric values are on the
 * wire, unlike most of this port's other internal-only enums, so they can't be renumbered freely. */
export enum ListVerb {
  Add = 0,
  Delete = 1,
  Change = 2,
}

/** Mirrors struct metaserver_player_aux_data (24 bytes) plus its trailing opaque
 * `player_data` blob. This port doesn't parse `playerData`
 * itself beyond extracting a screen name for its own internal use (see
 * protocol/roomProtocol.ts's extractScreenName) - it's the client's own opaque
 * appearance/identity blob, uploaded via `_set_player_data_packet` and relayed as-is,
 * exactly like the original. Empty (`Buffer.alloc(0)`) until the player's first
 * `_set_player_data_packet` arrives. */
export interface PlayerListEntry {
  playerId: number;
  /** AUX_PLAYER_IS_ADMIN | AUX_PLAYER_ANONYMOUS | AUX_PLAYER_BUNGIE_ICON bitmask. */
  flags: number;
  /** Always the player's own caste, regardless of guest/ranked-room status - matches
   * handle_set_player_data's `player_aux_data.ranking = client->caste` exactly (yes, this
   * duplicates `caste` below unconditionally; the original does this too). */
  ranking: number;
  roomId: number;
  /** The player's caste, or -1 (NONE) for a guest or in an unranked room - unlike `ranking`
   * above, this one IS conditioned on that. */
  caste: number;
  order: number;
  playerData: Buffer;
}

export interface PlayerListUpdate {
  verb: ListVerb;
  player: PlayerListEntry;
}

/** _player_list_packet's body is a sequence of one or more entries back to back, no count
 * field - matches synchronize_player_list() in the original, which batches "tell this
 * client about everyone in the room" into a single packet.
 * Most call sites here only ever send a single-element array (matching
 * synchronize_player_list's other, single-entry mode), but the decoder must handle either. */
export type PlayerListData = PlayerListUpdate[];

/** _create_game_packet's body: a fixed 4-byte {port, order} prefix, then `gameData` -
 * MAXIMUM_METASERVER_GAME_DATA_SIZE(1024)-byte-capped opaque bytes (the real Myth engine's
 * own `new_game_parameter_data`, which the room never parses - matches
 * `_set_player_data_packet`'s opaque-blob precedent, see PlayerListEntry's doc comment).
 * The original disconnects a client whose gameData is under 512 bytes
 * (`handle_create_game_packet`'s `game_data_length < 512` check) - this port's own test
 * client doesn't build a real one, so RoomServer.ts's handler is lenient about this for
 * non-real clients; */
export interface CreateGameData {
  port: number;
  order: number;
  gameData: Buffer;
}

/** No count field - matches build_game_player_list_packet: game_id followed by a run of
 * unsigned long player ids, with the count derived from the body length. */
export interface GamePlayerListData {
  gameId: number;
  playerIds: number[];
}

/** One entry of _game_player_team_list_packet (PacketType.GamePlayerTeamList): a long player
 * id, a short team index (the same index the standings use), and a short of padding. */
export interface GamePlayerTeamEntry {
  playerId: number;
  teamIndex: number;
}

/** PacketType.GamePlayerTeamList's body: game_id (-1 from the host, like _game_player_list_packet
 * and _game_score_packet), a long player count, then that many GamePlayerTeamEntry. */
export interface GamePlayerTeamListData {
  gameId: number;
  players: GamePlayerTeamEntry[];
}

/** struct set_player_mode_packet { short mode; } (common/metaserver_packets.h:300) - the
 * client's own deafness toggle, the only thing that sets or clears CLIENT_DEAF
 * (handle_set_player_mode_packet, room_new/server_code.c:1812). */
export enum PlayerMode {
  Listening = 0,
  Deaf = 1,
}

export interface SetPlayerModeData {
  /** Raw, unvalidated - the room disconnects a client that sends anything but a PlayerMode. */
  mode: number;
}

/** struct start_game_packet: gameTimeInSeconds followed by 8 bytes of unused padding. */
export interface StartGameData {
  gameTimeInSeconds: number;
}

/** Who won, for test/helpers/standings.ts's two-team report builder: a `won` player is on
 * the first-place team, everyone else on the last-place one. */
export interface GameScoreEntry {
  playerId: number;
  won: boolean;
  /** playerFinishedGameFlag, default true. */
  finished?: boolean;
  unitsKilled?: number;
  unitsLost?: number;
}

/** struct bungie_net_game_standings_team (common/metaserver_common_structs.h:184), 12
 * bytes. The flags are C shorts and kept as numbers so a report round-trips byte for byte. */
export interface GameStandingsTeam {
  /** 0 is first place, 1 second, and so on. */
  place: number;
  captainPlayerIndex: number;
  /** 0 if the team had no players and should be ignored. */
  teamValidFlag: number;
  /** Nonzero if all of the team's units were wiped out. */
  teamEliminatedFlag: number;
  /** Only valid if the team was eliminated. */
  timeOfElimination: number;
}

/** struct bungie_net_game_standings_player (common/metaserver_common_structs.h:195), 28 bytes. */
export interface GameStandingsPlayer {
  /** Only meaningful as an index into GameStandings.teams. */
  teamIndex: number;
  /** 0 if the player dropped before the game ended. */
  playerFinishedGameFlag: number;
  /** Only valid if the player did not finish the game. */
  timePlayed: number;
  unitsKilled: number;
  /** Friendly kills included, so it needn't match the opponents' unitsKilled. */
  unitsLost: number;
  /** Damage dealt to enemy units minus damage to your own (friendly fire): the in-game
   * results screen's "Dmg" column. A player who hurt mostly their own units might send a
   * negative value (not seen yet); the damage share counts it as 0. */
  pointsKilled: number;
  /** All damage your units took, enemy and friendly. It equals the opponents' pointsKilled
   * only when nobody hit their own units - */
  pointsLost: number;
  playerId: number;
}

/** struct bungie_net_game_standings (common/metaserver_common_structs.h:208): a 24-byte
 * header followed by 16 team and 16 player slots (MAXIMUM_TEAMS_PER_MAP,
 * MAXIMUM_PLAYERS_PER_MAP). Only the first numberOfTeams / numberOfPlayers slots are
 * meaningful; the decoder still returns all 16 of each. */
export interface GameStandings {
  gameEndedCode: number;
  /** The game type, indexing ScoreDatum-by-game-type arrays. */
  gameScoring: number;
  versionNumber: number;
  /** In game ticks (30 per second), like new_game_parameter_data's times - confirmed by a
   * real report, see db/gameEvaluator.ts's MIN_GAME_TICKS. */
  timeLimit: number;
  /** Same unit as timeLimit. db/gameEvaluator.ts's minimum game length is checked against it. */
  actualTimeElapsed: number;
  /** The player who sent these standings, so it differs between otherwise identical reports. */
  reportingPlayerId: number;
  numberOfPlayers: number;
  numberOfTeams: number;
  teams: GameStandingsTeam[];
  players: GameStandingsPlayer[];
}

/** _game_score_packet (client -> room): struct game_score_packet { unsigned long game_id;
 * struct bungie_net_game_standings standings; } (common/metaserver_packets.h:187), 668 bytes. */
export interface GameScoreData {
  gameId: number;
  standings: GameStandings;
}

/** One member's _game_score_packet as RoomServer keeps it and forwards it to userd: the
 * raw standings plus who sent them. The standings' own reportingPlayerId is client-written,
 * so the room's knowledge of the sender (`reporterId`) is what counts. Two reports agree
 * per rooms/gameStandings.ts's sameScoreReport. */
export interface GameScoreReport {
  reporterId: number;
  standings: GameStandings;
}

/** _player_info_query_packet (client -> room): the Stats-button request, just the target
 * player's id (struct player_info_query_packet { long player_id; } - common/metaserver_packets.h). */
export interface PlayerInfoQueryData {
  requestedPlayerId: number;
}

/** _update_buddy_packet (client -> room): struct update_buddy_packet { long buddy_id;
 * boolean add; } (common/metaserver_packets.h) - both fields are 4 bytes on the wire (see
 * its byte_swap_code table, common/metaserver_packets.c). The room tags on the sender's own
 * playerId (from its own connection state, not carried on the wire) before forwarding to
 * userd as RsUpdateBuddyData - see RoomServer.handleUpdateBuddy. */
export interface UpdateBuddyData {
  buddyId: number;
  add: boolean;
}

/** _update_player_information_packet (client -> room): the Player Info dialog's save action.
 * No header struct - just 4 raw NUL-terminated strings back to back (see
 * common/metaserver_packets.c's build_update_player_information_packet). Forwarded as-is to
 * userd (see RsUpdatePlayerInformationData) and persisted onto PlayerRecord. */
export interface UpdatePlayerInformationData {
  city: string;
  state: string;
  country: string;
  quote: string;
}

/** _player_info_packet (room -> client): the Stats-button reply, built from the room-link
 * RsPlayerInfoReplyData (which extends this with its routing fields). See common/metaserver_packets.c's
 * build_player_info_packet and.
 * The player's own unranked/ranked/per-game-type scores are its ScoreSet fields (not the tournament score, which has no wire slot). */
export interface PlayerInfoData extends Omit<ScoreSet, 'tournamentScore'> {
  isAdmin: boolean;
  isBungieEmployee: boolean;
  orderIndex: number;
  orderName: string;
  iconIndex: number;
  primaryColor: RgbColor;
  secondaryColor: RgbColor;
  login: string;
  name: string;
  city: string;
  state: string;
  country: string;
  quote: string;
  orderUnrankedScore: ScoreDatum;
  orderRankedScore: ScoreDatum;
  orderRankedScoresByGameType: ScoreDatum[];
  /** overall_rank_data.total_users/.total_orders (users_new/rank.h) - the denominator behind
   * every ScoreDatum.numericalRank ("Rank: x/y" in the client's Stats dialog). Both counts are
   * global (not per-game-type or per-caste): build_overall_ranking_data() assigns a
   * numericalRank to every player/order record regardless of activity, so the count is simply
   * the size of that same population - see db/ranking.ts's computeCasteRanks(). */
  totalRankedPlayers: number;
  totalRankedOrders: number;
  /** overall_rank_data.ranked_game_data/.ranked_game_data_by_game_type/
   * .order_ranked_game_data/.order_ranked_game_data_by_game_type (users_new/rank.h) - the
   * room-wide leaderboard summary shown alongside a player's own numbers in the Stats
   * dialog's progress bars ("Top Ranked:", and each bar's fill = value/best). The original
   * never computes the *unranked* equivalents either (`unranked_game_data`/
   * `order_unranked_game_data` stay zero in the source too - see
   * `calculate_rankings_for_gametype` in `users_new/rank.c`, which only ever touches the
   * ranked buckets), so this port doesn't compute those two either. */
  rankedGameData: GameRankData;
  rankedGameDataByGameType: GameRankData[];
  orderRankedGameData: GameRankData;
  orderRankedGameDataByGameType: GameRankData[];
}

/** Mirrors struct metaserver_game_aux_data (32 bytes) plus its trailing opaque `gameData`
 * blob - see CreateGameData's doc comment and. Unlike this port's previous invented fields
 * (gameName/mapName/playerCount/maxPlayers/ranked), none of those exist on the wire - a game's name/map/player-cap
 * all live inside the opaque blob a real client uploads via _create_game_packet and parses back out of
 * _game_list_packet itself. The room daemon (original or this port) never introspects it beyond size; only the
 * game-search daemon reads its header and names, to match queries - see GameDescription. */
export interface GameListEntry {
  gameId: number;
  /** The creating player's own connection IP (unsigned long) - how another client knows
   * which peer to connect to in order to join. */
  host: number;
  port: number;
  /** Single byte - the hosting client's build version, informational only. */
  version: number;
  /** -1 (NONE) for an infinite or not-yet-started game, else seconds left. */
  secondsRemaining: number;
  creatingPlayerId: number;
  gameData: Buffer;
}

/** _game_list_packet's body is a sequence of one or more entries back to back, no count
 * field - same batching as PlayerListData, see its doc comment. */
export type GameListData = { verb: ListVerb; game: GameListEntry }[];

/** The fields of a real client's game-data blob (CreateGameData.gameData) that the
 * game-search matcher needs - see protocol/roomProtocol.ts's decodeGameDescription. The blob
 * starts with the Myth engine's 568-byte `struct metaserver_game_description` (its
 * `new_game_parameter_data parameters` first), followed by two NUL-terminated strings: the
 * game's name and its map's name. room_new/games.h's GET_GAME_NAME/GET_GAME_MAP and
 * game_search_new's transform_update_packet_to_gamedata both read the names from exactly
 * there. A blob too short to contain the header (this port's own test client used to send
 * one) decodes as every field zero and both names empty. */
export interface GameDescription {
  /** parameters.type - carried, but no filter ever reads it (see GsQueryData). */
  gameType: number;
  /** parameters.scoring: the Myth II game type as players know it (body count, steal the
   * bacon, ...) - the same index users_new's game_evaluator.c scores
   * ranked_scores_by_game_type[] under. */
  scoring: number;
  /** parameters.option_flags - GAME_OPTION_* in protocol/constants.ts. */
  optionFlags: number;
  gameName: string;
  mapName: string;
}

/** _game_search_query_packet (client -> room): struct game_search_query_packet
 * (common/metaserver_packets.h) - eight shorts, in this order (veterans comes BEFORE
 * unit_trading here, unlike gs_query_packet), then the game-name and map-name substrings as
 * two NUL-terminated strings. `gameScoring` is NONE (-1) for "any"; every other filter is a
 * GsTriState. The room answers with a _game_list_pref_packet - see
 * RoomServer.handleGameSearchResponse. */
export interface GameSearchQueryData {
  gameType: number;
  gameScoring: number;
  veterans: GsTriState;
  unitTrading: GsTriState;
  teams: GsTriState;
  alliances: GsTriState;
  enemyVisibility: GsTriState;
  gameName: string;
  mapName: string;
}
