import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openDatabase } from '../../../src/db/database';
import { OrderStore } from '../../../src/db/orderStore';
import { PlayerStore } from '../../../src/db/playerStore';
import { ensureScoreSet, scoreSetFor } from '../../../src/db/scoreSets';
import { buildGameRankSummary, computeStatsRankSummary } from '../../../src/db/statsRankSummary';
import { TEST_PASSWORD_KEY } from '../../helpers/passwordKey';

test('computeStatsRankSummary (lean reads) equals the summary of the whole records, as the Stats reply built it per request', () => {
  const db = openDatabase(':memory:');
  const players = new PlayerStore(db, TEST_PASSWORD_KEY);
  const orders = new OrderStore(db, TEST_PASSWORD_KEY);
  const scores: [string, number, number][] = [['ash', 12, 300], ['bel', 30, 120], ['cor', 2, 900]];
  for (const [login, games, points] of scores) {
    const p = players.create(login, 'pw');
    p.name = `${login} the bold`;
    const set = ensureScoreSet(p, 'MYTH2', 1);
    set.rankedScore.gamesPlayed = games;
    set.rankedScore.points = points;
    set.rankedScoresByGameType[3]!.points = points / 2;
    players.update(p);
  }
  players.create('nomyth2', 'pw'); // no Myth II set: not counted
  const withSet = orders.create('Red', 'm', 'j', '', '', '');
  ensureScoreSet(withSet, 'MYTH2', 1).rankedScore.points = 50;
  orders.update(withSet);
  orders.create('Blue', 'm', 'j', '', '', ''); // no set: counted with an empty one
  const gone = orders.create('Gone', 'm', 'j', '', '', '');
  ensureScoreSet(gone, 'MYTH2', 1).rankedScore.points = 999;
  orders.update(gone);
  orders.delete(gone.orderId); // deleted: not counted

  const summary = computeStatsRankSummary(players, orders, 'MYTH2');
  assert.deepEqual(summary.players, buildGameRankSummary(players.all().flatMap((p) => (p.scores.MYTH2 ? [{ name: p.name, set: p.scores.MYTH2 }] : []))));
  assert.deepEqual(summary.orders, buildGameRankSummary(orders.all().map((o) => ({ name: o.name, set: scoreSetFor(o, 'MYTH2') }))));
  assert.equal(summary.players.total, 3);
  assert.equal(summary.orders.total, 2);
  assert.equal(summary.players.overall.topRankedPlayer, 'ash the bold', 'cor has more points but too few games (more than 3 rank first)');
  assert.equal(summary.orders.overall.points.best, 50);
});
