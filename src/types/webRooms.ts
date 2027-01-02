import type { GameName, LoginPolicy } from './packets';
import type { RgbColor } from './database';
import type { RoomInfo, RoomListPolicy, RoomRegistration } from './roomList';
import type { RosterRoomTest } from './rosters';
import type { DbContext } from '../server/DbContext';
import type { LiveRoomManager } from '../rooms/LiveRoomManager';

// ---------------------------------------------------------------------------------------
// The site's room chat (webadmin/webRooms.ts, rooms/webTransport.ts)
// ---------------------------------------------------------------------------------------

/** One player in a room, as the page shows them: decoded from a `PlayerList` entry, so exactly
 * what a Myth client would read. */
export interface WebRoomPlayer {
  playerId: number;
  /** The screen name as sent, so a site member reads "<name> (web)". */
  name: string;
  teamName: string;
  primaryColor: RgbColor;
  secondaryColor: RgbColor;
  iconIndex: number;
  /** The caste shown in this room, or -1 (none: a guest, or an unranked room). */
  caste: number;
  order: number;
  isAdmin: boolean;
  isBungieEmployee: boolean;
}

/** One game in a room, read-only on the page. */
export interface WebRoomGame {
  gameId: number;
  name: string;
  mapName: string;
  hostPlayerId: number;
  /** -1 for an infinite or not-yet-started game, else the seconds left. */
  secondsRemaining: number;
  /** The game type as players know it ("Body Count"); empty when the game's number has no name here. */
  scoringName: string;
  /** The time limit in seconds; null when the game is infinite or its blob has no header. */
  timeLimitSeconds: number | null;
  /** The map's player limit; null when the game data doesn't say. */
  maximumPlayers: number | null;
  /** The most teams the host allows; null when the game has no teams. */
  maximumTeams: number | null;
}

/** What only a site member is told about a game, besides its list entry (RoomServer.pushWebGameState). */
export interface WebGameState {
  /** The host started it: the game is running and no longer joinable. */
  started: boolean;
  ranked: boolean;
  /** Everyone on the game's roster. */
  playerIds: number[];
}

/** A game with what the list entry and the state say. */
export interface WebRoomGameCard extends WebRoomGame, WebGameState {}

/** A game hosted in some room right now, waiting or being played (GET /games/live): the card, and where it is. */
export interface LiveGame extends WebRoomGameCard {
  roomId: number;
  game: GameName;
}

/** One chat line. */
export interface WebChatLine {
  /** The sender. */
  playerId: number;
  /** As sent, so a site member reads "<name> (web)". */
  name: string;
  text: string;
  color: RgbColor;
}

/** What the page is sent first: the room as the member sees it now. */
export interface WebRoomSnapshot {
  room: { id: number; name: string; muted: boolean };
  self: { playerId: number };
  players: WebRoomPlayer[];
  games: WebRoomGameCard[];
}

/** Everything that happens in the room after the snapshot, decoded from the packets a client would get. */
export type WebRoomEvent =
  | { type: 'player-add'; player: WebRoomPlayer }
  | { type: 'player-change'; player: WebRoomPlayer }
  | { type: 'player-remove'; player: WebRoomPlayer }
  /** `directed`: a `.message` (or a chat the sender aimed at one player). `private`: a whisper
   * (`DirectedData`); the sender's own echo of one carries `to`. */
  | { type: 'chat'; line: WebChatLine; directed: boolean; private: boolean; to?: number }
  /** A command reply, a notice, the welcome or the MOTD. */
  | { type: 'system'; text: string }
  | { type: 'games'; games: WebRoomGameCard[] }
  | { type: 'rooms'; rooms: RoomInfo[] }
  /** The member is out of the room (a kick, a ban, a takeover by their game client, the room stopping); the stream ends. */
  | { type: 'left'; reason: string };

/** Why a site member may not enter a room (webadmin/webRoomAdmission.ts). */
export type WebRoomAdmission = { ok: true } | { ok: false; reason: string };

/** What a room offers admission to the site's checks: whether it is full, and who is in it with a game. */
export interface WebRoomView {
  isFull: boolean;
  /** The account is in the room with a game client (not as a site member). */
  hasClient(playerId: number): boolean;
}

/** Everything webRoomAdmission reads, so it stays a pure function. */
export interface WebRoomAdmissionInput {
  loginsClosed: boolean;
  /** userd's view of the connected rooms (DbContext.liveRooms). */
  registrations: RoomRegistration[];
  roomListPolicy: RoomListPolicy;
  testRosterRoom: RosterRoomTest;
  /** The running room with this id, if any (LiveRoomManager.get). */
  room(roomId: number): WebRoomView | undefined;
}

/** What a site member joins a room with (RoomServer.joinWebMember). */
export interface WebMemberJoin {
  playerId: number;
  /** The wire name: `<name> (web)`. */
  name: string;
  game: GameName;
  allowAllRooms: boolean;
  /** The appearance blob, as a client would upload it. */
  playerData: Buffer;
}

/** One open SSE stream as the gateway sees it: `send` writes an event, `end` closes the response. */
export interface WebRoomSink {
  send(eventName: string, data: unknown): void;
  end(): void;
}

/** What the gateway is built from. */
export interface WebRoomGatewayOptions {
  db: DbContext;
  liveRooms: LiveRoomManager;
  loginPolicy: LoginPolicy;
  /** How long a member with no open stream stays in the room; tests shorten it. */
  graceMs?: number;
  /** How often the member's session is checked again; tests shorten it. */
  recheckMs?: number;
  /** The clock the chat rate limit reads; tests step it. Defaults to Date.now. */
  now?: () => number;
}

/** The answer to a site member's line: `rateLimited` when it came too fast after the others (webRoomRoutes.ts answers 429). */
export type WebRoomSayResult = { ok: true } | { ok: false; reason: string; rateLimited?: true };
