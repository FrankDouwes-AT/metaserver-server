/**
 * The site's room chat: one membership per logged-in account, in one
 * room of one game. A member is a real RoomConnection over a WebTransport; this gateway enters and
 * removes it, hands its events to the open SSE streams (api/routes/chat.ts), and keeps it alive only as
 * long as a stream is open or a short grace period and the account stays unlocked.
 */

import { ensureScoreSet } from '../db/scoreSets';
import { banHasExpired } from '../db/bans';
import { APPLICATION_TYPE_BY_NAME } from '../protocol/constants';
import { roomName } from '../rooms/roomNames';
import { WebTransport } from '../rooms/webTransport';
import { webAvailableRooms, webRoomAdmission } from './webRoomAdmission';
import { buildWebMemberJoin, webChatMessage } from './webRoomMember';
import type { RoomConnection } from '../rooms/RoomConnection';
import type { RoomServer } from '../rooms/RoomServer';
import type { GameName, PlayerRecord, RoomInfo, WebRoomAdmissionInput, WebRoomEvent, WebRoomGatewayOptions, WebRoomSayResult, WebRoomSink } from '../types';

/** How long a member with no open stream stays (covers a reload or a move to another page). */
export const WEB_ROOM_GRACE_MS = 15_000;
/** How often every member's account and session are checked again. */
export const WEB_ROOM_RECHECK_MS = 60_000;
/** The chat rate limit: at most WEB_SAY_LINES lines (chat or commands) in any WEB_SAY_WINDOW_MS. The room has none for
 * clients; this one is the site's, since a script can POST much faster than anyone types. */
export const WEB_SAY_LINES = 5;
export const WEB_SAY_WINDOW_MS = 5_000;

const LOCKED_MESSAGE = 'Your account is locked.';
const TOO_FAST_MESSAGE = 'You are sending too fast. Wait a few seconds.';

interface Member {
  playerId: number;
  game: GameName;
  roomId: number;
  room: RoomServer;
  conn: RoomConnection;
  transport: WebTransport;
  graceTimer: ReturnType<typeof setTimeout> | undefined;
  sinks: Set<WebRoomSink>;
  /** When the lines in the current rate-limit window were sent, oldest first. */
  saidAt: number[];
}

export class WebRoomGateway {
  private readonly members = new Map<number, Member>();
  private readonly recheckTimer: ReturnType<typeof setInterval>;
  private closed = false;

  constructor(private readonly options: WebRoomGatewayOptions) {
    this.recheckTimer = setInterval(() => this.recheckMembers(), options.recheckMs ?? WEB_ROOM_RECHECK_MS);
    this.recheckTimer.unref();
  }

  /** How many accounts are in a room as site members (the Server page's restart cost). */
  get memberCount(): number {
    return this.members.size;
  }

  /** The room and game the account is in as a site member, if any. */
  current(playerId: number): { roomId: number; game: GameName } | undefined {
    const member = this.members.get(playerId);
    return member && { roomId: member.roomId, game: member.game };
  }

  /** The rooms the picker offers: what userd would send this account logging in with `game`'s client. */
  availableRooms(player: PlayerRecord, game: GameName): RoomInfo[] {
    return webAvailableRooms(this.admissionInput(), player, game);
  }

  private admissionInput(): WebRoomAdmissionInput {
    const { db, liveRooms, loginPolicy } = this.options;
    return {
      loginsClosed: loginPolicy.loginsClosed,
      registrations: [...db.liveRooms.values()],
      roomListPolicy: db.roomListPolicy,
      testRosterRoom: db.testRosterRoom,
      room: (roomId) => liveRooms.get(roomId),
    };
  }

  // ------------------------------------------------------------------------------------
  // membership
  // ------------------------------------------------------------------------------------

  /** Enters `player` into room `roomId` as a member of `game`, leaving a room they are in first. */
  join(player: PlayerRecord, game: GameName, roomId: number): { ok: true } | { ok: false; reason: string } {
    if (this.closed) return { ok: false, reason: 'The server is shutting down.' };
    const existing = this.members.get(player.playerId);
    if (existing && existing.roomId === roomId && existing.game === game) {
      return { ok: true };
    }

    // Logging in with a game creates its score set (UserServer); so does a first join with it.
    const { db } = this.options;
    ensureScoreSet(player, game, db.players.countWithScores(game) + 1);
    db.players.update(player);

    // Checked before leaving the current room, so a refused switch keeps the member where they are.
    const admission = webRoomAdmission(this.admissionInput(), player, game, roomId);
    if (!admission.ok) return admission;
    if (existing) existing.room.leave(existing.conn);

    const room = this.options.liveRooms.get(roomId)!;
    const transport = new WebTransport();
    const joined = room.joinWebMember(transport, buildWebMemberJoin(player, game));
    if ('refused' in joined) return { ok: false, reason: joined.refused };

    const member: Member = { playerId: player.playerId, game, roomId, room, conn: joined.conn, transport, graceTimer: undefined, sinks: new Set(), saidAt: [] };
    this.members.set(player.playerId, member);
    transport.onClose(() => this.forget(member));
    this.rememberRoomListContext(player, game);
    // No stream yet: the page opens one right after this answer, within the grace period.
    this.startGrace(member);
    return { ok: true };
  }

  /** The room-list push RsPlayerEnterRoom triggers needs the account's context; a client login overwrites it. */
  private rememberRoomListContext(player: PlayerRecord, game: GameName): void {
    const { roomListContexts } = this.options.db;
    if (roomListContexts.get(player.playerId)?.game === game) return;
    roomListContexts.set(player.playerId, { applicationType: APPLICATION_TYPE_BY_NAME[game]!, game, countryCode: player.countryCode, loginName: player.login, isDemo: false });
  }

  /** The member is gone (kicked, left, room stopped): end its streams, drop the bookkeeping. */
  private forget(member: Member): void {
    clearTimeout(member.graceTimer);
    if (this.members.get(member.playerId) === member) this.members.delete(member.playerId);
    for (const sink of [...member.sinks]) sink.end();
    member.sinks.clear();
  }

  /** The member leaves (their own request, a logout). */
  leave(playerId: number): void {
    const member = this.members.get(playerId);
    if (member) member.room.leave(member.conn);
  }

  /** A logout removes the membership. */
  leaveAll(playerId: number): void {
    this.leave(playerId);
  }

  // ------------------------------------------------------------------------------------
  // streams
  // ------------------------------------------------------------------------------------

  /** Opens a stream for the account's member: the snapshot, the join notices, then every event. Returns
   * the function that closes it, or undefined when the account is not in a room. */
  attach(playerId: number, sink: WebRoomSink): (() => void) | undefined {
    const member = this.members.get(playerId);
    if (!member) return undefined;
    clearTimeout(member.graceTimer);
    member.graceTimer = undefined;
    member.sinks.add(sink);
    const { room, transport } = member;
    sink.send('snapshot', {
      room: { id: member.roomId, name: roomName(member.roomId), muted: room.isMuted },
      self: { playerId },
      players: transport.currentPlayers(),
      games: transport.currentGames(),
    });
    for (const text of transport.joinNotices) sink.send('system', { type: 'system', text });
    const unsubscribe = transport.subscribe((event: WebRoomEvent) => {
      sink.send(event.type, event);
      if (event.type === 'left') sink.end();
    });
    return () => {
      unsubscribe();
      member.sinks.delete(sink);
      if (member.sinks.size === 0 && this.members.get(playerId) === member) this.startGrace(member);
    };
  }

  private startGrace(member: Member): void {
    clearTimeout(member.graceTimer);
    member.graceTimer = setTimeout(() => {
      member.graceTimer = undefined;
      if (member.sinks.size === 0) member.room.leave(member.conn);
    }, this.options.graceMs ?? WEB_ROOM_GRACE_MS);
  }

  // ------------------------------------------------------------------------------------
  // chat
  // ------------------------------------------------------------------------------------

  /** A line (or, with `privateTo`, a private message) from the account's member. */
  say(player: PlayerRecord, text: string, selectedPlayerId: number | undefined, privateTo: number | undefined): WebRoomSayResult {
    const member = this.members.get(player.playerId);
    if (!member) return { ok: false, reason: 'You are not in a room.' };
    if (this.endedReason(member)) return { ok: false, reason: this.endedReason(member)! };
    const chat = webChatMessage(player, text, privateTo ?? selectedPlayerId);
    if (!chat) return { ok: false, reason: 'Nothing to send.' };
    // Only lines that are sent count, so a refused one doesn't push the window on.
    const now = (this.options.now ?? Date.now)();
    member.saidAt = member.saidAt.filter((at) => at > now - WEB_SAY_WINDOW_MS);
    if (member.saidAt.length >= WEB_SAY_LINES) return { ok: false, reason: TOO_FAST_MESSAGE, rateLimited: true };
    member.saidAt.push(now);
    member.room.chatFrom(member.conn, chat, privateTo === undefined ? undefined : { targetPlayerId: privateTo, localEcho: true });
    return { ok: true };
  }

  // ------------------------------------------------------------------------------------
  // session re-check
  // ------------------------------------------------------------------------------------

  private endedReason(member: Member): string | undefined {
    const { db } = this.options;
    const player = db.players.findById(member.playerId);
    if (!player || (player.isBanned && !banHasExpired(player))) return LOCKED_MESSAGE;
    return undefined;
  }

  /** Removes every member whose account is gone or locked, the backstop for what the immediate
   * paths (ban, the web's logout calling leave) don't cover. */
  recheckMembers(): void {
    for (const member of [...this.members.values()]) {
      const reason = this.endedReason(member);
      if (reason) member.transport.closeWith(reason);
    }
  }

  /** Server shutdown: ends every stream and timer (an open SSE response would otherwise keep the process alive). */
  close(): void {
    this.closed = true;
    clearInterval(this.recheckTimer);
    for (const member of [...this.members.values()]) {
      member.transport.closeWith('The server is shutting down.');
    }
  }
}
