/**
 * Regression tests for the G1-G5 security/crash gaps in audit: unauthenticated game scoring (G1), no host allow-list on the room-link and
 * web-admin sockets (G2), an IPv6 peer crashing userd at login (G4), and a room lockable by
 * sockets that never log in (G5). (G3, the game-list port overflow, is covered in
 * test/unit/protocol/roomProtocol.test.ts.)
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { connect, Socket } from 'net';
import { startTestRoom, startTestUserd, TEST_LISTEN_HOST, waitUntil, RANKED_ROOMS_LST, withUserdRoom, withUserd } from '../helpers/testHarness';
import type { TestUserd } from '../helpers/testHarness';
import { hostGame, joinAs, joinRoom, login, roomLinkBarrier } from '../helpers/flows';
import type { JoinRoomResult } from '../helpers/flows';
import { ProtocolClient } from '../helpers/protocolClient';
import { buildGameScore, standingsOf } from '../helpers/standings';
import { decodeServerMessageData } from '../../src/protocol/packets';
import {
  encodeGamePlayerListData,
  encodeGameScoreData,
  encodeRoomLoginData,
} from '../../src/protocol/roomProtocol';
import { MAXIMUM_HANDOFF_TOKEN_SIZE } from '../../src/protocol/constants';
import { encodeRsLoginData, encodeRsPlayerEnterRoomData, encodeRsScoreGameData } from '../../src/protocol/roomLink/packets';
import { buildShortPacket } from '../../src/protocol/shortHeader';
import { ShortHeaderFramer } from '../../src/net/shortHeaderFramer';
import { RoomLinkServer } from '../../src/server/RoomLinkServer';
import { WebAdminServer } from '../../src/server/WebAdminServer';
import { ApiServer, apiTokenFromConfig } from '../../src/api/ApiServer';
import { api } from '../helpers/apiClient';
import { parseSubnet } from '../../src/net/trustedNetworks';
import { GameClassification, PacketType, RoomLinkPacketType, ServerMessageCode } from '../../src/types';
import type { GameScoreEntry, RawPacket } from '../../src/types';
import { myth2 } from '../helpers/scores';

// ---------------------------------------------------------------------------------------
// helpers
// ---------------------------------------------------------------------------------------

function report(from: JoinRoomResult, gameId: number, players: GameScoreEntry[]): void {
  from.client.send(PacketType.GameScore, encodeGameScoreData(buildGameScore(gameId, from.playerId, players)));
}

function gamesPlayed(userd: TestUserd, playerId: number): number {
  return myth2(userd.db.players.findById(playerId)!).rankedScore.gamesPlayed;
}

/** Resolves once the server closes `socket` (or it errors out). */
function closed(socket: Socket): Promise<void> {
  return new Promise((resolve) => {
    if (socket.destroyed) return resolve();
    socket.once('close', () => resolve());
  });
}

function rawConnect(port: number): Promise<Socket> {
  return new Promise((resolve, reject) => {
    const socket = connect(port, '127.0.0.1');
    socket.once('connect', () => resolve(socket));
    socket.once('error', reject);
  });
}

// ---------------------------------------------------------------------------------------
// G1: game scoring requires a logged-in game member and two agreeing reports
// ---------------------------------------------------------------------------------------

test('a socket that never logged in to the room cannot score anyone', async () => {
  await withUserdRoom(async ({ userd, room }) => {
    const victim = await joinAs(userd, room.playerPort, 'victim');

    const rogue = await ProtocolClient.connect(room.playerPort);
    rogue.send(PacketType.GameScore, encodeGameScoreData(buildGameScore(0, victim.playerId, [{ playerId: victim.playerId, won: false }])));
    // A bogus room login on the SAME socket gets an immediate rejection - once it arrives,
    // the room has handled the GameScore before it (and forwarded it, if it was going to).
    rogue.send(PacketType.RoomLogin, encodeRoomLoginData({ token: Buffer.alloc(MAXIMUM_HANDOFF_TOKEN_SIZE, 0x55), name: 'rogue' }));
    await rogue.waitFor(PacketType.ServerMessage);
    await roomLinkBarrier(victim);

    assert.equal(gamesPlayed(userd, victim.playerId), 0);

    rogue.end();
    victim.client.end();
    victim.userdClient.end();
  }, { roomsList: RANKED_ROOMS_LST });
});

test('one report is not enough; a second, matching report from another game member scores the game once', async () => {
  await withUserdRoom(async ({ userd, room }) => {
    const alice = await joinAs(userd, room.playerPort, 'alice');
    const bob = await joinAs(userd, room.playerPort, 'bob');
    const gameId = await hostGame(alice, [alice.playerId, bob.playerId]);
    const standings = [
      { playerId: alice.playerId, won: true },
      { playerId: bob.playerId, won: false },
    ];

    report(alice, gameId, standings);
    report(alice, gameId, standings); // a second report from the same player doesn't count
    await roomLinkBarrier(alice);
    assert.equal(gamesPlayed(userd, alice.playerId), 0);
    assert.equal(gamesPlayed(userd, bob.playerId), 0);

    report(bob, gameId, [...standings].reverse()); // same standings, different order
    await waitUntil(() => gamesPlayed(userd, alice.playerId) === 1);
    // Evenly matched new players, no damage: +16, and bob's -9 is floored at 0.
    assert.equal(myth2(userd.db.players.findById(alice.playerId)!).rankedScore.points, 16);
    assert.equal(myth2(userd.db.players.findById(bob.playerId)!).rankedScore.points, 0);

    // Already scored - further reports are ignored.
    report(bob, gameId, standings);
    await roomLinkBarrier(bob);
    assert.equal(gamesPlayed(userd, alice.playerId), 1);

    for (const p of [alice, bob]) {
      p.client.end();
      p.userdClient.end();
    }
  }, { roomsList: RANKED_ROOMS_LST });
});

test('disagreeing reports do not score the game', async () => {
  await withUserdRoom(async ({ userd, room }) => {
    const alice = await joinAs(userd, room.playerPort, 'alice');
    const bob = await joinAs(userd, room.playerPort, 'bob');
    const gameId = await hostGame(alice, [alice.playerId, bob.playerId]);

    report(alice, gameId, [{ playerId: alice.playerId, won: true }, { playerId: bob.playerId, won: false }]);
    report(bob, gameId, [{ playerId: alice.playerId, won: false }, { playerId: bob.playerId, won: true }]);
    await roomLinkBarrier(alice);
    await roomLinkBarrier(bob);

    assert.equal(gamesPlayed(userd, alice.playerId), 0);
    assert.equal(gamesPlayed(userd, bob.playerId), 0);

    for (const p of [alice, bob]) {
      p.client.end();
      p.userdClient.end();
    }
  }, { roomsList: RANKED_ROOMS_LST });
});

test('players outside the game cannot report it, add themselves to its roster, or score players outside it', async () => {
  await withUserdRoom(async ({ userd, room }) => {
    const alice = await joinAs(userd, room.playerPort, 'alice');
    const bob = await joinAs(userd, room.playerPort, 'bob');
    const eve = await joinAs(userd, room.playerPort, 'eve');
    const mallory = await joinAs(userd, room.playerPort, 'mallory');
    const gameId = await hostGame(alice, [alice.playerId, bob.playerId]);

    // A non-host rewriting someone else's roster is ignored (no GameList Change goes out).
    eve.client.send(PacketType.GamePlayerList, encodeGamePlayerListData({ gameId, playerIds: [eve.playerId, mallory.playerId] }));

    // Two non-members "agreeing" on a result for the real members.
    const forged = [
      { playerId: alice.playerId, won: false },
      { playerId: bob.playerId, won: false },
    ];
    report(eve, gameId, forged);
    report(mallory, gameId, forged);

    // Two real members agreeing, but also awarding a win to an outsider.
    const withOutsider = [
      { playerId: alice.playerId, won: true },
      { playerId: bob.playerId, won: false },
      { playerId: eve.playerId, won: true },
    ];
    report(alice, gameId, withOutsider);
    report(bob, gameId, withOutsider);

    await waitUntil(() => gamesPlayed(userd, alice.playerId) === 1);
    await roomLinkBarrier(eve);
    await roomLinkBarrier(mallory);
    // Not the forged loss. The outsider gets nothing but still counts toward alice's team
    // size (a 2v1 win, E = 2/3): round(32 x (0.6 x 1/3 + 0.4 x 0.5)) = 13.
    assert.equal(myth2(userd.db.players.findById(alice.playerId)!).rankedScore.points, 13);
    assert.equal(gamesPlayed(userd, bob.playerId), 1);
    assert.equal(gamesPlayed(userd, eve.playerId), 0); // outsider entry dropped
    assert.equal(gamesPlayed(userd, mallory.playerId), 0);

    for (const p of [alice, bob, eve, mallory]) {
      p.client.end();
      p.userdClient.end();
    }
  }, { roomsList: RANKED_ROOMS_LST });
});

// ---------------------------------------------------------------------------------------
// G2: host allow-list on room-link / web-admin, and RsLogin-first on room-link
// ---------------------------------------------------------------------------------------

test('room-link, web-admin and API listeners refuse peers outside their trusted networks', async () => {
  const userd = await startTestUserd();
  const onlyTenNet = [parseSubnet('10.0.0.0/8')]; // excludes 127.0.0.1, where this test connects from
  const roomLink = new RoomLinkServer(0, userd.db, userd.roomPassword, undefined, onlyTenNet);
  const webAdmin = new WebAdminServer(0, userd.db, roomLink, onlyTenNet);
  const apiToken = 'a'.repeat(40);
  const apiServer = new ApiServer(0, TEST_LISTEN_HOST, apiToken, { db: userd.db, userServer: userd.userServer, roomLinkServer: roomLink, liveRooms: userd.liveRooms, webRooms: userd.webRooms, serverControl: userd.serverControl, filmsDir: userd.filmsDir, capturesDir: null }, onlyTenNet);
  try {
    roomLink.listen(undefined, TEST_LISTEN_HOST);
    webAdmin.listen(TEST_LISTEN_HOST);
    apiServer.listen();
    await waitUntil(() => roomLink.port !== 0 && webAdmin.port !== 0 && apiServer.port !== 0);

    for (const port of [roomLink.port, webAdmin.port]) {
      const socket = await rawConnect(port);
      const received: Buffer[] = [];
      socket.on('data', (chunk: Buffer) => received.push(chunk));
      socket.on('error', () => {});
      socket.write(buildShortPacket(RoomLinkPacketType.RsLogin, encodeRsLoginData({ port: 1, identifier: 0, password: userd.roomPassword })));
      await closed(socket);
      assert.equal(Buffer.concat(received).length, 0, `port ${port} answered an untrusted peer`);
    }
    assert.equal(userd.db.liveRooms.size, 0);

    // Even with the right token: an untrusted peer is refused (403), not served.
    const refused = await fetch(`http://127.0.0.1:${apiServer.port}/api/v1/status`, { headers: { Authorization: `Bearer ${apiToken}` } });
    assert.equal(refused.status, 403);
  } finally {
    roomLink.close();
    webAdmin.close();
    apiServer.close();
    userd.close();
  }
});

test('the room-link socket ignores every packet sent before a successful RsLogin', async () => {
  await withUserd({}, async (userd) => {
    const victim = userd.db.players.create('victim', 'pw');
    const socket = await rawConnect(userd.roomLinkServer.port);
    const framer = new ShortHeaderFramer();
    const packets: RawPacket[] = [];
    socket.on('data', (chunk: Buffer) => packets.push(...framer.push(chunk)));
    try {
      socket.write(buildShortPacket(RoomLinkPacketType.RsScoreGame, encodeRsScoreGameData({ gameClassification: GameClassification.RankedNormal, game: 'MYTH2', rosterIds: [victim.playerId], reports: [{ reporterId: victim.playerId, standings: standingsOf([0, 1], [{ playerId: victim.playerId, teamIndex: 1 }]) }], demo: false, mapName: '', gameName: '', filmFile: '' })));
      socket.write(buildShortPacket(RoomLinkPacketType.RsPlayerEnterRoom, encodeRsPlayerEnterRoomData({ playerId: victim.playerId, roomId: 2 })));
      // Same socket, so userd has handled both of the above by the time this login's reply arrives.
      socket.write(buildShortPacket(RoomLinkPacketType.RsLogin, encodeRsLoginData({ port: 1, identifier: 0, password: userd.roomPassword })));
      await waitUntil(() => packets.some((p) => p.type === RoomLinkPacketType.RsLoginSuccessful));

      const after = userd.db.players.findById(victim.playerId)!;
      assert.equal(myth2(after).rankedScore.gamesPlayed, 0);
      assert.equal(after.roomId, 0);
    } finally {
      socket.destroy();
    }
  });
});

// ---------------------------------------------------------------------------------------
// G4: an IPv6 peer must not crash the process
// ---------------------------------------------------------------------------------------

test('a real-account login and room join over IPv6 (::1) succeeds instead of crashing userd', async (t) => {
  const probe = await new Promise<boolean>((resolve) => {
    const s = connect({ host: '::1', port: 9 });
    s.once('error', (err: NodeJS.ErrnoException) => resolve(err.code !== 'EADDRNOTAVAIL' && err.code !== 'EAFNOSUPPORT'));
    s.once('connect', () => {
      s.destroy();
      resolve(true);
    });
  });
  if (!probe) {
    t.skip('no IPv6 loopback on this machine');
    return;
  }

  // Only the listeners this test's client reaches over ::1 bind it; the room still reaches
  // userd's room link and game search over 127.0.0.1.
  await withUserdRoom(async ({ userd, room }) => {
    const created = userd.db.players.create('sixer', 'pw');
    const { token, client: userdClient } = await login(userd.userServer.port, { username: 'sixer', password: 'pw', host: '::1' });
    const { playerId, client } = await joinRoom(room.playerPort, token, 'sixer', '::1');
    assert.equal(playerId, created.playerId);
    client.end();
    userdClient.end();
  }, { userServerHost: '::1' }, 0, undefined, { playerHost: '::1' });
});

test('a malformed packet body only drops that connection, not the process', async () => {
  await withUserd({}, async (userd) => {
    const bad = await ProtocolClient.connect(userd.userServer.port);
    bad.send(PacketType.Login, Buffer.from([1])); // far too short for login_data
    await waitUntil(() => bad.closed);

    userd.db.players.create('after', 'pw');
    const { client } = await login(userd.userServer.port, { username: 'after', password: 'pw' });
    client.end();
  });
});

// ---------------------------------------------------------------------------------------
// G5: sockets that never log in are timed out instead of holding room slots forever
// ---------------------------------------------------------------------------------------

test('idle never-logged-in sockets are dropped, so they cannot keep a room full', async () => {
  await withUserd({}, async (userd) => {
    // maximumPlayers 1 -> an accept-time cap of 1 + ROOM_PLAYER_LIMIT_SLOP (15) = 16 sockets.
    // The per-host pending cap (G59) is raised: every socket here comes from loopback.
    const room = await startTestRoom(userd, 0, 1, { loginTimeoutMs: 1000, maxPendingPerHost: 32 });
    try {
      const idle: ProtocolClient[] = [];
      for (let i = 0; i < 16; i++) idle.push(await ProtocolClient.connect(room.playerPort));

      const refused = await ProtocolClient.connect(room.playerPort);
      assert.equal(decodeServerMessageData((await refused.waitFor(PacketType.ServerMessage)).body).code, ServerMessageCode.RoomFull);

      await waitUntil(() => idle.every((c) => c.closed), 5000);

      const player = await joinAs(userd, room.playerPort, 'patient');
      player.client.end();
      player.userdClient.end();
      refused.end();
    } finally {
      room.stop();
    }
  });
});

test('the API refuses a request without the bearer token, or with a wrong one, and answers with it', async () => {
  await withUserd({}, async (userd) => {
    const none = await api(userd, 'GET', '/status', undefined, { token: null });
    assert.equal(none.status, 401);
    assert.equal(none.headers.get('www-authenticate'), 'Bearer');
    assert.equal((await api(userd, 'GET', '/status', undefined, { token: 'wrong' + userd.apiToken })).status, 401);
    assert.equal((await api(userd, 'GET', '/status', undefined, { token: userd.apiToken.slice(0, -1) })).status, 401);
    const ok = await api(userd, 'GET', '/status');
    assert.equal(ok.status, 200);
    assert.equal(ok.json.up, true);
    assert.equal(ok.json.gameServerPort, userd.userServer.port);
    assert.equal(ok.json.lastRerankAt, 0);
    // Unknown routes and wrong methods are errors, not a crash.
    assert.equal((await api(userd, 'GET', '/nope')).status, 404);
    assert.equal((await api(userd, 'DELETE', '/status')).status, 405);
  });
});

test('API_TOKEN must be long enough, and is unset = off', () => {
  assert.equal(apiTokenFromConfig({}), null);
  assert.equal(apiTokenFromConfig({ API_TOKEN: '  ' }), null);
  assert.throws(() => apiTokenFromConfig({ API_TOKEN: 'short' }), /at least 32 bytes/);
  assert.equal(apiTokenFromConfig({ API_TOKEN: 'x'.repeat(32) }), 'x'.repeat(32));
});
