/**
 * Elo-style scoring's history: every agreed game userd
 * receives, both agreeing reports' raw standings, and each player's points change per bucket
 * (the scored_* tables in db/database.ts). Written by RoomLinkServer.handleRsScoreGame in the
 * same transaction as the players it scores; read back for the repeated-opponent rule
 * (recentOpponentSets) and for "why did I get +12?".
 */

import { prepared } from './statementCache';
import type { DatabaseSync } from 'node:sqlite';
import { withTransaction } from './database';
import { TOTAL_SCORE_BUCKET, TOURNAMENT_SCORE_BUCKET, UNRANKED_SCORE_BUCKET } from './gameEvaluator';
import { GameClassification, ScoredGameOutcome } from '../types';
import { FIRST_GUEST_PLAYER_ID, MAXIMUM_PLAYERS_PER_MAP, MAXIMUM_TEAMS_PER_MAP } from '../protocol/constants';
import type {
  GameName,
  PlayerGameResultRow,
  PlayerRecentGameRow,
  ScoredGameListRow,
  ScoredGameParticipantRow,
  ScoredGameRecord,
  ScoredGameReportPlayerRow,
  ScoredGameReportRow,
  ScoredGameReportTeamRow,
  ScoredGameResultRow,
  ScoredGameRow,
  DiscardedGameRow,
  RosterResultRow,
} from '../types';

export class ScoredGameStore {
  constructor(private readonly db: DatabaseSync) {}

  /** Stores one agreed game and returns its id. The game's header columns come from the
   * first report, which the second agrees with (rooms/gameStandings.ts's sameScoreReport),
   * except time_elapsed: the merged length the game was scored against. Each report's own
   * actual_time_elapsed goes on its scored_game_reports row. */
  insert(game: ScoredGameRecord): number {
    return withTransaction(this.db, () => {
      const first = game.reports[0]!.standings;
      const { lastInsertRowid } = prepared(this.db,
          `INSERT INTO scored_games (scored_at, room_id, classification, game, game_type, game_ended_code, version, time_limit,
             time_elapsed, number_of_players, number_of_teams, total_divisor, game_type_divisor, outcome, map_name, game_name, film_file,
             tournament_id, discard_reason, discard_player_id, featured_map_id)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          game.scoredAt,
          game.roomId,
          game.classification,
          game.game,
          first.gameScoring,
          first.gameEndedCode,
          first.versionNumber,
          first.timeLimit,
          game.timeElapsed,
          first.numberOfPlayers,
          first.numberOfTeams,
          game.evaluation.totalDivisor,
          game.evaluation.gameTypeDivisor,
          game.evaluation.outcome,
          game.mapName,
          game.gameName,
          game.filmFile,
          game.tournamentId ?? null,
          game.discard?.reason ?? null,
          game.discard?.playerId ?? null,
          game.featuredMapId ?? null,
        );
      const gameId = Number(lastInsertRowid);

      const insertReport = prepared(this.db, 'INSERT INTO scored_game_reports (game_id, reporter_id, time_elapsed) VALUES (?, ?, ?)');
      const insertTeam = prepared(this.db,
        `INSERT INTO scored_game_report_teams (game_id, reporter_id, team_index, place, captain_player_index, valid, eliminated,
           time_of_elimination) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      const insertPlayer = prepared(this.db,
        `INSERT INTO scored_game_report_players (game_id, reporter_id, slot, player_id, team_index, finished, time_played,
           units_killed, units_lost, points_killed, points_lost) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      for (const { reporterId, standings } of game.reports) {
        insertReport.run(gameId, reporterId, standings.actualTimeElapsed);
        const teamCount = Math.max(0, Math.min(standings.numberOfTeams, MAXIMUM_TEAMS_PER_MAP));
        standings.teams.slice(0, teamCount).forEach((team, teamIndex) => {
          insertTeam.run(gameId, reporterId, teamIndex, team.place, team.captainPlayerIndex, team.teamValidFlag, team.teamEliminatedFlag, team.timeOfElimination);
        });
        const playerCount = Math.max(0, Math.min(standings.numberOfPlayers, MAXIMUM_PLAYERS_PER_MAP));
        standings.players.slice(0, playerCount).forEach((p, slot) => {
          insertPlayer.run(gameId, reporterId, slot, p.playerId, p.teamIndex, p.playerFinishedGameFlag, p.timePlayed, p.unitsKilled, p.unitsLost, p.pointsKilled, p.pointsLost);
        });
      }

      const insertResult = prepared(this.db,
        `INSERT INTO scored_game_results (game_id, player_id, bucket, team_index, won, last_place, leaver, rating, provisional,
           team_size, team_rating, opponent_teams, opponent_size, opponent_rating, expected, rank_part, damage_part,
           repeat_factor, map_factor, points_before, raw_change, change, points_after)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      for (const r of game.evaluation.results) {
        insertResult.run(
          gameId,
          r.playerId,
          r.bucket,
          r.teamIndex,
          r.won ? 1 : 0,
          r.lastPlace ? 1 : 0,
          r.leaver ? 1 : 0,
          r.rating,
          r.provisional ? 1 : 0,
          r.teamSize,
          r.teamRating,
          r.opponentTeams,
          r.opponentSize,
          r.opponentRating,
          r.expected,
          r.rankPart,
          r.damagePart,
          r.repeatFactor,
          r.mapFactor,
          r.pointsBefore,
          r.rawChange,
          r.change,
          r.pointsAfter,
        );
      }
      return gameId;
    });
  }

  /** The repeated-opponent rule's history: for each game of `game` scored for `playerId` at or after
   * `since` (unix seconds, any game type - a game of another game says nothing), the ids of everyone who wasn't on their team,
   * guests excluded. Read from the game's first stored report, which both reports agree on. */
  recentOpponentSets(playerId: number, game: GameName, since: number, classification: GameClassification = GameClassification.RankedNormal): number[][] {
    const rows = prepared(this.db,
        `SELECT p.game_id, p.player_id, p.team_index
           FROM scored_game_report_players p
           JOIN (SELECT DISTINCT r.game_id FROM scored_game_results r JOIN scored_games g ON g.id = r.game_id
                  WHERE r.player_id = ? AND g.scored_at >= ? AND g.game = ? AND g.classification = ?) recent ON recent.game_id = p.game_id
          WHERE p.reporter_id = (SELECT MIN(reporter_id) FROM scored_game_reports WHERE game_id = p.game_id)`,
      )
      .all(playerId, since, game, classification) as unknown as ScoredGameParticipantRow[];

    const byGame = new Map<number, ScoredGameParticipantRow[]>();
    for (const row of rows) byGame.set(row.game_id, [...(byGame.get(row.game_id) ?? []), row]);
    const sets: number[][] = [];
    for (const participants of byGame.values()) {
      const own = participants.find((p) => p.player_id === playerId);
      if (!own) continue;
      const opponents = participants.filter((p) => p.team_index !== own.team_index && p.player_id < FIRST_GUEST_PLAYER_ID).map((p) => p.player_id);
      sets.push([...new Set(opponents)]);
    }
    return sets;
  }

  /** The repeated-opponent rule's history for an order (results of an order game are stored under the order's id): for each
   * order game of `game` since `since` that scored `orderId`, the ids of the orders on the other teams. */
  recentOrderOpponentSets(orderId: number, game: GameName, since: number, classification: GameClassification = GameClassification.RankedOrder): number[][] {
    const rows = prepared(this.db,
        `SELECT r.game_id, o.player_id AS opponent
           FROM scored_game_results r
           JOIN scored_games g ON g.id = r.game_id
           JOIN scored_game_results o ON o.game_id = r.game_id AND o.bucket = r.bucket AND o.team_index != r.team_index
          WHERE r.player_id = ? AND r.bucket = ? AND g.classification = ?
            AND g.scored_at >= ? AND g.game = ?`,
      )
      .all(orderId, classification === GameClassification.UnrankedOrder ? UNRANKED_SCORE_BUCKET : TOTAL_SCORE_BUCKET, classification, since, game) as unknown as { game_id: number; opponent: number }[];
    const byGame = new Map<number, number[]>();
    for (const { game_id, opponent } of rows) byGame.set(game_id, [...(byGame.get(game_id) ?? []), opponent]);
    return [...byGame.values()].map((opponents) => [...new Set(opponents)]);
  }

  find(gameId: number): ScoredGameRow | undefined {
    return prepared(this.db, 'SELECT * FROM scored_games WHERE id = ?').get(gameId) as unknown as ScoredGameRow | undefined;
  }

  /** Up to `limit` games with an id above `afterId`, oldest first; narrowed by room, by the room roster's ref (the
   * tournament_id column) or by game. The API's catch-up list for `game.scored` events. */
  listAfter(afterId: number, limit: number, filter: { roomId?: number; ref?: number; game?: GameName } = {}): ScoredGameRow[] {
    const where = ['id > ?'];
    const args: Array<number | string> = [afterId];
    if (filter.roomId !== undefined) (where.push('room_id = ?'), args.push(filter.roomId));
    if (filter.ref !== undefined) (where.push('tournament_id = ?'), args.push(filter.ref));
    if (filter.game !== undefined) (where.push('game = ?'), args.push(filter.game));
    return this.db.prepare(`SELECT * FROM scored_games WHERE ${where.join(' AND ')} ORDER BY id LIMIT ?`).all(...args, limit) as unknown as ScoredGameRow[];
  }

  all(): ScoredGameRow[] {
    return prepared(this.db, 'SELECT * FROM scored_games ORDER BY id').all() as unknown as ScoredGameRow[];
  }

  results(gameId: number): ScoredGameResultRow[] {
    return prepared(this.db, 'SELECT * FROM scored_game_results WHERE game_id = ? ORDER BY player_id, bucket').all(gameId) as unknown as ScoredGameResultRow[];
  }

  /** The newest `limit` games (of `game` only, if given), each with how many distinct players its results changed. */
  recent(limit: number, game?: GameName): ScoredGameListRow[] {
    return prepared(this.db,
        `SELECT g.*, (SELECT COUNT(DISTINCT player_id) FROM scored_game_results r WHERE r.game_id = g.id) AS scored_players
           FROM scored_games g ${game ? 'WHERE g.game = ?' : ''} ORDER BY g.id DESC LIMIT ?`,
      )
      .all(...(game ? [game, limit] : [limit])) as unknown as ScoredGameListRow[];
  }

  /** The game's reports, the one the room received first first. */
  reports(gameId: number): ScoredGameReportRow[] {
    return prepared(this.db, 'SELECT * FROM scored_game_reports WHERE game_id = ? ORDER BY rowid').all(gameId) as unknown as ScoredGameReportRow[];
  }

  reportTeams(gameId: number): ScoredGameReportTeamRow[] {
    return prepared(this.db, 'SELECT * FROM scored_game_report_teams WHERE game_id = ? ORDER BY reporter_id, team_index')
      .all(gameId) as unknown as ScoredGameReportTeamRow[];
  }

  reportPlayers(gameId: number): ScoredGameReportPlayerRow[] {
    return prepared(this.db, 'SELECT * FROM scored_game_report_players WHERE game_id = ? ORDER BY reporter_id, slot')
      .all(gameId) as unknown as ScoredGameReportPlayerRow[];
  }

  /** A player's newest `limit` results in one bucket (TOTAL_SCORE_BUCKET for the total), of `game` only if given. The unranked bucket gives unranked normal games, the tournament bucket tournament normal ones, any other bucket ranked normal ones. */
  resultsForPlayer(playerId: number, bucket: number, limit: number, game?: GameName): PlayerGameResultRow[] {
    return prepared(this.db,
        `SELECT r.*, g.scored_at, g.game_type, g.game, g.map_name, g.game_name, g.film_file, g.featured_map_id FROM scored_game_results r JOIN scored_games g ON g.id = r.game_id
          WHERE r.player_id = ? AND r.bucket = ? AND g.classification = ${bucket === UNRANKED_SCORE_BUCKET ? GameClassification.UnrankedNormal : bucket === TOURNAMENT_SCORE_BUCKET ? GameClassification.TournamentNormal : GameClassification.RankedNormal} ${game ? 'AND g.game = ?' : ''} ORDER BY r.game_id DESC LIMIT ?`,
      )
      .all(...(game ? [playerId, bucket, game, limit] : [playerId, bucket, limit])) as unknown as PlayerGameResultRow[];
  }

  /** A player's newest `limit` games of `game`, scored or not, found through their row in the first report's standings
   * so order games (results keyed by order id) and games with no results are covered. An order game's result is its
   * order's row on the player's team; the bucket is the unranked one for unranked classifications, else the total. */
  recentGamesForPlayer(playerId: number, game: GameName, limit: number): PlayerRecentGameRow[] {
    return this.playerGames(playerId, `g.game = ? AND g.classification <= ${GameClassification.RankedOrder}`, [game], limit);
  }

  /** A player's games in one tournament, newest first (tournamentGamesForPlayer shares recentGamesForPlayer's participant query). */
  tournamentGamesForPlayer(tournamentId: number, playerId: number, limit = 200): PlayerRecentGameRow[] {
    return this.playerGames(playerId, 'g.tournament_id = ?', [tournamentId], limit);
  }

  private playerGames(playerId: number, where: string, args: (string | number)[], limit: number): PlayerRecentGameRow[] {
    const unranked = `(${GameClassification.UnrankedNormal}, ${GameClassification.UnrankedOrder})`;
    const tournament = `(${GameClassification.TournamentNormal}, ${GameClassification.TournamentOrder})`;
    const orders = `(${GameClassification.UnrankedOrder}, ${GameClassification.RankedOrder})`;
    const rows = prepared(this.db,
        `SELECT g.id AS game_id, g.scored_at, g.room_id, g.classification, g.game_type, g.outcome, g.map_name, g.game_name, g.film_file, g.featured_map_id,
                p.team_index, p.units_killed, p.units_lost, p.points_killed, p.points_lost,
                r.won, r.change, r.points_after, r.leaver
           FROM scored_game_report_players p
           JOIN scored_games g ON g.id = p.game_id
           LEFT JOIN scored_game_results r ON r.game_id = g.id
            AND r.bucket = CASE WHEN g.classification IN ${unranked} THEN ${UNRANKED_SCORE_BUCKET} WHEN g.classification IN ${tournament} THEN ${TOURNAMENT_SCORE_BUCKET} ELSE ${TOTAL_SCORE_BUCKET} END
            AND (CASE WHEN g.classification IN ${orders} THEN r.team_index = p.team_index ELSE r.player_id = p.player_id END)
          WHERE p.player_id = ? AND ${where}
            AND p.reporter_id = (SELECT MIN(reporter_id) FROM scored_game_reports WHERE game_id = p.game_id)
          GROUP BY g.id ORDER BY g.id DESC LIMIT ?`,
      )
      .all(playerId, ...args, limit) as unknown as (Omit<PlayerRecentGameRow, 'teammates' | 'opponents'> & { team_index: number })[];
    if (rows.length === 0) return [];

    const participants = prepared(this.db,
        `SELECT p.game_id, p.player_id, p.team_index FROM scored_game_report_players p
          WHERE p.game_id IN (${rows.map(() => '?').join(', ')})
            AND p.reporter_id = (SELECT MIN(reporter_id) FROM scored_game_reports WHERE game_id = p.game_id)`,
      )
      .all(...rows.map((row) => row.game_id)) as unknown as ScoredGameParticipantRow[];
    return rows.map(({ team_index, ...row }) => {
      const others = participants.filter((p) => p.game_id === row.game_id && p.player_id !== playerId);
      const ids = (own: boolean) => [...new Set(others.filter((p) => (p.team_index === team_index) === own).map((p) => p.player_id))];
      return { ...row, teammates: ids(true), opponents: ids(false) };
    });
  }

  // --- roster games ---

  /** Every scored result on the tournament ladder (bucket -3) of the games a room roster's `ref` tagged, with the player's
   * damage in that game and their ladder points now. The web derives its tournament standings from these rows. */
  rosterResults(ref: number): RosterResultRow[] {
    return prepared(this.db,
        `SELECT r.game_id AS gameId, r.player_id AS playerId, r.won, r.change, r.points_after AS pointsAfter, g.scored_at AS scoredAt,
                (SELECT ps.points FROM player_scores ps WHERE ps.player_id = r.player_id AND ps.game = g.game AND ps.bucket = ${TOURNAMENT_SCORE_BUCKET}) AS points,
                COALESCE(p.points_killed, 0) AS pointsKilled, COALESCE(p.points_lost, 0) AS pointsLost,
                COALESCE(p.units_killed, 0) AS unitsKilled, COALESCE(p.units_lost, 0) AS unitsLost
           FROM scored_game_results r
           JOIN scored_games g ON g.id = r.game_id
           LEFT JOIN scored_game_report_players p ON p.game_id = g.id AND p.player_id = r.player_id
            AND p.reporter_id = (SELECT MIN(reporter_id) FROM scored_game_reports WHERE game_id = g.id)
          WHERE g.tournament_id = ? AND g.outcome = '${ScoredGameOutcome.Scored}' AND r.bucket = ${TOURNAMENT_SCORE_BUCKET}
          ORDER BY r.game_id, r.player_id`,
      )
      .all(ref) as unknown as RosterResultRow[];
  }

  /** The tournament's discarded games, newest first. */
  discardedGames(tournamentId: number): DiscardedGameRow[] {
    return prepared(this.db,
        `SELECT id, scored_at, room_id, map_name, game_name, discard_reason, discard_player_id FROM scored_games
          WHERE tournament_id = ? AND outcome = '${ScoredGameOutcome.Discarded}' ORDER BY id DESC`,
      )
      .all(tournamentId) as unknown as DiscardedGameRow[];
  }

  /** Games played in total: every stored game except a tournament's `discarded` ones (outcome is nullable). */
  count(): number {
    return (prepared(this.db, "SELECT COUNT(*) AS n FROM scored_games WHERE outcome IS NOT 'discarded'").get() as { n: number }).n;
  }

  reportCount(gameId: number): number {
    return (prepared(this.db, 'SELECT COUNT(*) AS n FROM scored_game_reports WHERE game_id = ?').get(gameId) as { n: number }).n;
  }
}
