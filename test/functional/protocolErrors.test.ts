/**
 * Regression tests for the remaining G32 sub-items in (error and
 * state-machine replies on the room and userd sockets). The banned-login reply itself is a
 * deliberate deviation kept as-is (decided 2026-09-28: the friendlier
 * _metaserver_account_locked_msg, not the original's silent disconnect) - not covered here.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { waitUntil, withUserdRoom, withUserd } from '../helpers/testHarness';
import { hostGame, joinAs } from '../helpers/flows';
import { ProtocolClient } from '../helpers/protocolClient';
import { decodeGameListData, encodeCreateGameData } from '../../src/protocol/roomProtocol';
import {
  decodePasswordChallengeData,
  decodeServerMessageData,
  encodeLoginData,
  encodePasswordResponseData,
  encodeVersionControlData,
} from '../../src/protocol/packets';
import { encryptPassword } from '../../src/auth/password';
import { GUEST_ACCOUNT_NAME, MINIMUM_PATCH_VERSION_REQUIRED, METASERVER_PACKET_VERSION, ROOM_MAXIMUM_PACKET_SIZE } from '../../src/protocol/constants';
import { ListVerb, PacketType, ServerMessageCode } from '../../src/types';

// ---------------------------------------------------------------------------------------
// Room socket
// ---------------------------------------------------------------------------------------

test('a packet sent before room login gets _user_not_logged_in_msg, not silence', async () => {
  await withUserdRoom(async ({ room }) => {
    const client = await ProtocolClient.connect(room.playerPort);
    client.send(PacketType.CreateGame, encodeCreateGameData({ port: 6500, order: 0, gameData: Buffer.alloc(0) }));
    const reply = await client.waitFor(PacketType.ServerMessage);
    assert.equal(decodeServerMessageData(reply.body).code, ServerMessageCode.UserNotLoggedIn);
    client.end();
  });
});

test('logging out of a room gets _logout_successful_msg and leaves the game/roster teardown, but keeps the socket open', async () => {
  await withUserdRoom(async ({ userd, room }) => {
    const host = await joinAs(userd, room.playerPort, 'host');
    const watcher = await joinAs(userd, room.playerPort, 'watcher');
    await host.client.waitFor(PacketType.ServerMessage); // _login_successful_msg, sent at room join
    const gameId = await hostGame(host, [host.playerId]);
    await watcher.client.waitFor(PacketType.GameList); // Add

    host.client.send(PacketType.Logout);
    const reply = await host.client.waitFor(PacketType.ServerMessage);
    assert.equal(decodeServerMessageData(reply.body).code, ServerMessageCode.LogoutSuccessful);
    assert.equal(host.client.closed, false, 'the room closed the socket on logout');

    const [deleted] = decodeGameListData((await watcher.client.waitFor(PacketType.GameList)).body);
    assert.equal(deleted!.verb, ListVerb.Delete);
    assert.equal(deleted!.game.gameId, gameId);
    assert.equal(room.games.size, 0);

    // A packet after logout is treated as not-logged-in, like any other post-login state.
    host.client.send(PacketType.BuddyQuery);
    const rejected = await host.client.waitFor(PacketType.ServerMessage);
    assert.equal(decodeServerMessageData(rejected.body).code, ServerMessageCode.UserNotLoggedIn);

    host.client.end();
    watcher.client.end();
    host.userdClient.end();
    watcher.userdClient.end();
  });
});

test('an unknown packet type on the room socket disconnects the client', async () => {
  await withUserdRoom(async ({ room }) => {
    const client = await ProtocolClient.connect(room.playerPort);
    client.send(9999 as PacketType);
    await waitUntil(() => client.closed);
  });
});

test('a room packet over ROOM_MAXIMUM_PACKET_SIZE disconnects the client', async () => {
  await withUserdRoom(async ({ room }) => {
    const client = await ProtocolClient.connect(room.playerPort);
    client.send(PacketType.SetPlayerData, Buffer.alloc(ROOM_MAXIMUM_PACKET_SIZE));
    await waitUntil(() => client.closed);
  });
});

// ---------------------------------------------------------------------------------------
// Userd socket
// ---------------------------------------------------------------------------------------

test('an unknown login keeps the userd socket open so the client can retry', async () => {
  await withUserd({}, async (userd) => {
    userd.db.players.create('real', 'pw');

    const client = await ProtocolClient.connect(userd.userServer.port);
    const loginAs = (username: string) =>
      client.send(
        PacketType.Login,
        encodeLoginData({
          metaserverVersion: METASERVER_PACKET_VERSION,
          platformType: 0,
          flags: 0,
          userId: 0,
          maxAuthentication: 0,
          playerDataSize: 0,
          application: 'MYTH2',
          buildDate: 'Jan  1 2026',
          buildTime: '00:00:00',
          username,
          playerData: Buffer.alloc(0),
          countryCode: 0,
        }),
      );

    loginAs('nobody');
    const failure = await client.waitFor(PacketType.ServerMessage);
    assert.equal(decodeServerMessageData(failure.body).code, ServerMessageCode.LoginFailedBadUserOrPassword);
    assert.equal(client.closed, false, 'userd closed the socket after an unknown login');

    // Same, still-open socket, a second login for a real guest-style account succeeds.
    loginAs(GUEST_ACCOUNT_NAME);
    await client.waitFor(PacketType.SendVersions);
    client.end();
  });
});

test('a second _login_packet while awaiting a password response re-sends the same challenge', async () => {
  await withUserd({}, async (userd) => {
    userd.db.players.create('alice', 'secret');
    const client = await ProtocolClient.connect(userd.userServer.port);
    const loginBody = () =>
      encodeLoginData({
        metaserverVersion: METASERVER_PACKET_VERSION,
        platformType: 0,
        flags: 0,
        userId: 0,
        maxAuthentication: 2,
        playerDataSize: 0,
        application: 'MYTH2',
        buildDate: 'Jan  1 2026',
        buildTime: '00:00:00',
        username: 'alice',
        playerData: Buffer.alloc(0),
        countryCode: 0,
      });

    client.send(PacketType.Login, loginBody());
    const first = decodePasswordChallengeData((await client.waitFor(PacketType.PasswordChallenge)).body);

    client.send(PacketType.Login, loginBody());
    const second = decodePasswordChallengeData((await client.waitFor(PacketType.PasswordChallenge)).body);
    assert.deepEqual(second.salt, first.salt);
    assert.equal(second.authenticationType, first.authenticationType);
    assert.equal(client.closed, false);

    const encryptedPassword = encryptPassword('secret', second.salt, second.authenticationType);
    client.send(PacketType.PasswordResponse, encodePasswordResponseData({ encryptedPassword }));
    await client.waitFor(PacketType.SendVersions);
    client.end();
  });
});

test('an unknown packet type on the userd socket disconnects the client', async () => {
  await withUserd({}, async (userd) => {
    const client = await ProtocolClient.connect(userd.userServer.port);
    client.send(9999 as PacketType);
    await waitUntil(() => client.closed);
  });
});

test('a keepalive sent to userd is treated as an unknown packet type and disconnects the client', async () => {
  await withUserd({}, async (userd) => {
    const client = await ProtocolClient.connect(userd.userServer.port);
    client.send(PacketType.Keepalive);
    await waitUntil(() => client.closed);
  });
});

test('a _password_response_packet in the wrong state disconnects instead of being ignored', async () => {
  await withUserd({}, async (userd) => {
    const client = await ProtocolClient.connect(userd.userServer.port);
    client.send(PacketType.PasswordResponse, encodePasswordResponseData({ encryptedPassword: Buffer.alloc(16) }));
    await waitUntil(() => client.closed);
  });
});

test('a _version_control_packet in the wrong state disconnects instead of being ignored', async () => {
  await withUserd({}, async (userd) => {
    const client = await ProtocolClient.connect(userd.userServer.port);
    client.send(
      PacketType.VersionControl,
      encodeVersionControlData({ platformType: 0, applicationVersion: 1, patchNumber: MINIMUM_PATCH_VERSION_REQUIRED, bnupdateVersion: 0 }),
    );
    await waitUntil(() => client.closed);
  });
});
