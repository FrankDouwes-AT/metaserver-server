/**
 * Room daemon behavior end to end over real sockets and
 * COMMANDS.md's room chat/lobby command reference.
 */

import { api } from '../helpers/apiClient';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { startTestRoom, startTestUserd, waitUntil, RANKED_ROOMS_LST, withUserdRoom, withUserd } from '../helpers/testHarness';
import { buildTestPlayerData, joinRoom, login, RANKED_OK_GAME_DATA } from '../helpers/flows';
import { ProtocolClient } from '../helpers/protocolClient';
import { buildGameScore } from '../helpers/standings';
import { recomputeRankings } from '../../src/db/rankingRecompute';
import { sendWebRequest } from '../helpers/webAdminClient';
import { decodeMessageOfTheDayData, decodeServerMessageData } from '../../src/protocol/packets';
import { buildWebRequest, encodeAnnounceRequest, encodeChangeMotdRequest } from '../../src/protocol/webAdmin/packets';
import {
  decodeBuddyListData,
  decodeChatMessageData,
  decodeGameListData,
  decodeDirectedMessageData,
  decodeMythPlayerAppearance,
  decodeOrderListData,
  decodeOrderMemberListData,
  decodePlayerInfoData,
  decodePlayerListData,
  decodePlayerSearchListData,
  decodeRoomLoginSuccessfulData,
  decodeSetPlayerDataFromMetaserverData,
  decodeUpdatePlayerBuddyListData,
  encodeChatMessageData,
  encodeCreateGameData,
  encodeGamePlayerListData,
  encodeGameScoreData,
  encodePlayerInfoQueryData,
  encodePlayerSearchQueryData,
  encodeRoomLoginData,
  encodeUpdateBuddyData,
  encodeUpdatePlayerInformationData,
  extractScreenName,
} from '../../src/protocol/roomProtocol';
import { BuddyStatus, Caste, ListVerb, PacketType, ServerMessageCode, WebOperationCode, WebRequestType } from '../../src/types';
import { myth2 } from '../helpers/scores';

function say(client: { send: (type: PacketType, body?: Buffer) => void }, message: string, selectedPlayerId = 0xffffffff): void {
  client.send(
    PacketType.RoomBroadcast,
    encodeChatMessageData({ playerId: 0, playerName: '', message, color: { red: 0, green: 0, blue: 0, flags: 0 }, flags: 0, selectedPlayerId }),
  );
}

/** A real client's _directed_data_packet body, built at the C offsets rather than with this
 * port's encoder: `unsigned long player_id` + `boolean echo` (typedef int, so 4 bytes), then
 * the chat struct (build_directed_data_packet, common/metaserver_packets.c:642-653). */
function whisper(client: { send: (type: PacketType, body?: Buffer) => void }, targetPlayerId: number, message: string, echo: boolean): void {
  const prefix = Buffer.alloc(8);
  prefix.writeUInt32BE(targetPlayerId, 0);
  prefix.writeInt32BE(echo ? 1 : 0, 4);
  const chat = encodeChatMessageData({ playerId: 0, playerName: '', message, color: { red: 0, green: 0, blue: 0, flags: 0 }, flags: 1, selectedPlayerId: targetPlayerId });
  client.send(PacketType.DirectedData, Buffer.concat([prefix, chat]));
}

test('room registers with userd and shows up in the room list with a live player count', async () => {
  await withUserdRoom(async ({ userd, room }) => {
    const { rooms, client } = await login(userd.userServer.port, { username: 'guest' });
    const listed = rooms.find((r) => r.roomId === 0);
    assert.ok(listed);
    assert.equal(listed.port, room.playerPort);
    client.end();
  });
});

test('guest room login succeeds with a synthesized high player id', async () => {
  await withUserdRoom(async ({ userd, room }) => {
    const { token, client: userdClient } = await login(userd.userServer.port, { username: 'guest' });
    const { playerId, client } = await joinRoom(room.playerPort, token, 'guest1');
    assert.ok(playerId >= 0x40000000);
    client.end();
    userdClient.end();
  });
});

test('a real account\'s room login resolves its actual player id via userd (not a guest id)', async () => {
  await withUserd({}, async (userd) => {
    const alice = userd.db.players.create('alice', 'hunter2');
    const room = await startTestRoom(userd, 0);
    try {
      const { token, client: userdClient } = await login(userd.userServer.port, { username: 'alice', password: 'hunter2' });
      const { playerId, client } = await joinRoom(room.playerPort, token, 'alice');
      assert.equal(playerId, alice.playerId);
      client.end();
      userdClient.end();
    } finally {
      room.stop();
    }
  });
});

test('a real account\'s room login completes synchronously, so a _set_player_data_packet sent immediately after (without waiting for _room_login_successful_packet) is not silently dropped (regression)', async () => {
  await withUserd({}, async (userd) => {
    const alice = userd.db.players.create('alice', 'hunter2');
    const room = await startTestRoom(userd, 0);
    try {
      const { token, client: userdClient } = await login(userd.userServer.port, { username: 'alice', password: 'hunter2' });

      const roomClient = await ProtocolClient.connect(room.playerPort);
      // A real client doesn't wait for _room_login_successful_packet before sending
      // _set_player_data_packet - it fires both back to back. This used to race a
      // real-account room login's (unnecessary) async round trip to userd: the connection
      // was still AwaitingLogin when this arrived, so handleSetPlayerData's login-state
      // guard silently dropped it - no error, no reply, the client just hung.
      roomClient.send(PacketType.RoomLogin, encodeRoomLoginData({ token, name: 'alice' }));
      const blob = buildTestPlayerData('alice');
      roomClient.send(PacketType.SetPlayerData, blob);

      await roomClient.waitFor(PacketType.RoomLoginSuccessful);
      const roster = decodePlayerListData((await roomClient.waitFor(PacketType.PlayerList)).body);
      assert.equal(roster[0]!.player.playerId, alice.playerId);
      assert.deepEqual(roster[0]!.player.playerData, blob);

      const echoed = decodeSetPlayerDataFromMetaserverData((await roomClient.waitFor(PacketType.SetPlayerDataFromMetaserver)).body);
      assert.equal(echoed.playerId, alice.playerId);

      roomClient.end();
      userdClient.end();
    } finally {
      room.stop();
    }
  });
});

test('room login sends a _server_message_packet(LoginSuccessful) after _room_login_successful_packet (regression - matches handle_room_login\'s unconditional send_response() on success; a real client\'s login state machine waits for this before leaving the login screen)', async () => {
  await withUserdRoom(async ({ userd, room }) => {
    const { token } = await login(userd.userServer.port, { username: 'guest' });
    const roomClient = await ProtocolClient.connect(room.playerPort);
    roomClient.send(PacketType.RoomLogin, encodeRoomLoginData({ token, name: 'guest' }));

    await roomClient.waitFor(PacketType.RoomLoginSuccessful);
    const message = decodeServerMessageData((await roomClient.waitFor(PacketType.ServerMessage)).body);
    assert.equal(message.code, ServerMessageCode.LoginSuccessful);

    roomClient.end();
  });
});

test('_set_player_data_packet: first upload batches the sender a roster including themselves and tells others (Add); a later upload broadcasts Change to everyone', async () => {
  await withUserdRoom(async ({ userd, room }) => {
    const a = await login(userd.userServer.port, { username: 'guest' });
    const b = await login(userd.userServer.port, { username: 'guest' });

    // Driving room login by hand here (not joinRoom(), which already does this whole
    // sequence internally) so every packet in it can be inspected directly.
    const aliceClient = await ProtocolClient.connect(room.playerPort);
    aliceClient.send(PacketType.RoomLogin, encodeRoomLoginData({ token: a.token, name: 'alice' }));
    const { playerId: alicePlayerId } = decodeRoomLoginSuccessfulData((await aliceClient.waitFor(PacketType.RoomLoginSuccessful)).body);

    const bobClient = await ProtocolClient.connect(room.playerPort);
    bobClient.send(PacketType.RoomLogin, encodeRoomLoginData({ token: b.token, name: 'bob' }));
    await bobClient.waitFor(PacketType.RoomLoginSuccessful);

    const aliceBlob = buildTestPlayerData('Alice Example');
    aliceClient.send(PacketType.SetPlayerData, aliceBlob);

    // alice: batched roster covering just herself (bob hasn't uploaded data yet either)
    const aliceEntries = decodePlayerListData((await aliceClient.waitFor(PacketType.PlayerList)).body);
    assert.deepEqual(aliceEntries.map((e) => e.player.playerId), [alicePlayerId]);
    assert.equal(aliceEntries[0]!.verb, ListVerb.Add);
    assert.deepEqual(aliceEntries[0]!.player.playerData, aliceBlob);

    // alice: self-directed echo/confirmation
    const echoedEntry = decodeSetPlayerDataFromMetaserverData((await aliceClient.waitFor(PacketType.SetPlayerDataFromMetaserver)).body);
    assert.equal(echoedEntry.playerId, alicePlayerId);
    assert.deepEqual(echoedEntry.playerData, aliceBlob);
    assert.equal(extractScreenName(echoedEntry.playerData), 'Alice Example');

    // bob: told about alice (Add) - her data is already populated by the time he hears about her
    const bobEntries = decodePlayerListData((await bobClient.waitFor(PacketType.PlayerList)).body);
    assert.equal(bobEntries.length, 1);
    assert.equal(bobEntries[0]!.verb, ListVerb.Add);
    assert.equal(bobEntries[0]!.player.playerId, alicePlayerId);
    assert.deepEqual(bobEntries[0]!.player.playerData, aliceBlob);

    // a later update from alice broadcasts Change to everyone, including herself
    const updatedBlob = buildTestPlayerData('Frank D.');
    aliceClient.send(PacketType.SetPlayerData, updatedBlob);

    const [bobChange] = decodePlayerListData((await bobClient.waitFor(PacketType.PlayerList)).body);
    assert.equal(bobChange!.verb, ListVerb.Change);
    assert.deepEqual(bobChange!.player.playerData, updatedBlob);

    const [aliceChange] = decodePlayerListData((await aliceClient.waitFor(PacketType.PlayerList)).body);
    assert.equal(aliceChange!.verb, ListVerb.Change);
    assert.deepEqual(aliceChange!.player.playerData, updatedBlob);

    aliceClient.end();
    bobClient.end();
    a.client.end();
    b.client.end();
  });
});

test('chat: room-wide broadcast is spoof-proofed (sender id always overwritten server-side; the client\'s own name is relayed as sent)', async () => {
  await withUserdRoom(async ({ userd, room }) => {
    const a = await login(userd.userServer.port, { username: 'guest' });
    const b = await login(userd.userServer.port, { username: 'guest' });
    const alice = await joinRoom(room.playerPort, a.token, 'alice');
    const bob = await joinRoom(room.playerPort, b.token, 'bob');

    alice.client.send(
      PacketType.RoomBroadcast, // claims a fake playerId
      encodeChatMessageData({ playerId: 999999, playerName: 'alice', message: 'hi bob, this is totally not alice', color: { red: 0, green: 0, blue: 0, flags: 0 }, flags: 0, selectedPlayerId: 0xffffffff }),
    );

    const heard = await bob.client.waitFor(PacketType.RoomBroadcast);
    const chat = decodeChatMessageData(heard.body);
    assert.equal(chat.playerId, alice.playerId); // server overwrote the forged id
    assert.equal(chat.playerName, 'alice'); // ...and relayed the client's own name, like the original

    alice.client.end();
    bob.client.end();
    a.client.end();
    b.client.end();
  });
});

test('remote command: .help lists commands privately, without broadcasting to the room', async () => {
  await withUserdRoom(async ({ userd, room }) => {
    const a = await login(userd.userServer.port, { username: 'guest' });
    const b = await login(userd.userServer.port, { username: 'guest' });
    const alice = await joinRoom(room.playerPort, a.token, 'alice');
    const bob = await joinRoom(room.playerPort, b.token, 'bob');

    say(alice.client, '.help');
    const reply = await alice.client.waitFor(PacketType.MessageOfTheDay);
    assert.match(decodeMessageOfTheDayData(reply.body), /^\.help - /);

    await assert.rejects(bob.client.waitFor(PacketType.MessageOfTheDay, 200)); // bob never saw it

    alice.client.end();
    bob.client.end();
    a.client.end();
    b.client.end();
  });
});

test('remote command: .kick is admin-only and actually disconnects the target', async () => {
  await withUserd({}, async (userd) => {
    const admin = userd.db.players.create('admin', 'pw');
    admin.isAdmin = true;
    userd.db.players.update(admin);

    const room = await startTestRoom(userd, 0);
    try {
      const a = await login(userd.userServer.port, { username: 'admin', password: 'pw' });
      const b = await login(userd.userServer.port, { username: 'guest' });
      const adminConn = await joinRoom(room.playerPort, a.token, 'admin');
      const bobConn = await joinRoom(room.playerPort, b.token, 'bob');

      say(adminConn.client, '.kick spamming', bobConn.playerId);

      await waitUntil(() => bobConn.client.closed);
      assert.ok(bobConn.client.closed);

      adminConn.client.end();
      a.client.end();
      b.client.end();
    } finally {
      room.stop();
    }
  });
});

test('remote command: a non-admin\'s .kick is NOT run - it falls through to plain chat text (matches the original\'s quirk)', async () => {
  await withUserdRoom(async ({ userd, room }) => {
    const a = await login(userd.userServer.port, { username: 'guest' });
    const b = await login(userd.userServer.port, { username: 'guest' });
    const mallory = await joinRoom(room.playerPort, a.token, 'mallory');
    const bob = await joinRoom(room.playerPort, b.token, 'bob');

    say(mallory.client, '.kick just because', bob.playerId);

    const heard = await bob.client.waitFor(PacketType.RoomBroadcast);
    assert.equal(decodeChatMessageData(heard.body).message, '.kick just because');
    assert.equal(bob.client.closed, false);

    mallory.client.end();
    bob.client.end();
    a.client.end();
    b.client.end();
  });
});

test('remote command: .gag silences the target (they get a private notice instead of broadcasting)', async () => {
  await withUserd({}, async (userd) => {
    const admin = userd.db.players.create('admin', 'pw');
    admin.isAdmin = true;
    userd.db.players.update(admin);

    const room = await startTestRoom(userd, 0);
    try {
      const a = await login(userd.userServer.port, { username: 'admin', password: 'pw' });
      const b = await login(userd.userServer.port, { username: 'guest' });
      const adminConn = await joinRoom(room.playerPort, a.token, 'admin');
      const bobConn = await joinRoom(room.playerPort, b.token, 'bob');

      say(adminConn.client, '.gag', bobConn.playerId);
      const gagNotice = await adminConn.client.waitFor(PacketType.MessageOfTheDay);
      assert.equal(decodeMessageOfTheDayData(gagNotice.body), 'Player was successfully gagged!');

      say(bobConn.client, 'let me talk');
      const reply = await bobConn.client.waitFor(PacketType.MessageOfTheDay);
      assert.equal(decodeMessageOfTheDayData(reply.body), 'You have been gagged.');

      adminConn.client.end();
      bobConn.client.end();
      a.client.end();
      b.client.end();
    } finally {
      room.stop();
    }
  });
});

test('hosting a game broadcasts _game_list_packet to everyone else in the room', async () => {
  await withUserdRoom(async ({ userd, room }) => {
    const a = await login(userd.userServer.port, { username: 'guest' });
    const b = await login(userd.userServer.port, { username: 'guest' });
    const host = await joinRoom(room.playerPort, a.token, 'host');
    const watcher = await joinRoom(room.playerPort, b.token, 'watcher');

    const gameData = Buffer.from('opaque new_game_parameter_data bytes for Epic Battle on Coastal Rift');
    host.client.send(PacketType.CreateGame, encodeCreateGameData({ port: 6500, order: 0, gameData }));

    const heard = decodeGameListData((await watcher.client.waitFor(PacketType.GameList)).body)[0]!;
    assert.equal(heard.verb, ListVerb.Add);
    assert.deepEqual(heard.game.gameData, gameData);
    assert.equal(heard.game.creatingPlayerId, host.playerId);
    assert.equal(heard.game.port, 6500);

    host.client.end();
    watcher.client.end();
    a.client.end();
    b.client.end();
  });
});

test('a second room login for an account already in the room is rejected, without disturbing the existing session', async () => {
  await withUserd({}, async (userd) => {
    const alice = userd.db.players.create('alice', 'hunter2');
    const room = await startTestRoom(userd, 0);
    try {
      const first = await login(userd.userServer.port, { username: 'alice', password: 'hunter2' });
      const firstConn = await joinRoom(room.playerPort, first.token, 'alice');
      assert.equal(firstConn.playerId, alice.playerId);

      const second = await login(userd.userServer.port, { username: 'alice', password: 'hunter2' });
      // Not using joinRoom() here - it throws on rejection without returning the client, and
      // (matching the original) the room does not close this socket, so the test needs its
      // own handle to end() it afterwards.
      const secondRoomClient = await ProtocolClient.connect(room.playerPort);
      secondRoomClient.send(PacketType.RoomLogin, encodeRoomLoginData({ token: second.token, name: 'alice' }));
      const rejection = await secondRoomClient.waitFor(PacketType.ServerMessage);
      assert.equal(decodeServerMessageData(rejection.body).code, ServerMessageCode.AccountAlreadyLoggedIn);
      assert.equal(secondRoomClient.closed, false); // the new connection is rejected, not disconnected

      // the existing session is untouched - alice's original connection is still tracked.
      assert.equal(room.clients.has(alice.playerId), true);

      firstConn.client.end();
      first.client.end();
      second.client.end();
      secondRoomClient.end();
    } finally {
      room.stop();
    }
  });
});

test('a room refuses a new connection once it hits maximumPlayers + slop, before any login packet', async () => {
  await withUserdRoom(async ({ room }) => { // cap = 0 + ROOM_PLAYER_LIMIT_SLOP (15)
    const fillers: ProtocolClient[] = [];
    for (let i = 0; i < 15; i++) fillers.push(await ProtocolClient.connect(room.playerPort));

    const refused = await ProtocolClient.connect(room.playerPort);
    const rejection = await refused.waitFor(PacketType.ServerMessage);
    assert.equal(decodeServerMessageData(rejection.body).code, ServerMessageCode.RoomFull);
    await waitUntil(() => refused.closed);

    for (const filler of fillers) filler.end();
  }, {}, 0, 0, { maxPendingPerHost: 32 }); // the per-host pending cap (G59) raised: every filler is loopback
});

test('a MOTD change over web-admin is pushed live to an already-connected room, seen by the next joiner', async () => {
  await withUserdRoom(async ({ userd, room }) => {
    await sendWebRequest(userd.webAdminServer.port, buildWebRequest(WebRequestType.ChangeMotd, encodeChangeMotdRequest('read the rules')));

    const a = await login(userd.userServer.port, { username: 'guest' });
    const alice = await joinRoom(room.playerPort, a.token, 'alice');

    const motdMessage = await alice.client.waitFor(PacketType.MessageOfTheDay);
    assert.equal(decodeMessageOfTheDayData(motdMessage.body), 'read the rules');

    alice.client.end();
    a.client.end();
  });
});

test('a room restricted to a country tells each joiner so', async () => {
  await withUserdRoom(async ({ userd, room }) => {
    const a = await login(userd.userServer.port, { username: 'guest', countryCode: 3 });
    const alice = await joinRoom(room.playerPort, a.token, 'alice');

    const notice = await alice.client.waitFor(PacketType.MessageOfTheDay);
    assert.equal(decodeMessageOfTheDayData(notice.body), 'This room is only for players from Germany.');

    alice.client.end();
    a.client.end();
  }, { roomsList: 'MYTH 0 0 3 -1 99 0' });
});

test('an announce over web-admin reaches players already in the room at once (this port\'s own addition - unlike change_motd above, no rejoin needed)', async () => {
  await withUserdRoom(async ({ userd, room }) => {
    const a = await login(userd.userServer.port, { username: 'guest' });
    const b = await login(userd.userServer.port, { username: 'guest' });
    const alice = await joinRoom(room.playerPort, a.token, 'alice');
    const bob = await joinRoom(room.playerPort, b.token, 'bob');

    const response = await sendWebRequest(
      userd.webAdminServer.port,
      buildWebRequest(WebRequestType.Announce, encodeAnnounceRequest('server restarting in 5 minutes')),
    );
    assert.equal(response.operationCode, WebOperationCode.Success);

    const aliceMessage = await alice.client.waitFor(PacketType.MessageOfTheDay);
    assert.equal(decodeMessageOfTheDayData(aliceMessage.body), 'server restarting in 5 minutes');
    const bobMessage = await bob.client.waitFor(PacketType.MessageOfTheDay);
    assert.equal(decodeMessageOfTheDayData(bobMessage.body), 'server restarting in 5 minutes');

    alice.client.end();
    bob.client.end();
    a.client.end();
    b.client.end();
  });
});

test('PUT /motd both saves the MOTD and delivers it to connected clients at once', async () => {
  await withUserdRoom(async ({ userd, room }) => {
    const a = await login(userd.userServer.port, { username: 'guest' });
    const alice = await joinRoom(room.playerPort, a.token, 'alice');

    const res = await api(userd, 'PUT', '/motd', { motd: 'read the rules', push: true });
    assert.equal(res.status, 200);
    assert.equal(userd.db.motd.get(), 'read the rules');

    const aliceMessage = await alice.client.waitFor(PacketType.MessageOfTheDay);
    assert.equal(decodeMessageOfTheDayData(aliceMessage.body), 'read the rules');

    alice.client.end();
    a.client.end();
  });
});

test('cm\'s optional push flag over the binary protocol (webdClient.ts\'s "cm <motd> push") also delivers at once', async () => {
  await withUserdRoom(async ({ userd, room }) => {
    const a = await login(userd.userServer.port, { username: 'guest' });
    const alice = await joinRoom(room.playerPort, a.token, 'alice');

    const response = await sendWebRequest(
      userd.webAdminServer.port,
      buildWebRequest(WebRequestType.ChangeMotd, encodeChangeMotdRequest('read the rules', true)),
    );
    assert.equal(response.operationCode, WebOperationCode.Success);
    assert.equal(userd.db.motd.get(), 'read the rules');

    const aliceMessage = await alice.client.waitFor(PacketType.MessageOfTheDay);
    assert.equal(decodeMessageOfTheDayData(aliceMessage.body), 'read the rules');

    alice.client.end();
    a.client.end();
  });
});

test('remote command: .announce (this port\'s own addition, no original equivalent) is admin-only and reaches every currently-connected room, not just the admin\'s own', async () => {
  await withUserd({}, async (userd) => {
    const admin = userd.db.players.create('admin', 'pw');
    admin.isAdmin = true;
    userd.db.players.update(admin);

    const room0 = await startTestRoom(userd, 0);
    try {
      const room1 = await startTestRoom(userd, 1);
      try {
        const a = await login(userd.userServer.port, { username: 'admin', password: 'pw' });
        const b = await login(userd.userServer.port, { username: 'guest' });
        const adminConn = await joinRoom(room0.playerPort, a.token, 'admin');
        const bob = await joinRoom(room1.playerPort, b.token, 'bob');

        say(adminConn.client, '.announce server restarting in 5 minutes');

        const reply = await adminConn.client.waitFor(PacketType.MessageOfTheDay);
        assert.equal(decodeMessageOfTheDayData(reply.body), 'Announcement sent.');
        const bobMessage = await bob.client.waitFor(PacketType.MessageOfTheDay);
        assert.equal(decodeMessageOfTheDayData(bobMessage.body), 'server restarting in 5 minutes');

        adminConn.client.end();
        bob.client.end();
        a.client.end();
        b.client.end();
      } finally {
        room1.stop();
      }
    } finally {
      room0.stop();
    }
  });
});

test('remote command: a non-admin\'s .announce is NOT run - it falls through to plain chat text, and nothing is broadcast anywhere', async () => {
  await withUserdRoom(async ({ userd, room }) => {
    const a = await login(userd.userServer.port, { username: 'guest' });
    const b = await login(userd.userServer.port, { username: 'guest' });
    const mallory = await joinRoom(room.playerPort, a.token, 'mallory');
    const bob = await joinRoom(room.playerPort, b.token, 'bob');

    say(mallory.client, '.announce free stuff for everyone');

    const heard = await bob.client.waitFor(PacketType.RoomBroadcast);
    assert.equal(decodeChatMessageData(heard.body).message, '.announce free stuff for everyone');

    mallory.client.end();
    bob.client.end();
    a.client.end();
    b.client.end();
  });
});

test('leaving a room broadcasts a PlayerList Delete to everyone remaining', async () => {
  await withUserdRoom(async ({ userd, room }) => {
    const a = await login(userd.userServer.port, { username: 'guest' });
    const b = await login(userd.userServer.port, { username: 'guest' });
    const alice = await joinRoom(room.playerPort, a.token, 'alice');
    const bob = await joinRoom(room.playerPort, b.token, 'bob');

    alice.client.end();

    const [decoded] = decodePlayerListData((await bob.client.waitFor(PacketType.PlayerList)).body);
    assert.equal(decoded!.verb, ListVerb.Delete);
    assert.equal(decoded!.player.playerId, alice.playerId);

    bob.client.end();
    a.client.end();
    b.client.end();
  });
});

test('reporting a game score updates the scores but leaves caste and numerical rank for the next timed rerank (RERANK_PERIOD_IN_SECONDS, users_new/main.c:872)', async () => {
  await withUserdRoom(async ({ userd, room }) => {
    // The rival logs in first so the scorer's numerical rank at its first login (players with the set + 1 =
    // 2, G30) differs from the 1 it earns at the next rerank.
    userd.db.players.create('rival', 'pw');
    const created = userd.db.players.create('scorer', 'pw');
    const { token: rivalToken, client: rivalUserdClient } = await login(userd.userServer.port, { username: 'rival', password: 'pw' });
    const { token, client: userdClient } = await login(userd.userServer.port, { username: 'scorer', password: 'pw' });
    const { playerId, client } = await joinRoom(room.playerPort, token, 'scorer');
    assert.equal(playerId, created.playerId); // a real account, not a synthesized guest id

    // A game only scores once two of its members agree on the result (see
    // RoomServer.handleGameScore and test/functional/hardening.test.ts).
    const rival = await joinRoom(room.playerPort, rivalToken, 'rival');

    client.send(PacketType.CreateGame, encodeCreateGameData({ port: 6500, order: 0, gameData: RANKED_OK_GAME_DATA }));
    const gameId = decodeGameListData((await client.waitFor(PacketType.GameList)).body)[0]!.game.gameId;
    client.send(PacketType.GamePlayerList, encodeGamePlayerListData({ gameId, playerIds: [playerId, rival.playerId] }));
    // The roster update broadcasts nothing (G13); a later reply proves it's applied.
    client.send(PacketType.PlayerInfoQuery, encodePlayerInfoQueryData({ requestedPlayerId: playerId }));
    await client.waitFor(PacketType.PlayerInfo);

    const standings = [
      { playerId, won: true },
      { playerId: rival.playerId, won: false },
    ];
    client.send(PacketType.GameScore, encodeGameScoreData(buildGameScore(gameId, playerId, standings)));
    rival.client.send(PacketType.GameScore, encodeGameScoreData(buildGameScore(gameId, playerId, standings)));

    await waitUntil(() => userd.db.players.findById(playerId)?.scores.MYTH2?.rankedScore.gamesPlayed === 1);

    const updated = userd.db.players.findById(playerId)!;
    assert.equal(myth2(updated).rankedScore.wins, 1);
    assert.equal(myth2(updated).rankedScore.points, 16);
    // Like the original, handle_rs_score_game_packet doesn't rerank: that's idle_userd()'s
    // 15-minute job, so the stored caste and position are still the pre-game ones.
    assert.equal(myth2(updated).rankedScore.numericalRank, 2);
    assert.equal(myth2(updated).rankedScore.rank, Caste.Dagger);

    // The next timed pass picks the game up.
    recomputeRankings(userd.db.players, userd.db.orders);
    const reranked = userd.db.players.findById(playerId)!;
    assert.equal(myth2(reranked).rankedScore.numericalRank, 1);
    assert.equal(myth2(reranked).rankedScore.rank, Caste.DaggerWithHilt); // 1 game played, not yet "active"

    rival.client.end();
    rivalUserdClient.end();
    client.end();
    userdClient.end();
  }, { roomsList: RANKED_ROOMS_LST });
});

test('a player who already has a real rank does not stay stuck showing Dagger in the room player list', async () => {
  // Regression test for the race in RoomServer's RsPlayerInfoReply handler: a real client
  // uploads _set_player_data immediately after room login, without waiting for the
  // background self-lookup (RsPlayerInfoRequest/Reply) that fetches the account's real
  // caste from userd - see handleRealLogin's comment. joinRoom() below reproduces that exact
  // sequence, so the very first PlayerList broadcast for this player is built while
  // conn.caste is still its default (0/Dagger). Once the real caste arrives, the room must
  // correct everyone's cached view (including the player's own) with a follow-up Change
  // broadcast - otherwise a ranked player with a real rank stays a visible Dagger for the
  // rest of the session.
  const userd = await startTestUserd({ roomsList: 'MYTH 0 1 0 -1 99 0' }); // ranked=1
  try {
    const room = await startTestRoom(userd, 0);
    try {
      const created = userd.db.players.create('champ', 'pw');
      myth2(created).rankedScore.rank = Caste.Sun; // a real, non-default rank already on record
      userd.db.players.update(created);
      const { token, client: userdClient } = await login(userd.userServer.port, { username: 'champ', password: 'pw' });
      const { playerId, client } = await joinRoom(room.playerPort, token, 'champ');
      assert.equal(playerId, created.playerId);

      // joinRoom() already drained the initial (possibly stale) PlayerList/self-echo pair -
      // this player is alone in the room, so the next PlayerList packet is the corrective
      // Change broadcast that follows once the real caste arrives from userd.
      const [corrected] = decodePlayerListData((await client.waitFor(PacketType.PlayerList)).body);
      assert.equal(corrected!.verb, ListVerb.Change);
      assert.equal(corrected!.player.playerId, playerId);
      assert.equal(corrected!.player.caste, Caste.Sun);

      client.end();
      userdClient.end();
    } finally {
      room.stop();
    }
  } finally {
    userd.close();
  }
});

test('UpdatePlayerInformation persists city/state/country/quote onto the player record', async () => {
  await withUserdRoom(async ({ userd, room }) => {
    const created = userd.db.players.create('traveler', 'pw');
    const { token, client: userdClient } = await login(userd.userServer.port, { username: 'traveler', password: 'pw' });
    const { playerId, client } = await joinRoom(room.playerPort, token, 'traveler');
    assert.equal(playerId, created.playerId);

    client.send(
      PacketType.UpdatePlayerInformation,
      encodeUpdatePlayerInformationData({ city: 'Chicago', state: 'IL', country: 'USA', quote: 'Fight the good fight' }),
    );

    await waitUntil(() => userd.db.players.findById(playerId)?.city === 'Chicago');

    const updated = userd.db.players.findById(playerId)!;
    assert.equal(updated.state, 'IL');
    assert.equal(updated.country, 'USA');
    assert.equal(updated.quote, 'Fight the good fight');

    client.end();
    userdClient.end();
  });
});

test('the Stats button (PlayerInfoQuery) returns another player\'s real win/loss/points breakdown', async () => {
  await withUserdRoom(async ({ userd, room }) => {
    const target = userd.db.players.create('champ', 'pw');
    myth2(target).rankedScore.gamesPlayed = 10;
    myth2(target).rankedScore.wins = 7;
    myth2(target).rankedScore.losses = 3;
    myth2(target).rankedScore.points = 18;
    myth2(target).rankedScoresByGameType[2]!.gamesPlayed = 4;
    myth2(target).rankedScoresByGameType[2]!.points = 9;
    userd.db.players.update(target);
    userd.db.players.create('asker', 'pw');

    const { token: targetToken, client: targetUserdClient } = await login(userd.userServer.port, { username: 'champ', password: 'pw' });
    const { playerId: targetPlayerId, client: targetClient } = await joinRoom(room.playerPort, targetToken, 'champ');

    const { token: askerToken, client: askerUserdClient } = await login(userd.userServer.port, { username: 'asker', password: 'pw' });
    const { client: askerClient } = await joinRoom(room.playerPort, askerToken, 'asker');
    // The server-wide summary is the last rerank's (G55); asker's set is newer than the one champ's join computed.
    userd.db.applyRerank(recomputeRankings(userd.db.players, userd.db.orders));

    askerClient.send(PacketType.PlayerInfoQuery, encodePlayerInfoQueryData({ requestedPlayerId: targetPlayerId }));
    const reply = decodePlayerInfoData((await askerClient.waitFor(PacketType.PlayerInfo)).body);

    assert.equal(reply.login, 'champ');
    assert.equal(reply.rankedScore.gamesPlayed, 10);
    assert.equal(reply.rankedScore.wins, 7);
    assert.equal(reply.rankedScore.losses, 3);
    assert.equal(reply.rankedScore.points, 18);
    assert.equal(reply.rankedScoresByGameType[2]!.gamesPlayed, 4);
    assert.equal(reply.rankedScoresByGameType[2]!.points, 9);
    // The denominator behind "Rank: x/y" in the client's Stats dialog (overall_rank_data.
    // total_users) - must reflect the real player count, not the zeroed placeholder this
    // packet used to send unconditionally (see PlayerInfoData's doc comment).
    assert.equal(reply.totalRankedPlayers, userd.db.players.all().length);

    // The room-wide leaderboard summary behind "Top Ranked:" and each stat's progress bar
    // (bar fill = value/best) - champ (10 games, 18 points) outranks asker (0 games, 0
    // points), so champ is "Top Ranked" and anchors every `best`; `average` is the two
    // players' mean, truncated like the original's unsigned-long integer division.
    assert.equal(reply.rankedGameData.topRankedPlayer, 'champ');
    assert.equal(reply.rankedGameData.points.best, 18);
    assert.equal(reply.rankedGameData.points.average, 9); // floor((18 + 0) / 2)
    assert.equal(reply.rankedGameData.wins.best, 7);
    assert.equal(reply.rankedGameData.wins.average, 3); // floor((7 + 0) / 2)
    assert.equal(reply.rankedGameDataByGameType[2]!.topRankedPlayer, 'champ');
    assert.equal(reply.rankedGameDataByGameType[2]!.points.best, 9);
    assert.equal(reply.rankedGameDataByGameType[2]!.points.average, 4); // floor((9 + 0) / 2)

    askerClient.end();
    askerUserdClient.end();
    targetClient.end();
    targetUserdClient.end();
  });
});

test('Stats shows the player\'s own scores live, but the server-wide summary (top player, averages, totals) only moves at a rerank', async () => {
  await withUserdRoom(async ({ userd, room }) => {
    const champ = userd.db.players.create('champ', 'pw');
    myth2(champ).rankedScore.gamesPlayed = 10;
    myth2(champ).rankedScore.points = 18;
    userd.db.players.update(champ);
    userd.db.players.create('asker', 'pw');
    const joined = [];
    for (const name of ['champ', 'asker']) {
      const { token, client: userdClient } = await login(userd.userServer.port, { username: name, password: 'pw' });
      joined.push({ ...(await joinRoom(room.playerPort, token, name)), userdClient });
    }
    const [target, asker] = joined as [(typeof joined)[0], (typeof joined)[0]];
    userd.db.applyRerank(recomputeRankings(userd.db.players, userd.db.orders));
    const stats = async () => {
      asker.client.send(PacketType.PlayerInfoQuery, encodePlayerInfoQueryData({ requestedPlayerId: target.playerId }));
      return decodePlayerInfoData((await asker.client.waitFor(PacketType.PlayerInfo)).body);
    };
    assert.deepEqual([(await stats()).rankedGameData.points.best, (await stats()).totalRankedPlayers], [18, 2]);

    // A game moves champ's points, and a new player gets a Myth II set: champ's own score shows at once...
    const live = userd.db.players.findById(champ.playerId)!;
    myth2(live).rankedScore.points = 40;
    userd.db.players.update(live);
    const newcomer = userd.db.players.create('newcomer', 'pw');
    myth2(newcomer).rankedScore.gamesPlayed = 1;
    userd.db.players.update(newcomer);
    const before = await stats();
    assert.equal(before.rankedScore.points, 40);
    // ...the server-wide part keeps the last rerank's.
    assert.deepEqual([before.rankedGameData.points.best, before.totalRankedPlayers], [18, 2]);

    userd.db.applyRerank(recomputeRankings(userd.db.players, userd.db.orders));
    const after = await stats();
    assert.deepEqual([after.rankedGameData.points.best, after.totalRankedPlayers], [40, 3]);
    for (const p of joined) {
      p.client.end();
      p.userdClient.end();
    }
  });
});

test('BuddyQuery replies with a BuddyList covering the requester\'s buddies and their current room', async () => {
  await withUserdRoom(async ({ userd, room }) => {
    const pal = userd.db.players.create('pal', 'pw');
    const asker = userd.db.players.create('asker', 'pw');
    asker.buddies = [{ playerId: pal.playerId, status: BuddyStatus.Active }];
    userd.db.players.update(asker);

    const { token: palToken, client: palUserdClient } = await login(userd.userServer.port, { username: 'pal', password: 'pw' });
    const { playerId: palPlayerId, client: palClient } = await joinRoom(room.playerPort, palToken, 'pal');
    // Confirms the DB reflects pal's presence before asker's query resolves - RsPlayerEnterRoom
    // is fire-and-forget, so waiting on the join packets alone wouldn't guarantee this.
    await waitUntil(() => userd.db.players.findById(palPlayerId)?.roomId === room.roomId);

    const { token: askerToken, client: askerUserdClient } = await login(userd.userServer.port, { username: 'asker', password: 'pw' });
    const { playerId: askerPlayerId, client: askerClient } = await joinRoom(room.playerPort, askerToken, 'asker');
    // The requester's own buddy list is cached from a background self-lookup at room login
    // (RoomServer.handleRoomLogin) that doesn't block login completing - wait for it here.
    await waitUntil(() => (room.clients.get(askerPlayerId)?.buddies.length ?? 0) > 0);

    askerClient.send(PacketType.BuddyQuery);
    const buddies = decodeBuddyListData((await askerClient.waitFor(PacketType.BuddyList)).body);

    assert.equal(buddies.length, 1);
    assert.equal(buddies[0]!.playerId, pal.playerId);
    assert.equal(buddies[0]!.roomId, room.roomId);
    assert.equal(extractScreenName(buddies[0]!.playerData), 'pal');

    askerClient.end();
    askerUserdClient.end();
    palClient.end();
    palUserdClient.end();
  });
});

test('UpdateBuddy adds/removes a buddy end to end: persists, replies with an UpdatePlayerBuddyList, and handles the reciprocal-friend Active promotion', async () => {
  await withUserdRoom(async ({ userd, room }) => {
    userd.db.players.create('asker', 'pw');
    const pal = userd.db.players.create('pal', 'pw');

    const { token: askerToken, client: askerUserdClient } = await login(userd.userServer.port, { username: 'asker', password: 'pw' });
    const { playerId: askerPlayerId, client: askerClient } = await joinRoom(room.playerPort, askerToken, 'asker');
    const { token: palToken, client: palUserdClient } = await login(userd.userServer.port, { username: 'pal', password: 'pw' });
    const { client: palClient } = await joinRoom(room.playerPort, palToken, 'pal');

    // Room entry itself triggers an (empty, at this point) buddy-list refresh push - see
    // RoomLinkServer.handleRsPlayerEnterRoom - which must be drained here or a later
    // waitFor(UpdatePlayerBuddyList) below could pick up this stale one instead.
    await askerClient.waitFor(PacketType.UpdatePlayerBuddyList);
    await palClient.waitFor(PacketType.UpdatePlayerBuddyList);

    // One-sided add: pal hasn't added asker back yet, so asker's own entry is Unacknowledged.
    askerClient.send(PacketType.UpdateBuddy, encodeUpdateBuddyData({ buddyId: pal.playerId, add: true }));
    const afterAdd = decodeUpdatePlayerBuddyListData((await askerClient.waitFor(PacketType.UpdatePlayerBuddyList)).body);
    assert.deepEqual(afterAdd, [{ playerId: pal.playerId, status: BuddyStatus.Unacknowledged }]);
    assert.deepEqual(userd.db.players.findById(askerPlayerId)?.buddies, [{ playerId: pal.playerId, status: BuddyStatus.Unacknowledged }]);

    // Since pal is already online, asker's add also pushes pal an unsolicited refresh of
    // pal's own (still-empty) buddy list plus a "wants to be your buddy!" notice - see
    // RoomLinkServer.handleRsUpdateBuddy's cross-notification and's
    // "Buddy/order/player-info proxying" section. Must be drained before pal's own action
    // below, or the next waitFor(UpdatePlayerBuddyList) on palClient could pick up this
    // stale, still-empty list instead of pal's fresh reciprocal-add response.
    const palNotifiedOfAdd = decodeUpdatePlayerBuddyListData((await palClient.waitFor(PacketType.UpdatePlayerBuddyList)).body);
    assert.deepEqual(palNotifiedOfAdd, []);
    assert.match(decodeMessageOfTheDayData((await palClient.waitFor(PacketType.MessageOfTheDay)).body), /wants to be your buddy!$/);

    // Reciprocal add: pal adding asker back promotes BOTH sides to Active.
    palClient.send(PacketType.UpdateBuddy, encodeUpdateBuddyData({ buddyId: askerPlayerId, add: true }));
    const palAfterAdd = decodeUpdatePlayerBuddyListData((await palClient.waitFor(PacketType.UpdatePlayerBuddyList)).body);
    assert.deepEqual(palAfterAdd, [{ playerId: askerPlayerId, status: BuddyStatus.Active }]);
    assert.deepEqual(userd.db.players.findById(pal.playerId)?.buddies, [{ playerId: askerPlayerId, status: BuddyStatus.Active }]);
    assert.deepEqual(userd.db.players.findById(askerPlayerId)?.buddies, [{ playerId: pal.playerId, status: BuddyStatus.Active }]);

    // Same cross-notification, mirrored back to asker (also already online) - drain before
    // asker's own remove action below, for the same reason as above.
    const askerNotifiedOfAdd = decodeUpdatePlayerBuddyListData((await askerClient.waitFor(PacketType.UpdatePlayerBuddyList)).body);
    assert.deepEqual(askerNotifiedOfAdd, [{ playerId: pal.playerId, status: BuddyStatus.Active }]);
    assert.match(decodeMessageOfTheDayData((await askerClient.waitFor(PacketType.MessageOfTheDay)).body), /wants to be your buddy!$/);

    // Remove: asker drops pal, which also demotes pal's reciprocal entry back to Unacknowledged.
    askerClient.send(PacketType.UpdateBuddy, encodeUpdateBuddyData({ buddyId: pal.playerId, add: false }));
    const afterRemove = decodeUpdatePlayerBuddyListData((await askerClient.waitFor(PacketType.UpdatePlayerBuddyList)).body);
    assert.deepEqual(afterRemove, []);
    assert.deepEqual(userd.db.players.findById(askerPlayerId)?.buddies, []);
    assert.deepEqual(userd.db.players.findById(pal.playerId)?.buddies, [{ playerId: askerPlayerId, status: BuddyStatus.Unacknowledged }]);

    askerClient.end();
    askerUserdClient.end();
    palClient.end();
    palUserdClient.end();
  }, {}, 1);
});

test('UpdateBuddy drops an add once 16 slots are full and ignores a buddy id with no player record, still replying with the unchanged list (regression - modify_buddy_list/update_buddy_list, users.c:570-674)', async () => {
  await withUserdRoom(async ({ userd, room }) => {
    const asker = userd.db.players.create('asker', 'pw');
    const existing = Array.from({ length: 16 }, (_, i) => userd.db.players.create(`pal${i}`, 'pw'));
    const extra = userd.db.players.create('extra', 'pw');
    asker.buddies = existing.map((p) => ({ playerId: p.playerId, status: BuddyStatus.Unacknowledged }));
    userd.db.players.update(asker);
    const fullList = asker.buddies;

    const { token, client: userdClient } = await login(userd.userServer.port, { username: 'asker', password: 'pw' });
    const { client } = await joinRoom(room.playerPort, token, 'asker');
    await client.waitFor(PacketType.UpdatePlayerBuddyList); // room entry's own refresh

    // A 17th buddy is dropped, not stored-but-invisible.
    client.send(PacketType.UpdateBuddy, encodeUpdateBuddyData({ buddyId: extra.playerId, add: true }));
    assert.deepEqual(decodeUpdatePlayerBuddyListData((await client.waitFor(PacketType.UpdatePlayerBuddyList)).body), fullList);
    assert.equal(userd.db.players.findById(asker.playerId)?.buddies.length, 16);

    // With room to spare, an id with no player record is still ignored.
    const trimmed = userd.db.players.findById(asker.playerId)!;
    trimmed.buddies = [];
    userd.db.players.update(trimmed);
    client.send(PacketType.UpdateBuddy, encodeUpdateBuddyData({ buddyId: 999999, add: true }));
    assert.deepEqual(decodeUpdatePlayerBuddyListData((await client.waitFor(PacketType.UpdatePlayerBuddyList)).body), []);
    assert.deepEqual(userd.db.players.findById(asker.playerId)?.buddies, []);

    client.end();
    userdClient.end();
  }, {}, 1);
});

test('a buddy sitting in room 0 shows as Active, not Offline (regression - see the player-search room-0 regression test above; withOnlineStatus had the exact same `roomId !== 0` bug)', async () => {
  await withUserdRoom(async ({ userd, room }) => { // the collision case itself
    const asker = userd.db.players.create('asker', 'pw');
    const pal = userd.db.players.create('pal', 'pw');
    asker.buddies = [{ playerId: pal.playerId, status: BuddyStatus.Active }];
    userd.db.players.update(asker);
    pal.buddies = [{ playerId: asker.playerId, status: BuddyStatus.Active }];
    userd.db.players.update(pal);

    const { token: palToken, client: palUserdClient } = await login(userd.userServer.port, { username: 'pal', password: 'pw' });
    const { client: palClient } = await joinRoom(room.playerPort, palToken, 'pal');
    await waitUntil(() => userd.db.players.findById(pal.playerId)?.roomId === room.roomId); // room 0 - the trap

    const { token: askerToken, client: askerClient } = await login(userd.userServer.port, { username: 'asker', password: 'pw' });
    const { client: askerRoomClient } = await joinRoom(room.playerPort, askerToken, 'asker');

    const buddies = decodeUpdatePlayerBuddyListData((await askerRoomClient.waitFor(PacketType.UpdatePlayerBuddyList)).body);
    assert.deepEqual(buddies, [{ playerId: pal.playerId, status: BuddyStatus.Active }]);

    palClient.end();
    palUserdClient.end();
    askerRoomClient.end();
    askerClient.end();
  });
});

test('entering a room live-refreshes an already-online mutual buddy\'s own list, unsolicited (handle_rs_player_enter_room_packet\'s cascading half, RoomLinkServer.refreshOnlineBuddiesOf)', async () => {
  await withUserdRoom(async ({ userd, room }) => {
    const first = userd.db.players.create('first', 'pw');
    const second = userd.db.players.create('second', 'pw');
    first.buddies = [{ playerId: second.playerId, status: BuddyStatus.Active }];
    userd.db.players.update(first);
    second.buddies = [{ playerId: first.playerId, status: BuddyStatus.Active }];
    userd.db.players.update(second);

    const { token: firstToken, client: firstUserdClient } = await login(userd.userServer.port, { username: 'first', password: 'pw' });
    const { client: firstClient } = await joinRoom(room.playerPort, firstToken, 'first');
    // first's own entry push shows second offline (not joined yet) - drain before second joins.
    const firstInitial = decodeUpdatePlayerBuddyListData((await firstClient.waitFor(PacketType.UpdatePlayerBuddyList)).body);
    assert.deepEqual(firstInitial, [{ playerId: second.playerId, status: BuddyStatus.Offline }]);

    const { token: secondToken, client: secondUserdClient } = await login(userd.userServer.port, { username: 'second', password: 'pw' });
    const { client: secondClient } = await joinRoom(room.playerPort, secondToken, 'second');
    await secondClient.waitFor(PacketType.UpdatePlayerBuddyList); // second's own entry push (first online)

    // Nobody asked for anything on first's connection - the enter-room cascade alone pushes
    // this, since first has second back in ITS OWN list too (mutual, matching the original's
    // playerId-only reciprocity check).
    const firstRefresh = decodeUpdatePlayerBuddyListData((await firstClient.waitFor(PacketType.UpdatePlayerBuddyList)).body);
    assert.deepEqual(firstRefresh, [{ playerId: second.playerId, status: BuddyStatus.Active }]);

    firstClient.end();
    firstUserdClient.end();
    secondClient.end();
    secondUserdClient.end();
  }, {}, 1);
});

test('leaving a room live-refreshes an online mutual buddy too, but only the FIRST one - faithfully reproducing the original\'s own early-break quirk (handle_rs_player_leave_room_packet breaks after one match, unlike its no-break enter-room counterpart)', async () => {
  await withUserdRoom(async ({ userd, room }) => {
    const leaver = userd.db.players.create('leaver', 'pw');
    const a = userd.db.players.create('a', 'pw');
    const b = userd.db.players.create('b', 'pw');
    leaver.buddies = [
      { playerId: a.playerId, status: BuddyStatus.Active },
      { playerId: b.playerId, status: BuddyStatus.Active },
    ];
    userd.db.players.update(leaver);
    a.buddies = [{ playerId: leaver.playerId, status: BuddyStatus.Active }];
    userd.db.players.update(a);
    b.buddies = [{ playerId: leaver.playerId, status: BuddyStatus.Active }];
    userd.db.players.update(b);

    const { token: aToken, client: aUserdClient } = await login(userd.userServer.port, { username: 'a', password: 'pw' });
    const { client: aClient } = await joinRoom(room.playerPort, aToken, 'a');
    await aClient.waitFor(PacketType.UpdatePlayerBuddyList); // a's own entry push (leaver offline)

    const { token: bToken, client: bUserdClient } = await login(userd.userServer.port, { username: 'b', password: 'pw' });
    const { client: bClient } = await joinRoom(room.playerPort, bToken, 'b');
    await bClient.waitFor(PacketType.UpdatePlayerBuddyList); // b's own entry push (leaver offline)

    const { token: leaverToken, client: leaverClient } = await login(userd.userServer.port, { username: 'leaver', password: 'pw' });
    const { client: leaverRoomClient } = await joinRoom(room.playerPort, leaverToken, 'leaver');
    await leaverRoomClient.waitFor(PacketType.UpdatePlayerBuddyList); // leaver's own entry push

    // leaver joining cascades to BOTH a and b (enter-room has no break) - drain those first.
    await aClient.waitFor(PacketType.UpdatePlayerBuddyList);
    await bClient.waitFor(PacketType.UpdatePlayerBuddyList);

    leaverRoomClient.end();
    leaverClient.end();
    await waitUntil(() => !userd.db.onlinePlayerIds.has(leaver.playerId));

    // Only the first buddy in leaver's own list (a) gets the cascading refresh on leave; b is
    // left stale - a faithful reproduction of the original's own bug, not a deliberate choice.
    const aRefresh = decodeUpdatePlayerBuddyListData((await aClient.waitFor(PacketType.UpdatePlayerBuddyList)).body);
    assert.deepEqual(aRefresh, [{ playerId: leaver.playerId, status: BuddyStatus.Offline }]);
    await assert.rejects(bClient.waitFor(PacketType.UpdatePlayerBuddyList, 200));

    aClient.end();
    aUserdClient.end();
    bClient.end();
    bUserdClient.end();
  }, {}, 1);
});

test('order membership live-refreshes every online member\'s roster on enter/leave, unsolicited (handle_rs_player_enter_room_packet\'s/handle_rs_player_leave_room_packet\'s order-status cascade, RoomLinkServer.refreshOrderMembersOf)', async () => {
  await withUserdRoom(async ({ userd, room }) => {
    const order = userd.db.orders.create('Order X', 'maint', 'member', 'u', 'e', 'motto');
    const first = userd.db.players.create('first', 'pw');
    first.orderIndex = order.orderId;
    userd.db.players.update(first);
    const second = userd.db.players.create('second', 'pw');
    second.orderIndex = order.orderId;
    userd.db.players.update(second);

    const { token: firstToken, client: firstUserdClient } = await login(userd.userServer.port, { username: 'first', password: 'pw' });
    const { client: firstClient } = await joinRoom(room.playerPort, firstToken, 'first');
    // first's own entry push shows only themselves online - drain before second joins.
    const firstInitial = decodeOrderMemberListData((await firstClient.waitFor(PacketType.UpdateOrderMemberList)).body);
    assert.deepEqual(
      [...firstInitial].sort((a, b) => a.playerId - b.playerId),
      [
        { playerId: first.playerId, online: true },
        { playerId: second.playerId, online: false },
      ].sort((a, b) => a.playerId - b.playerId),
    );

    const { token: secondToken, client: secondUserdClient } = await login(userd.userServer.port, { username: 'second', password: 'pw' });
    const { client: secondClient } = await joinRoom(room.playerPort, secondToken, 'second');
    // second's own entry push, showing both members online now.
    await secondClient.waitFor(PacketType.UpdateOrderMemberList);

    // Nobody asked for anything on first's connection - the enter-room cascade alone pushes
    // this, unlike the buddy cascade, EVERY online member gets notified, not just the first.
    const firstRefresh = decodeOrderMemberListData((await firstClient.waitFor(PacketType.UpdateOrderMemberList)).body);
    assert.deepEqual(
      [...firstRefresh].sort((a, b) => a.playerId - b.playerId),
      [
        { playerId: first.playerId, online: true },
        { playerId: second.playerId, online: true },
      ].sort((a, b) => a.playerId - b.playerId),
    );

    secondClient.end();
    secondUserdClient.end();
    await waitUntil(() => !userd.db.onlinePlayerIds.has(second.playerId));

    // second leaving cascades back to first too.
    const firstAfterLeave = decodeOrderMemberListData((await firstClient.waitFor(PacketType.UpdateOrderMemberList)).body);
    assert.deepEqual(
      [...firstAfterLeave].sort((a, b) => a.playerId - b.playerId),
      [
        { playerId: first.playerId, online: true },
        { playerId: second.playerId, online: false },
      ].sort((a, b) => a.playerId - b.playerId),
    );

    firstClient.end();
    firstUserdClient.end();
  }, {}, 1);
});

test('OrderQuery replies with an OrderList covering every OTHER member of the requester\'s own order - the requester is excluded, matching build_rs_player_query_response_packet (common/room_packets.c), which skips `aux_data.player_id == user_id` for every query type', async () => {
  await withUserdRoom(async ({ userd, room }) => {
    const order = userd.db.orders.create('Order X', 'maint', 'member', 'u', 'e', 'motto');
    const ally = userd.db.players.create('ally', 'pw');
    ally.orderIndex = order.orderId;
    userd.db.players.update(ally);
    userd.db.players.create('outsider', 'pw'); // no order membership - proves it's excluded
    const asker = userd.db.players.create('asker', 'pw');
    asker.orderIndex = order.orderId;
    userd.db.players.update(asker);

    const { token: askerToken, client: askerUserdClient } = await login(userd.userServer.port, { username: 'asker', password: 'pw' });
    const { playerId: askerPlayerId, client: askerClient } = await joinRoom(room.playerPort, askerToken, 'asker');
    // conn.orderIndex is populated by the same background self-lookup as buddies (see the
    // BuddyQuery test above) - wait for it before querying.
    await waitUntil(() => room.clients.get(askerPlayerId)?.orderIndex === order.orderId);

    askerClient.send(PacketType.OrderQuery);
    const members = decodeOrderListData((await askerClient.waitFor(PacketType.OrderList)).body);

    const names = members.map((m) => extractScreenName(m.playerData)).sort();
    assert.deepEqual(names, ['ally']); // outsider (no order) and asker (the requester) are both excluded

    askerClient.end();
    askerUserdClient.end();
  });
});

test('PlayerSearchQuery replies with a PlayerSearchList of every ONLINE account matching the search string - offline accounts never match (regression - a real Myth II client crashed when the tester clicked "go to" on an offline search result, which query_user_database in the original, users_new/users.c, never produces: its player-search branch only calls add_player_to_response_list() for an entry whose logged_in_flag is set, unlike the Order/Buddy branches, which include offline members unconditionally)', async () => {
  await withUserd({}, async (userd) => {
    // Room 1, not 0 - room id 0 is also a new account's default roomId, so the roomId wait
    // below would pass before alina actually entered. (Room 0 itself: the test after this one.)
    const room = await startTestRoom(userd, 1);
    try {
      userd.db.players.create('alice', 'pw'); // never logs in - matches "ali" but must be excluded (offline)
      const alina = userd.db.players.create('alina', 'pw'); // logs in - matches "ali" and must be included (online)
      const bob = userd.db.players.create('bob', 'pw'); // logs in but doesn't match "ali"
      userd.db.players.create('searcher', 'pw');

      const { token: alinaToken, client: alinaUserdClient } = await login(userd.userServer.port, { username: 'alina', password: 'pw' });
      const { client: alinaClient } = await joinRoom(room.playerPort, alinaToken, 'alina');
      await waitUntil(() => userd.db.players.findById(alina.playerId)?.roomId === room.roomId);

      const { token: bobToken, client: bobUserdClient } = await login(userd.userServer.port, { username: 'bob', password: 'pw' });
      const { client: bobClient } = await joinRoom(room.playerPort, bobToken, 'bob');
      await waitUntil(() => userd.db.players.findById(bob.playerId)?.roomId === room.roomId);

      const { token: askerToken, client: askerUserdClient } = await login(userd.userServer.port, { username: 'searcher', password: 'pw' });
      const { client: askerClient } = await joinRoom(room.playerPort, askerToken, 'searcher');

      askerClient.send(PacketType.PlayerSearchQuery, encodePlayerSearchQueryData('ali'));
      const results = decodePlayerSearchListData((await askerClient.waitFor(PacketType.PlayerSearchList)).body);

      assert.equal(results.length, 1);
      assert.equal(extractScreenName(results[0]!.playerData), 'alina');
      assert.equal(results[0]!.roomId, room.roomId);

      alinaClient.end();
      alinaUserdClient.end();

      askerClient.end();
      askerUserdClient.end();
      bobClient.end();
      bobUserdClient.end();
    } finally {
      room.stop();
    }
  });
});

test('an online player search-matches even when sitting in room 0 (regression - room id 0 is itself a real, registered room, not a sentinel for "no room"; a `roomId !== 0` online check wrongly excluded anyone in it, which is exactly what made a real, online player invisible to Player Search against a live server)', async () => {
  await withUserdRoom(async ({ userd, room }) => { // the collision case itself - see above
    const darkfetch = userd.db.players.create('darkfetch', 'pw');
    userd.db.players.create('searcher', 'pw');

    const { token: darkfetchToken, client: darkfetchUserdClient } = await login(userd.userServer.port, { username: 'darkfetch', password: 'pw' });
    const { client: darkfetchClient } = await joinRoom(room.playerPort, darkfetchToken, 'darkfetch');
    await waitUntil(() => userd.db.onlinePlayerIds.has(darkfetch.playerId)); // in room 0 - the trap

    const { token: askerToken, client: askerUserdClient } = await login(userd.userServer.port, { username: 'searcher', password: 'pw' });
    const { client: askerClient } = await joinRoom(room.playerPort, askerToken, 'searcher');

    askerClient.send(PacketType.PlayerSearchQuery, encodePlayerSearchQueryData('dark'));
    const results = decodePlayerSearchListData((await askerClient.waitFor(PacketType.PlayerSearchList)).body);

    assert.equal(results.length, 1);
    assert.equal(extractScreenName(results[0]!.playerData), 'darkfetch');

    darkfetchClient.end();
    darkfetchUserdClient.end();
    askerClient.end();
    askerUserdClient.end();
  });
});

test('PlayerSearchQuery never returns the requester themselves, even when their own login matches (regression - build_rs_player_query_response_packet, common/room_packets.c, skips `aux_data.player_id == user_id` for every query type)', async () => {
  await withUserdRoom(async ({ userd, room }) => {
    const alice = userd.db.players.create('alice', 'pw');
    userd.db.players.create('alister', 'pw'); // the searcher - also matches "ali"

    const { token: aliceToken, client: aliceUserdClient } = await login(userd.userServer.port, { username: 'alice', password: 'pw' });
    const { client: aliceClient } = await joinRoom(room.playerPort, aliceToken, 'alice');
    await waitUntil(() => userd.db.players.findById(alice.playerId)?.roomId === room.roomId);

    const { token: askerToken, client: askerUserdClient } = await login(userd.userServer.port, { username: 'alister', password: 'pw' });
    const { playerId: askerPlayerId, client: askerClient } = await joinRoom(room.playerPort, askerToken, 'alister');
    await waitUntil(() => userd.db.players.findById(askerPlayerId)?.roomId === room.roomId); // online, so only self-exclusion can drop it

    askerClient.send(PacketType.PlayerSearchQuery, encodePlayerSearchQueryData('ali'));
    const results = decodePlayerSearchListData((await askerClient.waitFor(PacketType.PlayerSearchList)).body);

    assert.deepEqual(
      results.map((r) => extractScreenName(r.playerData)),
      ['alice'],
    );

    aliceClient.end();
    aliceUserdClient.end();
    askerClient.end();
    askerUserdClient.end();
  }, {}, 1);
});

test('a stale RsPlayerLeaveRoom from a room the player already moved out of is ignored (regression - handle_rs_player_leave_room_packet, users_new/main.c, returns early when `player.room_id != packet->room_id`; this port used to mark the player offline and in room 0 regardless, so a room switch whose old-room leave arrived after the new-room enter made a player sitting in the new room vanish from Player Search)', async () => {
  await withUserd({}, async (userd) => {
    const oldRoom = await startTestRoom(userd, 0);
    try {
      const newRoom = await startTestRoom(userd, 1);
      try {
        const mover = userd.db.players.create('mover', 'pw');
        userd.db.players.create('searcher', 'pw');

        const { token: searcherToken, client: searcherUserdClient } = await login(userd.userServer.port, { username: 'searcher', password: 'pw' });
        const { client: searcherClient } = await joinRoom(oldRoom.playerPort, searcherToken, 'searcher');

        // The handoff token is stateless, so the same login can join both rooms - which lets
        // this test force the race's ordering: the new room's enter reaches userd BEFORE the
        // old room's leave does.
        const { token: moverToken, client: moverUserdClient } = await login(userd.userServer.port, { username: 'mover', password: 'pw' });
        const { client: moverOldRoomClient } = await joinRoom(oldRoom.playerPort, moverToken, 'mover');
        await waitUntil(() => userd.db.players.findById(mover.playerId)?.roomId === oldRoom.roomId);
        const { client: moverNewRoomClient } = await joinRoom(newRoom.playerPort, moverToken, 'mover');
        await waitUntil(() => userd.db.players.findById(mover.playerId)?.roomId === newRoom.roomId);

        // RoomServer.handleDisconnect removes the client and writes RsPlayerLeaveRoom to its
        // userd link in the same synchronous step, so once the old room has forgotten the
        // mover, the stale leave is already queued on that link - and the search below,
        // proxied over the SAME link, can only be answered after userd has processed it.
        moverOldRoomClient.end();
        await waitUntil(() => !oldRoom.clients.has(mover.playerId));

        searcherClient.send(PacketType.PlayerSearchQuery, encodePlayerSearchQueryData('mover'));
        const results = decodePlayerSearchListData((await searcherClient.waitFor(PacketType.PlayerSearchList)).body);

        assert.equal(results.length, 1);
        assert.equal(results[0]!.roomId, newRoom.roomId);
        assert.equal(userd.db.players.findById(mover.playerId)?.roomId, newRoom.roomId);

        moverNewRoomClient.end();
        moverUserdClient.end();
        searcherClient.end();
        searcherUserdClient.end();
      } finally {
        newRoom.stop();
      }
    } finally {
      oldRoom.stop();
    }
  });
});

test('PlayerSearchQuery results carry the player\'s real caste, ranking and appearance, not placeholders (regression - make_packed_player_data/query_user_database in users_new/users.c fill aux_data.caste = ranked_score.rank, aux_data.ranking = ranked_score.numerical_rank, and the full packed appearance header; this port sent caste -1, ranking 0 and an all-zero header)', async () => {
  await withUserdRoom(async ({ userd, room }) => {
    const order = userd.db.orders.create('Order X', 'maint', 'member', 'u', 'e', 'motto');
    const gizmo = userd.db.players.create('gizmo', 'pw');
    userd.db.players.create('searcher', 'pw');

    const { token: gizmoToken, client: gizmoUserdClient } = await login(userd.userServer.port, { username: 'gizmo', password: 'pw' });
    const { client: gizmoClient } = await joinRoom(room.playerPort, gizmoToken, 'gizmo');
    await waitUntil(() => userd.db.players.findById(gizmo.playerId)?.roomId === room.roomId);

    // Set after joining, so nothing in the login/room-entry path can overwrite it before
    // the query reads the record back.
    const record = userd.db.players.findById(gizmo.playerId)!;
    record.name = 'Gizmo';
    record.teamName = 'Reds';
    record.iconIndex = 3;
    record.primaryColor = { red: 0xffff, green: 0x1234, blue: 0x8000, flags: 0 }; // unsigned words - above the signed int16 range on purpose
    record.secondaryColor = { red: 1, green: 2, blue: 3, flags: 0 };
    record.buildVersion = 2141;
    record.orderIndex = order.orderId;
    myth2(record).rankedScore.rank = Caste.CrossedSwords;
    myth2(record).rankedScore.numericalRank = 40000; // above the signed int16 range too - aux_data.ranking is a long
    userd.db.players.update(record);

    const { token: askerToken, client: askerUserdClient } = await login(userd.userServer.port, { username: 'searcher', password: 'pw' });
    const { client: askerClient } = await joinRoom(room.playerPort, askerToken, 'searcher');

    askerClient.send(PacketType.PlayerSearchQuery, encodePlayerSearchQueryData('giz'));
    const results = decodePlayerSearchListData((await askerClient.waitFor(PacketType.PlayerSearchList)).body);

    assert.equal(results.length, 1);
    const entry = results[0]!;
    assert.equal(entry.caste, Caste.CrossedSwords);
    assert.equal(entry.ranking, 40000);
    assert.deepEqual(decodeMythPlayerAppearance(entry.playerData), {
      iconIndex: 3,
      primaryColor: { red: 0xffff, green: 0x1234, blue: 0x8000, flags: 0 },
      secondaryColor: { red: 1, green: 2, blue: 3, flags: 0 },
      buildVersion: 2141,
      name: 'Gizmo',
      teamName: 'Reds',
    });
    // The two header bytes decodeMythPlayerAppearance deliberately skips: caste_bitmap_index
    // (offset 1) and the order icon index (offset 20), both written by make_packed_player_data.
    assert.equal(entry.playerData[1], Caste.CrossedSwords);
    assert.equal(entry.playerData[20], order.orderId & 0xff);

    gizmoClient.end();
    gizmoUserdClient.end();
    askerClient.end();
    askerUserdClient.end();
  }, {}, 1);
});

test('room.stop() marks a logged-in player offline (regression - they used to stay stuck online in this room forever, showing up as a false "still online here" in buddy/order/player-search results, since RsPlayerLeaveRoom was previously sent from each connection\'s async \'close\' handler AFTER roomLinkSocket had already been destroyed synchronously in stop() itself)', async () => {
  await withUserd({}, async (userd) => {
    // Room 1, not 0 - room id 0 is also a new account's default roomId, which would make the
    // roomId assertions below pass vacuously.
    const room = await startTestRoom(userd, 1);
    try {
      const bob = userd.db.players.create('bob', 'pw');

      const { token, client } = await login(userd.userServer.port, { username: 'bob', password: 'pw' });
      const { client: roomClient } = await joinRoom(room.playerPort, token, 'bob');
      await waitUntil(() => userd.db.players.findById(bob.playerId)?.roomId === room.roomId);
      assert.equal(room.roomId, 1); // guards against the vacuous-test trap above regressing back in

      room.stop();
      await waitUntil(() => !userd.db.onlinePlayerIds.has(bob.playerId));
      // Offline, but the last room is kept, like the original's handle_rs_player_leave_room_packet
      // (it only clears the online flag, users_new/main.c:2893).
      assert.equal(userd.db.players.findById(bob.playerId)?.roomId, 1);

      client.end();
      roomClient.end();
    } finally {
      // Safe to call again even though the test itself already called it above on the
      // success path - see RoomServer.stop()'s doc comment; this is only the backstop for a
      // thrown assertion/timeout before that point, matching every other test in this file
      // (.close()/
      // .stop() in a finally block" - this test was the one exception, found during the
      // flaky-suite investigation in.
      room.stop();
    }
  });
});

test('_directed_data_packet: a real client\'s whisper (8-byte prefix) reaches the target with its text, and echoes to the sender (regression )', async () => {
  await withUserdRoom(async ({ userd, room }) => {
    const a = await login(userd.userServer.port, { username: 'guest' });
    const b = await login(userd.userServer.port, { username: 'guest' });
    const alice = await joinRoom(room.playerPort, a.token, 'alice');
    const bob = await joinRoom(room.playerPort, b.token, 'bob');

    whisper(alice.client, bob.playerId, 'psst bob', true);

    // Relayed as the client's own _directed_data_packet (G13), so the chat is at offset 8.
    const heard = decodeDirectedMessageData((await bob.client.waitFor(PacketType.DirectedData)).body);
    assert.equal(heard.message, 'psst bob');
    assert.equal(heard.playerId, alice.playerId);
    const echoed = decodeDirectedMessageData((await alice.client.waitFor(PacketType.DirectedData)).body);
    assert.equal(echoed.message, 'psst bob');
    assert.equal(echoed.localEcho, false);

    alice.client.end();
    bob.client.end();
    a.client.end();
    b.client.end();
  });
});

test('_directed_data_packet: a remote command sent as a real client\'s whisper is run (regression  - the message is read from offset 8)', async () => {
  await withUserdRoom(async ({ userd, room }) => {
    const a = await login(userd.userServer.port, { username: 'guest' });
    const b = await login(userd.userServer.port, { username: 'guest' });
    const alice = await joinRoom(room.playerPort, a.token, 'alice');
    const bob = await joinRoom(room.playerPort, b.token, 'bob');

    whisper(alice.client, bob.playerId, '.whereami', false);

    const reply = await alice.client.waitFor(PacketType.MessageOfTheDay);
    assert.equal(decodeMessageOfTheDayData(reply.body), 'You are currently in room Ash.');

    alice.client.end();
    bob.client.end();
    a.client.end();
    b.client.end();
  });
});
