/** The JSON API contract (api/, /api/v1). The web repo imports these types; the wire format is plain JSON. */

import type { GameName } from './packets';
import type { IncomingMessage, ServerResponse } from 'http';
import type { DbContext } from '../server/DbContext';
import type { RoomLinkServer } from '../server/RoomLinkServer';
import type { UserServer } from '../server/UserServer';
import type { LiveRoomManager } from '../rooms/LiveRoomManager';
import type { WebRoomGateway } from '../webadmin/webRooms';
import type { ServerControl } from '../process/serverControl';

export interface GameOpenedEventData {
  roomId: number;
  gameId: number;
  hostPlayerId: number;
  game: GameName;
  /** What the host named the game and its map, and the game type (Myth II scoring number). */
  gameName: string;
  mapName: string;
  scoring: number;
  started: boolean;
}

export interface ApiEventData {
  /** A game was scored (or discarded). `ref` is the room roster's ref when it was a roster room's game. */
  'game.scored': { gameId: number; roomId: number; outcome: string | undefined; ref: number | null };
  'game.opened': GameOpenedEventData;
  'game.changed': GameOpenedEventData;
  'game.closed': { roomId: number; gameId: number };
  'player.banned': { playerId: number };
  /** A rerank pass finished: castes, numerical ranks and the scoring averages moved. */
  'scores.reranked': { at: number };
}

export type ApiEventType = keyof ApiEventData;

export type ApiEvent = {
  [T in ApiEventType]: { id: number; type: T; at: number; data: ApiEventData[T] };
}[ApiEventType];

/** Every error body. */
export interface ApiErrorBody {
  error: string;
}

export interface ApiStatus {
  up: true;
  time: number;
  uptimeSeconds: number;
  gameServerPort: number;
  rooms: number;
  games: number;
  players: number;
  supervised: boolean;
  /** When the last rerank pass finished (unix seconds), 0 before the first. */
  lastRerankAt: number;
  /** Games switched off with DISABLED_GAMES; a website shows them as not yet available. */
  disabledGames: GameName[];
}

// --- the API server's internals (api/) -------------------------------------------------------


/** The server pieces the routes act on. */
export interface ApiContext {
  db: DbContext;
  userServer: UserServer;
  roomLinkServer: RoomLinkServer;
  liveRooms: LiveRoomManager;
  webRooms: WebRoomGateway;
  serverControl: ServerControl;
  filmsDir: string;
  capturesDir: string | null;
}

export interface ApiRequest {
  params: Record<string, string>;
  query: URLSearchParams;
  body: unknown;
  req: IncomingMessage;
  res: ServerResponse;
}

/** A plain result is sent as JSON; `streamed` = the handler wrote the response itself (SSE, files). */
export type ApiResult = { status?: number; body?: unknown } | { streamed: true };

export type ApiHandler = (request: ApiRequest, ctx: ApiContext) => ApiResult | Promise<ApiResult>;

export interface ApiRoute {
  method: string;
  regex: RegExp;
  names: string[];
  handler: ApiHandler;
}
