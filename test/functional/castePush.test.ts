/**
 * The live caste push after a scored game (porting-status.md G25): userd sends
 * _rs_client_ranking_packet to each player's room (users_new/main.c:2365-2387), and the room's
 * set_client_ranking (room_new/server_code.c:294-344) sends a changed caste to that player as a
 * _set_player_data_from_metaserver_packet. DEVIATION: the port also broadcasts a PlayerList
 * Change for them to everyone else in the room; the original told only the player.
 *
 * Like the original, scoring a game doesn't rerank - that's the 15-minute timed pass
 * (scheduleRankingRecompute). So the push carries whatever caste the last pass stored, and a
 * caste only changes in a room when a game is scored after a pass that changed it. These
 * tests run that pass by hand with recomputeRankings().
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { startTestRoom, startTestUserd, waitUntil, withUserdRoom } from '../helpers/testHarness';
import type { TestUserd } from '../helpers/testHarness';
import { hostGame, joinAs, joinRoom, login, roomLinkBarrier } from '../helpers/flows';
import { recomputeRankings } from '../../src/db/rankingRecompute';
import type { JoinRoomResult } from '../helpers/flows';
import { buildGameScore } from '../helpers/standings';
import { decodePlayerListData, decodeSetPlayerDataFromMetaserverData, encodeGameScoreData } from '../../src/protocol/roomProtocol';
import { Caste, PacketType, ListVerb } from '../../src/types';
import { myth2 } from '../helpers/scores';

type Player = JoinRoomResult & { userdClient: { end(): void } };

/** alice beats bob; both report, so userd scores the game. Resolves once both are scored. */
async function playScoredGame(userd: TestUserd, alice: Player, bob: Player, gamesBefore = 0): Promise<void> {
  // Settles both players' background self-lookups first, so nothing from login is in flight.
  await roomLinkBarrier(alice);
  await roomLinkBarrier(bob);
  const gameId = await hostGame(alice, [alice.playerId, bob.playerId]);
  const outcome = [
    { playerId: alice.playerId, won: true },
    { playerId: bob.playerId, won: false },
  ];
  alice.client.send(PacketType.GameScore, encodeGameScoreData(buildGameScore(gameId, alice.playerId, outcome)));
  bob.client.send(PacketType.GameScore, encodeGameScoreData(buildGameScore(gameId, bob.playerId, outcome)));
  await waitUntil(() =>
    [alice, bob].every((p) => myth2(userd.db.players.findById(p.playerId)!).rankedScore.gamesPlayed === gamesBefore + 1),
  );
}

/** Consumes every already-received packet of `type`, after a barrier has made that set final. */
async function drain(p: Player, type: PacketType): Promise<void> {
  for (let n = p.client.queued(type); n > 0; n--) await p.client.waitFor(type);
}

/** The PlayerList entries `p` receives next, one packet per expected entry. */
async function nextPlayerListEntries(p: Player, count: number) {
  const entries = [];
  for (let i = 0; i < count; i++) entries.push(...decodePlayerListData((await p.client.waitFor(PacketType.PlayerList)).body));
  return entries;
}

/** Creates an account with `gamesPlayed` ranked games and a stored caste of `rank` (which may
 * be stale, as if no rerank has run since), then logs it in and joins the room. */
async function joinWithRecord(userd: TestUserd, roomPort: number, name: string, gamesPlayed: number, rank: Caste): Promise<Player> {
  const record = userd.db.players.create(name, 'pw');
  myth2(record).rankedScore.gamesPlayed = gamesPlayed;
  myth2(record).rankedScore.rank = rank;
  userd.db.players.update(record);
  const { token, client: userdClient } = await login(userd.userServer.port, { username: name, password: 'pw' });
  return { ...(await joinRoom(roomPort, token, name)), userdClient };
}

/** alice and bob each have one game on record that no rerank has seen yet (still Dagger);
 * carol is a bystander. All three are in the room with nothing left queued, and the timed
 * pass has then run, storing Dagger with Hilt for alice and bob. */
async function setUpAfterRerank(userd: TestUserd, roomPort: number): Promise<[Player, Player, Player]> {
  const alice = await joinWithRecord(userd, roomPort, 'alice', 1, Caste.Dagger);
  const bob = await joinWithRecord(userd, roomPort, 'bob', 1, Caste.Dagger);
  const carol = await joinAs(userd, roomPort, 'carol');
  for (const p of [alice, bob, carol]) {
    await roomLinkBarrier(p);
    await drain(p, PacketType.PlayerList);
  }
  recomputeRankings(userd.db.players, userd.db.orders);
  assert.equal(myth2(userd.db.players.findById(alice.playerId)!).rankedScore.rank, Caste.DaggerWithHilt);
  return [alice, bob, carol];
}

function end(...players: Player[]): void {
  for (const p of players) {
    p.client.end();
    p.userdClient.end();
  }
}

test('a changed caste goes to the player and is broadcast to the rest of the room (ranked room)', async () => {
  const userd = await startTestUserd({ roomsList: 'MYTH 0 1 0 -1 99 0' }); // ranked=1
  try {
    const room = await startTestRoom(userd, 0);
    try {
      const [alice, bob, carol] = await setUpAfterRerank(userd, room.playerPort);

      // The timed pass itself tells no room anything, like the original (its
      // update_rooms_on_rank_data only sends caste breakpoints).
      for (const p of [alice, bob, carol]) await roomLinkBarrier(p);
      for (const p of [alice, bob, carol]) {
        assert.equal(p.client.queued(PacketType.SetPlayerDataFromMetaserver), 0);
        assert.equal(p.client.queued(PacketType.PlayerList), 0);
      }

      await playScoredGame(userd, alice, bob, 1);
      // The game itself didn't rerank: two games would be Kris Knife.
      assert.equal(myth2(userd.db.players.findById(alice.playerId)!).rankedScore.rank, Caste.DaggerWithHilt);

      // The push after the game carries the stored Dagger with Hilt, which differs from the
      // Dagger the room cached at login. Each player gets their own entry as the original's
      // self-directed packet...
      for (const p of [alice, bob]) {
        const pushed = decodeSetPlayerDataFromMetaserverData((await p.client.waitFor(PacketType.SetPlayerDataFromMetaserver)).body);
        assert.equal(pushed.playerId, p.playerId);
        assert.equal(pushed.caste, Caste.DaggerWithHilt);
        assert.equal(pushed.ranking, Caste.DaggerWithHilt);
      }

      // ...and everyone else gets a PlayerList Change: the bystander sees both, each player
      // sees the other's (not their own a second time).
      const seenByCarol = await nextPlayerListEntries(carol, 2);
      assert.deepEqual(seenByCarol.map((e) => e.player.playerId).sort(), [alice.playerId, bob.playerId].sort());
      for (const e of seenByCarol) {
        assert.equal(e.verb, ListVerb.Change);
        assert.equal(e.player.caste, Caste.DaggerWithHilt);
      }
      for (const [p, other] of [[alice, bob], [bob, alice]] as const) {
        const [e] = await nextPlayerListEntries(p, 1);
        assert.equal(e!.verb, ListVerb.Change);
        assert.equal(e!.player.playerId, other.playerId);
        assert.equal(e!.player.caste, Caste.DaggerWithHilt);
      }

      for (const p of [alice, bob, carol]) await roomLinkBarrier(p);
      for (const p of [alice, bob, carol]) {
        assert.equal(p.client.queued(PacketType.SetPlayerDataFromMetaserver), 0);
        assert.equal(p.client.queued(PacketType.PlayerList), 0);
      }

      end(alice, bob, carol);
    } finally {
      room.stop();
    }
  } finally {
    userd.close();
  }
});

test('a game in an unranked room is scored into the unranked score, not the ranked one', async () => {
  const userd = await startTestUserd(); // room 0 is unranked
  try {
    const room = await startTestRoom(userd, 0);
    try {
      const [alice, bob, carol] = await setUpAfterRerank(userd, room.playerPort);
      const gameId = await hostGame(alice, [alice.playerId, bob.playerId]);
      const outcome = [
        { playerId: alice.playerId, won: true },
        { playerId: bob.playerId, won: false },
      ];
      alice.client.send(PacketType.GameScore, encodeGameScoreData(buildGameScore(gameId, alice.playerId, outcome)));
      bob.client.send(PacketType.GameScore, encodeGameScoreData(buildGameScore(gameId, bob.playerId, outcome)));
      for (const p of [alice, bob, carol]) await roomLinkBarrier(p);

      const aliceSet = myth2(userd.db.players.findById(alice.playerId)!);
      assert.equal(aliceSet.rankedScore.gamesPlayed, 1); // the one from setup
      assert.equal(aliceSet.unrankedScore.gamesPlayed, 1); // this one

      end(alice, bob, carol);
    } finally {
      room.stop();
    }
  } finally {
    userd.close();
  }
});

test('in an unranked room the push carries NONE for both caste and ranking', async () => {
  const userd = await startTestUserd(); // room 0 is unranked
  try {
    const room = await startTestRoom(userd, 0);
    try {
      const [alice, bob, carol] = await setUpAfterRerank(userd, room.playerPort);
      // A game here isn't scored any more, so nothing would trigger the push; send it the way
      // a scored game does (the room's handling of it is what's under test).
      for (const p of [alice, bob]) userd.roomLinkServer['sendClientRanking'](p.playerId, 'MYTH2');

      // The player's own packet NONEs both fields, as in the original...
      const pushed = decodeSetPlayerDataFromMetaserverData((await alice.client.waitFor(PacketType.SetPlayerDataFromMetaserver)).body);
      assert.equal(pushed.playerId, alice.playerId);
      assert.equal(pushed.caste, -1);
      assert.equal(pushed.ranking, -1);

      // ...while the broadcast is an ordinary roster entry: caste NONE, ranking the raw caste.
      const seenByCarol = await nextPlayerListEntries(carol, 2);
      const aliceEntry = seenByCarol.find((e) => e.player.playerId === alice.playerId)!;
      assert.equal(aliceEntry.verb, ListVerb.Change);
      assert.equal(aliceEntry.player.caste, -1);
      assert.equal(aliceEntry.player.ranking, Caste.DaggerWithHilt);

      end(alice, bob, carol);
    } finally {
      room.stop();
    }
  } finally {
    userd.close();
  }
});

test('no push or broadcast when no rerank has changed the stored caste, even if the game would', async () => {
  await withUserdRoom(async ({ userd, room }) => {
    const alice = await joinAs(userd, room.playerPort, 'alice');
    const bob = await joinAs(userd, room.playerPort, 'bob');
    for (const p of [alice, bob]) {
      await roomLinkBarrier(p);
      await drain(p, PacketType.PlayerList);
    }
    // A first game earns Dagger with Hilt, but only the next timed pass would store it.
    await playScoredGame(userd, alice, bob);
    assert.equal(myth2(userd.db.players.findById(alice.playerId)!).rankedScore.rank, Caste.Dagger);

    for (const p of [alice, bob]) await roomLinkBarrier(p);
    for (const p of [alice, bob]) {
      assert.equal(p.client.queued(PacketType.SetPlayerDataFromMetaserver), 0);
      assert.equal(p.client.queued(PacketType.PlayerList), 0, 'no roster broadcast either');
    }

    end(alice, bob);
  }, { roomsList: 'MYTH 0 1 0 -1 99 0' });
});
