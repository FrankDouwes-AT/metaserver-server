/**
 * Order (clan) storage. Ported from users_new/orders.c - sequential never-reused order ids,
 * case-insensitive name as the lookup key, soft-delete (mark_order_as_unused() in the
 * original writes a sentinel id in place; this port uses an explicit `deleted` flag instead
 * for clarity). Membership is NOT stored here, exactly like
 * the original - it's derived from PlayerRecord.orderIndex via PlayerStore.membersOfOrder().
 *
 * Every scalar field is a real column on `orders` (see db/database.ts's schema). `name`
 * keeps its original casing directly; case-insensitive lookup/uniqueness is done with an
 * expression index (`lower(name)`) instead of a redundant lowercase column.
 * The score sets (one per game, always all four) are in the child table `order_scores`, one
 * row per game and bucket - same shape as db/playerStore.ts's `player_scores`.
 */

import { prepared } from './statementCache';
import type { DatabaseSync } from 'node:sqlite';
import { openSecret, sealSecret, secretAad } from '../auth/secretBox';
import { withTransaction } from './database';
import { createOrderRecord } from './factories';
import { loadAllScoreSets, loadScoreRows, ORDER_SCORE_TABLE, RANKED_BUCKET, rowsToScoreSets, writeScoreRanks, writeScoreSets } from './scoreSetRows';
import { columnsToScoreDatum } from './scoreColumns';
import { createScoreSet, createScoreSetAt } from './scoreSets';
import { GAME_NAMES } from '../protocol/constants';
import { hexRgbColor } from './hexColor';
import type { GameName, LeaderboardRow, OrderLeaderboardSqlRow, OrderRecord, OwnerScoreSets, PasswordKey, RankingEntry, ScoreRevisionCause, ScoreSetRow, ScoreSets } from '../types';

interface OrderBaseRow {
  id: number;
  name: string;
  deleted: number;
  founding_date: number;
  maintenance_password: string;
  member_password: string;
  url: string;
  contact_email: string;
  motto: string;
  color: string;
  founder_id: number;
  initial_date_below_three_members: number;
  [scoreColumn: string]: unknown;
}

const LEADERBOARD_SELECT = `SELECT o.id AS id, o.name AS name, o.color AS colorHex, s.numerical_rank AS numericalRank, s.points AS points
  FROM order_scores s JOIN orders o ON o.id = s.order_id WHERE o.deleted = 0 AND s.game = ? AND s.bucket = ? AND s.games_played > 0`;

function leaderboardRow({ colorHex, ...row }: OrderLeaderboardSqlRow): LeaderboardRow {
  return { ...row, color: hexRgbColor(colorHex) };
}

export class OrderStore {
  constructor(
    private readonly db: DatabaseSync,
    /** null: password encryption is off, the columns hold plaintext (db/secretsAtRest.ts). */
    private readonly passwordKey: PasswordKey | null,
  ) {}

  findByName(name: string): OrderRecord | undefined {
    const row = prepared(this.db, 'SELECT * FROM orders WHERE lower(name) = ? AND deleted = 0').get(name.toLowerCase()) as OrderBaseRow | undefined;
    return row ? this.hydrate(row) : undefined;
  }

  findById(orderId: number): OrderRecord | undefined {
    const row = prepared(this.db, 'SELECT * FROM orders WHERE id = ?').get(orderId) as OrderBaseRow | undefined;
    return row ? this.hydrate(row) : undefined;
  }

  /** new_order(): rejects a duplicate (non-deleted) name, assigns the next sequential id. */
  create(
    name: string,
    maintenancePassword: string,
    memberPassword: string,
    url: string,
    contactEmail: string,
    motto: string,
    color = '',
    foundingDate?: number,
    founderId = 0,
  ): OrderRecord {
    if (this.findByName(name)) {
      throw new Error(`order already exists: ${name}`);
    }

    const nextId = (prepared(this.db, 'SELECT COALESCE(MAX(id), 0) + 1 AS nextId FROM orders').get() as { nextId: number }).nextId;
    const record = createOrderRecord(nextId, name, maintenancePassword, memberPassword, url, contactEmail, motto, color);
    if (foundingDate !== undefined) record.foundingDate = foundingDate;
    record.founderId = founderId;
    // get_order_count(): every record ever created, soft-deleted ones included.
    const { count } = prepared(this.db, 'SELECT COUNT(*) AS count FROM orders').get() as { count: number };
    for (const game of GAME_NAMES) record.scores[game] = createScoreSetAt(count + 1);
    withTransaction(this.db, () => {
      this.insertBaseRow(record);
      this.writeChildRows(record);
    });
    return record;
  }

  /** update_order_information(): the one write path for every order mutation. `cause`: why the scores changed, if
   * they did, recorded on the score revisions. */
  update(record: OrderRecord, cause?: ScoreRevisionCause): void {
    withTransaction(this.db, () => {
      this.updateBaseRow(record);
      this.writeChildRows(record, cause);
    });
  }

  /** mark_order_as_unused(): soft-delete. */
  delete(orderId: number): void {
    const record = this.findById(orderId);
    if (!record) return;
    record.deleted = true;
    this.update(record);
  }

  all(): OrderRecord[] {
    // By name: the order SQLite always gave (it scans orders_active_name), which ranking ties then keep.
    const rows = prepared(this.db, 'SELECT * FROM orders WHERE deleted = 0 ORDER BY lower(name)').all() as OrderBaseRow[];
    if (rows.length === 0) return [];
    const scoresByOrder = loadScoreRows(this.db, ORDER_SCORE_TABLE);
    return rows.map((row) => this.assemble(row, scoresByOrder.get(row.id) ?? []));
  }

  /** The leaderboard's orders: those with games in `game`, by stored numerical rank (0 = not reranked yet, last), then name. */
  rankedTop(game: GameName, limit: number): LeaderboardRow[] {
    const rows = prepared(this.db, `${LEADERBOARD_SELECT} ORDER BY s.numerical_rank = 0, s.numerical_rank, lower(o.name) LIMIT ?`).all(game, RANKED_BUCKET, limit) as unknown as OrderLeaderboardSqlRow[];
    return rows.map(leaderboardRow);
  }

  /** One order's leaderboard row, or undefined when deleted, without a set or without games in `game`. */
  rankedEntry(orderId: number, game: GameName): LeaderboardRow | undefined {
    const row = prepared(this.db, `${LEADERBOARD_SELECT} AND o.id = ?`).get(game, RANKED_BUCKET, orderId) as unknown as OrderLeaderboardSqlRow | undefined;
    return row && leaderboardRow(row);
  }

  /** Everyone an /players orders table lists in one game and bucket (-1 = the ranked total: every live order with a set; a game type: those who played it),
   * unsorted; the order counterpart of PlayerStore.rankingEntries. */
  rankingEntries(game: GameName, bucket: number): RankingEntry[] {
    const rows = prepared(this.db,
      `SELECT s.*, o.name AS o_name, o.color AS o_color FROM order_scores s JOIN orders o ON o.id = s.order_id
       WHERE o.deleted = 0 AND s.game = ? AND s.bucket = ? AND (s.bucket = ? OR s.games_played > 0)`,
    ).all(game, bucket, RANKED_BUCKET) as unknown as Record<string, number | string>[];
    return rows.map((row) => ({ id: Number(row.order_id), name: String(row.o_name), color: hexRgbColor(String(row.o_color)), score: columnsToScoreDatum('', row) }));
  }

  /** How many live orders there are: all().length without reading them. */
  liveCount(): number {
    return (prepared(this.db, 'SELECT COUNT(*) AS n FROM orders WHERE deleted = 0').get() as { n: number }).n;
  }

  /** Every live order's name by id, in all()'s order (by name; db/statsRankSummary.ts). */
  liveNames(): Map<number, string> {
    return new Map((prepared(this.db, 'SELECT id, name FROM orders WHERE deleted = 0 ORDER BY lower(name)').all() as { id: number; name: string }[]).map((row) => [row.id, row.name]));
  }

  /** Every live order's score sets, nothing else (db/rankingRecompute.ts's read), in all()'s order (by name), which ranking
   * ties keep. A deleted order keeps its rows but, as with all(), takes no part in the ranking. */
  allScoreSets(): OwnerScoreSets[] {
    const byId = new Map(loadAllScoreSets(this.db, ORDER_SCORE_TABLE).map((sets) => [sets.id, sets]));
    return [...this.liveNames().keys()].flatMap((id) => byId.get(id) ?? []);
  }

  /** Persists the ranks of the given score sets and nothing else (db/rankingRecompute.ts). */
  updateRanks(sets: OwnerScoreSets[]): void {
    writeScoreRanks(this.db, ORDER_SCORE_TABLE, sets);
  }

  private hydrate(row: OrderBaseRow): OrderRecord {
    return this.assemble(row, loadScoreRows(this.db, ORDER_SCORE_TABLE, row.id).get(row.id) ?? []);
  }

  private assemble(row: OrderBaseRow, scoreRows: ScoreSetRow[]): OrderRecord {
    // An order always has a set for every game, whatever its rows say.
    const scores: ScoreSets = rowsToScoreSets(scoreRows);
    for (const game of GAME_NAMES) scores[game] ??= createScoreSet();

    return {
      orderId: row.id,
      foundingDate: row.founding_date,
      name: row.name,
      maintenancePassword: openSecret(row.maintenance_password, this.passwordKey, secretAad('orders', 'maintenance_password', row.id)),
      memberPassword: openSecret(row.member_password, this.passwordKey, secretAad('orders', 'member_password', row.id)),
      url: row.url,
      contactEmail: row.contact_email,
      motto: row.motto,
      color: row.color,
      founderId: row.founder_id,
      scores,
      deleted: !!row.deleted,
      initialDateBelowThreeMembers: row.initial_date_below_three_members,
    };
  }

  private insertBaseRow(record: OrderRecord): void {
    const columns = this.baseColumns(record);
    const names = Object.keys(columns);
    prepared(this.db, `INSERT INTO orders (id, ${names.join(', ')}) VALUES (?, ${names.map(() => '?').join(', ')})`)
      .run(record.orderId, ...Object.values(columns));
  }

  private updateBaseRow(record: OrderRecord): void {
    const columns = this.baseColumns(record);
    const names = Object.keys(columns);
    prepared(this.db, `UPDATE orders SET ${names.map((n) => `${n} = ?`).join(', ')} WHERE id = ?`)
      .run(...Object.values(columns), record.orderId);
  }

  private baseColumns(record: OrderRecord): Record<string, number | string> {
    return {
      name: record.name,
      deleted: record.deleted ? 1 : 0,
      founding_date: record.foundingDate,
      maintenance_password: sealSecret(record.maintenancePassword, this.passwordKey, secretAad('orders', 'maintenance_password', record.orderId)),
      member_password: sealSecret(record.memberPassword, this.passwordKey, secretAad('orders', 'member_password', record.orderId)),
      url: record.url,
      contact_email: record.contactEmail,
      motto: record.motto,
      color: record.color,
      founder_id: record.founderId,
      initial_date_below_three_members: record.initialDateBelowThreeMembers,
    };
  }

  private writeChildRows(record: OrderRecord, cause?: ScoreRevisionCause): void {
    const orderId = record.orderId;

    writeScoreSets(this.db, ORDER_SCORE_TABLE, orderId, record.scores, cause);
  }
}
