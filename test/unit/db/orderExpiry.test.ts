/**
 * Order expiry sweep - ported from users_new/main.c's idle_userd() daily maintenance block.
 * and src/db/orderExpiry.ts.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { DatabaseSync } from 'node:sqlite';
import { openDatabase } from '../../../src/db/database';
import { OrderStore } from '../../../src/db/orderStore';
import { PlayerStore } from '../../../src/db/playerStore';
import { sweepExpiredOrders } from '../../../src/db/orderExpiry';
import { TIME_TO_EXPIRE_ORDER_SECONDS } from '../../../src/db/constants';
import { TEST_PASSWORD_KEY } from '../../helpers/passwordKey';

function memoryDb(): DatabaseSync {
  return openDatabase(':memory:');
}

test('an order with 3+ members is left alone, countdown never started', () => {
  const db = memoryDb();
  const orders = new OrderStore(db, TEST_PASSWORD_KEY);
  const players = new PlayerStore(db, TEST_PASSWORD_KEY);
  const order = orders.create('Full Order', 'm', 'j', 'http://x', 'x@x.com', 'motto');
  for (let i = 0; i < 3; i++) {
    const p = players.create(`member${i}`, 'pw');
    p.orderIndex = order.orderId;
    players.update(p);
  }

  sweepExpiredOrders(orders, players, 1_000_000, true);

  assert.equal(orders.findById(order.orderId)!.initialDateBelowThreeMembers, 0);
});

test('an order that first drops below 3 members starts the countdown, but is not deleted yet', () => {
  const db = memoryDb();
  const orders = new OrderStore(db, TEST_PASSWORD_KEY);
  const players = new PlayerStore(db, TEST_PASSWORD_KEY);
  const order = orders.create('Thin Order', 'm', 'j', 'http://x', 'x@x.com', 'motto');

  sweepExpiredOrders(orders, players, 1_000_000, true);

  const updated = orders.findById(order.orderId)!;
  assert.equal(updated.initialDateBelowThreeMembers, 1_000_000);
  assert.ok(!updated.deleted);
});

test('an order below 3 members for longer than TIME_TO_EXPIRE_ORDER_SECONDS is soft-deleted', () => {
  const db = memoryDb();
  const orders = new OrderStore(db, TEST_PASSWORD_KEY);
  const players = new PlayerStore(db, TEST_PASSWORD_KEY);
  const order = orders.create('Doomed Order', 'm', 'j', 'http://x', 'x@x.com', 'motto');

  sweepExpiredOrders(orders, players, 1_000_000, true); // starts the countdown
  sweepExpiredOrders(orders, players, 1_000_000 + TIME_TO_EXPIRE_ORDER_SECONDS + 1, true); // and past it

  assert.equal(orders.findById(order.orderId)!.deleted, true);
});

test('the countdown is never reset once started, even if membership recovers to 3+ (matches the original\'s quirk)', () => {
  const db = memoryDb();
  const orders = new OrderStore(db, TEST_PASSWORD_KEY);
  const players = new PlayerStore(db, TEST_PASSWORD_KEY);
  const order = orders.create('Recovering Order', 'm', 'j', 'http://x', 'x@x.com', 'motto');

  sweepExpiredOrders(orders, players, 1_000_000, true); // starts the countdown at 1_000_000

  // membership recovers to 3+ - a sweep at this point leaves the countdown untouched...
  for (let i = 0; i < 3; i++) {
    const p = players.create(`member${i}`, 'pw');
    p.orderIndex = order.orderId;
    players.update(p);
  }
  sweepExpiredOrders(orders, players, 1_000_100, true);
  assert.equal(orders.findById(order.orderId)!.initialDateBelowThreeMembers, 1_000_000);

  // ...so when it dips below 3 again, the ORIGINAL countdown resumes instead of restarting.
  const member = players.membersOfOrder(order.orderId)[0]!;
  member.orderIndex = 0;
  players.update(member);
  sweepExpiredOrders(orders, players, 1_000_000 + TIME_TO_EXPIRE_ORDER_SECONDS + 1, true);

  assert.equal(orders.findById(order.orderId)!.deleted, true);
});

test('with expiry disabled, the sweep neither starts a countdown nor deletes anything', () => {
  const db = memoryDb();
  const orders = new OrderStore(db, TEST_PASSWORD_KEY);
  const players = new PlayerStore(db, TEST_PASSWORD_KEY);
  const stale = orders.create('Stale Order', 'm', 'j', 'http://x', 'x@x.com', 'motto');
  sweepExpiredOrders(orders, players, 1_000_000, true); // countdown already running
  const fresh = orders.create('Fresh Order', 'm', 'j', 'http://x', 'x@x.com', 'motto');

  sweepExpiredOrders(orders, players, 1_000_000 + TIME_TO_EXPIRE_ORDER_SECONDS + 1, false);

  assert.ok(!orders.findById(stale.orderId)!.deleted);
  assert.equal(orders.findById(fresh.orderId)!.initialDateBelowThreeMembers, 0);
});
