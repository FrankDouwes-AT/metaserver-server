/**
 * Shared column mapping for `ScoreDatum`. The same 12-field shape repeats 6 times across the schema - unranked/ranked
 * on `players` and `orders` (flattened as prefixed columns, per the "1:1 nested objects get flattened" decision) and
 * the per-game-type child tables (unprefixed rows, one per game type). This file is the single source of truth for
 * the field list and its column names, so none of db/database.ts, db/playerStore.ts, db/orderStore.ts hand-write the
 * same 12 columns repeatedly.
 */

import type { ScoreDatum } from '../types';

const SCORE_DATUM_FIELDS = [
  'gamesPlayed',
  'wins',
  'losses',
  'ties',
  'damageInflicted',
  'damageReceived',
  'unitsKilled',
  'unitsLost',
  'disconnects',
  'points',
  'rank',
  'highestPoints',
  'highestRank',
  'numericalRank',
] as const satisfies readonly (keyof ScoreDatum)[];

type ScoreDatumField = (typeof SCORE_DATUM_FIELDS)[number];

/** The fields a score revision keeps: everything but the rank columns, which only the rerank
 * moves (they live in the rank snapshots instead), and highestPoints, which follows from points. */
export const PROGRESS_FIELDS = [
  'gamesPlayed',
  'wins',
  'losses',
  'ties',
  'damageInflicted',
  'damageReceived',
  'disconnects',
  'points',
] as const satisfies readonly ScoreDatumField[];

function toSnakeCase(field: string): string {
  return field.replace(/[A-Z]/g, (c) => `_${c.toLowerCase()}`);
}

/** e.g. scoreColumnName('unranked', 'gamesPlayed') -> 'unranked_games_played';
 * scoreColumnName('', 'gamesPlayed') -> 'games_played' (the game-type tables, unprefixed). */
export function scoreColumnName(prefix: string, field: ScoreDatumField): string {
  const snake = toSnakeCase(field);
  return prefix ? `${prefix}_${snake}` : snake;
}

/** Column DDL fragments for a CREATE TABLE statement, one per ScoreDatum field. */
export function scoreColumnsDdl(prefix: string): string[] {
  return SCORE_DATUM_FIELDS.map((field) => `${scoreColumnName(prefix, field)} INTEGER NOT NULL DEFAULT 0`);
}

export function scoreColumnNames(prefix: string): string[] {
  return SCORE_DATUM_FIELDS.map((field) => scoreColumnName(prefix, field));
}

/** Each ScoreDatum field with its column name under `prefix`, worked out once per prefix: the conversions below run for
 * every score row read or written (tens of thousands in a rerank). */
const columnPairsByPrefix = new Map<string, ReadonlyArray<readonly [ScoreDatumField, string]>>();
function columnPairs(prefix: string): ReadonlyArray<readonly [ScoreDatumField, string]> {
  let pairs = columnPairsByPrefix.get(prefix);
  if (!pairs) {
    pairs = SCORE_DATUM_FIELDS.map((field) => [field, scoreColumnName(prefix, field)] as const);
    columnPairsByPrefix.set(prefix, pairs);
  }
  return pairs;
}

export function scoreDatumToColumns(prefix: string, score: ScoreDatum): Record<string, number> {
  const out: Record<string, number> = {};
  for (const [field, column] of columnPairs(prefix)) out[column] = score[field];
  return out;
}

export function columnsToScoreDatum(prefix: string, row: Record<string, unknown>): ScoreDatum {
  const result = {} as Record<ScoreDatumField, number>;
  for (const [field, column] of columnPairs(prefix)) result[field] = Number(row[column]);
  return result as ScoreDatum;
}

/** The PROGRESS_FIELDS' columns (unprefixed, like the score-set tables). */
export function progressColumnNames(): string[] {
  return PROGRESS_FIELDS.map((field) => scoreColumnName('', field));
}

export function progressColumnsDdl(): string[] {
  return progressColumnNames().map((column) => `${column} INTEGER NOT NULL`);
}
