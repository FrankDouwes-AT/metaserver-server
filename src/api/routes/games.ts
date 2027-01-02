/** Scored game routes: lists (newest first, or after an id for catching up on events), one game with its reports, a player's games and the roster-game results the web derives tournament standings from. */

import { GAME_NAMES } from '../../protocol/constants';
import { isDemoRoom } from '../../rooms/demoRooms';
import { ApiError, gameName, pathInt, queryInt } from '../router';
import type { Router } from '../router';

export function registerGameRoutes(router: Router): void {
  /** Scored games, newest first by default. ?afterId=N lists the games after N oldest first (for catching up on `game.scored`
   * events), ?roomId= and ?ref= (the room roster's ref) narrow it, ?game=MYTH2 picks a set, ?limit= caps it (max 500). */
  router.get('/games', ({ query }, { db }) => {
    const limit = queryInt(query, 'limit', 100, 500);
    const rawGame = query.get('game');
    const game = rawGame ? gameName(rawGame) : undefined;
    if (rawGame && !game) throw new ApiError(400, `game must be one of ${GAME_NAMES.join(', ')}`);
    if (query.has('afterId')) {
      const afterId = queryInt(query, 'afterId', 0, Number.MAX_SAFE_INTEGER);
      const games = db.scoredGames.listAfter(afterId, limit, { roomId: query.has('roomId') ? queryInt(query, 'roomId', 0, 65535) : undefined, ref: query.has('ref') ? queryInt(query, 'ref', 0, Number.MAX_SAFE_INTEGER) : undefined, game });
      return { body: { games } };
    }
    return { body: { games: db.scoredGames.recent(limit, game) } };
  });

  /** The games hosted right now, waiting or being played, in every running room but the demo ones; by room, then age. */
  router.get('/games/live', (_request, { db, liveRooms }) => ({
    body: { games: db.roomsList.filter((entry) => !isDemoRoom(entry.roomId)).flatMap((entry) => liveRooms.get(entry.roomId)?.liveGames() ?? []) },
  }));

  router.get('/games/count', (_request, { db }) => ({ body: { games: db.scoredGames.count() } }));

  /** The tournament-ladder results of the games a room roster's ref tagged: the web derives its standings from these. */
  router.get('/games/roster-results', ({ query }, { db }) => ({ body: { results: db.scoredGames.rosterResults(queryInt(query, 'ref', 0, Number.MAX_SAFE_INTEGER)) } }));

  router.get('/games/discarded', ({ query }, { db }) => ({ body: { games: db.scoredGames.discardedGames(queryInt(query, 'ref', 0, Number.MAX_SAFE_INTEGER)) } }));

  /** A player's games: `recent` (the newest of ?game=, default MYTH2; with ?ref= instead the games they played under that room roster) and `results` (their score changes on ?bucket=, default
   * the total; of ?game= only when given, else of every game). */
  router.get('/games/player/:playerId', ({ params, query }, { db }) => {
    const rawGame = query.get('game');
    const game = rawGame ? gameName(rawGame) : undefined;
    if (rawGame && !game) throw new ApiError(400, `game must be one of ${GAME_NAMES.join(', ')}`);
    const playerId = pathInt(params, 'playerId');
    const limit = queryInt(query, 'limit', 50, 500);
    return {
      body: {
        recent: query.has('ref') ? db.scoredGames.tournamentGamesForPlayer(queryInt(query, 'ref', 0, Number.MAX_SAFE_INTEGER), playerId, limit) : db.scoredGames.recentGamesForPlayer(playerId, game ?? 'MYTH2', limit),
        results: db.scoredGames.resultsForPlayer(playerId, Number(query.get('bucket') ?? -1), limit, game),
      },
    };
  });

  router.get('/games/:id', ({ params }, { db }) => {
    const id = pathInt(params, 'id');
    const game = db.scoredGames.find(id);
    if (!game) throw new ApiError(404, `no game ${id}`);
    return { body: { game, results: db.scoredGames.results(id) } };
  });

  /** The two reports behind a game, with their teams and players. */
  router.get('/games/:id/report', ({ params }, { db }) => {
    const id = pathInt(params, 'id');
    if (!db.scoredGames.find(id)) throw new ApiError(404, `no game ${id}`);
    return { body: { reports: db.scoredGames.reports(id), teams: db.scoredGames.reportTeams(id), players: db.scoredGames.reportPlayers(id) } };
  });
}
