/**
 * Ranking/caste recompute - ported from users_new/rank.c's build_overall_ranking_data. The original is a stateful,
 * resumable, multi-call process (up to 1000 records per call, to avoid blocking its single-threaded event loop)
 * cycling through 17 ranking passes - overall + one per game type - for players, then again for orders. That
 * constraint doesn't apply to this port's async Node server, so each pass recomputes the full table synchronously.
 * The *schedule* is the original's, though: scheduleRankingRecompute runs a pass at startup and then every
 * RERANK_PERIOD_SECONDS (idle_userd, users_new/main.c:872- 881). Nothing else reranks - not a scored game, not a
 * web-admin score reset - so castes and numerical ranks only move on that timer, exactly as in the original.
 *
 * Each pass also returns the Elo scoring's per-bucket active-player averages, per game
 * (db/gameEvaluator.ts's computeGameScoringAverages), which
 * the caller keeps in memory so identical games score identically between reranks.
 */

import { computeCasteRanks } from './ranking';
import { computeGameScoringAverages } from './gameEvaluator';
import { GAME_NAMES } from '../protocol/constants';
import { MAXIMUM_NUMBER_OF_GAME_TYPES, RERANK_PERIOD_SECONDS } from './constants';
import { Caste } from '../types';
import type { OrderStore } from './orderStore';
import type { PlayerStore } from './playerStore';
import type { GameScoringAverages, ScoreDatum, ScoreSet } from '../types';

export function recomputeRankings(players: PlayerStore, orders: OrderStore): GameScoringAverages {
  // Score sets only, not whole records: the pass reads and writes nothing else.
  const allPlayers = players.allScoreSets();
  const allOrders = orders.allScoreSets();
  for (const game of GAME_NAMES) {
    recomputeSets(allPlayers.flatMap((p) => p.scores[game] ?? []), true);
    recomputeSets(allOrders.flatMap((o) => o.scores[game] ?? []), false);
  }
  players.updateRanks(allPlayers);
  orders.updateRanks(allOrders);
  return computeGameScoringAverages(allPlayers);
}

/** Owners (players, then orders) whose ranks one chunk of recomputeRankingsInChunks writes. */
export const RERANK_CHUNK_OWNERS = 250;

/** recomputeRankings with the writes spread over event-loop turns: the read and the rank math stay one
 * synchronous turn, then the ranks of `chunk` owners are written per transaction with a setImmediate between, so the process
 * (every room) stalls for one chunk at a time, not the whole write. Resolves to undefined when `stopped()` ended the pass
 * between chunks (shutdown), with the rest of the ranks unwritten. A game scored between chunks keeps its points (only rank
 * columns are written here); its ranks are set by the next pass. */
export async function recomputeRankingsInChunks(
  players: PlayerStore,
  orders: OrderStore,
  chunk = RERANK_CHUNK_OWNERS,
  stopped: () => boolean = () => false,
): Promise<GameScoringAverages | undefined> {
  const allPlayers = players.allScoreSets();
  const allOrders = orders.allScoreSets();
  for (const game of GAME_NAMES) {
    recomputeSets(allPlayers.flatMap((p) => p.scores[game] ?? []), true);
    recomputeSets(allOrders.flatMap((o) => o.scores[game] ?? []), false);
  }
  const averages = computeGameScoringAverages(allPlayers);
  const size = Math.max(1, Math.floor(chunk));
  for (const [owners, store] of [[allPlayers, players], [allOrders, orders]] as const) {
    for (let from = 0; from < owners.length; from += size) {
      await new Promise<void>((resolve) => setImmediate(resolve));
      if (stopped()) return undefined;
      store.updateRanks(owners.slice(from, from + size));
    }
  }
  return averages;
}

/** idle_userd()'s rerank (users_new/main.c:872-881): `last_rerank` starts at 0, so the first
 * pass runs straight away at startup, then one every `periodMs`. Returns a function that stops the timer. The
 * original also calls update_rooms_on_rank_data after each pass, which sends rooms the caste breakpoints; that packet
 * isn't ported (_rs_rank_update_packet), and no room is told about per-player caste changes here -
 * that only happens after a scored game (RoomLinkServer.sendClientRanking), as in the original. `onAverages` gets
 * each pass's scoring averages. The startup pass is synchronous (nothing is running yet); `onTick` replaces
 * the timer's passes. */
export function scheduleRankingRecompute(
  players: PlayerStore,
  orders: OrderStore,
  periodMs = RERANK_PERIOD_SECONDS * 1000,
  onAverages: (averages: GameScoringAverages) => void = () => {},
  /** What the timer runs after the startup pass instead of a synchronous pass (metaserver.ts: DbContext.rerank, chunked). */
  onTick?: () => void,
): () => void {
  onAverages(recomputeRankings(players, orders));
  const timer = setInterval(onTick ?? (() => onAverages(recomputeRankings(players, orders))), periodMs);
  return () => clearInterval(timer);
}

/** One game's ranking passes (the plan's "17 passes per game"): over the sets of the players (or orders) that have one.
 * Only the players' overall pass assigns a caste: rank.c:155 is the one call to
 * calculate_caste_breakpoints. Every other pass (per game type, and all of the orders' passes)
 * only updates numerical_rank, so their `rank` stays 0. The original leaves whatever `rank` is
 * stored there; this port writes 0, so castes left behind by earlier versions of this port get
 * cleared. `highest_rank` is never assigned anywhere in rank.c, so it's cleared the same way
 *. */
function recomputeSets(sets: ScoreSet[], assignOverallCaste: boolean): void {
  applyRanks(sets.map((set) => set.rankedScore), assignOverallCaste);
  applyRanks(sets.map((set) => set.unrankedScore), assignOverallCaste);
  // The tournament ladder has a numerical rank only, no caste.
  applyRanks(sets.map((set) => set.tournamentScore), false);
  for (let gameType = 0; gameType < MAXIMUM_NUMBER_OF_GAME_TYPES; gameType++) {
    applyRanks(sets.map((set) => set.rankedScoresByGameType[gameType]!), false);
  }
}

function applyRanks(scores: ScoreDatum[], assignCaste: boolean): void {
  const computed = computeCasteRanks(scores);
  computed.forEach(({ rank, numericalRank }, i) => {
    const score = scores[i]!;
    score.rank = assignCaste ? rank : Caste.Dagger;
    score.numericalRank = numericalRank;
    score.highestRank = 0;
  });
}
