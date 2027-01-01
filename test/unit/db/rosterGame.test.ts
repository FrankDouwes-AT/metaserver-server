/** The roster game gate (db/rosterGame.ts): outsiders, mixed/repeated registered teams, observers. */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { checkRosterGame } from '../../../src/db/rosterGame';
import { GameEndedCode, ScoredGameDiscardReason } from '../../../src/types';
import type { ScoredGame, RoomRosterEntry } from '../../../src/types';

const GUEST = 0x40000001;

/** A game of `teams` (player ids per team, team index = position), every player on the room's roster. */
function game(teams: number[][]): ScoredGame {
  const players = teams.flatMap((ids, teamIndex) => ids.map((playerId) => ({ playerId, teamIndex, finished: true, pointsKilled: 0, pointsLost: 0, unitsKilled: 0, unitsLost: 0 })));
  return { gameEndedCode: GameEndedCode.Normally, timeElapsed: 9000, gameScoring: 0, numberOfTeams: teams.length, teamPlaces: teams.map((_, i) => i), players, rosterIds: players.map((p) => p.playerId) };
}

/** entrant id -> its players. */
function roster(entrants: Record<number, number[]>): RoomRosterEntry[] {
  return Object.entries(entrants).flatMap(([entrantId, ids]) => ids.map((playerId) => ({ entrantId: Number(entrantId), playerId })));
}

test('ffa: a game between roster players passes unchanged', () => {
  const g = game([[1], [2]]);
  const check = checkRosterGame(g, roster({ 10: [1], 11: [2] }), new Set(), 'solo');
  assert.ok(!check.discard);
  assert.deepEqual(check.game, g);
});

test('a player who is not on the roster discards the game, with their id', () => {
  const check = checkRosterGame(game([[1], [2]]), roster({ 10: [1] }), new Set(), 'solo');
  assert.deepEqual(check, { discard: ScoredGameDiscardReason.Outsider, playerId: 2 });
});

test('a guest discards the game', () => {
  const check = checkRosterGame(game([[1], [GUEST]]), roster({ 10: [1], 11: [2] }), new Set(), 'solo');
  assert.deepEqual(check, { discard: ScoredGameDiscardReason.Outsider, playerId: GUEST });
});

test('an observer is removed before anything is counted, and does not discard the game', () => {
  const check = checkRosterGame(game([[1, 3], [2]]), roster({ 10: [1], 11: [2] }), new Set([3]), 'solo');
  assert.ok(!check.discard);
  assert.deepEqual(check.game.players.map((p) => p.playerId), [1, 2], 'not in the team size');
  assert.deepEqual(check.game.rosterIds, [1, 2]);
});

test('teams: a team of one registered team passes', () => {
  const check = checkRosterGame(game([[1, 2], [3, 4]]), roster({ 10: [1, 2], 11: [3, 4] }), new Set(), 'teams');
  assert.ok(!check.discard);
});

test('teams: a team mixing two registered teams discards the game', () => {
  const check = checkRosterGame(game([[1, 3], [2, 4]]), roster({ 10: [1, 2], 11: [3, 4] }), new Set(), 'teams');
  assert.equal(check.discard, ScoredGameDiscardReason.MixedTeam);
});

test('teams: two in-game teams of the same registered team discard the game', () => {
  const check = checkRosterGame(game([[1], [2]]), roster({ 10: [1, 2], 11: [3] }), new Set(), 'teams');
  assert.equal(check.discard, ScoredGameDiscardReason.RepeatedTeam);
});

test('teams: an observer on a team does not make it mixed', () => {
  const check = checkRosterGame(game([[1, 2, 5], [3]]), roster({ 10: [1, 2], 11: [3] }), new Set([5]), 'teams');
  assert.ok(!check.discard);
});

test('ffa has no team check: two players of one entrant on different teams pass', () => {
  const check = checkRosterGame(game([[1], [2]]), roster({ 10: [1, 2] }), new Set(), 'solo');
  assert.ok(!check.discard);
});

test('a player admitted without an entrant (the organiser) is an outsider in a game', () => {
  const check = checkRosterGame(game([[1], [9]]), [{ playerId: 1, entrantId: 10 }, { playerId: 9, entrantId: null }], new Set(), 'solo');
  assert.deepEqual(check, { discard: ScoredGameDiscardReason.Outsider, playerId: 9 });
});
