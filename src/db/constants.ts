/**
 * Constants from users_new/bungie_net_player.h and users_new/bungie_net_order.h.
 */

/** The public site's sign-up needs at least this many characters in a login (the game client and admin are not held to it). */
export const MINIMUM_SIGN_UP_LOGIN_LENGTH = 3;
export const MAXIMUM_LOGIN_LENGTH = 15;
export const MAXIMUM_PASSWORD_LENGTH = 15;
export const MAXIMUM_PLAYER_NAME_LENGTH = 31;
export const MAXIMUM_DESCRIPTION_LENGTH = 431;
export const MAXIMUM_NUMBER_OF_GAME_TYPES = 16;
export const MAXIMUM_BUDDIES = 16;
export const NUMBER_OF_TRACKED_OPPONENTS = 10;

export const MAXIMUM_ORDER_NAME_LENGTH = 31;
export const MAXIMUM_ORDER_MOTTO_LENGTH = 511;
export const MAXIMUM_ORDER_URL_LENGTH = 127;
export const MAXIMUM_ORDER_CONTACT_EMAIL_LENGTH = 127;
/** A player's email (web only, no wire field): the same width as an order's contact email. */
export const MAXIMUM_EMAIL_LENGTH = 127;
/** Sentinel written into player_id-shaped fields to mean "unused"/"none". */
export const UNUSED_ORDER_ID = 0xffffffff;
/** bungie_net_player.h: join_order refuses a new member once an order has this many. */
export const MAXIMUM_ORDER_MEMBERS = 16;
/** Rolling window kept for get_first_player_in_order()-style roster pushes. */
export const STEFANS_MAXIMUM_ORDER_MEMBERS = 32;

// PLAYER_IS_* flags from bungie_net_player.h - stored as booleans on PlayerRecord in this
// port rather than a bitmask, but kept here as a comment for cross-reference:
//   PLAYER_IS_BUNGIE_EMPLOYEE (1<<0), PLAYER_ACCOUNT_IS_KIOSK (1<<1),
//   PLAYER_IS_ADMIN (1<<2), PLAYER_IS_BANNED (1<<3)

// users_new/main.c: MINIMUM_NUMBER_OF_PLAYERS_IN_ORDER / TIME_TO_EXPIRE_ORDER - idle_userd()
// expires orders that have dropped below 3 members for 10 days (db/orderExpiry.ts).
/** Toggles the order expiry sweep. The original never saves the
 * countdown, so in practice no order ever expires there: `false` matches it, `true` keeps
 * expiry as an addition. */
export const ORDER_EXPIRY_ENABLED = true;
export const MINIMUM_NUMBER_OF_PLAYERS_IN_ORDER = 3;
export const TIME_TO_EXPIRE_ORDER_SECONDS = 10 * 24 * 60 * 60;

// users_new/main.c:823: RERANK_PERIOD_IN_SECONDS - idle_userd() reranks every player and order
// (build_overall_ranking_data) once this long has passed since the last completed pass. The original's
// is two hours; this port reranks every 15 minutes, and the leaderboard and /rankings say so.
export const RERANK_PERIOD_SECONDS = 15 * 60;

/** A donation's donor name and message (db/donationStore.ts). */
export const MAXIMUM_DONOR_NAME_LENGTH = 100;
export const MAXIMUM_DONOR_MESSAGE_LENGTH = 500;
