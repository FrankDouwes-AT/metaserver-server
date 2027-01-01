/** Order (clan) routes: CRUD and membership. Passwords are accepted on write and never returned. */

import { resetScoreSets } from '../../db/scoreSets';
import { joinOrder, leaveOrder } from '../../db/orderMembership';
import { normalizeOrderColor, truncateOrderContactEmail, truncateOrderMotto, truncateOrderName, truncateOrderUrl, truncatePassword } from '../../db/fieldLimits';
import { orderJson, playerJson } from '../json';
import { ApiError, bodyObject, errorMessage, gameName, intField, pathInt, stringField } from '../router';
import type { Router } from '../router';
import type { ApiContext, OrderRecord } from '../../types';

function requireOrder(ctx: ApiContext, id: number): OrderRecord {
  const order = ctx.db.orders.findById(id);
  if (!order || order.deleted) throw new ApiError(404, `no order ${id}`);
  return order;
}

export function registerOrderRoutes(router: Router): void {
  router.get('/orders', ({ query }, { db }) => ({ body: { orders: db.orders.all().filter((order) => !order.deleted).map((order) => orderJson(order, query.get('passwords') === '1')) } }));

  router.get('/orders/:id', ({ params, query }, ctx) => ({ body: orderJson(requireOrder(ctx, pathInt(params, 'id')), query.get('passwords') === '1') }));

  router.get('/orders/:id/members', ({ params }, ctx) => {
    const order = requireOrder(ctx, pathInt(params, 'id'));
    return { body: { members: ctx.db.players.membersOfOrder(order.orderId).map((player) => playerJson(player, ctx.db.onlinePlayerIds.has(player.playerId))) } };
  });

  router.post('/orders', ({ body }, { db }) => {
    const input = bodyObject(body);
    const name = truncateOrderName(stringField(input, 'name')!);
    if (!name.trim()) throw new ApiError(400, 'the order needs a name');
    try {
      const order = db.orders.create(
        name,
        truncatePassword(stringField(input, 'maintenancePassword')!),
        truncatePassword(stringField(input, 'memberPassword', { optional: true }) ?? ''),
        truncateOrderUrl(stringField(input, 'url', { optional: true }) ?? ''),
        truncateOrderContactEmail(stringField(input, 'contactEmail', { optional: true }) ?? ''),
        truncateOrderMotto(stringField(input, 'motto', { optional: true }) ?? ''),
        normalizeOrderColor(stringField(input, 'color', { optional: true }) ?? ''),
        undefined,
        intField(input, 'founderId', { optional: true, min: 0 }) ?? 0,
      );
      return { status: 201, body: orderJson(order) };
    } catch (err) {
      throw new ApiError(409, errorMessage(err));
    }
  });

  router.patch('/orders/:id', ({ params, body }, ctx) => {
    const order = requireOrder(ctx, pathInt(params, 'id'));
    const input = bodyObject(body);
    const name = stringField(input, 'name', { optional: true });
    if (name !== undefined) {
      const clean = truncateOrderName(name);
      const taken = ctx.db.orders.findByName(clean);
      if (!clean.trim() || (taken && taken.orderId !== order.orderId)) throw new ApiError(409, 'that name is not available');
      order.name = clean;
    }
    const url = stringField(input, 'url', { optional: true });
    if (url !== undefined) order.url = truncateOrderUrl(url);
    const email = stringField(input, 'contactEmail', { optional: true });
    if (email !== undefined) order.contactEmail = truncateOrderContactEmail(email);
    const motto = stringField(input, 'motto', { optional: true });
    if (motto !== undefined) order.motto = truncateOrderMotto(motto);
    const color = stringField(input, 'color', { optional: true });
    if (color !== undefined) order.color = normalizeOrderColor(color);
    const maintenance = stringField(input, 'maintenancePassword', { optional: true });
    if (maintenance !== undefined) order.maintenancePassword = truncatePassword(maintenance);
    const member = stringField(input, 'memberPassword', { optional: true });
    if (member !== undefined) order.memberPassword = truncatePassword(member);
    ctx.db.orders.update(order);
    return { body: orderJson(order) };
  });

  router.delete('/orders/:id', ({ params }, ctx) => {
    const order = requireOrder(ctx, pathInt(params, 'id'));
    for (const member of ctx.db.players.membersOfOrder(order.orderId)) leaveOrder(ctx.db.players, member);
    ctx.db.orders.delete(order.orderId);
    return { body: {} };
  });

  /** Zeroes the order's score sets: { game? (all games when absent), actor }. */
  router.post('/orders/:id/reset-scores', ({ params, body }, ctx) => {
    const order = requireOrder(ctx, pathInt(params, 'id'));
    const input = bodyObject(body);
    const rawGame = stringField(input, 'game', { optional: true });
    const game = rawGame ? gameName(rawGame) : undefined;
    if (rawGame && !game) throw new ApiError(400, 'unknown game');
    resetScoreSets(order, game);
    ctx.db.orders.update(order, { kind: 'reset', actor: stringField(input, 'actor', { optional: true, maxLength: 64 }) ?? 'api' });
    return { body: {} };
  });

  /** { playerId } joins a player to the order (no password check: the web decides who may). */
  router.post('/orders/:id/members', ({ params, body }, ctx) => {
    const order = requireOrder(ctx, pathInt(params, 'id'));
    const player = ctx.db.players.findById(intField(bodyObject(body), 'playerId', { min: 1 })!);
    if (!player) throw new ApiError(404, 'no such player');
    try {
      joinOrder(ctx.db.players, order, player);
    } catch (err) {
      throw new ApiError(409, errorMessage(err));
    }
    return { status: 201, body: {} };
  });

  router.delete('/orders/:id/members/:playerId', ({ params }, ctx) => {
    const order = requireOrder(ctx, pathInt(params, 'id'));
    const player = ctx.db.players.findById(pathInt(params, 'playerId'));
    if (!player || player.orderIndex !== order.orderId) throw new ApiError(404, 'that player is not a member');
    leaveOrder(ctx.db.players, player);
    return { body: {} };
  });
}
