/**
 * Login fields the original saves to the player record (porting-status.md G35):
 * handle_login_packet stores login->country_code and resets aux_data.game_type_flags to the
 * login's application type (users_new/main.c:1113, :1143-1145), and struct rgb_color's
 * `flags` word round-trips with the colors (set_myth_user_data/make_packed_player_data,
 * users.c:1248, :1422, and the player-info replies, which copy the whole struct).
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { startTestRoom, withUserd } from '../helpers/testHarness';
import { joinRoom, login, LoginRejected } from '../helpers/flows';
import { APPLICATION_TYPE_BY_NAME, LOGIN_RESET_PLAYER_DATA_FLAG, MYTH_METASERVER_PLAYER_DATA_HEADER_SIZE } from '../../src/protocol/constants';
import { decodePlayerInfoData, decodeSetPlayerDataFromMetaserverData, encodePlayerInfoQueryData } from '../../src/protocol/roomProtocol';
import { PacketType } from '../../src/types';

/** A client-built myth_metaserver_player_data blob, laid out by hand at the C offsets. */
function appearanceBlob(primaryFlags: number, secondaryFlags: number): Buffer {
  const header = Buffer.alloc(MYTH_METASERVER_PLAYER_DATA_HEADER_SIZE);
  header.writeUInt8(3, 0); // icon
  header.writeUInt16BE(0x1000, 4);
  header.writeUInt16BE(0x2000, 6);
  header.writeUInt16BE(0x3000, 8);
  header.writeUInt16BE(primaryFlags, 10);
  header.writeUInt16BE(0x4000, 12);
  header.writeUInt16BE(0x5000, 14);
  header.writeUInt16BE(0x6000, 16);
  header.writeUInt16BE(secondaryFlags, 18);
  header.writeUInt16BE(1140, 22); // build_version
  return Buffer.concat([header, Buffer.from('Flagged\0Team\0', 'latin1')]);
}

test('a real login saves the country code and sets game_type_flags to the application type', async () => {
  await withUserd({}, async (userd) => {
    userd.db.players.create('alice', 'pw');
    const { client } = await login(userd.userServer.port, { username: 'alice', password: 'pw', application: 'MYTH3', countryCode: 44 });
    const record = userd.db.players.findByLogin('alice')!;
    assert.equal(record.countryCode, 44);
    assert.equal(record.gameTypeFlags, APPLICATION_TYPE_BY_NAME.MYTH3);
    client.end();
  });
});

test('a login reporting country 0 keeps a stored country (web admin override) and the room list filters on it; a non-zero login code still replaces it', async () => {
  await withUserd({ roomsList: ['MYTH2 0 0 0 -1 99 0', 'MYTH2 31 0 6 -1 99 0'].join('\n') }, async (userd) => {
    const alice = userd.db.players.create('alice', 'pw');
    alice.countryCode = 6;
    userd.db.players.update(alice);

    // The room list is built from live rooms, so register the two as a connected room would.
    for (const entry of userd.db.roomsList) userd.db.liveRooms.set(entry.roomId, { entry, host: 0x7f000001, port: 6000 + entry.roomId, playerCount: 0, gameCount: 0 });

    let result = await login(userd.userServer.port, { username: 'alice', password: 'pw', countryCode: 0 });
    assert.equal(userd.db.players.findByLogin('alice')!.countryCode, 6);
    assert.deepEqual(result.rooms.map((room) => room.roomId).sort((a, b) => a - b), [0, 31]);
    result.client.end();

    userd.db.players.create('bob', 'pw');
    result = await login(userd.userServer.port, { username: 'bob', password: 'pw', countryCode: 0 });
    assert.deepEqual(result.rooms.map((room) => room.roomId), [0]);
    result.client.end();

    result = await login(userd.userServer.port, { username: 'alice', password: 'pw', countryCode: 3 });
    assert.equal(userd.db.players.findByLogin('alice')!.countryCode, 3);
    assert.deepEqual(result.rooms.map((room) => room.roomId), [0]);
    result.client.end();
  });
});

test('a still-banned login saves nothing', async () => {
  await withUserd({}, async (userd) => {
    const record = userd.db.players.create('alice', 'pw');
    record.isBanned = true;
    record.bannedTime = Math.floor(Date.now() / 1000);
    record.banDuration = 3600;
    userd.db.players.update(record);
    await assert.rejects(login(userd.userServer.port, { username: 'alice', password: 'pw', countryCode: 44 }), LoginRejected);
    assert.equal(userd.db.players.findByLogin('alice')!.countryCode, 0);
  });
});

test('rgb_color flags are stored with the appearance and echoed back at login and in player info', async () => {
  await withUserd({}, async (userd) => {
    userd.db.players.create('alice', 'pw');
    const uploaded = appearanceBlob(0xabcd, 0x0102);
    const { client, token } = await login(userd.userServer.port, { username: 'alice', password: 'pw', flags: LOGIN_RESET_PLAYER_DATA_FLAG, playerData: uploaded });
    const echoed = decodeSetPlayerDataFromMetaserverData((await client.waitFor(PacketType.SetPlayerDataFromMetaserver)).body).playerData;
    assert.equal(echoed.readUInt16BE(10), 0xabcd);
    assert.equal(echoed.readUInt16BE(18), 0x0102);

    const record = userd.db.players.findByLogin('alice')!;
    assert.equal(record.primaryColor.flags, 0xabcd);
    assert.equal(record.secondaryColor.flags, 0x0102);

    const room = await startTestRoom(userd, 0);
    try {
      const alice = await joinRoom(room.playerPort, token, 'alice');
      alice.client.send(PacketType.PlayerInfoQuery, encodePlayerInfoQueryData({ requestedPlayerId: alice.playerId }));
      const info = decodePlayerInfoData((await alice.client.waitFor(PacketType.PlayerInfo)).body);
      assert.deepEqual(info.primaryColor, { red: 0x1000, green: 0x2000, blue: 0x3000, flags: 0xabcd });
      assert.deepEqual(info.secondaryColor, { red: 0x4000, green: 0x5000, blue: 0x6000, flags: 0x0102 });
      alice.client.end();
    } finally {
      room.stop();
    }
    client.end();
  });
});
