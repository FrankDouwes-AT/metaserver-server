/** The event stream routes: `GET /events` (Server-Sent Events with resume from Last-Event-ID) and `GET /events/since` for clients that poll. */

import { openEventStream } from '../sse';
import type { Router } from '../router';

export function registerEventRoutes(router: Router): void {
  /** Server-Sent Events: games opened, changed, closed and scored, players banned. `Last-Event-ID` (or ?lastEventId=) resumes
   * from the in-memory ring; the first event says whether the ring still reached back that far (`complete`). */
  router.get('/events', ({ req, res, query }, { db }) => {
    const header = req.headers['last-event-id'];
    const raw = (Array.isArray(header) ? header[0] : header) ?? query.get('lastEventId');
    const lastId = raw !== undefined && raw !== null && /^\d{1,15}$/.test(raw) ? Number(raw) : undefined;
    const stream = openEventStream(res);
    if (lastId !== undefined) {
      const missed = db.events.since(lastId);
      stream.send('resume', { complete: missed.complete, lastId: db.events.lastId }, undefined);
      for (const event of missed.events) stream.send(event.type, event, event.id);
    } else {
      stream.send('hello', { lastId: db.events.lastId }, undefined);
    }
    const unsubscribe = db.events.subscribe((event) => stream.send(event.type, event, event.id));
    res.on('close', () => {
      unsubscribe();
      stream.close();
    });
    return { streamed: true };
  });

  /** The events after ?afterId= (default: the newest), for a client that polls instead of streaming. */
  router.get('/events/since', ({ query }, { db }) => {
    const afterId = Number(query.get('afterId') ?? db.events.lastId);
    if (!Number.isInteger(afterId) || afterId < 0) return { status: 400, body: { error: 'afterId must be a number' } };
    return { body: { ...db.events.since(afterId), lastId: db.events.lastId } };
  });
}
