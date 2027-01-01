/**
 * A real client's game, replayed byte for byte (test/helpers/realClientGame.ts): the room
 * must accept both _game_score_packets, agree on them, and userd must score and store the
 * game - checked against what the Elo rules say this exact game is worth.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { startTestRoom, waitUntil, withUserd, RANKED_ROOMS_LST } from '../helpers/testHarness';
import { joinRoom, login, roomLinkBarrier } from '../helpers/flows';
import * as captured from '../helpers/realClientGame';
import { GameClassification, PacketType, ScoredGameOutcome } from '../../src/types';
import { decodeCreateGameData, encodeCreateGameData } from '../../src/protocol/roomProtocol';
import { GAME_DESCRIPTION_TIME_LIMIT_OFFSET, RANKED_MINIMUM_TIME_LIMIT } from '../../src/protocol/constants';
import type { TestUserd } from '../helpers/testHarness';
import { myth2 } from '../helpers/scores';

const hex = (text: string) => Buffer.from(text, 'hex');

/** A captured _create_game_packet with its description's time limit raised to `ticks`. The game was captured in an
 * unranked room with a 2-minute limit; a ranked room's client would have forced at least 6 (rooms/rankedRules.ts). */
function withTimeLimit(body: Buffer, ticks: number): Buffer {
  const data = decodeCreateGameData(body);
  const gameData = Buffer.from(data.gameData);
  gameData.writeInt32BE(ticks, GAME_DESCRIPTION_TIME_LIMIT_OFFSET);
  return encodeCreateGameData({ ...data, gameData });
}

/** Replays the captured game in ranked room 0 (both reports agree); resolves with the stored game once userd has it. */
async function replay(userd: TestUserd, createGame: (body: Buffer) => Buffer): Promise<{ end: () => void }> {
  const room = await startTestRoom(userd, 0);
  try {
    return await replayIn(userd, room.playerPort, createGame, () => room.stop());
  } catch (err) {
    room.stop();
    throw err;
  }
}

async function replayIn(userd: TestUserd, roomPort: number, createGame: (body: Buffer) => Buffer, stopRoom: () => void): Promise<{ end: () => void }> {
  // The captured clients were player ids 1 and 2, which the standings refer to.
  for (const name of ['ashendwarf', 'bloodwight']) userd.db.players.create(name, 'pw');
  const [host, joiner] = await Promise.all(
    ['ashendwarf', 'bloodwight'].map(async (name) => {
      const { token, client: userdClient } = await login(userd.userServer.port, { username: name, password: 'pw' });
      return { ...(await joinRoom(roomPort, token, name)), userdClient };
    }),
  );
  assert.deepEqual([host!.playerId, joiner!.playerId], [1, 2]);

  host!.client.send(PacketType.CreateGame, createGame(hex(captured.hostCreateGame)));
  await host!.client.waitFor(PacketType.GameList);
  host!.client.send(PacketType.ResetGame, Buffer.alloc(0));
  host!.client.send(PacketType.GamePlayerList, hex(captured.hostGamePlayerList));
  host!.client.send(PacketType.StartGame, hex(captured.hostStartGame));
  // (Packet 123, which both clients send here, is left out: without film capture the
  // room disconnects a client for an unknown packet type - see G32.)
  host!.client.send(PacketType.CreateGame, createGame(hex(captured.hostCreateGameAgain)));
  await roomLinkBarrier(host!);
  host!.client.send(PacketType.GameScore, hex(captured.hostGameScore));
  joiner!.client.send(PacketType.GameScore, hex(captured.joinerGameScore));
  await waitUntil(() => userd.db.scoredGames.all().length === 1);
  return {
    end: () => {
      for (const p of [host!, joiner!]) {
        p.client.end();
        p.userdClient.end();
      }
      stopRoom();
    },
  };
}

test('a real Myth II 1v1 (Last Man on the Hill), replayed in a ranked room with a ranked time limit, is scored as the rules say', async () => {
  await withUserd({ roomsList: RANKED_ROOMS_LST }, async (userd) => {
    // Captured in an unranked room, which is practice now; only the description's time limit is raised.
    const replayed = await replay(userd, (body) => withTimeLimit(body, RANKED_MINIMUM_TIME_LIMIT));
    try {
      const [game] = userd.db.scoredGames.all();
      assert.equal(game!.outcome, ScoredGameOutcome.Scored);
      assert.equal(game!.classification, GameClassification.RankedNormal);
      assert.equal(game!.game_type, 2);
      assert.equal(game!.time_limit, 3600);
      assert.equal(game!.time_elapsed, 4815);
      assert.deepEqual(userd.db.scoredGames.reports(game!.id).map((r) => r.reporter_id), [1, 2]);

      // Two new players: both rated as the average (0), E = 0.5, and no damage in either
      // report, so d = 0.5. The winner: round(32 x (0.6 x 0.5 + 0.4 x 0.5)) = +16. The loser:
      // -(1 + round(15 x 0.5)) = -9, floored at 0.
      const ashendwarf = myth2(userd.db.players.findById(1)!).rankedScore;
      const bloodwight = myth2(userd.db.players.findById(2)!).rankedScore;
      assert.deepEqual([ashendwarf.gamesPlayed, ashendwarf.wins, ashendwarf.losses, ashendwarf.points], [1, 1, 0, 16]);
      assert.deepEqual([bloodwight.gamesPlayed, bloodwight.wins, bloodwight.losses, bloodwight.points], [1, 0, 1, 0]);
      assert.deepEqual(myth2(userd.db.players.findById(1)!).rankedScoresByGameType[2]!.points, 16);
      const results = userd.db.scoredGames.results(game!.id).filter((r) => r.bucket === -1);
      assert.deepEqual(results.map((r) => [r.player_id, r.expected, r.damage_part, r.raw_change, r.change]), [
        [1, 0.5, 0.5, 16, 16],
        [2, 0.5, 0.5, -9, 0],
      ]);
    } finally {
      replayed.end();
    }
  });
});

test('the same captured game as it was hosted (a 2-minute limit) breaks the ranked-room rules: a ranked room scores it unranked', async () => {
  await withUserd({ roomsList: RANKED_ROOMS_LST }, async (userd) => {
    const replayed = await replay(userd, (body) => body);
    try {
      const [game] = userd.db.scoredGames.all();
      assert.equal(game!.classification, GameClassification.UnrankedNormal);
      assert.equal(game!.time_limit, 3600, 'the standings carry the same limit the description does');
      assert.equal(myth2(userd.db.players.findById(1)!).rankedScore.gamesPlayed, 0);
      assert.equal(myth2(userd.db.players.findById(2)!).rankedScore.gamesPlayed, 0);
    } finally {
      replayed.end();
    }
  });
});
