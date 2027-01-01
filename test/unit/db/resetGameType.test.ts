/**
 * reset_game_type's effect (src/db/resetGameType.ts) - users_new/main.c's
 * reset_player_scores_by_game_type()/reset_order_scores_by_game_type(). See
 *'s G18.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openDatabase } from '../../../src/db/database';
import { OrderStore } from '../../../src/db/orderStore';
import { PlayerStore } from '../../../src/db/playerStore';
import { resetGameTypeScores, resetGameTypeTargetFromSelector } from '../../../src/db/resetGameType';
import { ensureScoreSet } from '../../../src/db/scoreSets';
import { GAME_NAMES } from '../../../src/protocol/constants';
import { ResetGameTypeTarget } from '../../../src/types';
import { TEST_PASSWORD_KEY } from '../../helpers/passwordKey';

function stores(): { players: PlayerStore; orders: OrderStore } {
  const db = openDatabase(':memory:');
  return { players: new PlayerStore(db, TEST_PASSWORD_KEY), orders: new OrderStore(db, TEST_PASSWORD_KEY) };
}

test('the wire selector: nonzero means every order, zero means every player (handle_reset_game_type_packet\'s `if (packet->order)`)', () => {
  assert.equal(resetGameTypeTargetFromSelector(0), ResetGameTypeTarget.Players);
  assert.equal(resetGameTypeTargetFromSelector(1), ResetGameTypeTarget.Orders);
  assert.equal(resetGameTypeTargetFromSelector(42), ResetGameTypeTarget.Orders);
  assert.equal(resetGameTypeTargetFromSelector(-1), ResetGameTypeTarget.Orders);
});

test('only rankedScoresByGameType[gameType] is zeroed - every other field, including the overall ranked score, is untouched (the original\'s scoring_datum_adjust_total() is an empty stub)', () => {
  const { players, orders } = stores();
  const player = players.create('alice', 'pw');
  const set = ensureScoreSet(player, 'MYTH2', 1);
  set.rankedScoresByGameType[7]!.points = 12;
  set.rankedScoresByGameType[7]!.gamesPlayed = 4;
  set.rankedScoresByGameType[8]!.points = 3;
  set.rankedScore.points = 50;
  set.unrankedScore.points = 9;
  players.update(player);

  assert.equal(resetGameTypeScores(players, orders, ResetGameTypeTarget.Players, 7, 'admin'), true);

  const stored = players.findByLogin('alice')!.scores.MYTH2!;
  assert.equal(stored.rankedScoresByGameType[7]!.points, 0);
  assert.equal(stored.rankedScoresByGameType[7]!.gamesPlayed, 0);
  assert.equal(stored.rankedScoresByGameType[8]!.points, 3);
  assert.equal(stored.rankedScore.points, 50);
  assert.equal(stored.unrankedScore.points, 9);
});

test('returns false and changes nothing for an out-of-range or non-integer game type', () => {
  const { players, orders } = stores();
  const player = players.create('alice', 'pw');
  ensureScoreSet(player, 'MYTH2', 1).rankedScoresByGameType[0]!.points = 5;
  players.update(player);

  for (const gameType of [-1, 16, 1.5, Number.NaN]) {
    assert.equal(resetGameTypeScores(players, orders, ResetGameTypeTarget.Players, gameType, 'admin'), false, String(gameType));
  }
  assert.equal(players.findByLogin('alice')!.scores.MYTH2!.rankedScoresByGameType[0]!.points, 5);
});

test('returns false when there are no records of the targeted kind, like the original\'s failing get_first_*_information()', () => {
  const { players, orders } = stores();
  players.create('alice', 'pw');
  assert.equal(resetGameTypeScores(players, orders, ResetGameTypeTarget.Orders, 0, 'admin'), false);
  assert.equal(resetGameTypeScores(players, orders, ResetGameTypeTarget.Players, 0, 'admin'), true);
});

test('a game given: only that game\'s sets are reset, in every player and order; none given resets every game', () => {
  const { players, orders } = stores();
  const alice = players.create('alice', 'pw');
  const bob = players.create('bob', 'pw');
  for (const game of ['MYTH1', 'MYTH2'] as const) ensureScoreSet(alice, game, 1).rankedScoresByGameType[3]!.points = 10;
  ensureScoreSet(bob, 'MYTH2', 1).rankedScoresByGameType[3]!.points = 20;
  players.update(alice);
  players.update(bob);
  const order = orders.create('Order', 'm', 'p', '', '', '');
  for (const game of GAME_NAMES) order.scores[game]!.rankedScoresByGameType[3]!.points = 5;
  orders.update(order);
  const points = (id: number, game: 'MYTH1' | 'MYTH2') => players.findById(id)!.scores[game]?.rankedScoresByGameType[3]!.points;

  assert.equal(resetGameTypeScores(players, orders, ResetGameTypeTarget.Players, 3, 'admin', 'MYTH2'), true);
  assert.equal(points(alice.playerId, 'MYTH2'), 0);
  assert.equal(points(bob.playerId, 'MYTH2'), 0);
  assert.equal(points(alice.playerId, 'MYTH1'), 10); // another game: untouched
  assert.equal(points(bob.playerId, 'MYTH1'), undefined); // and no set is created

  assert.equal(resetGameTypeScores(players, orders, ResetGameTypeTarget.Orders, 3, 'admin', 'MYTH3'), true);
  const after = orders.findById(order.orderId)!;
  assert.equal(after.scores.MYTH3!.rankedScoresByGameType[3]!.points, 0);
  assert.equal(after.scores.MYTH1!.rankedScoresByGameType[3]!.points, 5);

  assert.equal(resetGameTypeScores(players, orders, ResetGameTypeTarget.Players, 3, 'admin'), true);
  assert.equal(points(alice.playerId, 'MYTH1'), 0);
  assert.equal(resetGameTypeScores(players, orders, ResetGameTypeTarget.Orders, 3, 'admin'), true);
  for (const game of GAME_NAMES) assert.equal(orders.findById(order.orderId)!.scores[game]!.rankedScoresByGameType[3]!.points, 0);
});
