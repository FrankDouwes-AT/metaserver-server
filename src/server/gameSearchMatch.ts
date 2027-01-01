/**
 * The game-search daemon's query matcher - game_search_new/games_list.c's
 * games_list_search_for_first_match/_next_match. Pure: GameSearchServer.ts owns the index and
 * the MAXIMUM_GAME_SEARCH_RESPONSES cap, this only decides whether one game matches one query.
 *
 *
 * DEVIATIONS from the original, all deliberate:
 * - Name/map matching is a case-insensitive substring match for every candidate. The
 *   original is inconsistent with itself: the FIRST match uses strstr() (case-sensitive
 *   substring), every later one uses strcasecmp()/strcmp() (whole-string equality) - so a
 *   partial name returned at most one result. This port applies one rule throughout.
 * - Stored names are truncated to NETWORK_GAME_NAME_LENGTH/NETWORK_MAP_NAME_LENGTH, like the
 *   original's fixed buffers, but query strings aren't (the original strcpy()s them into
 *   those same buffers unchecked, a buffer overflow rather than a behavior worth keeping).
 * - `gameType` is never filtered on, matching the original, which has no game_type check at
 *   all (and whose build_gs_query_packet writes game_scoring into that slot anyway). The Myth
 *   II "game type" players pick from is `gameScoring` - see GameDescription.scoring.
 */

import {
  GAME_OPTION_ALLOW_ALLIANCES,
  GAME_OPTION_ALLOW_MULTIPLAYER_TEAMS,
  GAME_OPTION_ALLOW_OVERHEAD_MAP,
  GAME_OPTION_ALLOW_UNIT_TRADING,
  GAME_OPTION_ALLOW_VETERANS,
  NETWORK_GAME_NAME_LENGTH,
  NETWORK_MAP_NAME_LENGTH,
  NONE_SHORT,
} from '../protocol/constants';
import { GsTriState } from '../types';
import type { GameDescription, GsQueryData } from '../types';

export function matchesGameSearchQuery(description: GameDescription, ranked: boolean, query: GsQueryData): boolean {
  if (!containsIgnoringCase(description.gameName.slice(0, NETWORK_GAME_NAME_LENGTH), query.gameName)) return false;
  if (!containsIgnoringCase(description.mapName.slice(0, NETWORK_MAP_NAME_LENGTH), query.mapName)) return false;
  if (query.gameScoring !== NONE_SHORT && query.gameScoring !== description.scoring) return false;

  const flags = description.optionFlags;
  return (
    triStateAllows(query.unitTrading, (flags & GAME_OPTION_ALLOW_UNIT_TRADING) !== 0) &&
    triStateAllows(query.veterans, (flags & GAME_OPTION_ALLOW_VETERANS) !== 0) &&
    triStateAllows(query.teams, (flags & GAME_OPTION_ALLOW_MULTIPLAYER_TEAMS) !== 0) &&
    triStateAllows(query.alliances, (flags & GAME_OPTION_ALLOW_ALLIANCES) !== 0) &&
    triStateAllows(query.enemyVisibility, (flags & GAME_OPTION_ALLOW_OVERHEAD_MAP) !== 0) &&
    triStateAllows(query.ranked, ranked)
  );
}

/** An empty needle always matches - the original only filters when query->game_name[0]. */
function containsIgnoringCase(haystack: string, needle: string): boolean {
  return needle === '' || haystack.toLowerCase().includes(needle.toLowerCase());
}

/** Required rejects a game without the option, Despised one with it; anything else
 * (DontCare, or an out-of-range value from a client) accepts both - games_list.c tests for
 * exactly those two values and nothing more. */
function triStateAllows(filter: GsTriState, enabled: boolean): boolean {
  if (filter === GsTriState.Required) return enabled;
  if (filter === GsTriState.Despised) return !enabled;
  return true;
}
