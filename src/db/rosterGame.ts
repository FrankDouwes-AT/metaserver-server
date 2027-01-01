/**
 * The roster game gate: a game in a room with a roster is between its players only. Observers are removed from the merged game before anything is calculated; any other player
 * that is not on the tournament's frozen roster, or (teams tournaments) an in-game team that is not exactly one
 * registered team, discards the game. Pure: RoomLinkServer.handleRsScoreGame loads the roster and stores the verdict.
 */

import { ScoredGameDiscardReason } from '../types';
import type { RoomRosterEntry, RoomRosterMode, ScoredGame, RosterGameCheck } from '../types';

/** `game` with `observerIds` removed, or the reason it can't be scored. `roster` is the room's roster. */
export function checkRosterGame(
  game: ScoredGame,
  roster: readonly RoomRosterEntry[],
  observerIds: ReadonlySet<number>,
  mode: RoomRosterMode,
): RosterGameCheck {
  const players = game.players.filter((p) => !observerIds.has(p.playerId));
  // A player admitted without an entrant (the organiser) is not on the scoring roster.
  const entrantOf = new Map(roster.flatMap((entry) => (entry.entrantId === null ? [] : [[entry.playerId, entry.entrantId] as const])));

  for (const player of players) {
    if (!entrantOf.has(player.playerId)) return { discard: ScoredGameDiscardReason.Outsider, playerId: player.playerId };
  }

  if (mode === 'teams') {
    const entrantOfTeam = new Map<number, number>();
    for (const player of players) {
      const entrantId = entrantOf.get(player.playerId)!;
      const known = entrantOfTeam.get(player.teamIndex);
      if (known === undefined) entrantOfTeam.set(player.teamIndex, entrantId);
      else if (known !== entrantId) return { discard: ScoredGameDiscardReason.MixedTeam, playerId: player.playerId };
    }
    const seen = new Set<number>();
    for (const [teamIndex, entrantId] of entrantOfTeam) {
      if (seen.has(entrantId)) return { discard: ScoredGameDiscardReason.RepeatedTeam, playerId: players.find((p) => p.teamIndex === teamIndex)?.playerId };
      seen.add(entrantId);
    }
  }

  return { game: { ...game, players, rosterIds: game.rosterIds.filter((id) => !observerIds.has(id)) } };
}
