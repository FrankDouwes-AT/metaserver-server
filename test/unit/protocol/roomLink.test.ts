/**
 * The room-link (userd<->roomd) protocol Numeric type ids are
 * this port's own (internal-only protocol), but the header and body encodings must still
 * round-trip exactly and stay within the 4-byte header's actual wire limits.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  decodeRsAnnounceData,
  decodeRsKickPlayerData,
  encodeRsKickPlayerData,
  encodeRsAnnounceData,
  decodeRsClientRankingData,
  encodeRsClientRankingData,
  buildRoomLinkPacket,
  decodeRoomLinkHeader,
  decodeRsGlobalMessageData,
  decodeRsLoginData,
  decodeRsLoginFailureData,
  decodeRsLoginSuccessfulData,
  decodeRsMotdChangedData,
  decodeRsMinimumVersionsChangedData,
  decodeRsPlayerEnterRoomData,
  decodeRsPlayerInfoReplyData,
  decodeRsPlayerInfoRequestData,
  decodeRsPlayerLeaveRoomData,
  decodeRsPlayerQueryData,
  decodeRsPlayerQueryResponseData,
  decodeRsPlayerRoomListData,
  decodeRsRequestAnnounceData,
  decodeRsRoomMutedChangedData,
  decodeRsScoreGameData,
  decodeRsUpdateBuddyData,
  decodeRsUpdateBuddyResponseData,
  decodeRsUpdateOrderStatusData,
  decodeRsUpdatePlayerInformationData,
  decodeRsUpdateRoomDataData,
  encodeRsGlobalMessageData,
  encodeRsLoginData,
  encodeRsLoginFailureData,
  encodeRsLoginSuccessfulData,
  encodeRsMotdChangedData,
  encodeRsMinimumVersionsChangedData,
  encodeRsPlayerEnterRoomData,
  encodeRsPlayerInfoReplyData,
  encodeRsPlayerInfoRequestData,
  encodeRsPlayerLeaveRoomData,
  encodeRsPlayerQueryData,
  encodeRsPlayerQueryResponseData,
  encodeRsPlayerRoomListData,
  encodeRsRequestAnnounceData,
  encodeRsRoomMutedChangedData,
  encodeRsScoreGameData,
  encodeRsUpdateBuddyData,
  encodeRsUpdateBuddyResponseData,
  encodeRsUpdateOrderStatusData,
  encodeRsUpdatePlayerInformationData,
  encodeRsUpdateRoomDataData,
} from '../../../src/protocol/roomLink/packets';
import { BuddyStatus, GameClassification, PlayerQueryType, RoomLinkPacketType, RoomType } from '../../../src/types';
import { standingsOf } from '../../helpers/standings';
import { GAME_NAMES } from '../../../src/protocol/constants';

test('room-link header: 4 bytes, length is header-inclusive', () => {
  const packet = buildRoomLinkPacket(RoomLinkPacketType.RsPing);
  assert.equal(packet.length, 4);
  const header = decodeRoomLinkHeader(packet);
  assert.equal(header.type, RoomLinkPacketType.RsPing);
  assert.equal(header.length, 4);
});

test('rs_login_packet: port survives values above the signed int16 range (regression - the actual crash this suite caught)', () => {
  const data = { port: 54321, identifier: 3, password: 'login' };
  assert.deepEqual(decodeRsLoginData(encodeRsLoginData(data)), data);
});

test('rs_login_successful_packet / rs_login_failure_packet round trip', () => {
  const success = { identifier: 1, rankedRoom: true, tournamentRoom: 0, motd: 'welcome', muted: true, minimumVersions: { MYTH1: 0, MYTH2: 2185, MYTH3: 7 } };
  assert.deepEqual(decodeRsLoginSuccessfulData(encodeRsLoginSuccessfulData(success)), success);
  assert.deepEqual(decodeRsLoginFailureData(encodeRsLoginFailureData({ errorCode: 2 })), { errorCode: 2 });
});

test('rs_login_successful_packet: tournament_room is sent as the rooms.lst value, not a 0/1 flag', () => {
  for (const tournamentRoom of [1, 6, 7, 32767]) {
    const success = { identifier: 1, rankedRoom: false, tournamentRoom, motd: '', muted: false, minimumVersions: { MYTH1: 0, MYTH2: 0, MYTH3: 0 } };
    assert.deepEqual(decodeRsLoginSuccessfulData(encodeRsLoginSuccessfulData(success)), success);
  }
});

test('the minimum versions (rs_login_successful_packet, RsMinimumVersionsChanged) survive values above the signed int16 and uint16 ranges', () => {
  const minimumVersions = { MYTH1: 32768, MYTH2: 70000, MYTH3: 0x7fffffff };
  const success = { identifier: 1, rankedRoom: false, tournamentRoom: 0, motd: 'm', muted: false, minimumVersions };
  assert.deepEqual(decodeRsLoginSuccessfulData(encodeRsLoginSuccessfulData(success)).minimumVersions, minimumVersions);
  assert.deepEqual(decodeRsMinimumVersionsChangedData(encodeRsMinimumVersionsChangedData({ minimumVersions })), { minimumVersions });
});

test('rs_update_room_data_packet round trip', () => {
  assert.deepEqual(decodeRsUpdateRoomDataData(encodeRsUpdateRoomDataData({ playerCount: 12, gameCount: 3 })), {
    playerCount: 12,
    gameCount: 3,
  });
});

test('rs_player_enter_room_packet / rs_player_leave_room_packet round trip', () => {
  assert.deepEqual(decodeRsPlayerEnterRoomData(encodeRsPlayerEnterRoomData({ playerId: 5, roomId: 2 })), { playerId: 5, roomId: 2 });
  assert.deepEqual(decodeRsPlayerLeaveRoomData(encodeRsPlayerLeaveRoomData({ playerId: 5, roomId: 2 })), { playerId: 5, roomId: 2 });
});

test('rs_update_buddy_packet round trip, including the add=false case', () => {
  assert.deepEqual(decodeRsUpdateBuddyData(encodeRsUpdateBuddyData({ playerId: 1, buddyId: 2, add: true })), {
    playerId: 1,
    buddyId: 2,
    add: true,
  });
  assert.deepEqual(decodeRsUpdateBuddyData(encodeRsUpdateBuddyData({ playerId: 1, buddyId: 2, add: false })), {
    playerId: 1,
    buddyId: 2,
    add: false,
  });
});

test('rs_update_buddy_response_packet: buddy list of varying size and every status round trips', () => {
  const data = {
    playerId: 1,
    buddies: [
      { playerId: 2, status: BuddyStatus.Active },
      { playerId: 3, status: BuddyStatus.Unacknowledged },
      { playerId: 4, status: BuddyStatus.Offline },
    ],
  };
  assert.deepEqual(decodeRsUpdateBuddyResponseData(encodeRsUpdateBuddyResponseData(data)), data);
});

test('rs_update_buddy_response_packet: empty buddy list round trip', () => {
  assert.deepEqual(decodeRsUpdateBuddyResponseData(encodeRsUpdateBuddyResponseData({ playerId: 1, buddies: [] })), {
    playerId: 1,
    buddies: [],
  });
});

test('rs_player_query_packet: each query type carries only its own relevant fields', () => {
  const buddy = { playerId: 1, game: 'MYTH2' as const, queryType: PlayerQueryType.Buddy, buddyIds: [2, 3], orderId: 0, searchString: '' };
  const decodedBuddy = decodeRsPlayerQueryData(encodeRsPlayerQueryData(buddy));
  assert.equal(decodedBuddy.queryType, PlayerQueryType.Buddy);
  assert.deepEqual(decodedBuddy.buddyIds, [2, 3]);

  const order = { playerId: 1, game: 'MYTH2' as const, queryType: PlayerQueryType.Order, buddyIds: [], orderId: 5, searchString: '' };
  const decodedOrder = decodeRsPlayerQueryData(encodeRsPlayerQueryData(order));
  assert.equal(decodedOrder.queryType, PlayerQueryType.Order);
  assert.equal(decodedOrder.orderId, 5);

  const search = { playerId: 1, game: 'MYTH2' as const, queryType: PlayerQueryType.Search, buddyIds: [], orderId: 0, searchString: 'ali' };
  const decodedSearch = decodeRsPlayerQueryData(encodeRsPlayerQueryData(search));
  assert.equal(decodedSearch.queryType, PlayerQueryType.Search);
  assert.equal(decodedSearch.searchString, 'ali');
});

test('rs_player_query_packet: userd cuts the search string to MAXIMUM_LOGIN_LENGTH', () => {
  const search = { playerId: 1, game: 'MYTH2' as const, queryType: PlayerQueryType.Search, buddyIds: [], orderId: 0, searchString: 'abcdefghijklmnopqrst' };
  assert.equal(decodeRsPlayerQueryData(encodeRsPlayerQueryData(search)).searchString, 'abcdefghijklmno');
});

test('rs_player_query_response_packet: result list round trip, including appearance, caste and ranking', () => {
  const data = {
    playerId: 1,
    queryType: PlayerQueryType.Search,
    results: [
      {
        playerId: 2,
        login: 'alice',
        name: 'Alice',
        teamName: 'Reds',
        iconIndex: 3,
        primaryColor: { red: 10, green: 20, blue: 30, flags: 0 },
        secondaryColor: { red: 40, green: 50, blue: 60, flags: 0 },
        buildVersion: 2141,
        orderIndex: 0,
        caste: 4,
        ranking: 12,
        roomId: 4,
      },
      {
        playerId: 3,
        login: 'bob',
        name: 'Bob',
        teamName: '',
        iconIndex: 0,
        primaryColor: { red: 0, green: 0, blue: 0, flags: 0 },
        secondaryColor: { red: 0, green: 0, blue: 0, flags: 0 },
        buildVersion: 0,
        orderIndex: 1,
        caste: 0,
        ranking: 0,
        roomId: 0,
      },
    ],
  };
  assert.deepEqual(decodeRsPlayerQueryResponseData(encodeRsPlayerQueryResponseData(data)), data);
});

test('rs_player_query_response_packet: colors, build version and ranking survive values above the signed int16 range', () => {
  const data = {
    playerId: 1,
    queryType: PlayerQueryType.Buddy,
    results: [
      {
        playerId: 2,
        login: 'alice',
        name: 'Alice',
        teamName: 'Reds',
        iconIndex: 3,
        primaryColor: { red: 0xffff, green: 0x8000, blue: 0xfffe, flags: 0 },
        secondaryColor: { red: 0x9000, green: 1, blue: 0xffff, flags: 0 },
        buildVersion: 0xffff,
        orderIndex: 7,
        caste: 16,
        ranking: 40000,
        roomId: 2,
      },
    ],
  };
  assert.deepEqual(decodeRsPlayerQueryResponseData(encodeRsPlayerQueryResponseData(data)), data);
});

function testScoreDatum(seed: number): {
  gamesPlayed: number;
  wins: number;
  losses: number;
  ties: number;
  damageInflicted: number;
  damageReceived: number;
  unitsKilled: number;
  unitsLost: number;
  disconnects: number;
  points: number;
  rank: number;
  highestPoints: number;
  highestRank: number;
  numericalRank: number;
} {
  return {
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
  };
}

function testGameRankData(seed: number): {
  topRankedPlayer: string;
  points: { average: number; best: number };
  gamesPlayed: { average: number; best: number };
  wins: { average: number; best: number };
  damageInflicted: { average: number; best: number };
  damageReceived: { average: number; best: number };
} {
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

function testPlayerInfoReply() {
  return {
    playerId: 5, // the requester, not the looked-up player - see RsPlayerInfoReplyData's doc comment
    login: 'alice',
    name: 'Alice',
    isAdmin: true,
    isBungieEmployee: false,
    orderIndex: 1,
    orderName: 'Order of X',
    iconIndex: 3,
    // struct rgb_color fields are unsigned words (regression - a real account's persisted
    // color routinely exceeds 32767, e.g. 0xd554/54612; see roomProtocol.ts's writeRgbColor
    // doc comment - this is a second, separate encoder for the same data)
    // flags too: the original copies the whole struct (G35)
    primaryColor: { red: 54612, green: 2, blue: 3, flags: 0xabcd },
    secondaryColor: { red: 4, green: 5, blue: 65535, flags: 0xffff },
    city: 'Chicago',
    state: 'IL',
    country: 'USA',
    quote: 'a quote',
    unrankedScore: testScoreDatum(1),
    rankedScore: testScoreDatum(2),
    rankedScoresByGameType: Array.from({ length: 16 }, (_, i) => testScoreDatum(10 + i)),
    orderUnrankedScore: testScoreDatum(3),
    orderRankedScore: testScoreDatum(4),
    orderRankedScoresByGameType: Array.from({ length: 16 }, (_, i) => testScoreDatum(30 + i)),
    totalRankedPlayers: 10,
    totalRankedOrders: 2,
    rankedGameData: testGameRankData(1),
    rankedGameDataByGameType: Array.from({ length: 16 }, (_, i) => testGameRankData(10 + i)),
    orderRankedGameData: testGameRankData(2),
    orderRankedGameDataByGameType: Array.from({ length: 16 }, (_, i) => testGameRankData(30 + i)),
    buddies: [
      { playerId: 6, status: BuddyStatus.Active },
      { playerId: 7, status: BuddyStatus.Unacknowledged },
    ],
  };
}

test('rs_player_info_request_packet / rs_player_info_reply_packet round trip', () => {
  const retired = encodeRsPlayerInfoRequestData({ requesterId: 5, requestedPlayerId: 9, game: 'MYTH2' });
  retired.writeInt16BE(3, retired.length - 2); // the retired fourth game's index
  assert.equal(decodeRsPlayerInfoRequestData(retired).game, 'MYTH2');
  const request = { requesterId: 5, requestedPlayerId: 9, game: 'MYTH2' as const };
  assert.deepEqual(decodeRsPlayerInfoRequestData(encodeRsPlayerInfoRequestData(request)), request);

  const reply = testPlayerInfoReply();
  assert.deepEqual(decodeRsPlayerInfoReplyData(encodeRsPlayerInfoReplyData(reply)), reply);
});

test('rs_player_info_reply_packet: negative leaderboard points wrap like the original\'s unsigned long instead of throwing (regression - a pool where every ranked player has lost more than won crashed userd)', () => {
  const reply = testPlayerInfoReply();
  reply.rankedGameData.points = { average: -1, best: -3 };
  const decoded = decodeRsPlayerInfoReplyData(encodeRsPlayerInfoReplyData(reply));
  assert.deepEqual(decoded.rankedGameData.points, { average: 0xffffffff, best: 0xfffffffd });
});

test('rs_global_message_packet round trip', () => {
  assert.deepEqual(decodeRsGlobalMessageData(encodeRsGlobalMessageData({ playerId: 1, message: 'hi' })), {
    playerId: 1,
    message: 'hi',
  });
});

test('rs_motd_changed_packet round trip', () => {
  assert.deepEqual(decodeRsMotdChangedData(encodeRsMotdChangedData({ motd: 'new motd' })), { motd: 'new motd' });
});

test('announce round trip (this port\'s own addition, no original packet)', () => {
  assert.deepEqual(decodeRsAnnounceData(encodeRsAnnounceData({ message: 'server restarting in 5 minutes' })), {
    message: 'server restarting in 5 minutes',
  });
});

test('rs_kick_player_packet round trip (this port\'s own addition, no original packet)', () => {
  assert.deepEqual(decodeRsKickPlayerData(encodeRsKickPlayerData({ playerId: 70_000, message: 'Your account has been locked.' })), {
    playerId: 70_000,
    message: 'Your account has been locked.',
  });
});

test('request announce round trip (the .announce command\'s request half, this port\'s own addition, no original packet)', () => {
  assert.deepEqual(decodeRsRequestAnnounceData(encodeRsRequestAnnounceData({ message: 'server restarting in 5 minutes' })), {
    message: 'server restarting in 5 minutes',
  });
});

test('rs_update_order_status_packet: routing player id + member roster (with online flags) round trip', () => {
  const data = {
    playerId: 7,
    members: [
      { playerId: 7, online: true },
      { playerId: 9, online: false },
    ],
  };
  assert.deepEqual(decodeRsUpdateOrderStatusData(encodeRsUpdateOrderStatusData(data)), data);
});

test('rs_update_order_status_packet: empty member list round trips', () => {
  const data = { playerId: 1, members: [] };
  assert.deepEqual(decodeRsUpdateOrderStatusData(encodeRsUpdateOrderStatusData(data)), data);
});

test('rs_score_game_packet: classification, roster and both raw reports round trip', () => {
  const players = [
    { playerId: 1, teamIndex: 0, pointsKilled: 10, pointsLost: 20 },
    { playerId: 2, teamIndex: 1, finished: false, timePlayed: 99 },
    { playerId: 0x40000001, teamIndex: 1, pointsKilled: 7, pointsLost: 8 },
  ];
  const data = {
    gameClassification: GameClassification.RankedNormal,
    rosterIds: [1, 2, 0x40000001],
    reports: [
      { reporterId: 1, standings: standingsOf([0, 1], players, { gameScoring: 5, reportingPlayerId: 1 }) },
      { reporterId: 2, standings: standingsOf([0, 1], players, { gameScoring: 5, reportingPlayerId: 2, gameEndedCode: 2 }) },
    ],
    game: 'MYTH3' as const,
    demo: true,
    mapName: 'Seven Gates',
    gameName: 'Test Game',
    filmFile: 'film.mythfilm',
  };
  assert.deepEqual(decodeRsScoreGameData(encodeRsScoreGameData(data)), data);
});

test('rs_score_game_packet: a body from an old-build room, without the trailing strings, decodes them as empty', () => {
  const data = { gameClassification: GameClassification.RankedNormal, game: 'MYTH2' as const, rosterIds: [1], reports: [], demo: false, mapName: '', gameName: '', filmFile: '' };
  const body = encodeRsScoreGameData(data);
  const old = body.subarray(0, body.length - 3); // the three empty C strings
  assert.deepEqual(decodeRsScoreGameData(old), data);
});

test('rs_score_game_packet: ids and damage survive values above the signed int16 range, and negative damage', () => {
  const data = {
    gameClassification: GameClassification.UnrankedNormal,
    rosterIds: [70000, 0xfffffffe],
    reports: [
      {
        reporterId: 70000,
        standings: standingsOf([0, 1], [
          { playerId: 70000, teamIndex: 0, pointsKilled: 40000, pointsLost: -5, timePlayed: 100000 },
          { playerId: 0xfffffffe, teamIndex: 1, pointsKilled: 70000 },
        ]),
      },
    ],
    game: 'MYTH3' as const,
    demo: false,
    mapName: '',
    gameName: '',
    filmFile: '',
  };
  assert.deepEqual(decodeRsScoreGameData(encodeRsScoreGameData(data)), data);
});

test('rs_update_player_information_packet: player id + 4 raw cstrings round trip', () => {
  const data = { playerId: 42, city: 'Chicago', state: 'IL', country: 'USA', quote: 'Fight the good fight' };
  assert.deepEqual(decodeRsUpdatePlayerInformationData(encodeRsUpdatePlayerInformationData(data)), data);
});

test('rs_player_room_list: room list round trip, including a host at or above 128.0.0.0 and a port above the signed int16 range', () => {
  const data = {
    playerId: 42,
    rooms: [
      { roomId: 0, playerCount: 12, host: 0x7f000001, port: 6335, gameCount: 2, roomType: RoomType.Unranked, films: true },
      { roomId: 3, playerCount: 0, host: 0xc0a8010a, port: 54321, gameCount: 0, roomType: RoomType.Tournament, films: false }, // 192.168.1.10 - overflows an int32
    ],
  };
  assert.deepEqual(decodeRsPlayerRoomListData(encodeRsPlayerRoomListData(data)), data);
});

test('rs_player_room_list: an empty list round trips', () => {
  assert.deepEqual(decodeRsPlayerRoomListData(encodeRsPlayerRoomListData({ playerId: 1, rooms: [] })), { playerId: 1, rooms: [] });
});

test('rs_client_ranking_packet: player id, flags and player_stats round trip', () => {
  const data = {
    playerId: 42,
    flags: 0,
    game: 'MYTH1' as const,
    stats: {
      score: -3,
      pointsKilled: 123456,
      pointsLost: 654321,
      unitsKilled: 0,
      unitsLost: 0,
      updatesSinceLastGamePlayed: 0,
      gamesPlayed: 17,
      firstPlaceWins: 9,
      lastPlaceWins: 4,
      caste: 13,
      defaultRoom: 2,
    },
  };
  const body = encodeRsClientRankingData(data);
  assert.equal(body.length, 8 + 32 + 2, 'player_id + flags + padding, the 32-byte struct player_stats, then this port\'s game');
  assert.deepEqual(decodeRsClientRankingData(body), data);
});

test('rs_client_ranking_packet: gamesPlayed/firstPlaceWins/lastPlaceWins survive values above the signed int16 range instead of throwing', () => {
  const data = {
    playerId: 42,
    flags: 0,
    game: 'MYTH2' as const,
    stats: {
      score: 0,
      pointsKilled: 0,
      pointsLost: 0,
      unitsKilled: 0,
      unitsLost: 0,
      updatesSinceLastGamePlayed: 0,
      gamesPlayed: 40000, // wraps to 40000 - 65536 = -25536
      firstPlaceWins: 40000,
      lastPlaceWins: 40000,
      caste: 13,
      defaultRoom: 2,
    },
  };
  const decoded = decodeRsClientRankingData(encodeRsClientRankingData(data));
  assert.equal(decoded.stats.gamesPlayed, -25536);
  assert.equal(decoded.stats.firstPlaceWins, -25536);
  assert.equal(decoded.stats.lastPlaceWins, -25536);
});

test('rs_player_info_reply_packet: score fields survive values above the signed int16 range instead of throwing', () => {
  const reply = testPlayerInfoReply();
  // 16-bit ScoreDatum fields aren't width-bounded in SQLite (db/scoreColumns.ts), so a stored
  // value can exceed what a real `short` field could ever hold.
  reply.unrankedScore = { ...reply.unrankedScore, gamesPlayed: 40000, wins: -40000 };
  const decoded = decodeRsPlayerInfoReplyData(encodeRsPlayerInfoReplyData(reply));
  assert.equal(decoded.unrankedScore.gamesPlayed, 40000 - 0x10000);
  assert.equal(decoded.unrankedScore.wins, -40000 + 0x10000);
});

test('room muted changed round trip (the room-wide mute\'s persistence half, this port\'s own addition)', () => {
  for (const muted of [true, false]) {
    assert.deepEqual(decodeRsRoomMutedChangedData(encodeRsRoomMutedChangedData({ muted })), { muted });
  }
});

test('the game survives every room-link packet that carries it, for each game', () => {
  for (const game of GAME_NAMES) {
    assert.equal(decodeRsPlayerInfoRequestData(encodeRsPlayerInfoRequestData({ requesterId: 1, requestedPlayerId: 2, game })).game, game);
    for (const queryType of [PlayerQueryType.Buddy, PlayerQueryType.Order, PlayerQueryType.Search]) {
      const query = { playerId: 1, game, queryType, buddyIds: [], orderId: 0, searchString: '' };
      assert.equal(decodeRsPlayerQueryData(encodeRsPlayerQueryData(query)).game, game, `query type ${queryType}`);
    }
    const ranking = {
      playerId: 1,
      flags: 0,
      game,
      stats: { score: 0, pointsKilled: 0, pointsLost: 0, unitsKilled: 0, unitsLost: 0, updatesSinceLastGamePlayed: 0, gamesPlayed: 0, firstPlaceWins: 0, lastPlaceWins: 0, caste: 0, defaultRoom: 0 },
    };
    assert.equal(decodeRsClientRankingData(encodeRsClientRankingData(ranking)).game, game);
    const score = { gameClassification: GameClassification.RankedNormal, game, rosterIds: [1], reports: [], demo: false, mapName: '', gameName: '', filmFile: '' };
    assert.equal(decodeRsScoreGameData(encodeRsScoreGameData(score)).game, game);
  }
});

test('a game index outside the known games decodes as MYTH2 rather than throwing', () => {
  const body = encodeRsPlayerInfoRequestData({ requesterId: 1, requestedPlayerId: 2, game: 'MYTH1' });
  body.writeInt16BE(77, body.length - 2);
  assert.equal(decodeRsPlayerInfoRequestData(body).game, 'MYTH2');
});
