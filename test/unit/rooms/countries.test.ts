/**
 * A room's country comes from its id (rooms/countries.ts roomCountryCode), following the flag
 * on the retail room banner art, not the string list's names.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { COUNTRY_CODE_NAMES, roomCountryCode } from '../../../src/rooms/countries';

const code = (name: string): number => Number(Object.entries(COUNTRY_CODE_NAMES).find(([, n]) => n === name)![0]);

test('rooms 30-54 map to the flag on their banner', () => {
  const expected: [number, string][] = [
    [30, 'Argentina'], [31, 'Brazil'], [32, 'Brazil'], [33, 'UK'], [34, 'Australia'], [35, 'South Africa'],
    [36, 'Italy'], [37, 'Spain'], [38, 'New Zealand'], [39, 'France'], [42, 'France'], [43, 'Germany'],
    [46, 'Germany'], [47, 'Japan'], [49, 'Japan'], [50, 'Taiwan'], [51, 'Taiwan'], [52, 'Korea'], [53, 'Korea'], [54, 'Russia'],
  ];
  for (const [id, country] of expected) assert.equal(roomCountryCode(id), code(country), `room ${id} ${country}`);
});

test('the flag order is not the string list\'s name order: room 34 ("England 2") is Australia, not the UK', () => {
  assert.notEqual(roomCountryCode(34), code('UK'));
  assert.equal(roomCountryCode(34), code('Australia'));
});

test('every country in the table that has a flag on the art has a room; Middle East has none', () => {
  const used = new Set(Array.from({ length: 100 }, (_, id) => roomCountryCode(id)));
  for (const [codeText, name] of Object.entries(COUNTRY_CODE_NAMES)) {
    if (name === 'Any') continue;
    assert.equal(used.has(Number(codeText)), name !== 'Middle East', name);
  }
});

test('the original 30 rooms, the unflagged rooms 55-64 and ids past the table are open to everyone (0)', () => {
  for (const id of [0, 1, 29, 55, 61, 64, 85, 86, 200, -1]) assert.equal(roomCountryCode(id), 0, `room ${id}`);
});
