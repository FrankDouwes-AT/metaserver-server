/**
 * Shared state for the whole userd process: the player/order/MOTD/rooms/tournaments database and the
 * live registry of rooms currently connected over the room-link socket. One instance is
 * created in index.ts and handed to UserServer, RoomLinkServer, WebAdminServer and
 * LiveRoomManager alike, mirroring how the original userd_new is a single process with all
 * of this in shared globals.
 */

import { RERANK_CHUNK_OWNERS, recomputeRankingsInChunks } from '../db/rankingRecompute';
import type { DatabaseSync } from 'node:sqlite';
import { openDatabase, withTransaction } from '../db/database';
import { computeGameScoringAverages } from '../db/gameEvaluator';
import { computeStatsRankSummary } from '../db/statsRankSummary';
import { MotdStore } from '../db/motdStore';
import { MinimumVersionStore } from '../db/minimumVersionStore';
import { OrderStore } from '../db/orderStore';
import { PlayerStore } from '../db/playerStore';
import { DEFAULT_ROOMS, RoomsStore } from '../db/roomsStore';
import { ScoredGameStore } from '../db/scoredGameStore';
import { ScoreHistoryStore } from '../db/scoreHistoryStore';
import { secureStoredSecrets } from '../db/secretsAtRest';
import { PASSWORD_ENCRYPTION_ENABLED } from '../auth/constants';
import { DEFAULT_ROOM_LIST_POLICY } from '../rooms/roomDefaults';
import { EventFeed } from '../api/EventFeed';
import { RoomRosterStore } from '../db/roomRosterStore';
import { MapScoreFactorStore } from '../db/mapScoreFactorStore';
import type { GameName, GameScoringAverages, MetaserverPaths, PlayerRoomListContext, RoomListEntry, RoomListPolicy, RoomRegistration, RosterRoomTest, StatsRankSummary } from '../types';

export class DbContext {
  private readonly database: DatabaseSync;
  readonly players: PlayerStore;
  readonly orders: OrderStore;
  readonly motd: MotdStore;
  readonly minimumVersions: MinimumVersionStore;
  readonly rooms: RoomsStore;
  /** What happened (games scored, opened, closed), for the JSON API's event feed (api/EventFeed.ts). */
  readonly events = new EventFeed();
  readonly rosters: RoomRosterStore;
  readonly mapFactors: MapScoreFactorStore;
  readonly scoredGames: ScoredGameStore;
  readonly scoreHistory: ScoreHistoryStore;
  /** How many stored passwords opening this database just encrypted (db/secretsAtRest.ts);
   * non-zero only on the first start after encryption at rest shipped. */
  readonly encryptedSecretCount: number;
  /** Whether stored passwords are encrypted (PASSWORD_ENCRYPTION_ENABLED, or the override). */
  readonly passwordEncryption: boolean;
  /** The Elo scoring's per-bucket active-player averages ( computed from the database at startup, then replaced on every rerank pass
   * (index.ts's scheduleRankingRecompute callback), so they only move every 15 minutes. */
  scoringAverages: GameScoringAverages;
  /** The same per game over the orders' sets, the divisor of an order game (db/orderGame.ts). */
  orderScoringAverages: GameScoringAverages;
  /** When the last rerank pass finished (unix seconds), 0 before the first . */
  lastRerankAt = 0;
  /** Each game's Stats summary since the last rerank (statsRankSummary below). */
  private readonly statsRankSummaries = new Map<GameName, StatsRankSummary>();
  /** Rooms currently registered over the room-link socket, keyed by roomId. Populated by
   * RoomLinkServer, read by UserServer when building a login's _room_list_packet. */
  readonly liveRooms = new Map<number, RoomRegistration>();
  /** Which rooms new players are steered to first in their room list (rooms/availability.ts). */
  readonly roomListPolicy: RoomListPolicy;
  /** Each real account's most recent login's room-list filter inputs, keyed by playerId - set
   * by UserServer at login, read by RoomLinkServer to re-send that player's room list while
   * they sit in a room. In-memory only, like the original's pending app-type list. */
  readonly roomListContexts = new Map<number, PlayerRoomListContext>();
  /** Who is online right now: the original's `online_player_data[].logged_in_flag`
   * (users_new/users.c), a runtime-only flag, never persisted and never derived from
   * PlayerRecord.roomId. roomId can't tell "in room 0" from "offline", since room 0 is a real
   * room, and like the original it keeps the last room after a player leaves. Written by
   * RoomLinkServer (RsPlayerEnterRoom/RsPlayerLeaveRoom, and a room's connection dropping);
   * read there and by the HTML web admin's player status. */
  readonly onlinePlayerIds = new Set<number>();
  /** Room access for a room with a roster (db/roomRosterStore.ts), for findPlayerAvailableRooms. */
  readonly testRosterRoom: RosterRoomTest = (playerId, roomId) => this.rosters.canEnterRoom(playerId, roomId);

  private rerankInFlight: Promise<void> | undefined;
  private rerankStopped = false;

  constructor(paths: MetaserverPaths) {
    this.roomListPolicy = paths.roomListPolicy ?? DEFAULT_ROOM_LIST_POLICY;
    const passwordEncryption = paths.passwordEncryption ?? PASSWORD_ENCRYPTION_ENABLED;
    if (passwordEncryption && !paths.passwordKey) throw new Error('password encryption is on, but no password key was given');
    // null: encryption off, the password columns hold plaintext.
    const passwordKey = passwordEncryption ? paths.passwordKey! : null;
    this.database = openDatabase(paths.databaseFile);
    // Before any store reads a password: encrypts a database from before encryption at rest,
    // stops startup on a key that doesn't match, and refuses an encrypted database while
    // encryption is off (db/secretsAtRest.ts).
    try {
      this.encryptedSecretCount = secureStoredSecrets(this.database, passwordKey);
    } catch (err) {
      this.database.close();
      throw err;
    }
    this.passwordEncryption = passwordEncryption;
    this.players = new PlayerStore(this.database, passwordKey);
    this.orders = new OrderStore(this.database, passwordKey);
    this.motd = new MotdStore(this.database);
    this.minimumVersions = new MinimumVersionStore(this.database);
    this.rooms = new RoomsStore(this.database);
    this.rosters = new RoomRosterStore(this.database);
    this.mapFactors = new MapScoreFactorStore(this.database);
    this.scoredGames = new ScoredGameStore(this.database);
    this.scoreHistory = new ScoreHistoryStore(this.database);
    this.scoringAverages = computeGameScoringAverages(this.players.all());
    this.orderScoringAverages = computeGameScoringAverages(this.orders.all());
    this.rooms.seedIfEmpty(paths.seedRooms ?? DEFAULT_ROOMS);
  }

  /** The result of a rerank pass (db/rankingRecompute.ts): the new Elo averages, and when. The first pass of each UTC
   * day (the startup pass included) also takes the day's rank snapshot; every pass
   * moves the leaderboards' ▲/▼, which compare the live rank with a week-old snapshot. The web pages' cache goes stale (served once more while recomputed). */
  /** A rerank pass with chunked writes (db/rankingRecompute.ts), then applyRerank. One pass at a time:
   * a call while one runs gets that pass's promise. Ends quietly after stopRerank(). */
  rerank(): Promise<void> {
    this.rerankInFlight ??= recomputeRankingsInChunks(this.players, this.orders, RERANK_CHUNK_OWNERS, () => this.rerankStopped)
      .then((averages) => {
        if (averages && !this.rerankStopped) this.applyRerank(averages);
      })
      .finally(() => {
        this.rerankInFlight = undefined;
      });
    return this.rerankInFlight;
  }

  /** Shutdown: a pass in flight stops before its next chunk. */
  stopRerank(): void {
    this.rerankStopped = true;
  }

  applyRerank(averages: GameScoringAverages): void {
    this.scoringAverages = averages;
    this.orderScoringAverages = computeGameScoringAverages(this.orders.all());
    this.lastRerankAt = Math.floor(Date.now() / 1000);
    this.scoreHistory.takeRankSnapshots(this.lastRerankAt);
    this.scoreHistory.ranksChanged();
    this.statsRankSummaries.clear();
    this.events.emit('scores.reranked', { at: this.lastRerankAt });
  }

  /** The Stats dialog's server-wide part for `game` (db/statsRankSummary.ts): computed on first use after a rerank and kept
   * until the next one, like castes and numerical ranks. */
  statsRankSummary(game: GameName): StatsRankSummary {
    let summary = this.statsRankSummaries.get(game);
    if (!summary) this.statsRankSummaries.set(game, (summary = computeStatsRankSummary(this.players, this.orders, game)));
    return summary;
  }

  get roomsList(): RoomListEntry[] {
    return this.rooms.all();
  }

  findRoomListEntry(roomId: number): RoomListEntry | undefined {
    return this.rooms.find(roomId);
  }

  /** Persists a new room (webadmin/httpAdminServer.ts's room-create form) into the shared
   * database - see db/roomsStore.ts. Callers that also want it actually serving players
   * immediately, not just visible in the room list, pass the same entry to
   * rooms/LiveRoomManager.ts's startRoom() right after this returns */
  addRoomListEntry(entry: RoomListEntry): void {
    this.rooms.add(entry);
  }

  /** Deletes a room from the directory (webadmin's Delete button); false if there's no such
   * room. The running RoomServer is stopped separately (LiveRoomManager.stopRoom). */
  removeRoomListEntry(roomId: number): boolean {
    return this.rooms.remove(roomId);
  }

  /** Turns a room's Films flag on or off, in the database and in userd's
   * live registration, so the next room list a client gets already shows it. The running
   * RoomServer is told separately (LiveRoomManager.setFilms). False if there's no such room. */
  setRoomFilms(roomId: number, films: boolean): boolean {
    if (!this.rooms.setFilms(roomId, films)) return false;
    const live = this.liveRooms.get(roomId);
    if (live) live.entry = { ...live.entry, films };
    return true;
  }

  isRoomMuted(roomId: number): boolean {
    return this.rooms.isMuted(roomId);
  }

  /** Persists a room's `.mute` state (db/roomsStore.ts); false if there's no such room. */
  setRoomMuted(roomId: number, muted: boolean): boolean {
    return this.rooms.setMuted(roomId, muted);
  }

  /** Runs `fn` in one SQLite transaction, every store write inside it included - see
   * db/database.ts's withTransaction. */
  transaction<T>(fn: () => T): T {
    return withTransaction(this.database, fn);
  }

  /** Releases the SQLite file handle - see UserServer.close()'s doc comment (and this
   * project's graceful-shutdown convention in) for why every
   * server/resource this project owns gets an explicit close path. */
  close(): void {
    this.database.close();
  }
}
