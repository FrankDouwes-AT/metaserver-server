/**
 * room_names[] from room_new/remote_commands.c:88-122, indexed by room identifier. The
 * original's comment says these match the Myth client's own "internal metaserver strings"
 * list, right after "Prefer No Enemy Visibility". The original's table stops at id 29; ids
 * 30-85 are this port's own (see below).
 */
export const ROOM_NAMES: readonly string[] = [
  'Ash',
  'Bagrada',
  'Brayle',
  'Forest Heart',
  "Gonen's Bridge",
  'Llancarfan',
  'Meander',
  'Muirthemne',
  'Scales',
  'Shiver',
  'Sons of Myrgard',
  'Haven',
  'Sanctuary',
  'The Twelve Duns',
  'Soulblighter',
  'The Barrier',
  'The Blind Steppes',
  'The Deceiver',
  'Drowned Kingdom',
  'The Forge',
  'The Great Library',
  'The Summoner',
  'The Tain',
  'The Watcher',
  'Vigilance',
  'Willow Creek',
  'Tandem',
  'Legends',
  'The Comet',
  'The Cloudspine',
  // Ids 30-54: named after the flag on each banner in the retail `internal room graphics`, matching
  // rooms/countries.ts ROOM_FLAGS - NOT the client string list's own names for these slots ("England 1-4",
  // "Frankreich 1", ... from id 33 on), which disagree with the art; edit those strings to match. Ids 55 and 56 are
  // the demo rooms (rooms/demoRooms.ts) and repeat the names of 25 and 26, so show a room by name alone only via
  // roomLabel(). 57-85 carry no flag, so `unused`.
  'Argentina',
  'Brazil 1',
  'Brazil 2',
  'UK',
  'Australia',
  'South Africa',
  'Italy',
  'Spain',
  'New Zealand',
  'France 1',
  'France 2',
  'France 3',
  'France 4',
  'Germany 1',
  'Germany 2',
  'Germany 3',
  'Germany 4',
  'Japan 1',
  'Japan 2',
  'Japan 3',
  'Taiwan 1',
  'Taiwan 2',
  'Korea 1',
  'Korea 2',
  'Russia',
  'Willow Creek',
  'Tandem',
  'unused',
  'unused',
  'unused',
  'unused',
  'unused',
  'unused',
  'unused',
  'unused',
  'unused',
  'unused',
  'unused',
  'unused',
  'unused',
  'unused',
  'unused',
  'unused',
  'unused',
  'unused',
  'unused',
  'unused',
  'unused',
  'unused',
  'unused',
  'unused',
  'unused',
  'unused',
  'unused',
  'unused',
  'unused',
];

/** Room ids 0-64 each have their own graphic in the client's `inrg` collection (5 frames x 13
 * views); 65 and up wrap onto 0 and up, so the web admin only
 * offers ids below this. */
export const DISTINCT_ROOM_GRAPHICS = 65;

/** The room's name from ROOM_NAMES. The original indexes the table without a bounds check;
 * this port falls back to the numeric id for a room past the end of it. */
export function roomName(roomId: number): string {
  return ROOM_NAMES[roomId] ?? String(roomId);
}

/** The notice a player gets on entering the room: "Welcome to <name>." Empty (so nothing is
 * sent) for a room past the table or one of its `unused` slots, which have no real name. */
export function roomWelcome(roomId: number): string {
  const name = ROOM_NAMES[roomId];
  return name === undefined || name === 'unused' ? '' : `Welcome to ${name}.`;
}

/** How the web admin and logs show a room: its ROOM_NAMES name with the id, e.g. "Ash (0)",
 * or just the id for a room past the end of the table. Names are derived from the id,
 * never stored: the Myth client names a room from its own copy of this table, so a stored or
 * edited name could only disagree with what players see. */
export function roomLabel(roomId: number): string {
  const name = ROOM_NAMES[roomId];
  return name === undefined ? String(roomId) : `${name} (${roomId})`;
}
