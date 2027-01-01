import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openDatabase } from '../../../src/db/database';
import { RoomRosterStore } from '../../../src/db/roomRosterStore';

test('a roster is stored per room, replaced as a whole, and removed', () => {
  const store = new RoomRosterStore(openDatabase(':memory:'));
  assert.equal(store.find(6), undefined);
  assert.equal(store.canEnterRoom(1, 6), false, 'no roster: nobody');

  store.set(6, 'solo', 42, [{ playerId: 1, entrantId: 10 }, { playerId: 2, entrantId: 11 }]);
  assert.deepEqual(store.find(6), { roomId: 6, mode: 'solo', ref: 42, scored: true, players: [{ playerId: 1, entrantId: 10 }, { playerId: 2, entrantId: 11 }] });
  assert.equal(store.canEnterRoom(2, 6), true);
  assert.equal(store.canEnterRoom(3, 6), false);
  assert.equal(store.canEnterRoom(undefined, 6), false, 'a guest');
  assert.equal(store.canEnterRoom(1, 7), false, 'another room');

  store.set(6, 'teams', 43, [{ playerId: 3, entrantId: 1 }]);
  assert.deepEqual(store.find(6)!.players, [{ playerId: 3, entrantId: 1 }], 'replaced, not merged');
  assert.equal(store.find(6)!.mode, 'teams');
  assert.deepEqual([...store.eligiblePlayersOfRoom(6)], [3]);
  assert.deepEqual(store.all().map((r) => r.roomId), [6]);

  assert.equal(store.remove(6), true);
  assert.equal(store.remove(6), false);
  assert.equal(store.find(6), undefined);
  assert.equal(store.eligiblePlayersOfRoom(6).size, 0);
});
