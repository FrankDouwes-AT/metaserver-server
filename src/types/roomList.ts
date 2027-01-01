import type { GameName } from './packets';

// ---------------------------------------------------------------------------------------
// rooms.lst (common/room_list_file.c) -
// ---------------------------------------------------------------------------------------

/** One line of rooms.lst: "<app names, |-separated> <id> <ranked> <country> <min caste>
 * <max caste> <tournament>". */
export interface RoomListEntry {
  roomId: number;
  /** Bitmask of APPLICATION_TYPE_BY_NAME values this room accepts clients from. */
  applicationFlags: number;
  ranked: boolean;
  countryCode: number;
  minimumCaste: number;
  maximumCaste: number;
  /** A flag, still sent as the original's short: 0 = a normal room, 1 = a tournament
   * room, which admits only the players of the tournament assigned to it
   * (db/tournamentStore.ts). Any non-zero value is a tournament room for scoring and room_type. */
  tournamentRoom: number;
  /** This room's player limit, the original's per-roomd `-m`. Absent = the global
   * MAXIMUM_PLAYERS_PER_ROOM (rooms/LiveRoomManager.ts). A short on the wire, so 1-32767. */
  maximumPlayers?: number;
  /** Not in the original: a Films room. Advertised to clients as ROOM_INFO_FILMS_FLAGS in room_info,
   * which makes a Myth II 1.8.x host stream its game's film, saved by the room
   *. */
  films: boolean;
}

/** room_info wire struct (common/metaserver_common_structs.h), sent inside the userd
 * _room_list_packet. */
export enum RoomType {
  Unranked = 0,
  Ranked = 1,
  Tournament = 2,
}

export interface RoomInfo {
  roomId: number;
  playerCount: number;
  host: number;
  port: number;
  gameCount: number;
  roomType: RoomType;
  /** Written as ROOM_INFO_FILMS_FLAGS in the first of room_info's unused shorts (RoomListEntry.films). */
  films: boolean;
}

/** userd's live view of one connected room, kept up to date by its RsLogin/RsUpdateRoomData
 * traffic. Used to build the _room_list_packet sent to a client at login. */
export interface RoomRegistration {
  entry: RoomListEntry;
  host: number;
  port: number;
  playerCount: number;
  gameCount: number;
}

/** The per-login inputs findClientAvailableRooms needs that live only on userd's login
 * socket (login_data.application / login_data.country_code / the login name), remembered per real account so
 * userd can still rebuild that player's filtered room list after the login socket is gone -
 * this port's stand-in for the original's _rs_player_application_type_packet / pending
 * app-type bookkeeping. Caste and the admin/employee bypass are read fresh from the
 * PlayerRecord instead, since those can change during a session. */
export interface PlayerRoomListContext {
  applicationType: number;
  /** The game of applicationType. */
  game: GameName;
  countryCode: number;
  /** The address a room registered over loopback (every in-process room) is advertised as to
   * this player - see net/advertisedHost.ts. Unset for a client on this same machine,
   * which keeps the registered 127.0.0.1. */
  advertisedHost?: number;
  /** The login name as userd keeps it (client->username). */
  loginName: string;
  /** The client logged in with _login_application_is_demo_flag (rooms/demoRooms.ts). */
  isDemo: boolean;
}

/** What a room list needs of an account (rooms/availability.ts findPlayerAvailableRooms): read lean for the room-list
 * broadcast (PlayerStore.roomListPlayer), or taken from a whole record (roomListPlayerOf). */
export interface RoomListPlayer {
  playerId: number;
  /** The room the account is in, or was last in. */
  roomId: number;
  isAdmin: boolean;
  isBungieEmployee: boolean;
  /** The ranked caste (rankedScore.rank) of each game the account has a set for. */
  rankedCastes: Partial<Record<GameName, number>>;
}

/** find_client_available_rooms()'s per-client inputs (common/room_packets.c:1388). */
export interface ClientRoomFilter {
  applicationType: number;
  caste: number;
  countryCode: number;
  /** The player's id, matched against tournament rosters; undefined for a guest. */
  playerId: number | undefined;
  /** The admin/Bungie-employee bypass: skips the caste, country and tournament checks. */
  allowAllRooms: boolean;
  /** The client is a demo client: it sees only demo rooms, everyone else none (rooms/demoRooms.ts). */
  isDemo: boolean;
}

/** Which rooms a new player is steered to: see rooms/roomDefaults.ts and rooms/availability.ts. */
export interface RoomListPolicy {
  /** Room ids (NEW_PLAYER_ROOMS) put first in the room list of a new player - a guest or a
   * caste in NEW_PLAYER_MINIMUM_CASTE..NEW_PLAYER_MAXIMUM_CASTE - while they're live, allowed and not full. */
  newPlayerRooms: readonly number[];
  /** A live room's player limit when it has none of its own (the global MAXIMUM_PLAYERS_PER_ROOM). */
  defaultMaximumPlayers: number;
}

/** A `rooms` row (db/roomsStore.ts). */
export interface RoomRow {
  id: number;
  application_flags: number;
  ranked: number;
  country_code: number;
  minimum_caste: number;
  maximum_caste: number;
  tournament_room: number;
  maximum_players: number | null;
  films: number;
  muted: number;
}
