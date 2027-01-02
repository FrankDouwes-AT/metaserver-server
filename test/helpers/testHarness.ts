/**
 * Spins up real userd (UserServer + RoomLinkServer + WebAdminServer) and RoomServer
 * instances against a temp on-disk DbContext, all on OS-assigned ports (see
 * src/net/resolvedPort.ts) so tests never collide with each other or with a dev server
 * that happens to be running on the usual 6321/6322/6323/6324/7980 ports. Every test that uses
 * this should call `.close()` in a `finally`/`after` block to clean up its temp directory
 * and sockets.
 */

import { mkdtempSync, mkdirSync, rmSync } from 'fs';
import { createServer } from 'net';
import { tmpdir } from 'os';
import { join } from 'path';
import { DbContext } from '../../src/server/DbContext';
import { UserServer } from '../../src/server/UserServer';
import { RoomLinkServer } from '../../src/server/RoomLinkServer';
import { WebAdminServer } from '../../src/server/WebAdminServer';
import { ApiServer } from '../../src/api/ApiServer';
import { WebRoomGateway } from '../../src/webadmin/webRooms';
import { DEFAULT_LOGIN_POLICY } from '../../src/auth/constants';
import { GameSearchServer } from '../../src/server/GameSearchServer';
import { LiveRoomManager } from '../../src/rooms/LiveRoomManager';
import { RoomServer } from '../../src/rooms/RoomServer';
import { parseRoomsList } from '../../src/rooms/roomsList';
import type { Ipv4Subnet, LoginPolicy, RoomListPolicy, RoomServerOptions } from '../../src/types';
import { TEST_PASSWORD_KEY } from './passwordKey';
import { TOKEN_SECRET_SIZE } from '../../src/auth/tokenSecret';
import { ServerControl } from '../../src/process/serverControl';

// A small, varied default room directory - room 0 accepts any Myth app with no caste
// restriction, room 1 is MYTH1|MYTH2 only. Written in rooms.lst's old compact text format
// (parseRoomsList() is still just a pure string parser, see src/rooms/roomsList.ts) purely
// because it's a convenient DSL for test fixtures - it's seeded straight into the test
// database below, never written to a file.
/** Every test server binds this, the address the test clients connect to, never the wildcard.
 * On macOS a wildcard listen on port 0 can be handed a port that another process (seen: an
 * IDE) already has bound on 127.0.0.1 specifically - and a connect to 127.0.0.1 then reaches
 * that process, not ours: the connect succeeds, nothing ever answers, and a waitFor() times out
 * in whichever test drew that port. A bind to 127.0.0.1 itself gets EADDRINUSE there instead,
 * so the OS never hands that port out. */
export const TEST_LISTEN_HOST = '127.0.0.1';

/** One fixed token-signing secret (auth/tokenSecret.ts) shared by every test userd and its rooms, and exposed on
 * TestUserd.tokenSecret so a test that forges a token (e.g. the room-token regression tests) can sign it correctly. */
export const TEST_TOKEN_SECRET = Buffer.alloc(TOKEN_SECRET_SIZE, 9);

export const DEFAULT_ROOMS_LST = ['MYTH 0 0 0 -1 99 0', 'MYTH1|MYTH2 1 0 0 -1 99 0', 'MYTH3 2 5 0 3 10 0'].join('\n');

/** DEFAULT_ROOMS_LST with room 0 ranked, for tests that need a game to score: only a ranked
 * room's normal games are scored (db/gameEvaluator.ts's isScoredClassification). */
export const RANKED_ROOMS_LST = ['MYTH 0 1 0 -1 99 0', 'MYTH1|MYTH2 1 0 0 -1 99 0', 'MYTH3 2 5 0 3 10 0'].join('\n');

export interface TestUserd {
  db: DbContext;
  userServer: UserServer;
  roomLinkServer: RoomLinkServer;
  webAdminServer: WebAdminServer;
  /** The JSON API (api/ApiServer.ts). */
  apiServer: ApiServer;
  /** The bearer token the API wants. */
  apiToken: string;
  /** The site's room chat; the same object the API uses. */
  webRooms: WebRoomGateway;
  gameSearchServer: GameSearchServer;
  liveRooms: LiveRoomManager;
  roomPassword: string;
  /** The token-signing secret (auth/tokenSecret.ts) this userd and its rooms share - TEST_TOKEN_SECRET. */
  tokenSecret: Buffer;
  dataDir: string;
  /** FILMS_DIR for this userd's rooms (rooms/filmStore.ts), inside its temp directory. */
  filmsDir: string;
  /** The capture directory the HTML web admin's /captures page reads, inside its temp directory. */
  capturesDir: string;
  /** The crash records (in dataDir) and the restart. */
  serverControl: ServerControl;
  close(): void;
}

export interface StartTestUserdOptions {
  roomsList?: string;
  roomPassword?: string;
  /** RoomLinkServer's room-list refresh throttle - defaults to the real 45 seconds. */
  roomListUpdateIntervalMs?: number;
  /** UserServer's ADVERTISED_HOST (net/advertisedHost.ts), already parsed. */
  advertisedHost?: number;
  /** UserServer's LoginPolicy (types.ts) - defaults to DEFAULT_LOGIN_POLICY. */
  loginPolicy?: LoginPolicy;
  /** DbContext's RoomListPolicy (new-player room steering) - defaults to rooms/roomDefaults.ts's. */
  roomListPolicy?: RoomListPolicy;
  /** LiveRoomManager's ROOM_BASE_PORT - defaults to 0 (OS-assigned). Only pass a value from
   * findFreePortRange(), never a real port. */
  roomBasePort?: number;
  /** Address the player-login listener (UserServer) binds - defaults to TEST_LISTEN_HOST. The
   * other listeners always use TEST_LISTEN_HOST, since rooms reach them at 127.0.0.1. */
  userServerHost?: string;
  /** The API's TRUSTED_NETWORKS (loopback included) - defaults to loopback only. */
  trustedNetworks?: Ipv4Subnet[];
  /** Finished players a ranked game needs to score. Defaults to 2 here so two-player fixtures score; pass
   * MIN_RANKED_PLAYERS to get the real rule. */
  minimumRankedPlayers?: number;
  /** How long a site member with no open stream stays in a room (WebRoomGateway); defaults to the real 15 seconds. */
  webRoomGraceMs?: number;
  /** How often site members' accounts are checked again; defaults to the real 60 seconds. */
  webRoomRecheckMs?: number;
  /** The clock site members' chat rate limit reads (WebRoomGateway); defaults to Date.now. */
  webRoomNow?: () => number;
  /** Overrides PASSWORD_ENCRYPTION_ENABLED (auth/constants.ts) for this userd's database. */
  passwordEncryption?: boolean;
  /** The Server page's restart; absent = not supervised, the button is off (process/serverControl.ts). */
  onRestartRequested?: () => void;
  /** LiveRoomManager's restart backoff (restartBaseMs / restartMaxMs); default the real 5 s / 5 minutes. */
  roomRestartBaseMs?: number;
  roomRestartMaxMs?: number;
  /** Each live room's not-logged-in sockets per host (RoomServerOptions.maxPendingPerHost); default the real 8. */
  roomMaxPendingPerHost?: number;
}

export async function startTestUserd(options: StartTestUserdOptions = {}): Promise<TestUserd> {
  const root = mkdtempSync(join(tmpdir(), 'metaserver-test-'));
  const dataDir = join(root, 'data');
  mkdirSync(dataDir, { recursive: true });

  const db = new DbContext({
    databaseFile: join(dataDir, 'metaserver.db'),
    passwordKey: TEST_PASSWORD_KEY,
    passwordEncryption: options.passwordEncryption,
    seedRooms: parseRoomsList(options.roomsList ?? DEFAULT_ROOMS_LST),
    roomListPolicy: options.roomListPolicy,
  });

  const roomPassword = options.roomPassword ?? 'login';
  const userServer = new UserServer(0, db, TEST_TOKEN_SECRET, options.advertisedHost, options.loginPolicy);
  const roomLinkServer = new RoomLinkServer(0, db, roomPassword, options.roomListUpdateIntervalMs);
  roomLinkServer.minimumRankedPlayers = options.minimumRankedPlayers ?? 2;
  const gameSearchServer = new GameSearchServer(0, db.events.gameListener());
  // Not started (liveRooms.start()) by default - most tests drive individual rooms directly
  // via startTestRoom() below for per-test control (custom maximumPlayers, picking which of
  // several defined rooms to actually bring up). It's still wired into webAdminHttpServer so
  // the "register a new room" form's immediate-start behavior is exercised the same way it is
  // in production.
  const filmsDir = join(root, 'films');
  const liveRooms = new LiveRoomManager({ roomLinkServer, roomPassword, tokenSecret: TEST_TOKEN_SECRET, gameSearchServer, basePort: options.roomBasePort, playerHost: TEST_LISTEN_HOST, filmsDir, maxPendingPerHost: options.roomMaxPendingPerHost, restartBaseMs: options.roomRestartBaseMs, restartMaxMs: options.roomRestartMaxMs });
  const webAdminServer = new WebAdminServer(0, db, roomLinkServer);
  const capturesDir = join(root, 'captures');
  const webRooms = new WebRoomGateway({ db, liveRooms, loginPolicy: options.loginPolicy ?? DEFAULT_LOGIN_POLICY, graceMs: options.webRoomGraceMs, recheckMs: options.webRoomRecheckMs, now: options.webRoomNow });
  const serverControl = new ServerControl({ dataDir, announce: (message) => roomLinkServer.broadcastAnnounce(message), onRestartRequested: options.onRestartRequested, immediateDelayMs: 5_000 });
  const apiToken = 'test-api-token-0123456789abcdef0123456789abcdef';
  const apiServer = new ApiServer(0, TEST_LISTEN_HOST, apiToken, { db, userServer, roomLinkServer, liveRooms, webRooms, serverControl, filmsDir, capturesDir }, options.trustedNetworks);

  userServer.listen(options.userServerHost ?? TEST_LISTEN_HOST);
  roomLinkServer.listen(undefined, TEST_LISTEN_HOST);
  webAdminServer.listen(TEST_LISTEN_HOST);
  apiServer.listen();
  gameSearchServer.listen(undefined, TEST_LISTEN_HOST);

  await waitUntil(
    () =>
      userServer.port !== 0 &&
      roomLinkServer.port !== 0 &&
      webAdminServer.port !== 0 &&
      apiServer.port !== 0 &&
      gameSearchServer.port !== 0,
  );

  return {
    db,
    userServer,
    roomLinkServer,
    webAdminServer,
    apiServer,
    apiToken,
    webRooms,
    gameSearchServer,
    liveRooms,
    roomPassword,
    tokenSecret: TEST_TOKEN_SECRET,
    dataDir,
    filmsDir,
    capturesDir,
    serverControl,
    close() {
      serverControl.close();
      liveRooms.stop();
      userServer.close();
      roomLinkServer.close();
      webAdminServer.close();
      apiServer.close();
      gameSearchServer.close();
      db.close();
      rmSync(root, { recursive: true, force: true });
    },
  };
}

/** Starts a RoomServer for a roomId already present in the test userd's room directory, and
 * waits both for its own player-facing listener AND for userd to have finished registering
 * it (db.liveRooms.has(roomId)) - a test that logs in and reads the room list right after
 * this resolves will see the room. */
export async function startTestRoom(
  userd: TestUserd,
  roomId: number,
  maximumPlayers = 40,
  overrides: Partial<Pick<RoomServerOptions, 'playerHost' | 'loginTimeoutMs' | 'deafTimeoutMs' | 'pingIdleMs' | 'pingCheckIntervalMs' | 'filmsDir' | 'maxPendingPerHost'>> = {},
): Promise<RoomServer> {
  const entry = userd.db.findRoomListEntry(roomId);
  if (!entry) throw new Error(`no room ${roomId} in the test userd's database - check the test userd's roomsList option`);

  const room = new RoomServer({
    entry,
    playerPort: 0,
    playerHost: TEST_LISTEN_HOST,
    userdHost: '127.0.0.1',
    userdRoomPort: userd.roomLinkServer.port,
    roomPassword: userd.roomPassword,
    tokenSecret: userd.tokenSecret,
    maximumPlayers,
    gameSearchHost: '127.0.0.1',
    gameSearchPort: userd.gameSearchServer.port,
    filmsDir: userd.filmsDir,
    ...overrides,
  });
  room.start();

  // The caller's `finally { room.stop() }` only covers a room this returns. A room that
  // never registered would otherwise keep retrying its userd connection forever, and the
  // whole suite would hang instead of reporting this one failure.
  try {
    await waitUntil(() => room.playerPort !== 0);
    await waitUntil(() => userd.db.liveRooms.has(roomId));
  } catch (err) {
    room.stop();
    throw err;
  }
  return room;
}

/** Runs `fn` against a fresh test userd and always closes it, so a test can't forget the `finally`
 * (a leaked server can hang the whole suite,). */
export async function withUserd<T>(options: StartTestUserdOptions, fn: (userd: TestUserd) => Promise<T>): Promise<T> {
  const userd = await startTestUserd(options);
  try {
    return await fn(userd);
  } finally {
    userd.close();
  }
}

/** `withUserd` plus one started room (see `startTestRoom`), stopped before the userd closes. */
export async function withUserdRoom<T>(
  fn: (ctx: { userd: TestUserd; room: RoomServer }) => Promise<T>,
  userdOptions: StartTestUserdOptions = {},
  roomId = 0,
  maximumPlayers?: number,
  overrides?: Parameters<typeof startTestRoom>[3],
): Promise<T> {
  return withUserd(userdOptions, async (userd) => {
    const room = await startTestRoom(userd, roomId, maximumPlayers, overrides);
    try {
      return await fn({ userd, room });
    } finally {
      room.stop();
    }
  });
}

/** Resolves once a local TCP server on `port` is listening, or rejects with the bind error. */
function tryListen(port: number): Promise<ReturnType<typeof createServer>> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.once('error', reject);
    server.listen(port, TEST_LISTEN_HOST, () => resolve(server));
  });
}

/** Finds `count` consecutive free ports and returns the first, for tests of fixed room ports
 * (LiveRoomManager's basePort). Probes random bases in 20000-29999: below every OS's
 * ephemeral range (macOS 49152+, Linux 32768+), so the port-0 servers a test starts next
 * can't be handed one of these, and clear of the real 6321-6324/6335/7980 ports. The ports
 * are released again before this resolves, so there's a small window for something else to
 * grab one. */
export async function findFreePortRange(count: number, attempts = 20): Promise<number> {
  for (let attempt = 0; attempt < attempts; attempt++) {
    const base = 20000 + Math.floor(Math.random() * (10000 - count));
    const held: ReturnType<typeof createServer>[] = [];
    try {
      for (let i = 0; i < count; i++) held.push(await tryListen(base + i));
      return base;
    } catch {
      // one of them is taken - try another base
    } finally {
      await Promise.all(held.map((s) => new Promise((r) => s.close(r))));
    }
  }
  throw new Error(`findFreePortRange(): no run of ${count} free ports found`);
}

export function stopTestRoom(room: RoomServer): void {
  room.stop();
}

/** Default give-up time for waitUntil() and ProtocolClient.waitFor(). Generous on purpose:
 * both resolve the moment their condition holds, so this never slows a passing test - it only
 * bounds how long a genuinely broken one hangs. The full suite runs every test file in its own
 * process at once, and under that load a login round trip has been seen to take just over 2s,
 * which the old 2s/3s defaults reported as spurious failures in unrelated tests. */
export const DEFAULT_WAIT_TIMEOUT_MS = 10_000;

/** Polls `predicate` every 5ms until it returns true or `timeoutMs` elapses. Used instead
 * of a fixed `setTimeout`/sleep throughout this test suite's async server startup and
 * packet-exchange helpers, so tests run as fast as the server actually responds rather than
 * a conservative fixed delay, and don't flake under load. */
export function waitUntil(predicate: () => boolean | Promise<boolean>, timeoutMs = DEFAULT_WAIT_TIMEOUT_MS): Promise<void> {
  return new Promise((resolve, reject) => {
    const start = Date.now();
    const tick = (): void => {
      Promise.resolve(predicate()).then((done) => {
        if (done) {
          resolve();
          return;
        }
        if (Date.now() - start > timeoutMs) {
          reject(new Error(`waitUntil() timed out after ${timeoutMs}ms`));
          return;
        }
        setTimeout(tick, 5);
      }, reject);
    };
    tick();
  });
}
