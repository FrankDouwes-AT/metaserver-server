/** login_data.country_code values; bungie.net used them to place a player in a suitable room.
 * 0-4 are the five the client's own `in#1` string list documents ("0=USA, 1=UK, 2=Japan,
 * 3=Germany, 4=France"); the client takes any number from that list
 * (`atoi`). 5-15 are this port's own, for the other countries whose flag is on the client's room
 * art (ROOM_FLAGS): not from the original, and a client only sends one if its localisation tag
 * is edited to. 10 (Middle East) is named in the client's strings but has no flag art, so no room
 * uses it. 0 is USA for a player but "no restriction"
 * for a room (rooms/availability.ts), so it's labelled "Any". */
export const COUNTRY_CODE_NAMES: Record<number, string> = {
  0: 'Any',
  1: 'UK',
  2: 'Japan',
  3: 'Germany',
  4: 'France',
  5: 'Argentina',
  6: 'Brazil',
  7: 'Italy',
  8: 'Spain',
  9: 'South Africa',
  10: 'Middle East',
  11: 'Australia',
  12: 'Taiwan',
  13: 'Korea',
  14: 'Russia',
  15: 'New Zealand',
};

/** The flag drawn on each regional room's banner in the retail `internal room graphics` (decoded
 * from the German and Europe discs): [first id, last id, country code].
 * The 1.0 art, not the string list's names, which don't line up with it from 33 on (room 34's name is
 * "England 2" but its banner shows Australia). Ids 55-64 and everything else carry no flag. */
const ROOM_FLAGS: readonly (readonly [number, number, number])[] = [
  [30, 30, 5], // Argentina
  [31, 32, 6], // Brazil
  [33, 33, 1], // UK
  [34, 34, 11], // Australia
  [35, 35, 9], // South Africa
  [36, 36, 7], // Italy
  [37, 37, 8], // Spain
  [38, 38, 15], // New Zealand
  [39, 42, 4], // France
  [43, 46, 3], // Germany
  [47, 49, 2], // Japan
  [50, 51, 12], // Taiwan
  [52, 53, 13], // Korea
  [54, 54, 14], // Russia
];

/** The country a room is for, from its id: the flag on its banner (ROOM_FLAGS); every other id
 * (the original 30 named rooms, the unflagged ones, anything past the table) is 0, open to everyone. */
export function roomCountryCode(roomId: number): number {
  return ROOM_FLAGS.find(([first, last]) => roomId >= first && roomId <= last)?.[2] ?? 0;
}

/** A room's countryCode 0 means "no restriction" (rooms/availability.ts), so USA (0 for a
 * player) can't be a room's country. */
export function roomCountryNotice(countryCode: number): string {
  if (countryCode === 0) return '';
  return `This room is only for players from ${COUNTRY_CODE_NAMES[countryCode] ?? `country code ${countryCode}`}.`;
}
