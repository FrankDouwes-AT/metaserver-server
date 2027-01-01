/**
 * The web-admin `rg`/reset_game_type command's effect: users_new/main.c's
 * reset_player_scores_by_game_type()/reset_order_scores_by_game_type(). Zeroes one game type's
 * ranked score bucket on EVERY player, or on EVERY order - there is no single-record form,
 * in this port or the original. Shared by the binary web-admin
 * protocol (server/WebAdminServer.ts) and the HTML admin UI (webadmin/httpAdminServer.ts).
 *
 * Matches the original: only `rankedScoresByGameType[gameType]` of each set changes. The original then
 * calls scoring_datum_adjust_total() on the overall ranked score, but that's an empty stub
 * (game_evaluator.c), so the overall score is untouched there too. Also like the original,
 * it fails when there are no records of the targeted kind at all (its
 * get_first_*_information() fails). DEVIATION: an out-of-range game type fails instead of
 * writing past the end of the array, which the original never checks. Like every admin
 * score reset, it doesn't rerank; the next timed pass does (db/rankingRecompute.ts).
 */

import { MAXIMUM_NUMBER_OF_GAME_TYPES } from './constants';
import { createScoreDatum } from './factories';
import type { OrderStore } from './orderStore';
import type { PlayerStore } from './playerStore';
import { ResetGameTypeTarget } from '../types';
import type { GameName, ScoreSet, ScoreSets } from '../types';

function setsOf(record: { scores: ScoreSets }, game: GameName | undefined): ScoreSet[] {
  return game === undefined ? Object.values(record.scores) : record.scores[game] ? [record.scores[game]] : [];
}

/** The wire selector -> target mapping: nonzero means orders, zero means players. */
export function resetGameTypeTargetFromSelector(selector: number): ResetGameTypeTarget {
  return selector !== 0 ? ResetGameTypeTarget.Orders : ResetGameTypeTarget.Players;
}

/** Returns false (nothing changed) for an out-of-range game type or an empty target set. `actor`: who asked, for the
 * score revisions (only records that actually change get one). `game`: only that game's
 * sets (the HTML admin's per-game reset); none = every game's, which is all the binary `rg` command can ask for
 *. */
export function resetGameTypeScores(players: PlayerStore, orders: OrderStore, target: ResetGameTypeTarget, gameType: number, actor: string, game?: GameName): boolean {
  if (!Number.isInteger(gameType) || gameType < 0 || gameType >= MAXIMUM_NUMBER_OF_GAME_TYPES) return false;
  const cause = { kind: 'reset_game_type', actor } as const;

  if (target === ResetGameTypeTarget.Orders) {
    const all = orders.all();
    for (const order of all) {
      for (const set of setsOf(order, game)) set.rankedScoresByGameType[gameType] = createScoreDatum();
      orders.update(order, cause);
    }
    return all.length > 0;
  }

  const all = players.all();
  for (const player of all) {
    for (const set of setsOf(player, game)) set.rankedScoresByGameType[gameType] = createScoreDatum();
    players.update(player, cause);
  }
  return all.length > 0;
}
