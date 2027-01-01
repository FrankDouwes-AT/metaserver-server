/**
 * Per-game minimum client version (version_control_packet.applicationVersion), kept in the
 * shared `settings` table under `minimum_version.<GAME>`. The database is authoritative: the
 * MINIMUM_VERSION_<GAME> env vars only seed a game that has no row yet.
 */

import { prepared } from './statementCache';
import type { DatabaseSync } from 'node:sqlite';
import type { GameName, MinimumApplicationVersions } from '../types';
import { GAME_NAMES } from '../protocol/constants';

const keyFor = (game: GameName): string => `minimum_version.${game}`;

export class MinimumVersionStore {
  constructor(private readonly db: DatabaseSync) {}

  /** Every game's minimum; 0 (no minimum) for a game that was never set. */
  get(): MinimumApplicationVersions {
    const minimums = { MYTH1: 0, MYTH2: 0, MYTH3: 0 };
    const select = prepared(this.db, 'SELECT value FROM server_settings WHERE key = ?');
    for (const game of GAME_NAMES) {
      const row = select.get(keyFor(game)) as { value: string } | undefined;
      if (row) minimums[game] = Number(row.value);
    }
    return minimums;
  }

  set(game: GameName, value: number): void {
    prepared(this.db, 'INSERT INTO server_settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
      .run(keyFor(game), String(value));
  }

  /** Writes each given game's value only if that game has no row yet. */
  seed(minimums: Partial<MinimumApplicationVersions>): void {
    const insert = prepared(this.db, 'INSERT OR IGNORE INTO server_settings (key, value) VALUES (?, ?)');
    for (const game of GAME_NAMES) {
      const value = minimums[game];
      if (value !== undefined) insert.run(keyFor(game), String(value));
    }
  }
}
