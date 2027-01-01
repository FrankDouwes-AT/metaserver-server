/**
 * Order games: a ranked game hosted as an order game scores the *orders* on its teams, not the players (a deviation:
 * the original's calculate_order_delta_score was never ported). It counts only if every team is one order's members -
 * every player on a team in the roster, with an account, in the same order, at least MINIMUM_ORDER_GAME_TEAM_SIZE of
 * them - the teams are different orders, and there are at least two. The game is then reduced to one slot per order,
 * standing for its members (their count as team size, their damage summed), and scored by the same rules as a normal
 * game with the orders as the players.
 */

import { isGuestPlayerId } from './gameEvaluator';
import type { ScoredGame, ScoredGamePlayer } from '../types';

/** The minimum number of orders (teams) in a scored order game. */
export const MINIMUM_ORDER_GAME_TEAMS = 2;

/** The minimum number of an order's members on its team: fewer and the game isn't scored (the original's
 * MINIMUM_NUMBER_OF_PLAYERS_IN_ORDER, which also keeps an order alive). */
export const MINIMUM_ORDER_GAME_TEAM_SIZE = 3;

/** `orderOf`: the order id of every account (not guest) in the roster that has a record, 0 for none. Returns the
 * game with one slot per order (`playerId` = the order id, `rosterIds` = the order ids), or null when it isn't a
 * valid order game. */
export function buildOrderGame(game: ScoredGame, orderOf: ReadonlyMap<number, number>): ScoredGame | null {
  const seen = new Set<number>();
  const teams = new Map<number, ScoredGamePlayer[]>();
  for (const player of game.players) {
    if (seen.has(player.playerId)) continue; // a duplicate slot counts once
    seen.add(player.playerId);
    teams.set(player.teamIndex, [...(teams.get(player.teamIndex) ?? []), player]);
  }

  const slots: ScoredGamePlayer[] = [];
  for (const [teamIndex, members] of teams) {
    const orderIds = new Set(
      members.map((m) => (!isGuestPlayerId(m.playerId) && game.rosterIds.includes(m.playerId) ? (orderOf.get(m.playerId) ?? 0) : 0)),
    );
    const [orderId] = orderIds;
    if (orderIds.size !== 1 || !orderId) return null; // a guest, an outsider or two orders on one team
    if (members.length < MINIMUM_ORDER_GAME_TEAM_SIZE) return null;
    slots.push({
      playerId: orderId,
      teamIndex,
      finished: members.some((m) => m.finished), // an order leaves only when every member has
      pointsKilled: members.reduce((sum, m) => sum + m.pointsKilled, 0),
      pointsLost: members.reduce((sum, m) => sum + m.pointsLost, 0),
      unitsKilled: members.reduce((sum, m) => sum + m.unitsKilled, 0),
      unitsLost: members.reduce((sum, m) => sum + m.unitsLost, 0),
      size: members.length,
    });
  }
  if (slots.length < MINIMUM_ORDER_GAME_TEAMS || new Set(slots.map((s) => s.playerId)).size !== slots.length) return null;
  return { ...game, players: slots, rosterIds: slots.map((s) => s.playerId) };
}
