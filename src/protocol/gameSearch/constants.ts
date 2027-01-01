/**
 * Constants for the game-search protocol (rooms <-> the game-search daemon), ported from
 * common/game_search_packets.h / game_search_new/*.c.
 */

/** DEFAULT_GAME_SEARCH_PORT from the original (7981 in demo builds - not distinguished here). */
export const DEFAULT_GAME_SEARCH_PORT = 7980;

/** MAXIMUM_GAME_SEARCH_RESPONSES - a query returns at most this many matches. */
export const MAXIMUM_GAME_SEARCH_RESPONSES = 5;
