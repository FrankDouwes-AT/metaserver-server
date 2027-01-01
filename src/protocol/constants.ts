/**
 * Wire-format constants ported from the original server/spaghetti/common/metaserver_packets.h
 * and metaserver_codes.h. Field sizes/values are taken directly from the original C structs
 * so this stays binary-compatible with the real protocol as more of it gets ported.
 *
 * Types/enums live in src/types/; this file only holds runtime values.
 */

import { PacketType, ServerMessageCode } from '../types';
import type { GameName } from '../types';

export const PACKET_IDENTIFIER = 0xdead;

// struct packet_header { word packet_identifier; short type; long length; } -> 2 + 2 + 4 bytes
export const HEADER_SIZE = 8;

// MAXIMUM_PACKET_LENGTH from users_new/main.c
export const MAXIMUM_PACKET_LENGTH = 32767;

// The room socket's own, smaller cap - room_new/server_code.c disconnects a client that sends
// a packet over this size, well below MAXIMUM_PACKET_LENGTH above.
export const ROOM_MAXIMUM_PACKET_SIZE = 1536;

// A client that stops reading is disconnected once this many bytes wait unsent in its socket. The original
// kept a fixed circular outgoing queue per client (users_new/main.c OUTGOING_QUEUE_SIZE 64 KB, room_new/server_code.c
// OUTGOING_BUFFER_SIZE 16 KB) and dropped the client when it overflowed; these are four times that, as Node's write buffer also
// holds bytes the original would already have handed to the kernel.
export const MAXIMUM_OUTGOING_BYTES = 256 * 1024;
export const ROOM_MAXIMUM_OUTGOING_BYTES = 64 * 1024;

export const METASERVER_PACKET_VERSION = 1;

export const MAXIMUM_METASERVER_APPLICATION_NAME = 31;
export const MAXIMUM_METASERVER_BUILD_DATE = 31;
export const MAXIMUM_METASERVER_BUILD_TIME = 31;
export const MAXIMUM_METASERVER_USERNAME = 31;
export const MAXIMUM_METASERVER_PLAYER_DATA_SIZE = 128;

// login_data.flags bit 0 (_login_reset_player_data_flag, users_new/main.c) - the client's
// "update server appearance" checkbox. Set: the account's name/colors/icon/team are
// overwritten from this login's player_data blob. Unset: only aux_data.build_version is
// read from it, and the account's previously-stored appearance is kept (and re-echoed).
export const LOGIN_RESET_PLAYER_DATA_FLAG = 1 << 0;
/** _login_application_is_demo_flag (common/metaserver_packets.h:212-219). the original never reads it. */
export const LOGIN_APPLICATION_IS_DEMO_FLAG = 1 << 1;

/** Byte 12 of the authentication token (auth/token.ts): what userd tells the room about the
 * client at room admission (rooms/demoRooms.ts). */
export const TOKEN_FLAG_DEMO = 1 << 0;
export const TOKEN_FLAG_ALLOW_ALL_ROOMS = 1 << 1;

// AUX_PLAYER_* flags for metaserver_player_aux_data.flags (common/metaserver_common_structs.h)
export const AUX_PLAYER_IS_ADMIN = 1 << 0;
export const AUX_PLAYER_ANONYMOUS = 1 << 1; // guest
export const AUX_PLAYER_BUNGIE_ICON = 1 << 2; // Bungie employee

// sizeof(struct myth_metaserver_player_data) (users_new/bungie_net_player.h) - the fixed
// header at the start of a client's opaque _set_player_data_packet blob. The player's
// screen name (and, after that, a NUL-terminated team name) follows immediately after this
// many bytes - see room_new/server_code.c's GET_CLIENT_SCREEN_NAME macro.
export const MYTH_METASERVER_PLAYER_DATA_HEADER_SIZE = 38;

// MAXIMUM_METASERVER_GAME_DATA_SIZE (common/metaserver_common_structs.h) - the cap on
// _create_game_packet's opaque trailing blob. The original also rejects (disconnects) a
// client whose blob is under 512 bytes (handle_create_game_packet) - this port's own test
// client doesn't build a real one, so it isn't held to that minimum, only the maximum.
export const MAXIMUM_METASERVER_GAME_DATA_SIZE = 1024;

// MAXIMUM_TEAMS_PER_MAP / MAXIMUM_PLAYERS_PER_MAP (common/metaserver_common_structs.h:22-23):
// the fixed slot counts in struct bungie_net_game_standings, so a _game_score_packet body is
// always 4 (game_id) + 24 (standings header) + 16 * 12 (teams) + 16 * 28 (players) = 668
// bytes - see GameStandings' doc comment in types.ts.
export const MAXIMUM_TEAMS_PER_MAP = 16;
export const MAXIMUM_PLAYERS_PER_MAP = 16;
export const GAME_SCORE_PACKET_SIZE = 4 + 24 + MAXIMUM_TEAMS_PER_MAP * 12 + MAXIMUM_PLAYERS_PER_MAP * 28;

// Myth's game clock: 30 ticks per second. Confirmed for new_game_parameter_data's
// time_limit/pregame_time_limit from real films, and for the standings' times from a real
// _game_score_packet (see db/gameEvaluator.ts's MIN_GAME_TICKS).
export const MYTH_TICKS_PER_SECOND = 30;

// Not in the original: the value a Myth II 1.8.x client reads from the first of room_info's five
// "unused" shorts to show a room as a Films room (and to stream its games' films there).
// Found by trying values against a real client (2026-09-28): bits 0 and 1 together - either
// alone shows nothing.
export const ROOM_INFO_FILMS_FLAGS = 0x0003;

// The first synthesized guest player id (rooms/RoomServer.ts, the original's
// find_guest_user_id()). Every id from here up is a guest's, well above any real player id
// (sequential from 1, db/playerStore.ts). userd's scoring treats them as unknown players.
export const FIRST_GUEST_PLAYER_ID = 0x40000000;

// sizeof(struct metaserver_game_description) (common/metaserver_common_structs.h) - the fixed
// header at the start of that blob. The game's name, then its map's name, follow as two
// NUL-terminated strings right after it - room_new/games.h's `struct game_data_buffer {
// char unknown_data[568]; }` and its GET_GAME_NAME/GET_GAME_MAP macros. See
// GameDescription's doc comment in types.ts.
export const METASERVER_GAME_DESCRIPTION_SIZE = 568;

// Byte offsets inside that header (struct new_game_parameter_data, its first member):
// `short type; short scoring; unsigned long option_flags; ...`.
export const GAME_DESCRIPTION_TYPE_OFFSET = 0;
export const GAME_DESCRIPTION_SCORING_OFFSET = 2;
export const GAME_DESCRIPTION_OPTION_FLAGS_OFFSET = 4;
/** `long time_limit`, in game ticks (30 per second): matches the standings' time_limit (3600 in the real 1.8.5 game of
 * test/helpers/realClientGame.ts). */
export const GAME_DESCRIPTION_TIME_LIMIT_OFFSET = 8;
/** `short` at +0x12 (after the scenario tag and the difficulty): the map's player limit, the 16 of "1/16 Players" in the
 * client's game list. Read off real hosted games: 16 for "The Dessert Between Your Teeth", 2 for "Mudpit Massacre (Dark)". */
export const GAME_DESCRIPTION_MAXIMUM_PLAYERS_OFFSET = 0x12;
/** `short` at +0x16: the most teams the host allows, -1 while "teams allowed" (GAME_OPTION_ALLOW_MULTIPLAYER_TEAMS) is off.
 * Read off a real game before and after the host turned teams on with a limit of 2. */
export const GAME_DESCRIPTION_MAXIMUM_TEAMS_OFFSET = 0x16;

// The ranked-room rules the 1.8.5 client applies only in its own host dialog (0x95c93-0x9636e), checked again by the
// room (rooms/rankedRules.ts): at least 10800 ticks (6 minutes; 1800 elsewhere; a real client in a ranked room sends
// exactly 10800 for a shorter pick, 810000 for the 450-minute maximum) and these two option_flags bits clear (their
// meaning is unnamed in the disassembly).
export const RANKED_MINIMUM_TIME_LIMIT = 10800;
export const RANKED_FORBIDDEN_OPTION_FLAGS = 0x80 | 0x100000;

// NETWORK_GAME_NAME_LENGTH/NETWORK_MAP_NAME_LENGTH (common/metaserver_common_structs.h) - the
// game-search daemon truncates stored names to these.
export const NETWORK_GAME_NAME_LENGTH = 31;
export const NETWORK_MAP_NAME_LENGTH = 63;

// The GAME_OPTION_* bits of new_game_parameter_data.option_flags that the game-search
// matcher reads (common/game_search_packets.h - "we get these flags as-is in a packet from
// the client"). Each backs one GameSearchQueryData tri-state; note enemy_visibility is
// tested against the overhead-map bit, not LIMITED_VISIBILITY, matching games_list.c.
export const GAME_OPTION_ALLOW_MULTIPLAYER_TEAMS = 1 << 1;
export const GAME_OPTION_ALLOW_UNIT_TRADING = 1 << 4;
export const GAME_OPTION_ALLOW_VETERANS = 1 << 5;
export const GAME_OPTION_ALLOW_ALLIANCES = 1 << 13;
export const GAME_OPTION_ALLOW_OVERHEAD_MAP = 1 << 14;

// sizeof(struct game_search_query_packet) (common/metaserver_packets.h): eight shorts before
// the two NUL-terminated name strings.
export const GAME_SEARCH_QUERY_HEADER_SIZE = 16;

// NONE as a short - game_search_query_packet.s_game_scoring's "any scoring" value.
export const NONE_SHORT = -1;

// authentication_token is unsigned char[MAXIMUM_HANDOFF_TOKEN_SIZE] (common/authentication.h)
export const MAXIMUM_HANDOFF_TOKEN_SIZE = 32;

export const GUEST_ACCOUNT_NAME = 'guest';

// "_MYTHDEV" session-key handshake (common/DiffieHellman.cpp, common/encodePackets.cpp) -
// see protocol/sessionEncryption.ts.
export const SESSION_KEY_SIZE = 8;
export const SESSION_KEY_DH_PRIME = 32717;
export const SESSION_KEY_DH_GENERATOR = 18334;
export const SESSION_KEY_CHECK_1 = Buffer.from([23, 34, 232, 45, 34, 53, 28, 214]);
export const SESSION_KEY_CHECK_2 = Buffer.from([40, 92, 34, 234, 4, 82, 8, 42]);
export const SESSION_KEY_NUM_ROUNDS = 1;

// MINIMUM_PATCH_VERSION_REQUIRED from users_new/main.c - version_control_packet.patch_number
// below this causes the real server to drop the connection.
export const MINIMUM_PATCH_VERSION_REQUIRED = 3;

// #define NONE -1 (common/cseries.h) - used on the wire as the "no such id" sentinel for
// unsigned long fields such as myth_metaserver_chat_packet.selected_player_id.
export const NONE = 0xffffffff;

// _chat_message_directed_flag = FLAG(_chat_message_directed_bit) (room_new/server_code.c:84-88),
// myth_metaserver_chat_packet.flags - see ChatMessageData's doc comment in types.ts.
export const CHAT_MESSAGE_DIRECTED_FLAG = 1;

export function packetTypeName(type: number): string {
  return PacketType[type] ?? `Unknown(${type})`;
}

// messages[] from common/metaserver_codes.h
export const SERVER_MESSAGES: Record<number, string> = {
  [ServerMessageCode.SyntaxError]: 'Syntax error (unrecognized command).',
  [ServerMessageCode.LoginFailedGamesNotAllowed]: 'Login failed (Games not allowed at this time).',
  [ServerMessageCode.LoginFailedInvalidVersion]: 'Login failed (Invalid Game Version number).',
  [ServerMessageCode.LoginFailedBadUserOrPassword]: 'Login failed (Bad user or Password).',
  [ServerMessageCode.UserNotLoggedIn]: 'User not logged in.',
  [ServerMessageCode.BadMetaserverVersion]: 'Bad metaserver version.',
  [ServerMessageCode.UserAlreadyLoggedIn]: 'User already logged in!',
  [ServerMessageCode.UnknownGameType]: 'Unknown game type!',
  [ServerMessageCode.LoginSuccessful]: 'User logged in.',
  [ServerMessageCode.LogoutSuccessful]: 'User logged out.',
  [ServerMessageCode.PlayerNotInRoom]: 'Player not in a room!',
  [ServerMessageCode.GameAlreadyExists]: 'You already created a game!',
  [ServerMessageCode.AccountAlreadyLoggedIn]: 'This account is already logged in!',
  [ServerMessageCode.RoomFull]: 'The desired room is full!',
  [ServerMessageCode.MetaserverAccountLocked]: 'Your account has been locked',
  [ServerMessageCode.MetaserverNotSupported]: 'The game server for your product has been shutdown',
  [ServerMessageCode.LoginFailedGuestsNotAllowed]: 'Login failed (Guests not allowed).',
  [ServerMessageCode.LoginFailedGuestNameInUse]: 'Login failed (Guest name already in use).',
};

// Bit 1 << 3 is retired (the original's fourth game), never reused.
// room_types[] from common/room_list_file.c - maps login_data.application to a game flag.
// "MYTH" (no suffix) is a special case for old Myth II 1.3.x clients and is treated as MYTH2.
export const APPLICATION_TYPE_BY_NAME: Record<string, number> = {
  MYTH: 1 << 1,
  MYTH1: 1 << 0,
  MYTH2: 1 << 1,
  MYTH3: 1 << 2,
};

export const GAME_NAMES = ['MYTH1', 'MYTH2', 'MYTH3'] as const;

/** How each game is named to people (web pages, `.caste`). Myth I (`MYTH1`) is shown as "Myth TFL"; code, tokens and docs say Myth I. */
export const GAME_LABELS: Record<GameName, string> = { MYTH1: 'Myth TFL', MYTH2: 'Myth II', MYTH3: 'Myth III' };

/** Myth II's game types by name: slot N of a score set's `rankedScoresByGameType` (db/constants.ts's
 * MAXIMUM_NUMBER_OF_GAME_TYPES slots) is value N of Myth II's game-type enum. Myth II only: the other games use the slots differently. */
export const GAME_TYPE_NAMES = [
  'Body Count',
  'Steal the Bacon',
  'Last Man on the Hill',
  'Scavenger Hunt',
  'Flag Rally',
  'Capture the Flag',
  'Balls on Parade',
  'Territories',
  'Captures',
  'King of the Hill',
  'Stampede!',
  'Assassin',
  'Hunting',
  'None',
  'King of the Hill (TFL)',
  'King of the Map',
] as const;

/** A game type's name for people, "Type N" for a slot outside the list. */
export function gameTypeName(gameType: number): string {
  return GAME_TYPE_NAMES[gameType] ?? `Type ${gameType}`;
}

/** The game a login's application flag (APPLICATION_TYPE_BY_NAME) stands for; `MYTH` is MYTH2's flag. */
export function gameNameForApplicationType(flag: number): GameName | undefined {
  return GAME_NAMES.find((name) => APPLICATION_TYPE_BY_NAME[name] === flag);
}

// room_types[] as load_room_list() uses it for a rooms.lst line's application names: there,
// "MYTH" means every Myth (room_list_file.c:52), not the MYTH2 alias a client login gets.
export const ROOM_APPLICATION_FLAGS_BY_NAME: Record<string, number> = {
  ...APPLICATION_TYPE_BY_NAME,
  MYTH: (1 << 0) | (1 << 1) | (1 << 2),
};

// MAXIMUM_ROOMS_PER_PLAYER (common/room_packets.h:61): "a client side limitation" - the room
// list a player is sent is cut to this many entries after sorting.
export const MAXIMUM_ROOMS_PER_PLAYER = 24;
