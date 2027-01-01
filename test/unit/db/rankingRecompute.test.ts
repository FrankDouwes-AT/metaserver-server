/**
 * Ranking/caste recompute I/O sweep - see src/db/rankingRecompute.ts and
 *
 */

import { mock, test } from 'node:test';
import assert from 'node:assert/strict';
import type { DatabaseSync } from 'node:sqlite';
import { openDatabase } from '../../../src/db/database';
import { OrderStore } from '../../../src/db/orderStore';
import { PlayerStore } from '../../../src/db/playerStore';
import { recomputeRankings, recomputeRankingsInChunks, scheduleRankingRecompute } from '../../../src/db/rankingRecompute';
import { Caste } from '../../../src/types';
import type { GameName } from '../../../src/types';
import { TEST_PASSWORD_KEY } from '../../helpers/passwordKey';
import { myth2, scoreSetOf } from '../../helpers/scores';
import { ensureScoreSet } from '../../../src/db/scoreSets';

function memoryDb(): DatabaseSync {
  return openDatabase(':memory:');
}

test('recompute writes rank/numericalRank back onto every player\'s overall ranked score', () => {
  const db = memoryDb();
  const players = new PlayerStore(db, TEST_PASSWORD_KEY);
  const orders = new OrderStore(db, TEST_PASSWORD_KEY);

  const winner = players.create('winner', 'pw');
  myth2(winner).rankedScore.gamesPlayed = 20;
  myth2(winner).rankedScore.points = 100;
  players.update(winner);

  const loser = players.create('loser', 'pw');
  myth2(loser).rankedScore.gamesPlayed = 20;
  myth2(loser).rankedScore.points = 10;
  players.update(loser);

  recomputeRankings(players, orders);

  const updatedWinner = players.findById(winner.playerId)!;
  const updatedLoser = players.findById(loser.playerId)!;
  assert.equal(myth2(updatedWinner).rankedScore.numericalRank, 1);
  assert.equal(myth2(updatedWinner).rankedScore.rank, Caste.Comet);
  assert.equal(myth2(updatedLoser).rankedScore.numericalRank, 2);
  assert.equal(myth2(updatedLoser).rankedScore.rank, Caste.Sun);
});

test('highestRank is never written, and a stale value is cleared (rank.c never assigns highest_rank)', () => {
  const db = memoryDb();
  const players = new PlayerStore(db, TEST_PASSWORD_KEY);
  const orders = new OrderStore(db, TEST_PASSWORD_KEY);

  const player = players.create('champ', 'pw');
  myth2(player).rankedScore.gamesPlayed = 20;
  myth2(player).rankedScore.points = 100;
  myth2(player).rankedScore.highestRank = Caste.Moon; // left over from an earlier recompute
  myth2(player).rankedScoresByGameType[3]!.highestRank = Caste.Sun;
  players.update(player);

  const order = orders.create('Order', 'm', 'j', '', '', '');
  myth2(order).rankedScore.highestRank = Caste.Comet;
  orders.update(order);

  recomputeRankings(players, orders);

  const updated = players.findById(player.playerId)!;
  assert.equal(myth2(updated).rankedScore.rank, Caste.Comet);
  assert.equal(myth2(updated).rankedScore.highestRank, 0);
  assert.equal(myth2(updated).rankedScoresByGameType[3]!.highestRank, 0);
  assert.equal(myth2(orders.findById(order.orderId)!).rankedScore.highestRank, 0);
});

test('unrankedScore is ranked like the ranked score, independently of it, and the ranks are stored', () => {
  const db = memoryDb();
  const players = new PlayerStore(db, TEST_PASSWORD_KEY);
  const orders = new OrderStore(db, TEST_PASSWORD_KEY);

  const strong = players.create('strong', 'pw');
  const weak = players.create('weak', 'pw');
  // The ranked order is the reverse of the unranked one.
  for (const [player, ranked, unranked] of [[strong, 10, 500], [weak, 400, 5]] as const) {
    myth2(player).rankedScore.gamesPlayed = 20;
    myth2(player).rankedScore.points = ranked;
    myth2(player).unrankedScore.gamesPlayed = 20;
    myth2(player).unrankedScore.points = unranked;
    players.update(player);
  }

  recomputeRankings(players, orders);

  const strongSet = myth2(players.findById(strong.playerId)!);
  const weakSet = myth2(players.findById(weak.playerId)!);
  assert.equal(strongSet.unrankedScore.numericalRank, 1);
  assert.equal(weakSet.unrankedScore.numericalRank, 2);
  assert.equal(strongSet.rankedScore.numericalRank, 2);
  assert.equal(weakSet.rankedScore.numericalRank, 1);
});

test('tournamentScore is ranked on its own, with a numerical rank only (no caste)', () => {
  const db = memoryDb();
  const players = new PlayerStore(db, TEST_PASSWORD_KEY);
  const orders = new OrderStore(db, TEST_PASSWORD_KEY);

  const strong = players.create('strong', 'pw');
  const weak = players.create('weak', 'pw');
  for (const [player, ranked, tournament] of [[strong, 10, 500], [weak, 400, 5]] as const) {
    myth2(player).rankedScore.gamesPlayed = 20;
    myth2(player).rankedScore.points = ranked;
    myth2(player).tournamentScore.gamesPlayed = 20;
    myth2(player).tournamentScore.points = tournament;
    players.update(player);
  }

  const averages = recomputeRankings(players, orders);

  const strongSet = myth2(players.findById(strong.playerId)!);
  const weakSet = myth2(players.findById(weak.playerId)!);
  assert.equal(strongSet.tournamentScore.numericalRank, 1);
  assert.equal(weakSet.tournamentScore.numericalRank, 2);
  assert.equal(strongSet.rankedScore.numericalRank, 2);
  assert.equal(strongSet.tournamentScore.rank, Caste.Dagger, 'no caste for the tournament ladder');
  assert.equal(averages.MYTH2.tournament, 252.5);
});

test('each of the 16 per-game-type buckets is ranked independently of the overall bucket and of each other', () => {
  const db = memoryDb();
  const players = new PlayerStore(db, TEST_PASSWORD_KEY);
  const orders = new OrderStore(db, TEST_PASSWORD_KEY);

  const a = players.create('a', 'pw');
  myth2(a).rankedScoresByGameType[0]!.gamesPlayed = 20;
  myth2(a).rankedScoresByGameType[0]!.points = 100; // best at game type 0
  myth2(a).rankedScoresByGameType[1]!.gamesPlayed = 20;
  myth2(a).rankedScoresByGameType[1]!.points = 10; // worst at game type 1
  players.update(a);

  const b = players.create('b', 'pw');
  myth2(b).rankedScoresByGameType[0]!.gamesPlayed = 20;
  myth2(b).rankedScoresByGameType[0]!.points = 10; // worst at game type 0
  myth2(b).rankedScoresByGameType[1]!.gamesPlayed = 20;
  myth2(b).rankedScoresByGameType[1]!.points = 100; // best at game type 1
  players.update(b);

  recomputeRankings(players, orders);

  const updatedA = players.findById(a.playerId)!;
  const updatedB = players.findById(b.playerId)!;
  assert.equal(myth2(updatedA).rankedScoresByGameType[0]!.numericalRank, 1);
  assert.equal(myth2(updatedA).rankedScoresByGameType[1]!.numericalRank, 2);
  assert.equal(myth2(updatedB).rankedScoresByGameType[0]!.numericalRank, 2);
  assert.equal(myth2(updatedB).rankedScoresByGameType[1]!.numericalRank, 1);
  // neither player has any games in the overall bucket, so both stay at the untouched default.
  assert.equal(myth2(updatedA).rankedScore.rank, Caste.Dagger);
});

test('per-game-type buckets get a numerical rank but never a caste, and a stale caste is cleared (rank.c:155 runs calculate_caste_breakpoints only in the players\' overall pass)', () => {
  const db = memoryDb();
  const players = new PlayerStore(db, TEST_PASSWORD_KEY);
  const orders = new OrderStore(db, TEST_PASSWORD_KEY);

  const a = players.create('a', 'pw');
  myth2(a).rankedScoresByGameType[0]!.gamesPlayed = 20;
  myth2(a).rankedScoresByGameType[0]!.points = 100; // would be Comet if castes were assigned here
  myth2(a).rankedScoresByGameType[5]!.rank = Caste.Moon; // left over from an earlier recompute
  players.update(a);

  recomputeRankings(players, orders);

  const updated = players.findById(a.playerId)!;
  assert.equal(myth2(updated).rankedScoresByGameType[0]!.numericalRank, 1);
  assert.equal(myth2(updated).rankedScoresByGameType[0]!.rank, 0);
  assert.equal(myth2(updated).rankedScoresByGameType[5]!.rank, 0);
});

test('orders get numerical ranks the same way as players', () => {
  const db = memoryDb();
  const players = new PlayerStore(db, TEST_PASSWORD_KEY);
  const orders = new OrderStore(db, TEST_PASSWORD_KEY);

  const strong = orders.create('Strong Order', 'm', 'j', '', '', '');
  myth2(strong).rankedScore.gamesPlayed = 20;
  myth2(strong).rankedScore.points = 100;
  orders.update(strong);

  const weak = orders.create('Weak Order', 'm', 'j', '', '', '');
  myth2(weak).rankedScore.gamesPlayed = 20;
  myth2(weak).rankedScore.points = 10;
  orders.update(weak);

  recomputeRankings(players, orders);

  assert.equal(myth2(orders.findById(strong.orderId)!).rankedScore.numericalRank, 1);
  assert.equal(myth2(orders.findById(weak.orderId)!).rankedScore.numericalRank, 2);
});

test('a deleted order takes no part in the ranking: the live orders rank as if it were not there', () => {
  const db = memoryDb();
  const players = new PlayerStore(db, TEST_PASSWORD_KEY);
  const orders = new OrderStore(db, TEST_PASSWORD_KEY);
  const make = (name: string, points: number) => {
    const order = orders.create(name, 'm', 'j', '', '', '');
    myth2(order).rankedScore.gamesPlayed = 20;
    myth2(order).rankedScore.points = points;
    orders.update(order);
    return order;
  };
  const gone = make('Gone', 900);
  const live = make('Live', 100);
  orders.delete(gone.orderId);
  assert.deepEqual(orders.allScoreSets().map((s) => s.id), [live.orderId]);

  recomputeRankings(players, orders);
  assert.equal(myth2(orders.findById(live.orderId)!).rankedScore.numericalRank, 1);
});

test('orders get numerical ranks but never a caste, overall or per game type', () => {
  const db = memoryDb();
  const players = new PlayerStore(db, TEST_PASSWORD_KEY);
  const orders = new OrderStore(db, TEST_PASSWORD_KEY);

  const order = orders.create('Strong Order', 'm', 'j', '', '', '');
  myth2(order).rankedScore.gamesPlayed = 20;
  myth2(order).rankedScore.points = 100; // would be Comet if castes were assigned here
  myth2(order).rankedScoresByGameType[2]!.gamesPlayed = 20;
  myth2(order).rankedScoresByGameType[2]!.points = 100;
  myth2(order).rankedScoresByGameType[7]!.rank = Caste.Sun; // stale
  orders.update(order);

  recomputeRankings(players, orders);

  const updated = orders.findById(order.orderId)!;
  assert.equal(myth2(updated).rankedScore.numericalRank, 1);
  assert.equal(myth2(updated).rankedScore.rank, 0);
  assert.equal(myth2(updated).rankedScoresByGameType[2]!.numericalRank, 1);
  assert.equal(myth2(updated).rankedScoresByGameType[2]!.rank, 0);
  assert.equal(myth2(updated).rankedScoresByGameType[7]!.rank, 0);
});


test('scheduleRankingRecompute reranks once at startup, then once per period until stopped (idle_userd\'s rerank, users_new/main.c:872-881)', () => {
  mock.timers.enable({ apis: ['setInterval'] });
  const db = memoryDb();
  const players = new PlayerStore(db, TEST_PASSWORD_KEY);
  const orders = new OrderStore(db, TEST_PASSWORD_KEY);
  const rankOf = (login: string) => myth2(players.findByLogin(login)!).rankedScore.numericalRank;
  // A new player's Myth II set starts at the bottom of the ladder (players with the set + 1, G30, D6).
  const join = (login: string) => {
    const player = players.create(login, 'pw');
    ensureScoreSet(player, 'MYTH2', players.countWithScores('MYTH2') + 1);
    players.update(player);
    return player;
  };
  try {
    // 'first' is created second and given points: only a rerank moves it up to 1.
    join('low');
    const first = join('first');
    myth2(first).rankedScore.gamesPlayed = 5;
    myth2(first).rankedScore.points = 10;
    players.update(first);
    assert.equal(rankOf('first'), 2);
    const stop = scheduleRankingRecompute(players, orders, 1000);
    // The original's last_rerank starts at 0, so its first pass runs straight away.
    assert.equal(rankOf('first'), 1);

    // A player added between passes keeps its creation-time position until the next one.
    const second = join('second');
    myth2(second).rankedScore.gamesPlayed = 10;
    myth2(second).rankedScore.points = 50;
    players.update(second);
    mock.timers.tick(999);
    assert.equal(rankOf('second'), 3);
    mock.timers.tick(1);
    assert.equal(rankOf('second'), 1);
    assert.equal(rankOf('first'), 2);

    stop();
    const third = join('third');
    myth2(third).rankedScore.gamesPlayed = 20;
    myth2(third).rankedScore.points = 99;
    players.update(third);
    mock.timers.tick(5000);
    assert.equal(rankOf('third'), 4, 'no passes after stop()');
  } finally {
    mock.timers.reset();
  }
});

test('recomputeRankings returns the Elo scoring averages: active players\' average points per bucket', () => {
  const db = memoryDb();
  const players = new PlayerStore(db, TEST_PASSWORD_KEY);
  const orders = new OrderStore(db, TEST_PASSWORD_KEY);
  for (const [login, points, gamesPlayed] of [['a', 100, 4], ['b', 500, 10], ['c', 9000, 3]] as const) {
    const p = players.create(login, 'pw');
    myth2(p).rankedScore.points = points;
    myth2(p).rankedScore.gamesPlayed = gamesPlayed;
    myth2(p).rankedScoresByGameType[2]!.points = points;
    myth2(p).rankedScoresByGameType[2]!.gamesPlayed = gamesPlayed;
    players.update(p);
  }
  const averages = recomputeRankings(players, orders);
  assert.equal(averages.MYTH2.total, 300); // 'c' is provisional
  assert.equal(averages.MYTH2.byGameType[2], 300);
  assert.equal(averages.MYTH2.byGameType[0], 0);
  assert.equal(averages.MYTH1.total, 0); // nobody has a Myth I set
  assert.equal(averages.MYTH3.byGameType[2], 0);
});

test('scheduleRankingRecompute hands every pass\'s scoring averages to its callback', () => {
  mock.timers.enable({ apis: ['setInterval'] });
  const db = memoryDb();
  const players = new PlayerStore(db, TEST_PASSWORD_KEY);
  const orders = new OrderStore(db, TEST_PASSWORD_KEY);
  try {
    const seen: number[] = [];
    const stop = scheduleRankingRecompute(players, orders, 1000, (averages) => seen.push(averages.MYTH2.total));
    assert.deepEqual(seen, [0]);
    const p = players.create('a', 'pw');
    myth2(p).rankedScore.points = 40;
    myth2(p).rankedScore.gamesPlayed = 4;
    players.update(p);
    mock.timers.tick(1000);
    assert.deepEqual(seen, [0, 40]);
    stop();
  } finally {
    mock.timers.reset();
  }
});

test('every game is ranked on its own: a Comet in MYTH1 is a Dagger in MYTH2, and the population is the players with the set', () => {
  const db = memoryDb();
  const players = new PlayerStore(db, TEST_PASSWORD_KEY);
  const orders = new OrderStore(db, TEST_PASSWORD_KEY);
  const ace = players.create('ace', 'pw');
  const rival = players.create('rival', 'pw');
  const casual = players.create('casual', 'pw');
  for (const [player, game, points, gamesPlayed] of [
    [ace, 'MYTH1', 100, 20],
    [rival, 'MYTH1', 10, 20],
    [ace, 'MYTH2', 0, 0], // the same account, a fresh set in another game
    [rival, 'MYTH2', 500, 30],
    [casual, 'MYTH2', 50, 20],
  ] as const) {
    const set = scoreSetOf(player, game);
    set.rankedScore.points = points;
    set.rankedScore.gamesPlayed = gamesPlayed;
  }
  for (const player of [ace, rival, casual]) players.update(player);

  recomputeRankings(players, orders);

  const rank = (name: string, game: GameName) => players.findByLogin(name)!.scores[game]!.rankedScore;
  assert.equal(rank('ace', 'MYTH1').numericalRank, 1);
  assert.equal(rank('ace', 'MYTH1').rank, Caste.Comet);
  assert.equal(rank('rival', 'MYTH1').numericalRank, 2);
  assert.equal(rank('ace', 'MYTH2').numericalRank, 3); // last of the 3 players in Myth II
  assert.equal(rank('ace', 'MYTH2').rank, Caste.Dagger); // no games there
  assert.equal(rank('rival', 'MYTH2').numericalRank, 1);
  assert.equal(rank('rival', 'MYTH2').rank, Caste.Comet);
  assert.equal(rank('casual', 'MYTH2').numericalRank, 2);
  assert.equal(players.findByLogin('casual')!.scores.MYTH1, undefined); // ranking creates no sets
  assert.equal(players.countWithScores('MYTH1'), 2);
  assert.equal(players.countWithScores('MYTH2'), 3);
});

test('orders are ranked per game too, from their own sets, and never get a caste', () => {
  const db = memoryDb();
  const players = new PlayerStore(db, TEST_PASSWORD_KEY);
  const orders = new OrderStore(db, TEST_PASSWORD_KEY);
  const strong = orders.create('Strong', 'm', 'j', '', '', '');
  const weak = orders.create('Weak', 'm', 'j', '', '', '');
  strong.scores.MYTH1!.rankedScore.gamesPlayed = 20;
  strong.scores.MYTH1!.rankedScore.points = 100;
  weak.scores.MYTH1!.rankedScore.gamesPlayed = 20;
  weak.scores.MYTH1!.rankedScore.points = 200;
  weak.scores.MYTH1!.rankedScore.rank = Caste.Sun; // stale
  orders.update(strong);
  orders.update(weak);

  recomputeRankings(players, orders);

  const strongAfter = orders.findById(strong.orderId)!;
  const weakAfter = orders.findById(weak.orderId)!;
  assert.equal(strongAfter.scores.MYTH1!.rankedScore.numericalRank, 2);
  assert.equal(weakAfter.scores.MYTH1!.rankedScore.numericalRank, 1);
  assert.equal(weakAfter.scores.MYTH1!.rankedScore.rank, Caste.Dagger);
  // Nothing played in Myth II: a tie, in creation order.
  assert.equal(strongAfter.scores.MYTH2!.rankedScore.numericalRank, 1);
  assert.equal(weakAfter.scores.MYTH2!.rankedScore.numericalRank, 2);
});

test('a rerank changes only ranks: a score written between the read and the write survives (rank-only writes)', () => {
  const db = memoryDb();
  const players = new PlayerStore(db, TEST_PASSWORD_KEY);
  const orders = new OrderStore(db, TEST_PASSWORD_KEY);
  const p = players.create('p', 'pw');
  scoreSetOf(p, 'MYTH1').rankedScore.gamesPlayed = 20;
  players.update(p);
  const realRead = players.allScoreSets.bind(players); // the pass's read
  let injected = false;
  players.allScoreSets = () => {
    const records = realRead();
    if (!injected) {
      injected = true;
      const live = players.findById(p.playerId)!; // a game scored while the pass is working
      live.scores.MYTH1!.rankedScore.points = 77;
      players.update(live);
    }
    return records;
  };
  recomputeRankings(players, orders);
  assert.ok(injected, 'the score was written between the read and the write');
  const after = players.findById(p.playerId)!.scores.MYTH1!.rankedScore;
  assert.equal(after.points, 77);
  assert.equal(after.numericalRank, 1);
});

test('a tie keeps player id order, as when the pass read whole records, even when the higher id\'s score rows were stored first', () => {
  const db = memoryDb();
  const players = new PlayerStore(db, TEST_PASSWORD_KEY);
  const orders = new OrderStore(db, TEST_PASSWORD_KEY);
  const alice = players.create('alice', 'pw');
  const bob = players.create('bob', 'pw');
  // Bob's Myth I set is stored before Alice's, so the score table's row order is bob, alice.
  for (const player of [bob, alice]) {
    const set = ensureScoreSet(player, 'MYTH1', 1);
    set.rankedScore.gamesPlayed = 20;
    set.rankedScore.points = 50;
    players.update(player);
  }
  assert.deepEqual(players.allScoreSets().map((s) => s.id), [alice.playerId, bob.playerId], 'the read is in id order');

  recomputeRankings(players, orders);
  const rankOf = (id: number): number => players.findById(id)!.scores.MYTH1!.rankedScore.numericalRank;
  assert.deepEqual([rankOf(alice.playerId), rankOf(bob.playerId)], [1, 2]);
});

test('tied orders keep name order, as orders.all() has always listed them (its scan follows the active-name index), not id order', () => {
  const db = memoryDb();
  const players = new PlayerStore(db, TEST_PASSWORD_KEY);
  const orders = new OrderStore(db, TEST_PASSWORD_KEY);
  // Created (ids) in reverse name order, all exactly tied.
  const made = ['Zulu', 'Mike', 'alpha'].map((name) => {
    const order = orders.create(name, 'm', 'j', '', '', '');
    myth2(order).rankedScore.gamesPlayed = 20;
    myth2(order).rankedScore.points = 50;
    orders.update(order);
    return order;
  });
  assert.deepEqual(orders.all().map((o) => o.name), ['alpha', 'Mike', 'Zulu']);
  assert.deepEqual(orders.allScoreSets().map((s) => s.id), orders.all().map((o) => o.orderId));

  recomputeRankings(players, orders);
  const rankOf = (name: string): number => myth2(orders.findById(made.find((o) => o.name === name)!.orderId)!).rankedScore.numericalRank;
  assert.deepEqual(['alpha', 'Mike', 'Zulu'].map(rankOf), [1, 2, 3]);
});

/** 11 players with distinct points (and an order they all belong to is not needed: orders are empty). */
function chunkFixture() {
  const db = memoryDb();
  const players = new PlayerStore(db, TEST_PASSWORD_KEY);
  const orders = new OrderStore(db, TEST_PASSWORD_KEY);
  for (let i = 1; i <= 11; i++) {
    const player = players.create(`p${i}`, 'pw');
    myth2(player).rankedScore.gamesPlayed = 20;
    myth2(player).rankedScore.points = (i * 37) % 101;
    players.update(player);
  }
  const ranks = () => players.all().map((p) => [p.playerId, myth2(p).rankedScore.rank, myth2(p).rankedScore.numericalRank]);
  return { db, players, orders, ranks };
}

test('recomputeRankingsInChunks gives the synchronous pass\'s ranks and averages for chunk sizes 1, 7 and more than the rows (performance-wins.md P11)', async () => {
  const sync = chunkFixture();
  const expectedAverages = recomputeRankings(sync.players, sync.orders);
  const expected = sync.ranks();
  for (const chunk of [1, 7, 100]) {
    const fixture = chunkFixture();
    const averages = await recomputeRankingsInChunks(fixture.players, fixture.orders, chunk);
    assert.deepEqual(fixture.ranks(), expected, `chunk ${chunk}`);
    assert.deepEqual(averages, expectedAverages, `chunk ${chunk}`);
  }
});

test('recomputeRankingsInChunks writes in several turns, keeps a score changed between chunks, and stops between chunks when told to', async () => {
  const { players, orders } = chunkFixture();
  let turns = 0;
  const lateGame = players.findByLogin('p1')!;
  const promise = recomputeRankingsInChunks(players, orders, 4, () => {
    turns++;
    if (turns === 2) {
      // A game scored between chunks.
      const fresh = players.findByLogin('p1')!;
      myth2(fresh).rankedScore.points += 1000;
      players.update(fresh);
    }
    return false;
  });
  await promise;
  assert.ok(turns >= 3, 'the 11 players took more than one chunk');
  assert.equal(myth2(players.findByLogin('p1')!).rankedScore.points, (37 % 101) + 1000, 'the points written meanwhile survive');
  assert.ok(lateGame);

  const stopped = chunkFixture();
  let calls = 0;
  const result = await recomputeRankingsInChunks(stopped.players, stopped.orders, 4, () => ++calls > 1);
  assert.equal(result, undefined);
  const expectedFixture = chunkFixture();
  recomputeRankings(expectedFixture.players, expectedFixture.orders);
  const expected = expectedFixture.ranks();
  assert.deepEqual(stopped.ranks().slice(0, 4), expected.slice(0, 4), 'the first chunk was written');
  assert.notDeepEqual(stopped.ranks(), expected, 'the rest was not');
});
