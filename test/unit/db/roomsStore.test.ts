import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { openDatabase } from '../../../src/db/database';
import { DEFAULT_ROOMS, RoomsStore } from '../../../src/db/roomsStore';
import { DEMO_ROOM_IDS } from '../../../src/rooms/demoRooms';
import { DEFAULT_NEW_PLAYER_ROOMS, NEW_PLAYER_MAXIMUM_CASTE, NEW_PLAYER_MINIMUM_CASTE } from '../../../src/rooms/roomDefaults';
import { formatApplicationFlags } from '../../../src/rooms/roomsList';
import type { RoomListEntry } from '../../../src/types';

function memoryDb(): DatabaseSync {
  return openDatabase(':memory:');
}

function entry(roomId: number, overrides: Partial<RoomListEntry> = {}): RoomListEntry {
  return {
    applicationFlags: 1,
    roomId,
    ranked: false,
    countryCode: 0,
    minimumCaste: -1,
    maximumCaste: 99,
    tournamentRoom: 0,
    films: false,
    ...overrides,
  };
}

test('all()/find(): empty store has nothing', () => {
  const store = new RoomsStore(memoryDb());
  assert.deepEqual(store.all(), []);
  assert.equal(store.find(0), undefined);
});

test('add()/find(): round trips a room entry', () => {
  const store = new RoomsStore(memoryDb());
  store.add(entry(3, { ranked: true }));
  assert.deepEqual(store.find(3), entry(3, { ranked: true }));
});

test('add(): rejects a duplicate roomId', () => {
  const store = new RoomsStore(memoryDb());
  store.add(entry(1));
  assert.throws(() => store.add(entry(1)), /room id already exists: 1/);
});

test('all(): returns entries ordered by roomId', () => {
  const store = new RoomsStore(memoryDb());
  store.add(entry(5));
  store.add(entry(1));
  store.add(entry(3));
  assert.deepEqual(
    store.all().map((e) => e.roomId),
    [1, 3, 5],
  );
});

test('seedIfEmpty(): imports entries only the first time the table is empty', () => {
  const store = new RoomsStore(memoryDb());
  store.seedIfEmpty([entry(0), entry(1)]);
  assert.deepEqual(
    store.all().map((e) => e.roomId),
    [0, 1],
  );

  // A later call with different entries is a no-op once the table is non-empty.
  store.seedIfEmpty([entry(9)]);
  assert.deepEqual(
    store.all().map((e) => e.roomId),
    [0, 1],
  );
});

test('DEFAULT_ROOMS: three Myth rooms, one per Myth game, a Myth tournament room, the two new-player rooms, the two demo rooms, seedable into a store', () => {
  assert.deepEqual(
    DEFAULT_ROOMS.map((e) => e.roomId),
    [0, 1, 2, 3, 4, 5, 6, ...DEFAULT_NEW_PLAYER_ROOMS, 55, 56],
  );
  const apps = (id: number) => formatApplicationFlags(DEFAULT_ROOMS.find((e) => e.roomId === id)!.applicationFlags);
  for (const id of [0, 1, 2, 6, ...DEFAULT_NEW_PLAYER_ROOMS, 55, 56]) assert.equal(apps(id), 'MYTH1|MYTH2|MYTH3', `room ${id}`);
  // The new-player rooms take exactly the new-player castes; every other default room takes everyone.
  for (const room of DEFAULT_ROOMS) {
    const newPlayer = DEFAULT_NEW_PLAYER_ROOMS.includes(room.roomId);
    assert.deepEqual([room.minimumCaste, room.maximumCaste], newPlayer ? [NEW_PLAYER_MINIMUM_CASTE, NEW_PLAYER_MAXIMUM_CASTE] : [-1, 99], `room ${room.roomId}`);
  }
  assert.equal(apps(3), 'MYTH1');
  assert.equal(apps(4), 'MYTH2');
  assert.equal(apps(5), 'MYTH3');
  assert.deepEqual(DEFAULT_ROOMS.filter((e) => e.tournamentRoom !== 0).map((e) => e.roomId), [6]);
  assert.deepEqual(DEMO_ROOM_IDS, [55, 56]);

  const store = new RoomsStore(memoryDb());
  store.seedIfEmpty(DEFAULT_ROOMS);
  assert.deepEqual(store.all(), DEFAULT_ROOMS);
});

test('add()/find(): persists to disk across a reload', () => {
  const dir = mkdtempSync(join(tmpdir(), 'metaserver-roomsstore-'));
  try {
    const file = join(dir, 'metaserver.db');
    const store = new RoomsStore(openDatabase(file));
    store.add(entry(7, { minimumCaste: 3, maximumCaste: 10 }));

    const reloaded = new RoomsStore(openDatabase(file));
    assert.deepEqual(reloaded.find(7), entry(7, { minimumCaste: 3, maximumCaste: 10 }));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('add()/find(): round trips a per-room maximumPlayers, and leaves it absent when unset', () => {
  const store = new RoomsStore(memoryDb());
  store.add(entry(1, { maximumPlayers: 12 }));
  store.add(entry(2));
  assert.deepEqual(store.find(1), entry(1, { maximumPlayers: 12 }));
  assert.deepEqual(store.find(2), entry(2));
  assert.equal('maximumPlayers' in store.find(2)!, false);
});


test('setFilms(): turns a room\'s Films flag on and off, and reports a missing room', () => {
  const store = new RoomsStore(memoryDb());
  store.add(entry(1));
  store.add(entry(2, { films: true }));
  assert.equal(store.find(1)?.films, false);
  assert.equal(store.find(2)?.films, true);
  assert.equal(store.setFilms(1, true), true);
  assert.equal(store.setFilms(2, false), true);
  assert.deepEqual(store.all().map((room) => room.films), [true, false]);
  assert.equal(store.setFilms(99, true), false);
});

test('setMuted()/isMuted(): persist the room-wide mute per room, default off, and report a missing room', () => {
  const store = new RoomsStore(memoryDb());
  store.add(entry(1));
  store.add(entry(2));
  assert.equal(store.isMuted(1), false);
  assert.equal(store.setMuted(1, true), true);
  assert.deepEqual([store.isMuted(1), store.isMuted(2)], [true, false]);
  assert.equal(store.setMuted(1, false), true);
  assert.equal(store.isMuted(1), false);
  assert.equal(store.setMuted(99, true), false);
  assert.equal(store.isMuted(99), false);
});


test('add(): a demo room is stored unranked whatever the entry says', () => {
  const store = new RoomsStore(memoryDb());
  store.add(entry(55, { ranked: true }));
  store.add(entry(56, { ranked: true }));
  store.add(entry(54, { ranked: true }));
  assert.deepEqual(store.all().map((e) => [e.roomId, e.ranked]), [[54, true], [55, false], [56, false]]);
});

