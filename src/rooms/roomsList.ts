/**
 * `parseRoomsList` below is ported from common/room_list_file.c's load_room_list - the original, file-backed
 * `rooms.lst` format (see the original server's HowTo.txt Section III and), one room per line:
 *
 *   <app names, |-separated> <room id> <ranked> <country code> <min caste> <max caste> <tournament>
 *
 * e.g. "MYTH1|MYTH2 1 0 0 -1 99 0"
 *
 * This port no longer reads rooms.lst itself - db/roomsStore.ts's `rooms` table is the sole
 * source of truth for the room directory - but the compact
 * text format is still handy for building a batch of `RoomListEntry`s by hand (test fixtures
 * in particular - see test/helpers/testHarness.ts's `DEFAULT_ROOMS_LST`), so the parser is
 * kept as a pure string -> RoomListEntry[] function with no filesystem access.
 */

import { ROOM_APPLICATION_FLAGS_BY_NAME } from '../protocol/constants';
import type { RoomListEntry } from '../types';

export function parseApplicationFlags(names: string): number {
  return names
    .split('|')
    .map((name) => ROOM_APPLICATION_FLAGS_BY_NAME[name.toUpperCase()] ?? 0)
    .reduce((flags, flag) => flags | flag, 0);
}

/** Inverse of parseApplicationFlags() - renders a flags bitmask back to "MYTH1|MYTH2" form
 * for display in the web admin UI. MYTH is just MYTH1|MYTH2|MYTH3 (ROOM_APPLICATION_FLAGS_BY_NAME),
 * so it's always shown spelled out as those three. */
export function formatApplicationFlags(flags: number): string {
  const names = Object.entries(ROOM_APPLICATION_FLAGS_BY_NAME)
    .filter(([name, bit]) => name !== 'MYTH' && (flags & bit) !== 0)
    .map(([name]) => name);
  return names.join('|') || 'none';
}

export function parseRoomsList(text: string): RoomListEntry[] {
  const entries: RoomListEntry[] = [];

  for (const rawLine of text.split('\n')) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;

    const fields = line.split(/\s+/);
    if (fields.length !== 7) {
      throw new Error(`malformed rooms.lst line (expected 7 fields, got ${fields.length}): ${line}`);
    }
    const [appNames, roomId, ranked, countryCode, minimumCaste, maximumCaste, tournamentRoom] = fields as [
      string,
      string,
      string,
      string,
      string,
      string,
      string,
    ];

    entries.push({
      applicationFlags: parseApplicationFlags(appNames),
      roomId: Number(roomId),
      ranked: Number(ranked) !== 0,
      countryCode: Number(countryCode),
      minimumCaste: Number(minimumCaste),
      maximumCaste: Number(maximumCaste),
      tournamentRoom: Number(tournamentRoom),
      films: false, // not a rooms.lst field; set per room in the web admin
    });
  }

  return entries;
}
