/**
 * Games in a room with a roster score a tournament ladder of their own: bucket -3 only, only while the room has a roster,
 * only between roster players. A game with an outsider, or a teams game whose in-game team isn't one roster entrant, is
 * stored as discarded and changes nothing.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { waitUntil, withUserdRoom } from '../helpers/testHarness';
import type { TestUserd } from '../helpers/testHarness';
import { hostGame, joinAs, roomLinkBarrier } from '../helpers/flows';
import type { JoinRoomResult } from '../helpers/flows';
import { buildGameScore } from '../helpers/standings';
import { encodeGameScoreData } from '../../src/protocol/roomProtocol';
import { myth2 } from '../helpers/scores';
import { GameClassification, PacketType, ScoredGameDiscardReason, ScoredGameOutcome } from '../../src/types';

const TOURNAMENT_ROOM = 'MYTH 0 0 0 -1 99 1';

type Player = JoinRoomResult & { userdClient: { end(): void } };

async function players(userd: TestUserd, port: number, names: string[]): Promise<Player[]> {
  const joined: Player[] = [];
  for (const name of names) joined.push(await joinAs(userd, port, name));
  return joined;
}

/** `winners` beat `losers`; the first of each side reports. Resolves once userd has handled both reports. */
async function play(winners: Player[], losers: Player[]): Promise<void> {
  const everyone = [...winners, ...losers];
  const host = winners[0]!;
  const gameId = await hostGame(host, everyone.map((p) => p.playerId));
  host.client.send(PacketType.ResetGame);
  await roomLinkBarrier(host);
  const outcome = [...winners.map((p) => ({ playerId: p.playerId, won: true })), ...losers.map((p) => ({ playerId: p.playerId, won: false }))];
  for (const reporter of [winners[0]!, losers[0]!]) reporter.client.send(PacketType.GameScore, encodeGameScoreData(buildGameScore(gameId, reporter.playerId, outcome)));
  await roomLinkBarrier(host);
  await roomLinkBarrier(losers[0]!);
}

const tournamentScore = (userd: TestUserd, playerId: number) => myth2(userd.db.players.findById(playerId)!).tournamentScore;
const end = (all: Player[]) => all.forEach((p) => (p.client.end(), p.userdClient.end()));

/** A solo roster in room 0 with `entrants`; every player is their own entrant. Returns the roster's ref. */
function soloRoster(userd: TestUserd, entrants: Player[], ref = 5): number {
  userd.db.rosters.set(0, 'solo', ref, entrants.map((p) => ({ playerId: p.playerId, entrantId: p.playerId })));
  return ref;
}

test('a solo roster room\'s game moves the tournament ladder only, and is stored with the roster\'s ref', async () => {
  await withUserdRoom(async ({ userd, room }) => {
    const [alice, bob] = await players(userd, room.playerPort, ['alice', 'bob']) as [Player, Player];
    const tournamentId = soloRoster(userd, [alice, bob]);

    await play([alice], [bob]);
    await waitUntil(() => tournamentScore(userd, alice.playerId).gamesPlayed === 1);

    // Two new players are evenly matched: round(32 x 0.6 x 0.5) + the damage part (0.5 each, no damage) = 16.
    assert.equal(tournamentScore(userd, alice.playerId).wins, 1);
    assert.equal(tournamentScore(userd, alice.playerId).points, 16);
    assert.equal(tournamentScore(userd, bob.playerId).losses, 1);
    for (const p of [alice, bob]) {
      const set = myth2(userd.db.players.findById(p.playerId)!);
      assert.equal(set.rankedScore.gamesPlayed, 0);
      assert.equal(set.unrankedScore.gamesPlayed, 0);
    }
    const [game] = userd.db.scoredGames.all();
    assert.equal(game!.classification, GameClassification.TournamentNormal);
    assert.equal(game!.tournament_id, tournamentId);
    assert.equal(game!.outcome, ScoredGameOutcome.Scored);
    const scoredEvents = userd.db.events.since(0).events.filter((event) => event.type === 'game.scored');
    assert.deepEqual(scoredEvents.map((event) => event.data), [{ gameId: game!.id, roomId: 0, outcome: ScoredGameOutcome.Scored, ref: tournamentId }]);
    assert.deepEqual(userd.db.scoredGames.rosterResults(tournamentId).map((r) => [r.playerId, r.won, r.change > 0]), [[alice.playerId, 1, true], [bob.playerId, 0, false]]);

    // A rematch counts fully: there is no repeated-opponent rule in a tournament.
    await play([alice], [bob]);
    await waitUntil(() => tournamentScore(userd, alice.playerId).gamesPlayed === 2);
    assert.ok(userd.db.scoredGames.all().every((g) => g.outcome === ScoredGameOutcome.Scored));

    end([alice, bob]);
  }, { roomsList: TOURNAMENT_ROOM });
});

test('a tournament room with no roster (nothing assigned yet) does not score or store a game', async () => {
  await withUserdRoom(async ({ userd, room }) => {
    const [alice, bob] = await players(userd, room.playerPort, ['alice', 'bob']) as [Player, Player];

    await play([alice], [bob]);
    assert.equal(userd.db.scoredGames.all().length, 0);
    assert.equal(tournamentScore(userd, alice.playerId).gamesPlayed, 0);
    end([alice, bob]);
  }, { roomsList: TOURNAMENT_ROOM });
});

test('a roster with scored=false admits its players but a game there is not scored or stored (practice)', async () => {
  await withUserdRoom(async ({ userd, room }) => {
    const [alice, bob] = await players(userd, room.playerPort, ['alice', 'bob']) as [Player, Player];
    userd.db.rosters.set(0, 'solo', 5, [alice, bob].map((p) => ({ playerId: p.playerId, entrantId: p.playerId })), false);
    await play([alice], [bob]);
    assert.equal(userd.db.scoredGames.all().length, 0);
    assert.equal(tournamentScore(userd, alice.playerId).gamesPlayed, 0);
    end([alice, bob]);
  }, { roomsList: TOURNAMENT_ROOM });
});

test('a game reported after the roster was removed is not stored', async () => {
  await withUserdRoom(async ({ userd, room }) => {
    const [alice, bob] = await players(userd, room.playerPort, ['alice', 'bob']) as [Player, Player];
    soloRoster(userd, [alice, bob]);
    assert.equal(userd.db.rosters.remove(0), true);

    await play([alice], [bob]);
    assert.equal(userd.db.scoredGames.all().length, 0);
    assert.equal(tournamentScore(userd, alice.playerId).gamesPlayed, 0);
    end([alice, bob]);
  }, { roomsList: TOURNAMENT_ROOM });
});

test('a game with a player who is not on the roster is stored as discarded (outsider) and changes nobody', async () => {
  await withUserdRoom(async ({ userd, room }) => {
    const [alice, bob, staff] = await players(userd, room.playerPort, ['alice', 'bob', 'staff']) as [Player, Player, Player];
    const tournamentId = soloRoster(userd, [alice, bob]);

    await play([alice], [bob, staff]);
    await waitUntil(() => userd.db.scoredGames.all().length === 1);

    const [game] = userd.db.scoredGames.all();
    assert.equal(game!.outcome, ScoredGameOutcome.Discarded);
    assert.equal(game!.discard_reason, ScoredGameDiscardReason.Outsider);
    assert.equal(game!.discard_player_id, staff.playerId);
    assert.equal(game!.tournament_id, tournamentId);
    assert.equal(userd.db.scoredGames.results(game!.id).length, 0);
    assert.equal(userd.db.scoredGames.reportCount(game!.id), 2, 'both reports are kept');
    for (const p of [alice, bob, staff]) assert.equal(tournamentScore(userd, p.playerId).gamesPlayed, 0);
    assert.deepEqual(userd.db.scoredGames.discardedGames(tournamentId).map((g) => g.id), [game!.id]);
    end([alice, bob, staff]);
  }, { roomsList: TOURNAMENT_ROOM });
});

test('teams roster: a team made of two roster teams discards the game (mixed_team); a game of whole teams scores', async () => {
  await withUserdRoom(async ({ userd, room }) => {
    const [a, b, c, d] = await players(userd, room.playerPort, ['a', 'b', 'c', 'd']) as [Player, Player, Player, Player];
    userd.db.rosters.set(0, 'teams', 9, [
      { playerId: a.playerId, entrantId: 1 },
      { playerId: b.playerId, entrantId: 1 },
      { playerId: c.playerId, entrantId: 2 },
      { playerId: d.playerId, entrantId: 2 },
    ]);

    await play([a, c], [b, d]);
    await waitUntil(() => userd.db.scoredGames.all().length === 1);
    const [mixed] = userd.db.scoredGames.all();
    assert.equal(mixed!.outcome, ScoredGameOutcome.Discarded);
    assert.equal(mixed!.discard_reason, ScoredGameDiscardReason.MixedTeam);
    for (const p of [a, b, c, d]) assert.equal(tournamentScore(userd, p.playerId).gamesPlayed, 0);

    await play([a, b], [c, d]);
    await waitUntil(() => userd.db.scoredGames.all().length === 2);
    assert.equal(userd.db.scoredGames.all()[1]!.outcome, ScoredGameOutcome.Scored);
    assert.equal(userd.db.scoredGames.all()[1]!.tournament_id, 9);
    assert.deepEqual(userd.db.scoredGames.rosterResults(9).map((r) => [r.playerId, r.won]), [[a.playerId, 1], [b.playerId, 1], [c.playerId, 0], [d.playerId, 0]]);
    end([a, b, c, d]);
  }, { roomsList: TOURNAMENT_ROOM });
});
