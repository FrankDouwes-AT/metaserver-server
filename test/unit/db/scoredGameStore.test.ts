/**
 * The Elo scoring's history tables (db/scoredGameStore.ts) and the database pieces that
 * shipped with them: the one-time ranked-score reset migration and nested transactions.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openDatabase, withTransaction } from '../../../src/db/database';
import { PlayerStore } from '../../../src/db/playerStore';
import { ScoredGameStore } from '../../../src/db/scoredGameStore';
import { TOTAL_SCORE_BUCKET, UNRANKED_SCORE_BUCKET } from '../../../src/db/gameEvaluator';
import { GameClassification, ScoredGameOutcome } from '../../../src/types';
import type { GameEvaluation, GameName, ScoredGameRecord, ScoredGameResult } from '../../../src/types';
import { standingsOf } from '../../helpers/standings';
import { TEST_PASSWORD_KEY } from '../../helpers/passwordKey';

const GUEST = 0x40000005;

function result(playerId: number, overrides: Partial<ScoredGameResult> = {}): ScoredGameResult {
  return {
    playerId,
    bucket: TOTAL_SCORE_BUCKET,
    teamIndex: 0,
    won: true,
    lastPlace: false,
    leaver: false,
    rating: 0,
    provisional: false,
    teamSize: 1,
    teamRating: 0,
    opponentTeams: 1,
    opponentSize: 1,
    opponentRating: 0,
    expected: 0.5,
    rankPart: 0.5,
    damagePart: 0.5,
    repeatFactor: 1,
    mapFactor: 1,
    pointsBefore: 0,
    rawChange: 16,
    change: 16,
    pointsAfter: 16,
    ...overrides,
  };
}

/** A game of `teams` (lists of player ids, team 0 first), results for every non-guest. */
function gameRecord(scoredAt: number, teams: number[][], evaluation: Partial<GameEvaluation> = {}, game: GameName = 'MYTH2'): ScoredGameRecord {
  const players = teams.flatMap((ids, teamIndex) => ids.map((playerId) => ({ playerId, teamIndex, pointsKilled: 40000 + playerId })));
  const standings = standingsOf(teams.map((_, i) => i), players, { gameScoring: 3, numberOfTeams: teams.length, actualTimeElapsed: 300 });
  const results = players.filter((p) => p.playerId < GUEST).map((p) => result(p.playerId, { teamIndex: p.teamIndex, won: p.teamIndex === 0 }));
  return {
    mapName: '',
    gameName: '',
    filmFile: '',
    scoredAt,
    roomId: 7,
    classification: GameClassification.RankedNormal,
    game,
    reports: [
      { reporterId: players[1]!.playerId, standings },
      { reporterId: players[0]!.playerId, standings: { ...standings, actualTimeElapsed: 250 } },
    ],
    timeElapsed: 250,
    evaluation: { scored: true, outcome: ScoredGameOutcome.Scored, totalDivisor: 100, gameTypeDivisor: 150.5, results, ...evaluation },
  };
}

test('insert: stores the game header, both reports\' teams and players, and every result', () => {
  const db = openDatabase(':memory:');
  const store = new ScoredGameStore(db);
  const id = store.insert(gameRecord(1000, [[1], [2, GUEST]]));

  const game = store.find(id)!;
  assert.equal(game.scored_at, 1000);
  assert.equal(game.room_id, 7);
  assert.equal(game.classification, GameClassification.RankedNormal);
  assert.equal(game.game_type, 3);
  assert.equal(game.number_of_players, 3);
  assert.equal(game.number_of_teams, 2);
  assert.equal(game.total_divisor, 100);
  assert.equal(game.game_type_divisor, 150.5);
  assert.equal(store.reportCount(id), 2);
  // The merged length on the game, each report's own on its report row.
  assert.equal(game.time_elapsed, 250);
  assert.deepEqual(
    db.prepare('SELECT reporter_id, time_elapsed FROM scored_game_reports WHERE game_id = ? ORDER BY reporter_id').all(id).map((r) => ({ ...r })),
    [{ reporter_id: 1, time_elapsed: 250 }, { reporter_id: 2, time_elapsed: 300 }],
  );

  const players = db.prepare('SELECT * FROM scored_game_report_players WHERE game_id = ? ORDER BY reporter_id, slot').all(id) as { player_id: number; points_killed: number }[];
  assert.equal(players.length, 6);
  // A guest id above the signed int32 range's half, and damage above int16's, survive.
  assert.equal(players[2]!.player_id, GUEST);
  assert.equal(players[0]!.points_killed, 40001);
  const teams = db.prepare('SELECT * FROM scored_game_report_teams WHERE game_id = ?').all(id);
  assert.equal(teams.length, 4);

  assert.deepEqual(store.results(id).map((r) => [r.player_id, r.bucket, r.won, r.change]), [
    [1, -1, 1, 16],
    [2, -1, 0, 16],
  ]);
  assert.equal(game.outcome, ScoredGameOutcome.Scored);
  const [first] = store.results(id);
  assert.deepEqual(
    [first!.rating, first!.provisional, first!.opponent_teams, first!.opponent_size, first!.opponent_rating, first!.raw_change],
    [0, 0, 1, 1, 0, 16],
  );
});

test('insert: a game with no game-type bucket stores a NULL divisor and may have no results', () => {
  const store = new ScoredGameStore(openDatabase(':memory:'));
  const id = store.insert(gameRecord(1000, [[1], [2]], { scored: false, outcome: ScoredGameOutcome.TooShort, gameTypeDivisor: null, results: [] }));
  assert.equal(store.find(id)!.game_type_divisor, null);
  assert.deepEqual(store.results(id), []);
});

test('recentOpponentSets: games scored for the player since the cutoff, everyone not on their team, guests excluded', () => {
  const store = new ScoredGameStore(openDatabase(':memory:'));
  store.insert(gameRecord(100, [[1], [2]])); // too old
  store.insert(gameRecord(500, [[1, 3], [2, GUEST, 4]]));
  store.insert(gameRecord(600, [[5], [1]])); // 1 on the losing side
  store.insert(gameRecord(700, [[5], [6]])); // 1 not in it
  store.insert(gameRecord(800, [[1], [2]], { scored: false, results: [] })); // stored, not scored

  const sets = store.recentOpponentSets(1, 'MYTH2', 500).map((s) => s.sort());
  assert.deepEqual(sets.sort(), [[2, 4], [5]]);
  assert.deepEqual(store.recentOpponentSets(3, 'MYTH2', 0), [[2, 4]]);
  assert.deepEqual(store.recentOpponentSets(99, 'MYTH2', 0), []);
});

test('recentOpponentSets: a game of another game says nothing (the repeated-opponent rule is per game, D8)', () => {
  const store = new ScoredGameStore(openDatabase(':memory:'));
  store.insert(gameRecord(500, [[1], [2]], {}, 'MYTH1'));
  store.insert(gameRecord(600, [[1], [3]], {}, 'MYTH2'));
  assert.deepEqual(store.recentOpponentSets(1, 'MYTH1', 0), [[2]]);
  assert.deepEqual(store.recentOpponentSets(1, 'MYTH2', 0), [[3]]);
  assert.deepEqual(store.recentOpponentSets(1, 'MYTH3', 0), []);
});

test('insert stores the game the game counted in; recent() and resultsForPlayer() can filter on it', () => {
  const store = new ScoredGameStore(openDatabase(':memory:'));
  const first = store.insert(gameRecord(500, [[1], [2]], {}, 'MYTH1'));
  const second = store.insert(gameRecord(600, [[1], [2]]));
  assert.equal(store.find(first)!.game, 'MYTH1');
  assert.equal(store.find(second)!.game, 'MYTH2');
  assert.deepEqual(store.recent(10).map((g) => g.id), [second, first]);
  assert.deepEqual(store.recent(10, 'MYTH1').map((g) => g.id), [first]);
  assert.deepEqual(store.recent(10, 'MYTH3'), []);
  assert.deepEqual(store.resultsForPlayer(1, TOTAL_SCORE_BUCKET, 10).map((r) => [r.game_id, r.game]), [[second, 'MYTH2'], [first, 'MYTH1']]);
  assert.deepEqual(store.resultsForPlayer(1, TOTAL_SCORE_BUCKET, 10, 'MYTH1').map((r) => r.game_id), [first]);
});

test('order games: results are stored under the order id and never show as a player\'s history or opponents; recentOrderOpponentSets finds the other orders', () => {
  const store = new ScoredGameStore(openDatabase(':memory:'));
  const order = (scoredAt: number, teams: number[][], classification = GameClassification.RankedOrder, game: GameName = 'MYTH2') => ({
    ...gameRecord(scoredAt, teams, {}, game),
    classification,
  });
  const orderGame = store.insert(order(500, [[1], [2], [3]])); // orders 1, 2 and 3
  store.insert(order(600, [[1], [4]], GameClassification.RankedOrder, 'MYTH1'));
  store.insert(order(100, [[1], [5]])); // too old
  store.insert(order(700, [[1], [2]], GameClassification.RankedNormal)); // a normal game of players 1 and 2

  assert.deepEqual(store.recentOrderOpponentSets(1, 'MYTH2', 200).map((s) => s.sort()), [[2, 3]]);
  assert.deepEqual(store.recentOrderOpponentSets(2, 'MYTH2', 200).map((s) => s.sort()), [[1, 3]]);
  assert.deepEqual(store.recentOrderOpponentSets(1, 'MYTH1', 0), [[4]]);
  assert.deepEqual(store.recentOrderOpponentSets(9, 'MYTH2', 0), []);
  // The ids are orders', so a player with the same id sees only the normal game, in both histories.
  assert.deepEqual(store.recentOpponentSets(1, 'MYTH2', 0), [[2]]);
  assert.deepEqual(store.resultsForPlayer(1, TOTAL_SCORE_BUCKET, 10).map((r) => r.game_id).includes(orderGame), false);
});

test('insert stores the map, game name and film file; an unnamed game stores empty strings', () => {
  const store = new ScoredGameStore(openDatabase(':memory:'));
  const named = store.insert({ ...gameRecord(500, [[1], [2]]), mapName: 'Seven Gates', gameName: "Frank's game", filmFile: 'a.mythfilm' });
  const unnamed = store.insert(gameRecord(600, [[1], [2]]));
  const row = store.find(named)!;
  assert.deepEqual([row.map_name, row.game_name, row.film_file], ['Seven Gates', "Frank's game", 'a.mythfilm']);
  assert.deepEqual([store.find(unnamed)!.map_name, store.find(unnamed)!.film_file], ['', '']);
});

test('recentGamesForPlayer: the game filter, newest first, the limit, and teammates / opponents from the first report', () => {
  const store = new ScoredGameStore(openDatabase(':memory:'));
  const first = store.insert({ ...gameRecord(500, [[1, 3], [2, GUEST, 4]]), mapName: 'Rhodes', filmFile: 'x.mythfilm' });
  store.insert(gameRecord(550, [[1], [2]], {}, 'MYTH1'));
  store.insert(gameRecord(560, [[5], [6]])); // 1 not in it
  const last = store.insert(gameRecord(600, [[2], [1]]));

  const rows = store.recentGamesForPlayer(1, 'MYTH2', 10);
  assert.deepEqual(rows.map((r) => r.game_id), [last, first]);
  assert.deepEqual([rows[1]!.map_name, rows[1]!.film_file, rows[1]!.units_killed, rows[1]!.points_killed], ['Rhodes', 'x.mythfilm', 0, 40001]);
  assert.deepEqual([rows[1]!.teammates, rows[1]!.opponents.sort((a, b) => a - b)], [[3], [2, 4, GUEST]]);
  assert.deepEqual([rows[0]!.teammates, rows[0]!.opponents], [[], [2]]);
  assert.deepEqual([rows[1]!.won, rows[1]!.change, rows[1]!.points_after], [1, 16, 16]);
  assert.deepEqual(rows[0]!.won, 0); // 1 is on the losing side of the last game
  assert.deepEqual(store.recentGamesForPlayer(1, 'MYTH2', 1).map((r) => r.game_id), [last]);
  assert.deepEqual(store.recentGamesForPlayer(1, 'MYTH1', 10).map((r) => r.game_id).length, 1);
  assert.deepEqual(store.recentGamesForPlayer(99, 'MYTH2', 10), []);
});

test('recentGamesForPlayer: a game that scored nothing has no result, and the bucket follows the classification', () => {
  const store = new ScoredGameStore(openDatabase(':memory:'));
  const tooShort = store.insert(gameRecord(500, [[1], [2]], { scored: false, outcome: ScoredGameOutcome.TooShort, results: [] }));
  const unranked = store.insert({
    ...gameRecord(600, [[1], [2]], { results: [result(1, { bucket: UNRANKED_SCORE_BUCKET, change: 5, pointsAfter: 5 }), result(1, { change: 99 }), result(2, { teamIndex: 1, won: false })] }),
    classification: GameClassification.UnrankedNormal,
  });
  const [newest, older] = store.recentGamesForPlayer(1, 'MYTH2', 10);
  assert.equal(newest!.game_id, unranked);
  assert.equal(newest!.change, 5, 'the unranked bucket, not the total');
  assert.equal(older!.game_id, tooShort);
  assert.deepEqual([older!.won, older!.change, older!.points_after, older!.leaver, older!.outcome], [null, null, null, null, ScoredGameOutcome.TooShort]);
});

test("recentGamesForPlayer: an order game gives the player's order's result, matched on the team", () => {
  const store = new ScoredGameStore(openDatabase(':memory:'));
  // Players 1 and 2 (orders 100 and 200) play; the results are keyed by order id.
  const id = store.insert({
    ...gameRecord(500, [[1], [2]], { results: [result(100, { teamIndex: 0, change: 11, pointsAfter: 311 }), result(200, { teamIndex: 1, won: false, change: -7, pointsAfter: 293 })] }),
    classification: GameClassification.RankedOrder,
  });
  const [mine] = store.recentGamesForPlayer(1, 'MYTH2', 10);
  assert.deepEqual([mine!.game_id, mine!.won, mine!.change, mine!.points_after], [id, 1, 11, 311]);
  const [theirs] = store.recentGamesForPlayer(2, 'MYTH2', 10);
  assert.deepEqual([theirs!.won, theirs!.change, theirs!.points_after], [0, -7, 293]);
});

test('withTransaction: nests inside an open transaction, and the outer rollback undoes both', () => {
  const db = openDatabase(':memory:');
  const players = new PlayerStore(db, TEST_PASSWORD_KEY);
  assert.throws(() =>
    withTransaction(db, () => {
      players.create('alice', 'pw'); // create() opens its own transaction
      throw new Error('boom');
    }),
  );
  assert.equal(players.count(), 0);
  assert.equal(db.isTransaction, false);
});

test('count: games played, without a tournament\'s discarded games and with NULL outcomes', () => {
  const db = openDatabase(':memory:');
  const store = new ScoredGameStore(db);
  assert.equal(store.count(), 0);
  store.insert(gameRecord(1000, [[1], [2]]));
  store.insert(gameRecord(1001, [[1], [2]], { scored: false, outcome: ScoredGameOutcome.TooShort, gameTypeDivisor: null, results: [] }));
  assert.equal(store.count(), 2);
  const id = store.insert(gameRecord(1002, [[1], [2]]));
  db.prepare("UPDATE scored_games SET outcome = 'discarded' WHERE id = ?").run(id);
  assert.equal(store.count(), 2);
  db.prepare('UPDATE scored_games SET outcome = NULL WHERE id = ?').run(id);
  assert.equal(store.count(), 3);
});

