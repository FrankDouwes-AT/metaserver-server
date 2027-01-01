/**
 * Order expiry sweep - ported from users_new/main.c's idle_userd() daily maintenance block.
 * An order that drops below MINIMUM_NUMBER_OF_PLAYERS_IN_ORDER members starts a countdown
 * (OrderRecord.initialDateBelowThreeMembers); once that countdown has been running for
 * TIME_TO_EXPIRE_ORDER_SECONDS, the order is soft-deleted (mark_order_as_unused() in the
 * original, OrderStore.delete() here).
 *
 * Faithfully reproduces the original's quirk: initial_date_below_three_members is never
 * reset back to 0 if membership climbs back to 3+ before the countdown expires - the next
 * time it dips below 3, the original countdown (not a fresh one) resumes, which can expire
 * the order almost immediately.
 *
 * A no-op when `enabled` is false (ORDER_EXPIRY_ENABLED).
 */

import { MINIMUM_NUMBER_OF_PLAYERS_IN_ORDER, ORDER_EXPIRY_ENABLED, TIME_TO_EXPIRE_ORDER_SECONDS } from './constants';
import type { OrderStore } from './orderStore';
import type { PlayerStore } from './playerStore';

export function sweepExpiredOrders(
  orders: OrderStore,
  players: PlayerStore,
  nowSeconds = Math.floor(Date.now() / 1000),
  enabled = ORDER_EXPIRY_ENABLED,
): void {
  if (!enabled) return;
  for (const order of orders.all()) {
    if (players.membersOfOrder(order.orderId).length >= MINIMUM_NUMBER_OF_PLAYERS_IN_ORDER) continue;

    if (!order.initialDateBelowThreeMembers) {
      order.initialDateBelowThreeMembers = nowSeconds;
      orders.update(order);
    } else if (nowSeconds - order.initialDateBelowThreeMembers > TIME_TO_EXPIRE_ORDER_SECONDS) {
      orders.delete(order.orderId);
    }
  }
}
