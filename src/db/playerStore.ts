/**
 * Player account storage. Ported from users_new/users.c's design (sequential, never-reused player ids;
 * case-insensitive login as the lookup key; buddy list attached to the player record) but backed by SQLite instead of
 * the original's flat binary file-plus-in-memory-RB-tree-index.
 *
 * Every scalar field is a real column on `players` (see db/database.ts's schema) - including
 * the two `RgbColor`s (flattened as `primary_color_*`/`secondary_color_*`). The genuinely
 * list-shaped fields each get
 * their own child table, joined on `player_id`:
 *   - `player_buddies`: a self-referential many-to-many relation (each entry is a
 *     player-to-player edge carrying its own `status`, not a plain value list - unlike order
 *     membership, which is a single scalar FK and so stays derived, not tabled).
 *   - `player_last_opponents`: the 10-slot ring buffer, keyed by explicit slot position.
 *   - `player_scores`: the score sets, one row per game and bucket (db/scoreSetRows.ts).
 *
 * Every public method keeps returning/accepting a whole `PlayerRecord`, exactly like before -
 * callers still fetch a record, mutate it in place (including its arrays), and call
 * `update()` to persist everything, so no call site needs to change.
 */

import { prepared } from './statementCache';
import type { DatabaseSync } from 'node:sqlite';
import { openSecret, sealSecret, secretAad } from '../auth/secretBox';
import { withTransaction } from './database';
import { createPlayerRecord } from './factories';
import { loadAllScoreSets, loadScoreRows, PLAYER_SCORE_TABLE, RANKED_BUCKET, UNRANKED_BUCKET, rowsToScoreSets, writeScoreRanks, writeScoreSets } from './scoreSetRows';
import { GAME_NAMES } from '../protocol/constants';
import { NUMBER_OF_TRACKED_OPPONENTS } from './constants';
import { columnsToScoreDatum } from './scoreColumns';
import type { AdminPlayerPage, AdminPlayerQuery, AdminPlayerRow, BuddyEntry, GameName, LeaderboardRow, OwnerScoreSets, PasswordKey, PlayerBadge, PlayerIdentity, PlayerLeaderboardSqlRow, PlayerRecord, RankingEntry, RoomListPlayer, ScoreRevisionCause, ScoreSetRow } from '../types';

interface PlayerBaseRow {
  id: number;
  login: string;
  password: string;
  name: string;
  is_bungie_employee: number;
  is_account_kiosk: number;
  is_admin: number;
  is_banned: number;
  last_login_ip_address: number;
  last_login_time: number;
  last_game_time: number;
  last_ranked_game_time: number;
  room_id: number;
  order_index: number;
  icon_index: number;
  team_name: string;
  primary_color_red: number;
  primary_color_green: number;
  primary_color_blue: number;
  primary_color_flags: number;
  secondary_color_red: number;
  secondary_color_green: number;
  secondary_color_blue: number;
  secondary_color_flags: number;
  city: string;
  state: string;
  country: string;
  quote: string;
  banned_time: number;
  ban_duration: number;
  times_banned: number;
  country_code: number;
  game_type_flags: number;
  build_version: number;
  [scoreColumn: string]: unknown;
}

type PlayerBadgeRow = Pick<
  PlayerBaseRow,
  | 'login' | 'name' | 'icon_index' | 'is_admin'
  | 'primary_color_red' | 'primary_color_green' | 'primary_color_blue' | 'primary_color_flags'
  | 'secondary_color_red' | 'secondary_color_green' | 'secondary_color_blue' | 'secondary_color_flags'
>;

interface BuddyRow {
  player_id: number;
  buddy_id: number;
  status: number;
}

interface LastOpponentRow {
  player_id: number;
  slot: number;
  opponent_id: number;
}

function groupByPlayerId<T extends { player_id: number }>(rows: T[]): Map<number, T[]> {
  const map = new Map<number, T[]>();
  for (const row of rows) {
    const group = map.get(row.player_id);
    if (group) group.push(row);
    else map.set(row.player_id, [row]);
  }
  return map;
}

const LEADERBOARD_SELECT = `SELECT p.id AS id, COALESCE(NULLIF(p.name, ''), p.login) AS name, p.login AS login, s.numerical_rank AS numericalRank, s.rank AS caste, p.icon_index AS icon, s.points AS points,
  p.primary_color_red AS colorRed, p.primary_color_green AS colorGreen, p.primary_color_blue AS colorBlue, p.primary_color_flags AS colorFlags,
  p.secondary_color_red AS secondaryRed, p.secondary_color_green AS secondaryGreen, p.secondary_color_blue AS secondaryBlue, p.secondary_color_flags AS secondaryFlags, p.is_admin AS isAdmin
  FROM player_scores s JOIN players p ON p.id = s.player_id WHERE s.game = ? AND s.bucket = ? AND s.games_played > 0`;

/** A leaderboard row with its primary and secondary colours gathered back into RgbColors. */
function leaderboardRow({ colorRed, colorGreen, colorBlue, colorFlags, secondaryRed, secondaryGreen, secondaryBlue, secondaryFlags, isAdmin, ...row }: PlayerLeaderboardSqlRow): LeaderboardRow {
  return {
    ...row,
    admin: isAdmin !== 0,
    color: { red: colorRed, green: colorGreen, blue: colorBlue, flags: colorFlags },
    secondary: { red: secondaryRed, green: secondaryGreen, blue: secondaryBlue, flags: secondaryFlags },
  };
}

/** An admin players list row from the adminListPage join. */
function adminPlayerRow(row: Record<string, number | string | null>): AdminPlayerRow {
  const games = new Set(String(row.games ?? '').split(','));
  const hasSet = row.has_set !== null;
  return {
    playerId: Number(row.id),
    login: String(row.login),
    name: String(row.name),
    roomId: Number(row.room_id),
    iconIndex: Number(row.icon_index),
    primaryColor: { red: Number(row.primary_color_red), green: Number(row.primary_color_green), blue: Number(row.primary_color_blue), flags: Number(row.primary_color_flags) },
    secondaryColor: { red: Number(row.secondary_color_red), green: Number(row.secondary_color_green), blue: Number(row.secondary_color_blue), flags: Number(row.secondary_color_flags) },
    isAdmin: row.is_admin !== 0,
    isBungieEmployee: row.is_bungie_employee !== 0,
    isBanned: row.is_banned !== 0,
    orderIndex: Number(row.order_index),
    timesBanned: Number(row.times_banned),
    countryCode: Number(row.country_code),
    buddyCount: Number(row.buddy_count),
    games: GAME_NAMES.filter((game) => games.has(game)),
    rankedWins: Number(row.ranked_wins ?? 0),
    rankedLosses: Number(row.ranked_losses ?? 0),
    unrankedWins: Number(row.unranked_wins ?? 0),
    unrankedLosses: Number(row.unranked_losses ?? 0),
    numericalRank: Number(row.numerical_rank ?? 0),
    caste: hasSet ? Number(row.caste) : undefined,
    hasSet,
  };
}

export class PlayerStore {
  constructor(
    private readonly db: DatabaseSync,
    /** null: password encryption is off, the columns hold plaintext (db/secretsAtRest.ts). */
    private readonly passwordKey: PasswordKey | null,
  ) {}

  findByLogin(login: string): PlayerRecord | undefined {
    const row = prepared(this.db, 'SELECT * FROM players WHERE login = ?').get(login.toLowerCase()) as PlayerBaseRow | undefined;
    return row ? this.hydrate(row) : undefined;
  }

  findById(playerId: number): PlayerRecord | undefined {
    const row = prepared(this.db, 'SELECT * FROM players WHERE id = ?').get(playerId) as PlayerBaseRow | undefined;
    return row ? this.hydrate(row) : undefined;
  }

  /** new_user(): rejects a duplicate login, assigns the next sequential (never reused) id. */
  create(login: string, password: string): PlayerRecord {
    if (this.findByLogin(login)) {
      throw new Error(`login already exists: ${login}`);
    }

    const nextId = (prepared(this.db, 'SELECT COALESCE(MAX(id), 0) + 1 AS nextId FROM players').get() as { nextId: number }).nextId;
    const record = createPlayerRecord(nextId, login, password);
    withTransaction(this.db, () => {
      this.insertBaseRow(record);
      this.writeChildRows(record);
    });
    return record;
  }

  /** update_player_information(): the one write path for every kind of player mutation
   * (ban, password change, score updates, buddy list, ...) - callers mutate a fetched
   * record (including its arrays) and pass it back here, exactly like the original. `cause`:
   * why the scores changed, if they did, recorded on the score revisions. */
  update(record: PlayerRecord, cause?: ScoreRevisionCause): void {
    withTransaction(this.db, () => {
      this.updateBaseRow(record);
      this.writeChildRows(record, cause);
    });
  }

  all(): PlayerRecord[] {
    const rows = prepared(this.db, 'SELECT * FROM players').all() as PlayerBaseRow[];
    return this.hydrateAll(rows);
  }

  /** What a room list needs of the account, without loading the whole record (the room-list broadcast,
   * ): two small indexed reads, no buddies, history or password. */
  roomListPlayer(playerId: number): RoomListPlayer | undefined {
    const row = prepared(this.db, 'SELECT room_id, is_admin, is_bungie_employee FROM players WHERE id = ?').get(playerId) as
      | { room_id: number; is_admin: number; is_bungie_employee: number }
      | undefined;
    if (!row) return undefined;
    return { playerId, roomId: row.room_id, isAdmin: row.is_admin !== 0, isBungieEmployee: row.is_bungie_employee !== 0, rankedCastes: this.rankedCastes(playerId) };
  }

  /** What a name cell shows of a player: two small indexed reads, no buddies, history,
   * other score columns or password decrypt. */
  badge(playerId: number): PlayerBadge | undefined {
    const row = prepared(
      this.db,
      `SELECT login, name, icon_index, is_admin, primary_color_red, primary_color_green, primary_color_blue, primary_color_flags,
         secondary_color_red, secondary_color_green, secondary_color_blue, secondary_color_flags FROM players WHERE id = ?`,
    ).get(playerId) as PlayerBadgeRow | undefined;
    if (!row) return undefined;
    return {
      playerId,
      login: row.login,
      name: row.name,
      iconIndex: row.icon_index,
      primaryColor: { red: row.primary_color_red, green: row.primary_color_green, blue: row.primary_color_blue, flags: row.primary_color_flags },
      secondaryColor: { red: row.secondary_color_red, green: row.secondary_color_green, blue: row.secondary_color_blue, flags: row.secondary_color_flags },
      isAdmin: row.is_admin !== 0,
      rankedCastes: this.rankedCastes(playerId),
    };
  }

  /** The badges of an order's members, by login: the name-cell columns for `order_index = ?` (indexed)
   * and one read of their ranked castes, not a hydrated record each. */
  memberBadges(orderIndex: number): PlayerBadge[] {
    const rows = prepared(
      this.db,
      `SELECT id, login, name, icon_index, is_admin, primary_color_red, primary_color_green, primary_color_blue, primary_color_flags,
         secondary_color_red, secondary_color_green, secondary_color_blue, secondary_color_flags FROM players WHERE order_index = ?`,
    ).all(orderIndex) as unknown as (PlayerBadgeRow & { id: number })[];
    const castes = new Map<number, Partial<Record<GameName, number>>>();
    for (const set of prepared(this.db, `SELECT player_id, game, rank FROM player_scores WHERE bucket = ? AND player_id IN (SELECT id FROM players WHERE order_index = ?)`).all(RANKED_BUCKET, orderIndex) as { player_id: number; game: GameName; rank: number }[]) {
      const own = castes.get(set.player_id) ?? {};
      own[set.game] = set.rank;
      castes.set(set.player_id, own);
    }
    return rows
      .map((row) => ({
        playerId: row.id,
        login: row.login,
        name: row.name,
        iconIndex: row.icon_index,
        primaryColor: { red: row.primary_color_red, green: row.primary_color_green, blue: row.primary_color_blue, flags: row.primary_color_flags },
        secondaryColor: { red: row.secondary_color_red, green: row.secondary_color_green, blue: row.secondary_color_blue, flags: row.secondary_color_flags },
        isAdmin: row.is_admin !== 0,
        rankedCastes: castes.get(row.id) ?? {},
      }))
      .sort((a, b) => a.login.localeCompare(b.login));
  }

  private rankedCastes(playerId: number): Partial<Record<GameName, number>> {
    const castes: Partial<Record<GameName, number>> = {};
    for (const set of prepared(this.db, 'SELECT game, rank FROM player_scores WHERE player_id = ? AND bucket = ?').all(playerId, RANKED_BUCKET) as { game: GameName; rank: number }[]) {
      castes[set.game] = set.rank;
    }
    return castes;
  }

  /** One player's login and screen name, without loading the record (the public pages' name cells). */
  identity(playerId: number): PlayerIdentity | undefined {
    return prepared(this.db, 'SELECT login, name FROM players WHERE id = ?').get(playerId) as PlayerIdentity | undefined;
  }

  /** Every player's screen name by id (the Stats summary's top-ranked name, db/statsRankSummary.ts). */
  names(): Map<number, string> {
    return new Map((prepared(this.db, 'SELECT id, name FROM players').all() as { id: number; name: string }[]).map((row) => [row.id, row.name]));
  }

  /** The ids of the players whose last room is `roomId` (the room link's crash backstop). */
  idsInRoom(roomId: number): number[] {
    return (prepared(this.db, 'SELECT id FROM players WHERE room_id = ? ORDER BY id').all(roomId) as { id: number }[]).map((row) => row.id);
  }

  membersOfOrder(orderIndex: number): PlayerRecord[] {
    const rows = prepared(this.db, 'SELECT * FROM players WHERE order_index = ?').all(orderIndex) as PlayerBaseRow[];
    return this.hydrateAll(rows);
  }

  /** Every player's score sets, nothing else (db/rankingRecompute.ts's read). */
  allScoreSets(): OwnerScoreSets[] {
    return loadAllScoreSets(this.db, PLAYER_SCORE_TABLE);
  }

  /** Persists the ranks of the given score sets and nothing else (db/rankingRecompute.ts). */
  updateRanks(sets: OwnerScoreSets[]): void {
    writeScoreRanks(this.db, PLAYER_SCORE_TABLE, sets);
  }

  /** How many players have a set for `game`: the "Rank 5/120 in Myth I" population, and what a new set's
   * numericalRank starts from. */
  countWithScores(game: GameName): number {
    return (prepared(this.db, `SELECT COUNT(DISTINCT player_id) AS n FROM player_scores WHERE game = ?`).get(game) as { n: number }).n;
  }

  /** One page of the admin's players list, by id: a single SELECT of the columns the row shows plus
   * the picked game's ranked/unranked W/L and rank, LIMIT/OFFSET. `search` matches login or name (case-insensitive substring). */
  adminListPage({ game, search, page, pageSize }: AdminPlayerQuery): AdminPlayerPage {
    const term = search.trim();
    const where = term ? `WHERE p.login LIKE ? ESCAPE '\\' OR p.name LIKE ? ESCAPE '\\'` : '';
    const like = term ? `%${term.replace(/[\\%_]/g, (c) => `\\${c}`)}%` : '';
    const filter = term ? [like, like] : [];
    const total = (prepared(this.db, `SELECT COUNT(*) AS n FROM players p ${where}`).get(...filter) as { n: number }).n;
    const pages = Math.max(1, Math.ceil(total / pageSize));
    const current = Math.min(Math.max(1, Math.floor(page) || 1), pages);
    const rows = prepared(
      this.db,
      `SELECT p.id, p.login, p.name, p.room_id, p.icon_index, p.is_admin, p.is_bungie_employee, p.is_banned, p.order_index, p.times_banned, p.country_code,
         p.primary_color_red, p.primary_color_green, p.primary_color_blue, p.primary_color_flags,
         p.secondary_color_red, p.secondary_color_green, p.secondary_color_blue, p.secondary_color_flags,
         (SELECT COUNT(*) FROM player_buddies b WHERE b.player_id = p.id) AS buddy_count,
         (SELECT group_concat(g.game) FROM player_scores g WHERE g.player_id = p.id AND g.bucket = ${RANKED_BUCKET}) AS games,
         r.wins AS ranked_wins, r.losses AS ranked_losses, r.rank AS caste, r.numerical_rank AS numerical_rank,
         u.wins AS unranked_wins, u.losses AS unranked_losses, r.player_id AS has_set
       FROM players p
       LEFT JOIN player_scores r ON r.player_id = p.id AND r.game = ? AND r.bucket = ${RANKED_BUCKET}
       LEFT JOIN player_scores u ON u.player_id = p.id AND u.game = ? AND u.bucket = ${UNRANKED_BUCKET}
       ${where} ORDER BY p.id LIMIT ? OFFSET ?`,
    ).all(game, game, ...filter, pageSize, (current - 1) * pageSize) as unknown as Record<string, number | string | null>[];
    return { rows: rows.map((row) => adminPlayerRow(row)), total, page: current, pages };
  }

  /** The leaderboard's players: those with games in `game`, by stored numerical rank (0 = not reranked yet, last), then login. */
  rankedTop(game: GameName, limit: number): LeaderboardRow[] {
    return (prepared(this.db, `${LEADERBOARD_SELECT} ORDER BY s.numerical_rank = 0, s.numerical_rank, lower(p.login) LIMIT ?`).all(game, RANKED_BUCKET, limit) as unknown as PlayerLeaderboardSqlRow[]).map(leaderboardRow);
  }

  /** One player's leaderboard row, or undefined without a set or without games in `game`. */
  rankedEntry(playerId: number, game: GameName): LeaderboardRow | undefined {
    const row = prepared(this.db, `${LEADERBOARD_SELECT} AND p.id = ?`).get(game, RANKED_BUCKET, playerId) as unknown as PlayerLeaderboardSqlRow | undefined;
    return row && leaderboardRow(row);
  }

  /** Everyone a /players table lists in one game and bucket (-1 = the ranked total: every account, zeros without a set; any other: those who played it),
   * unsorted. One join instead of all(): no buddies, opponents or other games' scores are read (the public /players page). */
  rankingEntries(game: GameName, bucket: number): RankingEntry[] {
    const rows = prepared(this.db,
      `SELECT s.*, p.id AS p_id, r.rank AS caste, p.login AS p_login, p.name AS p_name, p.icon_index AS p_icon, p.is_admin AS p_admin,
         p.primary_color_red AS p_red, p.primary_color_green AS p_green, p.primary_color_blue AS p_blue, p.primary_color_flags AS p_flags,
         p.secondary_color_red AS q_red, p.secondary_color_green AS q_green, p.secondary_color_blue AS q_blue, p.secondary_color_flags AS q_flags
       FROM players p
       LEFT JOIN player_scores s ON s.player_id = p.id AND s.game = ? AND s.bucket = ?
       LEFT JOIN player_scores r ON r.player_id = p.id AND r.game = ? AND r.bucket = ?
       WHERE ? = ? OR s.games_played > 0`,
    ).all(game, bucket, game, RANKED_BUCKET, bucket, RANKED_BUCKET) as unknown as Record<string, number | string | null>[];
    return rows.map((row) => ({
      id: Number(row.p_id),
      name: String(row.p_login),
      playerName: String(row.p_name),
      caste: Number(row.caste),
      icon: Number(row.p_icon),
      color: { red: Number(row.p_red), green: Number(row.p_green), blue: Number(row.p_blue), flags: Number(row.p_flags) },
      secondary: { red: Number(row.q_red), green: Number(row.q_green), blue: Number(row.q_blue), flags: Number(row.q_flags) },
      admin: Number(row.p_admin) !== 0,
      // No set: the joined columns are NULL, read as 0.
      score: columnsToScoreDatum('', row),
    }));
  }

  count(): number {
    return (prepared(this.db, 'SELECT COUNT(*) AS n FROM players').get() as { n: number }).n;
  }

  private hydrateAll(rows: PlayerBaseRow[]): PlayerRecord[] {
    if (rows.length === 0) return [];
    const buddiesByPlayer = groupByPlayerId(prepared(this.db, 'SELECT player_id, buddy_id, status FROM player_buddies ORDER BY id').all() as unknown as BuddyRow[]);
    const opponentsByPlayer = groupByPlayerId(prepared(this.db, 'SELECT player_id, slot, opponent_id FROM player_last_opponents').all() as unknown as LastOpponentRow[]);
    const scoresByPlayer = loadScoreRows(this.db, PLAYER_SCORE_TABLE);

    return rows.map((row) =>
      this.assemble(
        row,
        buddiesByPlayer.get(row.id) ?? [],
        opponentsByPlayer.get(row.id) ?? [],
        scoresByPlayer.get(row.id) ?? [],
      ),
    );
  }

  private hydrate(row: PlayerBaseRow): PlayerRecord {
    const buddyRows = prepared(this.db, 'SELECT player_id, buddy_id, status FROM player_buddies WHERE player_id = ? ORDER BY id').all(row.id) as unknown as BuddyRow[];
    const opponentRows = prepared(this.db, 'SELECT player_id, slot, opponent_id FROM player_last_opponents WHERE player_id = ?').all(row.id) as unknown as LastOpponentRow[];
    const scoreRows = loadScoreRows(this.db, PLAYER_SCORE_TABLE, row.id).get(row.id) ?? [];
    return this.assemble(row, buddyRows, opponentRows, scoreRows);
  }

  private assemble(row: PlayerBaseRow, buddyRows: BuddyRow[], opponentRows: LastOpponentRow[], scoreRows: ScoreSetRow[]): PlayerRecord {
    const buddies: BuddyEntry[] = buddyRows.map((b) => ({ playerId: b.buddy_id, status: b.status }));

    const lastOpponents = new Array(NUMBER_OF_TRACKED_OPPONENTS).fill(0);
    for (const opponentRow of opponentRows) lastOpponents[opponentRow.slot] = opponentRow.opponent_id;

    return {
      playerId: row.id,
      login: row.login,
      password: openSecret(row.password, this.passwordKey, secretAad('players', 'password', row.id)),
      isBungieEmployee: !!row.is_bungie_employee,
      isAccountKiosk: !!row.is_account_kiosk,
      isAdmin: !!row.is_admin,
      isBanned: !!row.is_banned,
      lastLoginIpAddress: row.last_login_ip_address,
      lastLoginTime: row.last_login_time,
      lastGameTime: row.last_game_time,
      lastRankedGameTime: row.last_ranked_game_time,
      roomId: row.room_id,
      buddies,
      orderIndex: row.order_index,
      iconIndex: row.icon_index,
      name: row.name,
      teamName: row.team_name,
      primaryColor: { red: row.primary_color_red, green: row.primary_color_green, blue: row.primary_color_blue, flags: row.primary_color_flags },
      secondaryColor: { red: row.secondary_color_red, green: row.secondary_color_green, blue: row.secondary_color_blue, flags: row.secondary_color_flags },
      city: row.city,
      state: row.state,
      country: row.country,
      quote: row.quote,
      bannedTime: row.banned_time,
      banDuration: row.ban_duration,
      timesBanned: row.times_banned,
      countryCode: row.country_code,
      lastOpponents,
      scores: rowsToScoreSets(scoreRows),
      gameTypeFlags: row.game_type_flags,
      buildVersion: row.build_version,
    };
  }

  private insertBaseRow(record: PlayerRecord): void {
    const columns = this.baseColumns(record);
    const names = Object.keys(columns);
    prepared(this.db, `INSERT INTO players (id, ${names.join(', ')}) VALUES (?, ${names.map(() => '?').join(', ')})`)
      .run(record.playerId, ...Object.values(columns));
  }

  private updateBaseRow(record: PlayerRecord): void {
    const columns = this.baseColumns(record);
    const names = Object.keys(columns);
    prepared(this.db, `UPDATE players SET ${names.map((n) => `${n} = ?`).join(', ')} WHERE id = ?`)
      .run(...Object.values(columns), record.playerId);
  }

  private baseColumns(record: PlayerRecord): Record<string, number | string> {
    return {
      login: record.login.toLowerCase(),
      password: sealSecret(record.password, this.passwordKey, secretAad('players', 'password', record.playerId)),
      name: record.name,
      is_bungie_employee: record.isBungieEmployee ? 1 : 0,
      is_account_kiosk: record.isAccountKiosk ? 1 : 0,
      is_admin: record.isAdmin ? 1 : 0,
      is_banned: record.isBanned ? 1 : 0,
      last_login_ip_address: record.lastLoginIpAddress,
      last_login_time: record.lastLoginTime,
      last_game_time: record.lastGameTime,
      last_ranked_game_time: record.lastRankedGameTime,
      room_id: record.roomId,
      order_index: record.orderIndex,
      icon_index: record.iconIndex,
      team_name: record.teamName,
      primary_color_red: record.primaryColor.red,
      primary_color_green: record.primaryColor.green,
      primary_color_blue: record.primaryColor.blue,
      primary_color_flags: record.primaryColor.flags,
      secondary_color_red: record.secondaryColor.red,
      secondary_color_green: record.secondaryColor.green,
      secondary_color_blue: record.secondaryColor.blue,
      secondary_color_flags: record.secondaryColor.flags,
      city: record.city,
      state: record.state,
      country: record.country,
      quote: record.quote,
      banned_time: record.bannedTime,
      ban_duration: record.banDuration,
      times_banned: record.timesBanned,
      country_code: record.countryCode,
      game_type_flags: record.gameTypeFlags,
      build_version: record.buildVersion,
    };
  }

  /** Replaces every child-table row for this player with the current in-memory arrays -
   * a full delete+reinsert rather than a diff, matching the "mutate the fetched record, then
   * call update()" pattern every caller already uses. Except the scores: writeScoreSets diffs
   * them, so it can record a score revision per changed bucket. */
  private writeChildRows(record: PlayerRecord, cause?: ScoreRevisionCause): void {
    const playerId = record.playerId;

    prepared(this.db, 'DELETE FROM player_buddies WHERE player_id = ?').run(playerId);
    const insertBuddy = prepared(this.db, 'INSERT INTO player_buddies (player_id, buddy_id, status) VALUES (?, ?, ?)');
    for (const buddy of record.buddies) insertBuddy.run(playerId, buddy.playerId, buddy.status);

    prepared(this.db, 'DELETE FROM player_last_opponents WHERE player_id = ?').run(playerId);
    const insertOpponent = prepared(this.db, 'INSERT INTO player_last_opponents (player_id, slot, opponent_id) VALUES (?, ?, ?)');
    record.lastOpponents.forEach((opponentId, slot) => insertOpponent.run(playerId, slot, opponentId));

    writeScoreSets(this.db, PLAYER_SCORE_TABLE, playerId, record.scores, cause);
  }
}
