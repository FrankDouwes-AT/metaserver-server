/**
 * Room rosters: a generic way for an outside owner (the web's tournaments) to restrict a room to a list of players and have
 * its games judged against it. A room with a roster admits only its players (staff bypass this in rooms/availability.ts); a
 * game there scores on the tournament bucket, and only if checkRosterGame() accepts it. A tournament-flagged room without
 * a roster admits nobody. Written through the API (PUT/DELETE /api/v1/rooms/:id/roster).
 */

import { prepared } from './statementCache';
import { withTransaction } from './database';
import type { DatabaseSync } from 'node:sqlite';
import type { RoomRoster, RoomRosterEntry, RoomRosterMode } from '../types';

export class RoomRosterStore {
  constructor(private readonly db: DatabaseSync) {}

  /** The room's roster, or undefined when it has none. */
  find(roomId: number): RoomRoster | undefined {
    const head = prepared(this.db, 'SELECT mode, ref, scored FROM room_rosters WHERE room_id = ?').get(roomId) as { mode: RoomRosterMode; ref: number; scored: number } | undefined;
    if (!head) return undefined;
    const rows = prepared(this.db, 'SELECT player_id, entrant_id FROM room_roster_players WHERE room_id = ? ORDER BY entrant_id, player_id').all(roomId) as unknown as Array<{ player_id: number; entrant_id: number | null }>;
    return { roomId, mode: head.mode, ref: head.ref, scored: head.scored !== 0, players: rows.map((row): RoomRosterEntry => ({ playerId: row.player_id, entrantId: row.entrant_id })) };
  }

  /** Every room with a roster. */
  all(): RoomRoster[] {
    const rooms = prepared(this.db, 'SELECT room_id FROM room_rosters ORDER BY room_id').all() as unknown as Array<{ room_id: number }>;
    return rooms.map((row) => this.find(row.room_id)!);
  }

  /** Replaces the room's roster. */
  set(roomId: number, mode: RoomRosterMode, ref: number, players: readonly RoomRosterEntry[], scored = true): void {
    withTransaction(this.db, () => {
      prepared(this.db, 'INSERT INTO room_rosters (room_id, mode, ref, scored) VALUES (?, ?, ?, ?) ON CONFLICT(room_id) DO UPDATE SET mode = excluded.mode, ref = excluded.ref, scored = excluded.scored').run(roomId, mode, ref, scored ? 1 : 0);
      prepared(this.db, 'DELETE FROM room_roster_players WHERE room_id = ?').run(roomId);
      const insert = prepared(this.db, 'INSERT OR REPLACE INTO room_roster_players (room_id, player_id, entrant_id) VALUES (?, ?, ?)');
      for (const entry of players) insert.run(roomId, entry.playerId, entry.entrantId);
    });
  }

  /** False if the room had none. */
  remove(roomId: number): boolean {
    return withTransaction(this.db, () => {
      prepared(this.db, 'DELETE FROM room_roster_players WHERE room_id = ?').run(roomId);
      return Number(prepared(this.db, 'DELETE FROM room_rosters WHERE room_id = ?').run(roomId).changes) > 0;
    });
  }

  /** The players a room admits at once (the room-list broadcast asks once per room). */
  eligiblePlayersOfRoom(roomId: number): Set<number> {
    const rows = prepared(this.db, 'SELECT player_id FROM room_roster_players WHERE room_id = ?').all(roomId) as unknown as Array<{ player_id: number }>;
    return new Set(rows.map((row) => row.player_id));
  }

  canEnterRoom(playerId: number | undefined, roomId: number): boolean {
    return playerId !== undefined && this.eligiblePlayersOfRoom(roomId).has(playerId);
  }
}
