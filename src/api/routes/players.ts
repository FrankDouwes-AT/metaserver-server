/** Player routes: lists and lookups, creation, profile changes, password changes and sign-in verification, bans and kicks. Passwords are never returned. */

import { GAME_NAMES } from '../../protocol/constants';
import { resetScoreSets } from '../../db/scoreSets';
import { ACCOUNT_LOCKED_MESSAGE, banForever, banHasExpired, CLOSED_ACCOUNT_BAN_SECONDS, lockPlayer, unlockPlayer } from '../../db/bans';
import { truncateLogin, truncatePassword } from '../../db/fieldLimits';
import { tokensMatch } from '../ApiServer';
import { playerJson } from '../json';
import { ApiError, bodyObject, boolField, gameName, intField, pathInt, queryInt, stringField } from '../router';
import type { Router } from '../router';
import type { ApiContext, GameName, PlayerRecord, RgbColor } from '../../types';

function gameParam(query: URLSearchParams): GameName {
  const raw = query.get('game') ?? 'MYTH2';
  const game = GAME_NAMES.find((name) => name === raw);
  if (!game) throw new ApiError(400, `game must be one of ${GAME_NAMES.join(', ')}`);
  return game;
}

function requirePlayer(ctx: ApiContext, id: number): PlayerRecord {
  const player = ctx.db.players.findById(id);
  if (!player) throw new ApiError(404, `no player ${id}`);
  return player;
}

function colorField(source: Record<string, unknown>, name: string): RgbColor | undefined {
  const value = source[name];
  if (value === undefined) return undefined;
  const color = bodyObject(value);
  return {
    red: intField(color, 'red', { min: 0, max: 65535 })!,
    green: intField(color, 'green', { min: 0, max: 65535 })!,
    blue: intField(color, 'blue', { min: 0, max: 65535 })!,
    flags: intField(color, 'flags', { optional: true, min: 0, max: 65535 }) ?? 0,
  };
}

export function registerPlayerRoutes(router: Router): void {
  /** A page of players: ?game=&search=&page=&pageSize=. */
  router.get('/players', ({ query }, { db }) => {
    const page = db.players.adminListPage({ game: gameParam(query), search: query.get('search') ?? '', page: queryInt(query, 'page', 1), pageSize: queryInt(query, 'pageSize', 50, 200) });
    return { body: page };
  });

  router.get('/players/online', (_request, { db }) => ({ body: { playerIds: [...db.onlinePlayerIds] } }));

  router.get('/players/count', ({ query }, { db }) => ({ body: { players: db.players.count(), withScores: db.players.countWithScores(gameParam(query)) } }));

  /** ?ids=1,2,3 -> the badges (name, caste, colours...) of those players. */
  router.get('/players/badges', ({ query }, { db }) => {
    const ids = (query.get('ids') ?? '').split(',').filter(Boolean).slice(0, 500).map(Number);
    if (ids.some((id) => !Number.isInteger(id) || id < 0)) throw new ApiError(400, 'ids must be numbers');
    return { body: { badges: ids.map((id) => db.players.badge(id)).filter(Boolean) } };
  });

  router.get('/players/by-login/:login', ({ params }, { db }) => {
    const player = db.players.findByLogin(params.login!);
    if (!player) throw new ApiError(404, 'no such player');
    return { body: playerJson(player, db.onlinePlayerIds.has(player.playerId)) };
  });

  router.get('/players/:id', ({ params }, ctx) => {
    const player = requirePlayer(ctx, pathInt(params, 'id'));
    return { body: playerJson(player, ctx.db.onlinePlayerIds.has(player.playerId)) };
  });

  router.post('/players', ({ body }, { db }) => {
    const input = bodyObject(body);
    const login = truncateLogin(stringField(input, 'login')!);
    const password = truncatePassword(stringField(input, 'password')!);
    if (!login || !password) throw new ApiError(400, 'login and password cannot be empty');
    if (db.players.findByLogin(login)) throw new ApiError(409, `login already exists: ${login}`);
    const player = db.players.create(login, password);
    return { status: 201, body: playerJson(player, false) };
  });

  /** Profile fields; send only what changes. */
  router.patch('/players/:id', ({ params, body }, ctx) => {
    const player = requirePlayer(ctx, pathInt(params, 'id'));
    const input = bodyObject(body);
    const name = stringField(input, 'name', { optional: true, maxLength: 64 });
    if (name !== undefined) player.name = name;
    const teamName = stringField(input, 'teamName', { optional: true, maxLength: 64 });
    if (teamName !== undefined) player.teamName = teamName;
    for (const field of ['city', 'state', 'country', 'quote'] as const) {
      const value = stringField(input, field, { optional: true, maxLength: 256 });
      if (value !== undefined) player[field] = value;
    }
    const isAdmin = boolField(input, 'isAdmin', { optional: true });
    if (isAdmin !== undefined) player.isAdmin = isAdmin;
    const isBungieEmployee = boolField(input, 'isBungieEmployee', { optional: true });
    if (isBungieEmployee !== undefined) player.isBungieEmployee = isBungieEmployee;
    const iconIndex = intField(input, 'iconIndex', { optional: true, min: 0, max: 65535 });
    if (iconIndex !== undefined) player.iconIndex = iconIndex;
    const countryCode = intField(input, 'countryCode', { optional: true, min: 0, max: 65535 });
    if (countryCode !== undefined) player.countryCode = countryCode;
    const orderIndex = intField(input, 'orderIndex', { optional: true, min: 0 });
    if (orderIndex !== undefined) {
      if (orderIndex !== 0 && !ctx.db.orders.findById(orderIndex)) throw new ApiError(404, `no order ${orderIndex}`);
      player.orderIndex = orderIndex;
    }
    const primary = colorField(input, 'primaryColor');
    if (primary) player.primaryColor = primary;
    const secondary = colorField(input, 'secondaryColor');
    if (secondary) player.secondaryColor = secondary;
    ctx.db.players.update(player);
    return { body: playerJson(player, ctx.db.onlinePlayerIds.has(player.playerId)) };
  });

  router.post('/players/:id/password', ({ params, body }, ctx) => {
    const player = requirePlayer(ctx, pathInt(params, 'id'));
    const password = truncatePassword(stringField(bodyObject(body), 'password')!);
    if (!password) throw new ApiError(400, 'the password cannot be empty');
    player.password = password;
    ctx.db.players.update(player);
    return { body: {} };
  });

  /** Checks a login and password for the web's sign-in. A locked account answers { ok: false, locked: true }. */
  router.post('/auth/verify', ({ body }, { db }) => {
    const input = bodyObject(body);
    const player = db.players.findByLogin(stringField(input, 'login')!);
    const password = stringField(input, 'password')!;
    if (!player || !tokensMatch(password, player.password)) return { status: 401, body: { ok: false } };
    if (player.isBanned && !banHasExpired(player)) return { status: 403, body: { ok: false, locked: true } };
    return { body: { ok: true, player: playerJson(player, db.onlinePlayerIds.has(player.playerId)) } };
  });

  /** { seconds } locks the account for that long; { forever: true } never expires. Removes the player from their room. */
  router.post('/players/:id/ban', ({ params, body }, ctx) => {
    const player = requirePlayer(ctx, pathInt(params, 'id'));
    const input = bodyObject(body);
    if (boolField(input, 'forever', { optional: true })) {
      banForever(player);
      ctx.db.players.update(player);
      ctx.roomLinkServer.kickPlayerEverywhere(player.playerId, ACCOUNT_LOCKED_MESSAGE);
    } else {
      const seconds = intField(input, 'seconds', { min: 1, max: CLOSED_ACCOUNT_BAN_SECONDS })!;
      const failure = lockPlayer(player, seconds);
      if (failure) throw new ApiError(400, failure);
      ctx.db.players.update(player);
      ctx.roomLinkServer.kickPlayerEverywhere(player.playerId, ACCOUNT_LOCKED_MESSAGE);
    }
    ctx.db.events.emit('player.banned', { playerId: player.playerId });
    return { body: playerJson(player, ctx.db.onlinePlayerIds.has(player.playerId)) };
  });

  router.delete('/players/:id/ban', ({ params }, ctx) => {
    const player = requirePlayer(ctx, pathInt(params, 'id'));
    unlockPlayer(player);
    ctx.db.players.update(player);
    return { body: playerJson(player, ctx.db.onlinePlayerIds.has(player.playerId)) };
  });

  /** Zeroes the player's score sets: { game? (all games when absent), actor } - the actor is recorded on the score revisions. */
  router.post('/players/:id/reset-scores', ({ params, body }, ctx) => {
    const player = requirePlayer(ctx, pathInt(params, 'id'));
    const input = bodyObject(body);
    const rawGame = stringField(input, 'game', { optional: true });
    const game = rawGame ? gameName(rawGame) : undefined;
    if (rawGame && !game) throw new ApiError(400, 'unknown game');
    resetScoreSets(player, game);
    ctx.db.players.update(player, { kind: 'reset', actor: stringField(input, 'actor', { optional: true, maxLength: 64 }) ?? 'api' });
    return { body: {} };
  });

  router.post('/players/:id/kick', ({ params, body }, ctx) => {
    const player = requirePlayer(ctx, pathInt(params, 'id'));
    const message = stringField(bodyObject(body), 'message', { optional: true, maxLength: 200 }) ?? 'You were removed by an administrator.';
    ctx.roomLinkServer.kickPlayerEverywhere(player.playerId, message);
    return { body: {} };
  });
}
