/**
 * Smaller room-handler differences against room_new/server_code.c (porting-status.md G13):
 * the game-player-list reply, when the game list goes out, the default caste, keepalive
 * timing, whisper relaying, and `.message` from a gagged player.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { withUserdRoom } from '../helpers/testHarness';
import type { TestUserd } from '../helpers/testHarness';
import { buildTestPlayerData, joinAs, joinRoom, login, roomLinkBarrier } from '../helpers/flows';
import type { JoinRoomResult } from '../helpers/flows';
import { ProtocolClient } from '../helpers/protocolClient';
import {
  decodeChatMessageData,
  decodeGameListData,
  decodePlayerListData,
  encodeChatMessageData,
  encodeCreateGameData,
  encodeGamePlayerListData,
  encodePlayerInfoQueryData,
  encodeRoomLoginData,
  encodeSetPlayerModeData,
} from '../../src/protocol/roomProtocol';
import { PacketType, PlayerMode } from '../../src/types';

const NONE = 0xffffffff;

function say(player: JoinRoomResult, message: string, selectedPlayerId = NONE): void {
  player.client.send(
    PacketType.RoomBroadcast,
    encodeChatMessageData({ playerId: 0, playerName: '', message, color: { red: 0, green: 0, blue: 0, flags: 0 }, flags: 0, selectedPlayerId }),
  );
}

/** A client-built _directed_data_packet body: 8-byte prefix (target, echo) + chat packet. */
function whisper(targetPlayerId: number, localEcho: boolean, message: string): Buffer {
  const prefix = Buffer.alloc(8);
  prefix.writeUInt32BE(targetPlayerId >>> 0, 0);
  prefix.writeInt32BE(localEcho ? 1 : 0, 4);
  const chat = encodeChatMessageData({
    playerId: 12345, // spoofed; the room must overwrite it
    playerName: 'Whisperer',
    message,
    color: { red: 0x1111, green: 0x2222, blue: 0x3333, flags: 0x4444 },
    flags: 1,
    selectedPlayerId: targetPlayerId >>> 0,
  });
  return Buffer.concat([prefix, chat]);
}

function setMode(player: JoinRoomResult, mode: number): void {
  player.client.send(PacketType.SetPlayerMode, encodeSetPlayerModeData({ mode }));
}

async function withRoom<T>(fn: (userd: TestUserd, roomPort: number) => Promise<T>, overrides = {}): Promise<T> {
  return withUserdRoom(async ({ userd, room }) => {
    return await fn(userd, room.playerPort);
  }, {}, 0, 40, overrides);
}

test('a game player list updates the roster without broadcasting a game-list Change', async () => {
  await withRoom(async (userd, roomPort) => {
    const host = await joinAs(userd, roomPort, 'host');
    const other = await joinAs(userd, roomPort, 'other');
    host.client.send(PacketType.CreateGame, encodeCreateGameData({ port: 6500, order: 0, gameData: Buffer.alloc(0) }));
    const [added] = decodeGameListData((await host.client.waitFor(PacketType.GameList)).body);
    await other.client.waitFor(PacketType.GameList);

    host.client.send(PacketType.GamePlayerList, encodeGamePlayerListData({ gameId: added!.game.gameId, playerIds: [host.playerId, other.playerId] }));
    await roomLinkBarrier(host);
    await roomLinkBarrier(other);
    assert.equal(host.client.queued(PacketType.GameList), 0);
    assert.equal(other.client.queued(PacketType.GameList), 0);
    for (const c of [host.client, other.client, host.userdClient, other.userdClient]) c.end();
  });
});

test('the game list goes out after the first set_player_data, not at room login', async () => {
  await withRoom(async (userd, roomPort) => {
    const host = await joinAs(userd, roomPort, 'host');
    host.client.send(PacketType.CreateGame, encodeCreateGameData({ port: 6500, order: 0, gameData: Buffer.alloc(0) }));
    await host.client.waitFor(PacketType.GameList);

    userd.db.players.create('late', 'pw');
    const { token, client: userdClient } = await login(userd.userServer.port, { username: 'late', password: 'pw' });
    const client = await ProtocolClient.connect(roomPort);
    client.send(PacketType.RoomLogin, encodeRoomLoginData({ token, name: 'late' }));
    await client.waitFor(PacketType.RoomLoginSuccessful);
    client.send(PacketType.PlayerInfoQuery, encodePlayerInfoQueryData({ requestedPlayerId: host.playerId }));
    await client.waitFor(PacketType.PlayerInfo);
    assert.equal(client.queued(PacketType.GameList), 0, 'game list sent before set_player_data');

    client.send(PacketType.SetPlayerData, buildTestPlayerData('late'));
    const [entry] = decodeGameListData((await client.waitFor(PacketType.GameList)).body);
    assert.equal(entry!.game.creatingPlayerId, host.playerId);
    for (const c of [client, userdClient, host.client, host.userdClient]) c.end();
  });
});

test('a guest\'s default caste is NONE, not 0 (Dagger)', async () => {
  await withRoom(async (userd, roomPort) => {
    const { token, client: userdClient } = await login(userd.userServer.port, { username: 'guest' });
    const client = await ProtocolClient.connect(roomPort);
    client.send(PacketType.RoomLogin, encodeRoomLoginData({ token, name: 'guest' }));
    await client.waitFor(PacketType.RoomLoginSuccessful);
    client.send(PacketType.SetPlayerData, buildTestPlayerData('guest'));
    const [self] = decodePlayerListData((await client.waitFor(PacketType.PlayerList)).body);
    assert.equal(self!.player.ranking, -1);
    assert.equal(self!.player.caste, -1);
    client.end();
    userdClient.end();
  });
});

test('an idle client is pinged once per idle period and dropped after the fourth, like ping_client', async () => {
  const idleMs = 200;
  await withRoom(
    async (userd, roomPort) => {
      const quiet = await joinAs(userd, roomPort, 'quiet');
      const pings: number[] = [];
      while (!quiet.client.closed) {
        try {
          await quiet.client.waitFor(PacketType.Keepalive, idleMs * 3);
          pings.push(Date.now());
        } catch {
          // no ping within the window; loop re-checks whether the room dropped us
        }
      }
      assert.equal(pings.length, 3);
      for (let i = 1; i < pings.length; i++) {
        assert.ok(pings[i]! - pings[i - 1]! >= idleMs * 0.8, `pings ${pings[i]! - pings[i - 1]!}ms apart`);
      }
      quiet.userdClient.end();
    },
    { pingIdleMs: idleMs, pingCheckIntervalMs: 10 },
  );
});

test('a whisper is relayed as the client\'s own _directed_data_packet, with only the sender id replaced', async () => {
  await withRoom(async (userd, roomPort) => {
    const alice = await joinAs(userd, roomPort, 'alice');
    const bob = await joinAs(userd, roomPort, 'bob');
    const sent = whisper(alice.playerId, true, 'psst');
    bob.client.send(PacketType.DirectedData, sent);

    const expected = Buffer.from(sent);
    expected.writeUInt32BE(bob.playerId, 8 + 16);
    assert.deepEqual((await alice.client.waitFor(PacketType.DirectedData)).body, expected);

    const echo = Buffer.from(expected);
    echo.writeInt32BE(0, 4); // local_echo cleared on the sender's copy
    assert.deepEqual((await bob.client.waitFor(PacketType.DirectedData)).body, echo);
    for (const c of [alice.client, bob.client, alice.userdClient, bob.userdClient]) c.end();
  });
});

test('a whisper skips a deaf target, and is still echoed when the target is gone', async () => {
  await withRoom(async (userd, roomPort) => {
    const alice = await joinAs(userd, roomPort, 'alice');
    const bob = await joinAs(userd, roomPort, 'bob');

    setMode(alice, PlayerMode.Deaf);
    bob.client.send(PacketType.DirectedData, whisper(alice.playerId, true, 'deaf'));
    await bob.client.waitFor(PacketType.DirectedData);
    setMode(alice, PlayerMode.Listening);
    await roomLinkBarrier(alice);
    assert.equal(alice.client.queued(PacketType.DirectedData), 0, 'deaf target got the whisper');

    bob.client.send(PacketType.DirectedData, whisper(0x3fffffff, true, 'nobody'));
    const echo = decodeChatMessageData((await bob.client.waitFor(PacketType.DirectedData)).body.subarray(8));
    assert.equal(echo.message, 'nobody');
    for (const c of [alice.client, bob.client, alice.userdClient, bob.userdClient]) c.end();
  });
});

test('a gagged player can still .message, in their primary color, even to a deaf target', async () => {
  await withRoom(async (userd, roomPort) => {
    const record = userd.db.players.create('admin', 'pw');
    record.isAdmin = true;
    userd.db.players.update(record);
    const a = await login(userd.userServer.port, { username: 'admin', password: 'pw' });
    const admin = await joinRoom(roomPort, a.token, 'admin');
    const bob = await joinAs(userd, roomPort, 'bob');
    const playerData = buildTestPlayerData('bob');
    playerData.writeUInt16BE(0x1234, 4);
    playerData.writeUInt16BE(0x5678, 6);
    playerData.writeUInt16BE(0x9abc, 8);
    playerData.writeUInt16BE(0x0001, 10);
    bob.client.send(PacketType.SetPlayerData, playerData);
    await admin.client.waitFor(PacketType.PlayerList);

    say(admin, '.gag', bob.playerId);
    await admin.client.waitFor(PacketType.MessageOfTheDay);
    setMode(admin, PlayerMode.Deaf);
    await roomLinkBarrier(bob);

    say(bob, '.message hello', admin.playerId);
    const received = decodeChatMessageData((await admin.client.waitFor(PacketType.RoomBroadcast)).body);
    assert.equal(received.message, ' hello');
    assert.equal(received.playerId, bob.playerId);
    assert.deepEqual(received.color, { red: 0x1234, green: 0x5678, blue: 0x9abc, flags: 0x0001 });
    const echo = decodeChatMessageData((await bob.client.waitFor(PacketType.RoomBroadcast)).body);
    assert.equal(echo.message, ' hello');
    for (const c of [admin.client, bob.client, a.client, bob.userdClient]) c.end();
  });
});
