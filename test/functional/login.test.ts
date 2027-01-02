/**
 * The full userd login handshake, end to end over real sockets - see
 * and
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { startTestRoom, waitUntil, withUserd } from '../helpers/testHarness';
import { login, LoginRejected } from '../helpers/flows';
import { ProtocolClient } from '../helpers/protocolClient';
import { guestToken, withApplicationVersion } from '../../src/auth/token';
import { encryptPassword } from '../../src/auth/password';
import { DEFAULT_LOGIN_POLICY, EXTENDED_MAXIMUM_ENCRYPTED_PASSWORD_SIZE } from '../../src/auth/constants';
import { METASERVER_PACKET_VERSION, MINIMUM_PATCH_VERSION_REQUIRED } from '../../src/protocol/constants';
import {
  decodePasswordChallengeData,
  decodeUserSuccessfulLoginData,
  encodeLoginData,
  encodePasswordResponseData,
  encodeVersionControlData,
} from '../../src/protocol/packets';
import { decodeMythPlayerAppearance, decodeSetPlayerDataFromMetaserverData, encodeMythPlayerAppearance } from '../../src/protocol/roomProtocol';
import { LOGIN_RESET_PLAYER_DATA_FLAG } from '../../src/protocol/constants';
import { EncryptionType, PacketType, ListVerb, ServerMessageCode } from '../../src/types';
import { myth2 } from '../helpers/scores';

test('guest login succeeds with userId 0 and order -1, and a guest token of its game (MYTH2 for the default application) and client version', async () => {
  await withUserd({}, async (userd) => {
    const { userId, order, token, client } = await login(userd.userServer.port, { username: 'guest' });
    assert.equal(userId, 0);
    assert.equal(order, -1);
    assert.ok(token.equals(withApplicationVersion(guestToken('MYTH2'), 1)), 'the login helper sends applicationVersion 1');
    client.end();
  });
});

test('an unknown application is rejected with _unknown_game_type_msg', async () => {
  await withUserd({}, async (userd) => {
    await assert.rejects(
      login(userd.userServer.port, { username: 'guest', application: 'NOT_A_REAL_GAME' }),
      (err: unknown) => err instanceof LoginRejected && err.code === ServerMessageCode.UnknownGameType,
    );
  });
});

test('a real account can log in with the correct password (MD5 challenge by default)', async () => {
  await withUserd({}, async (userd) => {
    userd.db.players.create('alice', 'hunter2');
    const { userId, client } = await login(userd.userServer.port, { username: 'alice', password: 'hunter2' });
    assert.equal(userId, 1);
    client.end();
  });
});

test('a real account that declares a plaintext maximum is still challenged with MD5 (F2 - the server never puts the password on the wire in the clear) and logs in', async () => {
  await withUserd({}, async (userd) => {
    userd.db.players.create('bob', 'hunter2');

    const client = await ProtocolClient.connect(userd.userServer.port);
    client.send(
      PacketType.Login,
      encodeLoginData({
        metaserverVersion: METASERVER_PACKET_VERSION,
        platformType: 0,
        flags: 0,
        userId: 0,
        maxAuthentication: 0, // "I can only do plaintext" - ignored; the server still challenges MD5
        playerDataSize: 0,
        application: 'MYTH2',
        buildDate: 'Jan  1 2026',
        buildTime: '00:00:00',
        username: 'bob',
        playerData: Buffer.alloc(0),
        countryCode: 0,
      }),
    );

    const challenge = decodePasswordChallengeData((await client.waitFor(PacketType.PasswordChallenge)).body);
    assert.equal(challenge.authenticationType, EncryptionType.Md5, 'the challenge must be MD5, not the plaintext the client asked for');

    // A real client answers whatever the challenge names; do the same and the login completes.
    const encryptedPassword = encryptPassword('hunter2', challenge.salt, challenge.authenticationType);
    client.send(PacketType.PasswordResponse, encodePasswordResponseData({ encryptedPassword }));
    await client.waitFor(PacketType.SendVersions);
    client.send(PacketType.VersionControl, encodeVersionControlData({ platformType: 0, applicationVersion: 1, patchNumber: MINIMUM_PATCH_VERSION_REQUIRED, bnupdateVersion: 0 }));
    assert.equal(decodeUserSuccessfulLoginData((await client.waitFor(PacketType.UserSuccessfulLogin)).body).userId, 1);
    client.end();
  });
});

test('a real account can log in when the client zero-pads its encrypted password to the full 64-byte buffer (regression - a real client does this, only this port\'s own test client sends a tightly-sized one)', async () => {
  await withUserd({}, async (userd) => {
    userd.db.players.create('alice', 'hunter2');

    const client = await ProtocolClient.connect(userd.userServer.port);
    client.send(
      PacketType.Login,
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
      }),
    );

    const challengePacket = await client.waitFor(PacketType.PasswordChallenge);
    const challenge = decodePasswordChallengeData(challengePacket.body);
    const encryptedPassword = encryptPassword('hunter2', challenge.salt, challenge.authenticationType);
    // Zero-padded to EXTENDED_MAXIMUM_ENCRYPTED_PASSWORD_SIZE, matching a real client's fixed-
    // size _password_response_packet body instead of this port's own tightly-sized one.
    const padded = Buffer.concat([encryptedPassword, Buffer.alloc(EXTENDED_MAXIMUM_ENCRYPTED_PASSWORD_SIZE - encryptedPassword.length)]);
    client.send(PacketType.PasswordResponse, encodePasswordResponseData({ encryptedPassword: padded }));

    await client.waitFor(PacketType.SendVersions);
    client.send(
      PacketType.VersionControl,
      encodeVersionControlData({ platformType: 0, applicationVersion: 1, patchNumber: MINIMUM_PATCH_VERSION_REQUIRED, bnupdateVersion: 0 }),
    );

    const successPacket = await client.waitFor(PacketType.UserSuccessfulLogin);
    assert.equal(decodeUserSuccessfulLoginData(successPacket.body).userId, 1);

    client.end();
  });
});

test('an unknown login is rejected with _login_failed_bad_user_or_password', async () => {
  await withUserd({}, async (userd) => {
    await assert.rejects(
      login(userd.userServer.port, { username: 'nobody', password: 'x' }),
      (err: unknown) => err instanceof LoginRejected && err.code === ServerMessageCode.LoginFailedBadUserOrPassword,
    );
  });
});

test('a wrong password is rejected and the connection is dropped (MAXIMUM_BAD_LOGIN_ATTEMPTS=1, no retry)', async () => {
  await withUserd({}, async (userd) => {
    userd.db.players.create('alice', 'hunter2');
    await assert.rejects(
      login(userd.userServer.port, { username: 'alice', password: 'wrong' }),
      (err: unknown) => err instanceof LoginRejected && err.code === ServerMessageCode.LoginFailedBadUserOrPassword,
    );
  });
});

test('a banned account (ban not yet expired) is rejected with _metaserver_account_locked_msg', async () => {
  await withUserd({}, async (userd) => {
    const alice = userd.db.players.create('alice', 'hunter2');
    alice.isBanned = true;
    alice.bannedTime = Math.floor(Date.now() / 1000);
    alice.banDuration = 3600; // 1 hour, well in the future
    userd.db.players.update(alice);

    await assert.rejects(
      login(userd.userServer.port, { username: 'alice', password: 'hunter2' }),
      (err: unknown) => err instanceof LoginRejected && err.code === ServerMessageCode.MetaserverAccountLocked,
    );
  });
});

test('a ban that has already expired is lifted automatically and login proceeds', async () => {
  await withUserd({}, async (userd) => {
    const alice = userd.db.players.create('alice', 'hunter2');
    alice.isBanned = true;
    alice.bannedTime = Math.floor(Date.now() / 1000) - 7200; // banned 2 hours ago
    alice.banDuration = 3600; // for 1 hour - already expired
    userd.db.players.update(alice);

    const { client } = await login(userd.userServer.port, { username: 'alice', password: 'hunter2' });
    client.end();

    const reloaded = userd.db.players.findByLogin('alice')!;
    assert.equal(reloaded.isBanned, false);
  });
});

test('username matching is case-insensitive and guest is recognised regardless of case', async () => {
  await withUserd({}, async (userd) => {
    const { userId, client } = await login(userd.userServer.port, { username: 'GUEST' });
    assert.equal(userId, 0);
    client.end();
  });
});

test('a successful real-account login records lastLoginIpAddress/lastLoginTime', async () => {
  await withUserd({}, async (userd) => {
    userd.db.players.create('alice', 'hunter2');
    const before = Math.floor(Date.now() / 1000);
    const { client } = await login(userd.userServer.port, { username: 'alice', password: 'hunter2' });
    client.end();

    const reloaded = userd.db.players.findByLogin('alice')!;
    assert.ok(reloaded.lastLoginIpAddress !== 0);
    assert.ok(reloaded.lastLoginTime >= before);
  });
});

test('a real account gets _set_player_data_from_metaserver_packet at login, between the login and room-list packets, verb=Add', async () => {
  await withUserd({}, async (userd) => {
    const alice = userd.db.players.create('alice', 'hunter2');
    myth2(alice).rankedScore.points = 42;
    userd.db.players.update(alice);

    const { userId, client } = await login(userd.userServer.port, { username: 'alice', password: 'hunter2' });
    const packet = await client.waitFor(PacketType.SetPlayerDataFromMetaserver);
    assert.equal(packet.body.readInt16BE(0), ListVerb.Add);
    assert.deepEqual(decodeSetPlayerDataFromMetaserverData(packet.body), {
      playerId: userId,
      flags: 0,
      ranking: 42,
      roomId: 0,
      caste: -1,
      order: 0,
      // No upload this login (playerData defaults to empty) - still non-empty, since it's
      // rebuilt from the account's own (here, still-default) stored appearance, not echoed
      // raw - see set_myth_user_data/get_myth_user_data's persisted round trip.
      playerData: encodeMythPlayerAppearance(alice),
    });
    client.end();
  });
});

test('the login echo\'s player data carries the stored caste (ranked_score.rank) and order_index in its caste-bitmap and order-icon bytes, as make_packed_player_data fills them', async () => {
  await withUserd({}, async (userd) => {
    const order = userd.db.orders.create('Knights', 'm', 'j', 'http://x', 'x@x.com', 'motto');
    const alice = userd.db.players.create('alice', 'hunter2');
    myth2(alice).rankedScore.rank = 7;
    alice.orderIndex = order.orderId;
    userd.db.players.update(alice);

    const { client } = await login(userd.userServer.port, { username: 'alice', password: 'hunter2' });
    const packet = await client.waitFor(PacketType.SetPlayerDataFromMetaserver);
    const decoded = decodeSetPlayerDataFromMetaserverData(packet.body);
    assert.equal(decoded.playerData[1], 7); // `*p = player->ranked_score.rank`
    assert.equal(decoded.playerData[20], order.orderId); // `*p = player->order_index`
    // The aux_data fields around it are unchanged: build_myth_specific_login_packet sends
    // caste NONE and never sets order.
    assert.equal(decoded.caste, -1);
    assert.equal(decoded.order, 0);
    assert.deepEqual(decoded.playerData, encodeMythPlayerAppearance(alice, 7, order.orderId));
    client.end();
  });
});

test('with the "update server appearance" checkbox ON (LOGIN_RESET_PLAYER_DATA_FLAG), the uploaded name/colors/icon/team overwrite the account\'s stored appearance, are persisted, and are echoed straight back', async () => {
  await withUserd({}, async (userd) => {
    userd.db.players.create('alice', 'hunter2');
    const uploaded = encodeMythPlayerAppearance({
      iconIndex: 7,
      primaryColor: { red: 100, green: 150, blue: 200, flags: 0 },
      secondaryColor: { red: 10, green: 20, blue: 30, flags: 0 },
      name: 'Al Ice',
      teamName: 'Redshirts',
      buildVersion: 1140,
    });

    const { client } = await login(userd.userServer.port, {
      username: 'alice',
      password: 'hunter2',
      flags: LOGIN_RESET_PLAYER_DATA_FLAG,
      playerData: uploaded,
    });
    const packet = await client.waitFor(PacketType.SetPlayerDataFromMetaserver);
    assert.deepEqual(decodeSetPlayerDataFromMetaserverData(packet.body).playerData, uploaded);
    client.end();

    const reloaded = userd.db.players.findByLogin('alice')!;
    assert.equal(reloaded.iconIndex, 7);
    assert.deepEqual(reloaded.primaryColor, { red: 100, green: 150, blue: 200, flags: 0 });
    assert.deepEqual(reloaded.secondaryColor, { red: 10, green: 20, blue: 30, flags: 0 });
    assert.equal(reloaded.name, 'Al Ice');
    assert.equal(reloaded.teamName, 'Redshirts');
    assert.equal(reloaded.buildVersion, 1140);
  });
});

test('with the "update server appearance" checkbox OFF (default), an uploaded name/colors/icon are discarded - the account keeps (and is echoed) its previously-stored appearance, though build_version is still updated regardless', async () => {
  await withUserd({}, async (userd) => {
    const alice = userd.db.players.create('alice', 'hunter2');
    // A returning account: on a first login (lastLoginTime 0) the upload is adopted whatever
    // the checkbox says (G24, see the next test).
    alice.lastLoginTime = 1;
    userd.db.players.update(alice);
    const previousAppearance = encodeMythPlayerAppearance(alice); // name='alice', default icon/colors, teamName=''

    const uploaded = encodeMythPlayerAppearance({
      iconIndex: 9,
      primaryColor: { red: 1, green: 2, blue: 3, flags: 0 },
      secondaryColor: { red: 4, green: 5, blue: 6, flags: 0 },
      name: 'Someone Else',
      teamName: 'Not Redshirts',
      buildVersion: 2141,
    });

    const { client } = await login(userd.userServer.port, { username: 'alice', password: 'hunter2', playerData: uploaded });
    const packet = await client.waitFor(PacketType.SetPlayerDataFromMetaserver);
    const echoed = decodeSetPlayerDataFromMetaserverData(packet.body).playerData;
    assert.deepEqual(decodeMythPlayerAppearance(echoed), { ...decodeMythPlayerAppearance(previousAppearance)!, buildVersion: 2141 });
    client.end();

    const reloaded = userd.db.players.findByLogin('alice')!;
    assert.equal(reloaded.name, 'alice');
    assert.equal(reloaded.iconIndex, 0);
    assert.deepEqual(reloaded.primaryColor, { red: 0, green: 0, blue: 0, flags: 0 });
    assert.equal(reloaded.teamName, '');
    assert.equal(reloaded.buildVersion, 2141);
  });
});

test('a brand-new account\'s first login adopts the uploaded appearance even with the checkbox OFF, and a later login with it OFF keeps it (login_user first_time forces reset_player_data, users_new/main.c:1204-1209, :3832)', async () => {
  await withUserd({}, async (userd) => {
    userd.db.players.create('alice', 'hunter2');
    const uploaded = encodeMythPlayerAppearance({
      iconIndex: 7,
      primaryColor: { red: 100, green: 150, blue: 200, flags: 0 },
      secondaryColor: { red: 10, green: 20, blue: 30, flags: 0 },
      name: 'Al Ice',
      teamName: 'Redshirts',
      buildVersion: 1140,
    });

    const first = await login(userd.userServer.port, { username: 'alice', password: 'hunter2', playerData: uploaded });
    const packet = await first.client.waitFor(PacketType.SetPlayerDataFromMetaserver);
    assert.deepEqual(decodeSetPlayerDataFromMetaserverData(packet.body).playerData, uploaded);
    first.client.end();

    const reloaded = userd.db.players.findByLogin('alice')!;
    assert.equal(reloaded.name, 'Al Ice');
    assert.equal(reloaded.teamName, 'Redshirts');
    assert.equal(reloaded.iconIndex, 7);
    assert.deepEqual(reloaded.primaryColor, { red: 100, green: 150, blue: 200, flags: 0 });
    assert.deepEqual(reloaded.secondaryColor, { red: 10, green: 20, blue: 30, flags: 0 });

    const other = encodeMythPlayerAppearance({
      iconIndex: 9,
      primaryColor: { red: 1, green: 2, blue: 3, flags: 0 },
      secondaryColor: { red: 4, green: 5, blue: 6, flags: 0 },
      name: 'Someone Else',
      teamName: 'Not Redshirts',
      buildVersion: 1140,
    });
    const second = await login(userd.userServer.port, { username: 'alice', password: 'hunter2', playerData: other });
    const secondPacket = await second.client.waitFor(PacketType.SetPlayerDataFromMetaserver);
    assert.deepEqual(decodeSetPlayerDataFromMetaserverData(secondPacket.body).playerData, uploaded);
    second.client.end();
    assert.equal(userd.db.players.findByLogin('alice')!.name, 'Al Ice');
  });
});

test('a guest never gets _set_player_data_from_metaserver_packet at login (build_myth_specific_login_packet only fills it if(client->user_id))', async () => {
  await withUserd({}, async (userd) => {
    const { client } = await login(userd.userServer.port, { username: 'guest' });
    await assert.rejects(client.waitFor(PacketType.SetPlayerDataFromMetaserver, 200));
    client.end();
  });
});

test('the room list at login is filtered to the rooms the client\'s application supports', async () => {
  // The room list is built from live-registered rooms (db.liveRooms), not the static
  // rooms.lst directly - so both rooms need an actual
  // RoomServer registered for this filter to be meaningfully exercised.
  await withUserd({ roomsList: 'MYTH1 0 0 0 -1 99 0\nMYTH3 1 0 0 -1 99 0' }, async (userd) => {
    const room0 = await startTestRoom(userd, 0);
    const room1 = await startTestRoom(userd, 1);
    try {
      const { rooms, client } = await login(userd.userServer.port, { username: 'guest', application: 'MYTH1' });
      assert.deepEqual(
        rooms.map((r) => r.roomId),
        [0],
      );
      client.end();
    } finally {
      room0.stop();
      room1.stop();
    }
  });
});

test('LoginPolicy.loginsClosed rejects every login with _login_failed_games_not_allowed (client code 1, "temporarily down")', async () => {
  await withUserd({ loginPolicy: { ...DEFAULT_LOGIN_POLICY, loginsClosed: true } }, async (userd) => {
    userd.db.players.create('alice', 'hunter2');
    for (const username of ['alice', 'guest']) {
      await assert.rejects(
        login(userd.userServer.port, { username, password: 'hunter2' }),
        (err: unknown) => err instanceof LoginRejected && err.code === ServerMessageCode.LoginFailedGamesNotAllowed,
      );
    }
  });
});

test('LoginPolicy.allowGuests=false rejects a guest login with code 16 but lets real accounts in', async () => {
  await withUserd({ loginPolicy: { ...DEFAULT_LOGIN_POLICY, allowGuests: false } }, async (userd) => {
    userd.db.players.create('alice', 'hunter2');
    await assert.rejects(
      login(userd.userServer.port, { username: 'guest' }),
      (err: unknown) => err instanceof LoginRejected && err.code === ServerMessageCode.LoginFailedGuestsNotAllowed,
    );
    const { client } = await login(userd.userServer.port, { username: 'alice', password: 'hunter2' });
    client.end();
  });
});

test('a per-game minimum rejects an older client with code 2 ("too old"), admits one exactly at it, and leaves other games alone', async () => {
  await withUserd({}, async (userd) => {
    userd.db.minimumVersions.set('MYTH1', 2185);
    userd.db.players.create('alice', 'hunter2');
    await assert.rejects(
      login(userd.userServer.port, { username: 'alice', password: 'hunter2', application: 'MYTH1', applicationVersion: 2184 }),
      (err: unknown) => err instanceof LoginRejected && err.code === ServerMessageCode.LoginFailedInvalidVersion,
    );
    for (const options of [{ application: 'MYTH1', applicationVersion: 2185 }, { application: 'MYTH2', applicationVersion: 2184 }]) {
      const { client } = await login(userd.userServer.port, { username: 'alice', password: 'hunter2', ...options });
      client.end();
    }
  });
});

test('a "MYTH" (1.3.x) login uses MYTH2\'s minimum, and a guest below the minimum is rejected', async () => {
  await withUserd({}, async (userd) => {
    userd.db.minimumVersions.set('MYTH2', 2185);
    for (const application of ['MYTH', 'MYTH2']) {
      await assert.rejects(
        login(userd.userServer.port, { username: 'guest', application, applicationVersion: 2184 }),
        (err: unknown) => err instanceof LoginRejected && err.code === ServerMessageCode.LoginFailedInvalidVersion,
      );
    }
  });
});

test('a minimum above the signed int16 range compares correctly', async () => {
  await withUserd({}, async (userd) => {
    userd.db.minimumVersions.set('MYTH2', 70000);
    await assert.rejects(
      login(userd.userServer.port, { username: 'guest', applicationVersion: 69999 }),
      (err: unknown) => err instanceof LoginRejected && err.code === ServerMessageCode.LoginFailedInvalidVersion,
    );
    const { client } = await login(userd.userServer.port, { username: 'guest', applicationVersion: 70000 });
    client.end();
  });
});

test('a guest\'s login room list starts with the live new-player rooms (Haven 11, Sanctuary 12), then the rest in the usual order; NEW_PLAYER_ROOMS can turn it off', async () => {
  const roomsList = ['MYTH2 3 0 0 -1 99 0', 'MYTH2 11 0 0 -1 99 0', 'MYTH2 12 0 0 -1 99 0', 'MYTH2 20 0 0 -1 99 0'].join('\n');
  for (const [roomListPolicy, expected] of [
    [undefined, [11, 12, 20, 3]],
    [{ newPlayerRooms: [], defaultMaximumPlayers: 40 }, [20, 12, 11, 3]],
  ] as const) {
    await withUserd({ roomsList, roomListPolicy }, async (userd) => {
      const rooms = await Promise.all([3, 11, 12, 20].map((roomId) => startTestRoom(userd, roomId)));
      try {
        const { client, rooms: sent } = await login(userd.userServer.port, { username: 'guest' });
        assert.deepEqual(sent.map((room) => room.roomId), expected);
        client.end();
      } finally {
        for (const room of rooms) room.stop();
      }
    });
  }
});

test('a connection that never logs in is dropped after the pre-login timeout', async () => {
  await withUserd({}, async (userd) => {
    userd.userServer.preLoginTimeoutMs = 50;
    const client = await ProtocolClient.connect(userd.userServer.port);
    await waitUntil(() => client.closed);
    client.destroy();
  });
});
