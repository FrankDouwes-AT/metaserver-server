/**
 * find_client_available_rooms() and compare_player_room_list() (common/room_packets.c:1388-1497)
 * - see the doc comment in src/rooms/availability.ts and
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { findClientAvailableRooms, findPlayerAvailableRooms, roomListPlayerOf } from '../../../src/rooms/availability';
import { createPlayerRecord } from '../../../src/db/factories';
import { myth2, scoreSetOf } from '../../helpers/scores';
import { MAXIMUM_ROOMS_PER_PLAYER } from '../../../src/protocol/constants';
import { NEW_PLAYER_MAXIMUM_CASTE, NEW_PLAYER_MINIMUM_CASTE } from '../../../src/rooms/roomDefaults';
import { RoomType } from '../../../src/types';
import type { ClientRoomFilter, GameName, PlayerRecord, RoomListPolicy, RoomRegistration, RosterRoomTest } from '../../../src/types';

/** A record as the room list sees it (the login path passes roomListPlayerOf(record) too). */
const view = (player: PlayerRecord | undefined) => player && roomListPlayerOf(player);

const MYTH1 = 1 << 0;
const MYTH2 = 1 << 1;

const everyoneAllowed: RosterRoomTest = () => true;

function room(overrides: Partial<RoomRegistration['entry']> & { roomId: number }): RoomRegistration {
  return {
    entry: {
      applicationFlags: MYTH2,
      ranked: false,
      countryCode: 0,
      minimumCaste: -1,
      maximumCaste: 99,
      tournamentRoom: 0,
      films: false,
      ...overrides,
    },
    host: 0x7f000001,
    port: 6335 + overrides.roomId,
    playerCount: 0,
    gameCount: 0,
  };
}

function client(overrides: Partial<ClientRoomFilter> = {}): ClientRoomFilter {
  return { applicationType: MYTH2, caste: 0, countryCode: 0, playerId: 1, allowAllRooms: false, isDemo: false, ...overrides };
}

/** No new-player steering: the original's order, for the tests of the original's rules. */
const NO_STEERING: RoomListPolicy = { newPlayerRooms: [], defaultMaximumPlayers: 40 };
const STEERING: RoomListPolicy = { newPlayerRooms: [11, 12], defaultMaximumPlayers: 40 };

function ids(rooms: RoomRegistration[], filter: ClientRoomFilter = client(), test: RosterRoomTest = everyoneAllowed, policy: RoomListPolicy = NO_STEERING): number[] {
  return findClientAvailableRooms(rooms, filter, test, policy).map((r) => r.roomId);
}

test('filters out rooms that do not support the client\'s application', () => {
  const rooms = [room({ roomId: 0, applicationFlags: MYTH1 }), room({ roomId: 1, applicationFlags: MYTH2 })];
  assert.deepEqual(ids(rooms), [1]);
});

test('caste must satisfy a plain minimum <= caste <= maximum - -1 is not "no maximum"', () => {
  const rooms = [room({ roomId: 0, minimumCaste: 5, maximumCaste: 10 })];
  assert.deepEqual(ids(rooms, client({ caste: 3 })), []); // below minimum
  assert.deepEqual(ids(rooms, client({ caste: 5 })), [0]); // bounds are inclusive
  assert.deepEqual(ids(rooms, client({ caste: 10 })), [0]);
  assert.deepEqual(ids(rooms, client({ caste: 11 })), []); // above maximum
  assert.deepEqual(ids([room({ roomId: 0, minimumCaste: -1, maximumCaste: -1 })]), []);
  assert.deepEqual(ids([room({ roomId: 0, minimumCaste: -1, maximumCaste: 99 })]), [0]);
});

test('demo rooms: a demo client sees only 55 and 56, a regular client never, staff both kinds, and the application check still applies to staff', () => {
  const rooms = [room({ roomId: 0 }), room({ roomId: 55 }), room({ roomId: 56 }), room({ roomId: 57, applicationFlags: 0 })];
  assert.deepEqual(ids(rooms, client({ isDemo: true })).sort((a, b) => a - b), [55, 56]);
  assert.deepEqual(ids(rooms, client({ isDemo: false })), [0]);
  assert.deepEqual(ids(rooms, client({ allowAllRooms: true })).sort((a, b) => a - b), [0, 55, 56]);
  assert.deepEqual(ids(rooms, client({ allowAllRooms: true, isDemo: true })).sort((a, b) => a - b), [0, 55, 56]);
});

test('findPlayerAvailableRooms: the login context\'s isDemo reaches the filter', () => {
  const rooms = [room({ roomId: 0 }), room({ roomId: 55 })];
  const context = { applicationType: MYTH2, game: 'MYTH2' as const, countryCode: 0, loginName: 'g', isDemo: true };
  assert.deepEqual(findPlayerAvailableRooms(rooms, undefined, context, everyoneAllowed).map((r) => r.roomId), [55]);
});

test('country code 0 on the room means no restriction; non-zero must match exactly', () => {
  assert.deepEqual(ids([room({ roomId: 0, countryCode: 0 })], client({ countryCode: 999 })), [0]);
  const restricted = [room({ roomId: 1, countryCode: 31 })];
  assert.deepEqual(ids(restricted, client({ countryCode: 1 })), []);
  assert.deepEqual(ids(restricted, client({ countryCode: 31 })), [1]);
});

test('allowAllRooms (deviation: the original forces it FALSE) skips the caste, country and tournament checks, but not the application check or the cap', () => {
  const nobody: RosterRoomTest = () => false;
  const rooms = [
    room({ roomId: 0, minimumCaste: 5, maximumCaste: 10 }),
    room({ roomId: 1, countryCode: 31 }),
    room({ roomId: 2, maximumCaste: -1 }),
    room({ roomId: 3, tournamentRoom: 1 }),
    room({ roomId: 4, applicationFlags: MYTH1 }),
  ];
  assert.deepEqual(ids(rooms, client({ allowAllRooms: true }), nobody), [1, 3, 0, 2]);
  assert.deepEqual(ids(rooms, client({ allowAllRooms: false }), nobody), []);

  const many = Array.from({ length: 30 }, (_, roomId) => room({ roomId, maximumCaste: -1 }));
  assert.equal(ids(many, client({ allowAllRooms: true })).length, MAXIMUM_ROOMS_PER_PLAYER);
});

test('findPlayerAvailableRooms: admins and Bungie employees get allowAllRooms, other players and guests don\'t', () => {
  const rooms = [room({ roomId: 0, minimumCaste: 5, maximumCaste: 10 }), room({ roomId: 1, countryCode: 31 })];
  const context = { applicationType: MYTH2, game: 'MYTH2' as const, countryCode: 0, loginName: 'alice', isDemo: false };
  const player = createPlayerRecord(1, 'alice', 'pw');
  const roomIds = (p: typeof player | undefined) => findPlayerAvailableRooms(rooms, view(p), context, everyoneAllowed).map((r) => r.roomId);

  assert.deepEqual(roomIds(player), []);
  assert.deepEqual(roomIds(undefined), []);
  player.isAdmin = true;
  assert.deepEqual(roomIds(player), [1, 0]);
  player.isAdmin = false;
  player.isBungieEmployee = true;
  assert.deepEqual(roomIds(player), [1, 0]);
});

test('sorts by country code descending, tournament rooms first, minimum caste descending, then room id descending (compare_player_room_list)', () => {
  const rooms = [
    room({ roomId: 0 }),
    room({ roomId: 1 }),
    room({ roomId: 2, minimumCaste: 3 }),
    room({ roomId: 3, tournamentRoom: 1 }),
    room({ roomId: 4, countryCode: 31 }),
    room({ roomId: 5, countryCode: 31, tournamentRoom: 2 }),
    room({ roomId: 6, minimumCaste: 3, tournamentRoom: 1 }),
  ];
  assert.deepEqual(ids(rooms, client({ caste: 5, countryCode: 31 })), [5, 4, 6, 3, 2, 1, 0]);
});

test(`caps the list at MAXIMUM_ROOMS_PER_PLAYER (${MAXIMUM_ROOMS_PER_PLAYER}), after sorting`, () => {
  const rooms = Array.from({ length: 30 }, (_, roomId) => room({ roomId }));
  const result = ids(rooms);
  assert.equal(result.length, MAXIMUM_ROOMS_PER_PLAYER);
  assert.deepEqual(result.slice(0, 2), [29, 28]); // the highest ids survive the cut
  assert.equal(result[result.length - 1], 6);
});

test('a tournament room is shown only when the tournament test admits the player, asked with the room id; normal rooms are never asked', () => {
  const asked: Array<[number | undefined, number]> = [];
  const onlyBob: RosterRoomTest = (playerId, roomId) => {
    asked.push([playerId, roomId]);
    return playerId === 2;
  };
  const rooms = [room({ roomId: 0 }), room({ roomId: 5, tournamentRoom: 1 })];
  assert.deepEqual(ids(rooms, client({ playerId: 1 }), onlyBob), [0]);
  assert.deepEqual(ids(rooms, client({ playerId: 2 }), onlyBob), [5, 0]);
  assert.deepEqual(ids(rooms, client({ playerId: undefined }), onlyBob), [0], 'a guest has no player id');
  assert.deepEqual(asked, [[1, 5], [2, 5], [undefined, 5]]);
});

test('room type is derived from tournamentRoom/ranked, tournament taking priority', () => {
  const rooms = [room({ roomId: 2 }), room({ roomId: 1, ranked: true }), room({ roomId: 0, tournamentRoom: 1, ranked: true })];
  const result = findClientAvailableRooms(rooms, client(), everyoneAllowed);
  assert.deepEqual(
    result.map((r) => [r.roomId, r.roomType]),
    [
      [0, RoomType.Tournament],
      [2, RoomType.Unranked],
      [1, RoomType.Ranked],
    ],
  );
});

test('maps playerCount/gameCount/host/port through unchanged', () => {
  const live = room({ roomId: 0 });
  live.playerCount = 5;
  live.gameCount = 2;
  const [result] = findClientAvailableRooms([live], client(), everyoneAllowed);
  assert.equal(result!.playerCount, 5);
  assert.equal(result!.gameCount, 2);
  assert.equal(result!.host, 0x7f000001);
  assert.equal(result!.port, 6335);
});

test('findPlayerAvailableRooms: takes caste from the record, application, country and login name from the login context', () => {
  const rooms = [room({ roomId: 0, minimumCaste: 5, maximumCaste: 10 }), room({ roomId: 1, countryCode: 31 }), room({ roomId: 2, tournamentRoom: 1 })];
  const context = { applicationType: MYTH2, game: 'MYTH2' as const, countryCode: 0, loginName: 'alice', isDemo: false };
  const onlyAlice: RosterRoomTest = (playerId) => playerId === 1;

  const player = createPlayerRecord(1, 'alice', 'pw');
  myth2(player).rankedScore.rank = 7;
  assert.deepEqual(findPlayerAvailableRooms(rooms, view(player), context, onlyAlice).map((r) => r.roomId), [2, 0]);
  assert.deepEqual(findPlayerAvailableRooms(rooms, view(player), { ...context, countryCode: 31 }, onlyAlice).map((r) => r.roomId), [1, 2, 0]);
  const bob = createPlayerRecord(2, 'bob', 'pw');
  myth2(bob).rankedScore.rank = 7;
  assert.deepEqual(findPlayerAvailableRooms(rooms, view(bob), { ...context, loginName: 'bob' }, onlyAlice).map((r) => r.roomId), [0]);

  myth2(player).rankedScore.rank = 0;
  assert.deepEqual(findPlayerAvailableRooms(rooms, view(player), context, onlyAlice).map((r) => r.roomId), [2]);
});

test('findPlayerAvailableRooms: the caste filter reads the set of the game the client runs - a Comet in Myth I is a Dagger in Myth II (and a player with no set for it is caste 0)', () => {
  const rooms = [room({ roomId: 0, minimumCaste: 12, maximumCaste: 99 }), room({ roomId: 1, minimumCaste: 0, maximumCaste: 0 })];
  const player = createPlayerRecord(1, 'alice', 'pw');
  scoreSetOf(player, 'MYTH1').rankedScore.rank = 16;
  scoreSetOf(player, 'MYTH2').rankedScore.rank = 0;
  const base = { applicationType: MYTH2, countryCode: 0, loginName: 'alice', isDemo: false };
  const ids = (game: GameName) => findPlayerAvailableRooms(rooms, view(player), { ...base, game }, everyoneAllowed).map((r) => r.roomId);
  assert.deepEqual(ids('MYTH1'), [0]);
  assert.deepEqual(ids('MYTH2'), [1]);
  assert.deepEqual(ids('MYTH3'), [1]); // no set: caste 0
});

test('findPlayerAvailableRooms: a guest (no record) is caste 0', () => {
  const rooms = [room({ roomId: 0 }), room({ roomId: 1, minimumCaste: 5, maximumCaste: 10 })];
  const context = { applicationType: MYTH2, game: 'MYTH2' as const, countryCode: 0, loginName: 'guest', isDemo: false };
  assert.deepEqual(findPlayerAvailableRooms(rooms, undefined, context, everyoneAllowed).map((r) => r.roomId), [0]);
});

test('findPlayerAvailableRooms: a room registered over loopback is advertised as the login context\'s advertisedHost; a room registered from another machine keeps its own address', () => {
  const inProcess = room({ roomId: 1 });
  const remote = { ...room({ roomId: 0 }), host: 0xc0a8010a }; // 192.168.1.10
  const context = { applicationType: MYTH2, game: 'MYTH2' as const, countryCode: 0, loginName: 'guest', isDemo: false, advertisedHost: 0xcb007105 };

  const hosts = findPlayerAvailableRooms([inProcess, remote], undefined, context, everyoneAllowed).map((r) => r.host);
  assert.deepEqual(hosts, [0xcb007105, 0xc0a8010a]);
  assert.equal(inProcess.host, 0x7f000001, 'the registration itself is untouched');
});

test('findPlayerAvailableRooms: without an advertisedHost (a loopback client), rooms keep their registered address', () => {
  const context = { applicationType: MYTH2, game: 'MYTH2' as const, countryCode: 0, loginName: 'guest', isDemo: false };
  const [result] = findPlayerAvailableRooms([room({ roomId: 0 })], undefined, context, everyoneAllowed);
  assert.equal(result!.host, 0x7f000001);
});

test('new players (a guest, or a caste from NEW_PLAYER_MINIMUM_CASTE to NEW_PLAYER_MAXIMUM_CASTE) get the live new-player rooms first, in id order, ahead of the cap; the rest stay in the original order', () => {
  const rooms = Array.from({ length: 30 }, (_, roomId) => room({ roomId }));
  for (const caste of [NEW_PLAYER_MINIMUM_CASTE, NEW_PLAYER_MAXIMUM_CASTE]) {
    const result = ids(rooms, client({ caste }), everyoneAllowed, STEERING);
    assert.equal(result.length, MAXIMUM_ROOMS_PER_PLAYER);
    assert.deepEqual(result.slice(0, 5), [11, 12, 29, 28, 27], `caste ${caste}`);
  }
  // One caste past the new-player range: the original order, nothing steered.
  assert.deepEqual(ids(rooms, client({ caste: NEW_PLAYER_MAXIMUM_CASTE + 1 }), everyoneAllowed, STEERING).slice(0, 3), [29, 28, 27]);
  // And with no NEW_PLAYER_ROOMS configured.
  assert.deepEqual(ids(rooms, client({ caste: 0 }), everyoneAllowed, NO_STEERING).slice(0, 3), [29, 28, 27]);
});

test('a new-player room that is full, not allowed to the player or not live is not put first', () => {
  const full = { ...room({ roomId: 11 }), playerCount: 40 };
  const rooms = [room({ roomId: 3 }), full, room({ roomId: 12 }), room({ roomId: 20 })];
  assert.deepEqual(ids(rooms, client(), everyoneAllowed, STEERING), [12, 20, 11, 3]); // 11 is full: ordinary position
  // A room's own limit counts, not just the global one.
  const small = { ...room({ roomId: 11, maximumPlayers: 5 }), playerCount: 5 };
  assert.deepEqual(ids([room({ roomId: 3 }), small, room({ roomId: 12 })], client(), everyoneAllowed, STEERING), [12, 11, 3]);
  // Not allowed (caste range) or not registered at all: skipped, so the other one leads.
  assert.deepEqual(ids([room({ roomId: 3 }), room({ roomId: 11, minimumCaste: 6 }), room({ roomId: 12 })], client(), everyoneAllowed, STEERING), [12, 3]);
  assert.deepEqual(ids([room({ roomId: 3 }), room({ roomId: 12 })], client(), everyoneAllowed, STEERING), [12, 3]);
});
