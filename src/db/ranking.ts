/**
 * build_overall_ranking_data()'s caste math (users_new/rank.c -
 * for the full write-up and why the resumable/chunked batching that surrounds this in the
 * original doesn't apply here). Pure: takes plain `{gamesPlayed, points}` pairs, returns one
 * `{rank, numericalRank}` per entry in the *same order as the input* - the caller zips the
 * result back onto whichever ScoreDatum bucket (overall or one game type, player or order)
 * it read the entries from.
 */

import { Caste } from '../types';
import type { ComputedRank, GameRankData, GameRankEntry, RankableEntry, RankingStat } from '../types';

// Best-first: rank 1 (Comet) .. rank 8 (last EclipsedMoon).
const TOP_EIGHT_CASTES: Caste[] = [
  Caste.Comet,
  Caste.Sun,
  Caste.EclipsedSun,
  Caste.Moon,
  Caste.Moon,
  Caste.EclipsedMoon,
  Caste.EclipsedMoon,
  Caste.EclipsedMoon,
];

// rank.c's rank_percentages[], indexed by caste: the share of the *whole* active population
// (named top 8 included) each normal caste holds. Dagger..Kris Knife are 0 - they're only
// reached if the walk below runs past Sword & Dagger, where a 0 headcount absorbs the rest,
// same as the original.
const RANK_PERCENTAGES: number[] = [0, 0, 0, 0.16, 0.15, 0.14, 0.12, 0.11, 0.10, 0.09, 0.07, 0.06];

// rank.h's GAMES_PLAYED_KRIS_DAGGER_CASTE: a player is "active" (eligible for a named or
// percentile caste) only with *more* than this many games (rank.c:655).
const GAMES_PLAYED_KRIS_DAGGER_CASTE = 3;

export function computeCasteRanks(entries: RankableEntry[]): ComputedRank[] {
  const results: ComputedRank[] = entries.map(() => ({ rank: Caste.Dagger, numericalRank: 0 }));

  // Step 1+2: compare_rankings (rank.c:743): active (gamesPlayed > 3) first, then points desc,
  // then gamesPlayed desc. Stable sort, so any further tie keeps input order. (The original's
  // "active b beats inactive a" branch is unreachable, rank.c:759-760 - a bug not reproduced.)
  const sortedIndices = entries
      .map((_, index) => index)
      .sort((a, b) => {
        const entryA = entries[a]!;
        const entryB = entries[b]!;
        const aActive = entryA.gamesPlayed > GAMES_PLAYED_KRIS_DAGGER_CASTE ? 1 : 0;
        const bActive = entryB.gamesPlayed > GAMES_PLAYED_KRIS_DAGGER_CASTE ? 1 : 0;
        if (aActive !== bActive) return bActive - aActive;
        if (entryA.points !== entryB.points) return entryB.points - entryA.points;
        return entryB.gamesPlayed - entryA.gamesPlayed;
      });

  sortedIndices.forEach((entryIndex, position) => {
    results[entryIndex]!.numericalRank = position + 1;
  });

  // Step 3 (calculate_caste_breakpoints, rank.c:645): inactive players get a caste straight
  // from gamesPlayed; the active ones are collected in step-1's (best-first) order.
  const activeIndices: number[] = [];
  for (const entryIndex of sortedIndices) {
    const { gamesPlayed } = entries[entryIndex]!;
    if (gamesPlayed > GAMES_PLAYED_KRIS_DAGGER_CASTE) activeIndices.push(entryIndex);
    else if (gamesPlayed < 1) results[entryIndex]!.rank = Caste.Dagger;
    else if (gamesPlayed === 1) results[entryIndex]!.rank = Caste.DaggerWithHilt;
    else results[entryIndex]!.rank = Caste.KrisKnife;
  }

  const topEightCount = Math.min(TOP_EIGHT_CASTES.length, activeIndices.length);
  for (let i = 0; i < topEightCount; i++) {
    results[activeIndices[i]!]!.rank = TOP_EIGHT_CASTES[i]!;
  }

  assignPercentileCastes(activeIndices, topEightCount, results);

  return results;
}

const EMPTY_RANKING_STAT: RankingStat = { average: 0, best: 0 };
const EMPTY_GAME_RANK_DATA: GameRankData = {
  topRankedPlayer: '',
  points: EMPTY_RANKING_STAT,
  gamesPlayed: EMPTY_RANKING_STAT,
  wins: EMPTY_RANKING_STAT,
  damageInflicted: EMPTY_RANKING_STAT,
  damageReceived: EMPTY_RANKING_STAT,
};

/** `calculate_rankings_for_gametype`'s room-wide leaderboard summary (users_new/rank.c) - the
 * data behind the Stats dialog's "Top Ranked:" name and each stat's progress bar (bar fill is
 * value/best). `average`/`best` are computed over the *whole* population passed in (same one
 * computeCasteRanks() assigns numericalRank over, not just the "active" gamesPlayed>3 subset -
 * matches the original's own loop, which has no such filter); `average` truncates like the
 * original's unsigned-long `/=`. `topRankedPlayer` is whoever computeCasteRanks() puts at
 * numericalRank 1 - re-derived here (not read off a possibly-stale persisted ScoreDatum) so
 * this always reflects the entries actually passed in, the same way the original's batch job
 * always re-sorts from scratch rather than trusting a previous pass's result. */
export function computeGameRankData(entries: GameRankEntry[]): GameRankData {
  if (entries.length === 0) return EMPTY_GAME_RANK_DATA;

  const ranks = computeCasteRanks(entries);
  const topIndex = ranks.findIndex((r) => r.numericalRank === 1);

  const stat = (pick: (e: GameRankEntry) => number): RankingStat => {
    let best = 0;
    let sum = 0;
    for (const entry of entries) {
      const value = pick(entry);
      if (value > best) best = value;
      sum += value;
    }
    return { average: Math.floor(sum / entries.length), best };
  };

  return {
    topRankedPlayer: topIndex === -1 ? '' : entries[topIndex]!.name,
    points: stat((e) => e.points),
    gamesPlayed: stat((e) => e.gamesPlayed),
    wins: stat((e) => e.wins),
    damageInflicted: stat((e) => e.damageInflicted),
    damageReceived: stat((e) => e.damageReceived),
  };
}

/** Step 4, rank.c:720-738: everyone after the top 8, best-first, starting at Nice Crown and
 * walking down. Each caste's headcount is `rank_percentages[caste] * active_player_count` in C
 * `float` math, truncated, where the count includes the top 8. A headcount of 0 makes the
 * original's `members_in_present_caste--` underflow, so that caste absorbs every remaining
 * player (e.g. with 9-16 active players, everyone after the top 8 is Nice Crown). */
function assignPercentileCastes(activeIndices: number[], firstIndex: number, results: ComputedRank[]): void {
  const activeCount = Math.fround(activeIndices.length);
  let caste: number = Caste.EclipsedMoon;
  let membersLeft = 0;
  for (let n = firstIndex; n < activeIndices.length; n++) {
    if (membersLeft === 0) {
      caste--;
      membersLeft = Math.floor(Math.fround(Math.fround(RANK_PERCENTAGES[caste]!) * activeCount)) || Infinity;
    }
    results[activeIndices[n]!]!.rank = caste as Caste;
    membersLeft--;
  }
}
