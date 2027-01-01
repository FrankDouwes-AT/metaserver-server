import { test } from 'node:test';
import assert from 'node:assert/strict';
import { minimumVersionsFromConfig } from '../../../src/auth/loginPolicy';

test('parses each MINIMUM_VERSION_<GAME> that is set', () => {
  assert.deepEqual(minimumVersionsFromConfig({ MINIMUM_VERSION_MYTH1: '1500', MINIMUM_VERSION_MYTH3: '0' }), { MYTH1: 1500, MYTH3: 0 });
});

test('a bad value throws', () => {
  for (const bad of ['abc', '-1', '1.5']) assert.throws(() => minimumVersionsFromConfig({ MINIMUM_VERSION_MYTH3: bad }), /MINIMUM_VERSION_MYTH3/);
});

test('the removed MINIMUM_APPLICATION_VERSION is ignored', () => {
  assert.deepEqual(minimumVersionsFromConfig({ MINIMUM_APPLICATION_VERSION: '2185' }), {});
});
