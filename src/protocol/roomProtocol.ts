/**
 * Encode/decode functions for the client<->room packet bodies (login, chat, player list, game management). Uses the
 * SAME 8-byte packet_header framing as the userd protocol (see protocol/packets.ts's encodeHeader/buildPacket) -
 * confirmed against a real client: "the wire framing on the client<->room socket is struct
 * packet_header", not the 4-byte room_packet_header used only for the room<->userd link.
 *
 * The client-facing bodies here are the real Myth-engine struct layouts (the last simplified one, _game_score_packet,
 * was replaced for, and _directed_data_packet's prefix was fixed for). See the "Room daemon" section of src/types/
 * and.
 */

import { PacketReader, PacketWriter } from './binary';
import {
  GAME_DESCRIPTION_MAXIMUM_PLAYERS_OFFSET,
  GAME_DESCRIPTION_MAXIMUM_TEAMS_OFFSET,
  GAME_DESCRIPTION_OPTION_FLAGS_OFFSET,
  GAME_DESCRIPTION_SCORING_OFFSET,
  GAME_DESCRIPTION_TIME_LIMIT_OFFSET,
  GAME_DESCRIPTION_TYPE_OFFSET,
  GAME_SCORE_PACKET_SIZE,
  GAME_SEARCH_QUERY_HEADER_SIZE,
  MAXIMUM_HANDOFF_TOKEN_SIZE,
  MAXIMUM_PLAYERS_PER_MAP,
  MAXIMUM_TEAMS_PER_MAP,
  METASERVER_GAME_DESCRIPTION_SIZE,
  MYTH_METASERVER_PLAYER_DATA_HEADER_SIZE,
} from './constants';
import { MAXIMUM_BUDDIES, MAXIMUM_NUMBER_OF_GAME_TYPES } from '../db/constants';
import {
  BuddyStatus,
  ListVerb,
  type BuddyEntry,
  type ChatMessageData,
  type CreateGameData,
  type DirectedMessageData,
  type GameDescription,
  type GameListData,
  type GameListEntry,
  type GamePlayerListData,
  type GamePlayerTeamListData,
  type GameRankData,
  type GameScoreData,
  type GameStandings,
  type GameStandingsPlayer,
  type GameStandingsTeam,
  type GameSearchQueryData,
  type GsTriState,
  type MythPlayerAppearance,
  type OrderMemberStatus,
  type PlayerInfoData,
  type PlayerInfoQueryData,
  type PlayerListData,
  type PlayerListEntry,
  type PlayerQueryResultEntry,
  type RgbColor,
  type RoomLoginData,
  type RoomLoginSuccessfulData,
  type ScoreDatum,
  type SetPlayerModeData,
  type StartGameData,
  type UpdateBuddyData,
  type UpdatePlayerInformationData,
} from '../types';

// ---------------------------------------------------------------------------------------
// room_login_data (client -> room, packet type _room_login_packet)
// ---------------------------------------------------------------------------------------

/** build_room_login_packet() (common/metaserver_packets.c:433-441) writes the fixed 32-byte
 * token followed by `strlen(name)+1` bytes - i.e. a variable-length NUL-terminated string,
 * NOT the fixed MAXIMUM_METASERVER_USERNAME+1 buffer `struct room_login_data.name[]`
 * declares. A real client sends the trimmed form; this port previously read/wrote a fixed
 * 32 bytes here, which misframed every real room login. */
export function encodeRoomLoginData(data: RoomLoginData): Buffer {
  const token = Buffer.alloc(MAXIMUM_HANDOFF_TOKEN_SIZE);
  data.token.copy(token);
  return new PacketWriter().writeBytes(token).writeCString(data.name).toBuffer();
}

export function decodeRoomLoginData(body: Buffer): RoomLoginData {
  const r = new PacketReader(body);
  const token = r.readBytes(MAXIMUM_HANDOFF_TOKEN_SIZE);
  const name = r.readCString();
  return { token, name };
}

// ---------------------------------------------------------------------------------------
// room_login_successful_packet (room -> client)
// ---------------------------------------------------------------------------------------

export function encodeRoomLoginSuccessfulData(data: RoomLoginSuccessfulData): Buffer {
  return new PacketWriter().writeInt32(data.playerId).writeInt16(data.maximumPlayers).writeInt16(0).toBuffer();
}

export function decodeRoomLoginSuccessfulData(body: Buffer): RoomLoginSuccessfulData {
  const r = new PacketReader(body);
  return { playerId: r.readInt32(), maximumPlayers: r.readInt16() };
}

// ---------------------------------------------------------------------------------------
// chat (_room_broadcast_packet, and the base of _directed_data_packet)
//
// Wire layout is the real client's `struct myth_metaserver_chat_packet`
// (metaserver_packets.h:315-325) - a fixed 24-byte header (inner type/length, an 8-byte
// rgb_color, flags, pad, player_id, selected_player_id) followed by two NUL-terminated
// strings (player_name, message). Unlike the other bodies in this file, this one is NOT an
// opaque client blob this port gets to simplify: it's a fully-specified shared struct the
// real client parses byte-for-byte (see room_new/remote_commands.c:40-54's
// `message+sizeof(struct myth_metaserver_chat_packet)` / `user+strlen(user)+1`), so a
// shortened header just misframes the name/message strings for every real client.
//
// `length` and `flags` are NOT dead/internal-only fields - send_chat_message
// (room_new/server_code.c:2611-2647), the original's own code for injecting a chat message
// that must look exactly like one a real client sent, computes a real `length` (24 +
// strlen(name)+1 + strlen(message)+1) and sets `flags` to _chat_message_directed_flag for a
// directed/whisper message. A previous version of this port always wrote 0 for both, which
// a real client silently drops as malformed (0 never matches the packet's actual byte
// count, unlike a genuine client-built packet) - this was the "chat messages sent from the
// real game don't show up at all" bug.
// ---------------------------------------------------------------------------------------

const CHAT_MESSAGE_HEADER_SIZE = 24;

export function encodeChatMessageData(data: ChatMessageData): Buffer {
  const length = CHAT_MESSAGE_HEADER_SIZE + Buffer.byteLength(data.playerName) + 1 + Buffer.byteLength(data.message) + 1;
  return new PacketWriter()
    .writeInt16(0) // inner type (_myth_metaserver_chat_packet == 0)
    .writeInt16(length)
    // color is struct rgb_color - unsigned words, not signed (see writeRgbColor's doc comment)
    .writeUInt16(data.color.red)
    .writeUInt16(data.color.green)
    .writeUInt16(data.color.blue)
    .writeUInt16(data.color.flags)
    .writeInt16(data.flags)
    .writeInt16(0) // pad
    .writeInt32(data.playerId)
    .writeUInt32(data.selectedPlayerId)
    .writeCString(data.playerName)
    .writeCString(data.message)
    .toBuffer();
}

export function decodeChatMessageData(body: Buffer): ChatMessageData {
  const r = new PacketReader(body);
  r.readInt16(); // inner type
  r.readInt16(); // inner length - recomputed on encode from the actual strings, not trusted here
  const color = { red: r.readUInt16(), green: r.readUInt16(), blue: r.readUInt16(), flags: r.readUInt16() };
  const flags = r.readInt16();
  r.readInt16(); // pad
  const playerId = r.readInt32();
  const selectedPlayerId = r.readUInt32();
  const playerName = r.readCString();
  const message = r.readCString();
  return { playerId, color, playerName, message, flags, selectedPlayerId };
}

// _directed_data_packet's prefix: `unsigned long player_id` + `boolean echo`, and boolean is
// `typedef int` (cseries.h:198), so 8 bytes - _bs_directed_data_packet swaps two 4-byte
// fields (metaserver_packets.c:811-815) and handle_directed_data_packet finds the chat body
// at sizeof(unsigned long)+sizeof(boolean) (room_new/server_code.c:1765). This port once
// used a 1-byte echo, which misframed every real client's whisper.
const DIRECTED_DATA_PREFIX_SIZE = 8;

export function encodeDirectedMessageData(data: DirectedMessageData): Buffer {
  return new PacketWriter()
    .writeInt32(data.targetPlayerId)
    .writeInt32(data.localEcho ? 1 : 0)
    .writeBytes(encodeChatMessageData(data))
    .toBuffer();
}

export function decodeDirectedMessageData(body: Buffer): DirectedMessageData {
  const r = new PacketReader(body);
  const targetPlayerId = r.readInt32();
  const localEcho = r.readInt32() !== 0;
  const chat = decodeChatMessageData(body.subarray(DIRECTED_DATA_PREFIX_SIZE));
  return { ...chat, targetPlayerId, localEcho };
}

// myth_metaserver_chat_packet.player_id's offset: type, length, color (8), flags, pad.
const CHAT_MESSAGE_PLAYER_ID_OFFSET = 16;

/** handle_directed_data_packet's relay (room_new/server_code.c:1765-1798): the client's own
 * _directed_data_packet body with only the chat packet's player_id replaced by the sender's
 * real id - color, flags, name and the echo flag go out exactly as sent. */
export function stampDirectedDataSender(body: Buffer, playerId: number): Buffer {
  const stamped = Buffer.from(body);
  stamped.writeUInt32BE(playerId >>> 0, DIRECTED_DATA_PREFIX_SIZE + CHAT_MESSAGE_PLAYER_ID_OFFSET);
  return stamped;
}

/** The sender's local-echo copy of a relayed whisper: the original clears `*local_echo`
 * before sending it back. */
export function clearDirectedDataEcho(body: Buffer): Buffer {
  const echo = Buffer.from(body);
  echo.writeInt32BE(0, 4);
  return echo;
}

// ---------------------------------------------------------------------------------------
// metaserver_player_aux_data (24 bytes) + trailing opaque player_data blob - the shared
// shape behind _player_list_packet's single entry, and the entirety of
// _set_player_data_from_metaserver_packet's body.
// ---------------------------------------------------------------------------------------

function encodePlayerAuxData(w: PacketWriter, verb: ListVerb, entry: PlayerListEntry): void {
  w.writeInt16(verb)
    .writeInt16(entry.flags)
    .writeInt32(entry.ranking)
    .writeUInt32(entry.playerId)
    .writeInt32(entry.roomId)
    .writeInt16(entry.caste)
    .writeInt16(entry.playerData.length)
    .writeInt16(entry.order)
    .writePadding(2)
    .writeBytes(entry.playerData);
}

function decodePlayerAuxData(r: PacketReader): { verb: ListVerb; entry: PlayerListEntry } {
  const verb = r.readInt16() as ListVerb;
  const flags = r.readInt16();
  const ranking = r.readInt32();
  const playerId = r.readUInt32();
  const roomId = r.readInt32();
  const caste = r.readInt16();
  const playerDataLength = r.readInt16();
  const order = r.readInt16();
  r.skip(2); // pad
  const playerData = Buffer.from(r.readBytes(playerDataLength));
  return { verb, entry: { playerId, flags, ranking, roomId, caste, order, playerData } };
}

/** GET_CLIENT_SCREEN_NAME(client): the player's screen name is a NUL-terminated string
 * starting right after the fixed myth_metaserver_player_data header inside the opaque
 * player_data blob - this port doesn't otherwise parse that blob (see PlayerListEntry's
 * doc comment). Returns null for a blob too short to contain a header, or with an empty
 * name. Uses latin1 (byte-for-byte, no corruption of the high bit) rather than ascii/utf8 -
 * the original's strings are Mac Roman, not ASCII (e.g. a curly apostrophe is 0xD5). */
export function extractScreenName(playerData: Buffer): string | null {
  if (playerData.length <= MYTH_METASERVER_PLAYER_DATA_HEADER_SIZE) return null;
  const nul = playerData.indexOf(0, MYTH_METASERVER_PLAYER_DATA_HEADER_SIZE);
  const end = nul === -1 ? playerData.length : nul;
  if (end <= MYTH_METASERVER_PLAYER_DATA_HEADER_SIZE) return null;
  return playerData.toString('latin1', MYTH_METASERVER_PLAYER_DATA_HEADER_SIZE, end);
}

// ---------------------------------------------------------------------------------------
// myth_metaserver_player_data (the fixed header of the opaque player_data blob above) -
// set_myth_user_data/make_packed_player_data (users_new/users.c). Unlike extractScreenName,
// which just needs the trailing name, this fully parses (and rebuilds) the header fields a
// client can actually set: icon, both colors, and (past the header) name/team name. Used by
// UserServer's login handling for the "update server appearance" checkbox
// (LOGIN_RESET_PLAYER_DATA_FLAG) -
// ---------------------------------------------------------------------------------------

// aux_data.build_version's offset within the header - sizeof(myth_metaserver_player_data)
// minus its two rgb_colors (38 - 16 = 22), matching set_myth_user_data's fast path for when
// the reset-appearance flag is OFF (it jumps straight here without parsing icon/colors).
const MYTH_PLAYER_BUILD_VERSION_OFFSET = 22;

function readLatin1CString(buffer: Buffer, offset: number): { value: string; next: number } {
  const nul = buffer.indexOf(0, offset);
  const end = nul === -1 ? buffer.length : nul;
  return { value: buffer.toString('latin1', offset, end), next: nul === -1 ? buffer.length : nul + 1 };
}

/** Reads just aux_data.build_version out of the blob - what set_myth_user_data does when the
 * "update server appearance" checkbox is OFF, since build_version is tracked regardless of
 * that flag. Returns null if the blob is too short to contain it. */
export function decodeMythPlayerBuildVersion(blob: Buffer): number | null {
  if (blob.length < MYTH_PLAYER_BUILD_VERSION_OFFSET + 2) return null;
  return blob.readUInt16BE(MYTH_PLAYER_BUILD_VERSION_OFFSET);
}

/** Full parse of the blob - icon/colors/name/team name/build version - matching
 * set_myth_user_data's branch for when the "update server appearance" checkbox is ON. caste,
 * state, and order-icon bytes the original also carries here are write-only server fidelity
 * (never trusted back from a client - see MythPlayerAppearance's doc comment) and are
 * skipped, not returned. Returns null if the blob is too short, or - matching
 * set_myth_user_data's `(p - buffer) != length` check - if the two trailing strings don't
 * exactly account for the rest of the blob. */
export function decodeMythPlayerAppearance(blob: Buffer): MythPlayerAppearance | null {
  if (blob.length < MYTH_METASERVER_PLAYER_DATA_HEADER_SIZE) return null;

  const r = new PacketReader(blob);
  const iconIndex = r.readUInt8();
  r.skip(1); // caste_bitmap_index
  r.skip(2); // state
  const primaryColor: RgbColor = { red: r.readUInt16(), green: r.readUInt16(), blue: r.readUInt16(), flags: r.readUInt16() };
  const secondaryColor: RgbColor = { red: r.readUInt16(), green: r.readUInt16(), blue: r.readUInt16(), flags: r.readUInt16() };
  r.skip(2); // order_index ("order icon index")
  const buildVersion = r.readUInt16();
  r.skip(14); // 7 unused shorts (the first 2 of that 16-byte block are build_version, above)

  const name = readLatin1CString(blob, MYTH_METASERVER_PLAYER_DATA_HEADER_SIZE);
  const teamName = readLatin1CString(blob, name.next);
  if (teamName.next !== blob.length) return null;

  return { iconIndex, primaryColor, secondaryColor, buildVersion, name: name.value, teamName: teamName.value };
}

/** myth_metaserver_player_data.primary_color, flags included - what send_chat_message colors
 * a `.message` with (`pData->primary_color`, room_new/server_code.c:2640). All zero for a
 * blob too short to hold it. */
export function decodeMythPlayerPrimaryColor(blob: Buffer): RgbColor {
  if (blob.length < 12) return { red: 0, green: 0, blue: 0, flags: 0 };
  return { red: blob.readUInt16BE(4), green: blob.readUInt16BE(6), blue: blob.readUInt16BE(8), flags: blob.readUInt16BE(10) };
}

/** Inverse of decodeMythPlayerAppearance - matches make_packed_player_data's byte layout
 * exactly, including the fields a client can't set: state is always zero (as in the
 * original), and caste_bitmap_index/order icon index default to zero. Used to rebuild the
 * canonical blob echoed back to a client at login, from the account's own stored appearance -
 * never from a raw client upload, matching get_myth_user_data's persisted-record round trip
 * rather than an echo of whatever was just received. The login echo and buddy/order/
 * player-search results all pass the real ranked_score.rank and order_index for those two
 * bytes, as make_packed_player_data does (see UserServer and encodePlayerQueryResultListData). */
export function encodeMythPlayerAppearance(appearance: MythPlayerAppearance, casteBitmapIndex = 0, orderIconIndex = 0): Buffer {
  const header = new PacketWriter()
    .writeUInt8(appearance.iconIndex)
    .writeUInt8(casteBitmapIndex & 0xff) // `*p = player->ranked_score.rank` - a char
    .writePadding(2) // state
    .writeUInt16(appearance.primaryColor.red)
    .writeUInt16(appearance.primaryColor.green)
    .writeUInt16(appearance.primaryColor.blue)
    .writeUInt16(appearance.primaryColor.flags) // users.c:1248
    .writeUInt16(appearance.secondaryColor.red)
    .writeUInt16(appearance.secondaryColor.green)
    .writeUInt16(appearance.secondaryColor.blue)
    .writeUInt16(appearance.secondaryColor.flags)
    .writeUInt8(orderIconIndex & 0xff) // `*p = player->order_index` - a char, then one skipped byte
    .writePadding(1)
    .writeUInt16(appearance.buildVersion)
    .writePadding(14) // 7 unused shorts
    .toBuffer();
  return Buffer.concat([header, Buffer.from(`${appearance.name}\0${appearance.teamName}\0`, 'latin1')]);
}

// ---------------------------------------------------------------------------------------
// _player_list_packet (room -> client)
// ---------------------------------------------------------------------------------------

export function encodePlayerListData(data: PlayerListData): Buffer {
  const w = new PacketWriter();
  for (const update of data) encodePlayerAuxData(w, update.verb, update.player);
  return w.toBuffer();
}

export function decodePlayerListData(body: Buffer): PlayerListData {
  const r = new PacketReader(body);
  const updates: PlayerListData = [];
  while (r.remaining > 0) {
    const { verb, entry } = decodePlayerAuxData(r);
    updates.push({ verb, player: entry });
  }
  return updates;
}

// ---------------------------------------------------------------------------------------
// _set_player_data_from_metaserver_packet: same wire body, sent by two different call sites.
// - room -> client: a self-directed echo/confirmation sent back to the player who just sent
//   _set_player_data_packet - always verb=Change (build_set_player_data_from_metaserver_packet
//   at the room daemon's call site always fills _change_player_verb). This is the default here.
// - userd -> client: sent once at login for real accounts, verb=Add
//   (build_myth_specific_login_packet always fills _add_player_verb) -
// ---------------------------------------------------------------------------------------

export function encodeSetPlayerDataFromMetaserverData(entry: PlayerListEntry, verb: ListVerb = ListVerb.Change): Buffer {
  const w = new PacketWriter();
  encodePlayerAuxData(w, verb, entry);
  return w.toBuffer();
}

export function decodeSetPlayerDataFromMetaserverData(body: Buffer): PlayerListEntry {
  return decodePlayerAuxData(new PacketReader(body)).entry;
}

// ---------------------------------------------------------------------------------------
// _buddy_list_packet / _order_list_packet / _player_search_list_packet (room -> client):
// replies to _buddy_query_packet / _order_query_packet / _player_search_query_packet
// respectively. All three share the exact same wire shape - confirmed by the original's own
// shared byte-swap case (common/metaserver_packets.c: `case _order_list_packet: case
// _buddy_list_packet: case _player_search_list_packet:`), just a different outer packet type
// - see PlayerQueryType in types.ts for the request-side discriminator these three
// correspond to (Buddy/Order/Search).
//
// add_player_data_to_buddy_list_packet in the original writes the SAME metaserver_player_
// aux_data shape as _player_list_packet, but prefixes each entry with its own extra room_id
// (redundant with aux_data.room_id - reproduced here since a real client's parser expects
// it, not "fixed"). userd's online_player_data[] holds each entry's aux_data and player_data
// pre-packed from the stored record (make_packed_player_data, users_new/users.c), for online
// and offline players alike - rebuilt here the same way from PlayerQueryResultEntry, never
// from a live client's own upload.
// ---------------------------------------------------------------------------------------

function encodePlayerQueryResultListData(entries: PlayerQueryResultEntry[]): Buffer {
  const w = new PacketWriter();
  for (const entry of entries) {
    w.writeInt32(entry.roomId);
    encodePlayerAuxData(w, ListVerb.Add, {
      playerId: entry.playerId,
      flags: 0,
      ranking: entry.ranking,
      roomId: entry.roomId,
      caste: entry.caste,
      order: entry.orderIndex,
      // Full header plus name and team_name, both NUL-terminated even when empty - exactly
      // what make_packed_player_data writes.
      playerData: encodeMythPlayerAppearance(entry, entry.caste, entry.orderIndex),
    });
  }
  return w.toBuffer();
}

/** Test/reference-client counterpart to encodePlayerQueryResultListData - no real Myth II
 * client needs this port to decode its own outgoing packet, but the fake client in
 * test/helpers does. */
function decodePlayerQueryResultListData(body: Buffer): PlayerListEntry[] {
  const r = new PacketReader(body);
  const entries: PlayerListEntry[] = [];
  while (r.remaining > 0) {
    r.skip(4); // redundant outer room_id, already carried by aux_data.room_id below
    entries.push(decodePlayerAuxData(r).entry);
  }
  return entries;
}

export const encodeBuddyListData = encodePlayerQueryResultListData;
export const encodeOrderListData = encodePlayerQueryResultListData;
export const encodePlayerSearchListData = encodePlayerQueryResultListData;

export const decodeBuddyListData = decodePlayerQueryResultListData;
export const decodeOrderListData = decodePlayerQueryResultListData;
export const decodePlayerSearchListData = decodePlayerQueryResultListData;

// ---------------------------------------------------------------------------------------
// _update_buddy_packet (client -> room): build_update_buddy_packet
// (common/metaserver_packets.c) writes a fixed 8-byte body - int32 buddy_id, int32 add (a
// C `boolean`, 4 bytes wide here, NOT the 2-byte width RsUpdateBuddyData uses on the
// internal room-link wire - see its doc comment in types.ts). The room tags on the sender's
// own playerId itself (see UpdateBuddyData's doc comment) before forwarding to userd.
// ---------------------------------------------------------------------------------------

export function encodeUpdateBuddyData(data: UpdateBuddyData): Buffer {
  return new PacketWriter().writeInt32(data.buddyId).writeInt32(data.add ? 1 : 0).toBuffer();
}

export function decodeUpdateBuddyData(body: Buffer): UpdateBuddyData {
  const r = new PacketReader(body);
  return { buddyId: r.readInt32(), add: r.readInt32() !== 0 };
}

// ---------------------------------------------------------------------------------------
// _update_player_buddy_list_packet (room -> client): the add/remove reply, pushed to the one
// client whose list changed (build_update_player_buddy_list_packet,
// common/metaserver_packets.c). Unlike _buddy_list_packet above, this is NOT the query-result
// list shape - it's a fixed-size `struct buddy_entry buddies[MAXIMUM_BUDDIES]` (16 entries *
// 8 bytes: int32 player_id + 1-byte status + 3 bytes unused padding), zero-filled past the
// real entries, with no room_id/player_data wrapper at all (a real client already knows whose
// list this is - it's always pushed to exactly one already-identified socket).
// ---------------------------------------------------------------------------------------

export function encodeUpdatePlayerBuddyListData(buddies: BuddyEntry[]): Buffer {
  const w = new PacketWriter();
  for (let i = 0; i < MAXIMUM_BUDDIES; i++) {
    const entry = buddies[i];
    w.writeInt32(entry?.playerId ?? 0).writeUInt8(entry?.status ?? BuddyStatus.Inactive).writeBytes(Buffer.alloc(3));
  }
  return w.toBuffer();
}

export function decodeUpdatePlayerBuddyListData(body: Buffer): BuddyEntry[] {
  const r = new PacketReader(body);
  const buddies: BuddyEntry[] = [];
  for (let i = 0; i < MAXIMUM_BUDDIES; i++) {
    const playerId = r.readInt32();
    const status = r.readUInt8() as BuddyStatus;
    r.skip(3);
    if (playerId !== 0) buddies.push({ playerId, status });
  }
  return buddies;
}

// ---------------------------------------------------------------------------------------
// _update_order_member_list_packet (room -> client): build_order_member_list_packet
// (common/metaserver_packets.c) - unlike the fixed MAXIMUM_BUDDIES-slot buddy list above,
// this is a variable-length `long member_count` prefix followed by exactly that many
// `struct order_member` entries (`unsigned long player_id` + `boolean online`, 4 bytes each -
// `boolean` is a plain `int` in this codebase's C, not a byte - see
// users_new/bungie_net_player.h).
// ---------------------------------------------------------------------------------------

export function encodeOrderMemberListData(members: OrderMemberStatus[]): Buffer {
  const w = new PacketWriter().writeInt32(members.length);
  for (const member of members) w.writeInt32(member.playerId).writeInt32(member.online ? 1 : 0);
  return w.toBuffer();
}

export function decodeOrderMemberListData(body: Buffer): OrderMemberStatus[] {
  const r = new PacketReader(body);
  const count = r.readInt32();
  const members: OrderMemberStatus[] = [];
  for (let i = 0; i < count; i++) members.push({ playerId: r.readInt32(), online: r.readInt32() !== 0 });
  return members;
}

// ---------------------------------------------------------------------------------------
// _player_search_query_packet (client -> room): build_player_search_query_packet
// (common/metaserver_packets.c:593-598) writes a single NUL-terminated search string and
// nothing else - unlike _buddy_query_packet/_order_query_packet (build_buddy_query_packet/
// build_order_query_packet), which carry an empty body: the room already knows the
// requester's buddy ids/order from its own connection state (RoomConnection.buddies/
// orderIndex), so those two need no client-supplied fields at all.
// ---------------------------------------------------------------------------------------

export function encodePlayerSearchQueryData(searchString: string): Buffer {
  return new PacketWriter().writeCString(searchString).toBuffer();
}

export function decodePlayerSearchQueryData(body: Buffer): string {
  return new PacketReader(body).readCString();
}

// ---------------------------------------------------------------------------------------
// _game_search_query_packet (client -> room): struct game_search_query_packet's eight
// shorts, then the game-name and map-name substrings as two NUL-terminated strings (see
// GameSearchQueryData's doc comment for the field order). The room relays it to the
// game-search daemon (room_new/server_code.c's handle_game_search_query_packet) and answers
// with a _game_list_pref_packet, which is just encodeGameListData's layout under another
// packet type.
// ---------------------------------------------------------------------------------------

export function encodeGameSearchQueryData(data: GameSearchQueryData): Buffer {
  return new PacketWriter()
    .writeInt16(data.gameType)
    .writeInt16(data.gameScoring)
    .writeInt16(data.veterans)
    .writeInt16(data.unitTrading)
    .writeInt16(data.teams)
    .writeInt16(data.alliances)
    .writeInt16(data.enemyVisibility)
    .writePadding(2) // unused
    .writeBytes(Buffer.from(`${data.gameName}\0${data.mapName}\0`, 'latin1'))
    .toBuffer();
}

/** Throws on a body shorter than GAME_SEARCH_QUERY_HEADER_SIZE - callers check first. A
 * missing name string (the body ends right after the header) decodes as empty, i.e. no
 * name/map filter. */
export function decodeGameSearchQueryData(body: Buffer): GameSearchQueryData {
  const r = new PacketReader(body);
  const gameType = r.readInt16();
  const gameScoring = r.readInt16();
  const veterans = r.readInt16() as GsTriState;
  const unitTrading = r.readInt16() as GsTriState;
  const teams = r.readInt16() as GsTriState;
  const alliances = r.readInt16() as GsTriState;
  const enemyVisibility = r.readInt16() as GsTriState;
  const gameName = readLatin1CString(body, GAME_SEARCH_QUERY_HEADER_SIZE);
  const mapName = readLatin1CString(body, gameName.next);
  return {
    gameType,
    gameScoring,
    veterans,
    unitTrading,
    teams,
    alliances,
    enemyVisibility,
    gameName: gameName.value,
    mapName: mapName.value,
  };
}

// ---------------------------------------------------------------------------------------
// The game-data blob's own layout (CreateGameData.gameData): a 568-byte
// struct metaserver_game_description, then the game name and map name as two NUL-terminated
// strings - see GameDescription's doc comment. The room itself still relays the blob as-is;
// only the game-search daemon reads it, to match queries against (the original's
// transform_update_packet_to_gamedata).
// ---------------------------------------------------------------------------------------

/** Reads the fields the game-search matcher needs out of a client's game-data blob. Never
 * throws: a blob too short for the fixed header decodes as all-zero fields and empty names
 * (the original's GET_GAME_NAME yields "Error" there instead, a display string this port has
 * no use for), and a missing map-name terminator just reads to the end of the blob. Strings
 * are latin1, like extractScreenName, since the client's are Mac Roman. */
export function decodeGameDescription(gameData: Buffer): GameDescription {
  if (gameData.length <= METASERVER_GAME_DESCRIPTION_SIZE) {
    return { gameType: 0, scoring: 0, optionFlags: 0, gameName: '', mapName: '' };
  }
  const gameName = readLatin1CString(gameData, METASERVER_GAME_DESCRIPTION_SIZE);
  const mapName = readLatin1CString(gameData, gameName.next);
  return {
    gameType: gameData.readInt16BE(GAME_DESCRIPTION_TYPE_OFFSET),
    scoring: gameData.readInt16BE(GAME_DESCRIPTION_SCORING_OFFSET),
    optionFlags: gameData.readUInt32BE(GAME_DESCRIPTION_OPTION_FLAGS_OFFSET),
    gameName: gameName.value,
    mapName: mapName.value,
  };
}

/** The game's time limit (parameters.time_limit, ticks) from a real client's game-data blob; undefined when the blob is
 * too short to hold the header (decodeGameDescription's all-zero case), so it can't be known. */
export function decodeGameTimeLimit(gameData: Buffer): number | undefined {
  return gameData.length > METASERVER_GAME_DESCRIPTION_SIZE ? gameData.readInt32BE(GAME_DESCRIPTION_TIME_LIMIT_OFFSET) : undefined;
}

/** The map's player limit from a real client's game-data blob; undefined when the blob has no header, or zero in it (a test
 * client's blob), so it can't be known. */
export function decodeGameMaximumPlayers(gameData: Buffer): number | undefined {
  if (gameData.length <= METASERVER_GAME_DESCRIPTION_SIZE) return undefined;
  const maximum = gameData.readInt16BE(GAME_DESCRIPTION_MAXIMUM_PLAYERS_OFFSET);
  return maximum > 0 ? maximum : undefined;
}

/** The most teams the host allows, from a real client's game-data blob; undefined when the blob has no header or the game
 * allows no teams (the field is -1 then, zero in a test client's blob). */
export function decodeGameMaximumTeams(gameData: Buffer): number | undefined {
  if (gameData.length <= METASERVER_GAME_DESCRIPTION_SIZE) return undefined;
  const maximum = gameData.readInt16BE(GAME_DESCRIPTION_MAXIMUM_TEAMS_OFFSET);
  return maximum > 0 ? maximum : undefined;
}

/** A test client's time limit when none is given: an hour, inside every room's rules. */
export const DEFAULT_TEST_TIME_LIMIT = 108000;

/** The inverse of decodeGameDescription, for building a real-shaped blob: the fixed header
 * zeroed apart from type/scoring/option_flags/time_limit, then both names. Used by this port's own test
 * client (and the test suite) in place of the full Myth-engine struct a real client sends. */
export function encodeGameDescription(description: GameDescription, timeLimit = DEFAULT_TEST_TIME_LIMIT): Buffer {
  const header = Buffer.alloc(METASERVER_GAME_DESCRIPTION_SIZE);
  header.writeInt16BE(description.gameType, GAME_DESCRIPTION_TYPE_OFFSET);
  header.writeInt16BE(description.scoring, GAME_DESCRIPTION_SCORING_OFFSET);
  header.writeUInt32BE(description.optionFlags >>> 0, GAME_DESCRIPTION_OPTION_FLAGS_OFFSET);
  header.writeInt32BE(timeLimit, GAME_DESCRIPTION_TIME_LIMIT_OFFSET);
  return Buffer.concat([header, Buffer.from(`${description.gameName}\0${description.mapName}\0`, 'latin1')]);
}

// ---------------------------------------------------------------------------------------
// _create_game_packet (client -> room)
// ---------------------------------------------------------------------------------------

export function encodeCreateGameData(data: CreateGameData): Buffer {
  return new PacketWriter()
    .writeUInt16(data.port) // ports are unsigned 0-65535, not signed -
    .writeInt16(data.order)
    .writeBytes(data.gameData)
    .toBuffer();
}

export function decodeCreateGameData(body: Buffer): CreateGameData {
  const r = new PacketReader(body);
  const port = r.readUInt16();
  const order = r.readInt16();
  const gameData = Buffer.from(r.readBytes(r.remaining));
  return { port, order, gameData };
}

// ---------------------------------------------------------------------------------------
// _game_player_list_packet (client -> room): game_id, then a run of player ids with no
// count field - the count is derived from (body.length - 4) / 4.
// ---------------------------------------------------------------------------------------

export function encodeGamePlayerListData(data: GamePlayerListData): Buffer {
  const w = new PacketWriter().writeInt32(data.gameId);
  for (const id of data.playerIds) w.writeUInt32(id);
  return w.toBuffer();
}

export function decodeGamePlayerListData(body: Buffer): GamePlayerListData {
  const r = new PacketReader(body);
  const gameId = r.readInt32();
  const playerIds: number[] = [];
  while (r.remaining > 0) playerIds.push(r.readUInt32());
  return { gameId, playerIds };
}

// ---------------------------------------------------------------------------------------
// _game_player_team_list_packet (client -> room, PacketType.GamePlayerTeamList = 123): not in
// the original, layout from real Myth II 1.8.5 clients: long game_id, long
// player_count, then player_count x { long player_id; short team_index; short pad; }. A count
// larger than the body holds, or than MAXIMUM_PLAYERS_PER_MAP, is cut to what fits.
// ---------------------------------------------------------------------------------------

const GAME_PLAYER_TEAM_ENTRY_SIZE = 8;

export function encodeGamePlayerTeamListData(data: GamePlayerTeamListData): Buffer {
  const w = new PacketWriter().writeInt32(data.gameId).writeInt32(data.players.length);
  for (const player of data.players) w.writeUInt32(player.playerId).writeInt16(player.teamIndex).writePadding(2);
  return w.toBuffer();
}

export function decodeGamePlayerTeamListData(body: Buffer): GamePlayerTeamListData {
  const r = new PacketReader(body);
  const gameId = r.readInt32();
  const declared = r.readInt32();
  const count = Math.max(0, Math.min(declared, MAXIMUM_PLAYERS_PER_MAP, Math.floor(r.remaining / GAME_PLAYER_TEAM_ENTRY_SIZE)));
  const players = [];
  for (let i = 0; i < count; i++) {
    const playerId = r.readUInt32();
    const teamIndex = r.readInt16();
    r.skip(2);
    players.push({ playerId, teamIndex });
  }
  return { gameId, players };
}

// ---------------------------------------------------------------------------------------
// _set_player_mode_packet (client -> room): a single big-endian short, PlayerMode
// (_bs_header_followed_by_short in common/metaserver_packets.c).
// ---------------------------------------------------------------------------------------

export function encodeSetPlayerModeData(data: SetPlayerModeData): Buffer {
  return new PacketWriter().writeInt16(data.mode).toBuffer();
}

/** Throws (RangeError) on a body shorter than the short - RoomConnection.dispatch turns that
 * into a disconnect, the same outcome as an out-of-range mode. */
export function decodeSetPlayerModeData(body: Buffer): SetPlayerModeData {
  return { mode: new PacketReader(body).readInt16() };
}

// ---------------------------------------------------------------------------------------
// _start_game_packet (client -> room): gameTimeInSeconds followed by 8 bytes of unused
// padding (struct start_game_packet: long game_time_in_seconds; long unused[2];).
// ---------------------------------------------------------------------------------------

export function encodeStartGameData(data: StartGameData): Buffer {
  return new PacketWriter().writeInt32(data.gameTimeInSeconds).writePadding(8).toBuffer();
}

export function decodeStartGameData(body: Buffer): StartGameData {
  return { gameTimeInSeconds: new PacketReader(body).readInt32() };
}

// ---------------------------------------------------------------------------------------
// _game_score_packet (client -> room): struct game_score_packet (common/metaserver_packets.h:187)
// - game_id followed by struct bungie_net_game_standings, byte-exact, no padding (the field
// order and sizes match the _bs_game_score_packet / _bs_bungie_net_game_standings_team /
// _bs_bungie_net_game_standings_player byte-swap tables in common/metaserver_packets.c).
// Always all 16 team and player slots; the encoder zero-fills any slots not given.
// ---------------------------------------------------------------------------------------

const EMPTY_STANDINGS_TEAM: GameStandingsTeam = { place: 0, captainPlayerIndex: 0, teamValidFlag: 0, teamEliminatedFlag: 0, timeOfElimination: 0 };
const EMPTY_STANDINGS_PLAYER: GameStandingsPlayer = {
  teamIndex: 0,
  playerFinishedGameFlag: 0,
  timePlayed: 0,
  unitsKilled: 0,
  unitsLost: 0,
  pointsKilled: 0,
  pointsLost: 0,
  playerId: 0,
};

export function encodeGameScoreData(data: GameScoreData): Buffer {
  const w = new PacketWriter().writeInt32(data.gameId);
  writeGameStandings(w, data.standings);
  return w.toBuffer();
}

/** struct bungie_net_game_standings, all 16 team and player slots (GAME_STANDINGS_SIZE
 * bytes). Shared with the room link's RsScoreGame, which forwards the raw standings. */
export function writeGameStandings(w: PacketWriter, standings: GameStandings): PacketWriter {
  if (standings.teams.length > MAXIMUM_TEAMS_PER_MAP || standings.players.length > MAXIMUM_PLAYERS_PER_MAP) {
    throw new RangeError(`standings hold at most ${MAXIMUM_TEAMS_PER_MAP} teams and ${MAXIMUM_PLAYERS_PER_MAP} players`);
  }
  w.writeInt16(standings.gameEndedCode)
    .writeInt16(standings.gameScoring)
    .writeInt32(standings.versionNumber)
    .writeInt32(standings.timeLimit)
    .writeInt32(standings.actualTimeElapsed)
    .writeUInt32(standings.reportingPlayerId)
    .writeInt16(standings.numberOfPlayers)
    .writeInt16(standings.numberOfTeams);
  for (let i = 0; i < MAXIMUM_TEAMS_PER_MAP; i++) {
    const team = standings.teams[i] ?? EMPTY_STANDINGS_TEAM;
    w.writeInt16(team.place)
      .writeInt16(team.captainPlayerIndex)
      .writeInt16(team.teamValidFlag)
      .writeInt16(team.teamEliminatedFlag)
      .writeInt32(team.timeOfElimination);
  }
  for (let i = 0; i < MAXIMUM_PLAYERS_PER_MAP; i++) {
    const player = standings.players[i] ?? EMPTY_STANDINGS_PLAYER;
    w.writeInt16(player.teamIndex)
      .writeInt16(player.playerFinishedGameFlag)
      .writeInt32(player.timePlayed)
      .writeInt32(player.unitsKilled)
      .writeInt32(player.unitsLost)
      .writeInt32(player.pointsKilled)
      .writeInt32(player.pointsLost)
      .writeUInt32(player.playerId);
  }
  return w;
}

/** Throws a RangeError on a body shorter than GAME_SCORE_PACKET_SIZE - RoomServer checks the
 * length first and drops a short report instead. Trailing bytes are ignored. */
export function decodeGameScoreData(body: Buffer): GameScoreData {
  if (body.length < GAME_SCORE_PACKET_SIZE) {
    throw new RangeError(`game score body is ${body.length} bytes, expected ${GAME_SCORE_PACKET_SIZE}`);
  }
  const r = new PacketReader(body);
  const gameId = r.readInt32();
  return { gameId, standings: readGameStandings(r) };
}

/** The reading half of writeGameStandings. */
export function readGameStandings(r: PacketReader): GameStandings {
  const gameEndedCode = r.readInt16();
  const gameScoring = r.readInt16();
  const versionNumber = r.readInt32();
  const timeLimit = r.readInt32();
  const actualTimeElapsed = r.readInt32();
  const reportingPlayerId = r.readUInt32();
  const numberOfPlayers = r.readInt16();
  const numberOfTeams = r.readInt16();
  const teams: GameStandingsTeam[] = [];
  for (let i = 0; i < MAXIMUM_TEAMS_PER_MAP; i++) {
    teams.push({
      place: r.readInt16(),
      captainPlayerIndex: r.readInt16(),
      teamValidFlag: r.readInt16(),
      teamEliminatedFlag: r.readInt16(),
      timeOfElimination: r.readInt32(),
    });
  }
  const players: GameStandingsPlayer[] = [];
  for (let i = 0; i < MAXIMUM_PLAYERS_PER_MAP; i++) {
    players.push({
      teamIndex: r.readInt16(),
      playerFinishedGameFlag: r.readInt16(),
      timePlayed: r.readInt32(),
      unitsKilled: r.readInt32(),
      unitsLost: r.readInt32(),
      pointsKilled: r.readInt32(),
      pointsLost: r.readInt32(),
      playerId: r.readUInt32(),
    });
  }
  return {
    gameEndedCode,
    gameScoring,
    versionNumber,
    timeLimit,
    actualTimeElapsed,
    reportingPlayerId,
    numberOfPlayers,
    numberOfTeams,
    teams,
    players,
  };
}

// ---------------------------------------------------------------------------------------
// _player_info_query_packet (client -> room) / _player_info_packet (room -> client) - the
// Stats-button request/reply. Like the chat packets above (and UNLIKE most of this file),
// these are NOT opaque client blobs this port gets to simplify - a real client parses every
// field of _player_info_packet directly, so the layout below is byte-exact per
// common/metaserver_packets.c's build_player_info_packet and
// users_new/bungie_net_player.h's struct bungie_net_player_score_datum (see
// this port's PlayerInfoData/PlayerInfoQueryData doc comments in
// types.ts). The overall_rank_data leaderboard summary is included; see encodePlayerInfoData.
//
// DEVIATION FROM THE the original SOURCE, CONFIRMED AGAINST A REAL MYTH II CLIENT: on the wire,
// bungie_net_player_score_datum is 48 bytes, not the 32 the the original header declares - a real
// client's Player Statistics dialog was showing values 16 bytes further into each record
// than every field below actually lives, consistently across the overall bucket and every
// per-game-type slot, which only resolves cleanly with a 48-byte stride (empirically
// verified: numbers landed exactly on adjacent records' fields at a 48-byte spacing, and the
// by-game-type array's slot N lines up with the real Myth II game-type enum's own value N -
// e.g. "Steal the Bacon" = slot 1, "Last Man on the Hill" = slot 2 - once records are spaced
// 48 bytes apart). The trailing 16 bytes per record are DATA THIS PORT DOESN'T KNOW THE
// MEANING OF (not in any source available to this project) - sent zeroed.
// ---------------------------------------------------------------------------------------

// 32 known fields (per the the original header) + 16 bytes confirmed present on the wire but of
// unknown meaning = 48 bytes total per record, on a real client.
const SCORE_DATUM_UNKNOWN_TRAILING_BYTES = 16;

const MAXIMUM_PLAYER_NAME_LENGTH = 31;
/** struct game_rank_data (users_new/rank.h): a fixed player-name string (32 bytes) plus 5
 * {average, best} unsigned-long pairs (40 bytes) = 72 bytes each, 36 of them in
 * overall_rank_data (2600 bytes total: 4+4 for the struct's own total_users/total_orders
 * header, matching the struct's own size comment). This port sends real data for 34 of those
 * 36 slots (ranked_game_data, ranked_game_data_by_game_type x16, and their order equivalents -
 * see writeGameRankData/computeGameRankData in db/ranking.ts); the 2 *unranked* slots
 * (unranked_game_data, order_unranked_game_data) stay zeroed, matching the original, which
 * never computes those either (see the doc comment on PlayerInfoData in types.ts). */
const GAME_RANK_DATA_SIZE = (MAXIMUM_PLAYER_NAME_LENGTH + 1) + 5 * 8;

function writeScoreDatum(w: PacketWriter, s: ScoreDatum): void {
  w.writeInt16(s.gamesPlayed)
    .writeInt16(s.wins)
    .writeInt16(s.losses)
    .writeInt16(s.ties)
    .writeInt32(s.damageInflicted)
    .writeInt32(s.damageReceived)
    .writeInt16(s.disconnects)
    .writePadding(2) // word pad
    .writeInt16(s.points)
    .writeInt16(s.rank)
    .writeInt16(s.highestPoints)
    .writeInt16(s.highestRank)
    .writeInt32(s.numericalRank)
    .writePadding(SCORE_DATUM_UNKNOWN_TRAILING_BYTES);
}

function readScoreDatum(r: PacketReader): ScoreDatum {
  const score = {
    gamesPlayed: r.readInt16(),
    wins: r.readInt16(),
    losses: r.readInt16(),
    ties: r.readInt16(),
    damageInflicted: r.readInt32(),
    damageReceived: r.readInt32(),
    unitsKilled: 0,
    unitsLost: 0,
    disconnects: r.readInt16(),
  };
  r.readBytes(2); // word pad
  const result = {
    ...score,
    points: r.readInt16(),
    rank: r.readInt16(),
    highestPoints: r.readInt16(),
    highestRank: r.readInt16(),
    numericalRank: r.readInt32(),
  };
  r.readBytes(SCORE_DATUM_UNKNOWN_TRAILING_BYTES);
  return result;
}

/** struct game_rank_data (users_new/rank.h): a fixed 32-byte NUL-padded name (NOT a
 * variable-length CString, unlike every other name field in this file) followed by 5
 * {average, best} `unsigned long` pairs. See GAME_RANK_DATA_SIZE's doc comment above. */
function writeGameRankData(w: PacketWriter, d: GameRankData): void {
  w.writeFixedString(d.topRankedPlayer, MAXIMUM_PLAYER_NAME_LENGTH + 1);
  w.writeUInt32(d.points.average).writeUInt32(d.points.best);
  w.writeUInt32(d.gamesPlayed.average).writeUInt32(d.gamesPlayed.best);
  w.writeUInt32(d.wins.average).writeUInt32(d.wins.best);
  w.writeUInt32(d.damageInflicted.average).writeUInt32(d.damageInflicted.best);
  w.writeUInt32(d.damageReceived.average).writeUInt32(d.damageReceived.best);
}

function readGameRankData(r: PacketReader): GameRankData {
  const topRankedPlayer = r.readFixedString(MAXIMUM_PLAYER_NAME_LENGTH + 1);
  const points = { average: r.readUInt32(), best: r.readUInt32() };
  const gamesPlayed = { average: r.readUInt32(), best: r.readUInt32() };
  const wins = { average: r.readUInt32(), best: r.readUInt32() };
  const damageInflicted = { average: r.readUInt32(), best: r.readUInt32() };
  const damageReceived = { average: r.readUInt32(), best: r.readUInt32() };
  return { topRankedPlayer, points, gamesPlayed, wins, damageInflicted, damageReceived };
}

/** struct rgb_color (users_new/bungie_net_player.h): red/green/blue/flags, 4 `word`s (8
 * bytes) - unsigned, not signed (regression - a real account's persisted color components
 * routinely exceed 32767, e.g. 0xd554/54612, and a signed write of one crashes; see the
 * `port` field's own int16-overflow regression elsewhere in this port for the same class of
 * bug). `flags` is carried through as stored, like the original's whole-struct copy. */
function writeRgbColor(w: PacketWriter, color: RgbColor): void {
  w.writeUInt16(color.red).writeUInt16(color.green).writeUInt16(color.blue).writeUInt16(color.flags);
}

function readRgbColor(r: PacketReader): RgbColor {
  return { red: r.readUInt16(), green: r.readUInt16(), blue: r.readUInt16(), flags: r.readUInt16() };
}

export function encodePlayerInfoQueryData(data: PlayerInfoQueryData): Buffer {
  return new PacketWriter().writeInt32(data.requestedPlayerId).toBuffer();
}

export function decodePlayerInfoQueryData(body: Buffer): PlayerInfoQueryData {
  return { requestedPlayerId: new PacketReader(body).readInt32() };
}

export function encodeUpdatePlayerInformationData(data: UpdatePlayerInformationData): Buffer {
  return new PacketWriter().writeCString(data.city).writeCString(data.state).writeCString(data.country).writeCString(data.quote).toBuffer();
}

export function decodeUpdatePlayerInformationData(body: Buffer): UpdatePlayerInformationData {
  const r = new PacketReader(body);
  const city = r.readCString();
  const state = r.readCString();
  const country = r.readCString();
  const quote = r.readCString();
  return { city, state, country, quote };
}

export function encodePlayerInfoData(data: PlayerInfoData): Buffer {
  const w = new PacketWriter()
    .writeInt32(data.isAdmin ? 1 : 0)
    .writeInt32(data.isBungieEmployee ? 1 : 0)
    .writeInt16(data.orderIndex)
    .writeInt16(data.iconIndex);
  writeRgbColor(w, data.primaryColor);
  writeRgbColor(w, data.secondaryColor);
  writeScoreDatum(w, data.unrankedScore);
  writeScoreDatum(w, data.rankedScore);
  for (const score of data.rankedScoresByGameType) writeScoreDatum(w, score);
  writeScoreDatum(w, data.orderUnrankedScore);
  writeScoreDatum(w, data.orderRankedScore);
  for (const score of data.orderRankedScoresByGameType) writeScoreDatum(w, score);
  // overall_rank_data.total_users/.total_orders (rank.h) - the denominator behind every
  // ScoreDatum.numericalRank above ("Rank: x/y" in the client's Stats dialog).
  w.writeInt32(data.totalRankedPlayers).writeInt32(data.totalRankedOrders);
  w.writePadding(GAME_RANK_DATA_SIZE); // unranked_game_data - never computed, see doc comment above
  writeGameRankData(w, data.rankedGameData);
  for (const g of data.rankedGameDataByGameType) writeGameRankData(w, g);
  w.writePadding(GAME_RANK_DATA_SIZE); // order_unranked_game_data - never computed, see doc comment above
  writeGameRankData(w, data.orderRankedGameData);
  for (const g of data.orderRankedGameDataByGameType) writeGameRankData(w, g);
  w.writeCString(data.login).writeCString(data.name).writeCString(data.orderName);
  w.writeCString(data.city).writeCString(data.state).writeCString(data.country).writeCString(data.quote);
  return w.toBuffer();
}

export function decodePlayerInfoData(body: Buffer): PlayerInfoData {
  const r = new PacketReader(body);
  const isAdmin = r.readInt32() !== 0;
  const isBungieEmployee = r.readInt32() !== 0;
  const orderIndex = r.readInt16();
  const iconIndex = r.readInt16();
  const primaryColor = readRgbColor(r);
  const secondaryColor = readRgbColor(r);
  const unrankedScore = readScoreDatum(r);
  const rankedScore = readScoreDatum(r);
  const rankedScoresByGameType = Array.from({ length: MAXIMUM_NUMBER_OF_GAME_TYPES }, () => readScoreDatum(r));
  const orderUnrankedScore = readScoreDatum(r);
  const orderRankedScore = readScoreDatum(r);
  const orderRankedScoresByGameType = Array.from({ length: MAXIMUM_NUMBER_OF_GAME_TYPES }, () => readScoreDatum(r));
  const totalRankedPlayers = r.readInt32();
  const totalRankedOrders = r.readInt32();
  r.readBytes(GAME_RANK_DATA_SIZE); // unranked_game_data - never computed, see doc comment above
  const rankedGameData = readGameRankData(r);
  const rankedGameDataByGameType = Array.from({ length: MAXIMUM_NUMBER_OF_GAME_TYPES }, () => readGameRankData(r));
  r.readBytes(GAME_RANK_DATA_SIZE); // order_unranked_game_data - never computed, see doc comment above
  const orderRankedGameData = readGameRankData(r);
  const orderRankedGameDataByGameType = Array.from({ length: MAXIMUM_NUMBER_OF_GAME_TYPES }, () => readGameRankData(r));
  const login = r.readCString();
  const name = r.readCString();
  const orderName = r.readCString();
  const city = r.readCString();
  const state = r.readCString();
  const country = r.readCString();
  const quote = r.readCString();
  return {
    isAdmin,
    isBungieEmployee,
    orderIndex,
    orderName,
    iconIndex,
    primaryColor,
    secondaryColor,
    login,
    name,
    city,
    state,
    country,
    quote,
    unrankedScore,
    rankedScore,
    rankedScoresByGameType,
    orderUnrankedScore,
    orderRankedScore,
    orderRankedScoresByGameType,
    totalRankedPlayers,
    totalRankedOrders,
    rankedGameData,
    rankedGameDataByGameType,
    orderRankedGameData,
    orderRankedGameDataByGameType,
  };
}

// ---------------------------------------------------------------------------------------
// _game_list_packet (room -> client)
// ---------------------------------------------------------------------------------------

// struct metaserver_game_aux_data (32 bytes, common/metaserver_common_structs.h):
//   long game_id; long host; short port; char verb; char version; long seconds_remaining;
//   long creating_player_id; short game_data_size; short unused_short; long unused[2];
// followed by game_data_size bytes of the opaque blob.
function encodeGameAuxData(w: PacketWriter, verb: ListVerb, entry: GameListEntry): void {
  w.writeInt32(entry.gameId)
    .writeUInt32(entry.host)
    .writeUInt16(entry.port) // ports are unsigned 0-65535, not signed -
    .writeUInt8(verb)
    .writeUInt8(entry.version)
    .writeInt32(entry.secondsRemaining)
    .writeUInt32(entry.creatingPlayerId)
    .writeInt16(entry.gameData.length)
    .writePadding(2)
    .writePadding(8)
    .writeBytes(entry.gameData);
}

function decodeGameAuxData(r: PacketReader): { verb: ListVerb; entry: GameListEntry } {
  const gameId = r.readInt32();
  const host = r.readUInt32();
  const port = r.readUInt16();
  const verb = r.readUInt8() as ListVerb;
  const version = r.readUInt8();
  const secondsRemaining = r.readInt32();
  const creatingPlayerId = r.readUInt32();
  const gameDataSize = r.readInt16();
  r.skip(2); // unused_short
  r.skip(8); // unused[2]
  const gameData = Buffer.from(r.readBytes(gameDataSize));
  return { verb, entry: { gameId, host, port, version, secondsRemaining, creatingPlayerId, gameData } };
}

/** _game_list_packet's body is a sequence of one or more of these entries back to back, no
 * count field - matches synchronize_game_list() batching multiple games into one packet,
 * exactly like _player_list_packet (see PlayerListData's doc comment). */
export function encodeGameListData(data: GameListData): Buffer {
  const w = new PacketWriter();
  for (const update of data) encodeGameAuxData(w, update.verb, update.game);
  return w.toBuffer();
}

export function decodeGameListData(body: Buffer): GameListData {
  const r = new PacketReader(body);
  const updates: GameListData = [];
  while (r.remaining > 0) {
    const { verb, entry } = decodeGameAuxData(r);
    updates.push({ verb, game: entry });
  }
  return updates;
}
