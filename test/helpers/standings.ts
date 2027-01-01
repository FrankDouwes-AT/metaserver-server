/**
 * Builds real-layout _game_score_packet bodies (GameScoreData) and bare GameStandings for
 * tests - see rooms/gameStandings.ts and db/gameEvaluator.ts for how they're read back.
 */

import type { GameScoreData, GameScoreEntry, GameStandings } from '../../src/types';

export interface StandingsPlayerSpec {
  playerId: number;
  teamIndex: number;
  /** playerFinishedGameFlag, default true. */
  finished?: boolean;
  pointsKilled?: number;
  pointsLost?: number;
  unitsKilled?: number;
  unitsLost?: number;
  timePlayed?: number;
}

/** Full 16-slot standings (as the decoder returns them) for `places` (team index -> place)
 * and `players`, in slot order. */
export function standingsOf(places: number[], players: StandingsPlayerSpec[], overrides: Partial<GameStandings> = {}): GameStandings {
  return {
    gameEndedCode: 0,
    gameScoring: 0,
    versionNumber: 1,
    timeLimit: 18000, // ticks: 10 minutes
    actualTimeElapsed: 9000, // ticks: 5 minutes
    reportingPlayerId: 0,
    numberOfPlayers: players.length,
    numberOfTeams: places.length,
    teams: Array.from({ length: 16 }, (_, i) => ({
      place: places[i] ?? 0,
      captainPlayerIndex: 0,
      teamValidFlag: i < places.length ? 1 : 0,
      teamEliminatedFlag: 0,
      timeOfElimination: 0,
    })),
    players: Array.from({ length: 16 }, (_, i) => {
      const p = players[i];
      return {
        teamIndex: p?.teamIndex ?? 0,
        playerFinishedGameFlag: p && p.finished === false ? 0 : p ? 1 : 0,
        timePlayed: p?.timePlayed ?? 0,
        unitsKilled: p?.unitsKilled ?? 0,
        unitsLost: p?.unitsLost ?? 0,
        pointsKilled: p?.pointsKilled ?? 0,
        pointsLost: p?.pointsLost ?? 0,
        playerId: p?.playerId ?? 0,
      };
    }),
    ...overrides,
  };
}

/** A two-team game: every `won` player on team 0 (first place), everyone else on team 1
 * (last place). `reporterId` fills the standings' own reporter field, which differs between
 * two real clients' otherwise identical reports. */
export function buildGameScore(gameId: number, reporterId: number, outcome: GameScoreEntry[]): GameScoreData {
  return {
    gameId,
    standings: {
      gameEndedCode: 0,
      gameScoring: 0,
      versionNumber: 1,
      timeLimit: 18000, // ticks: 10 minutes
      actualTimeElapsed: 9000, // ticks: 5 minutes
      reportingPlayerId: reporterId,
      numberOfPlayers: outcome.length,
      numberOfTeams: 2,
      teams: [0, 1].map((place) => ({ place, captainPlayerIndex: 0, teamValidFlag: 1, teamEliminatedFlag: 0, timeOfElimination: 0 })),
      players: outcome.map(({ playerId, won, finished, unitsKilled, unitsLost }) => ({
        teamIndex: won ? 0 : 1,
        playerFinishedGameFlag: finished === false ? 0 : 1,
        timePlayed: 300,
        unitsKilled: unitsKilled ?? 0,
        unitsLost: unitsLost ?? 0,
        pointsKilled: 0,
        pointsLost: 0,
        playerId,
      })),
    },
  };
}
