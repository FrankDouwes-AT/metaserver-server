/**
 * Room directory storage. Was `config/rooms.lst`, a static file parsed once at userd startup and read a second time
 * by a separate `roomd` process to know what to bind and serve - this port has since dropped that file (and the
 * separate process) entirely: the `rooms` table here (see `db/database.ts`) is now the *only* source of truth for the
 * room directory, matching the same "flat file -> SQLite" deviation already made for players/orders/MOTD. A fresh
 * database seeds itself from `DEFAULT_ROOMS` below instead of reading a file; every room added after that - whether
 * at startup from a pre-existing database or via the web admin UI's "register a new room" form
 * (`webadmin/httpAdminServer.ts`) - is started live in-process by `rooms/LiveRoomManager.ts`. `RoomListEntry` has no
 * nested/list-shaped fields, so each row is just its fields as plain columns - no child tables needed here.
 */

import { prepared } from './statementCache';
import type { DatabaseSync } from 'node:sqlite';
import { DEMO_ROOM_IDS, isRankedRoom } from '../rooms/demoRooms';
import { DEFAULT_NEW_PLAYER_ROOMS, NEW_PLAYER_MAXIMUM_CASTE, NEW_PLAYER_MINIMUM_CASTE } from '../rooms/roomDefaults';
import { parseApplicationFlags } from '../rooms/roomsList';
import type { RoomListEntry, RoomRow } from '../types';

function rowToEntry(row: RoomRow): RoomListEntry {
  const entry: RoomListEntry = {
    roomId: row.id,
    applicationFlags: row.application_flags,
    ranked: !!row.ranked,
    countryCode: row.country_code,
    minimumCaste: row.minimum_caste,
    maximumCaste: row.maximum_caste,
    tournamentRoom: row.tournament_room,
    films: !!row.films,
  };
  // Left off rather than undefined when NULL, so an entry without a limit is the same shape
  // as one that never had the field.
  if (row.maximum_players !== null) entry.maximumPlayers = row.maximum_players;
  return entry;
}

function defaultRoom(roomId: number, applications: string, overrides: Partial<RoomListEntry> = {}): RoomListEntry {
  return { applicationFlags: parseApplicationFlags(applications), roomId, ranked: false, countryCode: 0, minimumCaste: -1, maximumCaste: 99, tournamentRoom: 0, films: false, ...overrides };
}

/** Seeds a brand-new database so a fresh install has a usable room directory without anyone having
 * to visit the web admin UI first (the four rooms `config/rooms.lst` used to ship, grown into one lobby
 * per game): three general Myth rooms (0-2, every Myth), one each for Myth 1 (3), Myth 2 (4) and Myth 3 (5),
 * a tournament room for every Myth (6, closed until a tournament is assigned), the two new-player rooms
 * (DEFAULT_NEW_PLAYER_ROOMS, Haven 11 and Sanctuary 12, every Myth, the new-player castes only), the two demo
 * rooms (rooms/demoRooms.ts, every Myth, for demo clients only). */
export const DEFAULT_ROOMS: RoomListEntry[] = [
  defaultRoom(0, 'MYTH'),
  defaultRoom(1, 'MYTH'),
  defaultRoom(2, 'MYTH'),
  defaultRoom(3, 'MYTH1'),
  defaultRoom(4, 'MYTH2'),
  defaultRoom(5, 'MYTH3'),
  defaultRoom(6, 'MYTH', { tournamentRoom: 1 }),
  ...DEFAULT_NEW_PLAYER_ROOMS.map((roomId) => defaultRoom(roomId, 'MYTH', { minimumCaste: NEW_PLAYER_MINIMUM_CASTE, maximumCaste: NEW_PLAYER_MAXIMUM_CASTE })),
  ...DEMO_ROOM_IDS.map((roomId) => defaultRoom(roomId, 'MYTH')),
];

export class RoomsStore {
  constructor(private readonly db: DatabaseSync) {}

  all(): RoomListEntry[] {
    const rows = prepared(this.db, 'SELECT * FROM rooms ORDER BY id').all() as unknown as RoomRow[];
    return rows.map(rowToEntry);
  }

  find(roomId: number): RoomListEntry | undefined {
    const row = prepared(this.db, 'SELECT * FROM rooms WHERE id = ?').get(roomId) as RoomRow | undefined;
    return row ? rowToEntry(row) : undefined;
  }

  /** Rejects a duplicate roomId, matching load_room_list()'s assumption that room ids are
   * unique. */
  add(entry: RoomListEntry): void {
    if (this.find(entry.roomId)) {
      throw new Error(`room id already exists: ${entry.roomId}`);
    }
    prepared(this.db,
        'INSERT INTO rooms (id, application_flags, ranked, country_code, minimum_caste, maximum_caste, tournament_room, maximum_players, films) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
      )
      .run(
        entry.roomId,
        entry.applicationFlags,
        isRankedRoom(entry) ? 1 : 0,
        entry.countryCode,
        entry.minimumCaste,
        entry.maximumCaste,
        entry.tournamentRoom,
        entry.maximumPlayers ?? null,
        entry.films ? 1 : 0,
      );
  }

  /** Removes a room's row; false if there's no such room. Its scored games keep their room_id.
   * Refused while a tournament that hasn't ended is assigned to it. */
  remove(roomId: number): boolean {
    return prepared(this.db, 'DELETE FROM rooms WHERE id = ?').run(roomId).changes > 0;
  }

  /** Makes a room a tournament room (1) or a normal one (0); false if there's no such room. */
  setTournamentRoom(roomId: number, tournamentRoom: number): boolean {
    return prepared(this.db, 'UPDATE rooms SET tournament_room = ? WHERE id = ?').run(tournamentRoom, roomId).changes > 0;
  }

  /** Turns a room's Films flag on or off; false if there's no such room. */
  setFilms(roomId: number, films: boolean): boolean {
    return prepared(this.db, 'UPDATE rooms SET films = ? WHERE id = ?').run(films ? 1 : 0, roomId).changes > 0;
  }

  /** Whether the room's `.mute` is on (RoomRow.muted); false for a room that doesn't exist. Kept
   * out of RoomListEntry because it's roomd's own runtime state, not part of the room list. */
  isMuted(roomId: number): boolean {
    const row = prepared(this.db, 'SELECT muted FROM rooms WHERE id = ?').get(roomId) as Pick<RoomRow, 'muted'> | undefined;
    return !!row?.muted;
  }

  /** Persists the room-wide mute; false if there's no such room. */
  setMuted(roomId: number, muted: boolean): boolean {
    return prepared(this.db, 'UPDATE rooms SET muted = ? WHERE id = ?').run(muted ? 1 : 0, roomId).changes > 0;
  }

  /** Seeds `entries` only while the table is still completely empty - run once, at
   * `DbContext` construction, so a pre-existing database is never overwritten. */
  seedIfEmpty(entries: RoomListEntry[]): void {
    const { count } = prepared(this.db, 'SELECT COUNT(*) AS count FROM rooms').get() as { count: number };
    if (count > 0) return;
    for (const entry of entries) this.add(entry);
  }
}
