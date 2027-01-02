/** Builds and starts every server of the metaserver from the environment: userd, room link, binary web admin, game search, the live rooms and the JSON API. */

import { join } from 'path';
import type { MetaserverHandle, StartMetaserverOptions } from './types';
import { DbContext } from './server/DbContext';
import { UserServer } from './server/UserServer';
import { RoomLinkServer } from './server/RoomLinkServer';
import { WebAdminServer } from './server/WebAdminServer';
import { GameSearchServer } from './server/GameSearchServer';
import { LiveRoomManager } from './rooms/LiveRoomManager';
import { dedupeFilms, renameOldFilms } from './rooms/filmStore';
import { sweepExpiredOrders } from './db/orderExpiry';
import { ORDER_EXPIRY_ENABLED } from './db/constants';
import { scheduleRankingRecompute } from './db/rankingRecompute';
import { DEFAULT_GAME_SEARCH_PORT } from './protocol/gameSearch/constants';
import { trustedNetworksFromConfig } from './net/trustedNetworks';
import { ApiServer, apiTokenFromConfig } from './api/ApiServer';
import { advertisedHostFromConfig } from './net/advertisedHost';
import { loadTrafficCaptureConfig, trafficCaptureDir } from './trafficCapture';
import { WebRoomGateway } from './webadmin/webRooms';
import { loginPolicyFromConfig, minimumVersionsFromConfig } from './auth/loginPolicy';
import { roomListPolicyFromConfig } from './rooms/roomDefaults';
import { loadPasswordKey } from './auth/passwordKey';
import { loadTokenSecret } from './auth/tokenSecret';
import { PASSWORD_ENCRYPTION_ENABLED } from './auth/constants';
import { consumeCrashRecord } from './process/crashRecord';
import { ServerControl } from './process/serverControl';
import { repoPath } from './paths';

/**
 * Builds and starts every server of the metaserver in this process (userd, the room link, the
 * binary web admin, game search, the live rooms, the JSON API) from the environment. `src/index.ts` runs it.
 */
export function startMetaserver(options: StartMetaserverOptions = {}): MetaserverHandle {
  // Ports match spaghetti/utils/environment.h's non-demo defaults (USERD_PORT is shared by
  // both build variants; ROOM/WEB differ).
  const USERD_PORT = Number(process.env.USERD_PORT ?? 6321);
  const USERD_ROOM_PORT = Number(process.env.USERD_ROOM_PORT ?? 6323);
  const USERD_WEB_PORT = Number(process.env.USERD_WEB_PORT ?? 6322);
  // The JSON API for the web repo (api/ApiServer.ts): off unless API_TOKEN is set. Loopback unless API_HOST says otherwise.
  const API_PORT = Number(process.env.API_PORT ?? 6330);
  const API_HOST = process.env.API_HOST?.trim() || '127.0.0.1';
  const API_TOKEN = apiTokenFromConfig(process.env);
  if (!API_TOKEN) console.warn('API_TOKEN is not set: the JSON API is off');
  const GAME_SEARCH_PORT = Number(process.env.GAME_SEARCH_PORT ?? DEFAULT_GAME_SEARCH_PORT);
  const ROOM_PASSWORD = process.env.ROOM_PASSWORD ?? 'login'; // matches roomd's -r default
  // Each room listens on ROOM_BASE_PORT + its room id, so the ports are the same at every
  // start and can be forwarded through NAT. Defaults to roomd_new.c's FIRST_ROOM_LISTENING_PORT;
  // 0 = OS-assigned ports. See rooms/LiveRoomManager.ts's portFor().
  const ROOM_BASE_PORT = Number(process.env.ROOM_BASE_PORT ?? 6335);
  if (!Number.isInteger(ROOM_BASE_PORT) || ROOM_BASE_PORT < 0 || ROOM_BASE_PORT > 65535) {
    throw new Error(`ROOM_BASE_PORT must be an integer from 0 to 65535, got: ${process.env.ROOM_BASE_PORT}`);
  }
  // valid_remote_host()'s allow-list for the room-link and web-admin ports (both the binary one
  // and the HTML UI) - loopback plus whatever TRUSTED_NETWORKS adds (see .env.example).
  // Parsed up front so a malformed value stops startup instead of silently changing access.
  const TRUSTED_NETWORKS = trustedNetworksFromConfig(process.env.TRUSTED_NETWORKS);
  // The address in-process rooms are advertised as to remote clients - see net/advertisedHost.ts
  // (unset = the interface each client reached userd on). Parsed up front for the same reason.
  const ADVERTISED_HOST = advertisedHostFromConfig(process.env.ADVERTISED_HOST);


  const dataDir = process.env.METASERVER_DATA_DIR ?? repoPath('data');
  // Why the previous process stopped, if it left a record (process/crashRecord.ts): logged and kept for the Server page.
  consumeCrashRecord(dataDir);
  // Traffic capture (src/trafficCapture.ts): a loud notice when on, since it records everything.
  const trafficCapture = loadTrafficCaptureConfig(process.env, repoPath('data'));
  if (trafficCapture) console.warn(`TRAFFIC_CAPTURE is on: recording all server traffic to ${trafficCapture.dir} (IP checks off)`);
  // Where Films rooms save their games' films (rooms/filmStore.ts).
  const FILMS_DIR = process.env.FILMS_DIR || join(dataDir, 'films');
  // Films saved by older versions: renamed to today's names, and other copies of a game deleted.
  try {
    const renamedFilms = renameOldFilms(FILMS_DIR);
    if (renamedFilms > 0) console.log(`Renamed ${renamedFilms} films to <end time>-<room name>-<game id>`);
    for (const duplicate of dedupeFilms(FILMS_DIR)) console.log(`Duplicate film deleted: ${duplicate.file} (${duplicate.size} bytes, ${duplicate.lengthTicks} ticks)`);
  } catch (err) {
    console.error(`Couldn't tidy ${FILMS_DIR}: ${(err as Error).message}`);
  }

  // The key stored passwords are encrypted with (auth/passwordKey.ts), only loaded (or generated)
  // while PASSWORD_ENCRYPTION_ENABLED is on. A bad key stops startup.
  const PASSWORD_KEY = PASSWORD_ENCRYPTION_ENABLED ? loadPasswordKey(process.env, dataDir) : undefined;
  if (!PASSWORD_KEY) {
    console.warn('PASSWORD_ENCRYPTION_ENABLED is false: player and order passwords are stored in plaintext');
  } else {
    if (PASSWORD_KEY.source === 'generated') console.warn(`Generated a new password encryption key at ${PASSWORD_KEY.file}: back it up, the database's passwords can't be read without it`);
    if (!process.env.PASSWORD_ENCRYPTION_KEY && !process.env.PASSWORD_KEY_FILE) {
      console.warn(`PASSWORD_ENCRYPTION_KEY is not set: the password key is read from ${PASSWORD_KEY.file}, next to the database, so a copy of the data directory holds both`);
    }
  }

  // The secret authentication tokens are signed with (auth/tokenSecret.ts): userd signs, every room verifies, so a
  // client can't forge a token naming another account. A bad secret stops startup.
  const TOKEN_SECRET = loadTokenSecret(process.env, dataDir);
  if (TOKEN_SECRET.source === 'generated') console.warn(`Generated a new authentication-token secret at ${TOKEN_SECRET.file}`);
  if (!process.env.AUTH_TOKEN_SECRET && !process.env.AUTH_TOKEN_SECRET_FILE) {
    console.warn(`AUTH_TOKEN_SECRET is not set: the token-signing secret is read from ${TOKEN_SECRET.file}, next to the database`);
  }

  const db = new DbContext({
    databaseFile: process.env.DATABASE_PATH?.trim() || join(dataDir, 'metaserver.db'),
    passwordKey: PASSWORD_KEY?.key,
    roomListPolicy: roomListPolicyFromConfig(process.env),
  });
  if (db.encryptedSecretCount > 0) console.log(`Encrypted ${db.encryptedSecretCount} stored passwords (password key ${PASSWORD_KEY!.key.id})`);

  db.minimumVersions.seed(minimumVersionsFromConfig(process.env));
  const userServer = new UserServer(USERD_PORT, db, TOKEN_SECRET.secret, ADVERTISED_HOST, loginPolicyFromConfig(process.env));
  const roomLinkServer = new RoomLinkServer(USERD_ROOM_PORT, db, ROOM_PASSWORD, undefined, TRUSTED_NETWORKS);
  const gameSearchServer = new GameSearchServer(GAME_SEARCH_PORT, db.events.gameListener(), TRUSTED_NETWORKS);
  // Starts every room from db.roomsList in-process, connecting back to this same process's
  // roomLinkServer/gameSearchServer over localhost - see rooms/LiveRoomManager.ts.
  const liveRooms = new LiveRoomManager({
    roomLinkServer,
    roomPassword: ROOM_PASSWORD,
    tokenSecret: TOKEN_SECRET.secret,
    gameSearchServer,
    basePort: ROOM_BASE_PORT,
    maximumPlayers: process.env.MAXIMUM_PLAYERS_PER_ROOM ? Number(process.env.MAXIMUM_PLAYERS_PER_ROOM) : undefined,
    filmsDir: FILMS_DIR,
  });
  const loginPolicy = loginPolicyFromConfig(process.env);
  const webRooms = new WebRoomGateway({ db, liveRooms, loginPolicy });
  const webAdminServer = new WebAdminServer(USERD_WEB_PORT, db, roomLinkServer, TRUSTED_NETWORKS);
  const capturesDir = trafficCaptureDir(process.env, repoPath('data'));
  const serverControl = new ServerControl({
    dataDir,
    announce: (message) => roomLinkServer.broadcastAnnounce(message),
    onRestartRequested: options.onRestartRequested,
  });
  const apiServer = API_TOKEN
    ? new ApiServer(API_PORT, API_HOST, API_TOKEN, { db, userServer, roomLinkServer, liveRooms, webRooms, serverControl, filmsDir: FILMS_DIR, capturesDir }, TRUSTED_NETWORKS)
    : undefined;
  for (const server of [userServer, roomLinkServer, webAdminServer, apiServer, gameSearchServer]) {
    if (server) server.onListenerError = options.onListenerError;
  }

  userServer.listen();
  webAdminServer.listen();
  apiServer?.listen();

  // liveRooms.start() needs roomLinkServer's and gameSearchServer's *actual* bound ports (see
  // their listen() doc comments) - each RoomServer it starts reads those ports once, at
  // connectToUserd()/connectToGameSearch() time, so starting rooms before both are listening
  // would bake in port 0 forever, not just delay the connection.
  let pendingListeners = 2;
  function startLiveRoomsOnceReady(): void {
    if (--pendingListeners === 0) liveRooms.start(db.roomsList);
  }
  roomLinkServer.listen(startLiveRoomsOnceReady);
  gameSearchServer.listen(startLiveRoomsOnceReady);

  // idle_userd()'s daily maintenance sweep - order expiry. The original's check is
  // "has a day elapsed since the last sweep", evaluated on every idle-loop tick starting from
  // a zeroed timestamp, so its very first sweep actually runs immediately at startup, not a
  // day later - reproduced here by running once up front, then every 24h after. Skipped
  // entirely when ORDER_EXPIRY_ENABLED is off.
  const ORDER_EXPIRY_SWEEP_INTERVAL_MS = 24 * 60 * 60 * 1000;
  let orderExpiryTimer: NodeJS.Timeout | undefined;
  if (ORDER_EXPIRY_ENABLED) {
    sweepExpiredOrders(db.orders, db.players);
    orderExpiryTimer = setInterval(() => sweepExpiredOrders(db.orders, db.players), ORDER_EXPIRY_SWEEP_INTERVAL_MS);
  }

  // idle_userd()'s rerank: once now (the original's last_rerank starts at 0), then every
  // RERANK_PERIOD_SECONDS (15 minutes). This is the only thing that moves castes and numerical
  // ranks - see db/rankingRecompute.ts. Each pass also refreshes the Elo scoring's averages.
  // The startup pass is synchronous, the timer's passes write their ranks in chunks (DbContext.rerank).
  const stopRankingRecompute = scheduleRankingRecompute(
    db.players,
    db.orders,
    undefined,
    (averages) => {
      db.applyRerank(averages);
    },
    () => void db.rerank().catch((err: Error) => console.error(`Rerank failed: ${err.message}`)),
  );


  return {
    db,
    userServer,
    roomLinkServer,
    webAdminServer,
    apiServer,
    events: db.events,
    gameSearchServer,
    liveRooms,
    webRooms,
    capturesDir,
    filmsDir: FILMS_DIR,
    serverControl,
    dataDir,
    // Without this, the process never exits on its own: net.Server.close (called from each server's close) only stops
    // accepting new connections, it doesn't close ones already open -
    // shutdown notes.
    close() {
      serverControl.close();
      clearInterval(orderExpiryTimer);
      stopRankingRecompute();
      db.stopRerank();
      liveRooms.stop();
      webRooms.close();
      userServer.close();
      roomLinkServer.close();
      webAdminServer.close();
      apiServer?.close();
      gameSearchServer.close();
      db.close();
    },
  };
}
