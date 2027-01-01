/**
 * Score sets: a player's or order's scores in one game. Players have a
 * set only for the games they have logged in with; orders always have all four.
 */

import { GAME_NAMES } from '../protocol/constants';
import { createScoreDatum } from './factories';
import { MAXIMUM_NUMBER_OF_GAME_TYPES } from './constants';
import type { GameName, ScoreSet, ScoreSets } from '../types';

/** Every bucket zero, including numericalRank. */
export function createScoreSet(): ScoreSet {
  return {
    unrankedScore: createScoreDatum(),
    tournamentScore: createScoreDatum(),
    rankedScore: createScoreDatum(),
    rankedScoresByGameType: Array.from({ length: MAXIMUM_NUMBER_OF_GAME_TYPES }, () => createScoreDatum()),
  };
}

/** The record's set for `game`, or an empty one when it has none. The empty set is a throwaway:
 * changing it changes nothing stored - use ensureScoreSet() to write. */
export function scoreSetFor(record: { scores: ScoreSets }, game: GameName): ScoreSet {
  return record.scores[game] ?? createScoreSet();
}

/** handle_new_user_packet/handle_create_order_packet (users_new/main.c:1533-1537, :1643-1647) start every
 * bucket's numerical_rank at the record count + 1 - the bottom of the ladder - rather than new_user()'s
 * zero, so a new account shows "Rank N/N", not "Rank 0/N", until the next timed rerank. Caste stays zero. */
export function createScoreSetAt(initialNumericalRank: number): ScoreSet {
  const set = createScoreSet();
  for (const score of [set.unrankedScore, set.tournamentScore, set.rankedScore, ...set.rankedScoresByGameType]) score.numericalRank = initialNumericalRank;
  return set;
}

/** The record's set for `game`, created at `initialNumericalRank` if it has none. Does not persist. */
export function ensureScoreSet(record: { scores: ScoreSets }, game: GameName, initialNumericalRank: number): ScoreSet {
  return (record.scores[game] ??= createScoreSetAt(initialNumericalRank));
}

/** The games the record has a set for, in GAME_NAMES order. */
export function gamesWithScores(record: { scores: ScoreSets }): GameName[] {
  return GAME_NAMES.filter((game) => record.scores[game] !== undefined);
}

/** The admin score reset: every set the record has (or just `game`'s, if it has one) back to zero, numerical rank
 * included - the next rerank sets that. The sets stay, so the record keeps playing the same games. */
export function resetScoreSets(record: { scores: ScoreSets }, game?: GameName): void {
  for (const name of game ? [game] : gamesWithScores(record)) {
    if (record.scores[name]) record.scores[name] = createScoreSet();
  }
}
