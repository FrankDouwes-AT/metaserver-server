/**
 * Score-set shorthands for tests written when a record had one set of scores: `myth2(x)` is the
 * Myth II set (created, at the bottom of a 1-player ladder, if the record has none yet - a read
 * of a missing set also works but changes nothing stored).
 */

import { ensureScoreSet } from '../../src/db/scoreSets';
import type { GameName, ScoreSet, ScoreSets } from '../../src/types';

export function scoreSetOf(record: { scores: ScoreSets }, game: GameName): ScoreSet {
  return ensureScoreSet(record, game, 1);
}

export function myth2(record: { scores: ScoreSets }): ScoreSet {
  return scoreSetOf(record, 'MYTH2');
}
