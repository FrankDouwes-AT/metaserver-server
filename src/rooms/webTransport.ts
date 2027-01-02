/**
 * A site visitor's membership of a room (the other RoomTransport, besides socketTransport.ts). The room
 * treats the member as any RoomConnection and writes the same packets a Myth client would get;
 * this decodes each into a JSON WebRoomEvent for the member's open streams (SSE, webadmin/webRooms.ts)
 * and keeps the room as the member sees it (players, games), which is the snapshot a new stream starts from.
 * Nothing is ever received from the browser as a packet: the site acts through RoomServer's methods.
 */

import { nextConnectionId } from './socketTransport';
import { CHAT_MESSAGE_DIRECTED_FLAG, AUX_PLAYER_BUNGIE_ICON, AUX_PLAYER_IS_ADMIN, gameTypeName } from '../protocol/constants';
import { decodeMessageOfTheDayData, decodeRoomListData, decodeYouJustGotBlammedSuckaData } from '../protocol/packets';
import {
  decodeChatMessageData,
  decodeDirectedMessageData,
  decodeGameDescription,
  decodeGameListData,
  decodeGameMaximumPlayers,
  decodeGameMaximumTeams,
  decodeGameTimeLimit,
  decodeMythPlayerAppearance,
  decodePlayerListData,
  extractScreenName,
} from '../protocol/roomProtocol';
import { ListVerb, PacketType } from '../types';
import type {
  GameListEntry,
  GameName,
  PlayerListEntry,
  RawPacket,
  RgbColor,
  RoomTransport,
  WebChatLine,
  WebGameState,
  WebRoomEvent,
  WebRoomGame,
  WebRoomGameCard,
  WebRoomPlayer,
} from '../types';
import type { TrafficCaptureLog } from '../trafficCapture';

const NO_COLOR: RgbColor = { red: 0, green: 0, blue: 0, flags: 0 };
const NO_GAME_STATE: WebGameState = { started: false, ranked: false, playerIds: [] };
const TICKS_PER_SECOND = 30;

export class WebTransport implements RoomTransport {
  readonly id = nextConnectionId();
  readonly remoteAddress = 'web';
  /** A site member is never a reachable game host, and has no address a token is pinned to. */
  readonly host = 0;
  readonly capture: TrafficCaptureLog | null = null;
  readonly isWebMember = true;
  sessionKey: Buffer | null = null;

  /** Called once when the membership ends (the room drops the member, the gateway forgets it). */
  private readonly closeListeners: (() => void)[] = [];

  private onActivity: () => void = () => {};
  private readonly streams = new Set<(event: WebRoomEvent) => void>();
  private readonly players = new Map<number, WebRoomPlayer>();
  private games: WebRoomGame[] = [];
  private readonly gameStates = new Map<number, WebGameState>();
  private closed = false;
  private leftSent = false;
  /** True while the join is in progress: the system notices then are the join notices. */
  joining = true;
  /** The welcome, MOTD and other notices the room sent while joining, for every stream's start. */
  readonly joinNotices: string[] = [];
  /** The member's own player id, to tell their own echo from a whisper to them. */
  selfPlayerId = 0;
  /** The game the member plays: the game-type names are Myth II's. */
  game: GameName | undefined;

  listen(_onPacket: (packet: RawPacket) => boolean, onActivity: () => void): void {
    this.onActivity = onActivity;
  }

  // ------------------------------------------------------------------------------------
  // streams
  // ------------------------------------------------------------------------------------

  get streamCount(): number {
    return this.streams.size;
  }

  onClose(listener: () => void): void {
    this.closeListeners.push(listener);
  }

  /** Delivers every later event to `stream`; returns the unsubscribe. */
  subscribe(stream: (event: WebRoomEvent) => void): () => void {
    this.streams.add(stream);
    return () => this.streams.delete(stream);
  }

  /** The room now, as the member sees it. */
  currentPlayers(): WebRoomPlayer[] {
    return [...this.players.values()];
  }

  currentGames(): WebRoomGameCard[] {
    return this.games.map((game) => ({ ...game, ...(this.gameStates.get(game.gameId) ?? NO_GAME_STATE) }));
  }

  /** The room's word on a game's state (started, roster, ranked): not on the wire, so the room tells site members directly. */
  applyGameState(gameId: number, state: WebGameState): void {
    this.gameStates.set(gameId, state);
    if (this.games.some((game) => game.gameId === gameId)) this.emit({ type: 'games', games: this.currentGames() });
  }

  private emit(event: WebRoomEvent): void {
    for (const stream of [...this.streams]) stream(event);
  }

  // ------------------------------------------------------------------------------------
  // RoomTransport
  // ------------------------------------------------------------------------------------

  send(type: PacketType, body: Buffer): void {
    switch (type) {
      case PacketType.Keepalive:
        // A member with a stream open is alive; one without is left to the room's ping count and the gateway's grace timer.
        if (this.streams.size > 0) this.onActivity();
        break;
      case PacketType.MessageOfTheDay: {
        const text = decodeMessageOfTheDayData(body);
        if (this.joining) this.joinNotices.push(text);
        else this.emit({ type: 'system', text });
        break;
      }
      case PacketType.PlayerList:
        for (const { verb, player } of decodePlayerListData(body)) this.applyPlayer(verb, toWebPlayer(player));
        break;
      case PacketType.GameList:
        this.applyGames(decodeGameListData(body));
        break;
      case PacketType.RoomBroadcast:
        this.receiveBroadcast(body);
        break;
      case PacketType.DirectedData:
        this.receiveWhisper(body);
        break;
      case PacketType.RoomList:
        this.emit({ type: 'rooms', rooms: decodeRoomListData(body) });
        break;
      case PacketType.YouJustGotBlammedSucka:
        this.emitLeft(decodeYouJustGotBlammedSuckaData(body));
        break;
      default:
        break; // everything else is for a game client (login replies, buddy lists, ...)
    }
  }

  private emitLeft(reason: string): void {
    if (this.leftSent) return;
    this.leftSent = true;
    this.emit({ type: 'left', reason });
  }

  disconnect(): void {
    this.close();
  }

  destroy(reason?: string): void {
    if (reason) this.emitLeft(reason);
    this.close();
  }

  private close(): void {
    if (this.closed) return;
    this.closed = true;
    this.emitLeft('You left the room.');
    for (const listener of this.closeListeners) listener();
  }

  /** Ends the membership with a reason the page shows (the room stopping, a ban found by a recheck). */
  closeWith(reason: string): void {
    this.emitLeft(reason);
    this.close();
  }

  // ------------------------------------------------------------------------------------
  // decoding
  // ------------------------------------------------------------------------------------

  private applyPlayer(verb: ListVerb, player: WebRoomPlayer): void {
    if (verb === ListVerb.Delete) {
      this.players.delete(player.playerId);
      this.emit({ type: 'player-remove', player });
      return;
    }
    const known = this.players.has(player.playerId);
    this.players.set(player.playerId, player);
    this.emit({ type: known || verb === ListVerb.Change ? 'player-change' : 'player-add', player });
  }

  private applyGames(updates: { verb: ListVerb; game: GameListEntry }[]): void {
    for (const { verb, game } of updates) {
      const web = toWebGame(game, this.game === 'MYTH2');
      this.games = this.games.filter((g) => g.gameId !== web.gameId);
      if (verb !== ListVerb.Delete) this.games.push(web);
      else this.gameStates.delete(web.gameId);
    }
    this.emit({ type: 'games', games: this.currentGames() });
  }

  private receiveBroadcast(body: Buffer): void {
    const chat = decodeChatMessageData(body);
    const directed = (chat.flags & CHAT_MESSAGE_DIRECTED_FLAG) !== 0;
    // The room relays every chat to everyone; a line aimed at one player is for that player and the sender only
    // (the Myth client does the same filtering).
    if (directed && chat.selectedPlayerId !== this.selfPlayerId && chat.playerId !== this.selfPlayerId) return;
    this.emit({ type: 'chat', line: toChatLine(chat), directed, private: false });
  }

  private receiveWhisper(body: Buffer): void {
    const chat = decodeDirectedMessageData(body);
    const own = chat.playerId === this.selfPlayerId;
    this.emit({ type: 'chat', line: toChatLine(chat), directed: false, private: true, ...(own ? { to: chat.targetPlayerId } : {}) });
  }
}

function toChatLine(chat: { playerId: number; playerName: string; message: string; color: RgbColor }): WebChatLine {
  return { playerId: chat.playerId, name: chat.playerName, text: chat.message, color: chat.color };
}

function toWebPlayer(entry: PlayerListEntry): WebRoomPlayer {
  const appearance = decodeMythPlayerAppearance(entry.playerData);
  return {
    playerId: entry.playerId,
    name: appearance?.name ?? extractScreenName(entry.playerData) ?? '',
    teamName: appearance?.teamName ?? '',
    primaryColor: appearance?.primaryColor ?? NO_COLOR,
    secondaryColor: appearance?.secondaryColor ?? NO_COLOR,
    iconIndex: appearance?.iconIndex ?? 0,
    caste: entry.caste,
    order: entry.order,
    isAdmin: (entry.flags & AUX_PLAYER_IS_ADMIN) !== 0,
    isBungieEmployee: (entry.flags & AUX_PLAYER_BUNGIE_ICON) !== 0,
  };
}

/** A game-list entry as the site reads it. */
export function toWebGame(game: GameListEntry, namesGameType: boolean): WebRoomGame {
  const { gameName, mapName, scoring } = decodeGameDescription(game.gameData);
  const limitTicks = decodeGameTimeLimit(game.gameData);
  return {
    gameId: game.gameId,
    name: gameName,
    mapName,
    hostPlayerId: game.creatingPlayerId,
    secondsRemaining: game.secondsRemaining,
    scoringName: namesGameType && limitTicks !== undefined ? gameTypeName(scoring) : '',
    maximumPlayers: decodeGameMaximumPlayers(game.gameData) ?? null,
    maximumTeams: decodeGameMaximumTeams(game.gameData) ?? null,
    timeLimitSeconds: limitTicks === undefined || limitTicks <= 0 ? null : Math.round(limitTicks / TICKS_PER_SECOND),
  };
}
