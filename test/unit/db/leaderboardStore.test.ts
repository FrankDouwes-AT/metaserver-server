/** PlayerStore/OrderStore rankedTop + rankedEntry (the homepage leaderboard, leaderboard-plan.md). */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openDatabase } from '../../../src/db/database';
import { OrderStore } from '../../../src/db/orderStore';
import { PlayerStore } from '../../../src/db/playerStore';
import { ensureScoreSet } from '../../../src/db/scoreSets';
import { TEST_PASSWORD_KEY } from '../../helpers/passwordKey';
import type { GameName } from '../../../src/types';

function stores(): { players: PlayerStore; orders: OrderStore } {
  const db = openDatabase(':memory:');
  return { players: new PlayerStore(db, TEST_PASSWORD_KEY), orders: new OrderStore(db, TEST_PASSWORD_KEY) };
}

function seedPlayer(players: PlayerStore, login: string, game: GameName, numericalRank: number, gamesPlayed: number, points = 0): void {
  const record = players.create(login, 'pw');
  const set = ensureScoreSet(record, game, 1);
  set.rankedScore.numericalRank = numericalRank;
  set.rankedScore.gamesPlayed = gamesPlayed;
  set.rankedScore.points = points;
  set.rankedScore.wins = 3;
  set.rankedScore.losses = 2;
  players.update(record);
}

test('players: ordered by stored rank, rank 0 last, ties by login, only players with games in the game', () => {
  const { players } = stores();
  seedPlayer(players, 'carol', 'MYTH2', 2, 5, 40);
  seedPlayer(players, 'bob', 'MYTH2', 1, 5, 50);
  seedPlayer(players, 'dave', 'MYTH2', 0, 1);
  seedPlayer(players, 'alice', 'MYTH2', 2, 1);
  seedPlayer(players, 'idle', 'MYTH2', 1, 0);
  seedPlayer(players, 'other', 'MYTH1', 1, 9);
  assert.deepEqual(players.rankedTop('MYTH2', 10).map((r) => [r.name, r.numericalRank]), [['bob', 1], ['alice', 2], ['carol', 2], ['dave', 0]]);
  assert.deepEqual(players.rankedTop('MYTH2', 2).map((r) => r.name), ['bob', 'alice']);
  assert.deepEqual(players.rankedTop('MYTH1', 10).map((r) => r.name), ['other']);
  const bob = players.rankedTop('MYTH2', 1)[0]!;
  assert.equal(bob.points, 50);
});

test('players: rankedEntry is the one row, or undefined without games or without a set', () => {
  const { players } = stores();
  seedPlayer(players, 'bob', 'MYTH2', 7, 5);
  seedPlayer(players, 'idle', 'MYTH2', 1, 0);
  const idle = players.findByLogin('idle')!.playerId;
  assert.equal(players.rankedEntry(players.findByLogin('bob')!.playerId, 'MYTH2')?.numericalRank, 7);
  assert.equal(players.rankedEntry(idle, 'MYTH2'), undefined);
  assert.equal(players.rankedEntry(players.findByLogin('bob')!.playerId, 'MYTH3'), undefined);
});

test('orders: games filter, deleted excluded, rank 0 last', () => {
  const { players, orders } = stores();
  const make = (name: string, rank: number, games: number) => {
    const order = orders.create(name, 'm', 'j', '', '', '');
    order.scores.MYTH2!.rankedScore.numericalRank = rank;
    order.scores.MYTH2!.rankedScore.gamesPlayed = games;
    orders.update(order);
    return order;
  };
  const red = make('Red', 2, 4);
  make('Blue', 1, 4);
  make('Fresh', 0, 1);
  make('Idle', 1, 0);
  const gone = make('Gone', 1, 4);
  orders.delete(gone.orderId);
  const member = players.create('bob', 'pw');
  member.orderIndex = red.orderId;
  players.update(member);

  const top = orders.rankedTop('MYTH2', 10);
  assert.deepEqual(top.map((r) => r.name), ['Blue', 'Red', 'Fresh']);
  assert.equal(orders.rankedEntry(red.orderId, 'MYTH2')?.name, 'Red');
  assert.equal(orders.rankedEntry(gone.orderId, 'MYTH2'), undefined);
  assert.equal(orders.rankedTop('MYTH1', 10).length, 0);
});
