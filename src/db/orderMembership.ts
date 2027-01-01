/**
 * Joining and leaving an order, shared by the web-admin `join_order` command and the public
 * site. Membership is just `PlayerRecord.orderIndex` (0 = none), so a player is in at most one
 * order by construction; the rule enforced here is that joining never silently moves a player
 * out of the order they're in.
 */

import { MAXIMUM_ORDER_MEMBERS } from './constants';
import type { OrderRecord, PlayerRecord } from '../types';
import type { PlayerStore } from './playerStore';

/** Puts `player` in `order`. Throws a user-facing message when they're in an order already
 * (this one or another) or the order is full. The caller has already checked who's allowed. */
export function joinOrder(players: PlayerStore, order: OrderRecord, player: PlayerRecord): void {
  if (player.orderIndex !== 0) throw new Error('the player is already in an order; leave it first');
  if (players.membersOfOrder(order.orderId).length >= MAXIMUM_ORDER_MEMBERS) {
    throw new Error(`there are already ${MAXIMUM_ORDER_MEMBERS} members in the order`);
  }
  player.orderIndex = order.orderId;
  players.update(player);
}

export function leaveOrder(players: PlayerStore, player: PlayerRecord): void {
  player.orderIndex = 0;
  players.update(player);
}
