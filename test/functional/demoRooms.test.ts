/**
 * Demo rooms (55, 56): a demo client sees and enters only them, everyone else none, staff
 * everything; finding players follows the room
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { startTestRoom, waitUntil, withUserd } from '../helpers/testHarness';
import type { TestUserd } from '../helpers/testHarness';
import { hostGame, joinRoom, login, LoginRejected, roomLinkBarrier } from '../helpers/flows';
import { anyGameSearchQuery, anyGsQuery, queryGameSearch } from '../helpers/gameSearchClient';
import { LOGIN_APPLICATION_IS_DEMO_FLAG } from '../../src/protocol/constants';
import { encodeRsLoginData, encodeRsScoreGameData } from '../../src/protocol/roomLink/packets';
import { buildShortPacket } from '../../src/protocol/shortHeader';
import { ShortHeaderFramer } from '../../src/net/shortHeaderFramer';
import { connect } from 'net';
import type { Socket } from 'net';
import { buildGameScore, standingsOf } from '../helpers/standings';
import {
  decodeBuddyListData,
  decodeGameListData,
  decodePlayerSearchListData,
  decodeUpdatePlayerBuddyListData,
  encodeCreateGameData,
  encodeGameScoreData,
  encodeGameSearchQueryData,
  encodePlayerSearchQueryData,
} from '../../src/protocol/roomProtocol';
import { BuddyStatus, GameClassification, PacketType, RoomLinkPacketType, ServerMessageCode } from '../../src/types';
import type { PlayerRecord, RawPacket } from '../../src/types';
import { myth2 } from '../helpers/scores';

const ROOMS = ['MYTH 0 0 0 -1 99 0', 'MYTH 55 0 0 -1 99 0', 'MYTH 56 0 0 -1 99 0'].join('\n');
const DEMO = LOGIN_APPLICATION_IS_DEMO_FLAG;

function createAccount(userd: TestUserd, name: string, staff = false): PlayerRecord {
  const player = userd.db.players.create(name, 'pw');
  if (staff) {
    player.isAdmin = true;
    userd.db.players.update(player);
  }
  return player;
}

test('room list: a demo client (guest or account) sees only 55 and 56, a regular one never, staff everything', async () => {
  await withUserd({ roomsList: ROOMS }, async (userd) => {
    const rooms = [await startTestRoom(userd, 0), await startTestRoom(userd, 55), await startTestRoom(userd, 56)];
    try {
    const port = userd.userServer.port;
    for (const name of ['reg', 'dem']) createAccount(userd, name);
    createAccount(userd, 'boss', true);
    const ids = async (options: Parameters<typeof login>[1]): Promise<number[]> => {
      const { client, rooms } = await login(port, options);
      client.end();
      return rooms.map((r) => r.roomId).sort((a, b) => a - b);
    };

    assert.deepEqual(await ids({ username: 'guest' }), [0]);
    assert.deepEqual(await ids({ username: 'guest', flags: DEMO }), [55, 56]);
    assert.deepEqual(await ids({ username: 'reg', password: 'pw' }), [0]);
    assert.deepEqual(await ids({ username: 'dem', password: 'pw', flags: DEMO }), [55, 56]);
    assert.deepEqual(await ids({ username: 'boss', password: 'pw' }), [0, 55, 56]);
    assert.deepEqual(await ids({ username: 'boss', password: 'pw', flags: DEMO }), [0, 55, 56]);
    } finally {
      rooms.forEach((room) => room.stop());
    }
  });
});

test('room entry is enforced by the room: regular clients are refused by a demo room, demo clients by a regular one, staff enter both', async () => {
  await withUserd({ roomsList: ROOMS }, async (userd) => {
    const regular = await startTestRoom(userd, 0);
    const demo = await startTestRoom(userd, 55);
    try {
      for (const name of ['reg', 'dem']) createAccount(userd, name);
      createAccount(userd, 'boss', true);
      const token = async (username: string, flags = 0): Promise<Buffer> => {
        const r = await login(userd.userServer.port, { username, password: username === 'guest' ? undefined : 'pw', flags });
        return r.token;
      };
      const refused = async (port: number, tok: Buffer, name: string): Promise<void> => {
        await assert.rejects(joinRoom(port, tok, name), (err: unknown) => err instanceof LoginRejected && err.code === ServerMessageCode.UnknownGameType);
      };

      await refused(demo.playerPort, await token('guest'), 'g1');
      await refused(demo.playerPort, await token('reg'), 'reg');
      await refused(regular.playerPort, await token('guest', DEMO), 'g2');
      await refused(regular.playerPort, await token('dem', DEMO), 'dem');

      (await joinRoom(demo.playerPort, await token('guest', DEMO), 'g3')).client.end();
      (await joinRoom(demo.playerPort, await token('dem', DEMO), 'dem')).client.end();
      (await joinRoom(regular.playerPort, await token('guest'), 'g4')).client.end();
      (await joinRoom(regular.playerPort, await token('boss'), 'boss')).client.end();
      (await joinRoom(demo.playerPort, await token('boss'), 'boss')).client.end();
      (await joinRoom(demo.playerPort, await token('boss', DEMO), 'boss')).client.end();
      (await joinRoom(regular.playerPort, await token('boss', DEMO), 'boss')).client.end();
    } finally {
      regular.stop();
      demo.stop();
    }
  });
});

test('Player Search and buddy status stop at the demo-room boundary; staff see across it', async () => {
  await withUserd({ roomsList: ROOMS }, async (userd) => {
    const regular = await startTestRoom(userd, 0);
    const demoA = await startTestRoom(userd, 55);
    const demoB = await startTestRoom(userd, 56);
    try {
      const [regAccount, demoaAccount, demobAccount] = ['reg', 'demoa', 'demob'].map((name) => createAccount(userd, name)) as [PlayerRecord, PlayerRecord, PlayerRecord];
      createAccount(userd, 'boss', true);
      // reg and demoa list each other, and demob lists demoa; set before joining so the room's cached copy has them.
      regAccount.buddies = [{ playerId: demoaAccount.playerId, status: BuddyStatus.Active }];
      demoaAccount.buddies = [{ playerId: regAccount.playerId, status: BuddyStatus.Active }];
      demobAccount.buddies = [{ playerId: demoaAccount.playerId, status: BuddyStatus.Active }];
      for (const account of [regAccount, demoaAccount, demobAccount]) userd.db.players.update(account);
      const enter = async (room: typeof regular, name: string, flags = 0) => {
        const { token, client: userdClient } = await login(userd.userServer.port, { username: name, password: 'pw', flags });
        const joined = await joinRoom(room.playerPort, token, name);
        await waitUntil(() => userd.db.onlinePlayerIds.has(joined.playerId));
        return { ...joined, userdClient };
      };
      const search = async (p: Awaited<ReturnType<typeof enter>>, needle: string): Promise<string[]> => {
        p.client.send(PacketType.PlayerSearchQuery, encodePlayerSearchQueryData(needle));
        const results = decodePlayerSearchListData((await p.client.waitFor(PacketType.PlayerSearchList)).body);
        return results.map((e) => userd.db.players.findById(e.playerId)!.login).sort();
      };

      const reg = await enter(regular, 'reg');
      const demoa = await enter(demoA, 'demoa', DEMO);
      const demob = await enter(demoB, 'demob', DEMO);
      const boss = await enter(regular, 'boss');

      assert.deepEqual(await search(demoa, 'demo'), ['demob']); // demo finds demo, not regular or staff-in-a-regular-room
      assert.deepEqual(await search(demoa, 'reg'), []);
      assert.deepEqual(await search(demoa, 'boss'), []);
      assert.deepEqual(await search(reg, 'demo'), []);
      assert.deepEqual(await search(reg, 'boss'), ['boss']);
      assert.deepEqual(await search(boss, 'demo'), ['demoa', 'demob']);

      // reg's buddy demoa is across the boundary: the query reply gives no room to go to.
      reg.client.send(PacketType.BuddyQuery);
      const buddies = decodeBuddyListData((await reg.client.waitFor(PacketType.BuddyList)).body);
      assert.equal(buddies.length, 1);
      assert.equal(buddies[0]!.roomId, 0);
      assert.notEqual(buddies[0]!.roomId, demoA.roomId);

      reg.client.end();
      await waitUntil(() => !userd.db.onlinePlayerIds.has(reg.playerId));
      const back = await enter(regular, 'reg');
      // The enter push to reg's own room lists demoa as Offline.
      const pushed = decodeUpdatePlayerBuddyListData((await back.client.waitFor(PacketType.UpdatePlayerBuddyList)).body);
      assert.equal(pushed.find((b) => b.playerId === demoa.playerId)!.status, BuddyStatus.Offline);

      for (const p of [reg, demoa, demob, boss, back]) {
        p.client.end();
        p.userdClient.end();
      }
    } finally {
      regular.stop();
      demoA.stop();
      demoB.stop();
    }
  });
});

test('game search: a game in 55 is found from 56 but not from a regular room; staff find it from anywhere', async () => {
  await withUserd({ roomsList: ROOMS }, async (userd) => {
    const regular = await startTestRoom(userd, 0);
    const demoA = await startTestRoom(userd, 55);
    const demoB = await startTestRoom(userd, 56);
    try {
      createAccount(userd, 'boss', true);
      const guestIn = async (room: typeof regular, flags: number, name: string) => {
        const { token, client } = await login(userd.userServer.port, { username: 'guest', flags });
        const joined = await joinRoom(room.playerPort, token, name);
        return { ...joined, userdClient: client };
      };
      const host = await guestIn(demoA, DEMO, 'host');
      const fromDemo = await guestIn(demoB, DEMO, 'fromdemo');
      const fromRegular = await guestIn(regular, 0, 'fromregular');
      const { token, client: bossUserd } = await login(userd.userServer.port, { username: 'boss', password: 'pw' });
      const boss = await joinRoom(regular.playerPort, token, 'boss');

      host.client.send(PacketType.CreateGame, encodeCreateGameData({ port: 6500, order: 0, gameData: Buffer.alloc(0) }));
      await host.client.waitFor(PacketType.GameList);

      const found = async (p: { client: typeof host.client }): Promise<void> => {
        p.client.send(PacketType.GameSearchQuery, encodeGameSearchQueryData(anyGameSearchQuery()));
        assert.equal(decodeGameListData((await p.client.waitFor(PacketType.GameListPref)).body).length, 1);
      };
      // The daemon learns of the game asynchronously; poll it directly (as a regular room).
      await waitUntil(async () => (await queryGameSearch(userd.gameSearchServer.port, anyGsQuery({ allowAllRooms: true }))).results.length === 1);
      await found(fromDemo); // 56 -> 55
      await found(boss); // staff in a regular room, via the room relay

      const asRoom = async (roomId: number, allowAllRooms = false): Promise<number> =>
        (await queryGameSearch(userd.gameSearchServer.port, anyGsQuery({ allowAllRooms }), 2000, roomId)).results.length;
      assert.equal(await asRoom(0), 0); // regular room: hidden
      assert.equal(await asRoom(0, true), 1);
      assert.equal(await asRoom(56), 1);
      assert.equal(await asRoom(55), 1);

      for (const p of [host, fromDemo, fromRegular, boss]) p.client.end();
      for (const c of [host.userdClient, fromDemo.userdClient, fromRegular.userdClient, bossUserd]) c.end();
    } finally {
      regular.stop();
      demoA.stop();
      demoB.stop();
    }
  });
});

// ---------------------------------------------------------------------------------------
// demo rooms never score (per-game-scores-plan.md, D12)
// ---------------------------------------------------------------------------------------

function rawConnect(port: number): Promise<Socket> {
  return new Promise((resolve, reject) => {
    const socket = connect(port, '127.0.0.1');
    socket.once('connect', () => resolve(socket));
    socket.once('error', reject);
  });
}

const RANKED_DEMO_ROOMS = ['MYTH 0 1 0 -1 99 0', 'MYTH 55 1 0 -1 99 0'].join('\n');

/** Two accounts report the same result for a game they host together in `room`. */
async function playAndReport(userd: TestUserd, room: { playerPort: number }, flags: { alice: number; bob: number }): Promise<{ alice: PlayerRecord; bob: PlayerRecord }> {
  const alice = createAccount(userd, 'alice');
  const bob = createAccount(userd, 'bob');
  const join = async (name: string, f: number) => joinRoom(room.playerPort, (await login(userd.userServer.port, { username: name, password: 'pw', flags: f })).token, name);
  const a = await join('alice', flags.alice);
  const b = await join('bob', flags.bob);
  const gameId = await hostGame(a, [a.playerId, b.playerId]);
  for (const p of [a, b]) {
    p.client.send(PacketType.GameScore, encodeGameScoreData(buildGameScore(gameId, p.playerId, [
      { playerId: a.playerId, won: true },
      { playerId: b.playerId, won: false },
    ])));
  }
  await roomLinkBarrier(a);
  await roomLinkBarrier(b);
  return { alice, bob };
}

test('a demo room registered ranked is advertised unranked, and a game in it is never scored', async () => {
  await withUserd({ roomsList: RANKED_DEMO_ROOMS }, async (userd) => {
    assert.equal(userd.db.findRoomListEntry(55)!.ranked, false); // the store refuses the flag
    const room = await startTestRoom(userd, 55);
    try {
      const { alice, bob } = await playAndReport(userd, room, { alice: DEMO, bob: DEMO });
      assert.equal(userd.db.scoredGames.all().length, 0);
      assert.equal(myth2(userd.db.players.findById(alice.playerId)!).rankedScore.gamesPlayed, 0);
      assert.equal(myth2(userd.db.players.findById(bob.playerId)!).rankedScore.gamesPlayed, 0);
    } finally {
      room.stop();
    }
  });
});

test('userd refuses an RsScoreGame from a demo room even when the room forwards it', async () => {
  await withUserd({ roomsList: RANKED_DEMO_ROOMS }, async (userd) => {
    const alice = createAccount(userd, 'alice');
    const bob = createAccount(userd, 'bob');
    const socket = await rawConnect(userd.roomLinkServer.port);
    const framer = new ShortHeaderFramer();
    const packets: RawPacket[] = [];
    socket.on('data', (chunk: Buffer) => packets.push(...framer.push(chunk)));
    try {
      const send = (type: RoomLinkPacketType, body: Buffer) => socket.write(buildShortPacket(type, body));
      const reports = [alice, bob].map((p) => ({ reporterId: p.playerId, standings: standingsOf([0, 1], [{ playerId: alice.playerId, teamIndex: 0 }, { playerId: bob.playerId, teamIndex: 1 }]) }));
      const score = (demo: boolean) => encodeRsScoreGameData({ gameClassification: GameClassification.RankedNormal, game: 'MYTH2', rosterIds: [alice.playerId, bob.playerId], reports, demo, mapName: '', gameName: '', filmFile: '' });

      send(RoomLinkPacketType.RsLogin, encodeRsLoginData({ port: 1, identifier: 55, password: userd.roomPassword }));
      await waitUntil(() => packets.some((p) => p.type === RoomLinkPacketType.RsLoginSuccessful));
      send(RoomLinkPacketType.RsScoreGame, score(false));
      // A second room-link login attempt on the same socket is a handled packet, so its reply orders after the score.
      send(RoomLinkPacketType.RsLogin, encodeRsLoginData({ port: 1, identifier: 55, password: userd.roomPassword }));
      await waitUntil(() => packets.some((p) => p.type === RoomLinkPacketType.RsLoginFailure));
      assert.equal(userd.db.scoredGames.all().length, 0);
      assert.equal(myth2(userd.db.players.findById(alice.playerId)!).rankedScore.gamesPlayed, 0);
    } finally {
      socket.destroy();
    }
  });
});

test('a demo client on the roster voids a game in a regular ranked room', async () => {
  await withUserd({ roomsList: RANKED_DEMO_ROOMS }, async (userd) => {
    const room = await startTestRoom(userd, 0);
    try {
      // staff may enter a regular room on a demo client; here the accounts are staff so the demo flag is accepted
      for (const name of ['alice', 'bob']) {
        const staff = userd.db.players.create(name, 'pw');
        staff.isAdmin = true;
        userd.db.players.update(staff);
      }
      const join = async (name: string, f: number) => joinRoom(room.playerPort, (await login(userd.userServer.port, { username: name, password: 'pw', flags: f })).token, name);
      const a = await join('alice', 0);
      const b = await join('bob', DEMO);
      const gameId = await hostGame(a, [a.playerId, b.playerId]);
      for (const p of [a, b]) {
        p.client.send(PacketType.GameScore, encodeGameScoreData(buildGameScore(gameId, p.playerId, [
          { playerId: a.playerId, won: true },
          { playerId: b.playerId, won: false },
        ])));
      }
      await roomLinkBarrier(a);
      assert.equal(userd.db.scoredGames.all().length, 0);
      assert.equal(myth2(userd.db.players.findById(a.playerId)!).rankedScore.gamesPlayed, 0);
    } finally {
      room.stop();
    }
  });
});

test('control: the same game in a regular ranked room with no demo client is scored', async () => {
  await withUserd({ roomsList: RANKED_DEMO_ROOMS }, async (userd) => {
    const room = await startTestRoom(userd, 0);
    try {
      const { alice } = await playAndReport(userd, room, { alice: 0, bob: 0 });
      await waitUntil(() => myth2(userd.db.players.findById(alice.playerId)!).rankedScore.gamesPlayed === 1);
      assert.equal(userd.db.scoredGames.all().length, 1);
    } finally {
      room.stop();
    }
  });
});
