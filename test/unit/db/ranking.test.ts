/**
 * build_overall_ranking_data()'s caste math - see the doc comment in src/db/ranking.ts and
 * for the algorithm (users_new/rank.c's calculate_caste_breakpoints).
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { computeCasteRanks, computeGameRankData } from '../../../src/db/ranking';
import { Caste } from '../../../src/types';

test('gamesPlayed 3 or less gets a fixed low caste, regardless of points (rank.c:655: active is games_played > 3)', () => {
  const results = computeCasteRanks([
    { gamesPlayed: 0, points: 0 },
    { gamesPlayed: 1, points: 100 },
    { gamesPlayed: 2, points: 100 },
    { gamesPlayed: 3, points: 100 },
  ]);
  assert.equal(results[0]!.rank, Caste.Dagger);
  assert.equal(results[1]!.rank, Caste.DaggerWithHilt);
  assert.equal(results[2]!.rank, Caste.KrisKnife);
  assert.equal(results[3]!.rank, Caste.KrisKnife);
});

test('numericalRank spans the whole population, sorted by points desc then gamesPlayed desc as a tie-break', () => {
  const results = computeCasteRanks([
    { gamesPlayed: 0, points: 0 }, // last
    { gamesPlayed: 1, points: 100 }, // tied on points with index 2, fewer games -> worse
    { gamesPlayed: 2, points: 100 }, // tied on points with index 1, more games -> better
  ]);
  assert.equal(results[2]!.numericalRank, 1);
  assert.equal(results[1]!.numericalRank, 2);
  assert.equal(results[0]!.numericalRank, 3);
});

test('a player with exactly 3 games is not active: sorts behind one with 4 even with more points, and gets Kris Knife, not a named caste', () => {
  const results = computeCasteRanks([
    { gamesPlayed: 3, points: 100 },
    { gamesPlayed: 4, points: 50 },
  ]);
  assert.equal(results[1]!.numericalRank, 1);
  assert.equal(results[0]!.numericalRank, 2);
  assert.equal(results[1]!.rank, Caste.Comet);
  assert.equal(results[0]!.rank, Caste.KrisKnife);
});

test('nobody is Comet when nobody has more than 3 games', () => {
  const results = computeCasteRanks([
    { gamesPlayed: 3, points: 500 },
    { gamesPlayed: 3, points: 400 },
  ]);
  assert.deepEqual(results.map((r) => r.rank), [Caste.KrisKnife, Caste.KrisKnife]);
});

test('top 8 active players get individually-named castes in rank order; the rest is skipped if fewer than 8 are active', () => {
  const entries = [50, 40, 30, 20, 10].map((points) => ({ gamesPlayed: 10, points }));
  const results = computeCasteRanks(entries);
  assert.deepEqual(
    results.map((r) => r.rank),
    [Caste.Comet, Caste.Sun, Caste.EclipsedSun, Caste.Moon, Caste.Moon],
  );
});

test('a percentile caste whose headcount floors to 0 absorbs every remaining player (rank.c underflows members_in_present_caste)', () => {
  // floor(0.06 * 12) = 0, so Nice Crown (the first percentile caste, filled best-first) takes
  // all 4 players after the top 8.
  const entries = Array.from({ length: 12 }, (_, i) => ({ gamesPlayed: 10, points: 1000 - i }));
  const results = computeCasteRanks(entries);
  assert.deepEqual(
    results.slice(8).map((r) => r.rank),
    [Caste.NiceCrown, Caste.NiceCrown, Caste.NiceCrown, Caste.NiceCrown],
  );
});

test('percentile headcounts are floor(pct x active count incl. the top 8), filled best-first from Nice Crown', () => {
  // 100 active, strictly descending points so sort order == input order. Headcounts are
  // floor(pct * 100): 6/7/9/10/11/12/14/15 from Nice Crown down, which uses 84 of the 92
  // players after the top 8, so Sword & Dagger gets the last 8 rather than its full 16.
  const entries = Array.from({ length: 100 }, (_, i) => ({ gamesPlayed: 10, points: 1000 - i }));
  const results = computeCasteRanks(entries);

  assert.deepEqual(
    results.slice(0, 8).map((r) => r.rank),
    [Caste.Comet, Caste.Sun, Caste.EclipsedSun, Caste.Moon, Caste.Moon, Caste.EclipsedMoon, Caste.EclipsedMoon, Caste.EclipsedMoon],
  );

  const counts = new Map<Caste, number>();
  for (const { rank } of results.slice(8)) counts.set(rank, (counts.get(rank) ?? 0) + 1);
  assert.deepEqual([...counts.entries()], [
    [Caste.NiceCrown, 6],
    [Caste.Crown, 7],
    [Caste.SimpleCrown, 9],
    [Caste.ShieldCrossedAxes, 10],
    [Caste.ShieldCrossedSwords, 11],
    [Caste.Shield, 12],
    [Caste.CrossedAxes, 14],
    [Caste.CrossedSwords, 15],
    [Caste.SwordAndDagger, 8],
  ]);
  assert.equal(results[8]!.rank, Caste.NiceCrown); // best after the top 8
  assert.equal(results[99]!.rank, Caste.SwordAndDagger); // worst
});

test('inactive players do not count toward the percentile population', () => {
  // 12 active + 100 players with 3 games: active count is 12, so Nice Crown's headcount is
  // still floor(0.06 * 12) = 0 and it absorbs the 4 active players after the top 8.
  const active = Array.from({ length: 12 }, (_, i) => ({ gamesPlayed: 10, points: 1000 - i }));
  const inactive = Array.from({ length: 100 }, () => ({ gamesPlayed: 3, points: 5000 }));
  const results = computeCasteRanks([...inactive, ...active]);
  assert.ok(results.slice(0, 100).every((r) => r.rank === Caste.KrisKnife));
  assert.ok(results.slice(108).every((r) => r.rank === Caste.NiceCrown));
});

test('empty input returns empty output', () => {
  assert.deepEqual(computeCasteRanks([]), []);
});

test('computeGameRankData: average/best are computed over the whole population, and topRankedPlayer is whoever computeCasteRanks puts at numericalRank 1', () => {
  const result = computeGameRankData([
    { name: 'champ', gamesPlayed: 10, points: 18, wins: 7, damageInflicted: 6956, damageReceived: 2115 },
    { name: 'scrub', gamesPlayed: 4, points: 2, wins: 1, damageInflicted: 100, damageReceived: 300 },
  ]);
  assert.equal(result.topRankedPlayer, 'champ');
  assert.equal(result.points.best, 18);
  assert.equal(result.points.average, 10); // floor((18 + 2) / 2)
  assert.equal(result.wins.best, 7);
  assert.equal(result.wins.average, 4); // floor((7 + 1) / 2)
  assert.equal(result.damageInflicted.best, 6956);
  assert.equal(result.damageReceived.best, 2115);
  assert.equal(result.gamesPlayed.best, 10);
});

test("computeGameRankData: average truncates like the original's unsigned-long integer division, not rounding", () => {
  const result = computeGameRankData([
    { name: 'a', gamesPlayed: 10, points: 3, wins: 0, damageInflicted: 0, damageReceived: 0 },
    { name: 'b', gamesPlayed: 10, points: 2, wins: 0, damageInflicted: 0, damageReceived: 0 },
  ]);
  assert.equal(result.points.average, 2); // floor(5 / 2) = 2, not 2.5 or 3
});

test('empty input returns a blank summary rather than throwing (no population to divide by)', () => {
  const result = computeGameRankData([]);
  assert.equal(result.topRankedPlayer, '');
  assert.deepEqual(result.points, { average: 0, best: 0 });
});
