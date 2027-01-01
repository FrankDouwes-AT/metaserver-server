/**
 * Elo-style game scoring, a deliberate deviation from bungie_net_game_evaluate's fixed +3/-1
 * (users_new/game_evaluator.c:55-122). The full rules, worked examples and the reasoning behind every constant are
 * in the scoring rules; this file follows its sections in order.
 *
 * Everything here is pure: mergeReports reduces the room's two agreeing reports to one
 * ScoredGame, evaluateGame computes every player's points change per bucket from ratings
 * snapshotted before anyone changes, and applyGameEvaluation writes the result onto the
 * records. RoomLinkServer.handleRsScoreGame loads, saves and stores around them.
 */

import { MAXIMUM_NUMBER_OF_GAME_TYPES } from './constants';
import { FIRST_GUEST_PLAYER_ID, GAME_NAMES, MAXIMUM_PLAYERS_PER_MAP, MAXIMUM_TEAMS_PER_MAP, MYTH_TICKS_PER_SECOND } from '../protocol/constants';
import { GameClassification, GameEndedCode, ScoredGameOutcome } from '../types';
import type {
  GameEvaluation,
  GameScoreReport,
  GameScoringAverages,
  ScoreDatum,
  ScoreLadder,
  ScoredGame,
  ScoredGamePlayer,
  ScoredGameResult,
  ScoreSet,
  ScoreSets,
  ScoringAverages,
} from '../types';

/** scored_game_results.bucket for rankedScore; game-type buckets use the game type. */
export const TOTAL_SCORE_BUCKET = -1;
/** scored_game_results.bucket for unrankedScore (player_scores' UNRANKED_BUCKET). */
export const UNRANKED_SCORE_BUCKET = -2;
/** scored_game_results.bucket for tournamentScore (player_scores' TOURNAMENT_BUCKET). */
export const TOURNAMENT_SCORE_BUCKET = -3;

/** Team strength S = size^ALPHA x 10^(rating / divisor). */
export const ALPHA = 1;
/** divisor = max(MIN_DIVISOR, DIVISOR_FACTOR x the bucket's active-player average). */
export const DIVISOR_FACTOR = 0.5;
export const MIN_DIVISOR = 100;
/** A win is +clamp(round(WIN_SCALE x part), MIN_WIN, WIN_SCALE). */
export const WIN_SCALE = 32;
export const MIN_WIN = 3;
/** A loss is -(LOSS_FLAT + round(LOSS_SCALE x part)): -1 to -(LOSS_FLAT + LOSS_SCALE). */
export const LOSS_FLAT = 1;
export const LOSS_SCALE = 15;
/** part = RANK_WEIGHT x R + (1 - RANK_WEIGHT) x D. */
export const RANK_WEIGHT = 0.6;
/** Games played in a bucket at or below which a player is provisional there - rank.h's
 * GAMES_PLAYED_KRIS_DAGGER_CASTE, the same cutoff as castes and the divisor's "active". */
export const PROVISIONAL_GAMES = 3;
/** A game shorter than this (actual_time_elapsed, in game ticks) changes nothing, like one
 * that didn't end normally. Two minutes. The standings' times are ticks, confirmed
 * 2026-09-28 by a real client's _game_score_packet: a 2-minute game reported time_limit 3600
 * and actual_time_elapsed 4815 (the 2 minutes plus planning).
 * "Which games count". */
export const MIN_GAME_TICKS = 2 * 60 * MYTH_TICKS_PER_SECOND;
/** A game in a ranked room scores only if at least this many players finished it (countFinishedPlayers);
 * fewer is ScoredGameOutcome.TooFewPlayers. Unranked and tournament games have no minimum. */
export const MIN_RANKED_PLAYERS = 4;
/** The repeated-opponent rule: how far back previous games count... */
export const REPEAT_WINDOW_SECONDS = 24 * 60 * 60;
/** ...the share of this game's opponents a previous game must share to count... */
export const REPEAT_OPPONENT_SHARE = 0.5;
/** ...and a win's scale by that count (0, 1, 2 or more), never below MIN_REPEAT_WIN. */
export const REPEAT_WIN_FACTORS = [1, 2 / 3, 1 / 3];
export const MIN_REPEAT_WIN = 1;

/** Normal games in ranked and unranked rooms are scored by the same rules, a ranked room's into `rankedScore` and its
 * game-type bucket, an unranked room's into `unrankedScore` alone (isUnrankedClassification; the web pages hide it).
 * A tournament room's game goes into `tournamentScore` (isTournamentClassification), but only through the tournament
 * gate (db/tournamentGame.ts), so it isn't a "scored classification" here. */
export function isScoredClassification(classification: GameClassification): boolean {
  return classification === GameClassification.RankedNormal || classification === GameClassification.UnrankedNormal;
}

/** A game in a tournament room (normal or order flag): scores the tournament ladder, while its tournament runs. */
export function isTournamentClassification(classification: GameClassification): boolean {
  return classification === GameClassification.TournamentNormal || classification === GameClassification.TournamentOrder;
}

/** The ladder a classification scores into. */
export function ladderOf(classification: GameClassification): ScoreLadder {
  if (isTournamentClassification(classification)) return 'tournament';
  return isUnrankedClassification(classification) ? 'unranked' : 'ranked';
}

/** The ladder's total bucket (scored_game_results.bucket, player_scores.bucket). */
export function ladderBucket(ladder: ScoreLadder): number {
  return ladder === 'tournament' ? TOURNAMENT_SCORE_BUCKET : ladder === 'unranked' ? UNRANKED_SCORE_BUCKET : TOTAL_SCORE_BUCKET;
}

function ladderScore(record: ScoreSet, ladder: ScoreLadder): ScoreDatum {
  return ladder === 'tournament' ? record.tournamentScore : ladder === 'unranked' ? record.unrankedScore : record.rankedScore;
}

/** An order game in a ranked or unranked room: scores the orders on the teams, not the players (db/orderGame.ts). */
export function isScoredOrderClassification(classification: GameClassification): boolean {
  return classification === GameClassification.RankedOrder || classification === GameClassification.UnrankedOrder;
}

/** A game that scores the unranked score (a separate ladder with its own average and ranks) instead of the ranked one. */
export function isUnrankedClassification(classification: GameClassification): boolean {
  return classification === GameClassification.UnrankedNormal || classification === GameClassification.UnrankedOrder;
}

export function isGuestPlayerId(playerId: number): boolean {
  return playerId >= FIRST_GUEST_PLAYER_ID;
}

/** The game-type bucket's index, or null for an out-of-range game_scoring (the original
 * indexes the array unchecked; this scores only the total then). */
export function gameTypeBucket(gameScoring: number): number | null {
  return Number.isInteger(gameScoring) && gameScoring >= 0 && gameScoring < MAXIMUM_NUMBER_OF_GAME_TYPES ? gameScoring : null;
}

/** The average points of active players (more than PROVISIONAL_GAMES games) in each bucket of
 * one game's sets - computed on the rerank pass (db/rankingRecompute.ts) and kept in memory. */
export function computeScoringAverages(records: ScoreSet[]): ScoringAverages {
  const average = (scores: ScoreDatum[]): number => {
    const active = scores.filter((s) => s.gamesPlayed > PROVISIONAL_GAMES);
    return active.length === 0 ? 0 : active.reduce((sum, s) => sum + s.points, 0) / active.length;
  };
  return {
    total: average(records.map((r) => r.rankedScore)),
    unranked: average(records.map((r) => r.unrankedScore)),
    tournament: average(records.map((r) => r.tournamentScore)),
    byGameType: Array.from({ length: MAXIMUM_NUMBER_OF_GAME_TYPES }, (_, gameType) => average(records.map((r) => r.rankedScoresByGameType[gameType]!))),
  };
}

/** computeScoringAverages for every game, over the players that have a set for it. */
export function computeGameScoringAverages(players: { scores: ScoreSets }[]): GameScoringAverages {
  const averages = {} as GameScoringAverages;
  for (const game of GAME_NAMES) averages[game] = computeScoringAverages(players.flatMap((p) => p.scores[game] ?? []));
  return averages;
}

export function divisorFor(average: number): number {
  return Math.max(MIN_DIVISOR, DIVISOR_FACTOR * average);
}

/** Reduces the two agreeing reports to one game (two reports must agree). Returns null for an invalid team count, which isn't a real game. Players come
 * from the first report's slots (the second agrees on who is on which team); a slot whose
 * team index is out of range is left out. Damage is the lower pointsKilled and the higher
 * pointsLost of the two reports, so one report can't inflate its sender's damage share, and
 * a player only finished if both reports say so. The game's length is the shorter of the
 * reports' actual_time_elapsed, so one report can't stretch a quick game past
 * MIN_GAME_TICKS. */
export function mergeReports(reports: GameScoreReport[], rosterIds: number[]): ScoredGame | null {
  const first = reports[0]?.standings;
  if (!first) return null;
  const teamCount = first.numberOfTeams;
  if (!Number.isInteger(teamCount) || teamCount < 1 || teamCount > MAXIMUM_TEAMS_PER_MAP) return null;

  const slotsOf = (standings: GameScoreReport['standings']) =>
    standings.players
      .slice(0, Math.max(0, Math.min(standings.numberOfPlayers, MAXIMUM_PLAYERS_PER_MAP)))
      .filter((p) => p.teamIndex >= 0 && p.teamIndex < teamCount);
  const others = reports.slice(1).map((r) => slotsOf(r.standings));

  const players: ScoredGamePlayer[] = slotsOf(first).map((slot) => {
    const merged: ScoredGamePlayer = {
      playerId: slot.playerId,
      teamIndex: slot.teamIndex,
      finished: slot.playerFinishedGameFlag !== 0,
      pointsKilled: slot.pointsKilled,
      pointsLost: slot.pointsLost,
      unitsKilled: slot.unitsKilled,
      unitsLost: slot.unitsLost,
    };
    for (const slots of others) {
      const same = slots.find((p) => p.playerId === slot.playerId);
      if (!same) continue;
      merged.pointsKilled = Math.min(merged.pointsKilled, same.pointsKilled);
      merged.pointsLost = Math.max(merged.pointsLost, same.pointsLost);
      merged.unitsKilled = Math.min(merged.unitsKilled, same.unitsKilled);
      merged.unitsLost = Math.max(merged.unitsLost, same.unitsLost);
      merged.finished &&= same.playerFinishedGameFlag !== 0;
    }
    return merged;
  });

  return {
    gameEndedCode: first.gameEndedCode,
    timeElapsed: Math.min(...reports.map((r) => r.standings.actualTimeElapsed)),
    gameScoring: first.gameScoring,
    numberOfTeams: teamCount,
    teamPlaces: first.teams.slice(0, teamCount).map((t) => t.place),
    players,
    rosterIds,
  };
}

/** Who receives points: the first slot of each roster player with a record. Guests, players
 * outside the roster and duplicate slots only count toward team size, at the average rating. */
function receivingSlots(game: ScoredGame, records: ReadonlyMap<number, ScoreSet>): Set<ScoredGamePlayer> {
  const seen = new Set<number>();
  const receiving = new Set<ScoredGamePlayer>();
  for (const player of game.players) {
    if (seen.has(player.playerId)) continue;
    seen.add(player.playerId);
    if (isGuestPlayerId(player.playerId) || !game.rosterIds.includes(player.playerId) || !records.has(player.playerId)) continue;
    receiving.add(player);
  }
  return receiving;
}

/** Distinct real players (not guests, on the roster, not in `observerIds`) that finished the game -
 * the count behind MIN_RANKED_PLAYERS. Run it on the player game, before an order game collapses to one slot per order. */
export function countFinishedPlayers(game: ScoredGame, observerIds: ReadonlySet<number> = new Set()): number {
  const counted = new Set<number>();
  for (const player of game.players) {
    if (player.finished && !isGuestPlayerId(player.playerId) && game.rosterIds.includes(player.playerId) && !observerIds.has(player.playerId)) counted.add(player.playerId);
  }
  return counted.size;
}

/** The ids on other teams than `playerId`'s, guests excluded - the repeated-opponent rule's
 * "opponents". Empty if the player isn't in the game. */
export function opponentsOf(game: ScoredGame, playerId: number): number[] {
  const own = game.players.find((p) => p.playerId === playerId);
  if (!own) return [];
  return [...new Set(game.players.filter((p) => p.teamIndex !== own.teamIndex && !isGuestPlayerId(p.playerId)).map((p) => p.playerId))];
}

/** How many previous games (each given as its opponent ids) shared at least
 * REPEAT_OPPONENT_SHARE of this game's opponents. */
export function countRepeatGames(opponents: number[], previousOpponentSets: number[][]): number {
  if (opponents.length === 0) return 0;
  return previousOpponentSets.filter((previous) => {
    const shared = opponents.filter((id) => previous.includes(id)).length;
    return shared >= opponents.length * REPEAT_OPPONENT_SHARE;
  }).length;
}

export function repeatFactor(repeatGames: number): number {
  return REPEAT_WIN_FACTORS[Math.min(repeatGames, REPEAT_WIN_FACTORS.length - 1)]!;
}

/** E for a side of `size`/`rating` against `opponentCount` opponents of the given average
 * size and rating: S / (S + K x S_opponent). Written as 1 / (1 + K x (size ratio)^ALPHA x
 * 10^(rating gap / divisor)) so a huge rating gap gives 0 or 1 instead of Infinity/Infinity. */
function expectedResult(size: number, rating: number, opponentSize: number, opponentRating: number, opponentCount: number, divisor: number): number {
  return 1 / (1 + opponentCount * (opponentSize / size) ** ALPHA * 10 ** ((opponentRating - rating) / divisor));
}

function average(values: number[]): number {
  return values.reduce((sum, v) => sum + v, 0) / values.length;
}

/** d = pointsKilled / (pointsKilled + pointsLost), 0.5 when both are 0. Negative values from
 * a malformed report count as 0.
 *
 * Both are Myth's own net numbers: damage dealt is minus the damage to your own units, and
 * damage received includes it. So friendly fire lowers only the share of the player who did
 * it, and two players' numbers don't mirror when anyone hits their own units - intended, */
function damageShare(player: ScoredGamePlayer): number {
  const killed = Math.max(0, player.pointsKilled);
  const lost = Math.max(0, player.pointsLost);
  return killed + lost === 0 ? 0.5 : killed / (killed + lost);
}

interface TeamSnapshot {
  teamIndex: number;
  place: number;
  size: number;
  rating: number;
}

/** Scores one bucket of a normally ended game. `scoreOf` picks the bucket from a record. */
function evaluateBucket(
  game: ScoredGame,
  bucket: number,
  bucketAverage: number,
  scoreOf: (record: ScoreSet) => ScoreDatum,
  records: ReadonlyMap<number, ScoreSet>,
  receiving: Set<ScoredGamePlayer>,
  repeatGames: ReadonlyMap<number, number>,
  mapFactor: number,
): ScoredGameResult[] {
  const divisor = divisorFor(bucketAverage);
  // A rating counts only for a receiving, non-provisional player; everyone else is average.
  const ratingOf = (player: ScoredGamePlayer): number => {
    if (!receiving.has(player)) return bucketAverage;
    const score = scoreOf(records.get(player.playerId)!);
    return score.gamesPlayed > PROVISIONAL_GAMES ? score.points : bucketAverage;
  };

  const teams = new Map<number, TeamSnapshot>();
  const ratings = new Map<number, number[]>();
  for (const player of game.players) {
    ratings.set(player.teamIndex, [...(ratings.get(player.teamIndex) ?? []), ...Array.from({ length: player.size ?? 1 }, () => ratingOf(player))]);
  }
  for (const [teamIndex, memberRatings] of ratings) {
    teams.set(teamIndex, { teamIndex, place: game.teamPlaces[teamIndex]!, size: memberRatings.length, rating: average(memberRatings) });
  }

  // Last place is the highest place among teams that have players: `numberOfTeams` is the highest
  // slot used + 1 in real 1.8.x reports, so `numberOfTeams - 1` misses sparse slots.
  const lastPlaceValue = Math.max(...[...teams.values()].map((t) => t.place));
  const winners = [...teams.values()].filter((t) => t.place === 0);
  const nonWinners = [...teams.values()].filter((t) => t.place !== 0);
  // No non-winning team (one team, or everyone tied first) - or no winner at all: no points.
  if (winners.length === 0 || nonWinners.length === 0) return [];

  const opponentSize = average(nonWinners.map((t) => t.size));
  const opponentRating = average(nonWinners.map((t) => t.rating));
  const winningSize = average(winners.map((t) => t.size));
  const winningRating = average(winners.map((t) => t.rating));
  const expectedFor = (team: TeamSnapshot): number =>
    team.place === 0
      ? expectedResult(team.size, team.rating, opponentSize, opponentRating, nonWinners.length, divisor)
      : expectedResult(team.size, team.rating, winningSize, winningRating, 1, divisor);

  const results: ScoredGameResult[] = [];
  for (const player of receiving) {
    const team = teams.get(player.teamIndex)!;
    const won = team.place === 0;
    const leaver = !player.finished;
    const expected = expectedFor(team);
    const d = damageShare(player);
    const rankPart = won ? 1 - expected : expected;
    const damagePart = won ? d : 1 - d;
    const part = RANK_WEIGHT * rankPart + (1 - RANK_WEIGHT) * damagePart;
    const factor = won ? repeatFactor(repeatGames.get(player.playerId) ?? 0) : 1;

    let change: number;
    if (won && leaver) change = 0;
    else if (won) change = Math.max(MIN_REPEAT_WIN, Math.round(Math.min(WIN_SCALE, Math.max(MIN_WIN, Math.round(WIN_SCALE * part))) * factor));
    else change = -(LOSS_FLAT + Math.round(LOSS_SCALE * part));
    // The map of the month raises the stakes both ways, after the win clamp and the repeat factor and before the floor at 0.
    if (mapFactor !== 1) change = Math.round(change * mapFactor);

    const score = scoreOf(records.get(player.playerId)!);
    const pointsBefore = score.points;
    const pointsAfter = Math.max(0, pointsBefore + change);
    results.push({
      playerId: player.playerId,
      bucket,
      teamIndex: player.teamIndex,
      won,
      lastPlace: !won && team.place === lastPlaceValue,
      leaver,
      rating: ratingOf(player),
      provisional: score.gamesPlayed <= PROVISIONAL_GAMES,
      teamSize: team.size,
      teamRating: team.rating,
      opponentTeams: won ? nonWinners.length : winners.length,
      opponentSize: won ? opponentSize : winningSize,
      opponentRating: won ? opponentRating : winningRating,
      expected,
      rankPart,
      damagePart,
      repeatFactor: factor,
      mapFactor,
      pointsBefore,
      rawChange: change,
      change: pointsAfter - pointsBefore,
      pointsAfter,
    });
  }
  return results;
}

/** Every player's points change in both buckets, from
 * ratings read before anyone changes. `minimumPlayers` is the finished-player minimum (MIN_RANKED_PLAYERS for a
 * ranked room, 0 otherwise); `finishedPlayers` defaults to countFinishedPlayers(game), and an order game passes the count
 * of its player game. `records` holds the roster players' stored records by
 * id; `mapFactor` (default 1) multiplies every change of a game on the map of the month; `repeatGames` each player's count of previous games against largely the same opponents
 * (countRepeatGames). A result's `change` is what's actually applied, after the 0 floor. */
export function evaluateGame(
  game: ScoredGame,
  records: ReadonlyMap<number, ScoreSet>,
  averages: ScoringAverages,
  repeatGames: ReadonlyMap<number, number> = new Map(),
  ladder: ScoreLadder = 'ranked',
  minimumPlayers = 0,
  finishedPlayers: number = minimumPlayers > 0 ? countFinishedPlayers(game) : 0,
  mapFactor = 1,
): GameEvaluation {
  // An unranked or tournament game scores that ladder's total only: no game-type bucket.
  const gameType = ladder === 'ranked' ? gameTypeBucket(game.gameScoring) : null;
  const totalAverage = ladder === 'tournament' ? averages.tournament : ladder === 'unranked' ? averages.unranked : averages.total;
  const totalDivisor = divisorFor(totalAverage);
  const gameTypeDivisor = gameType === null ? null : divisorFor(averages.byGameType[gameType]!);
  if (game.gameEndedCode !== GameEndedCode.Normally || game.timeElapsed < MIN_GAME_TICKS) {
    const outcome = game.gameEndedCode !== GameEndedCode.Normally ? ScoredGameOutcome.EndedAbnormally : ScoredGameOutcome.TooShort;
    return { scored: false, outcome, totalDivisor, gameTypeDivisor, results: [] };
  }

  if (finishedPlayers < minimumPlayers) {
    return { scored: false, outcome: ScoredGameOutcome.TooFewPlayers, totalDivisor, gameTypeDivisor, results: [] };
  }

  const receiving = receivingSlots(game, records);
  const results = evaluateBucket(game, ladderBucket(ladder), totalAverage, (r) => ladderScore(r, ladder), records, receiving, repeatGames, mapFactor);
  if (gameType !== null) {
    results.push(...evaluateBucket(game, gameType, averages.byGameType[gameType]!, (r) => r.rankedScoresByGameType[gameType]!, records, receiving, repeatGames, mapFactor));
  }
  const outcome = results.length > 0 ? ScoredGameOutcome.Scored : ScoredGameOutcome.NoContest;
  return { scored: true, outcome, totalDivisor, gameTypeDivisor, results };
}

/** Writes an evaluation onto the records: for a scored game, games played and damage for
 * every receiving player in both buckets (game_evaluator.c:77-86), then each result's points,
 * a win for a finished player on a first-place team, a loss for a last-place one, and
 * highest_points on a new high after a win (only a win moves it, as in the original).
 * Returns the ids of the players changed. */
export function applyGameEvaluation(game: ScoredGame, records: ReadonlyMap<number, ScoreSet>, evaluation: GameEvaluation, ladder: ScoreLadder = 'ranked'): number[] {
  if (!evaluation.scored) return [];
  const gameType = ladder === 'ranked' ? gameTypeBucket(game.gameScoring) : null;
  const totalOf = (record: ScoreSet): ScoreDatum => ladderScore(record, ladder);
  const bucketsOf = (record: ScoreSet): ScoreDatum[] => (gameType === null ? [totalOf(record)] : [record.rankedScore, record.rankedScoresByGameType[gameType]!]);

  const changed: number[] = [];
  for (const player of receivingSlots(game, records)) {
    for (const score of bucketsOf(records.get(player.playerId)!)) {
      score.gamesPlayed += 1;
      score.damageInflicted += player.pointsKilled;
      score.damageReceived += player.pointsLost;
      score.unitsKilled += player.unitsKilled;
      score.unitsLost += player.unitsLost;
    }
    changed.push(player.playerId);
  }
  for (const result of evaluation.results) {
    const record = records.get(result.playerId)!;
    const score = result.bucket === ladderBucket(ladder) ? totalOf(record) : record.rankedScoresByGameType[result.bucket]!;
    score.points = result.pointsAfter;
    if (result.won && !result.leaver) score.wins += 1;
    if (result.lastPlace) score.losses += 1;
    if (result.won && score.points > score.highestPoints) score.highestPoints = score.points;
  }
  return changed;
}
