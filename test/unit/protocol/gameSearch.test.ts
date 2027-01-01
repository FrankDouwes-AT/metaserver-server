/**
 * The game-search protocol (rooms <-> the game-search daemon)
 * Numeric type ids are this port's own (internal-only protocol, like RoomLinkPacketType),
 * but the header and body encodings must still round-trip exactly.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  buildGameSearchPacket,
  decodeGsLoginData,
  decodeGsQueryData,
  decodeGsQueryResponseData,
  decodeGsUpdateData,
  encodeGsLoginData,
  encodeGsQueryData,
  encodeGsQueryResponseData,
  encodeGsUpdateData,
} from '../../../src/protocol/gameSearch/packets';
import { decodeShortHeader } from '../../../src/protocol/shortHeader';
import { ListVerb, GameSearchPacketType, GsTriState } from '../../../src/types';
import type { GameListEntry } from '../../../src/types';
import { anyGsQuery } from '../../helpers/gameSearchClient';

function sampleGame(overrides: Partial<GameListEntry> = {}): GameListEntry {
  return {
    gameId: 7,
    host: 0xc0a80001,
    port: 6321,
    version: 1,
    secondsRemaining: -1,
    creatingPlayerId: 42,
    gameData: Buffer.from('opaque game data'),
    ...overrides,
  };
}

test('game-search header: 4 bytes, length is header-inclusive', () => {
  const packet = buildGameSearchPacket(GameSearchPacketType.GsLogin, encodeGsLoginData({ roomId: 0 }));
  const header = decodeShortHeader(packet);
  assert.equal(header.type, GameSearchPacketType.GsLogin);
  assert.equal(header.length, packet.length);
});

test('gs_login_packet round trip', () => {
  const data = { roomId: 5 };
  assert.deepEqual(decodeGsLoginData(encodeGsLoginData(data)), data);
});

test('gs_update_packet: port survives values above the signed int16 range (regression', () => {
  const data = { verb: ListVerb.Add, roomId: 1, ranked: true, game: sampleGame({ port: 54321 }), application: 'MYTH2' as const, started: false };
  assert.deepEqual(decodeGsUpdateData(encodeGsUpdateData(data)), data);
});

test('gs_update_packet: host survives addresses at or above 128.0.0.0 (regression class - ipv4ToInt() is unsigned, overflows a signed int32)', () => {
  const data = { verb: ListVerb.Add, roomId: 1, ranked: true, game: sampleGame({ host: 0xc0a8010a }), application: 'MYTH2' as const, started: false }; // 192.168.1.10
  assert.deepEqual(decodeGsUpdateData(encodeGsUpdateData(data)), data);
});

test('gs_update_packet round trip for each verb', () => {
  for (const verb of [ListVerb.Add, ListVerb.Change, ListVerb.Delete]) {
    const data = { verb, roomId: 3, ranked: false, game: sampleGame({ gameId: verb + 100 }), application: 'MYTH2' as const, started: false };
    assert.deepEqual(decodeGsUpdateData(encodeGsUpdateData(data)), data);
  }
});

test('gs_update_packet carries the host\'s game (game alerts); a body without it is MYTH2', () => {
  for (const application of ['MYTH1', 'MYTH2', 'MYTH3'] as const) {
    const data = { verb: ListVerb.Add, roomId: 2, ranked: false, game: sampleGame(), application, started: false };
    assert.deepEqual(decodeGsUpdateData(encodeGsUpdateData(data)), data);
  }
  const full = encodeGsUpdateData({ verb: ListVerb.Add, roomId: 2, ranked: false, game: sampleGame(), application: 'MYTH3', started: false });
  assert.equal(decodeGsUpdateData(full.subarray(0, full.length - 3)).application, 'MYTH2');
});

test('gs_update_packet carries whether the host started the game (game alerts); a body without it is not started', () => {
  for (const started of [false, true]) {
    const data = { verb: ListVerb.Change, roomId: 2, ranked: false, game: sampleGame(), application: 'MYTH3' as const, started };
    assert.deepEqual(decodeGsUpdateData(encodeGsUpdateData(data)), data);
  }
  const full = encodeGsUpdateData({ verb: ListVerb.Change, roomId: 2, ranked: false, game: sampleGame(), application: 'MYTH3', started: true });
  const withoutStarted = decodeGsUpdateData(full.subarray(0, full.length - 1));
  assert.equal(withoutStarted.started, false);
  assert.equal(withoutStarted.application, 'MYTH3');
});

test('gs_query_packet round trip, carrying every client filter plus this port\'s ranked tri-state', () => {
  const data = {
    playerId: 99,
    ranked: GsTriState.Required,
    allowAllRooms: true,
    gameType: 3,
    gameScoring: 5,
    veterans: GsTriState.Despised,
    unitTrading: GsTriState.Required,
    teams: GsTriState.DontCare,
    alliances: GsTriState.Despised,
    enemyVisibility: GsTriState.Required,
    gameName: 'Rock and Roll',
    mapName: 'Gonen\u2019s Bridge'.replace('\u2019', '\xd5'), // Mac Roman curly apostrophe byte - latin1, not ascii
  };
  assert.deepEqual(decodeGsQueryData(encodeGsQueryData(data)), data);
});

test('gs_query_packet: the staff flag survives both ways', () => {
  for (const allowAllRooms of [true, false]) {
    const data = { ...anyGsQuery(), allowAllRooms };
    assert.equal(decodeGsQueryData(encodeGsQueryData(data)).allowAllRooms, allowAllRooms);
  }
});

test('gs_query_packet: player ids at or above 2^31 survive (unsigned, like every other player id field)', () => {
  const data = { ...anyGsQuery(), playerId: 0x80000001 };
  assert.deepEqual(decodeGsQueryData(encodeGsQueryData(data)), data);
});

test('gs_query_response_packet round trip, including an empty result set', () => {
  const empty = { playerId: 1, results: [] };
  assert.deepEqual(decodeGsQueryResponseData(encodeGsQueryResponseData(empty)), empty);

  const withResults = {
    playerId: 2,
    results: [
      { roomId: 0, ranked: true, game: sampleGame({ gameId: 1, port: 40000 }) },
      { roomId: 1, ranked: false, game: sampleGame({ gameId: 2, port: 6335 }) },
    ],
  };
  assert.deepEqual(decodeGsQueryResponseData(encodeGsQueryResponseData(withResults)), withResults);
});
