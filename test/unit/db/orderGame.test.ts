/** Order games (src/db/orderGame.ts): which games score the orders, and the reduction to one slot per order. */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildOrderGame, MINIMUM_ORDER_GAME_TEAM_SIZE } from '../../../src/db/orderGame';
import { applyGameEvaluation, evaluateGame, TOTAL_SCORE_BUCKET } from '../../../src/db/gameEvaluator';
import { createScoreSet } from '../../../src/db/scoreSets';
import { GameEndedCode } from '../../../src/types';
import type { ScoredGame, ScoredGamePlayer, ScoreSet } from '../../../src/types';

const GUEST = 0x40000001;

function slot(playerId: number, teamIndex: number, extra: Partial<ScoredGamePlayer> = {}): ScoredGamePlayer {
  return { playerId, teamIndex, finished: true, pointsKilled: 0, pointsLost: 0, unitsKilled: 0, unitsLost: 0, ...extra };
}

function gameOf(players: ScoredGamePlayer[], places: number[], rosterIds = players.map((p) => p.playerId)): ScoredGame {
  return { gameEndedCode: GameEndedCode.Normally, timeElapsed: 9000, gameScoring: 0, numberOfTeams: places.length, teamPlaces: places, players, rosterIds };
}

// Players 1-3 and 11 are order 10, 4-6 order 20, 7-9 order 30; 12 is in no order.
const ORDERS = new Map([[1, 10], [2, 10], [3, 10], [11, 10], [13, 10], [14, 10], [15, 10], [4, 20], [5, 20], [6, 20], [7, 30], [8, 30], [9, 30], [12, 0]]);

/** One slot per id, all on `teamIndex`. */
const team = (ids: number[], teamIndex: number, extra: Partial<ScoredGamePlayer> = {}): ScoredGamePlayer[] => ids.map((id) => slot(id, teamIndex, extra));

test('buildOrderGame: one slot per order, standing for its members: their count as size, damage summed, finished if any member finished', () => {
  const game = gameOf(
    [slot(1, 0, { pointsKilled: 300, pointsLost: 100 }), slot(2, 0, { pointsKilled: 200, pointsLost: 50, finished: false }), slot(3, 0), ...team([4, 5], 1, { pointsLost: 200 }), slot(6, 1, { finished: false })],
    [0, 1],
  );
  const built = buildOrderGame(game, ORDERS)!;
  assert.deepEqual(built.players, [
    { playerId: 10, teamIndex: 0, finished: true, pointsKilled: 500, pointsLost: 150, unitsKilled: 0, unitsLost: 0, size: 3 },
    { playerId: 20, teamIndex: 1, finished: true, pointsKilled: 0, pointsLost: 400, unitsKilled: 0, unitsLost: 0, size: 3 },
  ]);
  assert.deepEqual(built.rosterIds, [10, 20]);
  assert.deepEqual(built.teamPlaces, [0, 1]);
  assert.equal(buildOrderGame(gameOf([...team([1, 2, 3], 0, { finished: false }), ...team([4, 5, 6], 1)], [0, 1]), ORDERS)!.players[0]!.finished, false);
});

test('buildOrderGame: the members\' units are summed like their damage', () => {
  const game = gameOf([slot(1, 0, { unitsKilled: 30, unitsLost: 5 }), slot(2, 0, { unitsKilled: 12, unitsLost: 7 }), slot(3, 0), ...team([4, 5, 6], 1, { unitsLost: 10 })], [0, 1]);
  const built = buildOrderGame(game, ORDERS)!;
  assert.deepEqual(built.players.map((p) => [p.unitsKilled, p.unitsLost]), [[42, 12], [0, 30]]);
});

test('buildOrderGame: at least MINIMUM_ORDER_GAME_TEAM_SIZE (3) members of an order on its team', () => {
  assert.equal(MINIMUM_ORDER_GAME_TEAM_SIZE, 3);
  assert.equal(buildOrderGame(gameOf([...team([1, 2], 0), ...team([4, 5, 6], 1)], [0, 1]), ORDERS), null, 'two members');
  assert.equal(buildOrderGame(gameOf([...team([1, 2, 3], 0), ...team([4, 5], 1)], [0, 1]), ORDERS), null, 'the other team has two');
  assert.equal(buildOrderGame(gameOf([slot(1, 0), slot(4, 1)], [0, 1]), ORDERS), null, 'a duel');
  assert.equal(buildOrderGame(gameOf([slot(1, 0), slot(1, 0), slot(1, 0), ...team([4, 5, 6], 1)], [0, 1]), ORDERS), null, 'duplicate slots of one player count once');
  assert.ok(buildOrderGame(gameOf([...team([1, 2, 3, 11], 0), ...team([4, 5, 6], 1)], [0, 1]), ORDERS), 'more than three');
});

test('buildOrderGame: not a valid order game when a team is not one order\'s members, an order is on two teams, or there are fewer than two teams', () => {
  const places = [0, 1];
  const home = team([1, 2, 3], 0);
  const rival = team([4, 5, 6], 1);
  assert.equal(buildOrderGame(gameOf([...home, ...rival, slot(7, 1)], places), ORDERS), null, 'two orders on one team');
  assert.equal(buildOrderGame(gameOf([...home, ...rival, slot(12, 1)], places), ORDERS), null, 'a player in no order');
  assert.equal(buildOrderGame(gameOf([...home, ...rival, slot(GUEST, 1)], places), ORDERS), null, 'a guest');
  assert.equal(buildOrderGame(gameOf([...home, ...rival, slot(99, 1)], places), ORDERS), null, 'no record');
  assert.equal(buildOrderGame(gameOf(home, [0]), ORDERS), null, 'one team');
  assert.equal(buildOrderGame(gameOf([...home, ...team([13, 14, 15], 1)], places), ORDERS), null, 'the same order against itself');
  assert.equal(buildOrderGame(gameOf([...home, ...rival], places, [1, 2, 3, 4, 5]), ORDERS), null, 'a player off the roster');
  assert.ok(buildOrderGame(gameOf([...team([1, 2, 3], 0), ...rival, ...team([7, 8, 9], 2)], [0, 1, 2]), ORDERS), 'three orders');
  assert.ok(buildOrderGame(gameOf([...team([1, 2, 3], 0), ...team([4, 5, 6], 5)], [0, 0, 0, 0, 0, 1]), ORDERS), 'sparse team slots');
});

function setsFor(points: Record<number, number>): Map<number, ScoreSet> {
  return new Map(Object.entries(points).map(([id, p]) => {
    const set = createScoreSet();
    set.rankedScore.points = p;
    set.rankedScore.gamesPlayed = 10;
    return [Number(id), set];
  }));
}

test('the orders are scored by the normal rules: the winner gains, the loser loses, team size is the member count', () => {
  const players = [slot(1, 0, { pointsKilled: 900, pointsLost: 100 }), slot(2, 0), slot(3, 0), slot(11, 0), ...team([4, 5, 6], 1, { pointsKilled: 100, pointsLost: 900 })];
  const built = buildOrderGame(gameOf(players, [0, 1]), ORDERS)!;
  const sets = setsFor({ 10: 300, 20: 300 });
  const averages = { total: 300, unranked: 300, tournament: 300, byGameType: Array.from({ length: 16 }, () => 300) };
  const evaluation = evaluateGame(built, sets, averages);
  const win = evaluation.results.find((r) => r.playerId === 10 && r.bucket === TOTAL_SCORE_BUCKET)!;
  const loss = evaluation.results.find((r) => r.playerId === 20 && r.bucket === TOTAL_SCORE_BUCKET)!;
  assert.equal(win.teamSize, 4);
  assert.equal(loss.teamSize, 3);
  assert.ok(win.expected > 0.5, 'the bigger order is favoured, as a bigger team would be');
  assert.ok(win.change > 0 && loss.change < 0);
  assert.deepEqual(applyGameEvaluation(built, sets, evaluation).sort(), [10, 20]);
  assert.equal(sets.get(10)!.rankedScore.wins, 1);
  assert.equal(sets.get(20)!.rankedScore.losses, 1);
  assert.equal(sets.get(10)!.rankedScore.gamesPlayed, 11);
});
