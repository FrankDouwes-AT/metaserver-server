import { test } from 'node:test';
import assert from 'node:assert/strict';
import { canFindAcross, isDemoRoom, isRankedRoom, mayEnterRoom, roomDemoNotice } from '../../../src/rooms/demoRooms';

test('isDemoRoom: 55 and 56 only', () => {
  assert.deepEqual([0, 25, 26, 54, 55, 56, 57].filter(isDemoRoom), [55, 56]);
});

test('canFindAcross: same side finds, across the boundary only staff find', () => {
  assert.equal(canFindAcross(55, false, 56), true);
  assert.equal(canFindAcross(0, false, 1), true);
  assert.equal(canFindAcross(55, false, 0), false);
  assert.equal(canFindAcross(0, false, 55), false);
  assert.equal(canFindAcross(55, true, 0), true);
  assert.equal(canFindAcross(0, true, 55), true);
});

test('mayEnterRoom: a demo client only demo rooms, a regular one only the rest, staff any', () => {
  assert.equal(mayEnterRoom(55, true, false), true);
  assert.equal(mayEnterRoom(0, true, false), false);
  assert.equal(mayEnterRoom(0, false, false), true);
  assert.equal(mayEnterRoom(56, false, false), false);
  assert.equal(mayEnterRoom(56, false, true), true);
  assert.equal(mayEnterRoom(0, true, true), true);
});

test('roomDemoNotice: only for the demo rooms', () => {
  assert.equal(roomDemoNotice(55), 'This room is for demo players only.');
  assert.equal(roomDemoNotice(0), '');
});

test('isRankedRoom: the stored flag, except a demo room is never ranked', () => {
  assert.equal(isRankedRoom({ roomId: 0, ranked: true }), true);
  assert.equal(isRankedRoom({ roomId: 0, ranked: false }), false);
  assert.equal(isRankedRoom({ roomId: 55, ranked: true }), false);
  assert.equal(isRankedRoom({ roomId: 56, ranked: true }), false);
});
