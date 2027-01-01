import { ListVerb } from './roomProtocol';
import type { GameDescription, GameListEntry, GameSearchQueryData } from './roomProtocol';
import type { GameName } from './packets';

// ---------------------------------------------------------------------------------------
// Game search protocol (common/game_search_packets.h, room <-> the game-search daemon) -
// 4-byte room_packet_header framing, same shared header as the room-link and web-admin
// protocols.. Like RoomLinkPacketType, this is an internal-only
// protocol (no real Myth client speaks it in this port), so the numeric type ids below don't
// need to match the original's game_search_new enum - they just need to be unique.
// ---------------------------------------------------------------------------------------

export enum GameSearchPacketType {
  GsLogin = 0,
  GsUpdate = 1,
  GsQuery = 2,
  GsQueryResponse = 3,
}

/** _required/_despised/_dontcare (common/metaserver_common_structs.h), with the original's
 * own numbering - a real client's _game_search_query_packet carries these exact values (see
 * GameSearchQueryData), and the room relays them to the daemon unchanged. Note that 0 means
 * *required*, not "don't care": a zeroed query asks for every option to be on. Any value
 * other than Required/Despised behaves as DontCare, matching games_list.c's matcher (which
 * only ever tests for the first two). */
export enum GsTriState {
  Required = 0,
  Despised = 1,
  DontCare = 2,
}

/** Sent once by a room on connecting to the game-search daemon. The original only
 * range-checks room_id (0-128); this port doesn't even enforce that, since roomId already
 * comes from a trusted, in-process-family source (a RoomServer this deployment itself
 * started), not an untrusted client. */
export interface GsLoginData {
  roomId: number;
}

/** Sent by a room every time a hosted game is created/changed/removed - mirrors the
 * _create_game_packet/_remove_game_packet flow that already drives a room's own
 * _game_list_packet broadcast to its connected clients (see GameListData). */
export interface GsUpdateData extends GsQueryResultEntry {
  verb: ListVerb;
  /** The hosting client's game (GameRecord.game), for game alerts. This port's own field, last on the wire; a
   * body without it decodes as MYTH2. */
  application: GameName;
  /** The host has started the game (GameRecord.startedAt set): it is no longer open to join. This port's own field,
   * after `application` on the wire; a body without it decodes as false. */
  started: boolean;
}

/** gs_query_packet (room -> daemon): a client's GameSearchQueryData, tagged with the
 * requester's player id (so the room can route the reply back) and this port's own `ranked` filter. `ranked` has no
 * counterpart on the client packet - the room always relays GsTriState.DontCare for it - and exists for this port's
 * own direct daemon queries (see test/helpers/gameSearchClient.ts).
 * matcher uses (`gameType` is carried but never filtered on, matching the original). */
export interface GsQueryData extends GameSearchQueryData {
  playerId: number;
  ranked: GsTriState;
  /** The asker is staff (admin or Bungie employee): the demo-room filter doesn't apply. */
  allowAllRooms: boolean;
}

export interface GsQueryResultEntry {
  roomId: number;
  ranked: boolean;
  game: GameListEntry;
}

/** Capped at MAXIMUM_GAME_SEARCH_RESPONSES matches, same as the original
 * (protocol/gameSearch/constants.ts). */
export interface GsQueryResponseData {
  playerId: number;
  results: GsQueryResultEntry[];
}

/** server/GameSearchServer.ts's internal per-game bookkeeping: a GsQueryResultEntry plus
 * which connection registered it, so all of a crashed/closed room's games can be dropped
 * together - see the file's own doc comment. */
export interface StoredGame extends GsQueryResultEntry {
  ownerConnectionId: number;
  /** game.gameData's fixed header and names, parsed once when the game is registered (the
   * original's transform_update_packet_to_gamedata) rather than on every query. */
  description: GameDescription;
}

/** A game the game-search daemon holds, as GameSearchServer tells its listener. */
export interface OpenedGame {
  roomId: number;
  gameId: number;
  creatingPlayerId: number;
  /** The hosting client's game. */
  application: GameName;
  description: GameDescription;
  /** The host has started it: no longer open to join. */
  started: boolean;
}

/** Who GameSearchServer tells about games coming and going (the API's event feed). */
export interface GameSearchListener {
  gameAdded(game: OpenedGame): void;
  gameChanged(game: OpenedGame): void;
  gameRemoved(roomId: number, gameId: number): void;
}
