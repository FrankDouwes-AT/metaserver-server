/**
 * Client<->room bodies. These are the real Myth-engine wire
 * layouts, so besides round-tripping, the tests pin fields to their C struct offsets where a
 * layout mistake shared by the encoder and decoder could otherwise hide.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  clearDirectedDataEcho,
  decodeMythPlayerPrimaryColor,
  stampDirectedDataSender,
  decodeBuddyListData,
  decodeChatMessageData,
  decodeCreateGameData,
  decodeDirectedMessageData,
  decodeGameDescription,
  decodeGameMaximumPlayers,
  decodeGameMaximumTeams,
  decodeGameListData,
  decodeGamePlayerListData,
  decodeGamePlayerTeamListData,
  decodeGameSearchQueryData,
  decodeGameScoreData,
  decodeMythPlayerAppearance,
  decodeMythPlayerBuildVersion,
  decodeOrderListData,
  decodeOrderMemberListData,
  decodePlayerInfoData,
  decodePlayerInfoQueryData,
  decodePlayerListData,
  decodePlayerSearchListData,
  decodePlayerSearchQueryData,
  decodeRoomLoginData,
  decodeRoomLoginSuccessfulData,
  decodeSetPlayerDataFromMetaserverData,
  decodeSetPlayerModeData,
  decodeStartGameData,
  decodeUpdateBuddyData,
  decodeUpdatePlayerBuddyListData,
  decodeUpdatePlayerInformationData,
  encodeBuddyListData,
  encodeChatMessageData,
  encodeCreateGameData,
  encodeDirectedMessageData,
  encodeGameDescription,
  encodeGameListData,
  encodeGamePlayerListData,
  encodeGamePlayerTeamListData,
  encodeGameSearchQueryData,
  encodeGameScoreData,
  encodeMythPlayerAppearance,
  encodeOrderListData,
  encodeOrderMemberListData,
  encodePlayerInfoData,
  encodePlayerInfoQueryData,
  encodePlayerListData,
  encodePlayerSearchListData,
  encodePlayerSearchQueryData,
  encodeRoomLoginData,
  encodeRoomLoginSuccessfulData,
  encodeSetPlayerDataFromMetaserverData,
  encodeSetPlayerModeData,
  encodeStartGameData,
  encodeUpdateBuddyData,
  encodeUpdatePlayerBuddyListData,
  encodeUpdatePlayerInformationData,
  extractScreenName,
} from '../../../src/protocol/roomProtocol';
import { BuddyStatus, Caste, ListVerb, GsTriState, PlayerMode } from '../../../src/types';
import type { GameScoreData } from '../../../src/types';
import {
  AUX_PLAYER_IS_ADMIN,
  GAME_SCORE_PACKET_SIZE,
  GAME_SEARCH_QUERY_HEADER_SIZE,
  MAXIMUM_HANDOFF_TOKEN_SIZE,
  METASERVER_GAME_DESCRIPTION_SIZE,
  MYTH_METASERVER_PLAYER_DATA_HEADER_SIZE,
  NONE_SHORT,
} from '../../../src/protocol/constants';

test('room_login_data: token + name round trip', () => {
  const token = Buffer.alloc(MAXIMUM_HANDOFF_TOKEN_SIZE, 9);
  const body = encodeRoomLoginData({ token, name: 'alice' });
  const decoded = decodeRoomLoginData(body);
  assert.deepEqual(decoded.token, token);
  assert.equal(decoded.name, 'alice');
});

test('room_login_data: the name is a variable-length NUL-terminated string, not a fixed 32-byte buffer (regression - build_room_login_packet trims to strlen(name)+1, a real client never pads)', () => {
  const token = Buffer.alloc(MAXIMUM_HANDOFF_TOKEN_SIZE, 9);
  const body = encodeRoomLoginData({ token, name: 'gizmo' });
  assert.equal(body.length, MAXIMUM_HANDOFF_TOKEN_SIZE + 'gizmo'.length + 1); // 32 + 5 + 1 NUL = 38
});

test('room_login_successful_packet round trip', () => {
  const body = encodeRoomLoginSuccessfulData({ playerId: 7, maximumPlayers: 40 });
  assert.deepEqual(decodeRoomLoginSuccessfulData(body), { playerId: 7, maximumPlayers: 40 });
});

test('room_login_successful_packet: body is 8 bytes, matching struct room_login_successful_data (regression - missing the trailing "unused" short left a real client reading past the buffer)', () => {
  const body = encodeRoomLoginSuccessfulData({ playerId: 7, maximumPlayers: 40 });
  assert.equal(body.length, 8);
});

test('chat: playerId/name/message/color round trip', () => {
  const data = { playerId: 3, playerName: 'bob', message: 'hello room', color: { red: 1, green: 2, blue: 3, flags: 0 }, flags: 0, selectedPlayerId: 0xffffffff };
  assert.deepEqual(decodeChatMessageData(encodeChatMessageData(data)), data);
});

test('chat: length header field reflects the actual encoded size (regression - a real client silently discards a chat packet whose length is 0)', () => {
  const data = { playerId: 3, playerName: 'bob', message: 'hello room', color: { red: 0, green: 0, blue: 0, flags: 0 }, flags: 0, selectedPlayerId: 0xffffffff };
  const body = encodeChatMessageData(data);
  assert.equal(body.readInt16BE(2), 24 + 'bob'.length + 1 + 'hello room'.length + 1);
});

test('chat: color components survive values above the signed int16 range (regression - struct rgb_color fields are unsigned words, a real account\'s persisted color routinely exceeds 32767)', () => {
  const data = { playerId: 3, playerName: 'bob', message: 'hi', color: { red: 54612, green: 0xffff, blue: 32768, flags: 0 }, flags: 0, selectedPlayerId: 0xffffffff };
  assert.deepEqual(decodeChatMessageData(encodeChatMessageData(data)), data);
});

test('directed message: wraps a chat message with targetPlayerId + localEcho', () => {
  const data = {
    targetPlayerId: 42,
    localEcho: true,
    playerId: 3,
    playerName: 'bob',
    message: 'psst',
    color: { red: 0, green: 0, blue: 0, flags: 0 },
    flags: 1,
    selectedPlayerId: 42,
  };
  assert.deepEqual(decodeDirectedMessageData(encodeDirectedMessageData(data)), data);
});

test('directed message: prefix is 4-byte player_id + 4-byte boolean echo, chat struct at offset 8 (regression  - boolean is typedef int, _bs_directed_data_packet swaps two 4-byte fields)', () => {
  const chat = { playerId: 3, playerName: 'bob', message: 'psst', color: { red: 0, green: 0, blue: 0, flags: 0 }, flags: 1, selectedPlayerId: 42 };
  // hand-built at the C offsets, the way a real client lays it out
  const prefix = Buffer.alloc(8);
  prefix.writeInt32BE(42, 0);
  prefix.writeInt32BE(1, 4);
  const body = Buffer.concat([prefix, encodeChatMessageData(chat)]);
  assert.deepEqual(decodeDirectedMessageData(body), { ...chat, targetPlayerId: 42, localEcho: true });

  const encoded = encodeDirectedMessageData({ ...chat, targetPlayerId: 42, localEcho: true });
  assert.equal(encoded.readInt32BE(0), 42);
  assert.equal(encoded.readInt32BE(4), 1);
  assert.equal(encoded.readInt16BE(8), 0); // chat inner type
  assert.equal(encoded.readInt16BE(10), 24 + 'bob'.length + 1 + 'psst'.length + 1); // chat inner length
  assert.deepEqual(encoded, body);
});

test('player_list_packet: verb + entry round trip for every verb, including a non-empty opaque playerData blob', () => {
  const entry = { playerId: 1, flags: AUX_PLAYER_IS_ADMIN, ranking: 5, roomId: 0, caste: 5, order: 2, playerData: Buffer.from('opaque bytes') };
  for (const verb of [ListVerb.Add, ListVerb.Change, ListVerb.Delete]) {
    assert.deepEqual(decodePlayerListData(encodePlayerListData([{ verb, player: entry }])), [{ verb, player: entry }]);
  }
});

test('player_list_packet: a single packet can batch multiple entries back to back, no count field (matches synchronize_player_list() batching "tell this client about everyone")', () => {
  const alice = { playerId: 1, flags: 0, ranking: 0, roomId: 0, caste: -1, order: 0, playerData: Buffer.alloc(0) };
  const bob = { playerId: 2, flags: AUX_PLAYER_IS_ADMIN, ranking: 4, roomId: 0, caste: 4, order: 1, playerData: Buffer.from('bob data') };
  const data = [
    { verb: ListVerb.Add, player: alice },
    { verb: ListVerb.Add, player: bob },
  ];
  assert.deepEqual(decodePlayerListData(encodePlayerListData(data)), data);
});

test('player_list_packet/game_list_packet: verb values are the real wire ids (0=add, 1=delete, 2=change), not this port\'s own numbering (regression)', () => {
  assert.equal(ListVerb.Add, 0);
  assert.equal(ListVerb.Delete, 1);
  assert.equal(ListVerb.Change, 2);
});

test('player_list_packet: an empty playerData blob (before the player\'s first _set_player_data_packet) round trips too', () => {
  const entry = { playerId: 2, flags: 0, ranking: 0, roomId: 0, caste: -1, order: 0, playerData: Buffer.alloc(0) };
  assert.deepEqual(decodePlayerListData(encodePlayerListData([{ verb: ListVerb.Add, player: entry }])), [{ verb: ListVerb.Add, player: entry }]);
});

test('set_player_data_from_metaserver_packet: aux data + opaque blob round trip', () => {
  const entry = { playerId: 7, flags: 0, ranking: 3, roomId: 1, caste: 3, order: 0, playerData: Buffer.from('appearance blob') };
  assert.deepEqual(decodeSetPlayerDataFromMetaserverData(encodeSetPlayerDataFromMetaserverData(entry)), entry);
});

test('set_player_data_from_metaserver_packet: verb defaults to Change (room daemon\'s own echo/confirmation use), but the userd login call site passes Add explicitly', () => {
  const entry = { playerId: 7, flags: 0, ranking: 3, roomId: 0, caste: -1, order: 0, playerData: Buffer.alloc(0) };
  assert.equal(encodeSetPlayerDataFromMetaserverData(entry).readInt16BE(0), ListVerb.Change);
  assert.equal(encodeSetPlayerDataFromMetaserverData(entry, ListVerb.Add).readInt16BE(0), ListVerb.Add);
});

test('extractScreenName: reads the NUL-terminated name right after the 38-byte myth_metaserver_player_data header', () => {
  const blob = Buffer.concat([Buffer.alloc(38), Buffer.from('Alice Example\0Alice Example\xd5s Team\0', 'latin1')]);
  assert.equal(extractScreenName(blob), 'Alice Example');
});

test('extractScreenName: null for a blob too short to contain the header, or with no name after it', () => {
  assert.equal(extractScreenName(Buffer.alloc(38)), null); // header only, nothing after it
  assert.equal(extractScreenName(Buffer.alloc(39)), null); // one byte after the header, but it's the NUL - empty name
  assert.equal(extractScreenName(Buffer.alloc(20)), null); // shorter than the header itself
  assert.equal(extractScreenName(Buffer.alloc(0)), null); // no player data uploaded yet
});

test('myth_metaserver_player_data: icon/colors/name/teamName/buildVersion round trip (encode -> decode)', () => {
  const appearance = {
    iconIndex: 7,
    primaryColor: { red: 100, green: 150, blue: 200, flags: 0 },
    secondaryColor: { red: 10, green: 20, blue: 30, flags: 0 },
    name: 'Alice Example',
    teamName: "Alice Example\xd5s Team", // Mac Roman curly apostrophe (0xD5), not ASCII
    buildVersion: 1140,
  };
  assert.deepEqual(decodeMythPlayerAppearance(encodeMythPlayerAppearance(appearance)), appearance);
});

test('myth_metaserver_player_data: colors survive values above the signed int16 range (regression class constants, "word" fields are unsigned)', () => {
  const appearance = {
    iconIndex: 0,
    primaryColor: { red: 40000, green: 50000, blue: 60000, flags: 0 },
    secondaryColor: { red: 0, green: 0, blue: 0, flags: 0 },
    name: 'x',
    teamName: '',
    buildVersion: 0,
  };
  assert.deepEqual(decodeMythPlayerAppearance(encodeMythPlayerAppearance(appearance)), appearance);
});

test('myth_metaserver_player_data: encoded header is exactly 38 bytes (MYTH_METASERVER_PLAYER_DATA_HEADER_SIZE) before the name string', () => {
  const body = encodeMythPlayerAppearance({
    iconIndex: 1,
    primaryColor: { red: 1, green: 1, blue: 1, flags: 0 },
    secondaryColor: { red: 1, green: 1, blue: 1, flags: 0 },
    name: 'x',
    teamName: '',
    buildVersion: 1,
  });
  assert.equal(body.indexOf(Buffer.from('x\0', 'latin1')), 38);
});

test('decodeMythPlayerBuildVersion: reads just the build-version word regardless of what the rest of the blob contains - matches set_myth_user_data\'s fast path for the "update server appearance" checkbox being off', () => {
  const body = encodeMythPlayerAppearance({
    iconIndex: 1,
    primaryColor: { red: 1, green: 1, blue: 1, flags: 0 },
    secondaryColor: { red: 1, green: 1, blue: 1, flags: 0 },
    name: 'x',
    teamName: '',
    buildVersion: 2141,
  });
  assert.equal(decodeMythPlayerBuildVersion(body), 2141);
});

test('decodeMythPlayerBuildVersion: null for a blob too short to contain it', () => {
  assert.equal(decodeMythPlayerBuildVersion(Buffer.alloc(23)), null);
});

test('decodeMythPlayerAppearance: null for a blob too short to contain the fixed header', () => {
  assert.equal(decodeMythPlayerAppearance(Buffer.alloc(37)), null);
});

test('decodeMythPlayerAppearance: null if the trailing name/teamName strings don\'t exactly account for the rest of the blob (matches set_myth_user_data\'s `(p - buffer) != length` check)', () => {
  const body = encodeMythPlayerAppearance({
    iconIndex: 1,
    primaryColor: { red: 1, green: 1, blue: 1, flags: 0 },
    secondaryColor: { red: 1, green: 1, blue: 1, flags: 0 },
    name: 'x',
    teamName: '',
    buildVersion: 1,
  });
  assert.equal(decodeMythPlayerAppearance(Buffer.concat([body, Buffer.from([0xff])])), null); // trailing garbage byte
});

test('create_game_packet: port field survives values above the signed int16 range (regression)', () => {
  const data = { port: 54321, order: 0, gameData: Buffer.from('opaque new_game_parameter_data bytes') };
  assert.deepEqual(decodeCreateGameData(encodeCreateGameData(data)), data);
});

test('game_player_list_packet round trip', () => {
  const data = { gameId: 9, playerIds: [1, 2, 3] };
  assert.deepEqual(decodeGamePlayerListData(encodeGamePlayerListData(data)), data);
});

test('game_player_list_packet: empty roster round trip', () => {
  const data = { gameId: 9, playerIds: [] };
  assert.deepEqual(decodeGamePlayerListData(encodeGamePlayerListData(data)), data);
});

test('set_player_mode_packet: a single big-endian short, round trip', () => {
  const body = encodeSetPlayerModeData({ mode: PlayerMode.Deaf });
  assert.deepEqual(body, Buffer.from([0x00, 0x01]));
  assert.deepEqual(decodeSetPlayerModeData(body), { mode: PlayerMode.Deaf });
  assert.deepEqual(decodeSetPlayerModeData(encodeSetPlayerModeData({ mode: PlayerMode.Listening })), { mode: PlayerMode.Listening });
});

test('set_player_mode_packet: a body shorter than the short throws (the room disconnects)', () => {
  assert.throws(() => decodeSetPlayerModeData(Buffer.from([0x01])), RangeError);
});

test('start_game_packet round trip', () => {
  assert.deepEqual(decodeStartGameData(encodeStartGameData({ gameTimeInSeconds: 600 })), { gameTimeInSeconds: 600 });
});

function fullStandingsScore(): GameScoreData {
  return {
    gameId: 77,
    standings: {
      gameEndedCode: 2,
      gameScoring: 5,
      versionNumber: 0x01020304,
      timeLimit: 900,
      actualTimeElapsed: 612,
      reportingPlayerId: 0x80000001, // above the signed int32 range
      numberOfPlayers: 16,
      numberOfTeams: 16,
      teams: Array.from({ length: 16 }, (_, i) => ({
        place: 15 - i,
        captainPlayerIndex: i,
        teamValidFlag: 1,
        teamEliminatedFlag: i % 2,
        timeOfElimination: 1000 + i,
      })),
      players: Array.from({ length: 16 }, (_, i) => ({
        teamIndex: i,
        playerFinishedGameFlag: i % 2,
        timePlayed: 600 + i,
        unitsKilled: 10 + i,
        unitsLost: 20 + i,
        pointsKilled: 40000 + i, // above the signed int16 range
        pointsLost: -5 - i,
        playerId: 0x40000000 + i,
      })),
    },
  };
}

test('game_score_packet: full bungie_net_game_standings round trip', () => {
  const data = fullStandingsScore();
  const body = encodeGameScoreData(data);
  assert.equal(body.length, GAME_SCORE_PACKET_SIZE);
  assert.equal(GAME_SCORE_PACKET_SIZE, 668);
  assert.deepEqual(decodeGameScoreData(body), data);
});

test('game_score_packet: fields sit at the C struct offsets', () => {
  const body = encodeGameScoreData(fullStandingsScore());
  assert.equal(body.readInt32BE(0), 77); // game_id
  assert.equal(body.readInt16BE(4), 2); // game_ended_code
  assert.equal(body.readInt16BE(6), 5); // game_scoring
  assert.equal(body.readInt32BE(8), 0x01020304); // version_number
  assert.equal(body.readUInt32BE(20), 0x80000001); // bungie_net_player_id (reporter)
  assert.equal(body.readInt16BE(24), 16); // number_of_players
  assert.equal(body.readInt16BE(26), 16); // number_of_teams
  // teams[1] at 28 + 12: place, captain, valid, eliminated, time_of_elimination
  assert.equal(body.readInt16BE(40), 14);
  assert.equal(body.readInt32BE(48), 1001);
  // players[1] at 220 + 28: team_index ... points_killed at +16, player id at +24
  assert.equal(body.readInt16BE(248), 1);
  assert.equal(body.readInt32BE(264), 40001);
  assert.equal(body.readUInt32BE(272), 0x40000001);
});

test('game_score_packet: unused team and player slots are zero-filled', () => {
  const data = fullStandingsScore();
  data.standings.teams = data.standings.teams.slice(0, 2);
  data.standings.players = data.standings.players.slice(0, 2);
  const decoded = decodeGameScoreData(encodeGameScoreData(data));
  assert.equal(decoded.standings.teams.length, 16);
  assert.equal(decoded.standings.players.length, 16);
  assert.deepEqual(decoded.standings.teams[2], { place: 0, captainPlayerIndex: 0, teamValidFlag: 0, teamEliminatedFlag: 0, timeOfElimination: 0 });
  assert.equal(decoded.standings.players[15]!.playerId, 0);
});

test('game_score_packet: a truncated body throws instead of decoding garbage', () => {
  const body = encodeGameScoreData(fullStandingsScore());
  assert.throws(() => decodeGameScoreData(body.subarray(0, GAME_SCORE_PACKET_SIZE - 1)), RangeError);
});

test('player_info_query_packet: bare target player id round trip', () => {
  assert.deepEqual(decodePlayerInfoQueryData(encodePlayerInfoQueryData({ requestedPlayerId: 42 })), { requestedPlayerId: 42 });
});

test('update_player_information_packet: 4 raw cstrings, no header struct, round trip', () => {
  const data = { city: 'Chicago', state: 'IL', country: 'USA', quote: 'Fight the good fight' };
  assert.deepEqual(decodeUpdatePlayerInformationData(encodeUpdatePlayerInformationData(data)), data);
});

const zeroGameRankData = {
  topRankedPlayer: '',
  points: { average: 0, best: 0 },
  gamesPlayed: { average: 0, best: 0 },
  wins: { average: 0, best: 0 },
  damageInflicted: { average: 0, best: 0 },
  damageReceived: { average: 0, best: 0 },
};

function testGameRankData(seed: number) {
  const stat = (n: number) => ({ average: n, best: n * 2 });
  return {
    topRankedPlayer: `top${seed}`,
    points: stat(seed),
    gamesPlayed: stat(seed),
    wins: stat(seed),
    damageInflicted: stat(seed),
    damageReceived: stat(seed),
  };
}

test('player_info_packet: each ScoreDatum is 48 bytes on the wire, not the 32 the "rev74" source declares - confirmed against a real Myth II client (see roomProtocol.ts\'s doc comment above writeScoreDatum): 36 records (unranked+ranked+16 per-game-type, twice over for the order) at 48 bytes plus the 28-byte fixed head, 2600-byte overall_rank_data block, and 7 NUL-terminated strings must account for the whole body', () => {
  const zeroScore = { gamesPlayed: 0, wins: 0, losses: 0, ties: 0, damageInflicted: 0, damageReceived: 0, unitsKilled: 0, unitsLost: 0, disconnects: 0, points: 0, rank: 0, highestPoints: 0, highestRank: 0, numericalRank: 0 };
  const data = {
    isAdmin: false,
    isBungieEmployee: false,
    orderIndex: 0,
    orderName: '',
    iconIndex: 0,
    primaryColor: { red: 0, green: 0, blue: 0, flags: 0 },
    secondaryColor: { red: 0, green: 0, blue: 0, flags: 0 },
    login: 'a',
    name: 'b',
    city: 'c',
    state: '',
    country: '',
    quote: '',
    unrankedScore: zeroScore,
    rankedScore: zeroScore,
    rankedScoresByGameType: Array.from({ length: 16 }, () => zeroScore),
    orderUnrankedScore: zeroScore,
    orderRankedScore: zeroScore,
    orderRankedScoresByGameType: Array.from({ length: 16 }, () => zeroScore),
    totalRankedPlayers: 0,
    totalRankedOrders: 0,
    rankedGameData: zeroGameRankData,
    rankedGameDataByGameType: Array.from({ length: 16 }, () => zeroGameRankData),
    orderRankedGameData: zeroGameRankData,
    orderRankedGameDataByGameType: Array.from({ length: 16 }, () => zeroGameRankData),
  };
  const FIXED_HEAD_SIZE = 28; // admin(4) + bungie(4) + orderIndex(2) + iconIndex(2) + 2 colors(8 each)
  const SCORE_DATUM_COUNT = 2 + 16 + 2 + 16; // unranked+ranked+16-by-type, twice (player, order)
  const SCORE_DATUM_SIZE = 48;
  const OVERALL_RANKING_DATA_SIZE = 2600;
  const stringBytes = ['a', 'b', '', 'c', '', '', ''].reduce((sum, s) => sum + s.length + 1, 0); // login,name,orderName,city,state,country,quote
  const expected = FIXED_HEAD_SIZE + SCORE_DATUM_COUNT * SCORE_DATUM_SIZE + OVERALL_RANKING_DATA_SIZE + stringBytes;
  assert.equal(encodePlayerInfoData(data).length, expected);
});

test('player_info_packet: the Stats-button reply round trips every field, including all 16 per-game-type buckets for both the player and their order', () => {
  const score = (seed: number) => ({
    gamesPlayed: seed,
    wins: seed,
    losses: seed,
    ties: seed,
    damageInflicted: seed * 100,
    damageReceived: seed * 50,
    unitsKilled: 0, // not on the wire
    unitsLost: 0,
    disconnects: seed,
    points: seed,
    rank: seed,
    highestPoints: seed,
    highestRank: seed,
    numericalRank: seed,
  });
  const data = {
    isAdmin: true,
    isBungieEmployee: false,
    orderIndex: 1,
    orderName: 'Order of X',
    iconIndex: 3,
    // struct rgb_color fields are unsigned words (regression - a real account's persisted
    // color routinely exceeds 32767, e.g. 0xd554/54612; see writeRgbColor's doc comment)
    primaryColor: { red: 54612, green: 2, blue: 3, flags: 0 },
    secondaryColor: { red: 4, green: 5, blue: 65535, flags: 0 },
    login: 'alice',
    name: 'Alice',
    city: 'Chicago',
    state: 'IL',
    country: 'USA',
    quote: 'a quote',
    unrankedScore: score(1),
    rankedScore: score(2),
    rankedScoresByGameType: Array.from({ length: 16 }, (_, i) => score(10 + i)),
    orderUnrankedScore: score(3),
    orderRankedScore: score(4),
    orderRankedScoresByGameType: Array.from({ length: 16 }, (_, i) => score(30 + i)),
    // above the signed int16 range, to catch a totalRankedPlayers/totalRankedOrders regression
    // narrowed to 16 bits ()
    totalRankedPlayers: 40000,
    totalRankedOrders: 40001,
    // GameRankData.{average,best} are `unsigned long` on the wire (writeUInt32/readUInt32) -
    // exercise a value above the signed int16 range for the same reason as totalRankedPlayers
    // above.
    rankedGameData: testGameRankData(40002),
    rankedGameDataByGameType: Array.from({ length: 16 }, (_, i) => testGameRankData(50000 + i)),
    orderRankedGameData: testGameRankData(40003),
    orderRankedGameDataByGameType: Array.from({ length: 16 }, (_, i) => testGameRankData(60000 + i)),
  };
  assert.deepEqual(decodePlayerInfoData(encodePlayerInfoData(data)), data);
});

test('player_info_packet: the zeroed overall_rank_data block does not corrupt the trailing strings', () => {
  const zeroScore = { gamesPlayed: 0, wins: 0, losses: 0, ties: 0, damageInflicted: 0, damageReceived: 0, unitsKilled: 0, unitsLost: 0, disconnects: 0, points: 0, rank: 0, highestPoints: 0, highestRank: 0, numericalRank: 0 };
  const data = {
    isAdmin: false,
    isBungieEmployee: false,
    orderIndex: 0,
    orderName: '',
    iconIndex: 0,
    primaryColor: { red: 0, green: 0, blue: 0, flags: 0 },
    secondaryColor: { red: 0, green: 0, blue: 0, flags: 0 },
    login: 'gizmo',
    name: 'Gizmo',
    city: '',
    state: '',
    country: '',
    quote: '',
    unrankedScore: zeroScore,
    rankedScore: zeroScore,
    rankedScoresByGameType: Array.from({ length: 16 }, () => zeroScore),
    orderUnrankedScore: zeroScore,
    orderRankedScore: zeroScore,
    orderRankedScoresByGameType: Array.from({ length: 16 }, () => zeroScore),
    totalRankedPlayers: 0,
    totalRankedOrders: 0,
    rankedGameData: zeroGameRankData,
    rankedGameDataByGameType: Array.from({ length: 16 }, () => zeroGameRankData),
    orderRankedGameData: zeroGameRankData,
    orderRankedGameDataByGameType: Array.from({ length: 16 }, () => zeroGameRankData),
  };
  const decoded = decodePlayerInfoData(encodePlayerInfoData(data));
  assert.equal(decoded.login, 'gizmo');
  assert.equal(decoded.name, 'Gizmo');
});

test('game_search_query_packet: every filter plus both name strings round trip', () => {
  const data = {
    gameType: 1,
    gameScoring: 7,
    veterans: GsTriState.Required,
    unitTrading: GsTriState.Despised,
    teams: GsTriState.DontCare,
    alliances: GsTriState.Required,
    enemyVisibility: GsTriState.Despised,
    gameName: 'rock',
    mapName: 'Gonen\xd5s Bridge', // Mac Roman curly apostrophe byte - latin1, not ascii
  };
  assert.deepEqual(decodeGameSearchQueryData(encodeGameSearchQueryData(data)), data);
});

test('game_search_query_packet: wire layout is struct game_search_query_packet - eight shorts (veterans BEFORE unit_trading), then two NUL-terminated strings', () => {
  const body = encodeGameSearchQueryData({
    gameType: 0x0101,
    gameScoring: NONE_SHORT,
    veterans: GsTriState.Despised,
    unitTrading: GsTriState.Required,
    teams: GsTriState.DontCare,
    alliances: GsTriState.Despised,
    enemyVisibility: GsTriState.Required,
    gameName: 'ab',
    mapName: 'c',
  });
  assert.equal(body.length, GAME_SEARCH_QUERY_HEADER_SIZE + 'ab\0c\0'.length);
  assert.deepEqual(
    [0, 2, 4, 6, 8, 10, 12, 14].map((offset) => body.readInt16BE(offset)),
    [0x0101, -1, GsTriState.Despised, GsTriState.Required, GsTriState.DontCare, GsTriState.Despised, GsTriState.Required, 0],
  );
  assert.equal(body.subarray(GAME_SEARCH_QUERY_HEADER_SIZE).toString('latin1'), 'ab\0c\0');
});

test('game_search_query_packet: tri-state values are the original\'s own numbering (0=required, 1=despised, 2=dontcare) - a real client sends these raw', () => {
  assert.equal(GsTriState.Required, 0);
  assert.equal(GsTriState.Despised, 1);
  assert.equal(GsTriState.DontCare, 2);
});

test('game_search_query_packet: a body that ends right after the fixed header decodes as empty name/map (no substring filter)', () => {
  const decoded = decodeGameSearchQueryData(Buffer.alloc(GAME_SEARCH_QUERY_HEADER_SIZE));
  assert.equal(decoded.gameName, '');
  assert.equal(decoded.mapName, '');
});

test('game description: game name and map name are read right after the 568-byte metaserver_game_description header (room_new/games.h\'s GET_GAME_NAME/GET_GAME_MAP)', () => {
  const blob = Buffer.alloc(METASERVER_GAME_DESCRIPTION_SIZE + 64);
  blob.writeInt16BE(4, 0); // parameters.type
  blob.writeInt16BE(9, 2); // parameters.scoring
  blob.writeUInt32BE(0x6030, 4); // parameters.option_flags
  blob.write('My Game\0The Barrier\0trailing bytes', METASERVER_GAME_DESCRIPTION_SIZE, 'latin1');
  assert.deepEqual(decodeGameDescription(blob), { gameType: 4, scoring: 9, optionFlags: 0x6030, gameName: 'My Game', mapName: 'The Barrier' });
});

test('game description: encode/decode round trip, including option_flags with the top bit set (unsigned long)', () => {
  const description = { gameType: 2, scoring: 14, optionFlags: 0xffffffff, gameName: 'Caf\xe9', mapName: 'Shiver' };
  const blob = encodeGameDescription(description);
  assert.equal(blob.length, METASERVER_GAME_DESCRIPTION_SIZE + 'Caf\xe9\0Shiver\0'.length);
  assert.deepEqual(decodeGameDescription(blob), description);
});

test('game description: a blob too short for the fixed header (or with nothing after it) decodes as zero fields and empty names, never throws', () => {
  const empty = { gameType: 0, scoring: 0, optionFlags: 0, gameName: '', mapName: '' };
  assert.deepEqual(decodeGameDescription(Buffer.alloc(0)), empty);
  assert.deepEqual(decodeGameDescription(Buffer.from('opaque game data')), empty);
  assert.deepEqual(decodeGameDescription(Buffer.alloc(METASERVER_GAME_DESCRIPTION_SIZE, 0xff)), empty);
});

test('game description: a missing map-name terminator reads to the end of the blob', () => {
  const blob = Buffer.concat([Buffer.alloc(METASERVER_GAME_DESCRIPTION_SIZE), Buffer.from('Name\0Map', 'latin1')]);
  assert.equal(decodeGameDescription(blob).mapName, 'Map');
});

test('game_list_packet: verb + entry round trip, including a non-empty opaque gameData blob', () => {
  const game = { gameId: 1, host: 0x7f000001, port: 6500, version: 1, secondsRemaining: -1, creatingPlayerId: 2, gameData: Buffer.from('opaque game data') };
  const data = [{ verb: ListVerb.Add, game }];
  assert.deepEqual(decodeGameListData(encodeGameListData(data)), data);
});

test('game_list_packet: a single packet can batch multiple entries back to back, no count field (matches synchronize_game_list())', () => {
  const gameA = { gameId: 1, host: 0x7f000001, port: 6500, version: 1, secondsRemaining: -1, creatingPlayerId: 2, gameData: Buffer.alloc(0) };
  const gameB = { gameId: 2, host: 0x7f000001, port: 6501, version: 1, secondsRemaining: 30, creatingPlayerId: 3, gameData: Buffer.from('data') };
  const data = [
    { verb: ListVerb.Add, game: gameA },
    { verb: ListVerb.Change, game: gameB },
  ];
  assert.deepEqual(decodeGameListData(encodeGameListData(data)), data);
});

test('game_list_packet: host survives addresses at or above 128.0.0.0 (regression class - ipv4ToInt() is unsigned, overflows a signed int32)', () => {
  const game = { gameId: 1, host: 0xc0a8010a, port: 6500, version: 1, secondsRemaining: -1, creatingPlayerId: 2, gameData: Buffer.alloc(0) }; // 192.168.1.10
  const data = [{ verb: ListVerb.Add, game }];
  assert.deepEqual(decodeGameListData(encodeGameListData(data)), data);
});

test('game_list_packet: port survives values above the signed int16 range (regression - aux_data.port is a client-chosen TCP port, unsigned 0-65535)', () => {
  const game = { gameId: 1, host: 0x7f000001, port: 54321, version: 1, secondsRemaining: -1, creatingPlayerId: 2, gameData: Buffer.alloc(0) };
  const data = [{ verb: ListVerb.Add, game }];
  assert.deepEqual(decodeGameListData(encodeGameListData(data)), data);
});

// _buddy_list_packet / _order_list_packet / _player_search_list_packet all share the exact
// same wire shape (see encodePlayerQueryResultListData's doc comment) - one round-trip test
// per outer packet type is enough to prove each encode/decode pairing wires up correctly.
const queryResultEntries = [
  {
    playerId: 5,
    login: 'gizmo',
    name: 'Gizmo',
    teamName: 'Reds',
    iconIndex: 3,
    primaryColor: { red: 0xffff, green: 0x1234, blue: 0x8000, flags: 0 },
    secondaryColor: { red: 1, green: 2, blue: 3, flags: 0 },
    buildVersion: 2141,
    orderIndex: 2,
    caste: Caste.CrossedSwords,
    ranking: 40000,
    roomId: 7,
  },
  {
    playerId: 6,
    login: 'offline-pal',
    name: 'Offline Pal',
    teamName: '',
    iconIndex: 0,
    primaryColor: { red: 0, green: 0, blue: 0, flags: 0 },
    secondaryColor: { red: 0, green: 0, blue: 0, flags: 0 },
    buildVersion: 0,
    orderIndex: 0,
    caste: Caste.Dagger,
    ranking: 0,
    roomId: 0,
  },
];

/** Test/reference-client counterpart to extractScreenName, reading the SECOND trailing
 * NUL-terminated string (team_name) after the first (name) - make_packed_player_data always
 * writes both. */
function extractTeamName(playerData: Buffer): string {
  const nameEnd = playerData.indexOf(0, MYTH_METASERVER_PLAYER_DATA_HEADER_SIZE);
  const teamNameEnd = playerData.indexOf(0, nameEnd + 1);
  return playerData.toString('latin1', nameEnd + 1, teamNameEnd === -1 ? playerData.length : teamNameEnd);
}

test('buddy_list_packet: room_id + player aux data round trip, including an offline (room_id=0) entry', () => {
  const decoded = decodeBuddyListData(encodeBuddyListData(queryResultEntries));
  assert.equal(decoded.length, 2);
  assert.equal(decoded[0]!.roomId, 7);
  assert.equal(decoded[0]!.order, 2);
  assert.equal(extractScreenName(decoded[0]!.playerData), 'Gizmo');
  assert.equal(decoded[1]!.roomId, 0);
});

test('buddy_list_packet: playerData carries team_name as a SECOND NUL-terminated string after name (regression - make_packed_player_data always writes both; this port used to send name only)', () => {
  const decoded = decodeBuddyListData(encodeBuddyListData(queryResultEntries));
  assert.equal(extractTeamName(decoded[0]!.playerData), 'Reds');
  assert.equal(extractTeamName(decoded[1]!.playerData), ''); // empty team_name still writes its own NUL, matching make_packed_player_data
});

test('buddy_list_packet: each entry is packed like make_packed_player_data - real appearance header, caste_bitmap_index/order icon bytes, and aux caste/ranking (regression - this port sent an all-zero header, caste -1 and ranking 0)', () => {
  const decoded = decodeBuddyListData(encodeBuddyListData(queryResultEntries));
  const entry = decoded[0]!;
  assert.equal(entry.caste, Caste.CrossedSwords);
  assert.equal(entry.ranking, 40000);
  assert.deepEqual(decodeMythPlayerAppearance(entry.playerData), {
    iconIndex: 3,
    primaryColor: { red: 0xffff, green: 0x1234, blue: 0x8000, flags: 0 },
    secondaryColor: { red: 1, green: 2, blue: 3, flags: 0 },
    buildVersion: 2141,
    name: 'Gizmo',
    teamName: 'Reds',
  });
  assert.equal(entry.playerData.length, MYTH_METASERVER_PLAYER_DATA_HEADER_SIZE + 'Gizmo\0Reds\0'.length);
  assert.equal(entry.playerData[1], Caste.CrossedSwords); // caste_bitmap_index
  assert.equal(entry.playerData[20], 2); // order icon index
  assert.equal(entry.playerData[21], 0); // the byte make_packed_player_data skips after it
});

test('order_list_packet: same wire shape as buddy_list_packet, reused for order-query results', () => {
  const decoded = decodeOrderListData(encodeOrderListData(queryResultEntries));
  assert.equal(decoded.length, 2);
  assert.equal(extractScreenName(decoded[0]!.playerData), 'Gizmo');
});

test('player_search_list_packet: same wire shape as buddy_list_packet, reused for search-query results', () => {
  const decoded = decodePlayerSearchListData(encodePlayerSearchListData(queryResultEntries));
  assert.equal(decoded.length, 2);
  assert.equal(extractScreenName(decoded[0]!.playerData), 'Gizmo');
});

test('player_search_query_packet: a single NUL-terminated search string round trips (build_player_search_query_packet\'s only field)', () => {
  assert.equal(decodePlayerSearchQueryData(encodePlayerSearchQueryData('ali')), 'ali');
  assert.equal(decodePlayerSearchQueryData(encodePlayerSearchQueryData('')), '');
});

test('update_buddy_packet: buddyId + add round trip, including the add=false (remove) case', () => {
  assert.deepEqual(decodeUpdateBuddyData(encodeUpdateBuddyData({ buddyId: 42, add: true })), { buddyId: 42, add: true });
  assert.deepEqual(decodeUpdateBuddyData(encodeUpdateBuddyData({ buddyId: 42, add: false })), { buddyId: 42, add: false });
});

test('update_player_buddy_list_packet: a partial buddy list round trips, with unused slots dropped rather than surfaced as zero entries', () => {
  const buddies = [
    { playerId: 5, status: BuddyStatus.Active },
    { playerId: 6, status: BuddyStatus.Unacknowledged },
    { playerId: 7, status: BuddyStatus.Offline },
  ];
  const encoded = encodeUpdatePlayerBuddyListData(buddies);
  // Fixed-size wire format: MAXIMUM_BUDDIES (16) entries * 8 bytes each, always.
  assert.equal(encoded.length, 16 * 8);
  assert.deepEqual(decodeUpdatePlayerBuddyListData(encoded), buddies);
});

test('update_player_buddy_list_packet: empty buddy list round trips to zero entries', () => {
  assert.deepEqual(decodeUpdatePlayerBuddyListData(encodeUpdatePlayerBuddyListData([])), []);
});

test('update_order_member_list_packet: a variable-length member roster (with online flags) round trips, count-prefixed rather than fixed-size', () => {
  const members = [
    { playerId: 5, online: true },
    { playerId: 6, online: false },
    { playerId: 7, online: true },
  ];
  const encoded = encodeOrderMemberListData(members);
  // long member_count (4) + member_count * struct order_member (4-byte player_id + 4-byte
  // boolean online = 8 bytes each) - unlike the buddy list above, no padding to a max size.
  assert.equal(encoded.length, 4 + 3 * 8);
  assert.deepEqual(decodeOrderMemberListData(encoded), members);
});

test('update_order_member_list_packet: empty order roster round trips', () => {
  assert.deepEqual(decodeOrderMemberListData(encodeOrderMemberListData([])), []);
});

test('stampDirectedDataSender replaces only the chat player_id (offset 8 + 16), even above the signed int32 range', () => {
  const chat = { playerId: 7, playerName: 'n', message: 'm', color: { red: 1, green: 2, blue: 3, flags: 4 }, flags: 1, selectedPlayerId: 9 };
  const body = encodeDirectedMessageData({ ...chat, targetPlayerId: 9, localEcho: true });
  const stamped = stampDirectedDataSender(body, 0x80000001);
  assert.equal(stamped.readUInt32BE(24), 0x80000001);
  assert.deepEqual(Buffer.concat([stamped.subarray(0, 24), stamped.subarray(28)]), Buffer.concat([body.subarray(0, 24), body.subarray(28)]));
  assert.equal(body.readInt32BE(24), 7, 'the input buffer is not modified');
});

test('clearDirectedDataEcho zeroes only the echo boolean', () => {
  const chat = { playerId: 7, playerName: 'n', message: 'm', color: { red: 1, green: 2, blue: 3, flags: 4 }, flags: 1, selectedPlayerId: 9 };
  const body = encodeDirectedMessageData({ ...chat, targetPlayerId: 9, localEcho: true });
  const echo = decodeDirectedMessageData(clearDirectedDataEcho(body));
  assert.deepEqual(echo, { ...chat, targetPlayerId: 9, localEcho: false });
});

test('decodeMythPlayerPrimaryColor reads primary_color (flags included) at offset 4, or zeros for a short blob', () => {
  const blob = Buffer.alloc(40);
  blob.writeUInt16BE(0xfedc, 4);
  blob.writeUInt16BE(0x8001, 6);
  blob.writeUInt16BE(0x0102, 8);
  blob.writeUInt16BE(0xffff, 10);
  assert.deepEqual(decodeMythPlayerPrimaryColor(blob), { red: 0xfedc, green: 0x8001, blue: 0x0102, flags: 0xffff });
  assert.deepEqual(decodeMythPlayerPrimaryColor(Buffer.alloc(11)), { red: 0, green: 0, blue: 0, flags: 0 });
});

test('myth_metaserver_player_data: rgb_color flags round trip at offsets 10 and 18, above the signed int16 range', () => {
  const appearance = {
    iconIndex: 2,
    primaryColor: { red: 1, green: 2, blue: 3, flags: 0xabcd },
    secondaryColor: { red: 4, green: 5, blue: 6, flags: 0xffff },
    name: 'n',
    teamName: 't',
    buildVersion: 1140,
  };
  const blob = encodeMythPlayerAppearance(appearance);
  assert.equal(blob.readUInt16BE(10), 0xabcd);
  assert.equal(blob.readUInt16BE(18), 0xffff);
  assert.deepEqual(decodeMythPlayerAppearance(blob), appearance);
});

// ---------------------------------------------------------------------------------------
// _game_player_team_list_packet (123) - not in rev74,
// ---------------------------------------------------------------------------------------

test('game_player_team_list_packet: decodes the bytes real Myth II 1.8.5 clients sent', () => {
  // The host (game id -1) and a joiner (game id 1) of the same game: player 2 on team 4,
  // player 1 on team 10.
  const host = Buffer.from('ffffffff' + '00000002' + '00000002' + '0004' + '0000' + '00000001' + '000a' + '0000', 'hex');
  const joiner = Buffer.from('00000001' + '00000002' + '00000002' + '0004' + '0000' + '00000001' + '000a' + '0000', 'hex');
  const players = [
    { playerId: 2, teamIndex: 4 },
    { playerId: 1, teamIndex: 10 },
  ];
  assert.deepEqual(decodeGamePlayerTeamListData(host), { gameId: -1, players });
  assert.deepEqual(decodeGamePlayerTeamListData(joiner), { gameId: 1, players });
  assert.deepEqual(encodeGamePlayerTeamListData({ gameId: -1, players }), host);
});

test('game_player_team_list_packet: player ids survive values above the signed int16 and int32 range', () => {
  const data = { gameId: 7, players: [{ playerId: 40000, teamIndex: 0 }, { playerId: 0x80000001, teamIndex: 15 }] };
  assert.deepEqual(decodeGamePlayerTeamListData(encodeGamePlayerTeamListData(data)), data);
});

test('game_player_team_list_packet: a count larger than the body (or than 16 players) is cut to what fits', () => {
  const body = encodeGamePlayerTeamListData({ gameId: 1, players: [{ playerId: 5, teamIndex: 1 }] });
  body.writeInt32BE(1000, 4);
  assert.deepEqual(decodeGamePlayerTeamListData(body).players, [{ playerId: 5, teamIndex: 1 }]);
  const many = encodeGamePlayerTeamListData({ gameId: 1, players: Array.from({ length: 20 }, (_, i) => ({ playerId: i + 1, teamIndex: i })) });
  assert.equal(decodeGamePlayerTeamListData(many).players.length, 16);
  assert.deepEqual(decodeGamePlayerTeamListData(Buffer.from('0000000100000003', 'hex')).players, []);
});

test("decodeGameMaximumPlayers reads the map's player limit from the header, and nothing from a blob without one", () => {
  const blob = encodeGameDescription({ gameType: 1, scoring: 2, optionFlags: 0, gameName: 'g', mapName: 'm' });
  assert.equal(decodeGameMaximumPlayers(blob), undefined); // a test client's blob leaves it zero
  blob.writeInt16BE(16, 0x12);
  assert.equal(decodeGameMaximumPlayers(blob), 16);
  blob.writeInt16BE(2, 0x12);
  assert.equal(decodeGameMaximumPlayers(blob), 2);
  assert.equal(decodeGameMaximumPlayers(Buffer.from('opaque game data')), undefined);
});

test("decodeGameMaximumTeams reads the team limit, and nothing while teams are off (-1) or without a header", () => {
  const blob = encodeGameDescription({ gameType: 1, scoring: 2, optionFlags: 0, gameName: 'g', mapName: 'm' });
  blob.writeInt16BE(-1, 0x16);
  assert.equal(decodeGameMaximumTeams(blob), undefined);
  blob.writeInt16BE(2, 0x16);
  assert.equal(decodeGameMaximumTeams(blob), 2);
  assert.equal(decodeGameMaximumTeams(Buffer.from('opaque game data')), undefined);
});
