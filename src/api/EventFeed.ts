/**
 * What happened on the server, for the JSON API's event stream (GET /api/v1/events, Server-Sent Events). An in-memory
 * ring: a client that was away resumes with Last-Event-ID while its events are still in the ring, and reconciles anything
 * older from the lists (GET /api/v1/games?afterId=).
 */

import type { ApiEvent, ApiEventData, ApiEventType, GameSearchListener, OpenedGame } from '../types';

export const EVENT_RING_SIZE = 1000;

export class EventFeed {
  private nextId = 1;
  private readonly ring: ApiEvent[] = [];
  private readonly subscribers = new Set<(event: ApiEvent) => void>();

  emit<T extends ApiEventType>(type: T, data: ApiEventData[T]): ApiEvent {
    const event = { id: this.nextId++, type, at: Math.floor(Date.now() / 1000), data } as ApiEvent;
    this.ring.push(event);
    if (this.ring.length > EVENT_RING_SIZE) this.ring.shift();
    for (const subscriber of [...this.subscribers]) {
      try {
        subscriber(event);
      } catch (err) {
        console.error(`[events] a subscriber failed: ${(err as Error).message}`);
      }
    }
    return event;
  }

  /** Events with an id above `afterId`, oldest first. `complete` is false when the ring no longer reaches back that far. */
  since(afterId: number): { events: ApiEvent[]; complete: boolean } {
    const oldest = this.ring[0]?.id ?? this.nextId;
    return { events: this.ring.filter((event) => event.id > afterId), complete: afterId >= oldest - 1 };
  }

  get lastId(): number {
    return this.nextId - 1;
  }

  subscribe(fn: (event: ApiEvent) => void): () => void {
    this.subscribers.add(fn);
    return () => this.subscribers.delete(fn);
  }

  /** Feeds the game-search daemon's open games into the feed. */
  gameListener(): GameSearchListener {
    const summary = (game: OpenedGame) => ({
      roomId: game.roomId,
      gameId: game.gameId,
      hostPlayerId: game.creatingPlayerId,
      game: game.application,
      gameName: game.description.gameName,
      mapName: game.description.mapName,
      scoring: game.description.scoring,
      started: game.started,
    });
    return {
      gameAdded: (game) => void this.emit('game.opened', summary(game)),
      gameChanged: (game) => void this.emit('game.changed', summary(game)),
      gameRemoved: (roomId, gameId) => void this.emit('game.closed', { roomId, gameId }),
    };
  }
}
