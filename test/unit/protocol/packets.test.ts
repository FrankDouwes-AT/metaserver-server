/**
 * Ported struct layouts from common/metaserver_packets.h
 * Several assertions here pin down exact byte sizes researched from the original C structs,
 * so a future change that accidentally drops/reorders a field fails loudly.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { HEADER_SIZE, LOGIN_APPLICATION_IS_DEMO_FLAG, LOGIN_RESET_PLAYER_DATA_FLAG, PACKET_IDENTIFIER, ROOM_INFO_FILMS_FLAGS } from '../../../src/protocol/constants';
import {
  buildPacket,
  decodeHeader,
  decodeLoginData,
  decodePasswordChallengeData,
  decodePasswordResponseData,
  decodeRoomListData,
  decodeServerMessageData,
  decodeUserSuccessfulLoginData,
  decodeVersionControlData,
  decodeYouJustGotBlammedSuckaData,
  encodeHeader,
  encodeLoginData,
  encodePasswordChallengeData,
  encodePasswordResponseData,
  encodeRoomListData,
  encodeServerMessageData,
  encodeUserSuccessfulLoginData,
  encodeVersionControlData,
  encodeYouJustGotBlammedSuckaData,
} from '../../../src/protocol/packets';
import { EncryptionType, PacketType, RoomType, ServerMessageCode } from '../../../src/types';
import type { LoginData, RoomInfo } from '../../../src/types';

test('header: identifier, type, and length (header-inclusive) round trip', () => {
  const header = decodeHeader(encodeHeader(PacketType.Login, 100));
  assert.equal(header.identifier, PACKET_IDENTIFIER);
  assert.equal(header.type, PacketType.Login);
  assert.equal(header.length, HEADER_SIZE + 100);
});

test('buildPacket: total length is HEADER_SIZE + body length, with no body defaulting to a header-only packet', () => {
  const empty = buildPacket(PacketType.SendVersions);
  assert.equal(empty.length, HEADER_SIZE);
  assert.equal(decodeHeader(empty).length, HEADER_SIZE);

  const withBody = buildPacket(PacketType.Keepalive, Buffer.from('abc'));
  assert.equal(withBody.length, HEADER_SIZE + 3);
});

test('login_data: body is exactly 276 bytes (packet is 284) - matches the original struct size exactly', () => {
  const data: LoginData = {
    metaserverVersion: 1,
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
    countryCode: 31,
  };
  const body = encodeLoginData(data);
  assert.equal(body.length, 276);

  const decoded = decodeLoginData(body);
  assert.equal(decoded.application, 'MYTH2');
  assert.equal(decoded.username, 'alice');
  assert.equal(decoded.countryCode, 31);
  assert.equal(decoded.maxAuthentication, 2);

  // Both flag bits (reset player data, demo) survive.
  const both = LOGIN_RESET_PLAYER_DATA_FLAG | LOGIN_APPLICATION_IS_DEMO_FLAG;
  assert.equal(decodeLoginData(encodeLoginData({ ...data, flags: both })).flags, both);
  assert.equal(decoded.playerData.length, 128); // MAXIMUM_METASERVER_PLAYER_DATA_SIZE, always full-size on the wire
});

test('version_control_packet: 16-byte body round trip', () => {
  const body = encodeVersionControlData({ platformType: 1, applicationVersion: 2, patchNumber: 3, bnupdateVersion: 4 });
  assert.equal(body.length, 16);
  assert.deepEqual(decodeVersionControlData(body), { platformType: 1, applicationVersion: 2, patchNumber: 3, bnupdateVersion: 4 });
});

test('password_challenge_packet: authenticationType + 16-byte salt (18-byte body)', () => {
  const salt = Buffer.from('0123456789abcdef', 'ascii');
  const body = encodePasswordChallengeData({ authenticationType: EncryptionType.Md5, salt });
  assert.equal(body.length, 18);
  const decoded = decodePasswordChallengeData(body);
  assert.equal(decoded.authenticationType, EncryptionType.Md5);
  assert.deepEqual(decoded.salt, salt);
});

test('password_response_packet: body IS the raw encrypted password, no wrapper struct', () => {
  const encryptedPassword = Buffer.from('deadbeef', 'hex');
  const body = encodePasswordResponseData({ encryptedPassword });
  assert.deepEqual(body, encryptedPassword);
  assert.deepEqual(decodePasswordResponseData(body).encryptedPassword, encryptedPassword);
});

test('user_successful_login_packet: 40-byte body (userId, order, unused duplicate, 32-byte token)', () => {
  const token = Buffer.alloc(32, 7);
  const body = encodeUserSuccessfulLoginData({ userId: 123, order: -1, token });
  assert.equal(body.length, 40);
  const decoded = decodeUserSuccessfulLoginData(body);
  assert.equal(decoded.userId, 123);
  assert.equal(decoded.order, -1);
  assert.deepEqual(decoded.token, token);
});

test('server_message_packet: known code round-trips its exact message text', () => {
  const body = encodeServerMessageData(ServerMessageCode.LoginFailedBadUserOrPassword);
  const decoded = decodeServerMessageData(body);
  assert.equal(decoded.code, ServerMessageCode.LoginFailedBadUserOrPassword);
  assert.equal(decoded.message, 'Login failed (Bad user or Password).');
});

test('room_list_packet: entry count is derived from body length, no count field or terminator', () => {
  const rooms: RoomInfo[] = [
    { roomId: 0, playerCount: 5, host: 0x7f000001, port: 6335, gameCount: 1, roomType: RoomType.Unranked, films: true },
    { roomId: 1, playerCount: 0, host: 0x7f000001, port: 6336, gameCount: 0, roomType: RoomType.Tournament, films: false },
  ];
  const body = encodeRoomListData(rooms);
  const decoded = decodeRoomListData(body);
  assert.deepEqual(decoded, rooms);
});

test('room_list_packet: entries are 24 bytes each, matching the original struct room_info (regression - a real Myth client derives entry count from body.length / sizeof(room_info) and misreads a shorter encoding as garbage or zero rooms)', () => {
  const rooms: RoomInfo[] = [{ roomId: 0, playerCount: 0, host: 0, port: 0, gameCount: 0, roomType: RoomType.Unranked, films: false }];
  assert.equal(encodeRoomListData(rooms).length, 24);
});

test('room_list_packet: an empty room list is a zero-length body that decodes to an empty array', () => {
  assert.equal(encodeRoomListData([]).length, 0);
  assert.deepEqual(decodeRoomListData(Buffer.alloc(0)), []);
});

test('room_list_packet: port field survives values above the signed int16 range (regression - see RoomInfo.port)', () => {
  const rooms: RoomInfo[] = [{ roomId: 0, playerCount: 0, host: 0, port: 54321, gameCount: 0, roomType: RoomType.Unranked, films: false }];
  assert.equal(decodeRoomListData(encodeRoomListData(rooms))[0]!.port, 54321);
});

test('room_list_packet: host survives addresses at or above 128.0.0.0 (regression - ipv4ToInt() is unsigned, so these overflowed a signed int32 write)', () => {
  const rooms: RoomInfo[] = [{ roomId: 0, playerCount: 0, host: 0xc0a8010a, port: 6335, gameCount: 0, roomType: RoomType.Unranked, films: false }]; // 192.168.1.10
  const body = encodeRoomListData(rooms);
  assert.equal(body.readUInt32BE(4), 0xc0a8010a); // same wire bytes a signed encoding would have produced, just no longer throws
  assert.deepEqual(decodeRoomListData(body), rooms);
});

test('you_just_got_blammed_sucka_packet: the reason is a NUL-terminated string, empty included', () => {
  const body = encodeYouJustGotBlammedSuckaData(' spamming');
  assert.equal(body.length, ' spamming'.length + 1);
  assert.equal(body[body.length - 1], 0);
  assert.equal(decodeYouJustGotBlammedSuckaData(body), ' spamming');
  assert.deepEqual(encodeYouJustGotBlammedSuckaData(''), Buffer.from([0]));
  assert.equal(decodeYouJustGotBlammedSuckaData(Buffer.from([0])), '');
});

test('room_list_packet: a Films room carries ROOM_INFO_FILMS_FLAGS (3) in the first unused short, and only that', () => {
  const rooms: RoomInfo[] = [
    { roomId: 0, playerCount: 0, host: 0x7f000001, port: 6335, gameCount: 0, roomType: RoomType.Unranked, films: true },
    { roomId: 1, playerCount: 0, host: 0x7f000001, port: 6336, gameCount: 0, roomType: RoomType.Unranked, films: false },
  ];
  const body = encodeRoomListData(rooms);
  assert.deepEqual([0, 1, 2, 3, 4].map((i) => body.readUInt16BE(14 + i * 2)), [ROOM_INFO_FILMS_FLAGS, 0, 0, 0, 0]);
  assert.deepEqual([0, 1, 2, 3, 4].map((i) => body.readUInt16BE(24 + 14 + i * 2)), [0, 0, 0, 0, 0]);
  assert.deepEqual(decodeRoomListData(body), rooms);
  // Either bit alone isn't a Films room - a real client shows no icon for 1 or 2.
  for (const value of [1, 2]) {
    body.writeUInt16BE(value, 14);
    assert.equal(decodeRoomListData(body)[0]!.films, false);
  }
});
