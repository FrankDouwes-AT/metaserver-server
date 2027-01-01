import type { GameName } from './packets';
import { GameClassification } from './roomLink';
import type { GameScoreReport } from './roomProtocol';

// ---------------------------------------------------------------------------------------
// Elo-style game scoring (db/gameEvaluator.ts, db/scoredGameStore.ts) - see
// Not wire protocol data.
// ---------------------------------------------------------------------------------------

/** The rerank's per-bucket average points of active players (more than 3 games in that
 * bucket), players only - the rating a guest, non-roster or provisional player counts as,
 * and what the Elo divisor is derived from (db/rankingRecompute.ts's
 * computeScoringAverages). */
export interface ScoringAverages {
  total: number;
  /** The unranked score's average, which unranked games' Elo divisor derives from. */
  unranked: number;
  /** The tournament ladder's average, which tournament games' Elo divisor derives from. */
  tournament: number;
  /** One per game type, MAXIMUM_NUMBER_OF_GAME_TYPES long. */
  byGameType: number[];
}

/** Which ladder a game scores into: the ranked total (and its game-type bucket), the unranked total or the tournament total. */
export type ScoreLadder = 'ranked' | 'unranked' | 'tournament';

/** Each game's ScoringAverages: the Elo divisor of a game is derived
 * only from the players with a set for that game. */
export type GameScoringAverages = Record<GameName, ScoringAverages>;

/** One standings slot of an agreed game, after merging the two reports
 * (db/gameEvaluator.ts's mergeReports): the lower pointsKilled and the higher pointsLost of
 * the two, and finished only if both reports say so. */
export interface ScoredGamePlayer {
  playerId: number;
  teamIndex: number;
  finished: boolean;
  pointsKilled: number;
  pointsLost: number;
  unitsKilled: number;
  unitsLost: number;
  /** How many players this slot stands for in its team's size and rating: 1 (the default) for a player, an
   * order's member count for the one slot an order game's order is reduced to (db/orderGame.ts). */
  size?: number;
}

/** An agreed game, reduced to what db/gameEvaluator.ts scores. `players` holds every
 * standings slot with a valid team index, guests, duplicates and non-roster players
 * included, since they all count toward team size. */
export interface ScoredGame {
  gameEndedCode: number;
  /** The shorter of the two reports' actual_time_elapsed. */
  timeElapsed: number;
  gameScoring: number;
  numberOfTeams: number;
  /** teams[i].place for every team index 0 .. numberOfTeams. */
  teamPlaces: number[];
  players: ScoredGamePlayer[];
  rosterIds: number[];
}

/** One player's points change in one bucket - also one scored_game_results row. `bucket` is
 * TOTAL_SCORE_BUCKET (-1) for rankedScore, UNRANKED_SCORE_BUCKET (-2) for unrankedScore, TOURNAMENT_SCORE_BUCKET (-3) for tournamentScore, otherwise the game type. */
export interface ScoredGameResult {
  playerId: number;
  bucket: number;
  teamIndex: number;
  /** Their team placed first. */
  won: boolean;
  /** Their team placed last (place == numberOfTeams - 1), which is what counts a loss, as in
   * game_evaluator.c. A middle place loses points without counting a loss. */
  lastPlace: boolean;
  /** playerFinishedGameFlag was 0 in either report. */
  leaver: boolean;
  /** The player's own rating in the team average: their points, or the bucket average when
   * provisional. */
  rating: number;
  /** 3 or fewer games in this bucket before the game, so rated as the average. */
  provisional: boolean;
  teamSize: number;
  teamRating: number;
  /** The side E was computed against: for a winner, the non-winning teams (their count, and
   * their average size and rating); for a loser, the winning side. */
  opponentTeams: number;
  opponentSize: number;
  opponentRating: number;
  /** E, the expected result. */
  expected: number;
  /** R and D of the points-change table. */
  rankPart: number;
  damagePart: number;
  repeatFactor: number;
  /** The map of the month's multiplier on the change (1 = the game wasn't on it). */
  mapFactor: number;
  pointsBefore: number;
  /** The calculated change, before the 0 floor. */
  rawChange: number;
  /** What was applied: pointsAfter - pointsBefore. */
  change: number;
  pointsAfter: number;
}

/** What scoring decided for a stored game, recorded at scoring time (scored_games.outcome) so
 * a later rule change can't misreport history. */
export enum ScoredGameOutcome {
  /** Points changed. */
  Scored = 'scored',
  /** game_ended_code wasn't _game_ended_normally: nothing changed, not even games played. */
  EndedAbnormally = 'ended_abnormally',
  /** Shorter than MIN_GAME_TICKS: nothing changed. */
  TooShort = 'too_short',
  /** A ranked game with fewer than MIN_RANKED_PLAYERS players who finished: nothing changed. */
  TooFewPlayers = 'too_few_players',
  /** No team placed first, or every team did: games played and damage only, no points. */
  NoContest = 'no_contest',
  /** A tournament game that broke the tournament's rules (ScoredGameDiscardReason): stored with its reports, changes nothing. */
  Discarded = 'discarded',
}

/** Why a tournament game was discarded (scored_games.discard_reason). */
export enum ScoredGameDiscardReason {
  /** A player on neither the tournament's roster nor an observer. */
  Outsider = 'outsider',
  /** A teams-tournament team made of players from more than one registered team. */
  MixedTeam = 'mixed_team',
  /** Two in-game teams that are the same registered team. */
  RepeatedTeam = 'repeated_team',
}

/** The tournament gate's verdict on a game (db/tournamentGame.ts). */
export type RosterGameCheck =
  | { discard: ScoredGameDiscardReason; playerId?: number }
  | { discard?: undefined; game: ScoredGame };

/** One result on the tournament ladder of a roster game (ScoredGameStore.rosterResults). */
export interface RosterResultRow {
  gameId: number;
  playerId: number;
  scoredAt: number;
  won: number;
  change: number;
  pointsAfter: number;
  /** The player's tournament-ladder points now. */
  points: number | null;
  pointsKilled: number;
  pointsLost: number;
  unitsKilled: number;
  unitsLost: number;
}

/** A discarded tournament game (ScoredGameStore.discardedGames). */
export interface DiscardedGameRow {
  id: number;
  scored_at: number;
  room_id: number;
  map_name: string;
  game_name: string;
  discard_reason: ScoredGameDiscardReason;
  discard_player_id: number | null;
}

/** evaluateGame's result. `scored` is false for a game that didn't end normally or was
 * shorter than MIN_GAME_TICKS (or, ranked, had too few finishers): it changes nothing at all, not even games played. `results` is empty for a scored game with no
 * non-winning team, which still counts games played and damage. */
export interface GameEvaluation {
  scored: boolean;
  outcome: ScoredGameOutcome;
  totalDivisor: number;
  /** null when gameScoring isn't a valid game type, so there's no game-type bucket. */
  gameTypeDivisor: number | null;
  results: ScoredGameResult[];
}

/** What db/scoredGameStore.ts's insert() stores for one agreed game. */
export interface ScoredGameRecord {
  scoredAt: number;
  roomId: number;
  classification: GameClassification;
  /** The score set the game counted in. */
  game: GameName;
  reports: GameScoreReport[];
  /** The merged game length that was scored against (ScoredGame.timeElapsed). */
  timeElapsed: number;
  evaluation: GameEvaluation;
  /** The tournament the game was played in; null for every other game. */
  tournamentId?: number | null;
  /** Set on a discarded game (evaluation.outcome Discarded). */
  discard?: { reason: ScoredGameDiscardReason; playerId?: number };
  /** The game's map, the host's game name and the saved film's file ('' when unknown). */
  mapName: string;
  gameName: string;
  filmFile: string;
  /** The featured map this game counted as (featured_maps.id); null/absent = none. */
  featuredMapId?: number | null;
}

/** The strings rs_score_game carries about a game: its map, the host's game name and the saved film's file. */
export type GameNames = Pick<ScoredGameRecord, 'mapName' | 'gameName' | 'filmFile'>;

/** A scored_games row, as db/scoredGameStore.ts reads it back. */
export interface ScoredGameRow {
  id: number;
  scored_at: number;
  room_id: number;
  classification: number;
  /** The score set the game counted in; MYTH2 for a game stored before the column existed. */
  game: GameName;
  game_type: number;
  game_ended_code: number;
  version: number;
  time_limit: number;
  time_elapsed: number;
  number_of_players: number;
  number_of_teams: number;
  total_divisor: number;
  game_type_divisor: number | null;
  /** ScoredGameOutcome; NULL for a game stored before the column existed. */
  outcome: ScoredGameOutcome | null;
  /** '' for a game stored before the columns existed, or when the room didn't know. */
  map_name: string;
  game_name: string;
  film_file: string;
  /** The tournament the game was played in; NULL for every other game. */
  tournament_id: number | null;
  /** ScoredGameDiscardReason when outcome is 'discarded', else NULL. */
  discard_reason: ScoredGameDiscardReason | null;
  discard_player_id: number | null;
  /** The featured map (featured_maps.id) the game counted as; NULL for every other game. */
  featured_map_id: number | null;
}

/** A scored_game_report_players row's opponent-relevant columns. */
export interface ScoredGameParticipantRow {
  game_id: number;
  player_id: number;
  team_index: number;
}

/** A scored_game_reports row. */
export interface ScoredGameReportRow {
  game_id: number;
  reporter_id: number;
  time_elapsed: number;
}

/** A scored_game_report_teams row. */
export interface ScoredGameReportTeamRow {
  game_id: number;
  reporter_id: number;
  team_index: number;
  place: number;
  captain_player_index: number;
  valid: number;
  eliminated: number;
  time_of_elimination: number;
}

/** A scored_game_report_players row. */
export interface ScoredGameReportPlayerRow {
  game_id: number;
  reporter_id: number;
  slot: number;
  player_id: number;
  team_index: number;
  finished: number;
  time_played: number;
  units_killed: number;
  units_lost: number;
  points_killed: number;
  points_lost: number;
}

/** A scored_games row with how many players its results changed - the web admin's game list. */
export interface ScoredGameListRow extends ScoredGameRow {
  scored_players: number;
}

/** A player's scored_game_results row with its game's time and type - the web admin's
 * player page. */
export interface PlayerGameResultRow extends ScoredGameResultRow {
  scored_at: number;
  game_type: number;
  game: GameName;
  map_name: string;
  game_name: string;
  film_file: string;
  /** The featured map the game counted as; NULL for every other game. */
  featured_map_id: number | null;
}

/** One of a player's recent games for the public player/game page (ScoredGameStore.recentGamesForPlayer). */
export interface PlayerRecentGameRow {
  game_id: number;
  scored_at: number;
  room_id: number;
  classification: GameClassification;
  game_type: number;
  outcome: ScoredGameOutcome | null;
  map_name: string;
  game_name: string;
  film_file: string;
  /** The featured map the game counted as; NULL for every other game. */
  featured_map_id: number | null;
  /** The player's own units and points killed / lost, from the game's first report. */
  units_killed: number;
  units_lost: number;
  points_killed: number;
  points_lost: number;
  /** The result row: the player's own, or for an order game their order's. NULL (all four) when the game scored nothing. */
  won: number | null;
  change: number | null;
  points_after: number | null;
  leaver: number | null;
  /** Everyone else on the player's team / on the other teams in the first report, guests included, each once. */
  teammates: number[];
  opponents: number[];
}

/** A scored_game_results row. */
export interface ScoredGameResultRow {
  game_id: number;
  player_id: number;
  bucket: number;
  team_index: number;
  won: number;
  last_place: number;
  leaver: number;
  rating: number;
  provisional: number;
  team_size: number;
  team_rating: number;
  opponent_teams: number;
  opponent_size: number;
  opponent_rating: number;
  expected: number;
  rank_part: number;
  damage_part: number;
  repeat_factor: number;
  map_factor: number;
  points_before: number;
  raw_change: number;
  change: number;
  points_after: number;
}
