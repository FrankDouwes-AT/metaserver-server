import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DEFAULT_NEW_PLAYER_ROOMS, NEW_PLAYER_MAXIMUM_CASTE, NEW_PLAYER_MINIMUM_CASTE, defaultCasteRange, roomListPolicyFromConfig } from '../../../src/rooms/roomDefaults';
import { Caste } from '../../../src/types';

test('a new player is a caste from Dagger up to NEW_PLAYER_MAXIMUM_CASTE', () => {
  assert.equal(NEW_PLAYER_MINIMUM_CASTE, Caste.Dagger);
  assert.ok(NEW_PLAYER_MAXIMUM_CASTE > NEW_PLAYER_MINIMUM_CASTE && NEW_PLAYER_MAXIMUM_CASTE < Caste.Comet);
});

test('a new-player room (Haven 11 and Sanctuary 12 by default) defaults to the new-player castes; every other room to everyone', () => {
  assert.deepEqual(DEFAULT_NEW_PLAYER_ROOMS, [11, 12]);
  for (const roomId of [11, 12]) assert.deepEqual(defaultCasteRange(roomId), { minimumCaste: NEW_PLAYER_MINIMUM_CASTE, maximumCaste: NEW_PLAYER_MAXIMUM_CASTE });
  for (const roomId of [0, 10, 13, 30, 99]) assert.deepEqual(defaultCasteRange(roomId), { minimumCaste: -1, maximumCaste: 99 });
  assert.deepEqual(defaultCasteRange(7, [7]), { minimumCaste: NEW_PLAYER_MINIMUM_CASTE, maximumCaste: NEW_PLAYER_MAXIMUM_CASTE });
});

test('roomListPolicyFromConfig: NEW_PLAYER_ROOMS unset keeps 11,12, a list replaces it, empty turns it off, junk is refused; MAXIMUM_PLAYERS_PER_ROOM is the default limit', () => {
  assert.deepEqual(roomListPolicyFromConfig({}), { newPlayerRooms: [11, 12], defaultMaximumPlayers: 40 });
  assert.deepEqual(roomListPolicyFromConfig({ NEW_PLAYER_ROOMS: '3, 4,5', MAXIMUM_PLAYERS_PER_ROOM: '25' }), { newPlayerRooms: [3, 4, 5], defaultMaximumPlayers: 25 });
  assert.deepEqual(roomListPolicyFromConfig({ NEW_PLAYER_ROOMS: '' }).newPlayerRooms, []);
  assert.throws(() => roomListPolicyFromConfig({ NEW_PLAYER_ROOMS: '11,abc' }), /NEW_PLAYER_ROOMS/);
  assert.throws(() => roomListPolicyFromConfig({ NEW_PLAYER_ROOMS: '-1' }), /NEW_PLAYER_ROOMS/);
  assert.throws(() => roomListPolicyFromConfig({ MAXIMUM_PLAYERS_PER_ROOM: '0' }), /MAXIMUM_PLAYERS_PER_ROOM/);
});
