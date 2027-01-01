/** The web's room chat: the server keeps the member in the room (WebRoomGateway); the web proxies the browser's stream. */

import { GAME_NAMES } from '../../protocol/constants';
import { openEventStream } from '../sse';
import { ApiError, bodyObject, gameName, intField, stringField } from '../router';
import type { Router } from '../router';

export function registerChatRoutes(router: Router): void {
  /** { playerId, game, roomId }: the account enters the room as a site member. */
  router.post('/chat/join', ({ body }, { db, webRooms, userServer }) => {
    const input = bodyObject(body);
    const player = db.players.findById(intField(input, 'playerId', { min: 1 })!);
    if (!player) throw new ApiError(404, 'no such player');
    const game = gameName(input.game);
    if (!game) throw new ApiError(400, `game must be one of ${GAME_NAMES.join(', ')}`);
    if (userServer.disabledGames.includes(game)) return { status: 403, body: { ok: false, reason: 'that game is not available yet' } };
    const result = webRooms.join(player, game, intField(input, 'roomId', { min: 0 })!);
    return { status: result.ok ? 200 : 403, body: result };
  });

  /** { playerId, text, selected?, to? } */
  router.post('/chat/say', ({ body }, { db, webRooms }) => {
    const input = bodyObject(body);
    const player = db.players.findById(intField(input, 'playerId', { min: 1 })!);
    if (!player) throw new ApiError(404, 'no such player');
    const result = webRooms.say(player, stringField(input, 'text', { maxLength: 1000 })!, intField(input, 'selected', { optional: true, min: 0 }), intField(input, 'to', { optional: true, min: 0 }));
    return { status: result.ok ? 200 : 'rateLimited' in result ? 429 : 409, body: result };
  });

  router.post('/chat/leave', ({ body }, { webRooms }) => {
    webRooms.leave(intField(bodyObject(body), 'playerId', { min: 1 })!);
    return { body: {} };
  });

  /** Removes the member from whatever room they are in (the account was closed or logged out everywhere). */
  router.post('/chat/leave-all', ({ body }, { webRooms }) => {
    webRooms.leaveAll(intField(bodyObject(body), 'playerId', { min: 1 })!);
    return { body: {} };
  });

  router.get('/chat/current', ({ query }, { webRooms }) => {
    const playerId = Number(query.get('playerId'));
    if (!Number.isInteger(playerId) || playerId < 1) throw new ApiError(400, 'playerId must be a number');
    return { body: { current: webRooms.current(playerId) ?? null } };
  });

  /** The rooms the account may join with ?game=. */
  router.get('/chat/rooms', ({ query }, { db, webRooms, userServer }) => {
    const player = db.players.findById(Number(query.get('playerId')));
    if (!player) throw new ApiError(404, 'no such player');
    const game = gameName(query.get('game'));
    if (!game) throw new ApiError(400, `game must be one of ${GAME_NAMES.join(', ')}`);
    return { body: { rooms: userServer.disabledGames.includes(game) ? [] : webRooms.availableRooms(player, game) } };
  });

  /** ?playerId=: the SSE stream of the member's room; ends when the web goes away or the member leaves. */
  router.get('/chat/events', ({ query, res }, { webRooms }) => {
    const playerId = Number(query.get('playerId'));
    if (!Number.isInteger(playerId) || playerId < 1) throw new ApiError(400, 'playerId must be a number');
    if (!webRooms.current(playerId)) throw new ApiError(409, 'the player is not in a room');
    const stream = openEventStream(res);
    const detach = webRooms.attach(playerId, {
      send: (eventName, data) => stream.send(eventName, data, undefined),
      end: () => stream.close(),
    });
    if (!detach) {
      stream.close();
      return { streamed: true };
    }
    res.on('close', () => {
      detach();
      stream.close();
    });
    return { streamed: true };
  });
}
