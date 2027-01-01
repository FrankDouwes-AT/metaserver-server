/** Ranking and score routes: rankings tables, the leaderboard, score history for charts, rerank and the game-type reset. */

import { GAME_NAMES } from '../../protocol/constants';
import { resetGameTypeScores } from '../../db/resetGameType';
import { ApiError, bodyObject, gameName, intField, queryInt, stringField } from '../router';
import type { Router } from '../router';
import type { ApiContext, GameName, ScoreOwnerKind } from '../../types';
import { ResetGameTypeTarget } from '../../types';

function kindParam(query: URLSearchParams): ScoreOwnerKind {
  const kind = query.get('kind') ?? 'players';
  if (kind !== 'players' && kind !== 'orders') throw new ApiError(400, 'kind must be players or orders');
  return kind;
}

function gameParam(query: URLSearchParams): GameName {
  const raw = query.get('game') ?? 'MYTH2';
  const game = GAME_NAMES.find((name) => name === raw);
  if (!game) throw new ApiError(400, `game must be one of ${GAME_NAMES.join(', ')}`);
  return game;
}

function bucketsParam(query: URLSearchParams): number[] {
  const buckets = (query.get('buckets') ?? '').split(',').filter(Boolean).map(Number);
  if (buckets.some((bucket) => !Number.isInteger(bucket) || bucket < -3 || bucket > 15)) throw new ApiError(400, 'buckets must be numbers from -3 to 15');
  return buckets;
}

const mapToObject = <T>(map: Map<number, T>): Record<string, T> => Object.fromEntries(map);

export function registerScoreRoutes(router: Router): void {
  /** A rankings table: ?kind=players|orders&game=&bucket= (-2 unranked, -3 tournament, -1 total, 0..15 a game type). */
  router.get('/rankings', ({ query }, { db }: ApiContext) => {
    const kind = kindParam(query);
    const game = gameParam(query);
    const bucket = Number(query.get('bucket') ?? -1);
    if (!Number.isInteger(bucket) || bucket < -3 || bucket > 15) throw new ApiError(400, 'bucket must be a number from -3 to 15');
    const entries = kind === 'players' ? db.players.rankingEntries(game, bucket) : db.orders.rankingEntries(game, bucket);
    return { body: { entries, lastRerankAt: db.lastRerankAt } };
  });

  /** The top of the ranked ladder: ?kind=&game=&limit=; with the 30-day trend of each row. */
  router.get('/leaderboard', ({ query }, { db }) => {
    const kind = kindParam(query);
    const game = gameParam(query);
    const limit = queryInt(query, 'limit', 10, 100);
    const rows = kind === 'players' ? db.players.rankedTop(game, limit) : db.orders.rankedTop(game, limit);
    const trends = db.scoreHistory.boardTrends(kind, game, rows.map((row) => row.id), 30);
    return { body: { rows: rows.map((row) => ({ ...row, trend: trends.get(row.id) })) } };
  });

  /** One player's or order's ranked row: ?kind=&game=. */
  router.get('/leaderboard/:id', ({ params, query }, { db }) => {
    const kind = kindParam(query);
    const id = Number(params.id);
    const row = kind === 'players' ? db.players.rankedEntry(id, gameParam(query)) : db.orders.rankedEntry(id, gameParam(query));
    if (!row) throw new ApiError(404, 'not ranked');
    return { body: row };
  });

  router.get('/stats/rank-summary', ({ query }, { db }) => ({ body: db.statsRankSummary(gameParam(query)) }));

  // --- score history -----------------------------------------------------------------------

  /** ?kind=&ownerId=&game=&buckets=-1,0&since=<unix seconds> */
  router.get('/scores/history/revisions', ({ query }, { db }) => {
    const ownerId = queryInt(query, 'ownerId', 0, Number.MAX_SAFE_INTEGER);
    return { body: { revisions: mapToObject(db.scoreHistory.revisions(kindParam(query), ownerId, gameParam(query), bucketsParam(query), queryInt(query, 'since', 0, Number.MAX_SAFE_INTEGER))) } };
  });

  /** The last revision at or before ?at= per bucket. */
  router.get('/scores/history/revisions-before', ({ query }, { db }) => {
    const ownerId = queryInt(query, 'ownerId', 0, Number.MAX_SAFE_INTEGER);
    return { body: { revisions: mapToObject(db.scoreHistory.revisionsBefore(kindParam(query), ownerId, gameParam(query), bucketsParam(query), queryInt(query, 'at', 0, Number.MAX_SAFE_INTEGER))) } };
  });

  router.get('/scores/history/buckets', ({ query }, { db }) => ({ body: { buckets: db.scoreHistory.revisedBuckets(kindParam(query), queryInt(query, 'ownerId', 0, Number.MAX_SAFE_INTEGER), gameParam(query)) } }));

  router.get('/scores/history/snapshots', ({ query }, { db }) => {
    const bucket = Number(query.get('bucket') ?? -1);
    return { body: { snapshots: db.scoreHistory.snapshots(kindParam(query), queryInt(query, 'ownerId', 0, Number.MAX_SAFE_INTEGER), gameParam(query), bucket, queryInt(query, 'sinceDay', 0, Number.MAX_SAFE_INTEGER)) } };
  });

  router.get('/scores/history/board-trends', ({ query }, { db }) => {
    const ids = (query.get('ids') ?? '').split(',').filter(Boolean).slice(0, 500).map(Number);
    return { body: { trends: mapToObject(db.scoreHistory.boardTrends(kindParam(query), gameParam(query), ids, queryInt(query, 'days', 30, 365))) } };
  });

  router.get('/scores/history/rank-changes', ({ query }, { db }) => ({ body: { changes: mapToObject(db.scoreHistory.rankChanges(kindParam(query), gameParam(query), Number(query.get('bucket') ?? -1))) } }));

  router.get('/scores/history/active-owners', ({ query }, { db }) => ({
    body: { ids: [...db.scoreHistory.activeOwners(kindParam(query), gameParam(query), Number(query.get('bucket') ?? -1), queryInt(query, 'since', 0, Number.MAX_SAFE_INTEGER))] },
  }));

  router.get('/scores/history/log', ({ query }, { db }) => ({ body: { log: db.scoreHistory.revisionLog(kindParam(query), queryInt(query, 'ownerId', 0, Number.MAX_SAFE_INTEGER), queryInt(query, 'limit', 100, 1000)) } }));

  router.get('/scores/history/games-per-day', ({ query }, { db }) => ({ body: { days: db.scoreHistory.gamesPerDay(queryInt(query, 'sinceDay', 0, Number.MAX_SAFE_INTEGER)) } }));

  router.get('/scores/history/active-players-per-day', ({ query }, { db }) => ({ body: { days: db.scoreHistory.activePlayersPerDay(queryInt(query, 'sinceDay', 0, Number.MAX_SAFE_INTEGER)) } }));

  /** ?ids=1,2,3 (the members) & game & since */
  router.get('/scores/history/member-games-per-day', ({ query }, { db }) => {
    const ids = (query.get('ids') ?? '').split(',').filter(Boolean).slice(0, 500).map(Number);
    return { body: { days: db.scoreHistory.memberGamesPerDay(ids, gameParam(query), queryInt(query, 'since', 0, Number.MAX_SAFE_INTEGER)) } };
  });

  // --- changes -----------------------------------------------------------------------------

  router.post('/scores/rerank', async (_request, { db }) => {
    await db.rerank();
    return { body: { lastRerankAt: db.lastRerankAt } };
  });

  /** Zeroes one game type's ranked bucket on every player or order: { target: 'players'|'orders', gameType, actor, game? }. */
  router.post('/scores/reset-game-type', ({ body }, { db }) => {
    const input = bodyObject(body);
    const target = stringField(input, 'target')!;
    if (target !== 'players' && target !== 'orders') throw new ApiError(400, 'target must be players or orders');
    const gameType = intField(input, 'gameType', { min: 0, max: 15 })!;
    const rawGame = stringField(input, 'game', { optional: true });
    const game = rawGame ? gameName(rawGame) : undefined;
    if (rawGame && !game) throw new ApiError(400, 'unknown game');
    const done = resetGameTypeScores(db.players, db.orders, target === 'orders' ? ResetGameTypeTarget.Orders : ResetGameTypeTarget.Players, gameType, stringField(input, 'actor', { optional: true, maxLength: 64 }) ?? 'api', game);
    if (!done) throw new ApiError(409, 'nothing to reset');
    return { body: {} };
  });
}
