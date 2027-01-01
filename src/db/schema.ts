/**
 * The server's own tables (players, orders, rooms, scored games, score history, server settings, room rosters, map score
 * factors). The web repo owns every other table in the shared database and neither side touches the other's.
 * `npm run db:setup` (scripts/dbSetup.ts) and openDatabase() both run setupServerSchema().
 * Versioning: `schema_versions(owner, version)`, one row per owner, instead of the single PRAGMA user_version.
 */

import type { DatabaseSync } from 'node:sqlite';
import { GAME_NAMES } from '../protocol/constants';
import { progressColumnsDdl, scoreColumnsDdl } from './scoreColumns';

export const SERVER_SCHEMA_OWNER = 'server';
/** Bump when a migration is appended to MIGRATIONS. */
const SCORE_COLUMNS = scoreColumnsDdl('').join(',\n    ');
const GAME_CHECK = GAME_NAMES.map((game) => `'${game}'`).join(', ');
const PROGRESS_COLUMNS = progressColumnsDdl().join(',\n    ');

/** Score history: a revision per changed bucket per event, and a daily rank snapshot. */
function scoreHistoryDdl(owner: 'player' | 'order', ownerTable: string): string {
  const ownerColumn = `${owner}_id`;
  return `
  CREATE TABLE IF NOT EXISTS ${owner}_score_revisions (
    id         INTEGER PRIMARY KEY,
    ${ownerColumn} INTEGER NOT NULL REFERENCES ${ownerTable}(id),
    game       TEXT NOT NULL CHECK (game IN (${GAME_CHECK})),
    bucket     INTEGER NOT NULL CHECK (bucket BETWEEN -3 AND 15),
    at         INTEGER NOT NULL,
    cause      TEXT NOT NULL CHECK (cause IN ('game', 'reset', 'reset_game_type', 'other')),
    game_id    INTEGER REFERENCES scored_games(id),
    actor      TEXT,
    ${PROGRESS_COLUMNS}
  );
  CREATE INDEX IF NOT EXISTS ${owner}_score_revisions_owner ON ${owner}_score_revisions(${ownerColumn}, game, bucket, at);
  CREATE INDEX IF NOT EXISTS ${owner}_score_revisions_recent ON ${owner}_score_revisions(game, bucket, at);

  CREATE TABLE IF NOT EXISTS ${owner}_rank_snapshots (
    ${ownerColumn}   INTEGER NOT NULL,
    game           TEXT NOT NULL,
    bucket         INTEGER NOT NULL,
    day            INTEGER NOT NULL,
    points         INTEGER NOT NULL,
    games_played   INTEGER NOT NULL,
    numerical_rank INTEGER NOT NULL,${owner === 'player' ? '\n    caste          INTEGER NOT NULL,' : ''}
    population     INTEGER NOT NULL,
    PRIMARY KEY (${ownerColumn}, game, bucket, day)
  ) WITHOUT ROWID;
  CREATE INDEX IF NOT EXISTS ${owner}_rank_snapshots_board ON ${owner}_rank_snapshots(game, bucket, day);
`;
}


const SCHEMA = `
  CREATE TABLE IF NOT EXISTS schema_versions (
    owner   TEXT PRIMARY KEY,
    version INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS players (
    id                       INTEGER PRIMARY KEY,
    login                    TEXT NOT NULL UNIQUE,
    password                 TEXT NOT NULL,
    name                     TEXT NOT NULL,
    is_bungie_employee       INTEGER NOT NULL DEFAULT 0,
    is_account_kiosk         INTEGER NOT NULL DEFAULT 0,
    is_admin                 INTEGER NOT NULL DEFAULT 0,
    is_banned                INTEGER NOT NULL DEFAULT 0,
    last_login_ip_address    INTEGER NOT NULL DEFAULT 0,
    last_login_time          INTEGER NOT NULL DEFAULT 0,
    last_game_time           INTEGER NOT NULL DEFAULT 0,
    last_ranked_game_time    INTEGER NOT NULL DEFAULT 0,
    room_id                  INTEGER NOT NULL DEFAULT 0,
    order_index              INTEGER NOT NULL DEFAULT 0,
    icon_index               INTEGER NOT NULL DEFAULT 0,
    team_name                TEXT NOT NULL DEFAULT '',
    primary_color_red        INTEGER NOT NULL DEFAULT 0,
    primary_color_green      INTEGER NOT NULL DEFAULT 0,
    primary_color_blue       INTEGER NOT NULL DEFAULT 0,
    primary_color_flags      INTEGER NOT NULL DEFAULT 0,
    secondary_color_red      INTEGER NOT NULL DEFAULT 0,
    secondary_color_green    INTEGER NOT NULL DEFAULT 0,
    secondary_color_blue     INTEGER NOT NULL DEFAULT 0,
    secondary_color_flags    INTEGER NOT NULL DEFAULT 0,
    city                     TEXT NOT NULL DEFAULT '',
    state                    TEXT NOT NULL DEFAULT '',
    country                  TEXT NOT NULL DEFAULT '',
    quote                    TEXT NOT NULL DEFAULT '',
    banned_time              INTEGER NOT NULL DEFAULT 0,
    ban_duration             INTEGER NOT NULL DEFAULT 0,
    times_banned             INTEGER NOT NULL DEFAULT 0,
    country_code             INTEGER NOT NULL DEFAULT 0,
    game_type_flags          INTEGER NOT NULL DEFAULT 0,
    build_version            INTEGER NOT NULL DEFAULT 0
  );
  -- Order members (membersOfOrder, the order expiry sweep) and the room link's crash backstop
  -- (idsInRoom). Only these two: every players update rewrites all columns, so each index costs on every save.
  CREATE INDEX IF NOT EXISTS players_order_index ON players(order_index);
  CREATE INDEX IF NOT EXISTS players_room_id ON players(room_id);

  -- buddies: BuddyEntry[] - a self-referential many-to-many relation (each entry is a
  -- player-to-player edge with its own status, not just a value list), so unlike order
  -- membership (derived from players.order_index) this can't be a scalar column. Insertion
  -- order is preserved via the surrogate 'id', not a separate position column.
  CREATE TABLE IF NOT EXISTS player_buddies (
    id        INTEGER PRIMARY KEY AUTOINCREMENT,
    player_id INTEGER NOT NULL REFERENCES players(id),
    buddy_id  INTEGER NOT NULL,
    status    INTEGER NOT NULL,
    UNIQUE (player_id, buddy_id)
  );
  CREATE INDEX IF NOT EXISTS player_buddies_player ON player_buddies(player_id);

  -- lastOpponents: number[10] ring buffer - slot position is semantically meaningful (it's
  -- a ring buffer), so it's an explicit column rather than relying on insertion order.
  CREATE TABLE IF NOT EXISTS player_last_opponents (
    player_id   INTEGER NOT NULL REFERENCES players(id),
    slot        INTEGER NOT NULL CHECK (slot >= 0 AND slot < 10),
    opponent_id INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (player_id, slot)
  );

  -- The score sets (ScoreSet, db/scoreSetRows.ts): one row per player, game and bucket, -3 =
  -- the tournament score, -2 = the unranked score, -1 = the ranked total, 0..15 = that game type's ranked bucket. A set is
  -- all 19 rows of one (player, game); a player has one for each game they logged in with.
  CREATE TABLE IF NOT EXISTS player_scores (
    player_id INTEGER NOT NULL REFERENCES players(id),
    game      TEXT NOT NULL CHECK (game IN (${GAME_CHECK})),
    bucket    INTEGER NOT NULL CHECK (bucket BETWEEN -3 AND 15),
    ${SCORE_COLUMNS},
    PRIMARY KEY (player_id, game, bucket)
  );

  CREATE TABLE IF NOT EXISTS orders (
    id                                INTEGER PRIMARY KEY,
    name                              TEXT NOT NULL,
    deleted                           INTEGER NOT NULL DEFAULT 0,
    founding_date                     INTEGER NOT NULL,
    maintenance_password              TEXT NOT NULL,
    member_password                   TEXT NOT NULL,
    url                               TEXT NOT NULL DEFAULT '',
    contact_email                     TEXT NOT NULL DEFAULT '',
    motto                             TEXT NOT NULL DEFAULT '',
    initial_date_below_three_members  INTEGER NOT NULL DEFAULT 0,
    color                             TEXT NOT NULL DEFAULT '',
    founder_id                        INTEGER NOT NULL DEFAULT 0
  );
  -- Case-insensitive uniqueness among non-deleted orders, without a redundant lowercase
  -- column - 'name' keeps the original casing create() was called with.
  CREATE UNIQUE INDEX IF NOT EXISTS orders_active_name ON orders(lower(name)) WHERE deleted = 0;

  -- Same as player_scores; an order has all four games' sets.
  CREATE TABLE IF NOT EXISTS order_scores (
    order_id INTEGER NOT NULL REFERENCES orders(id),
    game     TEXT NOT NULL CHECK (game IN (${GAME_CHECK})),
    bucket   INTEGER NOT NULL CHECK (bucket BETWEEN -3 AND 15),
    ${SCORE_COLUMNS},
    PRIMARY KEY (order_id, game, bucket)
  );

  CREATE TABLE IF NOT EXISTS server_settings (
    key   TEXT PRIMARY KEY,
    value TEXT NOT NULL
  );

  -- RoomListEntry has no nested data, so this is a straight blob-to-columns change.
  CREATE TABLE IF NOT EXISTS rooms (
    id                INTEGER PRIMARY KEY,
    application_flags INTEGER NOT NULL,
    ranked            INTEGER NOT NULL DEFAULT 0,
    country_code      INTEGER NOT NULL DEFAULT 0,
    minimum_caste     INTEGER NOT NULL DEFAULT -1,
    maximum_caste     INTEGER NOT NULL DEFAULT 99,
    tournament_room   INTEGER NOT NULL DEFAULT 0,
    -- NULL = the global MAXIMUM_PLAYERS_PER_ROOM.
    maximum_players   INTEGER,
    -- Not in the original: a Films room.
    films             INTEGER NOT NULL DEFAULT 0,
    -- Not in the original: the room-wide mute (.mute).
    muted             INTEGER NOT NULL DEFAULT 0
  );

  -- A room with a roster admits only its players and scores on the tournament bucket by the roster's rules. mode: 'solo'
  -- = every entrant one player, 'teams' = every entrant a whole in-game team. ref is the owner's opaque id (the web's
  -- tournament id), stored on the scored games. Written through the API (PUT /api/v1/rooms/:id/roster).
  CREATE TABLE IF NOT EXISTS room_rosters (
    room_id INTEGER PRIMARY KEY,
    mode    TEXT NOT NULL CHECK (mode IN ('solo', 'teams')),
    ref     INTEGER NOT NULL DEFAULT 0,
    -- 0 = the room admits the roster's players but its games are not scored or stored (practice before the event starts).
    scored  INTEGER NOT NULL DEFAULT 1
  );
  CREATE TABLE IF NOT EXISTS room_roster_players (
    room_id    INTEGER NOT NULL,
    player_id  INTEGER NOT NULL,
    -- NULL = admitted to the room but not on the scoring roster (the organiser): a game they play is judged as an outsider's.
    entrant_id INTEGER,
    PRIMARY KEY (room_id, player_id)
  ) WITHOUT ROWID;

  -- What ranked games on a map score times, while the window is open (ends_at NULL = until removed). map_name is the
  -- host's map name, matched exactly. ref is the owner's opaque id, stored on the scored games.
  CREATE TABLE IF NOT EXISTS map_score_factors (
    id        INTEGER PRIMARY KEY AUTOINCREMENT,
    map_name  TEXT NOT NULL,
    factor    REAL NOT NULL CHECK (factor >= 1),
    starts_at INTEGER NOT NULL,
    ends_at   INTEGER,
    ref       INTEGER NOT NULL DEFAULT 0
  );

  -- Elo-style scoring's history (db/scoredGameStore.ts):
  -- one scored_games row per agreed game, the two agreeing reports' raw standings, and every
  -- player's points change per bucket. A game that didn't end normally has reports but no
  -- results.
  CREATE TABLE IF NOT EXISTS scored_games (
    id                 INTEGER PRIMARY KEY AUTOINCREMENT,
    scored_at          INTEGER NOT NULL,
    room_id            INTEGER NOT NULL,
    classification     INTEGER NOT NULL,
    -- The score set the game counted in.
    game               TEXT NOT NULL DEFAULT 'MYTH2',
    game_type          INTEGER NOT NULL,
    game_ended_code    INTEGER NOT NULL,
    version            INTEGER NOT NULL,
    time_limit         INTEGER NOT NULL,
    time_elapsed       INTEGER NOT NULL,
    number_of_players  INTEGER NOT NULL,
    number_of_teams    INTEGER NOT NULL,
    total_divisor      REAL NOT NULL,
    -- NULL when game_type isn't a valid game type (no game-type bucket was scored).
    game_type_divisor  REAL,
    -- What scoring decided (ScoredGameOutcome: scored, ended_abnormally, too_short, too_few_players,
    -- no_contest), recorded when the game was scored so a later rule change can't
    -- misreport it. Every stored game has been scored already: storing and scoring happen in
    -- one transaction.
    outcome            TEXT,
    -- The game's map, the host's game name and the saved film's file (rs_score_game's trailing strings); '' when
    -- unknown (a game stored before the columns, or an old-build room).
    map_name           TEXT NOT NULL DEFAULT '',
    game_name          TEXT NOT NULL DEFAULT '',
    film_file          TEXT NOT NULL DEFAULT '',
    -- The room roster's ref the game was played under (the web's tournament id; NULL for every other game), and why a
    -- roster game was discarded (outcome 'discarded').
    tournament_id      INTEGER,
    discard_reason     TEXT,
    discard_player_id  INTEGER,
    -- The map score factor's ref (the web's featured map id) the game scored under; NULL when none applied.
    featured_map_id    INTEGER
  );
  CREATE INDEX IF NOT EXISTS scored_games_scored_at ON scored_games(scored_at);

  CREATE TABLE IF NOT EXISTS scored_game_reports (
    game_id      INTEGER NOT NULL REFERENCES scored_games(id),
    reporter_id  INTEGER NOT NULL,
    -- This report's own actual_time_elapsed; scored_games.time_elapsed is the shorter of
    -- the two, which the minimum game length is checked against.
    time_elapsed INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (game_id, reporter_id)
  );

  CREATE TABLE IF NOT EXISTS scored_game_report_teams (
    game_id              INTEGER NOT NULL REFERENCES scored_games(id),
    reporter_id          INTEGER NOT NULL,
    team_index           INTEGER NOT NULL,
    place                INTEGER NOT NULL,
    captain_player_index INTEGER NOT NULL,
    valid                INTEGER NOT NULL,
    eliminated           INTEGER NOT NULL,
    time_of_elimination  INTEGER NOT NULL,
    PRIMARY KEY (game_id, reporter_id, team_index)
  );

  CREATE TABLE IF NOT EXISTS scored_game_report_players (
    game_id       INTEGER NOT NULL REFERENCES scored_games(id),
    reporter_id   INTEGER NOT NULL,
    slot          INTEGER NOT NULL,
    player_id     INTEGER NOT NULL,
    team_index    INTEGER NOT NULL,
    finished      INTEGER NOT NULL,
    time_played   INTEGER NOT NULL,
    units_killed  INTEGER NOT NULL,
    units_lost    INTEGER NOT NULL,
    points_killed INTEGER NOT NULL,
    points_lost   INTEGER NOT NULL,
    PRIMARY KEY (game_id, reporter_id, slot)
  );

  -- bucket: -1 = rankedScore (the total), 0..15 = that game type's bucket.
  CREATE TABLE IF NOT EXISTS scored_game_results (
    game_id        INTEGER NOT NULL REFERENCES scored_games(id),
    player_id      INTEGER NOT NULL,
    bucket         INTEGER NOT NULL CHECK (bucket >= -3 AND bucket < 16),
    team_index     INTEGER NOT NULL,
    won            INTEGER NOT NULL,
    last_place     INTEGER NOT NULL,
    leaver         INTEGER NOT NULL,
    rating         REAL NOT NULL DEFAULT 0,
    provisional    INTEGER NOT NULL DEFAULT 0,
    team_size      INTEGER NOT NULL,
    team_rating    REAL NOT NULL,
    opponent_teams INTEGER NOT NULL DEFAULT 0,
    opponent_size  REAL NOT NULL DEFAULT 0,
    opponent_rating REAL NOT NULL DEFAULT 0,
    expected       REAL NOT NULL,
    rank_part      REAL NOT NULL,
    damage_part    REAL NOT NULL,
    repeat_factor  REAL NOT NULL,
    map_factor     REAL NOT NULL DEFAULT 1,
    points_before  INTEGER NOT NULL,
    raw_change     INTEGER NOT NULL DEFAULT 0,
    change         INTEGER NOT NULL,
    points_after   INTEGER NOT NULL,
    PRIMARY KEY (game_id, player_id, bucket)
  );
  CREATE INDEX IF NOT EXISTS scored_game_results_player ON scored_game_results(player_id, game_id);
${scoreHistoryDdl('player', 'players')}
${scoreHistoryDdl('order', 'orders')}
`;


const MIGRATIONS: ((db: DatabaseSync) => void)[] = [];

/** Creates the server's tables and applies its migrations. Idempotent; safe next to the web's own setup. */
export function setupServerSchema(db: DatabaseSync): void {
  db.exec(SCHEMA);
  const row = db.prepare('SELECT version FROM schema_versions WHERE owner = ?').get(SERVER_SCHEMA_OWNER) as { version: number } | undefined;
  const version = row?.version ?? 0;
  if (!row) db.prepare('INSERT INTO schema_versions (owner, version) VALUES (?, 0)').run(SERVER_SCHEMA_OWNER);
  for (let next = version; next < MIGRATIONS.length; next++) {
    db.exec('BEGIN');
    try {
      MIGRATIONS[next]!(db);
      db.prepare('UPDATE schema_versions SET version = ? WHERE owner = ?').run(next + 1, SERVER_SCHEMA_OWNER);
      db.exec('COMMIT');
    } catch (err) {
      db.exec('ROLLBACK');
      throw err;
    }
  }
}
