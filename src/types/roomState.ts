import type { GameName, PacketType, RawPacket } from './packets';
import type { TrafficCaptureLog } from '../trafficCapture';
import { GameClassification } from './roomLink';
import type { RoomListEntry } from './roomList';
import type { GamePlayerTeamEntry, GameScoreReport } from './roomProtocol';
import type { GameNames } from './scoring';
import type { RoomConnection } from '../rooms/RoomConnection';
import type { RoomServer } from '../rooms/RoomServer';
import type { RoomLinkServer } from '../server/RoomLinkServer';
import type { GameSearchServer } from '../server/GameSearchServer';

// ---------------------------------------------------------------------------------------
// Room daemon internal state (rooms/RoomServer.ts, rooms/remoteCommands.ts) - not wire
// protocol data, but kept here per this project's "all types in types.ts" convention.
// ---------------------------------------------------------------------------------------

/** What carries a room member's packets (rooms/RoomConnection.ts): a TCP socket (rooms/socketTransport.ts)
 * or the site's chat (rooms/webTransport.ts). The room writes its packets with send() either way. */
export interface RoomTransport {
  readonly id: number;
  /** For logs. */
  readonly remoteAddress: string;
  /** The peer's IPv4 as an integer: checked against the login token and recorded on a hosted game. */
  readonly host: number;
  readonly capture: TrafficCaptureLog | null;
  /** A site visitor in the room (rooms/webTransport.ts), not a game client. */
  readonly isWebMember: boolean;
  /** The "_MYTHDEV" session key once its handshake completes; only a socket has one. */
  sessionKey: Buffer | null;
  /** Starts delivering incoming packets to `onPacket` (false = the connection is gone, stop) and
   * calls `onActivity` whenever the peer sent anything. */
  listen(onPacket: (packet: RawPacket) => boolean, onActivity: () => void): void;
  send(type: PacketType, body: Buffer): void;
  /** Ends it gracefully: pending writes flush first. */
  disconnect(): void;
  /** Drops it at once; `reason` is what a site member is told (a socket has no way to). */
  destroy(reason?: string): void;
}

/** One hosted game within a room. In the original there's no separate games list at all -
 * "hosting" is just the creating player's own client record having game_id/game_data/etc. set (see
 * synchronize_game_list in) - this port keeps its own separate map for simplicity, which is an implementation detail
 * only; the wire-observable behavior matches. `host`/`version`/`gameData` feed GameListEntry directly; `ranked` (the
 * room's own ranked flag, for game search) and `classification` (for scoring) aren't from
 * the wire. */
export interface GameRecord {
  gameId: number;
  creatingPlayerId: number;
  host: number;
  port: number;
  order: number;
  version: number;
  gameData: Buffer;
  playerIds: number[];
  ranked: boolean;
  /** The creating client's game: the score set the game counts in. */
  game: GameName;
  /** Set from the room's flags and `order` on every create/change, like add_game_to_room and
   * change_game_in_room (room_new/server_code.c:2034-2137); forwarded with the score. */
  classification: GameClassification;
  startedAt: number | null;
  /** _start_game_packet's game_time_in_seconds, when it's > 0; null before the start, after a
   * reset, or for an infinite game (<= 0) - all of which toGameListEntry reports as
   * secondsRemaining=NONE. */
  gameTimeInSeconds: number | null;
  /** games.c's per-player `reported_standings`/`standings`: each game member's own
   * _game_score_packet for the current round, keyed by reporter - at most one per player
   * (report_standings_for_game). Cleared with the roster (reset_player_list) and on a new
   * round (reset_game_for_new_round). See RoomServer.handleGameScore. */
  scoreReports: Map<number, GameScoreReport>;
  /** game_data.reported: set once two agreeing reports have been forwarded to userd, so the
   * same round is never scored twice (report_game_to_userd). */
  scoreReported: boolean;
  /** The last _game_player_team_list_packet for this game (host's or a joiner's - they agree),
   * saved with its film. Empty until one arrives; cleared on a new start. */
  teams: GamePlayerTeamEntry[];
  /** The host's film stream while it's being received, in a Films room; null otherwise. */
  film: FilmRecording | null;
  /** The file of the film saved for this round (handleFilmEnd), '' when none; sent with the score. */
  filmFile: string;
}

/** A film being streamed to a room (PacketType.FilmHeader/FilmCommand/FilmEnd), see
 * rooms/filmFile.ts */
export interface FilmRecording {
  /** FilmHeader bodies, in order. */
  headerChunks: Buffer[];
  headerBytes: number;
  /** FilmCommand bodies, in order, sync commands included (filmFile.ts drops them). */
  commandChunks: Buffer[];
  commandBytes: number;
  /** Date.now() at the first FilmHeader. */
  startedAt: number;
  /** Set when the stream went wrong (too big, out of order): the rest of it is ignored and
   * nothing is saved. */
  failed: boolean;
}

/** rooms/filmFile.ts's buildFilmFile input. */
export interface FilmFileInput {
  /** The joined FilmHeader bodies. */
  header: Buffer;
  /** Every FilmCommand body, in order. */
  commandChunks: Buffer[];
  /** FilmEnd's value: the film's length in game ticks. */
  lengthTicks: number;
  /** The tag header's name, at most 31 characters (longer is cut). */
  name: string;
  /** The tag header's 4-character tag id. */
  tagId: string;
}

/** The JSON file saved next to each .film (rooms/filmStore.ts), for the web admin's films
 * list and for matching a film to its scored game. */
export interface FilmRecord {
  /** The .film file's name inside the films directory. */
  file: string;
  roomId: number;
  /** The room's own game id - only unique within one run of that room. */
  gameId: number;
  gameName: string;
  mapName: string;
  hostPlayerId: number;
  /** The game's roster when the film ended. */
  playerIds: number[];
  /** From _game_player_team_list_packet, when one arrived. */
  teams: GamePlayerTeamEntry[];
  lengthTicks: number;
  /** Unix seconds. */
  startedAt: number;
  endedAt: number;
  /** The .film file's size in bytes. */
  size: number;
  /** The host's game (GameRecord.game). A record saved without it is listed as MYTH2: only Myth II 1.8.x hosts stream films. */
  game: GameName;
  /** The game type players pick (the game description's `scoring`, GAME_TYPE_NAMES). A record saved without it is listed with
   * the one in the .film's own header (new_game_parameter_data), null when the file is too short to hold it. */
  gameType: number | null;
}

/** What a room hands rooms/filmStore.ts's saveFilm: a FilmRecord before the file is named and sized. `game`/`gameType` are
 * optional so a record without them saves as one written before they were kept (listFilms fills them). */
export type NewFilmRecord = Omit<FilmRecord, 'file' | 'size' | 'game' | 'gameType'> & Partial<Pick<FilmRecord, 'game' | 'gameType'>>;

/** RoomServer's reading of a game's game data for its film record (decodeGameDescription): the names, and the game type
 * (its `scoring`; null when the game data can't be read). */
export type FilmGameNames = Pick<GameNames, 'gameName' | 'mapName'> & { gameType: number | null };

/** rooms/filmStore.ts's findFilmForGame: the scored game a film is looked up for. */
export interface FilmMatchQuery {
  roomId: number;
  /** Unix seconds. */
  scoredAt: number;
  /** The players in the game's standings. */
  playerIds: number[];
}

export interface RoomServerOptions {
  entry: RoomListEntry;
  playerPort: number;
  /** Address the player-facing listener binds - omitted, the wildcard (production). Tests bind
   * the loopback address they connect to (test/helpers/testHarness.ts's TEST_LISTEN_HOST). */
  playerHost?: string;
  userdHost: string;
  userdRoomPort: number;
  roomPassword: string;
  /** Verifies the authentication token a client presents at room login (auth/token.ts). Must be the same secret userd
   * signs with (auth/tokenSecret.ts), or every real-account login is rejected. */
  tokenSecret: Buffer;
  maximumPlayers: number;
  /** Optional - if omitted, this room never registers hosted games with the game-search
   * daemon. Both must be set together to enable it. */
  gameSearchHost?: string;
  gameSearchPort?: number;
  /** How long a player socket may stay connected without completing room login before it's
   * dropped - defaults to ROOM_LOGIN_TIMEOUT_MS (RoomServer.ts). Overridable for tests. */
  loginTimeoutMs?: number;
  /** Not-logged-in sockets one host may hold - defaults to MAX_PENDING_CONNECTIONS_PER_HOST
   * (net/pendingConnections.ts). Overridable for tests that fill a room from loopback. */
  maxPendingPerHost?: number;
  /** How long a deaf client (PlayerMode.Deaf) may go without sending anything before it's
   * dropped - defaults to the original's DEAF_DELAY_BEFORE_DROPPING (7 minutes). Deaf
   * clients are never pinged. Overridable for tests. */
  deafTimeoutMs?: number;
  /** How long a listening client may be idle before it's pinged - defaults to the original's
   * DELAY_BEFORE_PINGING (15s). Overridable for tests. */
  pingIdleMs?: number;
  /** How often idle/deaf clients are checked - defaults to 1s. Overridable for tests. */
  pingCheckIntervalMs?: number;
  /** Called when the player-facing listener can't bind (e.g. EADDRINUSE on a fixed port).
   * The room has already stopped itself by then; it never registers with userd. */
  onListenError?: (err: Error) => void;
  /** Where a Films room saves its films (FILMS_DIR). Omitted = films are received but not
   * saved. */
  filmsDir?: string;
}

/** `roomPassword`, `tokenSecret`, `playerHost` and `filmsDir` are handed to every RoomServer as-is;
 * `maximumPlayers` is the default for a room without its own. */
export interface LiveRoomManagerOptions
  extends Pick<RoomServerOptions, 'roomPassword' | 'tokenSecret' | 'playerHost' | 'filmsDir'>, Partial<Pick<RoomServerOptions, 'maximumPlayers'>> {
  roomLinkServer: RoomLinkServer;
  /** Optional - see RoomServerOptions.gameSearchPort. */
  gameSearchServer?: GameSearchServer;
  /** ROOM_BASE_PORT: each room listens on basePort + roomId, like the original's
   * FIRST_ROOM_LISTENING_PORT (6335). 0 or omitted = OS-assigned ports (tests). */
  basePort?: number;
  /** A room that fails to start is tried again after this, doubling per failure (default 5 s). */
  restartBaseMs?: number;
  /** Each room's RoomServerOptions.maxPendingPerHost; for tests. */
  maxPendingPerHost?: number;
  /** The longest wait between tries (default 5 minutes). */
  restartMaxMs?: number;
  /** A failure this long after the previous one starts the backoff again (default 10 minutes up). */
  restartResetMs?: number;
}

/** rooms/remoteCommands.ts's "." chat command table. `rest` is everything after the matched
 * command prefix, unchanged (leading space included), and `selectedPlayerId` is the chat
 * packet's selected_player_id: the player the sender has clicked, or NONE. */
export type CommandHandler = (room: RoomServer, conn: RoomConnection, rest: string, selectedPlayerId: number) => void;

export interface Command {
  /** The full prefix, dot included (".help"), matched case-sensitively like the original. */
  name: string;
  adminOnly: boolean;
  description: string;
  handler: CommandHandler;
}
