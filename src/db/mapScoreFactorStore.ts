/**
 * Map score factors: ranked games on a map, started inside the factor's window, score times its factor (the web's "map of
 * the month"). The most recent window that matches the host's map name wins. Written through the API (/api/v1/map-factors).
 */

import { prepared } from './statementCache';
import type { DatabaseSync } from 'node:sqlite';
import type { MapScoreFactor, MapScoreFactorInput } from '../types';

export const MAX_MAP_SCORE_FACTOR = 10;

interface MapScoreFactorRow {
  id: number;
  map_name: string;
  factor: number;
  starts_at: number;
  ends_at: number | null;
  ref: number;
}

const toFactor = (row: MapScoreFactorRow): MapScoreFactor => ({ id: row.id, mapName: row.map_name, factor: row.factor, startsAt: row.starts_at, endsAt: row.ends_at, ref: row.ref });

export class MapScoreFactorStore {
  constructor(private readonly db: DatabaseSync) {}

  all(): MapScoreFactor[] {
    return (prepared(this.db, 'SELECT * FROM map_score_factors ORDER BY starts_at DESC, id DESC').all() as unknown as MapScoreFactorRow[]).map(toFactor);
  }

  /** The factor that applies to a game on `mapName` started at `startedAt` (unix seconds), if any. */
  factorFor(mapName: string, startedAt: number): MapScoreFactor | undefined {
    if (!mapName) return undefined;
    const row = prepared(this.db, 'SELECT * FROM map_score_factors WHERE map_name = ? AND starts_at <= ? AND (ends_at IS NULL OR ends_at > ?) ORDER BY starts_at DESC, id DESC').get(mapName, startedAt, startedAt) as MapScoreFactorRow | undefined;
    return row ? toFactor(row) : undefined;
  }

  /** Replaces every factor with `inputs` (the owner keeps its own list and pushes the whole of it). */
  replaceAll(inputs: readonly MapScoreFactorInput[]): MapScoreFactor[] {
    for (const input of inputs) {
      if (!input.mapName) throw new Error('mapName is required');
      if (!Number.isFinite(input.factor) || input.factor < 1 || input.factor > MAX_MAP_SCORE_FACTOR) throw new Error(`the factor must be between 1 and ${MAX_MAP_SCORE_FACTOR}`);
      if (!Number.isInteger(input.startsAt)) throw new Error('startsAt must be unix seconds');
      if (input.endsAt !== null && input.endsAt !== undefined && !Number.isInteger(input.endsAt)) throw new Error('endsAt must be unix seconds or null');
    }
    this.db.exec('BEGIN');
    try {
      this.db.exec('DELETE FROM map_score_factors');
      const insert = prepared(this.db, 'INSERT INTO map_score_factors (map_name, factor, starts_at, ends_at, ref) VALUES (?, ?, ?, ?, ?)');
      for (const input of inputs) insert.run(input.mapName, input.factor, input.startsAt, input.endsAt ?? null, input.ref ?? 0);
      this.db.exec('COMMIT');
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
    return this.all();
  }
}
