/**
 * Message-of-the-day storage. The original reads a static `motd` file from disk
 * (spaghetti/motd, see utils/environment.h's MOTD_FILE_NAME) and only rewrites it via the
 * web daemon's change_motd command (broadcasting _rs_motd_changed_packet to every connected
 * room when it changes). This port keeps the same
 * "web-admin-writable" model, now backed by the shared SQLite database's generic `settings`
 * key/value table (see db/database.ts) instead of a dedicated text file.
 */

import { prepared } from './statementCache';
import type { DatabaseSync } from 'node:sqlite';

const MOTD_KEY = 'motd';

export class MotdStore {
  constructor(private readonly db: DatabaseSync) {}

  get(): string {
    const row = prepared(this.db, 'SELECT value FROM server_settings WHERE key = ?').get(MOTD_KEY) as { value: string } | undefined;
    return row?.value ?? '';
  }

  set(text: string): void {
    prepared(this.db, 'INSERT INTO server_settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
      .run(MOTD_KEY, text);
  }
}
