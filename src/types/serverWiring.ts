import type { RoomListEntry, RoomListPolicy } from './roomList';
import type { PasswordKey } from './auth';
import type { ShortHeaderConnection } from '../net/ShortHeaderConnection';
import type { RoomLinkServer } from '../server/RoomLinkServer';
import type { GameSearchServer } from '../server/GameSearchServer';
import type { DbContext } from '../server/DbContext';
import type { UserServer } from '../server/UserServer';
import type { WebAdminServer } from '../server/WebAdminServer';
import type { LiveRoomManager } from '../rooms/LiveRoomManager';
import type { WebRoomGateway } from '../webadmin/webRooms';
import type { ApiServer } from '../api/ApiServer';
import type { EventFeed } from '../api/EventFeed';
import type { ServerControl } from '../process/serverControl';
import type { ListenerErrorHandler } from './process';

// ---------------------------------------------------------------------------------------
// Server wiring (server/DbContext.ts, server/RoomLinkServer.ts) - not wire protocol data,
// kept here per this project's "all types in types.ts" convention.
// ---------------------------------------------------------------------------------------

export interface MetaserverPaths {
  databaseFile: string;
  /** Encrypts passwords at rest (auth/secretBox.ts, auth/passwordKey.ts). Required while
   * password encryption is on; ignored when it's off. */
  passwordKey?: PasswordKey;
  /** Overrides auth/constants.ts's PASSWORD_ENCRYPTION_ENABLED (tests). */
  passwordEncryption?: boolean;
  /** Overrides db/roomsStore.ts's DEFAULT_ROOMS for seeding a brand-new (empty) database -
   * only ever used by tests, to seed a known, small room directory instead of production's
   * default four rooms. Ignored once the database already has rows (see
   * RoomsStore.seedIfEmpty()). */
  seedRooms?: RoomListEntry[];
  /** Which rooms new players land in first (DbContext.roomListPolicy); defaults to rooms/roomDefaults.ts's. */
  roomListPolicy?: RoomListPolicy;
}

/** server/RoomLinkServer.ts's per-room-connection bookkeeping. */
export interface LiveRoom {
  roomId: number;
  connection: ShortHeaderConnection;
}

// ---------------------------------------------------------------------------------------
// startMetaserver() (src/metaserver.ts)
// ---------------------------------------------------------------------------------------

export interface StartMetaserverOptions {
  /** A main listener's error after it was listening (src/index.ts: the fatal path); absent = rethrown. */
  onListenerError?: ListenerErrorHandler;
  /** Stops the process for its supervisor to start again (src/index.ts, only when METASERVER_SUPERVISED=true);
   * absent = the admin's restart button is off (ServerControl). */
  onRestartRequested?: () => void;
}

/** The running servers, from startMetaserver(). */
export interface MetaserverHandle {
  db: DbContext;
  userServer: UserServer;
  roomLinkServer: RoomLinkServer;
  webAdminServer: WebAdminServer;
  /** The JSON API (api/ApiServer.ts); absent when API_TOKEN is not configured. */
  apiServer: ApiServer | undefined;
  events: EventFeed;
  gameSearchServer: GameSearchServer;
  liveRooms: LiveRoomManager;
  /** The site's room chat (webadmin/webRooms.ts). */
  webRooms: WebRoomGateway;
  capturesDir: string | null;
  filmsDir: string;
  /** Crash records and the admin's restart button (process/serverControl.ts). */
  serverControl: ServerControl;
  /** The data directory (METASERVER_DATA_DIR): the crash record goes there. */
  dataDir: string;
  close(): void;
}
