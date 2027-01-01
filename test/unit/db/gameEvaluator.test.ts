import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  applyGameEvaluation,
  computeGameScoringAverages,
  computeScoringAverages,
  countFinishedPlayers,
  MIN_RANKED_PLAYERS,
  countRepeatGames,
  divisorFor,
  evaluateGame,
  isScoredClassification,
  isTournamentClassification,
  ladderOf,
  MIN_GAME_TICKS,
  mergeReports,
  opponentsOf,
  TOTAL_SCORE_BUCKET,
  TOURNAMENT_SCORE_BUCKET,
  UNRANKED_SCORE_BUCKET,
} from '../../../src/db/gameEvaluator';
import { createScoreDatum } from '../../../src/db/factories';
import { GameClassification, GameEndedCode, ScoredGameOutcome } from '../../../src/types';
import type { GameEvaluation, GameName, ScoredGame, ScoreSet, ScoreSets, ScoringAverages } from '../../../src/types';
import { standingsOf } from '../../helpers/standings';

const GUEST = 0x40000001;

/** A standings player: id, damage share (pointsKilled out of 100) and finished flag. */
interface P {
  id: number;
  share?: number;
  finished?: boolean;
  unitsKilled?: number;
  unitsLost?: number;
}

/** A game of `teams` ([place, players]), every player on the roster, game type 0. */
function game(teams: [number, P[]][], overrides: Partial<ScoredGame> = {}): ScoredGame {
  const players = teams.flatMap(([, members], teamIndex) =>
    members.map((p) => ({
      playerId: p.id,
      teamIndex,
      finished: p.finished ?? true,
      pointsKilled: p.share === undefined ? 0 : Math.round(p.share * 1000),
      pointsLost: p.share === undefined ? 0 : Math.round((1 - p.share) * 1000),
      unitsKilled: p.unitsKilled ?? 0,
      unitsLost: p.unitsLost ?? 0,
    })),
  );
  return {
    gameEndedCode: GameEndedCode.Normally,
    timeElapsed: 9000, // ticks: 5 minutes
    gameScoring: 0,
    numberOfTeams: teams.length,
    teamPlaces: teams.map(([place]) => place),
    players,
    rosterIds: players.map((p) => p.playerId),
    ...overrides,
  };
}

/** A record with `points` and `gamesPlayed` in the total and game type 0 alike. */
function record(points: number, gamesPlayed = 10): ScoreSet {
  const r = { unrankedScore: createScoreDatum(), tournamentScore: createScoreDatum(), rankedScore: createScoreDatum(), rankedScoresByGameType: Array.from({ length: 16 }, () => createScoreDatum()) };
  for (const score of [r.rankedScore, r.rankedScoresByGameType[0]!]) {
    score.points = points;
    score.gamesPlayed = gamesPlayed;
  }
  return r;
}

function records(entries: [number, number, number?][]): Map<number, ScoreSet> {
  return new Map(entries.map(([id, points, games]) => [id, record(points, games)]));
}

function averages(total: number, gameType = total): ScoringAverages {
  return { total, unranked: total, tournament: total, byGameType: Array.from({ length: 16 }, () => gameType) };
}

function change(evaluation: GameEvaluation, playerId: number, bucket = TOTAL_SCORE_BUCKET): number {
  const result = evaluation.results.find((r) => r.playerId === playerId && r.bucket === bucket);
  assert.ok(result, `no result for ${playerId} in bucket ${bucket}`);
  return result.change;
}

function result(evaluation: GameEvaluation, playerId: number, bucket = TOTAL_SCORE_BUCKET) {
  return evaluation.results.find((r) => r.playerId === playerId && r.bucket === bucket)!;
}

// Raw change before the 0 floor: every loser starts high enough never to hit it.
const HIGH = 10_000;

test('isScoredClassification: ranked and unranked normal games are scored, tournament games are not', () => {
  assert.deepEqual(
    Object.values(GameClassification)
      .filter((c): c is GameClassification => typeof c === 'number')
      .filter(isScoredClassification),
    [GameClassification.UnrankedNormal, GameClassification.RankedNormal],
  );
});

test('isTournamentClassification / ladderOf: tournament rooms score the tournament ladder, normal or order alike', () => {
  assert.equal(isTournamentClassification(GameClassification.TournamentNormal), true);
  assert.equal(isTournamentClassification(GameClassification.TournamentOrder), true);
  assert.equal(isTournamentClassification(GameClassification.RankedNormal), false);
  assert.equal(ladderOf(GameClassification.TournamentOrder), 'tournament');
  assert.equal(ladderOf(GameClassification.UnrankedNormal), 'unranked');
  assert.equal(ladderOf(GameClassification.RankedOrder), 'ranked');
});

// ---- worked examples, ALPHA = 1, bucket average 400, divisor 200 ----

test('worked example: 1v1, 300 vs 300, loser dealt 40%', () => {
  const ev = evaluateGame(game([[0, [{ id: 1, share: 0.6 }]], [1, [{ id: 2, share: 0.4 }]]]), records([[1, 300], [2, 300]]), averages(400));
  assert.equal(change(ev, 1), 17);
  assert.equal(change(ev, 2), -9);
});

test('worked example: 2v1 (all 300), the pair wins', () => {
  // The doc's +16 / +14 / -8 come from these damage shares.
  const g = game([[0, [{ id: 1, share: 0.75 }, { id: 2, share: 0.6 }]], [1, [{ id: 3, share: 1 / 3 }]]]);
  const ev = evaluateGame(g, records([[1, 300], [2, 300], [3, 300]]), averages(400));
  assert.equal(change(ev, 1), 16);
  assert.equal(change(ev, 2), 14);
  assert.equal(change(ev, 3), -8);
});

test('worked example: 2v1 (all 300), the solo player wins', () => {
  const g = game([[0, [{ id: 1, share: 0.6 }]], [1, [{ id: 2, share: 0.45 }, { id: 3, share: 0.45 }]]]);
  const ev = evaluateGame(g, records([[1, 300], [2, 300], [3, 300]]), averages(400));
  assert.equal(change(ev, 1), 20);
  assert.equal(change(ev, 2), -10);
  assert.equal(change(ev, 3), -10);
});

test('worked example: 8-player FFA, all 300', () => {
  const teams: [number, P[]][] = [[0, [{ id: 1, share: 0.6 }]]];
  for (let i = 2; i <= 8; i++) teams.push([i - 1, [{ id: i, share: 0.45 }]]);
  const ev = evaluateGame(game(teams), records(Array.from({ length: 8 }, (_, i) => [i + 1, 300] as [number, number])), averages(400));
  assert.equal(change(ev, 1), 24);
  for (let i = 2; i <= 8; i++) assert.equal(change(ev, i), -9);
});

test('worked example: 4 teams of 2, all 300, losers dealt 40%', () => {
  const ids = [1, 2, 3, 4, 5, 6, 7, 8];
  const g = game([
    [0, [{ id: 1, share: 0.6 }, { id: 2, share: 0.6 }]],
    [1, [{ id: 3, share: 0.4 }, { id: 4, share: 0.4 }]],
    [2, [{ id: 5, share: 0.4 }, { id: 6, share: 0.4 }]],
    [3, [{ id: 7, share: 0.4 }, { id: 8, share: 0.4 }]],
  ]);
  const ev = evaluateGame(g, records(ids.map((id) => [id, 300])), averages(400));
  for (const id of [1, 2]) assert.equal(change(ev, id), 22);
  for (const id of [3, 4, 5, 6, 7, 8]) assert.equal(change(ev, id), -9);
});

test('worked example: 3-1-1 (all 300), a solo player wins', () => {
  const g = game([
    [1, [{ id: 1, share: 0.45 }, { id: 2, share: 0.45 }, { id: 3, share: 0.45 }]],
    [0, [{ id: 4, share: 0.6 }]],
    [2, [{ id: 5, share: 0.45 }]],
  ]);
  const ev = evaluateGame(g, records([1, 2, 3, 4, 5].map((id) => [id, 300])), averages(400));
  assert.equal(change(ev, 4), 23);
  for (const id of [1, 2, 3]) assert.equal(change(ev, id), -11);
  assert.equal(change(ev, 5), -9);
  // What the score report explains each result from: the side E was computed against.
  assert.deepEqual([result(ev, 4).opponentTeams, result(ev, 4).opponentSize, result(ev, 4).opponentRating], [2, 2, 300]);
  assert.deepEqual([result(ev, 1).opponentTeams, result(ev, 1).opponentSize, result(ev, 1).opponentRating], [1, 1, 300]);
  assert.equal(result(ev, 1).rating, 300);
  assert.equal(result(ev, 1).provisional, false);
  assert.equal(ev.outcome, ScoredGameOutcome.Scored);
});

test('worked example: 3-way crown 700 / S&D 100 / S&D 100, an S&D wins, everyone 50%', () => {
  const g = game([[1, [{ id: 1, share: 0.5 }]], [0, [{ id: 2, share: 0.5 }]], [2, [{ id: 3, share: 0.5 }]]]);
  const ev = evaluateGame(g, records([[1, 700], [2, 100], [3, 100]]), averages(400));
  assert.equal(change(ev, 2), 25);
  assert.equal(change(ev, 1), -13);
  assert.equal(change(ev, 3), -9);
});

test('worked example: a crown 700 beats a new player (rated as the average) while dealing 10%', () => {
  const g = game([[0, [{ id: 1, share: 0.1 }]], [1, [{ id: 2, share: 0.9 }]]]);
  const ev = evaluateGame(g, records([[1, 700], [2, 0, 0]]), averages(400));
  assert.equal(change(ev, 1), 3); // the minimum
  assert.equal(result(ev, 2).teamRating, 400);
  assert.equal(change(ev, 2), 0); // floored at 0
  assert.equal(result(ev, 2).pointsAfter, 0);
});

test('worked example: 300 vs 600, close game (winner 52%)', () => {
  const upset = evaluateGame(game([[0, [{ id: 1, share: 0.52 }]], [1, [{ id: 2, share: 0.48 }]]]), records([[1, 300], [2, 600]]), averages(400));
  assert.equal(change(upset, 1), 25);
  assert.equal(change(upset, 2), -13);
  const expected = evaluateGame(game([[0, [{ id: 2, share: 0.52 }]], [1, [{ id: 1, share: 0.48 }]]]), records([[1, 300], [2, 600]]), averages(400));
  assert.equal(change(expected, 2), 7);
  assert.equal(change(expected, 1), -4);
});

test('worked example: S&D 100 beats crown 700, close game, by bucket average', () => {
  for (const [average, expectedPercent, win, loss] of [
    [200, 0, 26, -13],
    [600, 1, 26, -13],
    [1500, 14, 23, -12],
  ] as const) {
    const ev = evaluateGame(game([[0, [{ id: 1, share: 0.52 }]], [1, [{ id: 2, share: 0.48 }]]]), records([[1, 100], [2, 700]]), averages(average));
    assert.equal(Math.round(result(ev, 1).expected * 100), expectedPercent, `average ${average}`);
    assert.equal(change(ev, 1), win, `average ${average}`);
    assert.equal(change(ev, 2), loss, `average ${average}`);
  }
});

// ---- properties ----

test('two teams: E is plain Elo', () => {
  for (const [a, b] of [[300, 300], [300, 600], [1000, 250], [0, 900]] as const) {
    const ev = evaluateGame(game([[0, [{ id: 1 }]], [1, [{ id: 2 }]]]), records([[1, a], [2, b]]), averages(400));
    const divisor = divisorFor(400);
    assert.ok(Math.abs(result(ev, 1).expected - 1 / (1 + 10 ** ((b - a) / divisor))) < 1e-12);
    assert.ok(Math.abs(result(ev, 2).expected - 1 / (1 + 10 ** ((a - b) / divisor))) < 1e-12);
  }
});

test('N even teams: the winner\'s E is 1/N', () => {
  for (const n of [2, 3, 5, 8]) {
    const teams: [number, P[]][] = Array.from({ length: n }, (_, i) => [i, [{ id: i + 1 }, { id: i + 101 }]]);
    const recs = records(teams.flatMap(([, ps]) => ps.map((p) => [p.id, 300] as [number, number])));
    const ev = evaluateGame(game(teams), recs, averages(400));
    assert.ok(Math.abs(result(ev, 1).expected - 1 / n) < 1e-12, `n = ${n}`);
  }
});

test('a loser\'s result does not depend on the number of other teams', () => {
  const twoTeams = evaluateGame(game([[0, [{ id: 1 }]], [1, [{ id: 2, share: 0.3 }]]]), records([[1, 500], [2, 300, 10]]), averages(400));
  const moreTeams = evaluateGame(
    game([[0, [{ id: 1 }]], [1, [{ id: 2, share: 0.3 }]], [2, [{ id: 3 }]], [3, [{ id: 4 }]]]),
    records([[1, 500], [2, 300], [3, 900], [4, 0]]),
    averages(400),
  );
  assert.equal(result(moreTeams, 2).expected, result(twoTeams, 2).expected);
  assert.equal(change(moreTeams, 2), change(twoTeams, 2));
});

test('bounds: a win is +3 to +32, a loss -1 to -16, whatever the ratings and damage', () => {
  for (const a of [0, 100, 400, 2000, 50000]) {
    for (const b of [0, 100, 400, 2000, 50000]) {
      for (const share of [0, 0.25, 0.5, 1]) {
        const ev = evaluateGame(game([[0, [{ id: 1, share }]], [1, [{ id: 2, share: 1 - share }]]]), records([[1, a + HIGH], [2, b + HIGH]]), averages(HIGH));
        assert.ok(change(ev, 1) >= 3 && change(ev, 1) <= 32, `win ${change(ev, 1)}`);
        assert.ok(change(ev, 2) >= -16 && change(ev, 2) <= -1, `loss ${change(ev, 2)}`);
        assert.ok(Number.isFinite(result(ev, 1).expected));
      }
    }
  }
});

test('bounds: the flat -1 is all a fully expected, damage-winning loss costs; the maximums are reachable', () => {
  // The loser was expected to lose (E ~ 0) and dealt all the damage (1 - d = 0).
  const expectedLoss = evaluateGame(game([[0, [{ id: 1, share: 0 }]], [1, [{ id: 2, share: 1 }]]]), records([[1, HIGH + 5000], [2, HIGH]]), averages(400));
  assert.equal(change(expectedLoss, 2), -1);
  assert.equal(change(expectedLoss, 1), 3);
  const upset = evaluateGame(game([[0, [{ id: 1, share: 1 }]], [1, [{ id: 2, share: 0 }]]]), records([[1, HIGH], [2, HIGH + 5000]]), averages(400));
  assert.equal(change(upset, 1), 32);
  assert.equal(change(upset, 2), -16);
});

test('the 0 floor: a loss never takes points below 0, and the result records what was applied', () => {
  // Player 2 has 4 points but is provisional, so rated as the average 400: a favourite losing.
  const ev = evaluateGame(game([[0, [{ id: 1 }]], [1, [{ id: 2 }]]]), records([[1, 300], [2, 4, 2]]), averages(400));
  assert.equal(result(ev, 2).pointsBefore, 4);
  assert.equal(result(ev, 2).pointsAfter, 0);
  assert.equal(change(ev, 2), -4);
  assert.equal(result(ev, 2).rawChange, -11); // before the floor
});

test('no non-winning team (one team, or everyone tied first): no points change, games and damage still count', () => {
  for (const g of [game([[0, [{ id: 1, share: 0.7 }, { id: 2 }]]]), game([[0, [{ id: 1, share: 0.7 }]], [0, [{ id: 2 }]]])]) {
    const recs = records([[1, 300], [2, 300]]);
    const ev = evaluateGame(g, recs, averages(400));
    assert.ok(ev.scored);
    assert.equal(ev.outcome, ScoredGameOutcome.NoContest);
    assert.deepEqual(ev.results, []);
    applyGameEvaluation(g, recs, ev);
    const score = recs.get(1)!.rankedScore;
    assert.equal(score.gamesPlayed, 11);
    assert.equal(score.damageInflicted, 700);
    assert.equal(score.points, 300);
    assert.equal(score.wins, 0);
  }
});

test('team size counts dropped, guest and non-roster players; only roster players with a record get points', () => {
  // The pair: player 1 plus a guest; the other team: player 2 plus 3, who is off the roster,
  // plus 4, who left, plus 5, who has no record.
  const g = game([[0, [{ id: 1 }, { id: GUEST }]], [1, [{ id: 2 }, { id: 3 }, { id: 4, finished: false }, { id: 5 }]]]);
  g.rosterIds = [1, GUEST, 2, 4, 5];
  const ev = evaluateGame(g, records([[1, 300], [2, 300], [3, 300], [4, 300]]), averages(400));
  assert.equal(result(ev, 1).teamSize, 2);
  assert.equal(result(ev, 2).teamSize, 4);
  assert.deepEqual([...new Set(ev.results.map((r) => r.playerId))].sort(), [1, 2, 4]);
  // The guest counts as the average (400), so the pair's rating is (300 + 400) / 2.
  assert.equal(result(ev, 1).teamRating, 350);
  // 3 (off the roster, despite having a record) and 5 (no record) count as the average too.
  assert.equal(result(ev, 2).teamRating, (300 + 400 + 300 + 400) / 4);
});

test('guests, non-roster and provisional players are rated at the bucket average, per bucket', () => {
  // Player 2 is a veteran overall (20 games at 900) but provisional in game type 3 (2 games).
  const recs = records([[1, 300], [2, 900, 20]]);
  recs.get(1)!.rankedScoresByGameType[3] = { ...createScoreDatum(), points: 300, gamesPlayed: 10 };
  recs.get(2)!.rankedScoresByGameType[3] = { ...createScoreDatum(), points: 900, gamesPlayed: 2 };
  const ev = evaluateGame(game([[0, [{ id: 1 }]], [1, [{ id: 2 }]]], { gameScoring: 3 }), recs, averages(400, 250));
  assert.equal(result(ev, 2, TOTAL_SCORE_BUCKET).teamRating, 900);
  assert.equal(result(ev, 2, 3).teamRating, 250);
  assert.equal(result(ev, 2, 3).provisional, true);
  assert.equal(result(ev, 2, 3).rating, 250);
  assert.equal(result(ev, 2, TOTAL_SCORE_BUCKET).provisional, false);
  // A provisional player's own points still change normally.
  assert.equal(result(ev, 2, 3).pointsBefore, 900);
  assert.ok(result(ev, 2, 3).change < 0);
  // The divisors used: max(100, 0.5 x average).
  assert.equal(ev.totalDivisor, 200);
  assert.equal(ev.gameTypeDivisor, 125);
});

test('an unranked game scores the unranked score alone, from its own average, with no game-type bucket', () => {
  const g = game([[0, [{ id: 1, share: 0.6 }]], [1, [{ id: 2, share: 0.4 }]]]);
  const recs = records([[1, 300], [2, 300]]);
  for (const r of recs.values()) {
    r.unrankedScore.points = 300;
    r.unrankedScore.gamesPlayed = 10;
  }
  const ev = evaluateGame(g, recs, { total: 1000, unranked: 400, tournament: 400, byGameType: Array.from({ length: 16 }, () => 1000) }, new Map(), 'unranked');
  assert.equal(ev.totalDivisor, 200, 'the unranked average, not the ranked one');
  assert.equal(ev.gameTypeDivisor, null);
  assert.deepEqual(ev.results.map((r) => r.bucket), [UNRANKED_SCORE_BUCKET, UNRANKED_SCORE_BUCKET]);
  assert.equal(ev.results.find((r) => r.playerId === 1)!.change, 17); // as the ranked worked example

  assert.deepEqual(applyGameEvaluation(g, recs, ev, 'unranked').sort(), [1, 2]);
  assert.equal(recs.get(1)!.unrankedScore.points, 317);
  assert.equal(recs.get(1)!.unrankedScore.gamesPlayed, 11);
  assert.equal(recs.get(1)!.unrankedScore.wins, 1);
  assert.deepEqual(recs.get(1)!.rankedScore, record(300).rankedScore);
  assert.deepEqual(recs.get(1)!.rankedScoresByGameType, record(300).rankedScoresByGameType);
});

test('a tournament game scores the tournament score alone, from its own average, with no game-type bucket', () => {
  const g = game([[0, [{ id: 1, share: 0.6 }]], [1, [{ id: 2, share: 0.4 }]]]);
  const recs = records([[1, 300], [2, 300]]);
  for (const r of recs.values()) {
    r.tournamentScore.points = 300;
    r.tournamentScore.gamesPlayed = 10;
  }
  const ev = evaluateGame(g, recs, { total: 1000, unranked: 1000, tournament: 400, byGameType: Array.from({ length: 16 }, () => 1000) }, new Map(), 'tournament');
  assert.equal(ev.totalDivisor, 200, 'the tournament average, not the ranked one');
  assert.equal(ev.gameTypeDivisor, null);
  assert.deepEqual(ev.results.map((r) => r.bucket), [TOURNAMENT_SCORE_BUCKET, TOURNAMENT_SCORE_BUCKET]);
  assert.equal(ev.results.find((r) => r.playerId === 1)!.change, 17); // as the ranked worked example

  assert.deepEqual(applyGameEvaluation(g, recs, ev, 'tournament').sort(), [1, 2]);
  assert.equal(recs.get(1)!.tournamentScore.points, 317);
  assert.equal(recs.get(1)!.tournamentScore.gamesPlayed, 11);
  assert.equal(recs.get(1)!.tournamentScore.wins, 1);
  assert.deepEqual(recs.get(1)!.unrankedScore, record(300).unrankedScore);
  assert.deepEqual(recs.get(1)!.rankedScore, record(300).rankedScore);
  assert.deepEqual(recs.get(1)!.rankedScoresByGameType, record(300).rankedScoresByGameType);
});

test('computeScoringAverages: the tournament average counts only active tournament players', () => {
  const active = record(0);
  active.tournamentScore.points = 500;
  active.tournamentScore.gamesPlayed = 10;
  const provisional = record(0);
  provisional.tournamentScore.points = 900;
  provisional.tournamentScore.gamesPlayed = 2;
  assert.equal(computeScoringAverages([active, provisional]).tournament, 500);
});

test('only a normally ended game scores; any other end code changes nothing at all', () => {
  for (const code of [GameEndedCode.WithServerLoss, GameEndedCode.WithPlayerQuit]) {
    const g = game([[0, [{ id: 1 }]], [1, [{ id: 2 }]]], { gameEndedCode: code });
    const recs = records([[1, 300], [2, 300]]);
    const ev = evaluateGame(g, recs, averages(400));
    assert.equal(ev.scored, false);
    assert.equal(ev.outcome, ScoredGameOutcome.EndedAbnormally);
    assert.deepEqual(applyGameEvaluation(g, recs, ev), []);
    assert.deepEqual(recs.get(1), record(300));
  }
});

test('a game shorter than two minutes (in game ticks) changes nothing at all; exactly two minutes counts', () => {
  // Standings times are ticks, 30 per second: a real 2-minute game reported time_limit 3600
  // and actual_time_elapsed 4815 (the 2 minutes plus planning)
  assert.equal(MIN_GAME_TICKS, 2 * 60 * 30);
  for (const [timeElapsed, scored] of [[0, false], [120, false], [3599, false], [3600, true], [4815, true]] as const) {
    const g = game([[0, [{ id: 1 }]], [1, [{ id: 2 }]]], { timeElapsed });
    const recs = records([[1, 300], [2, 300]]);
    const ev = evaluateGame(g, recs, averages(400));
    assert.equal(ev.scored, scored, `${timeElapsed} ticks`);
    assert.equal(ev.outcome, scored ? ScoredGameOutcome.Scored : ScoredGameOutcome.TooShort, `${timeElapsed} ticks`);
    applyGameEvaluation(g, recs, ev);
    assert.equal(recs.get(1)!.rankedScore.gamesPlayed, scored ? 11 : 10, `${timeElapsed} ticks`);
    assert.equal(recs.get(1)!.rankedScore.points, scored ? 316 : 300, `${timeElapsed} ticks`);
  }
});

test('leavers: on a winning team no points and no win, teammates scored normally; on a losing team the full loss', () => {
  const g = game([[0, [{ id: 1, finished: false }, { id: 2 }]], [1, [{ id: 3, finished: false }, { id: 4 }]]]);
  const recs = records([[1, 300], [2, 300], [3, 300], [4, 300]]);
  const ev = evaluateGame(g, recs, averages(400));
  const full = evaluateGame(game([[0, [{ id: 1 }, { id: 2 }]], [1, [{ id: 3 }, { id: 4 }]]]), records([[1, 300], [2, 300], [3, 300], [4, 300]]), averages(400));
  assert.equal(change(ev, 1), 0);
  assert.ok(result(ev, 1).leaver);
  assert.equal(change(ev, 2), change(full, 2));
  assert.equal(change(ev, 3), change(full, 3));
  assert.ok(change(ev, 3) < 0);

  applyGameEvaluation(g, recs, ev);
  assert.equal(recs.get(1)!.rankedScore.wins, 0);
  assert.equal(recs.get(1)!.rankedScore.gamesPlayed, 11);
  assert.equal(recs.get(2)!.rankedScore.wins, 1);
  assert.equal(recs.get(3)!.rankedScore.losses, 1);
});

test('repeated opponents: wins scale 100% / 2/3 / 1/3 (after the +3 minimum, at least +1); losses never scale', () => {
  const g = game([[0, [{ id: 1 }]], [1, [{ id: 2 }]]]);
  const base = evaluateGame(g, records([[1, 300], [2, 300]]), averages(400));
  assert.equal(change(base, 1), 16);
  for (const [repeats, win] of [[1, 11], [2, 5], [5, 5]] as const) {
    const ev = evaluateGame(g, records([[1, 300], [2, 300]]), averages(400), new Map([[1, repeats], [2, repeats]]));
    assert.equal(change(ev, 1), win);
    assert.equal(change(ev, 2), change(base, 2));
    assert.equal(result(ev, 2).repeatFactor, 1);
  }
  // A +3 minimum win, scaled to 1/3, is still +1.
  const minimum = evaluateGame(game([[0, [{ id: 1, share: 0 }]], [1, [{ id: 2, share: 1 }]]]), records([[1, 5000], [2, 300]]), averages(400), new Map([[1, 2]]));
  assert.equal(change(minimum, 1), 1);
});

test('opponentsOf / countRepeatGames: a previous game counts when it shared at least half of this game\'s opponents', () => {
  const g = game([[0, [{ id: 1 }, { id: 2 }]], [1, [{ id: 3 }, { id: 4 }, { id: GUEST }]]]);
  assert.deepEqual(opponentsOf(g, 1), [3, 4]);
  assert.deepEqual(opponentsOf(g, 3), [1, 2]);
  assert.deepEqual(opponentsOf(g, 99), []);
  assert.equal(countRepeatGames([3, 4], [[3], [4, 9], [9], [3, 4]]), 3);
  assert.equal(countRepeatGames([3, 4, 5], [[3], [3, 4]]), 1);
  assert.equal(countRepeatGames([], [[3]]), 0);
});

test('applyGameEvaluation: a middle place loses points without counting a loss; last place counts one', () => {
  const g = game([[1, [{ id: 1 }]], [0, [{ id: 2 }]], [2, [{ id: 3 }]]]);
  const recs = records([[1, 300], [2, 300], [3, 300]]);
  const ev = evaluateGame(g, recs, averages(400));
  applyGameEvaluation(g, recs, ev);
  assert.ok(recs.get(1)!.rankedScore.points < 300);
  assert.equal(recs.get(1)!.rankedScore.losses, 0);
  assert.equal(recs.get(3)!.rankedScore.losses, 1);
  assert.equal(recs.get(2)!.rankedScore.wins, 1);
  for (const id of [1, 2, 3]) assert.equal(recs.get(id)!.rankedScoresByGameType[0]!.gamesPlayed, 11);
});

test('applyGameEvaluation: units go to the total and the game-type bucket, or to the unranked score alone', () => {
  const g = game([[0, [{ id: 1, unitsKilled: 30, unitsLost: 10 }]], [1, [{ id: 2, unitsKilled: 10, unitsLost: 30 }]]]);
  const recs = records([[1, 300], [2, 300]]);
  applyGameEvaluation(g, recs, evaluateGame(g, recs, averages(400)));
  for (const score of [recs.get(1)!.rankedScore, recs.get(1)!.rankedScoresByGameType[0]!]) assert.deepEqual([score.unitsKilled, score.unitsLost], [30, 10]);
  assert.deepEqual([recs.get(2)!.rankedScore.unitsKilled, recs.get(2)!.rankedScore.unitsLost], [10, 30]);
  assert.deepEqual([recs.get(1)!.unrankedScore.unitsKilled, recs.get(1)!.unrankedScore.unitsLost], [0, 0]);

  const unrankedRecs = records([[1, 300], [2, 300]]);
  const ev = evaluateGame(g, unrankedRecs, { total: 1000, unranked: 400, tournament: 400, byGameType: Array.from({ length: 16 }, () => 1000) }, new Map(), 'unranked');
  applyGameEvaluation(g, unrankedRecs, ev, 'unranked');
  assert.deepEqual([unrankedRecs.get(1)!.unrankedScore.unitsKilled, unrankedRecs.get(1)!.unrankedScore.unitsLost], [30, 10]);
  assert.deepEqual([unrankedRecs.get(1)!.rankedScore.unitsKilled, unrankedRecs.get(1)!.rankedScoresByGameType[0]!.unitsKilled], [0, 0]);
});

test('applyGameEvaluation: both buckets move, and highest_points only moves on a win', () => {
  const g = game([[0, [{ id: 1 }]], [1, [{ id: 2 }]]]);
  const recs = records([[1, 300], [2, 300]]);
  recs.get(2)!.rankedScore.highestPoints = 0; // e.g. seed data
  applyGameEvaluation(g, recs, evaluateGame(g, recs, averages(400)));
  for (const score of [recs.get(1)!.rankedScore, recs.get(1)!.rankedScoresByGameType[0]!]) {
    assert.equal(score.points, 316);
    assert.equal(score.highestPoints, 316);
    assert.equal(score.wins, 1);
  }
  assert.equal(recs.get(2)!.rankedScore.highestPoints, 0);
});

test('an out-of-range game type still scores the total bucket and touches no game-type bucket', () => {
  for (const gameScoring of [-1, 16, 32767]) {
    const g = game([[0, [{ id: 1 }]], [1, [{ id: 2 }]]], { gameScoring });
    const recs = records([[1, 300], [2, 300]]);
    const ev = evaluateGame(g, recs, averages(400));
    assert.equal(ev.gameTypeDivisor, null);
    assert.ok(ev.results.every((r) => r.bucket === TOTAL_SCORE_BUCKET));
    applyGameEvaluation(g, recs, ev);
    assert.equal(recs.get(1)!.rankedScore.wins, 1);
    assert.equal(recs.get(1)!.rankedScoresByGameType[0]!.gamesPlayed, 10);
  }
});

// ---- the two reports ----

test('mergeReports: the lower pointsKilled and higher pointsLost of the two, finished only if both say so', () => {
  const a = standingsOf([0, 1], [
    { playerId: 1, teamIndex: 0, pointsKilled: 900, pointsLost: 100 },
    { playerId: 2, teamIndex: 1, pointsKilled: 100, pointsLost: 900 },
  ]);
  const b = standingsOf([0, 1], [
    { playerId: 2, teamIndex: 1, pointsKilled: 150, pointsLost: 700, finished: false },
    { playerId: 1, teamIndex: 0, pointsKilled: 950, pointsLost: 200 },
  ]);
  const merged = mergeReports([{ reporterId: 1, standings: a }, { reporterId: 2, standings: b }], [1, 2])!;
  assert.deepEqual(merged.players, [
    { playerId: 1, teamIndex: 0, finished: true, pointsKilled: 900, pointsLost: 200, unitsKilled: 0, unitsLost: 0 },
    { playerId: 2, teamIndex: 1, finished: false, pointsKilled: 100, pointsLost: 900, unitsKilled: 0, unitsLost: 0 },
  ]);
  assert.deepEqual(merged.teamPlaces, [0, 1]);
  assert.deepEqual(merged.rosterIds, [1, 2]);
});

test('mergeReports: the lower unitsKilled and higher unitsLost of the two; a missing second slot keeps the first', () => {
  const a = standingsOf([0, 1], [
    { playerId: 1, teamIndex: 0, unitsKilled: 40, unitsLost: 10 },
    { playerId: 2, teamIndex: 1, unitsKilled: 10, unitsLost: 40 },
  ]);
  const b = standingsOf([0, 1], [{ playerId: 1, teamIndex: 0, unitsKilled: 35, unitsLost: 12 }]);
  const merged = mergeReports([{ reporterId: 1, standings: a }, { reporterId: 2, standings: b }], [1, 2])!;
  assert.deepEqual(merged.players.map((p) => [p.playerId, p.unitsKilled, p.unitsLost]), [[1, 35, 12], [2, 10, 40]]);
});

test('mergeReports: the game\'s length is the shorter of the two reports\' actual_time_elapsed', () => {
  const players = [{ playerId: 1, teamIndex: 0 }, { playerId: 2, teamIndex: 1 }];
  const reports = [
    { reporterId: 1, standings: standingsOf([0, 1], players, { actualTimeElapsed: 400 }) },
    { reporterId: 2, standings: standingsOf([0, 1], players, { actualTimeElapsed: 90 }) },
  ];
  assert.equal(mergeReports(reports, [1, 2])!.timeElapsed, 90);
  assert.equal(mergeReports([...reports].reverse(), [1, 2])!.timeElapsed, 90);
});

test('mergeReports: an invalid team count is no game; out-of-range team indices and slots past number_of_players are left out', () => {
  const report = (overrides = {}) => [{ reporterId: 1, standings: standingsOf([0, 1], [{ playerId: 1, teamIndex: 0 }, { playerId: 2, teamIndex: 5 }], overrides) }];
  assert.equal(mergeReports(report({ numberOfTeams: 0 }), [1]), null);
  assert.equal(mergeReports(report({ numberOfTeams: 17 }), [1]), null);
  assert.deepEqual(mergeReports(report(), [1, 2])!.players.map((p) => p.playerId), [1]);
  assert.deepEqual(mergeReports(report({ numberOfPlayers: 0 }), [1, 2])!.players, []);
});

// ---- the divisor ----

test('computeScoringAverages: average points of active players (more than 3 games) per bucket', () => {
  const recs = [record(100, 4), record(300, 10), record(5000, 3), record(0, 0)];
  recs[0]!.rankedScoresByGameType[2] = { ...createScoreDatum(), points: 80, gamesPlayed: 5 };
  const avg = computeScoringAverages(recs);
  assert.equal(avg.total, 200);
  assert.equal(avg.byGameType[0], 200);
  assert.equal(avg.byGameType[2], 80);
  assert.equal(avg.byGameType[5], 0);
  assert.equal(avg.byGameType.length, 16);
});

test('computeGameScoringAverages: each game\'s average is over the players that have a set for it, so the divisors differ per game', () => {
  const withSets = (sets: Partial<Record<GameName, ScoreSet>>) => ({ scores: sets as ScoreSets });
  const players = [
    withSets({ MYTH1: record(1000, 10), MYTH2: record(100, 10) }),
    withSets({ MYTH1: record(3000, 10) }),
    withSets({ MYTH2: record(300, 4), MYTH3: record(50, 2) }), // myth3: provisional
    withSets({}), // no set at all
  ];
  const all = computeGameScoringAverages(players);
  assert.equal(all.MYTH1.total, 2000);
  assert.equal(all.MYTH2.total, 200);
  assert.equal(all.MYTH3.total, 0); // its only set is provisional
  assert.equal(divisorFor(all.MYTH1.total), 1000);
  assert.equal(divisorFor(all.MYTH2.total), 100);
});

test('divisorFor: half the average, at least 100', () => {
  assert.equal(divisorFor(0), 100);
  assert.equal(divisorFor(200), 100);
  assert.equal(divisorFor(400), 200);
  assert.equal(divisorFor(1500), 750);
});

test('the loser of a 1v1 on sparse team slots (0 and 14, 15 reported) still gets a last-place loss', () => {
  const g = game([[0, [{ id: 1, share: 0.6 }]], [1, [{ id: 2, share: 0.4 }]]]);
  g.players[1]!.teamIndex = 14;
  g.numberOfTeams = 15;
  g.teamPlaces = Array.from({ length: 15 }, () => 0);
  g.teamPlaces[14] = 1;
  const ev = evaluateGame(g, records([[1, 300], [2, 300]]), averages(400));
  assert.equal(result(ev, 2).won, false);
  assert.equal(result(ev, 2).lastPlace, true);
  assert.equal(result(ev, 1).lastPlace, false);
});

// ---- the ranked minimum: at least MIN_RANKED_PLAYERS players who finished ----

test('countFinishedPlayers: distinct roster players that finished; leavers, guests, duplicates, off-roster and observers are not counted', () => {
  assert.equal(MIN_RANKED_PLAYERS, 4);
  const g = game([[0, [{ id: 1 }, { id: 2 }, { id: 2 }, { id: 3, finished: false }]], [1, [{ id: GUEST }, { id: 4 }, { id: 5 }, { id: 6 }]]], { rosterIds: [1, 2, 3, GUEST, 4, 5] });
  assert.equal(countFinishedPlayers(g), 4);
  assert.equal(countFinishedPlayers(g, new Set([4])), 3);
});

test('a ranked game needs MIN_RANKED_PLAYERS finishers: 1v1, a leaver and a guest are too_few_players and change nothing', () => {
  const four = [1, 2, 3, 4];
  const recsOf = () => records(four.map((id) => [id, 300] as [number, number]));
  const cases: [string, ScoredGame, ScoredGameOutcome][] = [
    ['2v2', game([[0, [{ id: 1 }, { id: 2 }]], [1, [{ id: 3 }, { id: 4 }]]]), ScoredGameOutcome.Scored],
    ['1v1', game([[0, [{ id: 1 }]], [1, [{ id: 2 }]]]), ScoredGameOutcome.TooFewPlayers],
    ['2v2, one leaver', game([[0, [{ id: 1 }, { id: 2 }]], [1, [{ id: 3 }, { id: 4, finished: false }]]]), ScoredGameOutcome.TooFewPlayers],
    ['2v2, one guest', game([[0, [{ id: 1 }, { id: 2 }]], [1, [{ id: 3 }, { id: GUEST }]]], { rosterIds: [1, 2, 3] }), ScoredGameOutcome.TooFewPlayers],
    ['a duplicate slot', game([[0, [{ id: 1 }, { id: 2 }]], [1, [{ id: 3 }, { id: 3 }]]]), ScoredGameOutcome.TooFewPlayers],
  ];
  for (const [name, g, outcome] of cases) {
    const recs = recsOf();
    const ev = evaluateGame(g, recs, averages(400), new Map(), 'ranked', MIN_RANKED_PLAYERS);
    assert.equal(ev.outcome, outcome, name);
    assert.equal(ev.scored, outcome === ScoredGameOutcome.Scored, name);
    applyGameEvaluation(g, recs, ev);
    assert.equal(recs.get(1)!.rankedScore.gamesPlayed, outcome === ScoredGameOutcome.Scored ? 11 : 10, name);
  }
});

test('the minimum is only for ranked: an unranked 1v1 scores; a short or abnormal game keeps its own outcome', () => {
  const duel = (overrides: Partial<ScoredGame> = {}) => game([[0, [{ id: 1 }]], [1, [{ id: 2 }]]], overrides);
  const recs = () => records([[1, 300], [2, 300]]);
  assert.equal(evaluateGame(duel(), recs(), averages(400), new Map(), 'unranked').outcome, ScoredGameOutcome.Scored);
  assert.equal(evaluateGame(duel({ timeElapsed: 100 }), recs(), averages(400), new Map(), 'ranked', MIN_RANKED_PLAYERS).outcome, ScoredGameOutcome.TooShort);
  assert.equal(evaluateGame(duel({ gameEndedCode: GameEndedCode.Normally + 1 }), recs(), averages(400), new Map(), 'ranked', MIN_RANKED_PLAYERS).outcome, ScoredGameOutcome.EndedAbnormally);
});

test('mapFactor multiplies every change after the win clamp and repeat factor, and the 0 floor still applies', () => {
  const duel = (share: number, points: [number, number], mapFactor: number, repeats = 0) =>
    evaluateGame(game([[0, [{ id: 1, share }]], [1, [{ id: 2, share: 1 - share }]]]), records([[1, points[0]], [2, points[1]]]), averages(400), new Map([[1, repeats]]), 'ranked', 0, 0, mapFactor);
  const change = (evaluation: GameEvaluation, id: number) => evaluation.results.find((r) => r.playerId === id && r.bucket === TOTAL_SCORE_BUCKET)!;
  // Evenly matched, 90% of the damage: a plain win is round(32 x (0.6 x 0.5 + 0.4 x 0.9)) = 21 and the loss -(1 + round(15 x 0.54)) = -10.
  const plain = duel(0.9, [300, 300], 1);
  assert.equal(change(plain, 1).rawChange, 21);
  const boosted = duel(0.9, [300, 300], 1.5);
  assert.equal(change(boosted, 1).rawChange, 32); // 31.5 rounds up
  assert.equal(change(boosted, 1).mapFactor, 1.5);
  assert.equal(change(boosted, 2).rawChange, Math.round(change(plain, 2).rawChange * 1.5));
  // Both buckets of one game carry it.
  assert.deepEqual(boosted.results.map((r) => r.mapFactor), [1.5, 1.5, 1.5, 1.5]);
  // The best win clamps at 32 first, so the bonus can reach 48.
  assert.equal(change(duel(1, [0, 3000], 1.5), 1).rawChange, 48);
  // After the repeat factor: 21 x 0.5 = 10.5 -> 11 (Math.round), x 1.5 = 16.5 -> 17 ... computed from the plain repeat result.
  const repeated = change(duel(0.9, [300, 300], 1, 1), 1).rawChange;
  assert.equal(change(duel(0.9, [300, 300], 1.5, 1), 1).rawChange, Math.round(repeated * 1.5));
  // A loser at 5 points can't go below 0.
  const low = change(duel(0.9, [300, 5], 1.5), 2);
  assert.equal(low.pointsAfter, 0);
  assert.equal(low.change, -5);
  // Default: no factor.
  assert.ok(evaluateGame(game([[0, [{ id: 1 }]], [1, [{ id: 2 }]]]), records([[1, 300], [2, 300]]), averages(400)).results.every((r) => r.mapFactor === 1));
});

test('a leaver on the winning team still gets nothing from the map factor', () => {
  const evaluation = evaluateGame(game([[0, [{ id: 1, finished: false }, { id: 3 }]], [1, [{ id: 2 }]]]), records([[1, 300], [2, 300], [3, 300]]), averages(400), new Map(), 'ranked', 0, 0, 1.5);
  assert.equal(evaluation.results.find((r) => r.playerId === 1 && r.bucket === TOTAL_SCORE_BUCKET)!.rawChange, 0);
});
