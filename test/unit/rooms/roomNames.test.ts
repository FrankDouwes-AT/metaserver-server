/**
 * Room names (porting-status.md G28b): a room's name is always room_names[roomId]
 * (room_new/remote_commands.c:90-122), the same table the Myth client uses to name a room from
 * its id - so it's derived, never stored.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ROOM_NAMES, roomLabel, roomName, roomWelcome } from '../../../src/rooms/roomNames';
import { COUNTRY_CODE_NAMES, roomCountryCode } from '../../../src/rooms/countries';

test('roomName indexes the 86-slot table by room id: the original 30 names, then the client list\'s regional rooms and unused slots', () => {
  assert.equal(ROOM_NAMES.length, 86);
  assert.equal(roomName(0), 'Ash');
  assert.equal(roomName(29), 'The Cloudspine');
  assert.equal(roomName(30), 'Argentina');
  assert.equal(roomName(33), 'UK');
  assert.equal(roomName(34), 'Australia'); // the banner's flag, not the string list's "England 2"
  assert.equal(roomName(54), 'Russia');
  assert.equal(roomName(61), 'unused');
  assert.equal(roomName(62), 'unused');
  assert.equal(roomName(85), 'unused');
});

test('roomName falls back to the numeric id past either end of the table', () => {
  assert.equal(roomName(86), '86');
  assert.equal(roomName(-1), '-1');
});

test('roomLabel shows the name with the id, or just the id when the room has no name', () => {
  assert.equal(roomLabel(0), 'Ash (0)');
  assert.equal(roomLabel(4), "Gonen's Bridge (4)");
  assert.equal(roomLabel(42), 'France 4 (42)');
  assert.equal(roomLabel(86), '86');
  assert.equal(roomLabel(-1), '-1');
});

test('roomWelcome greets by the room name, and says nothing for a room past the table or an unused slot', () => {
  assert.equal(roomWelcome(0), 'Welcome to Ash.');
  assert.equal(roomWelcome(31), 'Welcome to Brazil 1.');
  assert.equal(roomWelcome(62), '');
  assert.equal(roomWelcome(86), '');
  assert.equal(roomWelcome(-1), '');
});

test('every flagged room (30-54) is named after the country whose flag is on its banner, and the rest are unused', () => {
  for (let id = 30; id <= 54; id++) {
    const country = COUNTRY_CODE_NAMES[roomCountryCode(id)]!;
    assert.ok(roomName(id) === country || roomName(id).startsWith(`${country} `), `room ${id}: ${roomName(id)} vs ${country}`);
  }
  for (let id = 57; id < 86; id++) assert.equal(roomName(id), 'unused', `room ${id}`);
});

test('the demo rooms 55 and 56 are Willow Creek and Tandem, labelled with their id since 25 and 26 share the names', () => {
  assert.equal(roomName(55), 'Willow Creek');
  assert.equal(roomName(56), 'Tandem');
  assert.equal(roomLabel(55), 'Willow Creek (55)');
  assert.equal(roomWelcome(55), 'Welcome to Willow Creek.');
  assert.equal(ROOM_NAMES.length, 86);
});
