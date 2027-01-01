import { test } from 'node:test';
import assert from 'node:assert/strict';
import { classifyGame, sameScoreReport } from '../../../src/rooms/gameStandings';
import { GameClassification } from '../../../src/types';
import { standingsOf } from '../../helpers/standings';

const base = () =>
  standingsOf([0, 1], [
    { playerId: 10, teamIndex: 0, pointsKilled: 5 },
    { playerId: 11, teamIndex: 1 },
    { playerId: 12, teamIndex: 1 },
  ]);

test('sameScoreReport: reporter-specific fields and slot order do not matter', () => {
  const fromOtherReporter = standingsOf(
    [0, 1],
    [
      { playerId: 12, teamIndex: 1, pointsLost: 900 },
      { playerId: 10, teamIndex: 0, pointsKilled: 7, timePlayed: 12 },
      { playerId: 11, teamIndex: 1, finished: false },
    ],
    { reportingPlayerId: 11, actualTimeElapsed: 999 },
  );
  assert.ok(sameScoreReport(base(), fromOtherReporter));
});

test('sameScoreReport: the header fields must match', () => {
  for (const override of [{ gameEndedCode: 1 }, { versionNumber: 2 }, { numberOfPlayers: 2 }, { numberOfTeams: 3 }, { gameScoring: 4 }]) {
    assert.ok(!sameScoreReport(base(), { ...base(), ...override }), JSON.stringify(override));
  }
});

test('sameScoreReport (Elo): team places must match', () => {
  const swapped = base();
  swapped.teams[0]!.place = 1;
  swapped.teams[1]!.place = 0;
  assert.ok(!sameScoreReport(base(), swapped));
});

test('sameScoreReport (Elo): team membership must match, even when the winners do', () => {
  // Same winner (10), but 12 moved from the losing team to a third slot index on team 0.
  const moved = base();
  moved.players[2]!.teamIndex = 0;
  assert.ok(!sameScoreReport(base(), moved));
  // A different player in a slot.
  const swappedId = base();
  swappedId.players[2]!.playerId = 13;
  assert.ok(!sameScoreReport(base(), swappedId));
});

test('sameScoreReport: slots past number_of_players and team places past number_of_teams are ignored', () => {
  const noisy = base();
  noisy.players[5]!.playerId = 99;
  noisy.teams[7]!.place = 3;
  assert.ok(sameScoreReport(base(), noisy));
});

test('classifyGame: the tournament flag wins over ranked, and a nonzero order makes an order game', () => {
  assert.equal(classifyGame(false, false, 0), GameClassification.UnrankedNormal);
  assert.equal(classifyGame(false, false, 3), GameClassification.UnrankedOrder);
  assert.equal(classifyGame(true, false, 0), GameClassification.RankedNormal);
  assert.equal(classifyGame(true, false, 1), GameClassification.RankedOrder);
  assert.equal(classifyGame(true, true, 0), GameClassification.TournamentNormal);
  assert.equal(classifyGame(false, true, 1), GameClassification.TournamentOrder);
});
