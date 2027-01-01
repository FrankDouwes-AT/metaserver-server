/**
 * The Stats dialog's server-wide part (_rs_player_info_reply's ranked game data and totals): per game, the top-ranked
 * player, the average and best of each stat, and how many players and orders there are. The original builds it in its
 * rank pass; this port computes it on the first Stats request after a rerank and keeps it until the next one
 * (DbContext.statsRankSummary), instead of loading every player and order on every request. The
 * requested player's own scores in the reply stay live.
 */

import { computeGameRankData } from './ranking';
import { MAXIMUM_NUMBER_OF_GAME_TYPES } from './constants';
import { createScoreSet } from './scoreSets';
import type { OrderStore } from './orderStore';
import type { PlayerStore } from './playerStore';
import type { GameName, GameRankEntry, GameRankSummary, ScoreDatum, ScoreSet, StatsRankSummary } from '../types';

/** One pool's summary: one overall bucket plus one per game type, over `records` (the sets of one game). */
export function buildGameRankSummary(records: { name: string; set: ScoreSet }[]): GameRankSummary {
  const toEntry = (name: string, score: ScoreDatum): GameRankEntry => ({
    name,
    gamesPlayed: score.gamesPlayed,
    points: score.points,
    wins: score.wins,
    damageInflicted: score.damageInflicted,
    damageReceived: score.damageReceived,
  });
  return {
    overall: computeGameRankData(records.map((r) => toEntry(r.name, r.set.rankedScore))),
    byGameType: Array.from({ length: MAXIMUM_NUMBER_OF_GAME_TYPES }, (_, i) =>
      computeGameRankData(records.map((r) => toEntry(r.name, r.set.rankedScoresByGameType[i]!))),
    ),
    total: records.length,
  };
}

/** `game`'s summary from the stores, read lean (score sets and names, not whole records): the players with a set for the
 * game, and every live order (one without a set counts with an empty one), both in id order as whole-table reads gave. */
export function computeStatsRankSummary(players: PlayerStore, orders: OrderStore, game: GameName): StatsRankSummary {
  const playerNames = players.names();
  const playerRecords = players.allScoreSets().flatMap(({ id, scores }) => (scores[game] ? [{ name: playerNames.get(id) ?? '', set: scores[game] }] : []));
  const orderSets = new Map(orders.allScoreSets().map(({ id, scores }) => [id, scores[game]]));
  const orderRecords = [...orders.liveNames()].map(([id, name]) => ({ name, set: orderSets.get(id) ?? createScoreSet() }));
  return { players: buildGameRankSummary(playerRecords), orders: buildGameRankSummary(orderRecords) };
}
