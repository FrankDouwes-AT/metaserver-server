import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openDatabase } from '../../../src/db/database';
import { MapScoreFactorStore } from '../../../src/db/mapScoreFactorStore';

test('factorFor(): the window decides, an exact map name matches, the latest window wins', () => {
  const store = new MapScoreFactorStore(openDatabase(':memory:'));
  store.replaceAll([
    { mapName: 'Oranges', factor: 1.5, startsAt: 100, endsAt: 200, ref: 1 },
    { mapName: 'Oranges', factor: 2, startsAt: 150, endsAt: null, ref: 2 },
    { mapName: 'Shiver', factor: 3, startsAt: 0 },
  ]);
  assert.equal(store.factorFor('Oranges', 99), undefined, 'before the window');
  assert.equal(store.factorFor('Oranges', 120)?.ref, 1);
  assert.equal(store.factorFor('Oranges', 160)?.ref, 2, 'the later window wins while both are open');
  assert.equal(store.factorFor('Oranges', 250)?.ref, 2, 'no end');
  assert.equal(store.factorFor('oranges', 120), undefined, 'exact match only');
  assert.equal(store.factorFor('', 120), undefined);
  assert.equal(store.factorFor('Shiver', 5)?.factor, 3);
});

test('replaceAll() replaces the whole list and refuses a bad entry without changing anything', () => {
  const store = new MapScoreFactorStore(openDatabase(':memory:'));
  store.replaceAll([{ mapName: 'A', factor: 1.5, startsAt: 1 }]);
  assert.throws(() => store.replaceAll([{ mapName: 'B', factor: 0.5, startsAt: 1 }]), /between 1 and/);
  assert.throws(() => store.replaceAll([{ mapName: '', factor: 2, startsAt: 1 }]), /mapName is required/);
  assert.throws(() => store.replaceAll([{ mapName: 'B', factor: 99, startsAt: 1 }]), /between 1 and/);
  assert.deepEqual(store.all().map((f) => f.mapName), ['A']);
  assert.deepEqual(store.replaceAll([]), []);
});
