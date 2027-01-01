/**
 * Ported semantics from users_new/orders.c Membership is
 * NOT stored here (covered in playerStore.test.ts's membersOfOrder test); this only covers
 * the order record's own lifecycle.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { openDatabase } from '../../../src/db/database';
import { OrderStore } from '../../../src/db/orderStore';
import { GAME_NAMES } from '../../../src/protocol/constants';
import { TEST_PASSWORD_KEY } from '../../helpers/passwordKey';

function memoryDb(): DatabaseSync {
  return openDatabase(':memory:');
}

function tempDbFile(): { file: string; cleanup: () => void } {
  const dir = mkdtempSync(join(tmpdir(), 'metaserver-orderstore-'));
  return { file: join(dir, 'metaserver.db'), cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

test('create: assigns sequential ids and rejects a duplicate (non-deleted) name', () => {
  const store = new OrderStore(memoryDb(), TEST_PASSWORD_KEY);
  const a = store.create('Order A', 'maint', 'member', 'http://a', 'a@x.com', 'motto');
  const b = store.create('Order B', 'maint', 'member', 'http://b', 'b@x.com', 'motto');
  assert.equal(a.orderId, 1);
  assert.equal(b.orderId, 2);
  assert.throws(() => store.create('Order A', 'x', 'y', 'z', 'w', 'v'));
});

test('create: the founder is stored and read back; 0 when none is given', () => {
  const store = new OrderStore(memoryDb(), TEST_PASSWORD_KEY);
  const founded = store.create('Founded', 'm', 'j', '', '', '', '', undefined, 7);
  const plain = store.create('Plain', 'm', 'j', '', '', '');
  assert.equal(store.findById(founded.orderId)!.founderId, 7);
  assert.equal(store.findById(plain.orderId)!.founderId, 0);
});

test('findByName: case-insensitive', () => {
  const store = new OrderStore(memoryDb(), TEST_PASSWORD_KEY);
  store.create('Order Of X', 'm', 'j', 'u', 'e', 'motto');
  assert.ok(store.findByName('order of x'));
  assert.ok(store.findByName('ORDER OF X'));
});

test('update: persists and survives reload', () => {
  const { file, cleanup } = tempDbFile();
  try {
    const store = new OrderStore(openDatabase(file), TEST_PASSWORD_KEY);
    const order = store.create('Order', 'm', 'j', 'http://old', 'old@x.com', 'old motto');
    order.url = 'http://new';
    order.motto = 'new motto';
    store.update(order);

    const reloaded = new OrderStore(openDatabase(file), TEST_PASSWORD_KEY);
    const found = reloaded.findByName('Order')!;
    assert.equal(found.url, 'http://new');
    assert.equal(found.motto, 'new motto');
  } finally {
    cleanup();
  }
});

test('delete: soft-deletes - freed from name lookup and all(), but its id is never reused', () => {
  const store = new OrderStore(memoryDb(), TEST_PASSWORD_KEY);
  const order = store.create('Order', 'm', 'j', 'u', 'e', 'motto');
  store.delete(order.orderId);

  assert.equal(store.findByName('Order'), undefined);
  assert.equal(store.all().find((o) => o.orderId === order.orderId), undefined);

  const next = store.create('Different Order', 'm', 'j', 'u', 'e', 'motto');
  assert.equal(next.orderId, 2); // not reused, even though order 1 is gone
});

test('delete: the name becomes available again for a new order', () => {
  const store = new OrderStore(memoryDb(), TEST_PASSWORD_KEY);
  const original = store.create('Order', 'm', 'j', 'u', 'e', 'motto');
  store.delete(original.orderId);

  const recreated = store.create('Order', 'm2', 'j2', 'u2', 'e2', 'motto2');
  assert.equal(recreated.name, 'Order');
  assert.notEqual(recreated.orderId, original.orderId);
});

test('all(): excludes deleted orders', () => {
  const store = new OrderStore(memoryDb(), TEST_PASSWORD_KEY);
  const keep = store.create('Keep', 'm', 'j', 'u', 'e', 'motto');
  const gone = store.create('Gone', 'm', 'j', 'u', 'e', 'motto');
  store.delete(gone.orderId);
  assert.deepEqual(
    store.all().map((o) => o.orderId),
    [keep.orderId],
  );
});

test('create: two different-original-casing names collide against the case-insensitive uniqueness index', () => {
  const store = new OrderStore(memoryDb(), TEST_PASSWORD_KEY);
  store.create('Foo', 'm', 'j', 'u', 'e', 'motto');
  assert.throws(() => store.create('foo', 'm2', 'j2', 'u2', 'e2', 'motto2'));
});

test('update: score sets round-trip through order_scores across a reload, per game', () => {
  const { file, cleanup } = tempDbFile();
  try {
    const store = new OrderStore(openDatabase(file), TEST_PASSWORD_KEY);
    const order = store.create('Order', 'm', 'j', 'u', 'e', 'motto');
    order.scores.MYTH3!.rankedScoresByGameType[5]!.gamesPlayed = 8;
    order.scores.MYTH3!.rankedScoresByGameType[5]!.points = 24;
    order.scores.MYTH1!.rankedScore.points = 6;
    store.update(order);

    const reloaded = new OrderStore(openDatabase(file), TEST_PASSWORD_KEY);
    const found = reloaded.findByName('Order')!;
    assert.equal(found.scores.MYTH3!.rankedScoresByGameType[5]!.gamesPlayed, 8);
    assert.equal(found.scores.MYTH3!.rankedScoresByGameType[5]!.points, 24);
    assert.equal(found.scores.MYTH1!.rankedScore.points, 6);
    // untouched game types and games still read back as defaults, not missing/undefined.
    assert.equal(found.scores.MYTH3!.rankedScoresByGameType[0]!.gamesPlayed, 0);
    assert.equal(found.scores.MYTH3!.rankedScoresByGameType.length, 16);
    assert.equal(found.scores.MYTH2!.rankedScoresByGameType[5]!.points, 0);
  } finally {
    cleanup();
  }
});

test('create: an order has a set for every game, every bucket starting at numerical rank count+1, counting soft-deleted orders (regression - handle_create_order_packet, users_new/main.c:1643-1647)', () => {
  const store = new OrderStore(memoryDb(), TEST_PASSWORD_KEY);
  const buckets = (orderId: number) => {
    const o = store.findById(orderId)!;
    assert.deepEqual(Object.keys(o.scores).sort(), ['MYTH1', 'MYTH2', 'MYTH3']);
    return GAME_NAMES.flatMap((game) => {
      const set = o.scores[game]!;
      return [set.unrankedScore, set.rankedScore, ...set.rankedScoresByGameType].map((s) => s.numericalRank);
    });
  };
  const a = store.create('Order A', 'maint', 'member', '', '', '');
  store.delete(a.orderId);
  // get_order_count() is the db header's record count, which a soft delete doesn't lower.
  const b = store.create('Order B', 'maint', 'member', '', '', '');
  assert.ok(buckets(a.orderId).every((n) => n === 1));
  assert.ok(buckets(b.orderId).every((n) => n === 2));
});

test('color: stored on create and update, defaults to none, and reaches the ranking and leaderboard rows as an RgbColor', () => {
  const store = new OrderStore(memoryDb(), TEST_PASSWORD_KEY);
  const plain = store.create('Plain', 'm', 'j', '', '', '');
  const tinted = store.create('Tinted', 'm', 'j', '', '', '', '#3a7bd5');
  assert.equal(store.findById(plain.orderId)!.color, '');
  assert.equal(store.findById(tinted.orderId)!.color, '#3a7bd5');
  plain.color = '#ff0000';
  store.update(plain);
  assert.equal(store.findById(plain.orderId)!.color, '#ff0000');
  const entries = store.rankingEntries('MYTH2', -1);
  assert.deepEqual(entries.find((e) => e.id === tinted.orderId)!.color, { red: 0x3a * 257, green: 0x7b * 257, blue: 0xd5 * 257, flags: 0 });
});

test('create: an explicit founding date is stored and read back, none means now', () => {
  const store = new OrderStore(memoryDb(), TEST_PASSWORD_KEY);
  const old = store.create('Old', 'm', 'j', '', '', '', '', 946684800);
  const fresh = store.create('Fresh', 'm', 'j', '', '', '');
  assert.equal(store.findById(old.orderId)!.foundingDate, 946684800);
  assert.ok(Math.abs(store.findById(fresh.orderId)!.foundingDate - Date.now() / 1000) < 60);
});
