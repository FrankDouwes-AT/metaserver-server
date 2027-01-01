/**
 * The room's half of scoring: classifying hosted games, and deciding when two members' _game_score_packet standings
 * agree. The room forwards both agreeing reports raw; userd turns them into points (db/gameEvaluator.ts).
 */

import { MAXIMUM_PLAYERS_PER_MAP, MAXIMUM_TEAMS_PER_MAP } from '../protocol/constants';
import { GameClassification } from '../types';
import type { GameStandings } from '../types';

/** add_game_to_room / change_game_in_room (room_new/server_code.c:2034-2137): the room's
 * tournament flag wins over its ranked flag, and a nonzero `order` makes it an order game. */
export function classifyGame(rankedRoom: boolean, tournamentRoom: boolean, order: number): GameClassification {
  const isOrder = order !== 0;
  if (tournamentRoom) return isOrder ? GameClassification.TournamentOrder : GameClassification.TournamentNormal;
  if (rankedRoom) return isOrder ? GameClassification.RankedOrder : GameClassification.RankedNormal;
  return isOrder ? GameClassification.UnrankedOrder : GameClassification.UnrankedNormal;
}

/** find_same_standings (users_new/game_evaluator.c:185-202) compares game_ended_code,
 * version_number and number_of_players. This also requires the same game type, team count,
 * team membership (every player's team index, in any slot order) and each team's place,
 * since those drive the Elo team averages and who won. Fields that legitimately differ
 * between reporters (the reporter's own id, time_played, damage, the finished flag) aren't
 * compared; userd merges those (db/gameEvaluator.ts's mergeReports). */
export function sameScoreReport(a: GameStandings, b: GameStandings): boolean {
  if (
    a.gameEndedCode !== b.gameEndedCode ||
    a.versionNumber !== b.versionNumber ||
    a.numberOfPlayers !== b.numberOfPlayers ||
    a.numberOfTeams !== b.numberOfTeams ||
    a.gameScoring !== b.gameScoring
  ) {
    return false;
  }
  const teamCount = Math.max(0, Math.min(a.numberOfTeams, MAXIMUM_TEAMS_PER_MAP));
  for (let i = 0; i < teamCount; i++) {
    if (a.teams[i]!.place !== b.teams[i]!.place) return false;
  }
  const membershipA = membership(a);
  const membershipB = membership(b);
  return membershipA.length === membershipB.length && membershipA.every((entry, i) => entry === membershipB[i]);
}

/** Every "playerId:teamIndex" pair of the first number_of_players slots (clamped to 16),
 * sorted, so the slot order doesn't matter. */
function membership(standings: GameStandings): string[] {
  const playerCount = Math.max(0, Math.min(standings.numberOfPlayers, MAXIMUM_PLAYERS_PER_MAP));
  return standings.players
    .slice(0, playerCount)
    .map((p) => `${p.playerId}:${p.teamIndex}`)
    .sort();
}
