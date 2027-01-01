import type { BoardTrend, RgbColor, ScoreDatum } from './database';

/** One line of a leaderboard: a player or an order's ranked total in one game. */
export interface LeaderboardRow {
  id: number;
  /** A player's in-game name (their login when unset) or an order's name. */
  name: string;
  /** Players only: the login. */
  login?: string;
  /** The stored rank over the whole set population; 0 = not reranked yet. */
  numericalRank: number;
  /** Caste index (players only). */
  caste?: number;
  /** The player's iconIndex (players only). */
  icon?: number;
  /** The player's primary colour, or the order's colour when it has one. */
  color?: RgbColor;
  /** The player's secondary colour (players only). */
  secondary?: RgbColor;
  /** Whether the player is an admin (players only). */
  admin?: boolean;
  points: number;
  /** Points per daily snapshot over the last 30 days and the ladder move over the last week. */
  trend?: BoardTrend;
}

/** An orders leaderboard row as db/orderStore.ts's query reads it: the colour still the stored `#rrggbb` ('' = none). */
export interface OrderLeaderboardSqlRow extends Omit<LeaderboardRow, 'color'> {
  colorHex: string;
}

/** A players leaderboard row as db/playerStore.ts's query reads it: the primary colour still flat (`primary_color_*`). */
export interface PlayerLeaderboardSqlRow extends Omit<LeaderboardRow, 'color' | 'admin'> {
  isAdmin: number;
  colorRed: number;
  colorGreen: number;
  colorBlue: number;
  colorFlags: number;
  secondaryRed: number;
  secondaryGreen: number;
  secondaryBlue: number;
  secondaryFlags: number;
}

/** One row of a rankings table: a player or an order with the score of the table's bucket. */
export interface RankingEntry {
  id: number;
  name: string;
  /** A player's in-game name (players tables only). */
  playerName?: string;
  /** A player's caste in the table's game (players tables only). */
  caste?: number;
  icon?: number;
  color?: RgbColor;
  secondary?: RgbColor;
  admin?: boolean;
  score: ScoreDatum;
}

/** A count per UTC day (floor(unix / 86400)). */
export interface DailyCount {
  day: number;
  count: number;
}
