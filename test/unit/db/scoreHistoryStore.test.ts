/**
 * Score history (G47): the revisions db/scoreSetRows.ts's writeScoreSets records, the daily rank
 * snapshot, and db/scoreHistoryStore.ts's chart queries and their query plans.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { DatabaseSync, StatementSync } from 'node:sqlite';
import { openDatabase } from '../../../src/db/database';
import { OrderStore } from '../../../src/db/orderStore';
import { PlayerStore } from '../../../src/db/playerStore';
import { recomputeRankings } from '../../../src/db/rankingRecompute';
import { resetScoreSets } from '../../../src/db/scoreSets';
import { ScoreHistoryStore, unixDay } from '../../../src/db/scoreHistoryStore';
import { TEST_PASSWORD_KEY } from '../../helpers/passwordKey';
import { myth2, scoreSetOf } from '../../helpers/scores';

const DAY = 86400;
const DAY0 = 20000;

function setup(): { db: DatabaseSync; players: PlayerStore; orders: OrderStore; history: ScoreHistoryStore } {
  const db = openDatabase(':memory:');
  return { db, players: new PlayerStore(db, TEST_PASSWORD_KEY), orders: new OrderStore(db, TEST_PASSWORD_KEY), history: new ScoreHistoryStore(db) };
}

/** A scored_games row for a revision's game_id to point at. */
function insertScoredGame(db: DatabaseSync, id: number, scoredAt = DAY0 * DAY, classification = 2): void {
  db.prepare(`INSERT INTO scored_games (id, scored_at, room_id, classification, game, game_type, game_ended_code, version, time_limit, time_elapsed,
    number_of_players, number_of_teams, total_divisor) VALUES (?, ?, 0, ?, 'MYTH2', 0, 0, 0, 0, 0, 2, 2, 1)`).run(id, scoredAt, classification);
}

function revisionRows(db: DatabaseSync, table = 'player_score_revisions'): Record<string, unknown>[] {
  return db.prepare(`SELECT * FROM ${table} ORDER BY id`).all() as Record<string, unknown>[];
}

test('a new set (login) and an unchanged update write no revision', () => {
  const { db, players } = setup();
  const alice = players.create('alice', 'pw');
  myth2(alice);
  players.update(alice);
  players.update(alice);
  alice.name = 'Alice';
  players.update(alice);
  assert.deepEqual(revisionRows(db), []);
});

test('a rank-only change writes no revision, but is still stored', () => {
  const { db, players } = setup();
  const alice = players.create('alice', 'pw');
  myth2(alice).rankedScore.numericalRank = 4;
  myth2(alice).rankedScore.rank = 3;
  players.update(alice);
  assert.deepEqual(revisionRows(db), []);
  assert.equal(players.findById(alice.playerId)!.scores.MYTH2!.rankedScore.numericalRank, 4);
});

test('a progress change writes one revision per changed bucket with the full progress after it, and the cause', () => {
  const { db, players } = setup();
  const alice = players.create('alice', 'pw');
  const set = myth2(alice);
  players.update(alice);
  set.rankedScore.gamesPlayed = 1;
  set.rankedScore.wins = 1;
  set.rankedScore.points = 12;
  set.rankedScore.damageInflicted = 300;
  set.rankedScoresByGameType[3]!.gamesPlayed = 1;
  set.rankedScoresByGameType[3]!.points = 12;
  insertScoredGame(db, 77);
  players.update(alice, { kind: 'game', gameId: 77 });

  const rows = revisionRows(db);
  assert.equal(rows.length, 2);
  assert.deepEqual(rows.map((r) => [r.game, r.bucket, r.cause, r.game_id, r.actor]), [['MYTH2', -1, 'game', 77, null], ['MYTH2', 3, 'game', 77, null]]);
  assert.deepEqual([rows[0]!.games_played, rows[0]!.wins, rows[0]!.points, rows[0]!.damage_inflicted, rows[0]!.losses], [1, 1, 12, 300, 0]);
  assert.ok(Math.abs(Number(rows[0]!.at) - Date.now() / 1000) < 5);

  // Without a cause: 'other'.
  set.unrankedScore.gamesPlayed = 1;
  players.update(alice);
  assert.deepEqual(revisionRows(db).slice(2).map((r) => [r.bucket, r.cause]), [[-2, 'other']]);
});

test('a reset writes zeros with its cause and actor, only for buckets that had progress', () => {
  const { db, players, orders } = setup();
  const alice = players.create('alice', 'pw');
  myth2(alice).rankedScore.points = 50;
  myth2(alice).rankedScore.gamesPlayed = 2;
  players.update(alice);
  const before = revisionRows(db).length;
  resetScoreSets(alice);
  players.update(alice, { kind: 'reset', actor: 'admin' });
  const rows = revisionRows(db).slice(before);
  assert.deepEqual(rows.map((r) => [r.bucket, r.cause, r.actor, r.points, r.games_played, r.game_id]), [[-1, 'reset', 'admin', 0, 0, null]]);

  const order = orders.create('Clan', 'm', 'p', '', '', '');
  order.scores.MYTH2!.rankedScoresByGameType[2]!.points = 9;
  orders.update(order, { kind: 'reset_game_type', actor: 'webadmin 1.2.3.4:5' });
  assert.deepEqual(revisionRows(db, 'order_score_revisions').map((r) => [r.order_id, r.bucket, r.cause, r.actor, r.points]), [[order.orderId, 2, 'reset_game_type', 'webadmin 1.2.3.4:5', 9]]);
});

test('a set the record no longer has is deleted', () => {
  const { players } = setup();
  const alice = players.create('alice', 'pw');
  scoreSetOf(alice, 'MYTH1');
  myth2(alice);
  players.update(alice);
  delete alice.scores.MYTH1;
  players.update(alice);
  assert.deepEqual(Object.keys(players.findById(alice.playerId)!.scores), ['MYTH2']);
});

function played(players: PlayerStore, login: string, points: number): number {
  const record = players.create(login, 'pw');
  myth2(record).rankedScore.gamesPlayed = 1;
  myth2(record).rankedScore.points = points;
  players.update(record);
  return record.playerId;
}

test('rank snapshots: the first pass of a UTC day writes every played ranked bucket, later ones that day write nothing', () => {
  const { db, players, orders, history } = setup();
  const a = played(players, 'a', 30);
  const b = played(players, 'b', 10);
  const idle = players.create('idle', 'pw');
  myth2(idle);
  players.update(idle);
  orders.create('Clan', 'm', 'p', '', '', ''); // no games: not snapshotted
  recomputeRankings(players, orders);

  assert.equal(history.lastSnapshotDay(), undefined);
  assert.equal(history.takeRankSnapshots(DAY0 * DAY + 10), true);
  const rows = db.prepare('SELECT player_id, game, bucket, day, points, numerical_rank, population FROM player_rank_snapshots ORDER BY player_id').all();
  assert.deepEqual(rows.map((r) => ({ ...r })), [
    { player_id: a, game: 'MYTH2', bucket: -1, day: DAY0, points: 30, numerical_rank: 1, population: 3 },
    { player_id: b, game: 'MYTH2', bucket: -1, day: DAY0, points: 10, numerical_rank: 2, population: 3 },
  ]);
  assert.equal((db.prepare('SELECT COUNT(*) AS n FROM order_rank_snapshots').get() as { n: number }).n, 0);

  // Same day: nothing new, even though the points moved.
  const record = players.findById(a)!;
  myth2(record).rankedScore.points = 99;
  players.update(record);
  assert.equal(history.takeRankSnapshots(DAY0 * DAY + DAY - 1), false);
  assert.equal(history.snapshots('players', a, 'MYTH2', -1, 0)[0]!.points, 30);

  // The next day: a new row.
  assert.equal(history.takeRankSnapshots((DAY0 + 1) * DAY), true);
  assert.deepEqual(history.snapshots('players', a, 'MYTH2', -1, 0).map((s) => [s.day, s.points]), [[DAY0, 30], [DAY0 + 1, 99]]);
  assert.equal(history.lastSnapshotDay(), DAY0 + 1);
});

test('chart queries: revisions per bucket, trends, race and movers over snapshots, the revision log', () => {
  const { db, players, orders, history } = setup();
  insertScoredGame(db, 5);
  const a = played(players, 'a', 10);
  const b = played(players, 'b', 20);
  const c = played(players, 'c', 30);
  recomputeRankings(players, orders);
  history.takeRankSnapshots(DAY0 * DAY);

  // A week later a overtakes both.
  const record = players.findById(a)!;
  myth2(record).rankedScore.gamesPlayed = 2;
  myth2(record).rankedScore.points = 50;
  myth2(record).rankedScoresByGameType[1]!.gamesPlayed = 1;
  myth2(record).rankedScoresByGameType[1]!.points = 40;
  players.update(record, { kind: 'game', gameId: 5 });
  recomputeRankings(players, orders);
  history.takeRankSnapshots((DAY0 + 7) * DAY);

  const revisions = history.revisions('players', a, 'MYTH2', [-1, 1, 2], 0);
  assert.deepEqual(revisions.get(-1)!.map((r) => [r.points, r.gamesPlayed, r.cause]), [[10, 1, 'other'], [50, 2, 'game']]);
  assert.deepEqual(revisions.get(1)!.map((r) => r.points), [40]);
  assert.deepEqual(revisions.get(2), []);
  assert.deepEqual(history.revisedBuckets('players', a, 'MYTH2'), [-1, 1]);
  const now = Math.floor(Date.now() / 1000);
  assert.deepEqual([...history.revisionsBefore('players', a, 'MYTH2', [-1, 1, 2], now + 60)].map(([bucket, r]) => [bucket, r.points]), [[-1, 50], [1, 40]]);
  assert.deepEqual([...history.revisionsBefore('players', a, 'MYTH2', [-1], now - 60)], []);
  assert.deepEqual(history.revisions('players', a, 'MYTH2', [-1], Math.floor(Date.now() / 1000) + 60).get(-1), []);

  const trends = history.boardTrends('players', 'MYTH2', [a, b, c], 30);
  assert.deepEqual(trends.get(a), { points: [10, 50], rankChange: 2 });
  assert.deepEqual(trends.get(c), { points: [30, 30], rankChange: -1 });
  // Memoized until the next snapshot.
  assert.equal(history.boardTrends('players', 'MYTH2', [a, b, c], 30), trends);

  const log = history.revisionLog('players', a, 10);
  assert.deepEqual(log.map((r) => [r.bucket, r.cause, r.gameId, r.points, r.pointsChange]), [[1, 'game', 5, 40, null], [-1, 'game', 5, 50, 40], [-1, 'other', null, 10, null]]);
  assert.deepEqual(history.revisionLog('players', a, 1).length, 1);
});

test('the ▲/▼ compare the live rank with the week-old snapshot, so a later rerank the same day moves them', () => {
  const { players, orders, history } = setup();
  const a = played(players, 'a', 10);
  const b = played(players, 'b', 20);
  const c = played(players, 'c', 30);
  recomputeRankings(players, orders);
  history.takeRankSnapshots(DAY0 * DAY);
  recomputeRankings(players, orders);
  history.takeRankSnapshots((DAY0 + 7) * DAY);
  assert.deepEqual(history.boardTrends('players', 'MYTH2', [a, b, c], 30).get(a), { points: [10, 10], rankChange: 0 });
  assert.deepEqual([...history.rankChanges('players', 'MYTH2', -1)], []);

  // a overtakes both after the day's snapshot: the next rerank writes no snapshot, but moves the order and the ▲/▼.
  const record = players.findById(a)!;
  myth2(record).rankedScore.points = 50;
  players.update(record);
  recomputeRankings(players, orders);
  assert.equal(history.takeRankSnapshots((DAY0 + 7) * DAY + 7200), false);
  history.ranksChanged();
  const trends = history.boardTrends('players', 'MYTH2', [a, b, c], 30);
  assert.deepEqual(trends.get(a), { points: [10, 10], rankChange: 2 });
  assert.deepEqual(trends.get(c), { points: [30, 30], rankChange: -1 });
  const changes = history.rankChanges('players', 'MYTH2', -1);
  assert.deepEqual([a, b, c].map((id) => changes.get(id)), [2, -1, -1]);
});

test('activity counts: games per day, active players per day, an order\'s members\' games', () => {
  const { db, history } = setup();
  const insertPlayer = db.prepare(`INSERT INTO scored_game_report_players (game_id, reporter_id, slot, player_id, team_index, finished, time_played, units_killed, units_lost,
    points_killed, points_lost) VALUES (?, ?, ?, ?, 0, 1, 0, 0, 0, 0, 0)`);
  const insertResult = db.prepare(`INSERT INTO scored_game_results (game_id, player_id, bucket, team_index, won, last_place, leaver, team_size, team_rating, expected,
    rank_part, damage_part, repeat_factor, points_before, change, points_after) VALUES (?, ?, -1, 0, 1, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0)`);
  insertScoredGame(db, 1, DAY0 * DAY + 5);
  insertScoredGame(db, 2, DAY0 * DAY + 50);
  insertScoredGame(db, 3, (DAY0 + 1) * DAY, 3);
  for (const [game, players] of [[1, [1, 2]], [2, [2, 0x40000001]], [3, [3]]] as const) {
    players.forEach((player, slot) => {
      insertPlayer.run(game, 1, slot, player);
      insertPlayer.run(game, 2, slot, player); // the second reporter lists the same players
      insertResult.run(game, player);
    });
  }
  assert.deepEqual(history.gamesPerDay(DAY0).map((r) => ({ ...r })), [{ day: DAY0, count: 2 }, { day: DAY0 + 1, count: 1 }]);
  assert.deepEqual(history.gamesPerDay(DAY0 + 1).map((r) => ({ ...r })), [{ day: DAY0 + 1, count: 1 }]);
  assert.deepEqual(history.activePlayersPerDay(DAY0).map((r) => ({ ...r })), [{ day: DAY0, count: 2 }, { day: DAY0 + 1, count: 1 }]);
  // Members 2 and 3: game 1 and 2 on day 0; game 3 is an order game (classification 3), not counted.
  assert.deepEqual(history.memberGamesPerDay([2, 3], 'MYTH2', 0).map((r) => ({ ...r })), [{ day: DAY0, count: 2 }]);
  assert.deepEqual(history.memberGamesPerDay([], 'MYTH2', 0), []);
  assert.equal(unixDay(DAY0 * DAY + DAY - 1), DAY0);
});

/** Wraps `db` so every statement a store runs is recorded with its arguments. */
function recording(db: DatabaseSync): { db: DatabaseSync; seen: { sql: string; args: unknown[] }[] } {
  const seen: { sql: string; args: unknown[] }[] = [];
  const proxy = new Proxy(db, {
    get(target, key) {
      if (key !== 'prepare') return Reflect.get(target, key, target);
      return (sql: string) => {
        const statement = target.prepare(sql);
        return new Proxy(statement, {
          get(st, method) {
            const value = Reflect.get(st, method, st) as unknown;
            if (typeof value !== 'function' || !['all', 'get', 'run'].includes(String(method))) return typeof value === 'function' ? value.bind(st) : value;
            return (...args: unknown[]) => {
              seen.push({ sql, args });
              return (value as (...a: unknown[]) => unknown).apply(st, args);
            };
          },
        }) as StatementSync;
      };
    },
  });
  return { db: proxy, seen };
}

test('every chart query reads its history table through an index, never a full scan', () => {
  const { db } = setup();
  const { db: spied, seen } = recording(db);
  const history = new ScoreHistoryStore(spied);
  db.prepare(`INSERT INTO server_settings (key, value) VALUES ('rank_snapshot_day', ?)`).run(String(DAY0));
  for (const kind of ['players', 'orders'] as const) {
    history.revisions(kind, 1, 'MYTH2', [-1, 0, 1], 0);
    history.revisedBuckets(kind, 1, 'MYTH2');
    history.revisionsBefore(kind, 1, 'MYTH2', [-1], 100);
    history.snapshots(kind, 1, 'MYTH2', -1, 0);
    history.boardTrends(kind, 'MYTH2', [1, 2, 3], 30);
    history.rankChanges(kind, 'MYTH2', -1);
    history.revisionLog(kind, 1, 50);
    history.activeOwners(kind, 'MYTH2', -1, 0);
  }
  history.gamesPerDay(DAY0);
  history.activePlayersPerDay(DAY0);
  history.memberGamesPerDay([1, 2], 'MYTH2', 0);

  const queries = seen.filter(({ sql }) => /_score_revisions|_rank_snapshots|scored_game/.test(sql));
  assert.ok(queries.length >= 15, String(queries.length));
  for (const { sql, args } of queries) {
    const plan = (db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...(args as never[])) as { detail: string }[]).map((row) => row.detail);
    for (const step of plan) assert.doesNotMatch(step, /^SCAN (?!CONSTANT ROW|\(subquery)/, `${sql}\n${plan.join('\n')}`);
  }
});
