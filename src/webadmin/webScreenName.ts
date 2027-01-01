/** The name a site member shows with in a room (D4a): `<name> (web)`, so game players can tell who is on the site. */

import { MAXIMUM_PLAYER_NAME_LENGTH } from '../db/constants';

export const WEB_NAME_SUFFIX = ' (web)';

/** The name cut so the suffix still fits in MAXIMUM_PLAYER_NAME_LENGTH (a 31-character name becomes its first 25). */
export function webScreenName(name: string): string {
  return name.slice(0, MAXIMUM_PLAYER_NAME_LENGTH - WEB_NAME_SUFFIX.length) + WEB_NAME_SUFFIX;
}
