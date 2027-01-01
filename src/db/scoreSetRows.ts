/**
 * The `player_scores` / `order_scores` tables (db/database.ts): one row per (owner, game, bucket),
 * the 12 ScoreDatum columns of db/scoreColumns.ts. A set is all 19 rows of one (owner, game); it
 * exists or it doesn't. Shared by db/playerStore.ts and db/orderStore.ts.
 */

import { prepared } from './statementCache';
import type { DatabaseSync } from 'node:sqlite';
import { GAME_NAMES } from '../protocol/constants';
import { withTransaction } from './database';
import { createScoreDatum } from './factories';
import { MAXIMUM_NUMBER_OF_GAME_TYPES } from './constants';
import { createScoreSet } from './scoreSets';
import { columnsToScoreDatum, progressColumnNames, scoreColumnNames, scoreDatumToColumns } from './scoreColumns';
import type { GameName, OwnerScoreSets, ScoreRevisionCause, ScoreSet, ScoreSetRow, ScoreSets, ScoreTable } from '../types';

/** bucket of a row: the tournament total, the unranked total, the ranked total, or a game type 0..15 (like scored_game_results.bucket). */
export const TOURNAMENT_BUCKET = -3;
export const UNRANKED_BUCKET = -2;
export const RANKED_BUCKET = -1;

export const PLAYER_SCORE_TABLE: ScoreTable = { table: 'player_scores', ownerColumn: 'player_id', revisionTable: 'player_score_revisions', snapshotTable: 'player_rank_snapshots' };
export const ORDER_SCORE_TABLE: ScoreTable = { table: 'order_scores', ownerColumn: 'order_id', revisionTable: 'order_score_revisions', snapshotTable: 'order_rank_snapshots' };

/** Rows of one owner (or, with no owner, everyone's), grouped by owner id. */
export function loadScoreRows(db: DatabaseSync, { table, ownerColumn }: ScoreTable, ownerId?: number): Map<number, ScoreSetRow[]> {
  const rows = (ownerId === undefined
    ? prepared(db, `SELECT * FROM ${table}`).all()
    : prepared(db, `SELECT * FROM ${table} WHERE ${ownerColumn} = ?`).all(ownerId)) as unknown as ScoreSetRow[];
  const byOwner = new Map<number, ScoreSetRow[]>();
  for (const row of rows) {
    const owner = Number(row[ownerColumn]);
    const group = byOwner.get(owner);
    if (group) group.push(row);
    else byOwner.set(owner, [row]);
  }
  return byOwner;
}

/** The sets a group of rows describes; a game with no rows has no set. */
export function rowsToScoreSets(rows: ScoreSetRow[]): ScoreSets {
  const sets: ScoreSets = {};
  for (const row of rows) {
    const game = row.game as GameName;
    const set = (sets[game] ??= createScoreSet());
    const datum = columnsToScoreDatum('', row);
    if (row.bucket === TOURNAMENT_BUCKET) set.tournamentScore = datum;
    else if (row.bucket === UNRANKED_BUCKET) set.unrankedScore = datum;
    else if (row.bucket === RANKED_BUCKET) set.rankedScore = datum;
    else set.rankedScoresByGameType[row.bucket] = datum;
  }
  return sets;
}

/** Every owner's score sets and nothing else of the account, in owner id order (the order the full records came in, which
 * computeCasteRanks keeps for ties): the rerank pass's read, without hydrating whole records. An
 * owner without a set isn't listed. */
export function loadAllScoreSets(db: DatabaseSync, table: ScoreTable): OwnerScoreSets[] {
  return [...loadScoreRows(db, table)].sort(([a], [b]) => a - b).map(([id, rows]) => ({ id, scores: rowsToScoreSets(rows) }));
}

/** Writes only rank, numerical_rank and highest_rank of every bucket (tournament, unranked, ranked and game types) of the given sets (the rerank pass,
 * db/rankingRecompute.ts), in one transaction: nothing else of an account changes, so a game scored
 * meanwhile can't be overwritten. */
export function writeScoreRanks(db: DatabaseSync, { table, ownerColumn }: ScoreTable, records: OwnerScoreSets[]): void {
  withTransaction(db, () => {
    const update = prepared(db, `UPDATE ${table} SET rank = ?, numerical_rank = ?, highest_rank = ? WHERE ${ownerColumn} = ? AND game = ? AND bucket = ?`);
    for (const { id, scores } of records) {
      for (const game of GAME_NAMES) {
        const set = scores[game];
        if (!set) continue;
        const write = (bucket: number, datum: ScoreSet['rankedScore']): void => {
          update.run(datum.rank, datum.numericalRank, datum.highestRank, id, game, bucket);
        };
        write(TOURNAMENT_BUCKET, set.tournamentScore);
        write(UNRANKED_BUCKET, set.unrankedScore);
        write(RANKED_BUCKET, set.rankedScore);
        set.rankedScoresByGameType.forEach((datum, gameType) => write(gameType, datum));
      }
    }
  });
}

/** Makes the owner's score rows match the sets in `scores`: upserts only the rows that differ from what is stored and
 * deletes the rows of a game it no longer has a set for. Every bucket whose progress columns (PROGRESS_FIELDS) changed
 * also gets a score revision with `cause`; a new row counts as changed from zero, so a set
 * created at login writes none. Rank-only changes write no revision. */
export function writeScoreSets(db: DatabaseSync, { table, ownerColumn, revisionTable }: ScoreTable, ownerId: number, scores: ScoreSets, cause?: ScoreRevisionCause): void {
  const columns = scoreColumnNames('');
  const progress = progressColumnNames();
  const stored = new Map<string, ScoreSetRow>();
  for (const row of prepared(db, `SELECT * FROM ${table} WHERE ${ownerColumn} = ?`).all(ownerId) as unknown as ScoreSetRow[]) stored.set(`${row.game}:${row.bucket}`, row);

  const upsert = prepared(db,
    `INSERT INTO ${table} (${ownerColumn}, game, bucket, ${columns.join(', ')}) VALUES (?, ?, ?, ${columns.map(() => '?').join(', ')})
     ON CONFLICT (${ownerColumn}, game, bucket) DO UPDATE SET ${columns.map((c) => `${c} = excluded.${c}`).join(', ')}`,
  );
  const revise = prepared(db,
    `INSERT INTO ${revisionTable} (${ownerColumn}, game, bucket, at, cause, game_id, actor, ${progress.join(', ')}) VALUES (?, ?, ?, ?, ?, ?, ?, ${progress.map(() => '?').join(', ')})`,
  );
  const at = Math.floor(Date.now() / 1000);
  const gameId = cause?.kind === 'game' ? cause.gameId : null;
  const actor = cause && cause.kind !== 'game' ? cause.actor : null;

  const kept = new Set<string>();
  for (const game of GAME_NAMES) {
    const set = scores[game];
    if (!set) continue;
    kept.add(game);
    const write = (bucket: number, datum: ScoreSet['unrankedScore']): void => {
      const values = scoreDatumToColumns('', datum);
      const old = stored.get(`${game}:${bucket}`);
      if (old && columns.every((name) => Number(old[name]) === values[name])) return;
      upsert.run(ownerId, game, bucket, ...columns.map((name) => values[name]!));
      const progressChanged = progress.some((name) => (old ? Number(old[name]) : 0) !== values[name]);
      if (progressChanged) revise.run(ownerId, game, bucket, at, cause?.kind ?? 'other', gameId, actor, ...progress.map((name) => values[name]!));
    };
    write(TOURNAMENT_BUCKET, set.tournamentScore);
    write(UNRANKED_BUCKET, set.unrankedScore);
    write(RANKED_BUCKET, set.rankedScore);
    for (let gameType = 0; gameType < MAXIMUM_NUMBER_OF_GAME_TYPES; gameType++) write(gameType, set.rankedScoresByGameType[gameType] ?? createScoreDatum());
  }
  const gone = new Set([...stored.values()].map((row) => row.game).filter((game) => !kept.has(game)));
  for (const game of gone) prepared(db, `DELETE FROM ${table} WHERE ${ownerColumn} = ? AND game = ?`).run(ownerId, game);
}
