/**
 * Encode/decode functions for the room-link protocol (userd <-> roomd).
 */

import { PacketReader, PacketWriter } from '../binary';
import { readGameStandings, writeGameStandings } from '../roomProtocol';
import { buildShortPacket, decodeShortHeader, encodeShortHeader } from '../shortHeader';
import { MAXIMUM_NUMBER_OF_GAME_TYPES } from '../../db/constants';
import { GAME_NAMES } from '../constants';
import { truncateLogin } from '../../db/fieldLimits';
import type {
  BuddyEntry,
  GameName,
  GameRankData,
  PlayerQueryResultEntry,
  RoomInfo,
  RoomLinkHeader,
  RoomLinkPacketType,
  RoomType,
  RsAnnounceData,
  RsGlobalMessageData,
  RsKickPlayerData,
  RsLoginData,
  RsLoginFailureData,
  RsLoginSuccessfulData,
  RsMotdChangedData,
  RsMinimumVersionsChangedData,
  MinimumApplicationVersions,
  OrderMemberStatus,
  RsPlayerRoomData,
  RsPlayerInfoReplyData,
  RsPlayerInfoRequestData,
  RsPlayerQueryData,
  RsPlayerQueryResponseData,
  RsClientRankingData,
  RsPlayerRoomListData,
  RsRoomMutedChangedData,
  RsScoreGameData,
  RsUpdateBuddyData,
  RsUpdateBuddyResponseData,
  RsUpdateOrderStatusData,
  RsUpdatePlayerInformationData,
  RsUpdateRoomDataData,
} from '../../types';
import { BuddyStatus, GameClassification, PlayerQueryType } from '../../types';

/** A game on the room link: its index in GAME_NAMES as an int16. */
function writeGame(w: PacketWriter, game: GameName): PacketWriter {
  return w.writeInt16(GAME_NAMES.indexOf(game));
}

/** An index outside GAME_NAMES decodes as MYTH2, the game of a client that sends no recorded one. */
function readGame(r: PacketReader): GameName {
  return GAME_NAMES[r.readInt16()] ?? 'MYTH2';
}

export const encodeRoomLinkHeader = encodeShortHeader;
export const decodeRoomLinkHeader: (buffer: Buffer) => RoomLinkHeader = decodeShortHeader;

export function buildRoomLinkPacket(type: RoomLinkPacketType, body: Buffer = Buffer.alloc(0)): Buffer {
  return buildShortPacket(type, body);
}

// ---- rs_login_packet (roomd -> userd) ----

export function encodeRsLoginData(data: RsLoginData): Buffer {
  // port is unsigned 0-65535, not signed -
  return new PacketWriter().writeUInt16(data.port).writeInt16(data.identifier).writeCString(data.password).toBuffer();
}

export function decodeRsLoginData(body: Buffer): RsLoginData {
  const r = new PacketReader(body);
  return { port: r.readUInt16(), identifier: r.readInt16(), password: r.readCString() };
}

/** The per-game minimum client versions on the room link: one int32 per game, in GAME_NAMES order (this port's own). */
function writeMinimumVersions(w: PacketWriter, minimums: MinimumApplicationVersions): PacketWriter {
  for (const game of GAME_NAMES) w.writeInt32(minimums[game]);
  return w;
}

function readMinimumVersions(r: PacketReader): MinimumApplicationVersions {
  const minimums = {} as MinimumApplicationVersions;
  for (const game of GAME_NAMES) minimums[game] = r.readInt32();
  return minimums;
}

// ---- rs_login_successful_packet / rs_login_failure_packet (userd -> roomd) ----

export function encodeRsLoginSuccessfulData(data: RsLoginSuccessfulData): Buffer {
  const w = new PacketWriter()
    .writeInt16(data.identifier)
    .writeInt16(data.rankedRoom ? 1 : 0)
    .writeInt16(data.tournamentRoom)
    .writeCString(data.motd)
    .writeUInt8(data.muted ? 1 : 0);
  return writeMinimumVersions(w, data.minimumVersions).toBuffer();
}

export function decodeRsLoginSuccessfulData(body: Buffer): RsLoginSuccessfulData {
  const r = new PacketReader(body);
  return {
    identifier: r.readInt16(),
    rankedRoom: r.readInt16() !== 0,
    tournamentRoom: r.readInt16(),
    motd: r.readCString(),
    muted: r.readUInt8() !== 0,
    minimumVersions: readMinimumVersions(r),
  };
}

export function encodeRsLoginFailureData(data: RsLoginFailureData): Buffer {
  return new PacketWriter().writeInt16(data.errorCode).toBuffer();
}

export function decodeRsLoginFailureData(body: Buffer): RsLoginFailureData {
  return { errorCode: new PacketReader(body).readInt16() };
}

// ---- rs_update_room_data_packet (roomd -> userd, periodic short status) ----

export function encodeRsUpdateRoomDataData(data: RsUpdateRoomDataData): Buffer {
  return new PacketWriter().writeInt16(data.playerCount).writeInt16(data.gameCount).toBuffer();
}

export function decodeRsUpdateRoomDataData(body: Buffer): RsUpdateRoomDataData {
  const r = new PacketReader(body);
  return { playerCount: r.readInt16(), gameCount: r.readInt16() };
}

// ---- rs_player_enter_room_packet / rs_player_leave_room_packet (roomd -> userd) ----

export function encodeRsPlayerEnterRoomData(data: RsPlayerRoomData): Buffer {
  return new PacketWriter().writeInt32(data.playerId).writeInt32(data.roomId).toBuffer();
}

export function decodeRsPlayerEnterRoomData(body: Buffer): RsPlayerRoomData {
  const r = new PacketReader(body);
  return { playerId: r.readInt32(), roomId: r.readInt32() };
}

export function encodeRsPlayerLeaveRoomData(data: RsPlayerRoomData): Buffer {
  return new PacketWriter().writeInt32(data.playerId).writeInt32(data.roomId).toBuffer();
}

export function decodeRsPlayerLeaveRoomData(body: Buffer): RsPlayerRoomData {
  const r = new PacketReader(body);
  return { playerId: r.readInt32(), roomId: r.readInt32() };
}

// ---- rs_update_buddy_packet (roomd -> userd) / rs_update_buddy_response_packet (userd -> roomd) ----

export function encodeRsUpdateBuddyData(data: RsUpdateBuddyData): Buffer {
  return new PacketWriter().writeInt32(data.playerId).writeInt32(data.buddyId).writeInt16(data.add ? 1 : 0).toBuffer();
}

export function decodeRsUpdateBuddyData(body: Buffer): RsUpdateBuddyData {
  const r = new PacketReader(body);
  return { playerId: r.readInt32(), buddyId: r.readInt32(), add: r.readInt16() !== 0 };
}

function encodeBuddyEntry(w: PacketWriter, entry: BuddyEntry): void {
  w.writeInt32(entry.playerId).writeInt16(entry.status);
}

function decodeBuddyEntry(r: PacketReader): BuddyEntry {
  return { playerId: r.readInt32(), status: r.readInt16() as BuddyStatus };
}

export function encodeRsUpdateBuddyResponseData(data: RsUpdateBuddyResponseData): Buffer {
  const w = new PacketWriter().writeInt32(data.playerId).writeInt16(data.buddies.length);
  for (const buddy of data.buddies) encodeBuddyEntry(w, buddy);
  return w.toBuffer();
}

export function decodeRsUpdateBuddyResponseData(body: Buffer): RsUpdateBuddyResponseData {
  const r = new PacketReader(body);
  const playerId = r.readInt32();
  const count = r.readInt16();
  const buddies: BuddyEntry[] = [];
  for (let i = 0; i < count; i++) buddies.push(decodeBuddyEntry(r));
  return { playerId, buddies };
}

// ---- rs_player_query_packet (roomd -> userd) / rs_player_query_response_packet (userd -> roomd) ----

export function encodeRsPlayerQueryData(data: RsPlayerQueryData): Buffer {
  const w = new PacketWriter().writeInt32(data.playerId).writeInt16(data.queryType);
  switch (data.queryType) {
    case PlayerQueryType.Buddy:
      w.writeInt16(data.buddyIds.length);
      for (const id of data.buddyIds) w.writeInt32(id);
      break;
    case PlayerQueryType.Order:
      w.writeInt32(data.orderId);
      break;
    case PlayerQueryType.Search:
      w.writeCString(data.searchString);
      break;
  }
  return writeGame(w, data.game).toBuffer();
}

export function decodeRsPlayerQueryData(body: Buffer): RsPlayerQueryData {
  const r = new PacketReader(body);
  const playerId = r.readInt32();
  const queryType = r.readInt16() as PlayerQueryType;
  const data: RsPlayerQueryData = { playerId, game: 'MYTH2', queryType, buddyIds: [], orderId: 0, searchString: '' };
  switch (queryType) {
    case PlayerQueryType.Buddy: {
      const count = r.readInt16();
      for (let i = 0; i < count; i++) data.buddyIds.push(r.readInt32());
      break;
    }
    case PlayerQueryType.Order:
      data.orderId = r.readInt32();
      break;
    case PlayerQueryType.Search:
      // handle_rs_player_query_packet (users_new/main.c:2724-2725) cuts the search string to
      // MAXIMUM_LOGIN_LENGTH.
      data.searchString = truncateLogin(r.readCString());
      break;
  }
  data.game = readGame(r);
  return data;
}

function encodePlayerQueryResultEntry(w: PacketWriter, entry: PlayerQueryResultEntry): void {
  w.writeInt32(entry.playerId)
    .writeCString(entry.login)
    .writeCString(entry.name)
    .writeCString(entry.teamName)
    .writeInt16(entry.orderIndex)
    .writeInt32(entry.roomId)
    .writeInt16(entry.iconIndex)
    // struct rgb_color fields are unsigned words - see encodeRsPlayerInfoReplyData below
    .writeUInt16(entry.primaryColor.red)
    .writeUInt16(entry.primaryColor.green)
    .writeUInt16(entry.primaryColor.blue)
    .writeUInt16(entry.primaryColor.flags)
    .writeUInt16(entry.secondaryColor.red)
    .writeUInt16(entry.secondaryColor.green)
    .writeUInt16(entry.secondaryColor.blue)
    .writeUInt16(entry.secondaryColor.flags)
    .writeUInt16(entry.buildVersion)
    .writeInt16(entry.caste)
    .writeInt32(entry.ranking);
}

function decodePlayerQueryResultEntry(r: PacketReader): PlayerQueryResultEntry {
  return {
    playerId: r.readInt32(),
    login: r.readCString(),
    name: r.readCString(),
    teamName: r.readCString(),
    orderIndex: r.readInt16(),
    roomId: r.readInt32(),
    iconIndex: r.readInt16(),
    primaryColor: { red: r.readUInt16(), green: r.readUInt16(), blue: r.readUInt16(), flags: r.readUInt16() },
    secondaryColor: { red: r.readUInt16(), green: r.readUInt16(), blue: r.readUInt16(), flags: r.readUInt16() },
    buildVersion: r.readUInt16(),
    caste: r.readInt16(),
    ranking: r.readInt32(),
  };
}

export function encodeRsPlayerQueryResponseData(data: RsPlayerQueryResponseData): Buffer {
  const w = new PacketWriter().writeInt32(data.playerId).writeInt16(data.queryType).writeInt16(data.results.length);
  for (const entry of data.results) encodePlayerQueryResultEntry(w, entry);
  return w.toBuffer();
}

export function decodeRsPlayerQueryResponseData(body: Buffer): RsPlayerQueryResponseData {
  const r = new PacketReader(body);
  const playerId = r.readInt32();
  const queryType = r.readInt16() as PlayerQueryType;
  const count = r.readInt16();
  const results: PlayerQueryResultEntry[] = [];
  for (let i = 0; i < count; i++) results.push(decodePlayerQueryResultEntry(r));
  return { playerId, queryType, results };
}

// ---- rs_player_info_request_packet (roomd -> userd) / rs_player_info_reply_packet (userd -> roomd) ----

export function encodeRsPlayerInfoRequestData(data: RsPlayerInfoRequestData): Buffer {
  return writeGame(new PacketWriter().writeInt32(data.requesterId).writeInt32(data.requestedPlayerId), data.game).toBuffer();
}

export function decodeRsPlayerInfoRequestData(body: Buffer): RsPlayerInfoRequestData {
  const r = new PacketReader(body);
  return { requesterId: r.readInt32(), requestedPlayerId: r.readInt32(), game: readGame(r) };
}

/** These fields are `short` on the wire, but the SQLite `scores` columns behind them
 * (db/scoreColumns.ts) are unbounded, so a value above 32767 (or below -32768) would throw
 * out of writeInt16 instead of wrapping the way a real `short` assignment would (same
 * fix as encodeGameRankData's u32 above, for the signed case). */
function i16(value: number): number {
  return ((value + 0x8000) & 0xffff) - 0x8000;
}

function encodeScoreDatum(w: PacketWriter, s: RsPlayerInfoReplyData['unrankedScore']): void {
  w.writeInt16(i16(s.gamesPlayed))
    .writeInt16(i16(s.wins))
    .writeInt16(i16(s.losses))
    .writeInt16(i16(s.ties))
    .writeInt32(s.damageInflicted)
    .writeInt32(s.damageReceived)
    .writeInt16(i16(s.disconnects))
    .writeInt16(i16(s.points))
    .writeInt16(i16(s.rank))
    .writeInt16(i16(s.highestPoints))
    .writeInt16(i16(s.highestRank))
    .writeInt32(s.numericalRank);
}

function decodeScoreDatum(r: PacketReader): RsPlayerInfoReplyData['unrankedScore'] {
  return {
    gamesPlayed: r.readInt16(),
    wins: r.readInt16(),
    losses: r.readInt16(),
    ties: r.readInt16(),
    damageInflicted: r.readInt32(),
    damageReceived: r.readInt32(),
    unitsKilled: 0,
    unitsLost: 0,
    disconnects: r.readInt16(),
    points: r.readInt16(),
    rank: r.readInt16(),
    highestPoints: r.readInt16(),
    highestRank: r.readInt16(),
    numericalRank: r.readInt32(),
  };
}

/** struct ranking_data's fields are `unsigned long` (users_new/rank.h), but rank.c assigns
 * them straight from signed score fields - a pool whose best/average points are negative
 * (every ranked player has lost more than won) wraps to two's complement there. `>>> 0`
 * reproduces that wrap instead of letting writeUInt32 throw on the negative value, which
 * used to crash userd on the next player-info request. */
function encodeGameRankData(w: PacketWriter, d: GameRankData): void {
  const u32 = (value: number): number => value >>> 0;
  w.writeCString(d.topRankedPlayer);
  w.writeUInt32(u32(d.points.average)).writeUInt32(u32(d.points.best));
  w.writeUInt32(u32(d.gamesPlayed.average)).writeUInt32(u32(d.gamesPlayed.best));
  w.writeUInt32(u32(d.wins.average)).writeUInt32(u32(d.wins.best));
  w.writeUInt32(u32(d.damageInflicted.average)).writeUInt32(u32(d.damageInflicted.best));
  w.writeUInt32(u32(d.damageReceived.average)).writeUInt32(u32(d.damageReceived.best));
}

function decodeGameRankData(r: PacketReader): GameRankData {
  const topRankedPlayer = r.readCString();
  const points = { average: r.readUInt32(), best: r.readUInt32() };
  const gamesPlayed = { average: r.readUInt32(), best: r.readUInt32() };
  const wins = { average: r.readUInt32(), best: r.readUInt32() };
  const damageInflicted = { average: r.readUInt32(), best: r.readUInt32() };
  const damageReceived = { average: r.readUInt32(), best: r.readUInt32() };
  return { topRankedPlayer, points, gamesPlayed, wins, damageInflicted, damageReceived };
}

export function encodeRsPlayerInfoReplyData(data: RsPlayerInfoReplyData): Buffer {
  const w = new PacketWriter()
    .writeInt32(data.playerId)
    .writeCString(data.login)
    .writeCString(data.name)
    .writeInt16(data.isAdmin ? 1 : 0)
    .writeInt16(data.isBungieEmployee ? 1 : 0)
    .writeInt16(data.orderIndex)
    .writeCString(data.orderName)
    .writeInt16(data.iconIndex)
    // struct rgb_color fields are unsigned words, not signed - see roomProtocol.ts's
    // writeRgbColor doc comment (same regression, a second/separate encoder for the same data)
    .writeUInt16(data.primaryColor.red)
    .writeUInt16(data.primaryColor.green)
    .writeUInt16(data.primaryColor.blue)
    .writeUInt16(data.primaryColor.flags)
    .writeUInt16(data.secondaryColor.red)
    .writeUInt16(data.secondaryColor.green)
    .writeUInt16(data.secondaryColor.blue)
    .writeUInt16(data.secondaryColor.flags)
    .writeCString(data.city)
    .writeCString(data.state)
    .writeCString(data.country)
    .writeCString(data.quote);
  encodeScoreDatum(w, data.unrankedScore);
  encodeScoreDatum(w, data.rankedScore);
  for (const score of data.rankedScoresByGameType) encodeScoreDatum(w, score);
  encodeScoreDatum(w, data.orderUnrankedScore);
  encodeScoreDatum(w, data.orderRankedScore);
  for (const score of data.orderRankedScoresByGameType) encodeScoreDatum(w, score);
  w.writeInt32(data.totalRankedPlayers).writeInt32(data.totalRankedOrders);
  encodeGameRankData(w, data.rankedGameData);
  for (const g of data.rankedGameDataByGameType) encodeGameRankData(w, g);
  encodeGameRankData(w, data.orderRankedGameData);
  for (const g of data.orderRankedGameDataByGameType) encodeGameRankData(w, g);
  w.writeInt16(data.buddies.length);
  for (const buddy of data.buddies) encodeBuddyEntry(w, buddy);
  return w.toBuffer();
}

export function decodeRsPlayerInfoReplyData(body: Buffer): RsPlayerInfoReplyData {
  const r = new PacketReader(body);
  const playerId = r.readInt32();
  const login = r.readCString();
  const name = r.readCString();
  const isAdmin = r.readInt16() !== 0;
  const isBungieEmployee = r.readInt16() !== 0;
  const orderIndex = r.readInt16();
  const orderName = r.readCString();
  const iconIndex = r.readInt16();
  const primaryColor = { red: r.readUInt16(), green: r.readUInt16(), blue: r.readUInt16(), flags: r.readUInt16() };
  const secondaryColor = { red: r.readUInt16(), green: r.readUInt16(), blue: r.readUInt16(), flags: r.readUInt16() };
  const city = r.readCString();
  const state = r.readCString();
  const country = r.readCString();
  const quote = r.readCString();
  const unrankedScore = decodeScoreDatum(r);
  const rankedScore = decodeScoreDatum(r);
  const rankedScoresByGameType = Array.from({ length: MAXIMUM_NUMBER_OF_GAME_TYPES }, () => decodeScoreDatum(r));
  const orderUnrankedScore = decodeScoreDatum(r);
  const orderRankedScore = decodeScoreDatum(r);
  const orderRankedScoresByGameType = Array.from({ length: MAXIMUM_NUMBER_OF_GAME_TYPES }, () => decodeScoreDatum(r));
  const totalRankedPlayers = r.readInt32();
  const totalRankedOrders = r.readInt32();
  const rankedGameData = decodeGameRankData(r);
  const rankedGameDataByGameType = Array.from({ length: MAXIMUM_NUMBER_OF_GAME_TYPES }, () => decodeGameRankData(r));
  const orderRankedGameData = decodeGameRankData(r);
  const orderRankedGameDataByGameType = Array.from({ length: MAXIMUM_NUMBER_OF_GAME_TYPES }, () => decodeGameRankData(r));
  const buddyCount = r.readInt16();
  const buddies: BuddyEntry[] = [];
  for (let i = 0; i < buddyCount; i++) buddies.push(decodeBuddyEntry(r));
  return {
    playerId,
    login,
    name,
    isAdmin,
    isBungieEmployee,
    orderIndex,
    orderName,
    iconIndex,
    primaryColor,
    secondaryColor,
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
    buddies,
  };
}

// ---- rs_global_message_packet (userd -> roomd) ----

export function encodeRsGlobalMessageData(data: RsGlobalMessageData): Buffer {
  return new PacketWriter().writeInt32(data.playerId).writeCString(data.message).toBuffer();
}

export function decodeRsGlobalMessageData(body: Buffer): RsGlobalMessageData {
  const r = new PacketReader(body);
  return { playerId: r.readInt32(), message: r.readCString() };
}

// ---- rs_kick_player_packet (userd -> roomd) - this port's own addition, no original packet ----

export function encodeRsKickPlayerData(data: RsKickPlayerData): Buffer {
  return new PacketWriter().writeInt32(data.playerId).writeCString(data.message).toBuffer();
}

export function decodeRsKickPlayerData(body: Buffer): RsKickPlayerData {
  const r = new PacketReader(body);
  return { playerId: r.readInt32(), message: r.readCString() };
}

// ---- rs_motd_changed_packet (userd -> roomd) ----

export function encodeRsMotdChangedData(data: RsMotdChangedData): Buffer {
  return new PacketWriter().writeCString(data.motd).toBuffer();
}

export function decodeRsMotdChangedData(body: Buffer): RsMotdChangedData {
  return { motd: new PacketReader(body).readCString() };
}

// ---- minimum versions changed (userd -> roomd) - this port's own addition, no original packet ----

export function encodeRsMinimumVersionsChangedData(data: RsMinimumVersionsChangedData): Buffer {
  return writeMinimumVersions(new PacketWriter(), data.minimumVersions).toBuffer();
}

export function decodeRsMinimumVersionsChangedData(body: Buffer): RsMinimumVersionsChangedData {
  return { minimumVersions: readMinimumVersions(new PacketReader(body)) };
}

// ---- announce (userd -> roomd) - this port's own addition, no original packet ----

export function encodeRsAnnounceData(data: RsAnnounceData): Buffer {
  return new PacketWriter().writeCString(data.message).toBuffer();
}

export function decodeRsAnnounceData(body: Buffer): RsAnnounceData {
  return { message: new PacketReader(body).readCString() };
}

// ---- request announce (roomd -> userd) - the .announce command's request half, this port's
// own addition, no original packet ----

export function encodeRsRequestAnnounceData(data: RsAnnounceData): Buffer {
  return new PacketWriter().writeCString(data.message).toBuffer();
}

export function decodeRsRequestAnnounceData(body: Buffer): RsAnnounceData {
  return { message: new PacketReader(body).readCString() };
}

// ---- room muted changed (roomd -> userd) - the room-wide mute's persistence half, this port's
// own addition, no original packet ----

export function encodeRsRoomMutedChangedData(data: RsRoomMutedChangedData): Buffer {
  return new PacketWriter().writeUInt8(data.muted ? 1 : 0).toBuffer();
}

export function decodeRsRoomMutedChangedData(body: Buffer): RsRoomMutedChangedData {
  return { muted: new PacketReader(body).readUInt8() !== 0 };
}

// ---- rs_update_order_status_packet (userd -> roomd) ----

export function encodeRsUpdateOrderStatusData(data: RsUpdateOrderStatusData): Buffer {
  const w = new PacketWriter().writeInt32(data.playerId).writeInt16(data.members.length);
  for (const member of data.members) w.writeInt32(member.playerId).writeUInt8(member.online ? 1 : 0);
  return w.toBuffer();
}

export function decodeRsUpdateOrderStatusData(body: Buffer): RsUpdateOrderStatusData {
  const r = new PacketReader(body);
  const playerId = r.readInt32();
  const count = r.readInt16();
  const members: OrderMemberStatus[] = [];
  for (let i = 0; i < count; i++) members.push({ playerId: r.readInt32(), online: r.readUInt8() !== 0 });
  return { playerId, members };
}

// ---- rs_client_ranking_packet (userd -> roomd) ----
// Same field order and widths as the original's struct: player_id, flags, padding, then
// struct player_stats (common/stats.h: five longs, then six shorts).

export function encodeRsClientRankingData(data: RsClientRankingData): Buffer {
  const s = data.stats;
  return new PacketWriter()
    .writeInt32(data.playerId)
    .writeInt16(data.flags)
    .writeInt16(0) // padding
    .writeInt32(s.score)
    .writeInt32(s.pointsKilled)
    .writeInt32(s.pointsLost)
    .writeInt32(s.unitsKilled)
    .writeInt32(s.unitsLost)
    .writeInt16(i16(s.updatesSinceLastGamePlayed))
    .writeInt16(i16(s.gamesPlayed))
    .writeInt16(i16(s.firstPlaceWins))
    .writeInt16(i16(s.lastPlaceWins))
    .writeInt16(i16(s.caste))
    .writeInt16(i16(s.defaultRoom))
    .writeInt16(GAME_NAMES.indexOf(data.game))
    .toBuffer();
}

export function decodeRsClientRankingData(body: Buffer): RsClientRankingData {
  const r = new PacketReader(body);
  const playerId = r.readInt32();
  const flags = r.readInt16();
  r.readInt16(); // padding
  const stats = {
    score: r.readInt32(),
    pointsKilled: r.readInt32(),
    pointsLost: r.readInt32(),
    unitsKilled: r.readInt32(),
    unitsLost: r.readInt32(),
    updatesSinceLastGamePlayed: r.readInt16(),
    gamesPlayed: r.readInt16(),
    firstPlaceWins: r.readInt16(),
    lastPlaceWins: r.readInt16(),
    caste: r.readInt16(),
    defaultRoom: r.readInt16(),
  };
  return { playerId, flags, stats, game: readGame(r) };
}

// ---- rs_player_room_list (userd -> roomd) - this port's own, see RsPlayerRoomListData ----

export function encodeRsPlayerRoomListData(data: RsPlayerRoomListData): Buffer {
  const w = new PacketWriter().writeInt32(data.playerId).writeInt16(data.rooms.length);
  for (const room of data.rooms) {
    w.writeInt16(room.roomId)
      .writeInt16(room.playerCount)
      .writeUInt32(room.host) // ipv4ToInt's range is unsigned - 128.0.0.0 and up overflow an int32
      .writeUInt16(room.port) // ports are unsigned 0-65535, not signed -
      .writeInt16(room.gameCount)
      .writeInt16(room.roomType)
      .writeInt16(room.films ? 1 : 0); // not in the original, like the rest of this packet
  }
  return w.toBuffer();
}

export function decodeRsPlayerRoomListData(body: Buffer): RsPlayerRoomListData {
  const r = new PacketReader(body);
  const playerId = r.readInt32();
  const count = r.readInt16();
  const rooms: RoomInfo[] = [];
  for (let i = 0; i < count; i++) {
    rooms.push({
      roomId: r.readInt16(),
      playerCount: r.readInt16(),
      host: r.readUInt32(),
      port: r.readUInt16(),
      gameCount: r.readInt16(),
      roomType: r.readInt16() as RoomType,
      films: r.readInt16() !== 0,
    });
  }
  return { playerId, rooms };
}

// ---- rs_score_game_packet (roomd -> userd) ----

export function encodeRsScoreGameData(data: RsScoreGameData): Buffer {
  const w = new PacketWriter().writeInt16(data.gameClassification);
  writeGame(w, data.game).writeInt16(data.rosterIds.length);
  for (const playerId of data.rosterIds) w.writeUInt32(playerId);
  w.writeInt16(data.reports.length);
  for (const report of data.reports) {
    w.writeUInt32(report.reporterId);
    writeGameStandings(w, report.standings);
  }
  w.writeUInt8(data.demo ? 1 : 0);
  w.writeCString(data.mapName).writeCString(data.gameName).writeCString(data.filmFile);
  return w.toBuffer();
}

export function decodeRsScoreGameData(body: Buffer): RsScoreGameData {
  const r = new PacketReader(body);
  const gameClassification = r.readInt16() as GameClassification;
  const game = readGame(r);
  const rosterIds: number[] = [];
  for (let i = r.readInt16(); i > 0; i--) rosterIds.push(r.readUInt32());
  const reports = [];
  for (let i = r.readInt16(); i > 0; i--) {
    const reporterId = r.readUInt32();
    reports.push({ reporterId, standings: readGameStandings(r) });
  }
  const demo = r.readUInt8() !== 0;
  // The strings after the demo byte are this port's addition: an old-build room doesn't send them.
  const hasNames = r.remaining > 0;
  const mapName = hasNames ? r.readCString() : '';
  const gameName = hasNames ? r.readCString() : '';
  const filmFile = hasNames ? r.readCString() : '';
  return { gameClassification, game, rosterIds, reports, demo, mapName, gameName, filmFile };
}

// ---- rs_update_player_information_packet (roomd -> userd) ----

export function encodeRsUpdatePlayerInformationData(data: RsUpdatePlayerInformationData): Buffer {
  return new PacketWriter()
    .writeInt32(data.playerId)
    .writeCString(data.city)
    .writeCString(data.state)
    .writeCString(data.country)
    .writeCString(data.quote)
    .toBuffer();
}

export function decodeRsUpdatePlayerInformationData(body: Buffer): RsUpdatePlayerInformationData {
  const r = new PacketReader(body);
  const playerId = r.readInt32();
  const city = r.readCString();
  const state = r.readCString();
  const country = r.readCString();
  const quote = r.readCString();
  return { playerId, city, state, country, quote };
}
