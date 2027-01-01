/**
 * Per-game scores: one account, up to three score sets (MYTH1, MYTH2,
 * MYTH3). A set is made at the first login with a game; a game scores into the host's game;
 * every read path (caste, Stats, room list) uses the set of the game the viewer runs.
 */

import { REPEAT_WIN_FACTORS } from '../../src/db/gameEvaluator';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { startTestRoom, waitUntil, withUserd } from '../helpers/testHarness';
import type { TestUserd } from '../helpers/testHarness';
import { hostGame, joinRoom, login, LoginRejected, roomLinkBarrier } from '../helpers/flows';
import type { JoinRoomResult } from '../helpers/flows';
import { buildGameScore } from '../helpers/standings';
import { scoreSetOf } from '../helpers/scores';
import { LOGIN_APPLICATION_IS_DEMO_FLAG } from '../../src/protocol/constants';
import { decodePlayerInfoData, encodeGameScoreData, encodePlayerInfoQueryData } from '../../src/protocol/roomProtocol';
import { PacketType } from '../../src/types';
import type { GameName } from '../../src/types';

/** Every Myth game in room 0 (ranked), a caste-10-and-up room 1. */
const ROOMS = ['MYTH 0 1 0 -1 99 0', 'MYTH 1 0 0 10 99 0'].join('\n');
const APPLICATION: Record<GameName, string> = { MYTH1: 'MYTH1', MYTH2: 'MYTH2', MYTH3: 'MYTH3' };

interface Joined extends JoinRoomResult {
  userdClient: { end(): void };
}

/** A login as `game` and a join of the room on `roomPort`. */
async function enter(userd: TestUserd, roomPort: number, name: string, game: GameName): Promise<Joined> {
  const { token, client: userdClient } = await login(userd.userServer.port, { username: name, password: 'pw', application: APPLICATION[game] });
  return { ...(await joinRoom(roomPort, token, name)), userdClient };
}

function end(...players: Joined[]): void {
  for (const p of players) {
    p.client.end();
    p.userdClient.end();
  }
}

test('a set is made at the first login with a game, at the bottom of that game\'s ladder; a second login of it adds nothing', async () => {
  await withUserd({ roomsList: ROOMS }, async (userd) => {
    userd.db.players.create('alice', 'pw');
    userd.db.players.create('bob', 'pw');
    const logins = async (name: string, application: string, flags = 0) => (await login(userd.userServer.port, { username: name, password: 'pw', application, flags })).client.end();
    const games = (name: string) => Object.keys(userd.db.players.findByLogin(name)!.scores).sort();

    assert.deepEqual(games('alice'), []); // made by an admin or the web: no set yet
    await logins('alice', 'MYTH1');
    assert.deepEqual(games('alice'), ['MYTH1']);
    await logins('bob', 'MYTH1');
    await logins('alice', 'MYTH');
    assert.deepEqual(games('alice'), ['MYTH1', 'MYTH2']); // "MYTH" is MYTH2
    await logins('alice', 'MYTH1');
    assert.deepEqual(games('alice'), ['MYTH1', 'MYTH2']);

    // Bottom of each game's own ladder: bob was second in Myth I, first in Myth II.
    assert.equal(userd.db.players.findByLogin('alice')!.scores.MYTH1!.rankedScore.numericalRank, 1);
    assert.equal(userd.db.players.findByLogin('bob')!.scores.MYTH1!.rankedScore.numericalRank, 2);
    assert.equal(userd.db.players.findByLogin('alice')!.scores.MYTH2!.rankedScore.numericalRank, 1);
    await logins('bob', 'MYTH3');
    assert.deepEqual(games('bob'), ['MYTH1', 'MYTH3']);
  });
});

test('no set from a demo login, a guest, or a wrong password (a name alone cannot add sets to an account)', async () => {
  await withUserd({ roomsList: ROOMS }, async (userd) => {
    userd.db.players.create('alice', 'pw');
    (await login(userd.userServer.port, { username: 'alice', password: 'pw', application: 'MYTH1', flags: LOGIN_APPLICATION_IS_DEMO_FLAG })).client.end();
    (await login(userd.userServer.port, { username: 'guest', application: 'MYTH1' })).client.end();
    await assert.rejects(login(userd.userServer.port, { username: 'alice', password: 'wrong', application: 'MYTH3' }), (err: unknown) => err instanceof LoginRejected);
    assert.deepEqual(userd.db.players.findByLogin('alice')!.scores, {});
  });
});

test('a game scores into its host\'s game only; a roster player running another game gets nothing, and the caste push is for the matching game', async () => {
  await withUserd({ roomsList: ROOMS }, async (userd) => {
    const room = await startTestRoom(userd, 0);
    try {
      // Everyone has a Myth I and a Myth II set, with different stored castes.
      for (const name of ['alice', 'bob', 'carol']) {
        const player = userd.db.players.create(name, 'pw');
        scoreSetOf(player, 'MYTH1').rankedScore.rank = 7;
        scoreSetOf(player, 'MYTH2').rankedScore.rank = 3;
        userd.db.players.update(player);
      }
      const alice = await enter(userd, room.playerPort, 'alice', 'MYTH1');
      const bob = await enter(userd, room.playerPort, 'bob', 'MYTH1');
      const carol = await enter(userd, room.playerPort, 'carol', 'MYTH2'); // on the roster, on another game
      for (const p of [alice, bob, carol]) await roomLinkBarrier(p);

      const gameId = await hostGame(alice, [alice.playerId, bob.playerId, carol.playerId]);
      const outcome = [
        { playerId: alice.playerId, won: true },
        { playerId: bob.playerId, won: false },
      ];
      alice.client.send(PacketType.GameScore, encodeGameScoreData(buildGameScore(gameId, alice.playerId, outcome)));
      bob.client.send(PacketType.GameScore, encodeGameScoreData(buildGameScore(gameId, bob.playerId, outcome)));
      await waitUntil(() => userd.db.players.findById(alice.playerId)!.scores.MYTH1!.rankedScore.gamesPlayed === 1);

      const set = (id: number, game: GameName) => userd.db.players.findById(id)!.scores[game]!;
      assert.equal(set(alice.playerId, 'MYTH1').rankedScore.wins, 1);
      assert.equal(set(bob.playerId, 'MYTH1').rankedScore.losses, 1);
      for (const p of [alice, bob, carol]) {
        assert.equal(set(p.playerId, 'MYTH2').rankedScore.gamesPlayed, 0, 'Myth II is untouched');
        assert.equal(set(p.playerId, 'MYTH2').unrankedScore.gamesPlayed, 0);
      }
      assert.equal(set(carol.playerId, 'MYTH1').rankedScore.gamesPlayed, 0, 'a roster player on another game gets nothing');
      assert.equal(userd.db.scoredGames.all().map((g) => g.game).join(), 'MYTH1');

      // The room tells each player the caste of the game they run: alice's stays her Myth I one.
      await roomLinkBarrier(alice);
      assert.equal(room.clients.get(alice.playerId)!.caste, 7);
      assert.equal(room.clients.get(carol.playerId)!.caste, 3);
      // A push for another game's set is ignored by the room.
      userd.roomLinkServer['sendClientRanking'](carol.playerId, 'MYTH1');
      await roomLinkBarrier(carol);
      assert.equal(room.clients.get(carol.playerId)!.caste, 3);
      end(alice, bob, carol);
    } finally {
      room.stop();
    }
  });
});

test('the repeated-opponent rule is per game: games of another game do not reduce the win', async () => {
  await withUserd({ roomsList: ROOMS }, async (userd) => {
    const room = await startTestRoom(userd, 0);
    try {
      for (const name of ['alice', 'bob']) userd.db.players.create(name, 'pw');
      const play = async (game: GameName) => {
        const alice = await enter(userd, room.playerPort, 'alice', game);
        const bob = await enter(userd, room.playerPort, 'bob', game);
        for (const p of [alice, bob]) await roomLinkBarrier(p);
        const gameId = await hostGame(alice, [alice.playerId, bob.playerId]);
        const outcome = [
          { playerId: alice.playerId, won: true },
          { playerId: bob.playerId, won: false },
        ];
        alice.client.send(PacketType.GameScore, encodeGameScoreData(buildGameScore(gameId, alice.playerId, outcome)));
        bob.client.send(PacketType.GameScore, encodeGameScoreData(buildGameScore(gameId, bob.playerId, outcome)));
        const before = userd.db.scoredGames.all().length;
        await waitUntil(() => userd.db.scoredGames.all().length === before + 1);
        end(alice, bob);
      };
      await play('MYTH1');
      await play('MYTH2');
      await play('MYTH2');
      const results = (game: GameName) =>
        userd.db.scoredGames
          .all()
          .filter((g) => g.game === game)
          .flatMap((g) => userd.db.scoredGames.results(g.id).filter((r) => r.player_id === 1 && r.bucket === -1).map((r) => r.repeat_factor));
      assert.deepEqual(results('MYTH1'), [1]);
      assert.deepEqual(results('MYTH2'), [1, REPEAT_WIN_FACTORS[1]]); // the second Myth II game repeats the first, not the Myth I one
    } finally {
      room.stop();
    }
  });
});

test('one account logged in as Myth I and as Myth II sees a different caste, Stats and room list in each', async () => {
  await withUserd({ roomsList: ROOMS }, async (userd) => {
    const room0 = await startTestRoom(userd, 0);
    const room1 = await startTestRoom(userd, 1);
    try {
      const player = userd.db.players.create('alice', 'pw');
      const myth1 = scoreSetOf(player, 'MYTH1');
      Object.assign(myth1.rankedScore, { rank: 12, points: 80, gamesPlayed: 20, wins: 15, losses: 5, numericalRank: 1 });
      const myth2 = scoreSetOf(player, 'MYTH2');
      Object.assign(myth2.rankedScore, { rank: 2, points: 9, gamesPlayed: 5, wins: 2, losses: 3, numericalRank: 1 });
      userd.db.players.update(player);
      const other = userd.db.players.create('bob', 'pw');
      Object.assign(scoreSetOf(other, 'MYTH2').rankedScore, { points: 4, gamesPlayed: 4 });
      userd.db.players.update(other);

      const roomIds = async (game: GameName) => {
        const result = await login(userd.userServer.port, { username: 'alice', password: 'pw', application: APPLICATION[game] });
        result.client.end();
        return result.rooms.map((r) => r.roomId).sort();
      };
      const stats = async (game: GameName) => {
        const alice = await enter(userd, room0.playerPort, 'alice', game);
        alice.client.send(PacketType.PlayerInfoQuery, encodePlayerInfoQueryData({ requestedPlayerId: alice.playerId }));
        const info = decodePlayerInfoData((await alice.client.waitFor(PacketType.PlayerInfo)).body);
        const caste = room0.clients.get(alice.playerId)!.caste;
        end(alice);
        return { info, caste };
      };

      const stored = userd.db.players.findByLogin('alice')!;
      const casteOf = (game: GameName) => stored.scores[game]!.rankedScore.rank;
      const roomsAtMyth1 = await roomIds('MYTH1');
      const roomsAtMyth2 = await roomIds('MYTH2');
      // Room 1 needs caste 10: only the game Alice is a Comet-ish in sees it.
      assert.equal(casteOf('MYTH1') >= 10, roomsAtMyth1.includes(1));
      assert.equal(casteOf('MYTH2') >= 10, roomsAtMyth2.includes(1));
      assert.notDeepEqual(roomsAtMyth1, roomsAtMyth2);

      const one = await stats('MYTH1');
      const two = await stats('MYTH2');
      assert.equal(one.info.rankedScore.gamesPlayed, 20);
      assert.equal(one.info.rankedScore.wins, 15);
      assert.equal(one.info.totalRankedPlayers, 1); // players with a Myth I set
      assert.equal(two.info.rankedScore.gamesPlayed, 5);
      assert.equal(two.info.rankedScore.wins, 2);
      assert.equal(two.info.totalRankedPlayers, 2);
      assert.equal(one.caste, casteOf('MYTH1'));
      assert.equal(two.caste, casteOf('MYTH2'));
      assert.notEqual(one.caste, two.caste);
    } finally {
      room0.stop();
      room1.stop();
    }
  });
});
