/** Server status and process control: uptime, ports and counts, crash records and the (supervised) restart. */

import { ApiError, bodyObject, errorMessage, intField, stringField } from '../router';
import type { Router } from '../router';
import type { ApiStatus } from '../../types';

export function registerStatusRoutes(router: Router): void {
  router.get('/status', (_request, { db, userServer, serverControl }): { body: ApiStatus } => {
    let players = 0;
    let games = 0;
    for (const room of db.liveRooms.values()) {
      players += room.playerCount;
      games += room.gameCount;
    }
    return {
      body: {
        up: true,
        time: Math.floor(Date.now() / 1000),
        uptimeSeconds: serverControl.uptimeSeconds,
        gameServerPort: userServer.port,
        rooms: db.liveRooms.size,
        games,
        players,
        supervised: serverControl.supervised,
        lastRerankAt: db.lastRerankAt,
        disabledGames: [...userServer.disabledGames],
      },
    };
  });

  router.get('/crashes', (_request, { serverControl }) => ({ body: { records: serverControl.crashRecords(), pending: serverControl.pending() ?? null } }));

  /** Restarts the process (needs a supervisor). delaySeconds 0 = now. */
  router.post('/restart', ({ body, res }, { serverControl }) => {
    const input = bodyObject(body);
    const delaySeconds = intField(input, 'delaySeconds', { optional: true, min: 0, max: 86400 }) ?? 0;
    const actor = stringField(input, 'actor', { optional: true, maxLength: 64 }) ?? 'api';
    const message = stringField(input, 'message', { optional: true, maxLength: 200 }) ?? '';
    try {
      serverControl.requestRestart(actor, delaySeconds, message);
    } catch (err) {
      throw new ApiError(409, errorMessage(err));
    }
    // A restart with no delay runs once this response was sent.
    res.on('finish', () => serverControl.runImmediateRestart());
    return { status: 202, body: { pending: serverControl.pending() ?? null } };
  });

  router.delete('/restart', ({ body }, { serverControl }) => {
    const actor = stringField(bodyObject(body), 'actor', { optional: true, maxLength: 64 }) ?? 'api';
    return { body: { cancelled: serverControl.cancelRestart(actor) } };
  });
}
