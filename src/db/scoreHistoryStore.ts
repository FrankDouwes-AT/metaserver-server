/**
 * Score history: the queries behind the progression charts, and the daily rank snapshot.
 *
 * Two tiers per owner kind (db/database.ts): `*_score_revisions`, one row per bucket whose progress changed, per write
 * (written by db/scoreSetRows.ts's writeScoreSets, never here), and `*_rank_snapshots`, one row per owner, game and ranked
 * bucket per UTC day, taken by the first rerank pass of the day (takeRankSnapshots). One method per chart; each reads
 * only the columns it draws, through an index (test/unit/db/scoreHistoryStore.test.ts checks the plans). Results only change
 * on a rerank pass (the ▲/▼ compare the live rank with a snapshot), so they are memoized until the next one (ranksChanged).
 */

import { prepared } from './statementCache';
import type { DatabaseSync } from 'node:sqlite';
import { withTransaction } from './database';
import { ORDER_SCORE_TABLE, PLAYER_SCORE_TABLE, RANKED_BUCKET } from './scoreSetRows';
import { FIRST_GUEST_PLAYER_ID } from '../protocol/constants';
import { GameClassification } from '../types';
import type {
  BoardTrend,
  DailyCount,
  GameName,
  RankSnapshotPoint,
  ScoreOwnerKind,
  ScoreRevisionLogRow,
  ScoreRevisionPoint,
  ScoreTable,
} from '../types';

const SECONDS_PER_DAY = 86400;
/** settings key: the UTC day of the last snapshot. */
const SNAPSHOT_DAY_KEY = 'rank_snapshot_day';
/** The movers table and the leaderboards' ▲/▼ compare with the snapshot this many days before the latest one. */
export const MOVERS_WINDOW_DAYS = 7;
const MEMO_LIMIT = 1000;

export function unixDay(unixSeconds: number): number {
  return Math.floor(unixSeconds / SECONDS_PER_DAY);
}

function tableOf(kind: ScoreOwnerKind): ScoreTable {
  return kind === 'players' ? PLAYER_SCORE_TABLE : ORDER_SCORE_TABLE;
}

const placeholders = (values: readonly unknown[]): string => values.map(() => '?').join(', ');

export class ScoreHistoryStore {
  /** Snapshot-based results, keyed by query; emptied whenever a snapshot is taken. */
  private readonly memo = new Map<string, unknown>();

  constructor(private readonly db: DatabaseSync) {}

  /** The rerank pass's snapshot: on the first call of a UTC day, every ranked bucket (total and game types) with
   * games played, of every player and live order, with its points, rank and that day's population. Returns whether it
   * wrote. A second call on the same day does nothing, so later passes that day don't move the snapshot. */
  takeRankSnapshots(now = Math.floor(Date.now() / 1000)): boolean {
    const day = unixDay(now);
    return withTransaction(this.db, () => {
      if (this.lastSnapshotDay() === day) return false;
      prepared(this.db,
          `INSERT OR REPLACE INTO player_rank_snapshots (player_id, game, bucket, day, points, games_played, numerical_rank, caste, population)
           SELECT s.player_id, s.game, s.bucket, ?, s.points, s.games_played, s.numerical_rank, s.rank, pop.n
           FROM player_scores s JOIN (SELECT game, COUNT(DISTINCT player_id) AS n FROM player_scores GROUP BY game) pop ON pop.game = s.game
           WHERE s.bucket >= ? AND s.games_played > 0`,
        )
        .run(day, RANKED_BUCKET);
      prepared(this.db,
          `INSERT OR REPLACE INTO order_rank_snapshots (order_id, game, bucket, day, points, games_played, numerical_rank, population)
           SELECT s.order_id, s.game, s.bucket, ?, s.points, s.games_played, s.numerical_rank, (SELECT COUNT(*) FROM orders WHERE deleted = 0)
           FROM order_scores s JOIN orders o ON o.id = s.order_id AND o.deleted = 0
           WHERE s.bucket >= ? AND s.games_played > 0`,
        )
        .run(day, RANKED_BUCKET);
      prepared(this.db, 'INSERT INTO server_settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(SNAPSHOT_DAY_KEY, String(day));
      this.memo.clear();
      return true;
    });
  }

  /** A rerank pass rewrote the live ranks: forget the memoized results, so the ▲/▼ move with the leaderboard order. */
  ranksChanged(): void {
    this.memo.clear();
  }

  /** The UTC day of the latest snapshot, undefined before the first. */
  lastSnapshotDay(): number | undefined {
    const row = prepared(this.db, 'SELECT value FROM server_settings WHERE key = ?').get(SNAPSHOT_DAY_KEY) as { value: string } | undefined;
    return row ? Number(row.value) : undefined;
  }

  /** One owner's revisions in one game since `since` (unix seconds), per bucket, oldest first: one query for every bucket. */
  revisions(kind: ScoreOwnerKind, ownerId: number, game: GameName, buckets: readonly number[], since: number): Map<number, ScoreRevisionPoint[]> {
    const { revisionTable, ownerColumn } = tableOf(kind);
    const rows = prepared(this.db,
        `SELECT bucket, at, cause, games_played AS gamesPlayed, wins, losses, damage_inflicted AS damageInflicted, damage_received AS damageReceived, points
         FROM ${revisionTable} WHERE ${ownerColumn} = ? AND game = ? AND bucket IN (${placeholders(buckets)}) AND at >= ? ORDER BY bucket, at, id`,
      )
      .all(ownerId, game, ...buckets, since) as unknown as (ScoreRevisionPoint & { bucket: number })[];
    const byBucket = new Map<number, ScoreRevisionPoint[]>(buckets.map((bucket) => [bucket, []]));
    for (const { bucket, ...point } of rows) byBucket.get(bucket)!.push(point);
    return byBucket;
  }

  /** Per bucket, the owner's last revision before `at`, if any: where a range's line starts. */
  revisionsBefore(kind: ScoreOwnerKind, ownerId: number, game: GameName, buckets: readonly number[], at: number): Map<number, ScoreRevisionPoint> {
    const { revisionTable, ownerColumn } = tableOf(kind);
    const statement = prepared(this.db,
      `SELECT at, cause, games_played AS gamesPlayed, wins, losses, damage_inflicted AS damageInflicted, damage_received AS damageReceived, points
       FROM ${revisionTable} WHERE ${ownerColumn} = ? AND game = ? AND bucket = ? AND at < ? ORDER BY at DESC, id DESC LIMIT 1`,
    );
    const before = new Map<number, ScoreRevisionPoint>();
    for (const bucket of buckets) {
      const row = statement.get(ownerId, game, bucket, at) as unknown as ScoreRevisionPoint | undefined;
      if (row) before.set(bucket, { ...row });
    }
    return before;
  }

  /** The buckets of one owner's set in `game` that have any revision: which game types they played. */
  revisedBuckets(kind: ScoreOwnerKind, ownerId: number, game: GameName): number[] {
    const { revisionTable, ownerColumn } = tableOf(kind);
    const rows = prepared(this.db, `SELECT DISTINCT bucket FROM ${revisionTable} WHERE ${ownerColumn} = ? AND game = ? ORDER BY bucket`).all(ownerId, game) as unknown as { bucket: number }[];
    return rows.map((row) => row.bucket);
  }

  /** One owner's daily snapshots of one bucket from `sinceDay` on, oldest first: the long-range line. */
  snapshots(kind: ScoreOwnerKind, ownerId: number, game: GameName, bucket: number, sinceDay: number): RankSnapshotPoint[] {
    const { snapshotTable, ownerColumn } = tableOf(kind);
    return prepared(this.db,
        `SELECT day, points, games_played AS gamesPlayed, numerical_rank AS numericalRank, population
         FROM ${snapshotTable} WHERE ${ownerColumn} = ? AND game = ? AND bucket = ? AND day >= ? ORDER BY day`,
      )
      .all(ownerId, game, bucket, sinceDay) as unknown as RankSnapshotPoint[];
  }

  /** The home leaderboard's sparkline and ▲/▼ for each of `ids`: ranked-total points per day over `days`, and the places
   * gained since the snapshot MOVERS_WINDOW_DAYS before the latest one, by the live rank (the last rerank's). Memoized. */
  boardTrends(kind: ScoreOwnerKind, game: GameName, ids: readonly number[], days: number): Map<number, BoardTrend> {
    return this.memoized(`trends:${kind}:${game}:${days}:${ids.join(',')}`, () => {
      const trends = new Map<number, BoardTrend>();
      const latest = this.lastSnapshotDay();
      if (latest === undefined || ids.length === 0) return trends;
      const { table, snapshotTable, ownerColumn } = tableOf(kind);
      const live = prepared(this.db, `SELECT ${ownerColumn} AS id, numerical_rank AS numericalRank FROM ${table} WHERE ${ownerColumn} IN (${placeholders(ids)}) AND game = ? AND bucket = ?`)
        .all(...ids, game, RANKED_BUCKET) as unknown as { id: number; numericalRank: number }[];
      const liveRanks = new Map(live.map((row) => [row.id, row.numericalRank]));
      const rows = prepared(this.db,
          `SELECT ${ownerColumn} AS id, day, points, numerical_rank AS numericalRank FROM ${snapshotTable}
           WHERE ${ownerColumn} IN (${placeholders(ids)}) AND game = ? AND bucket = ? AND day > ? ORDER BY ${ownerColumn}, day`,
        )
        .all(...ids, game, RANKED_BUCKET, latest - days) as unknown as { id: number; day: number; points: number; numericalRank: number }[];
      for (const id of ids) {
        const own = rows.filter((row) => row.id === id);
        const now = liveRanks.get(id) ?? 0;
        const then = own.find((row) => row.day === latest - MOVERS_WINDOW_DAYS);
        const rankChange = then && now > 0 && then.numericalRank > 0 ? then.numericalRank - now : undefined;
        trends.set(id, { points: own.map((row) => row.points), rankChange });
      }
      return trends;
    });
  }

  /** Every owner's places gained (negative: lost) in one bucket since the snapshot MOVERS_WINDOW_DAYS before the latest one,
   * by the live rank (the last rerank's), for the /rankings tables; owners unranked then or now, or unmoved, are left out. Memoized. */
  rankChanges(kind: ScoreOwnerKind, game: GameName, bucket: number): Map<number, number> {
    return this.memoized(`changes:${kind}:${game}:${bucket}`, () => {
      const changes = new Map<number, number>();
      const latest = this.lastSnapshotDay();
      if (latest === undefined) return changes;
      const { table, snapshotTable, ownerColumn } = tableOf(kind);
      const rows = prepared(this.db,
          `SELECT w.${ownerColumn} AS id, w.numerical_rank - s.numerical_rank AS change
           FROM ${snapshotTable} w
           JOIN ${table} s ON s.${ownerColumn} = w.${ownerColumn} AND s.game = w.game AND s.bucket = w.bucket
           WHERE w.game = ? AND w.bucket = ? AND w.day = ? AND s.numerical_rank > 0 AND w.numerical_rank > 0 AND s.numerical_rank <> w.numerical_rank`,
        )
        .all(game, bucket, latest - MOVERS_WINDOW_DAYS) as unknown as { id: number; change: number }[];
      for (const row of rows) changes.set(row.id, row.change);
      return changes;
    });
  }

  /** Who played a counted game in one bucket since `since` (unix seconds), for the rankings' Active filter: the owners with
   * a game revision there (a player's own games; an order's order games, db/orderGame.ts). */
  activeOwners(kind: ScoreOwnerKind, game: GameName, bucket: number, since: number): Set<number> {
    const { revisionTable, ownerColumn } = tableOf(kind);
    const rows = prepared(this.db, `SELECT DISTINCT ${ownerColumn} AS id FROM ${revisionTable} WHERE game = ? AND bucket = ? AND at >= ? AND cause = 'game'`)
      .all(game, bucket, since) as unknown as { id: number }[];
    return new Set(rows.map((row) => row.id));
  }

  /** The admin's revision log of one owner, newest first: every bucket, with each revision's change from the one before. */
  revisionLog(kind: ScoreOwnerKind, ownerId: number, limit: number): ScoreRevisionLogRow[] {
    const { revisionTable, ownerColumn } = tableOf(kind);
    return prepared(this.db,
        `SELECT id, at, game, bucket, cause, actor, game_id AS gameId, points,
           points - LAG(points) OVER (PARTITION BY game, bucket ORDER BY id) AS pointsChange
         FROM ${revisionTable} WHERE ${ownerColumn} = ? ORDER BY id DESC LIMIT ?`,
      )
      .all(ownerId, limit) as unknown as ScoreRevisionLogRow[];
  }

  /** Scored games per UTC day from `sinceDay` on (every stored game, players' and orders'). */
  gamesPerDay(sinceDay: number): DailyCount[] {
    return prepared(this.db, `SELECT scored_at / ${SECONDS_PER_DAY} AS day, COUNT(*) AS count FROM scored_games WHERE scored_at >= ? GROUP BY day ORDER BY day`)
      .all(sinceDay * SECONDS_PER_DAY) as unknown as DailyCount[];
  }

  /** Accounts that played a stored game, per UTC day from `sinceDay` on: the players on either report (guests left out).
   * CROSS JOIN keeps the games (by their scored_at index) as the outer loop. */
  activePlayersPerDay(sinceDay: number): DailyCount[] {
    return prepared(this.db,
        `SELECT g.scored_at / ${SECONDS_PER_DAY} AS day, COUNT(DISTINCT p.player_id) AS count
         FROM scored_games g CROSS JOIN scored_game_report_players p ON p.game_id = g.id
         WHERE g.scored_at >= ? AND p.player_id > 0 AND p.player_id < ? GROUP BY day ORDER BY day`,
      )
      .all(sinceDay * SECONDS_PER_DAY, FIRST_GUEST_PLAYER_ID) as unknown as DailyCount[];
  }

  /** An order page's "members' games": per UTC day, the players' (not order) games in `game` any of `memberIds` played
   * since `since`, each counted once. Today's members only: someone who left is not counted. */
  memberGamesPerDay(memberIds: readonly number[], game: GameName, since: number): DailyCount[] {
    if (memberIds.length === 0) return [];
    return prepared(this.db,
        `SELECT g.scored_at / ${SECONDS_PER_DAY} AS day, COUNT(DISTINCT g.id) AS count
         FROM scored_game_results r JOIN scored_games g ON g.id = r.game_id
         WHERE r.player_id IN (${placeholders(memberIds)}) AND r.bucket = ? AND g.classification = ? AND g.game = ? AND g.scored_at >= ?
         GROUP BY day ORDER BY day`,
      )
      .all(...memberIds, RANKED_BUCKET, GameClassification.RankedNormal, game, since) as unknown as DailyCount[];
  }

  private memoized<T>(key: string, compute: () => T): T {
    if (this.memo.has(key)) return this.memo.get(key) as T;
    const value = compute();
    // Keys include the viewer's own leaderboard row, so they grow with visitors between snapshots: keep it bounded.
    if (this.memo.size >= MEMO_LIMIT) this.memo.clear();
    this.memo.set(key, value);
    return value;
  }
}
