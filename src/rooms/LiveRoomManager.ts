/**
 * Starts and tracks every RoomServer this userd process is actually serving, in-process. Since a RoomServer's
 * "connection back to userd" is just a socket, there's nothing stopping it from pointing at 127.0.0.1 and the same
 * process's own RoomLinkServer - this class does exactly that, so the database (db/roomsStore.ts's `rooms` table) is
 * the only thing that needs to describe a room; nothing further needs to be launched by hand.
 *
 * Two entry points, both used by index.ts:
 * - `start()`: at boot, one RoomServer per row already in the database.
 * - `startRoom(entry)`: right after webadmin/httpAdminServer.ts's "register a new room" form
 *   persists a new row, so it goes live immediately instead of needing a restart.
 *
 * Takes live references to RoomLinkServer/GameSearchServer rather than plain port numbers so
 * it works whether those are fixed (production) or OS-assigned and not yet resolved at
 * construction time (tests, which build every server up front and .listen() them together -
 * see test/helpers/testHarness.ts) - their `.port` getters are only read once a room is
 * actually about to start, never captured early.
 */

import { RoomServer } from './RoomServer';
import { roomLabel } from './roomNames';
import type { LiveRoomManagerOptions, RoomListEntry, RoomRestartState } from '../types';

export const DEFAULT_MAXIMUM_PLAYERS_PER_ROOM = 40;
/** A room that fails to start is tried again after 5 s, 10 s, 20 s ... up to 5 minutes. */
export const ROOM_RESTART_BASE_MS = 5_000;
export const ROOM_RESTART_MAX_MS = 5 * 60_000;
/** A failure this long after the previous one starts the backoff again: the room was up in between. */
export const ROOM_RESTART_RESET_MS = 10 * 60_000;

export class LiveRoomManager {
  private readonly rooms = new Map<number, RoomServer>();
  /** Rooms that went down and wait to be started again (scheduleRestart). */
  private readonly restarts = new Map<number, RoomRestartState & { timer: NodeJS.Timeout | undefined; failedAt: number }>();

  constructor(private readonly options: LiveRoomManagerOptions) {}

  /** Starts one RoomServer per entry already in the database - call once, at userd startup.
   * A room that can't start (see portFor()) is logged and skipped, so one bad row doesn't
   * keep every room after it offline. */
  start(entries: RoomListEntry[]): void {
    for (const entry of entries) {
      try {
        this.startRoom(entry);
      } catch (err) {
        console.error(`room ${roomLabel(entry.roomId)} not started: ${(err as Error).message}`);
      }
    }
  }

  isRunning(roomId: number): boolean {
    return this.rooms.has(roomId);
  }

  /** The player port a room will listen on. With a base port it's basePort + roomId,
   * so it's the same at every start and can be forwarded through NAT. The original used
   * FIRST_ROOM_LISTENING_PORT + the room's index in rooms.lst and moved on to the next port
   * when one was busy (roomd_new.c:1343-1365). Keying on roomId instead keeps every port
   * stable when the web admin registers a room with a lower id, and there's deliberately no
   * fall-through to another port: a room that silently moved would break the forward. With
   * the default rooms 0-3 this gives the original's 6335-6338. Throws if the result isn't a
   * valid port. Without a base port it's 0 (OS-assigned, see net/resolvedPort.ts). */
  portFor(roomId: number): number {
    const base = this.options.basePort ?? 0;
    if (base === 0) return 0;
    const port = base + roomId;
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      throw new Error(`room ${roomId}'s port ${base} + ${roomId} = ${port} is outside 1-65535 (check ROOM_BASE_PORT)`);
    }
    return port;
  }

  /** A room's player limit: its own maximumPlayers if it has one, else the global
   * MAXIMUM_PLAYERS_PER_ROOM, else the original's DEFAULT_MAXIMUM_PLAYERS_PER_ROOM (40). The
   * original set it per roomd process with `-m` (roomd_new.c:220-222); its MULTI_ROOM mode
   * gave every room the default. */
  maximumPlayersFor(entry: RoomListEntry): number {
    return entry.maximumPlayers ?? this.options.maximumPlayers ?? DEFAULT_MAXIMUM_PLAYERS_PER_ROOM;
  }

  /** Starts a single room on portFor(roomId). A duplicate roomId (already running) is a
   * no-op rather than an error, since a fresh install's DEFAULT_ROOMS seed and a
   * webadmin-registered room both funnel through here. A room whose port can't be bound
   * stops itself and is forgotten here, and is started again after a backoff (scheduleRestart). */
  startRoom(entry: RoomListEntry): void {
    if (this.rooms.has(entry.roomId)) return;
    // Started by hand (or by its own retry) while a retry was pending: the retry is dropped, the backoff kept.
    const pending = this.restarts.get(entry.roomId);
    if (pending) {
      clearTimeout(pending.timer);
      pending.timer = undefined;
    }

    const room = new RoomServer({
      entry,
      playerPort: this.portFor(entry.roomId),
      playerHost: this.options.playerHost,
      userdHost: '127.0.0.1',
      userdRoomPort: this.options.roomLinkServer.port,
      roomPassword: this.options.roomPassword,
      tokenSecret: this.options.tokenSecret,
      maximumPlayers: this.maximumPlayersFor(entry),
      gameSearchHost: this.options.gameSearchServer ? '127.0.0.1' : undefined,
      gameSearchPort: this.options.gameSearchServer?.port,
      onListenError: () => {
        if (this.rooms.get(entry.roomId) !== room) return;
        this.rooms.delete(entry.roomId);
        this.scheduleRestart(entry);
      },
      filmsDir: this.options.filmsDir,
      maxPendingPerHost: this.options.maxPendingPerHost,
    });
    room.start();
    this.rooms.set(entry.roomId, room);
  }

  /** Stops and forgets a running room, disconnecting its players, and cancels a pending restart of it;
   * a no-op if it isn't running. */
  stopRoom(roomId: number): void {
    this.cancelRestart(roomId);
    this.rooms.get(roomId)?.stop();
    this.rooms.delete(roomId);
  }

  /** The admin's Restart: stop the room (only its players are dropped) and start it again at once. */
  restartRoom(entry: RoomListEntry): void {
    this.stopRoom(entry.roomId);
    this.restarts.delete(entry.roomId);
    this.startRoom(entry);
  }

  /** A room that is down and scheduled to start again, if any (the Rooms page's status). */
  pendingRestart(roomId: number): RoomRestartState | undefined {
    const pending = this.restarts.get(roomId);
    return pending?.timer ? { attempt: pending.attempt, dueAt: pending.dueAt } : undefined;
  }

  /** A room went down on its own (its port couldn't be bound): start it again after a backoff that
   * doubles per failure, capped, and starts over once the room had been up restartResetMs. */
  private scheduleRestart(entry: RoomListEntry): void {
    const now = Date.now();
    const previous = this.restarts.get(entry.roomId);
    const attempt = previous && now - previous.failedAt < (this.options.restartResetMs ?? ROOM_RESTART_RESET_MS) ? previous.attempt + 1 : 1;
    const delay = Math.min((this.options.restartBaseMs ?? ROOM_RESTART_BASE_MS) * 2 ** (attempt - 1), this.options.restartMaxMs ?? ROOM_RESTART_MAX_MS);
    const timer = setTimeout(() => {
      const state = this.restarts.get(entry.roomId);
      if (state) state.timer = undefined;
      try {
        this.startRoom(entry);
      } catch (err) {
        console.error(`room ${roomLabel(entry.roomId)} not restarted: ${(err as Error).message}`);
      }
    }, delay);
    this.restarts.set(entry.roomId, { attempt, dueAt: now + delay, failedAt: now, timer });
    console.warn(`room ${roomLabel(entry.roomId)} is down, restarting in ${Math.round(delay / 1000)} s (attempt ${attempt})`);
  }

  private cancelRestart(roomId: number): void {
    clearTimeout(this.restarts.get(roomId)?.timer);
    this.restarts.delete(roomId);
  }

  /** The running room with this id, if any. */
  get(roomId: number): RoomServer | undefined {
    return this.rooms.get(roomId);
  }

  /** FILMS_DIR - where Films rooms save their films (rooms/filmStore.ts), or undefined. */
  get filmsDir(): string | undefined {
    return this.options.filmsDir;
  }

  /** Tells a running room its Films flag changed (DbContext.setRoomFilms stores it). A game
   * already being filmed keeps recording; the flag decides whether the next game is. */
  setFilms(roomId: number, films: boolean): void {
    this.rooms.get(roomId)?.setFilms(films);
  }

  stop(): void {
    for (const pending of this.restarts.values()) clearTimeout(pending.timer);
    this.restarts.clear();
    for (const room of this.rooms.values()) room.stop();
    this.rooms.clear();
  }
}
