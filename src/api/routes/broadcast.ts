/** Broadcast and server-wide settings routes: MOTD, announcements, per-game minimum client versions and map score factors. Changes reach the connected rooms at once. */

import { GAME_NAMES } from '../../protocol/constants';
import { ApiError, bodyObject, boolField, errorMessage, intField, stringField } from '../router';
import type { Router } from '../router';
import type { MapScoreFactorInput } from '../../types';

/** Validates one `factors` entry of PUT /map-factors. */
function mapFactorInput(raw: unknown): MapScoreFactorInput {
  const entry = bodyObject(raw);
  const factor = entry.factor;
  if (typeof factor !== 'number') throw new ApiError(400, 'factor must be a number');
  return {
    mapName: stringField(entry, 'mapName', { maxLength: 128 })!,
    factor,
    startsAt: intField(entry, 'startsAt', { min: 0 })!,
    endsAt: intField(entry, 'endsAt', { optional: true, min: 0 }),
    ref: intField(entry, 'ref', { optional: true, min: 0 }),
  };
}

export function registerBroadcastRoutes(router: Router): void {
  router.get('/motd', (_request, { db }) => ({ body: { motd: db.motd.get() } }));

  /** { motd, push? }: `push` also announces it to everyone already connected, not just future joiners. */
  router.put('/motd', ({ body }, { db, roomLinkServer }) => {
    const input = bodyObject(body);
    const motd = stringField(input, 'motd', { maxLength: 4000 })!;
    db.motd.set(motd);
    roomLinkServer.broadcastMotdChanged(motd);
    const push = boolField(input, 'push', { optional: true }) ?? false;
    if (push && motd.trim()) roomLinkServer.broadcastAnnounce(motd);
    return { body: { motd, pushed: push } };
  });

  router.post('/broadcast/announce', ({ body }, { roomLinkServer }) => {
    const message = stringField(bodyObject(body), 'message', { maxLength: 500 })!;
    if (!message.trim()) throw new ApiError(400, 'message is empty');
    roomLinkServer.broadcastAnnounce(message);
    return { status: 202, body: {} };
  });

  router.get('/minimum-versions', (_request, { db }) => ({ body: db.minimumVersions.get() }));

  /** Body: { MYTH1?: n, MYTH2?: n, MYTH3?: n }. */
  router.put('/minimum-versions', ({ body }, { db, roomLinkServer }) => {
    const input = bodyObject(body);
    for (const game of GAME_NAMES) {
      const value = intField(input, game, { optional: true, min: 0, max: 65535 });
      if (value !== undefined) db.minimumVersions.set(game, value);
    }
    roomLinkServer.broadcastMinimumVersions();
    return { body: db.minimumVersions.get() };
  });

  router.get('/map-factors', (_request, { db }) => ({ body: { factors: db.mapFactors.all() } }));

  /** Replaces the whole list: { factors: [{ mapName, factor, startsAt, endsAt?, ref? }] }. */
  router.put('/map-factors', ({ body }, { db }) => {
    const { factors } = bodyObject(body);
    if (!Array.isArray(factors)) throw new ApiError(400, 'factors must be an array');
    try {
      return { body: { factors: db.mapFactors.replaceAll(factors.map(mapFactorInput)) } };
    } catch (err) {
      throw new ApiError(400, errorMessage(err));
    }
  });
}
