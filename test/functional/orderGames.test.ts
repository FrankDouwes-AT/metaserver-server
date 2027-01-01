/**
 * Order games: a game hosted as an order game in a ranked room scores the orders on its teams (db/orderGame.ts),
 * into the host's game's set, and changes no player's own score.
 */

import { REPEAT_WIN_FACTORS } from '../../src/db/gameEvaluator';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { startTestRoom, waitUntil, withUserd } from '../helpers/testHarness';
import type { TestUserd } from '../helpers/testHarness';
import { hostGame, joinRoom, login, roomLinkBarrier } from '../helpers/flows';
import type { JoinRoomResult } from '../helpers/flows';
import { buildGameScore } from '../helpers/standings';
import { encodeGameScoreData } from '../../src/protocol/roomProtocol';
import { MIN_RANKED_PLAYERS } from '../../src/db/gameEvaluator';
import { GameClassification, PacketType, ScoredGameOutcome } from '../../src/types';
import type { GameName } from '../../src/types';

const ROOMS = 'MYTH 0 1 0 -1 99 0';

/** An account in `orderId` (0 = none), logged in as `game` and in the room. */
async function member(userd: TestUserd, port: number, name: string, orderId: number, game: GameName = 'MYTH2'): Promise<JoinRoomResult & { userdClient: { end(): void } }> {
  const record = userd.db.players.create(name, 'pw');
  record.orderIndex = orderId;
  userd.db.players.update(record);
  const { token, client: userdClient } = await login(userd.userServer.port, { username: name, password: 'pw', application: game });
  return { ...(await joinRoom(port, token, name)), userdClient };
}

type Member = Awaited<ReturnType<typeof member>>;

/** `winners` beat `losers` in an order game hosted by the first winner; the first of each reports. */
async function playOrderGame(winners: Member[], losers: Member[], extraRoster: Member[] = [], units: { killed: number; lost: number } = { killed: 0, lost: 0 }, leavers: Member[] = []): Promise<void> {
  const everyone = [...winners, ...losers, ...extraRoster];
  for (const p of everyone) await roomLinkBarrier(p);
  const gameId = await hostGame(winners[0]!, everyone.map((p) => p.playerId), 1);
  winners[0]!.client.send(PacketType.ResetGame); // a new round of the host's game, so it can be reported again
  await roomLinkBarrier(winners[0]!);
  const outcome = [
    ...winners.map((p) => ({ playerId: p.playerId, won: true, finished: !leavers.includes(p), unitsKilled: units.killed, unitsLost: units.lost })),
    ...losers.map((p) => ({ playerId: p.playerId, won: false, finished: !leavers.includes(p), unitsKilled: units.lost, unitsLost: units.killed })),
  ];
  for (const reporter of [winners[0]!, losers[0]!]) reporter.client.send(PacketType.GameScore, encodeGameScoreData(buildGameScore(gameId, reporter.playerId, outcome)));
  await roomLinkBarrier(winners[0]!);
  await roomLinkBarrier(losers[0]!);
}

/** `count` accounts of one order, named after it. */
async function squad(userd: TestUserd, port: number, name: string, orderId: number, count = 3): Promise<Member[]> {
  const members: Member[] = [];
  for (let i = 1; i <= count; i++) members.push(await member(userd, port, `${name}${i}`, orderId));
  return members;
}

const end = (members: Member[]) => members.forEach((p) => (p.client.end(), p.userdClient.end()));

test('an order game scores the two orders, into the host\'s game, and no player', async () => {
  await withUserd({ roomsList: ROOMS }, async (userd) => {
    const room = await startTestRoom(userd, 0);
    try {
      const a = userd.db.orders.create('Alpha', 'm', 'p', '', '', '');
      const b = userd.db.orders.create('Beta', 'm', 'p', '', '', '');
      const winners = await squad(userd, room.playerPort, 'a', a.orderId);
      const losers = await squad(userd, room.playerPort, 'b', b.orderId);
      await playOrderGame(winners, losers);
      await waitUntil(() => userd.db.scoredGames.all().length === 1);

      const stored = userd.db.scoredGames.all()[0]!;
      assert.equal(stored.classification, GameClassification.RankedOrder);
      assert.equal(stored.game, 'MYTH2');
      const alpha = userd.db.orders.findById(a.orderId)!.scores;
      const beta = userd.db.orders.findById(b.orderId)!.scores;
      assert.equal(alpha.MYTH2!.rankedScore.wins, 1);
      assert.equal(alpha.MYTH2!.rankedScore.gamesPlayed, 1);
      assert.ok(alpha.MYTH2!.rankedScore.points > 0);
      assert.equal(alpha.MYTH2!.rankedScoresByGameType[0]!.gamesPlayed, 1);
      assert.equal(beta.MYTH2!.rankedScore.losses, 1);
      assert.equal(beta.MYTH2!.rankedScore.gamesPlayed, 1);
      for (const game of ['MYTH1', 'MYTH3'] as const) assert.equal(alpha[game]!.rankedScore.gamesPlayed, 0, game);
      for (const p of [...winners, ...losers]) assert.equal(userd.db.players.findById(p.playerId)!.scores.MYTH2!.rankedScore.gamesPlayed, 0, 'players keep their own scores');
      // Score history: each order's two changed buckets point at the game; the players' have no game revision.
      for (const order of [a, b]) {
        assert.deepEqual(userd.db.scoreHistory.revisionLog('orders', order.orderId, 10).map((r) => [r.bucket, r.cause, r.gameId]), [[0, 'game', stored.id], [-1, 'game', stored.id]]);
      }
      for (const p of [...winners, ...losers]) assert.deepEqual(userd.db.scoreHistory.revisionLog('players', p.playerId, 10), []);

      // The results are stored under the orders' ids.
      assert.deepEqual(userd.db.scoredGames.results(stored.id).filter((r) => r.bucket === -1).map((r) => [r.player_id, r.won]).sort(), [[a.orderId, 1], [b.orderId, 0]]);
      end([...winners, ...losers]);
    } finally {
      room.stop();
    }
  });
});

test('an order game moves the orders\' unit totals by their members\' sum', async () => {
  await withUserd({ roomsList: ROOMS }, async (userd) => {
    const room = await startTestRoom(userd, 0);
    try {
      const a = userd.db.orders.create('Alpha', 'm', 'p', '', '', '');
      const b = userd.db.orders.create('Beta', 'm', 'p', '', '', '');
      const winners = await squad(userd, room.playerPort, 'a', a.orderId);
      const losers = await squad(userd, room.playerPort, 'b', b.orderId);
      await playOrderGame(winners, losers, [], { killed: 10, lost: 4 });
      await waitUntil(() => userd.db.scoredGames.all().length === 1);
      const alpha = userd.db.orders.findById(a.orderId)!.scores.MYTH2!;
      const beta = userd.db.orders.findById(b.orderId)!.scores.MYTH2!;
      assert.deepEqual([alpha.rankedScore.unitsKilled, alpha.rankedScore.unitsLost], [30, 12]);
      assert.deepEqual([alpha.rankedScoresByGameType[0]!.unitsKilled, alpha.rankedScoresByGameType[0]!.unitsLost], [30, 12]);
      assert.deepEqual([beta.rankedScore.unitsKilled, beta.rankedScore.unitsLost], [12, 30]);
      end([...winners, ...losers]);
    } finally {
      room.stop();
    }
  });
});

test('an order game that is not made of whole orders of at least 3 scores nothing and stores nothing', async () => {
  await withUserd({ roomsList: ROOMS }, async (userd) => {
    const room = await startTestRoom(userd, 0);
    try {
      const a = userd.db.orders.create('Alpha', 'm', 'p', '', '', '');
      const b = userd.db.orders.create('Beta', 'm', 'p', '', '', '');
      const alpha = await squad(userd, room.playerPort, 'a', a.orderId, 4);
      const beta = await squad(userd, room.playerPort, 'b', b.orderId);
      const lone = await member(userd, room.playerPort, 'lone', 0); // in no order

      await playOrderGame(alpha.slice(0, 2), beta); // two members of Alpha: fewer than 3
      await playOrderGame(alpha.slice(0, 3), [lone, ...beta.slice(1)]); // a player without an order on a team
      await playOrderGame(alpha.slice(0, 3), [alpha[3]!, ...beta.slice(1)]); // two orders on one team
      assert.equal(userd.db.scoredGames.all().length, 0);
      for (const order of [a, b]) assert.equal(userd.db.orders.findById(order.orderId)!.scores.MYTH2!.rankedScore.gamesPlayed, 0);

      await playOrderGame(alpha.slice(0, 3), beta); // three each: scored
      await waitUntil(() => userd.db.scoredGames.all().length === 1);
      end([...alpha, ...beta, lone]);
    } finally {
      room.stop();
    }
  });
});

test('the repeated-opponent rule applies to orders: the same two orders again within a day win less', async () => {
  await withUserd({ roomsList: ROOMS }, async (userd) => {
    const room = await startTestRoom(userd, 0);
    try {
      const a = userd.db.orders.create('Alpha', 'm', 'p', '', '', '');
      const b = userd.db.orders.create('Beta', 'm', 'p', '', '', '');
      const alpha = await squad(userd, room.playerPort, 'a', a.orderId);
      const beta = await squad(userd, room.playerPort, 'b', b.orderId);
      await playOrderGame(alpha, beta);
      await waitUntil(() => userd.db.scoredGames.all().length === 1);
      await playOrderGame(alpha, beta);
      await waitUntil(() => userd.db.scoredGames.all().length === 2);
      const factors = userd.db.scoredGames
        .all()
        .map((g) => userd.db.scoredGames.results(g.id).find((r) => r.player_id === a.orderId && r.bucket === -1)!.repeat_factor);
      assert.deepEqual(factors, [1, REPEAT_WIN_FACTORS[1]]);
      end([...alpha, ...beta]);
    } finally {
      room.stop();
    }
  });
});

test('a ranked order game needs 4 members who finished: a 3v3 where two leave is stored as too_few_players and changes no order', async () => {
  await withUserd({ roomsList: ROOMS, minimumRankedPlayers: MIN_RANKED_PLAYERS }, async (userd) => {
    const room = await startTestRoom(userd, 0);
    try {
      const a = userd.db.orders.create('Alpha', 'm', 'p', '', '', '');
      const b = userd.db.orders.create('Beta', 'm', 'p', '', '', '');
      const winners = await squad(userd, room.playerPort, 'a', a.orderId);
      const losers = await squad(userd, room.playerPort, 'b', b.orderId);
      await playOrderGame(winners, losers, [], { killed: 0, lost: 0 }, [winners[2]!, losers[2]!, losers[1]!]);
      await waitUntil(() => userd.db.scoredGames.all().length === 1);
      assert.equal(userd.db.scoredGames.all()[0]!.outcome, ScoredGameOutcome.TooFewPlayers);
      for (const order of [a, b]) assert.equal(userd.db.orders.findById(order.orderId)!.scores.MYTH2!.rankedScore.gamesPlayed, 0);
      end([...winners, ...losers]);
    } finally {
      room.stop();
    }
  });
});
