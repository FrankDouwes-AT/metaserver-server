/**
 * Ported from common/room_list_file.c's load_room_list() and
 * mythserver_rev74's HowTo.txt Section III for the format.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { formatApplicationFlags, parseRoomsList } from '../../../src/rooms/roomsList';
import { APPLICATION_TYPE_BY_NAME } from '../../../src/protocol/constants';

test('parses every field of a well-formed line', () => {
  const [room] = parseRoomsList('MYTH1|MYTH2 1 1 31 5 10 1');
  assert.deepEqual(room, {
    applicationFlags: APPLICATION_TYPE_BY_NAME.MYTH1! | APPLICATION_TYPE_BY_NAME.MYTH2!,
    roomId: 1,
    ranked: true,
    countryCode: 31,
    minimumCaste: 5,
    maximumCaste: 10,
    tournamentRoom: 1,
    films: false,
  });
});

test('a single application name (no |) still resolves its flag', () => {
  const [room] = parseRoomsList('MYTH3 2 0 0 -1 99 0');
  assert.equal(room!.applicationFlags, APPLICATION_TYPE_BY_NAME.MYTH3);
});

test('ranked=0 parses as false and tournament=0 as 0', () => {
  const [room] = parseRoomsList('MYTH 0 0 0 -1 99 0');
  assert.equal(room!.ranked, false);
  assert.equal(room!.tournamentRoom, 0);
});

test('the tournament field keeps its value, since 1-6 pick a tournament allow-list and above 6 hides the room', () => {
  assert.equal(parseRoomsList('MYTH2 0 0 0 -1 99 4')[0]!.tournamentRoom, 4);
  assert.equal(parseRoomsList('MYTH2 0 0 0 -1 99 9')[0]!.tournamentRoom, 9);
});

test('the room token MYTH means Myth I, II and III (room_list_file.c:52), unlike a client login\'s MYTH alias for Myth II', () => {
  const [room] = parseRoomsList('MYTH 0 0 0 -1 99 0');
  assert.equal(room!.applicationFlags, APPLICATION_TYPE_BY_NAME.MYTH1! | APPLICATION_TYPE_BY_NAME.MYTH2! | APPLICATION_TYPE_BY_NAME.MYTH3!);
  assert.equal(APPLICATION_TYPE_BY_NAME.MYTH, APPLICATION_TYPE_BY_NAME.MYTH2);
  assert.equal(formatApplicationFlags(room!.applicationFlags), 'MYTH1|MYTH2|MYTH3');
});

test('blank lines and #-prefixed comment lines are skipped', () => {
  const rooms = parseRoomsList(['# a comment', '', 'MYTH 0 0 0 -1 99 0', '', '# another comment'].join('\n'));
  assert.equal(rooms.length, 1);
});

test('an unknown application name contributes no flag bits, not an error', () => {
  const [room] = parseRoomsList('BOGUS 0 0 0 -1 99 0');
  assert.equal(room!.applicationFlags, 0);
});

test('throws on a line with the wrong number of fields', () => {
  assert.throws(() => parseRoomsList('MYTH 0 0 0 -1 99')); // missing tournament field
  assert.throws(() => parseRoomsList('MYTH 0 0 0 -1 99 0 extra'));
});

test('parses multiple rooms in file order', () => {
  const rooms = parseRoomsList(['MYTH 0 0 0 -1 99 0', 'MYTH1|MYTH2 1 0 0 -1 99 0'].join('\n'));
  assert.deepEqual(
    rooms.map((r) => r.roomId),
    [0, 1],
  );
});
