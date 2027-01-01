/**
 * _game_score_packet with the real client's body layout (porting-status.md G9): game_id +
 * struct bungie_net_game_standings (common/metaserver_common_structs.h:184-223). The bodies
 * here are built byte by byte from the C struct's offsets, not with the port's own encoder,
 * so a layout mistake shared by the encoder and decoder can't hide.
 *
 * Points follow the Elo-style scoring, db/gameEvaluator.ts). A fresh
 * test database has no active players, so every bucket's average is 0 and its divisor 100,
 * and every new player is provisional (rated at that average): two new players are evenly
 * matched, and a loss from 0 is floored at 0.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { startTestRoom, startTestUserd, waitUntil, RANKED_ROOMS_LST, withUserdRoom } from '../helpers/testHarness';
import type { TestUserd } from '../helpers/testHarness';
import { hostGame, joinAs, roomLinkBarrier } from '../helpers/flows';
import type { JoinRoomResult } from '../helpers/flows';
import { PacketType } from '../../src/types';
import { myth2 } from '../helpers/scores';
import { MIN_RANKED_PLAYERS, TOTAL_SCORE_BUCKET } from '../../src/db/gameEvaluator';
import { encodeGameDescription } from '../../src/protocol/roomProtocol';
import type { RoomServer } from '../../src/rooms/RoomServer';
import type { MapScoreFactorInput } from '../../src/types';
import { ScoredGameOutcome } from '../../src/types';

const STANDINGS_HEADER_OFFSET = 4; // after game_id
const TEAMS_OFFSET = 28;
const TEAM_SIZE = 12;
const PLAYERS_OFFSET = TEAMS_OFFSET + 16 * TEAM_SIZE; // 220
const PLAYER_SIZE = 28;
const BODY_SIZE = PLAYERS_OFFSET + 16 * PLAYER_SIZE; // 668

interface RawPlayer {
  playerId: number;
  teamIndex: number;
  timePlayed?: number;
  pointsKilled?: number;
  pointsLost?: number;
  unitsKilled?: number;
  unitsLost?: number;
  finished?: boolean;
}

/** A real client's _game_score_packet body, written at the C struct's own offsets. */
function rawGameScoreBody(
  gameId: number,
  reporterId: number,
  teamPlaces: number[],
  players: RawPlayer[],
  gameScoring = 2,
  gameEndedCode = 0,
  actualTimeElapsed = 12360, // ticks: 6:52
): Buffer {
  const b = Buffer.alloc(BODY_SIZE);
  b.writeInt32BE(gameId, 0);
  const h = STANDINGS_HEADER_OFFSET;
  b.writeInt16BE(gameEndedCode, h); // game_ended_code, 0 = _game_ended_normally
  b.writeInt16BE(gameScoring, h + 2); // game_scoring
  b.writeInt32BE(0x0102, h + 4); // version_number
  b.writeInt32BE(600, h + 8); // time_limit
  b.writeInt32BE(actualTimeElapsed, h + 12); // actual_time_elapsed
  b.writeInt32BE(reporterId, h + 16); // bungie_net_player_id: the reporter, differs per report
  b.writeInt16BE(players.length, h + 20); // number_of_players
  b.writeInt16BE(teamPlaces.length, h + 22); // number_of_teams
  teamPlaces.forEach((place, i) => {
    const o = TEAMS_OFFSET + i * TEAM_SIZE;
    b.writeInt16BE(place, o);
    b.writeInt16BE(i, o + 2); // captain_player_index
    b.writeInt16BE(1, o + 4); // team_valid_flag
  });
  players.forEach((p, i) => {
    const o = PLAYERS_OFFSET + i * PLAYER_SIZE;
    b.writeInt16BE(p.teamIndex, o);
    b.writeInt16BE(p.finished === false ? 0 : 1, o + 2); // player_finished_game_flag
    b.writeInt32BE(p.timePlayed ?? 412, o + 4);
    b.writeInt32BE(p.unitsKilled ?? 0, o + 8);
    b.writeInt32BE(p.unitsLost ?? 0, o + 12);
    b.writeInt32BE(p.pointsKilled ?? 0, o + 16);
    b.writeInt32BE(p.pointsLost ?? 0, o + 20);
    b.writeInt32BE(p.playerId, o + 24);
  });
  return b;
}

function rankedScore(userd: TestUserd, playerId: number) {
  return myth2(userd.db.players.findById(playerId)!).rankedScore;
}

test('two real-layout reports that differ only in reporter-specific fields score the game', async () => {
  await withUserdRoom(async ({ userd, room }) => {
    const alice = await joinAs(userd, room.playerPort, 'alice');
    const bob = await joinAs(userd, room.playerPort, 'bob');
    const gameId = await hostGame(alice, [alice.playerId, bob.playerId]);

    // alice's team 0 finished first, bob's team 1 last.
    const places = [0, 1];
    alice.client.send(
      PacketType.GameScore,
      rawGameScoreBody(gameId, alice.playerId, places, [
        { playerId: alice.playerId, teamIndex: 0, pointsKilled: 900, pointsLost: 100 },
        { playerId: bob.playerId, teamIndex: 1, pointsKilled: 100, pointsLost: 900 },
      ]),
    );
    bob.client.send(
      PacketType.GameScore,
      rawGameScoreBody(gameId, bob.playerId, places, [
        { playerId: alice.playerId, teamIndex: 0, pointsKilled: 900, pointsLost: 100 },
        { playerId: bob.playerId, teamIndex: 1, pointsKilled: 100, pointsLost: 900, timePlayed: 411 },
      ]),
    );

    await waitUntil(() => rankedScore(userd, alice.playerId).gamesPlayed === 1 && rankedScore(userd, bob.playerId).gamesPlayed === 1);
    assert.equal(rankedScore(userd, alice.playerId).wins, 1);
    // Evenly matched (E = 0.5), 90% of the damage: round(32 x (0.6 x 0.5 + 0.4 x 0.9)) = 21.
    assert.equal(rankedScore(userd, alice.playerId).points, 21);
    assert.equal(rankedScore(userd, bob.playerId).losses, 1);
    assert.equal(rankedScore(userd, bob.playerId).points, 0); // -11, floored at 0

    for (const p of [alice, bob]) {
      p.client.end();
      p.userdClient.end();
    }
  }, { roomsList: RANKED_ROOMS_LST });
});

test('a scored game adds both players\' units, merged as min killed / max lost', async () => {
  await withUserdRoom(async ({ userd, room }) => {
    const alice = await joinAs(userd, room.playerPort, 'alice');
    const bob = await joinAs(userd, room.playerPort, 'bob');
    const gameId = await hostGame(alice, [alice.playerId, bob.playerId]);
    const places = [0, 1];
    const players = (aliceKilled: number, aliceLost: number) => [
      { playerId: alice.playerId, teamIndex: 0, unitsKilled: aliceKilled, unitsLost: aliceLost },
      { playerId: bob.playerId, teamIndex: 1, unitsKilled: 10, unitsLost: 40 },
    ];
    alice.client.send(PacketType.GameScore, rawGameScoreBody(gameId, alice.playerId, places, players(40, 10)));
    bob.client.send(PacketType.GameScore, rawGameScoreBody(gameId, bob.playerId, places, players(35, 12)));

    await waitUntil(() => rankedScore(userd, alice.playerId).gamesPlayed === 1 && rankedScore(userd, bob.playerId).gamesPlayed === 1);
    const a = rankedScore(userd, alice.playerId);
    assert.deepEqual([a.unitsKilled, a.unitsLost], [35, 12]);
    const b = rankedScore(userd, bob.playerId);
    assert.deepEqual([b.unitsKilled, b.unitsLost], [10, 40]);
    for (const p of [alice, bob]) {
      p.client.end();
      p.userdClient.end();
    }
  }, { roomsList: RANKED_ROOMS_LST });
});

test('a middle-placed team gets no win or loss (game_evaluator.c only scores first and last place), but loses points like any loser', async () => {
  await withUserdRoom(async ({ userd, room }) => {
    const alice = await joinAs(userd, room.playerPort, 'alice');
    const bob = await joinAs(userd, room.playerPort, 'bob');
    const carol = await joinAs(userd, room.playerPort, 'carol');
    const gameId = await hostGame(alice, [alice.playerId, bob.playerId, carol.playerId]);

    // Teams 0, 1, 2 placed 2nd, 1st, 3rd - bob wins, carol loses, alice is in the middle.
    const places = [1, 0, 2];
    const players = [
      { playerId: alice.playerId, teamIndex: 0 },
      { playerId: bob.playerId, teamIndex: 1 },
      { playerId: carol.playerId, teamIndex: 2 },
    ];
    alice.client.send(PacketType.GameScore, rawGameScoreBody(gameId, alice.playerId, places, players));
    bob.client.send(PacketType.GameScore, rawGameScoreBody(gameId, bob.playerId, places, players));

    await waitUntil(() => rankedScore(userd, bob.playerId).gamesPlayed === 1 && rankedScore(userd, carol.playerId).gamesPlayed === 1);
    await roomLinkBarrier(alice);
    // Three even teams: E = 1/3, so round(32 x (0.6 x 2/3 + 0.4 x 0.5)) = 19.
    assert.equal(rankedScore(userd, bob.playerId).points, 19);
    assert.equal(rankedScore(userd, carol.playerId).points, 0);
    assert.equal(rankedScore(userd, carol.playerId).losses, 1);
    // alice's loss from 0 is floored at 0 too.
    assert.equal(rankedScore(userd, alice.playerId).points, 0);
    assert.equal(rankedScore(userd, alice.playerId).wins, 0);
    assert.equal(rankedScore(userd, alice.playerId).losses, 0);

    for (const p of [alice, bob, carol]) {
      p.client.end();
      p.userdClient.end();
    }
  }, { roomsList: RANKED_ROOMS_LST });
});

test('a truncated score report is dropped without disconnecting the sender', async () => {
  await withUserdRoom(async ({ userd, room }) => {
    const alice = await joinAs(userd, room.playerPort, 'alice');
    const bob = await joinAs(userd, room.playerPort, 'bob');
    const gameId = await hostGame(alice, [alice.playerId, bob.playerId]);

    const full = rawGameScoreBody(gameId, alice.playerId, [0, 1], [
      { playerId: alice.playerId, teamIndex: 0 },
      { playerId: bob.playerId, teamIndex: 1 },
    ]);
    alice.client.send(PacketType.GameScore, full.subarray(0, 40));
    // Still connected and still able to report: the truncated body didn't count as alice's
    // one report for this round.
    await roomLinkBarrier(alice);
    alice.client.send(PacketType.GameScore, full);
    bob.client.send(PacketType.GameScore, rawGameScoreBody(gameId, bob.playerId, [0, 1], [
      { playerId: alice.playerId, teamIndex: 0 },
      { playerId: bob.playerId, teamIndex: 1 },
    ]));
    await waitUntil(() => rankedScore(userd, alice.playerId).gamesPlayed === 1);

    for (const p of [alice, bob]) {
      p.client.end();
      p.userdClient.end();
    }
  }, { roomsList: RANKED_ROOMS_LST });
});

function gameTypeScore(userd: TestUserd, playerId: number, gameType: number) {
  return myth2(userd.db.players.findById(playerId)!).rankedScoresByGameType[gameType]!;
}

/** Sends the same standings from every reporter, each with its own reporter id. */
function reportFromAll(reporters: JoinRoomResult[], gameId: number, places: number[], players: RawPlayer[], gameScoring = 2): void {
  for (const r of reporters) r.client.send(PacketType.GameScore, rawGameScoreBody(gameId, r.playerId, places, players, gameScoring));
}

function endAll(players: (JoinRoomResult & { userdClient: { end(): void } })[]): void {
  for (const p of players) {
    p.client.end();
    p.userdClient.end();
  }
}

test('every placed player gets games_played and damage, and the game-type bucket mirrors the overall one', async () => {
  await withUserdRoom(async ({ userd, room }) => {
    const alice = await joinAs(userd, room.playerPort, 'alice');
    const bob = await joinAs(userd, room.playerPort, 'bob');
    const carol = await joinAs(userd, room.playerPort, 'carol');
    const gameId = await hostGame(alice, [alice.playerId, bob.playerId, carol.playerId]);

    // Teams 0, 1, 2 placed 2nd, 1st, 3rd: bob wins, carol loses, alice is in the middle.
    // Damage above the signed int16 range, so a short on the room link would overflow.
    reportFromAll([alice, bob], gameId, [1, 0, 2], [
      { playerId: alice.playerId, teamIndex: 0, pointsKilled: 40000, pointsLost: 123 },
      { playerId: bob.playerId, teamIndex: 1, pointsKilled: 70000, pointsLost: 5 },
      { playerId: carol.playerId, teamIndex: 2, pointsKilled: 1, pointsLost: 99999 },
    ], 5);

    await waitUntil(() => rankedScore(userd, carol.playerId).gamesPlayed === 1);
    // game_evaluator.c:77-86: games_played and damage for every player, middle places too.
    for (const [player, inflicted, received] of [
      [alice, 40000, 123],
      [bob, 70000, 5],
      [carol, 1, 99999],
    ] as const) {
      for (const score of [rankedScore(userd, player.playerId), gameTypeScore(userd, player.playerId, 5)]) {
        assert.equal(score.gamesPlayed, 1);
        assert.equal(score.damageInflicted, inflicted);
        assert.equal(score.damageReceived, received);
      }
    }
    for (const score of [rankedScore(userd, bob.playerId), gameTypeScore(userd, bob.playerId, 5)]) {
      assert.equal(score.wins, 1);
      // E = 1/3, d ~ 1: round(32 x (0.6 x 2/3 + 0.4 x 70000/70005)) = 26.
      assert.equal(score.points, 26);
      assert.equal(score.highestPoints, 26);
    }
    for (const score of [rankedScore(userd, carol.playerId), gameTypeScore(userd, carol.playerId, 5)]) {
      assert.equal(score.losses, 1);
      assert.equal(score.points, 0);
    }
    assert.equal(rankedScore(userd, alice.playerId).points, 0);
    // Only game type 5's bucket changed.
    assert.equal(gameTypeScore(userd, bob.playerId, 2).gamesPlayed, 0);

    endAll([alice, bob, carol]);
  }, { roomsList: RANKED_ROOMS_LST });
});

test('score history: a scored game writes one total and one game-type revision per player, pointing at the stored game', async () => {
  await withUserdRoom(async ({ userd, room }) => {
    const alice = await joinAs(userd, room.playerPort, 'alice');
    const bob = await joinAs(userd, room.playerPort, 'bob');
    const gameId = await hostGame(alice, [alice.playerId, bob.playerId]);
    reportFromAll([alice, bob], gameId, [1, 0], [
      { playerId: alice.playerId, teamIndex: 0, pointsKilled: 10, pointsLost: 20 },
      { playerId: bob.playerId, teamIndex: 1, pointsKilled: 20, pointsLost: 10 },
    ], 4);
    await waitUntil(() => rankedScore(userd, alice.playerId).gamesPlayed === 1);

    const storedGame = userd.db.scoredGames.recent(1)[0]!.id;
    for (const player of [alice, bob]) {
      const revisions = userd.db.scoreHistory.revisions('players', player.playerId, 'MYTH2', [-2, -1, 4], 0);
      assert.deepEqual(revisions.get(-2), [], 'the unranked bucket did not change');
      for (const bucket of [-1, 4]) {
        const [revision, ...more] = revisions.get(bucket)!;
        assert.deepEqual(more, []);
        assert.equal(revision!.cause, 'game');
        assert.equal(revision!.gamesPlayed, 1);
        assert.equal(revision!.points, rankedScore(userd, player.playerId).points);
      }
      assert.deepEqual(userd.db.scoreHistory.revisionLog('players', player.playerId, 10).map((r) => r.gameId), [storedGame, storedGame]);
    }

    endAll([alice, bob]);
  }, { roomsList: RANKED_ROOMS_LST });
});

test('an order game changes nobody\'s score (only the two "normal" classifications are scored)', async () => {
  await withUserdRoom(async ({ userd, room }) => {
    const alice = await joinAs(userd, room.playerPort, 'alice');
    const bob = await joinAs(userd, room.playerPort, 'bob');
    const gameId = await hostGame(alice, [alice.playerId, bob.playerId], 1);

    reportFromAll([alice, bob], gameId, [0, 1], [
      { playerId: alice.playerId, teamIndex: 0, pointsKilled: 10 },
      { playerId: bob.playerId, teamIndex: 1, pointsLost: 10 },
    ]);
    await roomLinkBarrier(alice);
    assert.equal(rankedScore(userd, alice.playerId).gamesPlayed, 0);
    assert.equal(rankedScore(userd, bob.playerId).gamesPlayed, 0);

    endAll([alice, bob]);
  }, { roomsList: RANKED_ROOMS_LST });
});

test('a game in an unranked room is scored into the unranked score: two agreeing reports change it, not the ranked score, and store the game', async () => {
  const userd = await startTestUserd({ roomsList: 'MYTH 0 0 0 -1 99 0' }); // ranked=0
  try {
    const room = await startTestRoom(userd, 0);
    try {
      const alice = await joinAs(userd, room.playerPort, 'alice');
      const bob = await joinAs(userd, room.playerPort, 'bob');
      const gameId = await hostGame(alice, [alice.playerId, bob.playerId]);

      reportFromAll([alice, bob], gameId, [0, 1], [
        { playerId: alice.playerId, teamIndex: 0, pointsKilled: 10 },
        { playerId: bob.playerId, teamIndex: 1, pointsLost: 10 },
      ]);
      await roomLinkBarrier(alice);
      await roomLinkBarrier(bob);
      for (const p of [alice, bob]) {
        const set = myth2(userd.db.players.findById(p.playerId)!);
        assert.equal(set.rankedScore.gamesPlayed, 0);
        assert.equal(set.unrankedScore.gamesPlayed, 1);
        assert.equal(set.rankedScoresByGameType.every((s) => s.gamesPlayed === 0), true, 'no game-type bucket');
      }
      assert.equal(userd.db.scoredGames.all().length, 1);

      endAll([alice, bob]);
    } finally {
      room.stop();
    }
  } finally {
    userd.close();
  }
});

test('a game in a tournament room changes nobody\'s score', async () => {
  await withUserdRoom(async ({ userd, room }) => {
    const alice = await joinAs(userd, room.playerPort, 'alice');
    const bob = await joinAs(userd, room.playerPort, 'bob');
    const gameId = await hostGame(alice, [alice.playerId, bob.playerId]);

    reportFromAll([alice, bob], gameId, [0, 1], [
      { playerId: alice.playerId, teamIndex: 0 },
      { playerId: bob.playerId, teamIndex: 1 },
    ]);
    await roomLinkBarrier(alice);
    assert.equal(rankedScore(userd, alice.playerId).gamesPlayed, 0);
    assert.equal(rankedScore(userd, bob.playerId).gamesPlayed, 0);

    endAll([alice, bob]);
  }, { roomsList: 'MYTH 0 0 0 -1 99 1' });
});

test('re-sending _create_game_packet reclassifies the game, like change_game_in_room', async () => {
  await withUserdRoom(async ({ userd, room }) => {
    const alice = await joinAs(userd, room.playerPort, 'alice');
    const bob = await joinAs(userd, room.playerPort, 'bob');
    await hostGame(alice, [alice.playerId, bob.playerId], 1);
    // The same packet again with order 0 is a change (server_code.c:1430), and the game is
    // now an unranked normal game.
    const gameId = await hostGame(alice, [alice.playerId, bob.playerId], 0);

    reportFromAll([alice, bob], gameId, [0, 1], [
      { playerId: alice.playerId, teamIndex: 0 },
      { playerId: bob.playerId, teamIndex: 1 },
    ]);
    await waitUntil(() => rankedScore(userd, alice.playerId).gamesPlayed === 1 && rankedScore(userd, bob.playerId).gamesPlayed === 1);

    endAll([alice, bob]);
  }, { roomsList: RANKED_ROOMS_LST });
});

test('an out-of-range game_scoring still scores the overall bucket and touches no game-type bucket', async () => {
  await withUserdRoom(async ({ userd, room }) => {
    const alice = await joinAs(userd, room.playerPort, 'alice');
    const bob = await joinAs(userd, room.playerPort, 'bob');
    const gameId = await hostGame(alice, [alice.playerId, bob.playerId]);

    reportFromAll([alice, bob], gameId, [0, 1], [
      { playerId: alice.playerId, teamIndex: 0 },
      { playerId: bob.playerId, teamIndex: 1 },
    ], 16);
    await waitUntil(() => rankedScore(userd, alice.playerId).gamesPlayed === 1);
    for (let gameType = 0; gameType < 16; gameType++) {
      assert.equal(gameTypeScore(userd, alice.playerId, gameType).gamesPlayed, 0);
    }

    endAll([alice, bob]);
  }, { roomsList: RANKED_ROOMS_LST });
});

// ---------------------------------------------------------------------------------------
// Elo-style scoring end to end
// ---------------------------------------------------------------------------------------

test('Elo: an agreed game is stored with both reports and every player\'s change per bucket', async () => {
  await withUserdRoom(async ({ userd, room }) => {
    const alice = await joinAs(userd, room.playerPort, 'alice');
    const bob = await joinAs(userd, room.playerPort, 'bob');
    const gameId = await hostGame(alice, [alice.playerId, bob.playerId]);

    reportFromAll([alice, bob], gameId, [0, 1], [
      { playerId: alice.playerId, teamIndex: 0 },
      { playerId: bob.playerId, teamIndex: 1 },
    ], 4);
    await waitUntil(() => userd.db.scoredGames.all().length === 1);

    const [stored] = userd.db.scoredGames.all();
    assert.equal(stored!.room_id, 0);
    assert.equal(stored!.game_type, 4);
    assert.equal(stored!.total_divisor, 100);
    assert.equal(stored!.game_type_divisor, 100);
    assert.equal(userd.db.scoredGames.reportCount(stored!.id), 2);
    const results = userd.db.scoredGames.results(stored!.id);
    assert.deepEqual(
      results.map((r) => [r.player_id, r.bucket, r.change, r.points_after]),
      [
        [alice.playerId, -1, 16, 16],
        [alice.playerId, 4, 16, 16],
        [bob.playerId, -1, 0, 0],
        [bob.playerId, 4, 0, 0],
      ],
    );
    assert.equal(rankedScore(userd, alice.playerId).points, 16);
    assert.equal(gameTypeScore(userd, alice.playerId, 4).points, 16);

    endAll([alice, bob]);
  }, { roomsList: RANKED_ROOMS_LST });
});

test('Elo: two agreeing reports of a game that did not end normally are stored but change nobody', async () => {
  await withUserdRoom(async ({ userd, room }) => {
    const alice = await joinAs(userd, room.playerPort, 'alice');
    const bob = await joinAs(userd, room.playerPort, 'bob');
    const gameId = await hostGame(alice, [alice.playerId, bob.playerId]);

    for (const r of [alice, bob]) {
      r.client.send(PacketType.GameScore, rawGameScoreBody(gameId, r.playerId, [0, 1], [
        { playerId: alice.playerId, teamIndex: 0 },
        { playerId: bob.playerId, teamIndex: 1 },
      ], 2, 2)); // _game_ended_with_player_quit
    }
    await waitUntil(() => userd.db.scoredGames.all().length === 1);
    const [stored] = userd.db.scoredGames.all();
    assert.equal(stored!.game_ended_code, 2);
    assert.deepEqual(userd.db.scoredGames.results(stored!.id), []);
    assert.equal(rankedScore(userd, alice.playerId).gamesPlayed, 0);
    assert.equal(rankedScore(userd, alice.playerId).points, 0);

    endAll([alice, bob]);
  }, { roomsList: RANKED_ROOMS_LST });
});

test('Elo: a game under two minutes is stored but changes nobody, judged by the shorter report', async () => {
  await withUserdRoom(async ({ userd, room }) => {
    const alice = await joinAs(userd, room.playerPort, 'alice');
    const bob = await joinAs(userd, room.playerPort, 'bob');
    const gameId = await hostGame(alice, [alice.playerId, bob.playerId]);

    // alice's report says 5 minutes, bob's 90 seconds: the game counts as 90 seconds.
    for (const [r, elapsed] of [[alice, 300], [bob, 90]] as const) {
      r.client.send(PacketType.GameScore, rawGameScoreBody(gameId, r.playerId, [0, 1], [
        { playerId: alice.playerId, teamIndex: 0 },
        { playerId: bob.playerId, teamIndex: 1 },
      ], 2, 0, elapsed));
    }
    await waitUntil(() => userd.db.scoredGames.all().length === 1);
    const [stored] = userd.db.scoredGames.all();
    assert.equal(stored!.time_elapsed, 90);
    assert.deepEqual(userd.db.scoredGames.results(stored!.id), []);
    assert.equal(rankedScore(userd, alice.playerId).gamesPlayed, 0);
    assert.equal(rankedScore(userd, alice.playerId).points, 0);

    endAll([alice, bob]);
  }, { roomsList: RANKED_ROOMS_LST });
});

test('Elo: reports that agree on the winner but not on team membership do not score', async () => {
  await withUserdRoom(async ({ userd, room }) => {
    const alice = await joinAs(userd, room.playerPort, 'alice');
    const bob = await joinAs(userd, room.playerPort, 'bob');
    const carol = await joinAs(userd, room.playerPort, 'carol');
    const gameId = await hostGame(alice, [alice.playerId, bob.playerId, carol.playerId]);

    // Both say alice's team won; they disagree on whether carol was on it.
    alice.client.send(PacketType.GameScore, rawGameScoreBody(gameId, alice.playerId, [0, 1], [
      { playerId: alice.playerId, teamIndex: 0 },
      { playerId: bob.playerId, teamIndex: 1 },
      { playerId: carol.playerId, teamIndex: 1 },
    ]));
    bob.client.send(PacketType.GameScore, rawGameScoreBody(gameId, bob.playerId, [0, 1], [
      { playerId: alice.playerId, teamIndex: 0 },
      { playerId: bob.playerId, teamIndex: 1 },
      { playerId: carol.playerId, teamIndex: 0 },
    ]));
    await roomLinkBarrier(alice);
    await roomLinkBarrier(bob);
    assert.equal(rankedScore(userd, alice.playerId).gamesPlayed, 0);
    assert.equal(userd.db.scoredGames.all().length, 0);

    endAll([alice, bob, carol]);
  }, { roomsList: RANKED_ROOMS_LST });
});

test('Elo: where the reports\' damage differs, each player gets the lower points killed and the higher points lost', async () => {
  await withUserdRoom(async ({ userd, room }) => {
    const alice = await joinAs(userd, room.playerPort, 'alice');
    const bob = await joinAs(userd, room.playerPort, 'bob');
    const gameId = await hostGame(alice, [alice.playerId, bob.playerId]);

    // alice's own report claims all the damage; bob's says she dealt a quarter of it.
    alice.client.send(PacketType.GameScore, rawGameScoreBody(gameId, alice.playerId, [0, 1], [
      { playerId: alice.playerId, teamIndex: 0, pointsKilled: 1000, pointsLost: 0 },
      { playerId: bob.playerId, teamIndex: 1, pointsKilled: 0, pointsLost: 1000 },
    ]));
    bob.client.send(PacketType.GameScore, rawGameScoreBody(gameId, bob.playerId, [0, 1], [
      { playerId: alice.playerId, teamIndex: 0, pointsKilled: 250, pointsLost: 750 },
      { playerId: bob.playerId, teamIndex: 1, pointsKilled: 750, pointsLost: 250 },
    ]));
    await waitUntil(() => rankedScore(userd, alice.playerId).gamesPlayed === 1);
    assert.equal(rankedScore(userd, alice.playerId).damageInflicted, 250);
    assert.equal(rankedScore(userd, alice.playerId).damageReceived, 750);
    assert.equal(rankedScore(userd, bob.playerId).damageInflicted, 0);
    assert.equal(rankedScore(userd, bob.playerId).damageReceived, 1000);
    // d = 0.25: round(32 x (0.6 x 0.5 + 0.4 x 0.25)) = 13.
    assert.equal(rankedScore(userd, alice.playerId).points, 13);

    endAll([alice, bob]);
  }, { roomsList: RANKED_ROOMS_LST });
});

test('Elo: a leaver on the winning team gets no points and no win; their teammate is scored', async () => {
  await withUserdRoom(async ({ userd, room }) => {
    const alice = await joinAs(userd, room.playerPort, 'alice');
    const bob = await joinAs(userd, room.playerPort, 'bob');
    const carol = await joinAs(userd, room.playerPort, 'carol');
    const gameId = await hostGame(alice, [alice.playerId, bob.playerId, carol.playerId]);

    reportFromAll([alice, carol], gameId, [0, 1], [
      { playerId: alice.playerId, teamIndex: 0 },
      { playerId: bob.playerId, teamIndex: 0, finished: false },
      { playerId: carol.playerId, teamIndex: 1 },
    ]);
    await waitUntil(() => rankedScore(userd, bob.playerId).gamesPlayed === 1);
    assert.equal(rankedScore(userd, bob.playerId).points, 0);
    assert.equal(rankedScore(userd, bob.playerId).wins, 0);
    assert.equal(rankedScore(userd, alice.playerId).wins, 1);
    assert.ok(rankedScore(userd, alice.playerId).points > 0);

    endAll([alice, bob, carol]);
  }, { roomsList: RANKED_ROOMS_LST });
});

test('Elo: winning again against the same opponent within 24 hours is worth two thirds, then a third', async () => {
  await withUserdRoom(async ({ userd, room }) => {
    const alice = await joinAs(userd, room.playerPort, 'alice');
    const bob = await joinAs(userd, room.playerPort, 'bob');
    const gains: number[] = [];
    const gameId = await hostGame(alice, [alice.playerId, bob.playerId]);
    for (let game = 1; game <= 3; game++) {
      const before = rankedScore(userd, alice.playerId).points;
      // A new round of the same game (reset_game_for_new_round) can be scored again.
      if (game > 1) {
        alice.client.send(PacketType.ResetGame, Buffer.alloc(0));
        await roomLinkBarrier(alice);
      }
      reportFromAll([alice, bob], gameId, [0, 1], [
        { playerId: alice.playerId, teamIndex: 0 },
        { playerId: bob.playerId, teamIndex: 1 },
      ]);
      await waitUntil(() => rankedScore(userd, alice.playerId).gamesPlayed === game);
      gains.push(rankedScore(userd, alice.playerId).points - before);
    }
    // Both stay provisional (3 games or fewer), so every game is evenly matched: +16 at 100%.
    assert.deepEqual(gains, [16, 11, 5]);

    endAll([alice, bob]);
  }, { roomsList: RANKED_ROOMS_LST });
});

/** One game in a ranked room with the real 4-player minimum: `finished` per player, two per team. Returns the stored outcome and every player's games played. */
async function playRankedGame(finished: boolean[]): Promise<{ outcome: ScoredGameOutcome | null; gamesPlayed: number[] }> {
  return withUserdRoom(
    async ({ userd, room }) => {
      const names = ['alice', 'bob', 'carol', 'dave'].slice(0, finished.length);
      const p = [];
      for (const name of names) p.push(await joinAs(userd, room.playerPort, name));
      const ids = p.map((x) => x.playerId);
      const gameId = await hostGame(p[0]!, ids);
      const players = ids.map((playerId, i) => ({ playerId, teamIndex: i % 2, finished: finished[i] }));
      for (const x of p.slice(0, 2)) x.client.send(PacketType.GameScore, rawGameScoreBody(gameId, x.playerId, [0, 1], players));
      await waitUntil(() => userd.db.scoredGames.count() === 1);
      const outcome = userd.db.scoredGames.recent(1)[0]!.outcome;
      const gamesPlayed = ids.map((id) => rankedScore(userd, id).gamesPlayed);
      for (const x of p) {
        x.client.end();
        x.userdClient.end();
      }
      return { outcome, gamesPlayed };
    },
    { roomsList: RANKED_ROOMS_LST, minimumRankedPlayers: MIN_RANKED_PLAYERS },
  );
}

test('a ranked game needs 4 players who finished: a 1v1 and a 4-player game with a leaver are stored as too_few_players and change nothing; a full one scores', async () => {
  assert.deepEqual(await playRankedGame([true, true]), { outcome: ScoredGameOutcome.TooFewPlayers, gamesPlayed: [0, 0] });
  assert.deepEqual(await playRankedGame([true, true, true, false]), { outcome: ScoredGameOutcome.TooFewPlayers, gamesPlayed: [0, 0, 0, 0] });
  assert.deepEqual(await playRankedGame([true, true, true, true]), { outcome: ScoredGameOutcome.Scored, gamesPlayed: [1, 1, 1, 1] });
});

// The map of the month: a ranked game on the featured map, started in its window, is
// scored times the factor.
const mapGameData = (mapName: string): Buffer => encodeGameDescription({ gameType: 0, scoring: 0, optionFlags: 0, gameName: 'test game', mapName });
const factorInput = (overrides: Partial<MapScoreFactorInput> = {}): MapScoreFactorInput => ({
  mapName: 'Oranges',
  factor: 1.5,
  startsAt: Math.floor(Date.now() / 1000) - 3600,
  ref: 7,
  ...overrides,
});

/** Alice (team 0, 90% of the damage) beats bob on `mapName`; resolves once the game is stored. */
async function playOn(userd: TestUserd, room: RoomServer, mapName: string): Promise<void> {
  const alice = await joinAs(userd, room.playerPort, 'alice');
  const bob = await joinAs(userd, room.playerPort, 'bob');
  const gameId = await hostGame(alice, [alice.playerId, bob.playerId], 0, mapGameData(mapName));
  const players = [
    { playerId: alice.playerId, teamIndex: 0, pointsKilled: 900, pointsLost: 100 },
    { playerId: bob.playerId, teamIndex: 1, pointsKilled: 100, pointsLost: 900 },
  ];
  alice.client.send(PacketType.GameScore, rawGameScoreBody(gameId, alice.playerId, [0, 1], players));
  bob.client.send(PacketType.GameScore, rawGameScoreBody(gameId, bob.playerId, [0, 1], players));
  await waitUntil(() => userd.db.scoredGames.count() === 1);
  for (const p of [alice, bob]) {
    p.client.end();
    p.userdClient.end();
  }
}

test('a ranked game on a map with a score factor scores 1.5x: the win, the stored factor and the featured map on the game', async () => {
  await withUserdRoom(async ({ userd, room }) => {
    userd.db.mapFactors.replaceAll([factorInput()]);
    await playOn(userd, room, 'Oranges');
    // The plain 21 (see the first test) x 1.5 = 31.5, rounded.
    const alice = userd.db.players.findByLogin('alice')!;
    assert.equal(rankedScore(userd, alice.playerId).points, 32);
    const [stored] = userd.db.scoredGames.all();
    assert.equal(stored!.featured_map_id, 7);
    assert.deepEqual(userd.db.scoredGames.results(stored!.id).filter((r) => r.player_id === alice.playerId).map((r) => [r.bucket, r.map_factor, r.change]), [[TOTAL_SCORE_BUCKET, 1.5, 32], [2, 1.5, 32]]);
  }, { roomsList: RANKED_ROOMS_LST });
});

test('the factor is editable, and 1 turns the bonus off', async () => {
  await withUserdRoom(async ({ userd, room }) => {
    userd.db.mapFactors.replaceAll([factorInput({ factor: 2 })]);
    await playOn(userd, room, 'Oranges');
    assert.equal(rankedScore(userd, userd.db.players.findByLogin('alice')!.playerId).points, 42);
  }, { roomsList: RANKED_ROOMS_LST });
  await withUserdRoom(async ({ userd, room }) => {
    userd.db.mapFactors.replaceAll([factorInput({ factor: 1 })]);
    await playOn(userd, room, 'Oranges');
    assert.equal(rankedScore(userd, userd.db.players.findByLogin('alice')!.playerId).points, 21);
  }, { roomsList: RANKED_ROOMS_LST });
});

test('no bonus on another map, outside the window, or in an unranked room', async () => {
  const now = Math.floor(Date.now() / 1000);
  const cases: [string, () => MapScoreFactorInput, string, boolean][] = [
    ['another map name', () => factorInput(), 'Shiver', true],
    ['featured later', () => factorInput({ startsAt: now + 3600 }), 'Oranges', true],
    ['ended before the game started', () => factorInput({ startsAt: now - 7200, endsAt: now - 3600 }), 'Oranges', true],
  ];
  for (const [label, input, mapName, ranked] of cases) {
    await withUserdRoom(async ({ userd, room }) => {
      userd.db.mapFactors.replaceAll([input()]);
      await playOn(userd, room, mapName);
      const alice = userd.db.players.findByLogin('alice')!;
      assert.equal(rankedScore(userd, alice.playerId).points, 21, label);
      assert.equal(userd.db.scoredGames.all()[0]!.featured_map_id, null, label);
      assert.ok(userd.db.scoredGames.results(1).every((r) => r.map_factor === 1), label);
    }, ranked ? { roomsList: RANKED_ROOMS_LST } : {});
  }
  await withUserdRoom(async ({ userd, room }) => {
    userd.db.mapFactors.replaceAll([factorInput()]);
    await playOn(userd, room, 'Oranges');
    const alice = userd.db.players.findByLogin('alice')!;
    assert.equal(myth2(userd.db.players.findById(alice.playerId)!).unrankedScore.points, 21);
    assert.equal(userd.db.scoredGames.all()[0]!.featured_map_id, null);
  });
});
