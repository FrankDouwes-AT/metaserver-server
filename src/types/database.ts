import type { GameName } from './packets';

// ---------------------------------------------------------------------------------------
// Player/order database (users_new/users.c, orders.c) -
// ---------------------------------------------------------------------------------------

/** struct rgb_color (users_new/bungie_net_player.h: `word red, green, blue, flags`) - a
 * classic Mac QuickDraw RGBColor, so each channel is 16-bit, 0-0xffff (full white is 0xffff,
 * not 0xff), plus a `flags` word the client sets. `flags` is not a color channel, and its
 * meaning is unknown: nothing in the the original server reads it (presumably client-side state).
 * The server only stores and relays all four, never interprets them; the original copies
 * the whole struct everywhere. */
export interface RgbColor {
  red: number;
  green: number;
  blue: number;
  flags: number;
}

/** bungie_net_player_score_datum - one scoring bucket (overall, or one per game type). */
export interface ScoreDatum {
  gamesPlayed: number;
  wins: number;
  losses: number;
  ties: number;
  damageInflicted: number;
  damageReceived: number;
  /** Running unit totals, kept per bucket for the kill ratio. Not part of the wire struct (the codecs skip them
   * and read 0), and not used by Elo. */
  unitsKilled: number;
  unitsLost: number;
  disconnects: number;
  points: number;
  /** Caste/rank index, 0-16 - see Caste enum. */
  rank: number;
  highestPoints: number;
  highestRank: number;
  /** 1-based global leaderboard position, filled in by the ranking pass. */
  numericalRank: number;
}

/** buddy_entry.active - mutual-consent buddy request state machine. */
export enum BuddyStatus {
  Inactive = 0,
  Unacknowledged = 1,
  Active = 2,
  Offline = 3,
}

export interface BuddyEntry {
  playerId: number;
  status: BuddyStatus;
}

/** Input/output of db/ranking.ts's computeCasteRanks() - see its own doc comment. */
export interface RankableEntry {
  gamesPlayed: number;
  points: number;
}

export interface ComputedRank {
  rank: Caste;
  numericalRank: number;
}

/** struct ranking_data (users_new/rank.h): both fields are `unsigned long` in the original. */
export interface RankingStat {
  average: number;
  best: number;
}

/** struct game_rank_data (users_new/rank.h) - one bucket's room-wide leaderboard summary:
 * the #1-ranked player's name plus {average, best} for each of 5 stats, computed across the
 * whole population (same one computeCasteRanks() assigns numericalRank over). Input/output of
 * db/ranking.ts's computeGameRankData() - see its own doc comment. */
export interface GameRankData {
  topRankedPlayer: string;
  points: RankingStat;
  gamesPlayed: RankingStat;
  wins: RankingStat;
  damageInflicted: RankingStat;
  damageReceived: RankingStat;
}

/** Input to computeGameRankData(): the subset of a ScoreDatum bucket's fields the leaderboard
 * summary aggregates, plus the owning player/order's name (for `topRankedPlayer`). */
export interface GameRankEntry {
  name: string;
  gamesPlayed: number;
  points: number;
  wins: number;
  damageInflicted: number;
  damageReceived: number;
}

/** One pool's (players' or orders') Stats summary for a game: the overall bucket, one per game type, and the pool size. */
export interface GameRankSummary {
  overall: GameRankData;
  byGameType: GameRankData[];
  total: number;
}

/** The Stats dialog's server-wide part for one game (db/statsRankSummary.ts): computed once per rerank. */
export interface StatsRankSummary {
  players: GameRankSummary;
  orders: GameRankSummary;
}

/** The caste/rank icon ladder from common/caste.h / users_new/rank.h. */
export enum Caste {
  Dagger = 0,
  DaggerWithHilt,
  KrisKnife,
  SwordAndDagger,
  CrossedSwords,
  CrossedAxes,
  Shield,
  ShieldCrossedSwords,
  ShieldCrossedAxes,
  SimpleCrown,
  Crown,
  NiceCrown,
  EclipsedMoon,
  Moon,
  EclipsedSun,
  Sun,
  Comet,
}

/** One account's (or order's) scores in one game: the unranked total, the ranked total and the
 * ranked per-game-type buckets. */
export interface ScoreSet {
  unrankedScore: ScoreDatum;
  /** The tournament ladder (bucket -3): tournament games only, never on the wire. */
  tournamentScore: ScoreDatum;
  rankedScore: ScoreDatum;
  /** Indexed by game type/scoring id, one entry per MAXIMUM_NUMBER_OF_GAME_TYPES (16). */
  rankedScoresByGameType: ScoreDatum[];
}

export type ScoreSets = Partial<Record<GameName, ScoreSet>>;

/** A player's or order's id with its score sets and nothing else: what the rerank pass reads and writes
 * (db/rankingRecompute.ts). */
export interface OwnerScoreSets {
  id: number;
  scores: ScoreSets;
}

/** Which score-set table (and its owner column) db/scoreSetRows.ts reads and writes. */
export interface ScoreTable {
  table: 'player_scores' | 'order_scores';
  ownerColumn: 'player_id' | 'order_id';
  /** Its score history: one row per changed bucket per write, and one per bucket per day. */
  revisionTable: 'player_score_revisions' | 'order_score_revisions';
  snapshotTable: 'player_rank_snapshots' | 'order_rank_snapshots';
}

/** Why a score write happened, stored on each revision it makes. A write without one is
 * recorded as `other`, which no server flow should produce. */
export type ScoreRevisionCause =
  | { kind: 'game'; gameId: number }
  | { kind: 'reset'; actor: string }
  | { kind: 'reset_game_type'; actor: string };

export type ScoreRevisionCauseKind = ScoreRevisionCause['kind'] | 'other';

/** Whose score history (db/scoreHistoryStore.ts): the players' tables or the orders'. */
export type ScoreOwnerKind = 'players' | 'orders';

/** One score revision as a chart reads it: a bucket's progress right after a change. */
export interface ScoreRevisionPoint {
  /** Unix seconds. */
  at: number;
  cause: ScoreRevisionCauseKind;
  gamesPlayed: number;
  wins: number;
  losses: number;
  damageInflicted: number;
  damageReceived: number;
  points: number;
}

/** One day's rank snapshot of a bucket (taken by the first rerank of each UTC day). */
export interface RankSnapshotPoint {
  /** floor(unix seconds / 86400). */
  day: number;
  points: number;
  gamesPlayed: number;
  /** 0 = not ranked yet. */
  numericalRank: number;
  /** How many records the rank was out of that day. */
  population: number;
}

/** A line of the admin's revision log: one revision, with its points change from the bucket's previous revision. */
export interface ScoreRevisionLogRow {
  id: number;
  at: number;
  game: GameName;
  bucket: number;
  cause: ScoreRevisionCauseKind;
  actor: string | null;
  gameId: number | null;
  points: number;
  /** null for the bucket's first revision. */
  pointsChange: number | null;
}

/** A leaderboard row's recent history: points per snapshot day (oldest first) and the ladder move over the last week. */
export interface BoardTrend {
  points: number[];
  /** Places gained (positive) or lost by the live rank since the snapshot 7 days before the latest one; undefined without one. */
  rankChange?: number;
}

/** A row of player_scores / order_scores (db/scoreSetRows.ts): the owner column, the game, the
 * bucket (-3 tournament, -2 unranked, -1 ranked total, 0..15 a game type) and the ScoreDatum columns. */
export interface ScoreSetRow {
  game: string;
  bucket: number;
  [column: string]: unknown;
}

/** bungie_net_player_datum, ported from users_new/bungie_net_player.h. Persisted (as JSON,
 * not the original's flat binary file) by db/playerStore.ts. */
/** A player's login and screen name alone (PlayerStore.identity: the public pages' name cells). */
export interface PlayerIdentity {
  login: string;
  name: string;
}

/** What a name cell shows of a player (PlayerStore.badge: the pages' player links, film players, rosters, entrants),
 * without loading the record. */
export interface PlayerBadge {
  playerId: number;
  login: string;
  name: string;
  iconIndex: number;
  primaryColor: RgbColor;
  secondaryColor: RgbColor;
  isAdmin: boolean;
  /** The ranked caste (rankedScore.rank) of each game the account has a set for. */
  rankedCastes: Partial<Record<GameName, number>>;
}

/** One row of the admin's players list (PlayerStore.adminListPage): the columns the row shows, the picked game's W/L and rank
 * from `player_scores`, no buddies, opponents or other score rows. */
export interface AdminPlayerRow {
  playerId: number;
  login: string;
  name: string;
  roomId: number;
  iconIndex: number;
  primaryColor: RgbColor;
  secondaryColor: RgbColor;
  isAdmin: boolean;
  isBungieEmployee: boolean;
  isBanned: boolean;
  orderIndex: number;
  timesBanned: number;
  countryCode: number;
  buddyCount: number;
  /** The games the account has a set for, in GAME_NAMES order. */
  games: GameName[];
  /** The picked game's set: absent when the account has none for it. */
  rankedWins: number;
  rankedLosses: number;
  unrankedWins: number;
  unrankedLosses: number;
  numericalRank: number;
  /** The picked game's ranked caste, undefined without a set. */
  caste: number | undefined;
  hasSet: boolean;
}

/** What PlayerStore.adminListPage takes: the picked game, a login/name search, a 1-based page. */
export interface AdminPlayerQuery {
  game: GameName;
  search: string;
  page: number;
  pageSize: number;
}

/** One page of the admin's players list and what the pager needs. */
export interface AdminPlayerPage {
  rows: AdminPlayerRow[];
  /** Rows matching the search, over all pages. */
  total: number;
  /** The page served (clamped into 1..pages). */
  page: number;
  pages: number;
}

export interface PlayerRecord {
  playerId: number;
  /** Lookup key, case-insensitive in the original (stored lowercased here). */
  login: string;
  /** Plaintext in memory, AES-256-GCM encrypted at rest (db/playerStore.ts, auth/secretBox.ts).
   * Not hashed: encryptPassword()/passwordsMatch() need the plaintext to reproduce the login
   * challenge-response - */
  password: string;
  isBungieEmployee: boolean;
  isAccountKiosk: boolean;
  isAdmin: boolean;
  isBanned: boolean;
  lastLoginIpAddress: number;
  lastLoginTime: number;
  lastGameTime: number;
  lastRankedGameTime: number;
  roomId: number;
  buddies: BuddyEntry[];
  /** 0 = not in an order, else an OrderRecord.orderId. */
  orderIndex: number;
  iconIndex: number;
  name: string;
  teamName: string;
  primaryColor: RgbColor;
  secondaryColor: RgbColor;
  city: string;
  state: string;
  country: string;
  quote: string;
  bannedTime: number;
  banDuration: number;
  timesBanned: number;
  countryCode: number;
  lastOpponents: number[];
  /** One score set per game the player has a set for (sparse: created at the first login with
   * that game - db/scoreSets.ts). Read it with scoreSetFor(). */
  scores: ScoreSets;
  /** aux_data.game_type_flags - which games (MYTH1/2/3) this account has played. */
  gameTypeFlags: number;
  /** aux_data.build_version - last client build the player connected with. */
  buildVersion: number;
}

/** struct myth_metaserver_player_data (users_new/bungie_net_player.h), the fixed-header
 * portion of the opaque appearance/identity blob a client uploads in `login_data.player_data`
 * and `_set_player_data_packet` - name/teamName follow as two NUL-terminated strings after
 * this header on the wire (see protocol/roomProtocol.ts's encode/decodeMythPlayerAppearance).
 * Mirrors the subset of `PlayerRecord` that a client can actually set: caste/order-icon/state
 * bytes the original also carries in this blob are write-only server fidelity padding, never
 * trusted back from a client, so they're not represented here - */
export interface MythPlayerAppearance {
  iconIndex: number;
  primaryColor: RgbColor;
  secondaryColor: RgbColor;
  name: string;
  teamName: string;
  /** aux_data.build_version - read from this blob regardless of the reset-appearance flag. */
  buildVersion: number;
}

/** bungie_net_order_datum, ported from users_new/bungie_net_order.h. Membership is NOT
 * stored here (it wasn't in the original either) - it's derived from PlayerRecord.orderIndex,
 * see db/orderStore.ts. */
export interface OrderRecord {
  orderId: number;
  foundingDate: number;
  name: string;
  /** Officer/leader password - required for update_order, boot_player_from_order. Plaintext
   * in memory, encrypted at rest like PlayerRecord.password. */
  maintenancePassword: string;
  /** Join password - required for join_order. Encrypted at rest. */
  memberPassword: string;
  url: string;
  contactEmail: string;
  motto: string;
  /** The order's name bar colour as `#rrggbb` (db/fieldLimits.ts normalizeOrderColor), '' for the theme's default bar. */
  color: string;
  /** The player who registered the order on the site (webadmin/actions/publicSite.ts orderRegister), 0 for one made any other way. Not the owner: that is whoever proved the maintenance password. */
  founderId: number;
  /** Always a set for every game. */
  scores: ScoreSets;
  /** mark_order_as_unused() soft-deletes by writing a sentinel order id in the original
   *; this port uses an explicit flag instead for clarity. */
  deleted: boolean;
  /** idle_userd()'s expiry countdown: 0 until the order first drops below
   * MINIMUM_NUMBER_OF_PLAYERS_IN_ORDER members, then the unix timestamp of that moment.
   * Faithfully reproduces the original's quirk of never resetting this if membership climbs
   * back up - see db/orderExpiry.ts. */
  initialDateBelowThreeMembers: number;
}

// ---------------------------------------------------------------------------------------
// Generic SQLite row shapes (db/database.ts, db/secretsAtRest.ts)
// ---------------------------------------------------------------------------------------

/** One row of SQLite's `PRAGMA table_info(...)` (db/database.ts), only the field read. */
export interface TableColumnRow {
  name: string;
}

/** `PRAGMA user_version`'s one row - db/database.ts's migration counter. */
export interface UserVersionRow {
  user_version: number;
}

/** A `settings` table value (db/secretsAtRest.ts). */
export interface SettingsValueRow {
  value: string;
}

/** An id plus one encrypted column, read as `value` (db/secretsAtRest.ts). */
export interface SecretColumnRow extends SettingsValueRow {
  id: number;
}
