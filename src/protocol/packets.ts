/**
 * Encode/decode functions for the packet header and the handful of packet bodies needed
 * for the guest login handshake, ported from struct definitions in
 * the original server/spaghetti/common/metaserver_packets.h and the build_*_packet() helpers
 * in metaserver_packets.c.
 *
 * Types live in src/types/; this file only holds encode/decode functions.
 */

import { PacketReader, PacketWriter } from './binary';
import {
  HEADER_SIZE,
  MAXIMUM_HANDOFF_TOKEN_SIZE,
  MAXIMUM_METASERVER_APPLICATION_NAME,
  MAXIMUM_METASERVER_BUILD_DATE,
  MAXIMUM_METASERVER_BUILD_TIME,
  MAXIMUM_METASERVER_PLAYER_DATA_SIZE,
  MAXIMUM_METASERVER_USERNAME,
  PACKET_IDENTIFIER,
  ROOM_INFO_FILMS_FLAGS,
  SERVER_MESSAGES,
} from './constants';
import { MAXIMUM_SALT_SIZE } from '../auth/constants';
import {
  RoomType,
  type LoginData,
  type PacketHeader,
  type PacketType,
  type PasswordChallengeData,
  type PasswordResponseData,
  type RoomInfo,
  type ServerMessageData,
  type UserSuccessfulLoginData,
  type VersionControlData,
} from '../types';

export function encodeHeader(type: PacketType, bodyLength: number): Buffer {
  return new PacketWriter()
    .writeUInt16(PACKET_IDENTIFIER)
    .writeInt16(type)
    .writeInt32(HEADER_SIZE + bodyLength)
    .toBuffer();
}

export function decodeHeader(buffer: Buffer): PacketHeader {
  const r = new PacketReader(buffer);
  return { identifier: r.readUInt16(), type: r.readInt16(), length: r.readInt32() };
}

/** Assembles a full wire packet (header + body) ready to write to a socket. */
export function buildPacket(type: PacketType, body: Buffer = Buffer.alloc(0)): Buffer {
  return Buffer.concat([encodeHeader(type, body.length), body]);
}

// ---------------------------------------------------------------------------------------
// login_data (client -> server, packet type _login_packet)
// ---------------------------------------------------------------------------------------

export function encodeLoginData(data: LoginData): Buffer {
  const playerData = Buffer.alloc(MAXIMUM_METASERVER_PLAYER_DATA_SIZE);
  data.playerData.copy(playerData);

  return new PacketWriter()
    .writeInt16(data.metaserverVersion)
    .writeInt16(data.platformType)
    .writeInt32(data.flags)
    .writeInt32(data.userId)
    .writeInt16(data.maxAuthentication)
    .writeInt16(data.playerDataSize)
    .writeFixedString(data.application, MAXIMUM_METASERVER_APPLICATION_NAME + 1)
    .writeFixedString(data.buildDate, MAXIMUM_METASERVER_BUILD_DATE + 1)
    .writeFixedString(data.buildTime, MAXIMUM_METASERVER_BUILD_TIME + 1)
    .writeFixedString(data.username, MAXIMUM_METASERVER_USERNAME + 1)
    .writeBytes(playerData)
    .writeInt16(data.countryCode)
    .writeInt16(0) // padding, unused
    .toBuffer();
}

export function decodeLoginData(body: Buffer): LoginData {
  const r = new PacketReader(body);
  return {
    metaserverVersion: r.readInt16(),
    platformType: r.readInt16(),
    flags: r.readInt32(),
    userId: r.readInt32(),
    maxAuthentication: r.readInt16(),
    playerDataSize: r.readInt16(),
    application: r.readFixedString(MAXIMUM_METASERVER_APPLICATION_NAME + 1),
    buildDate: r.readFixedString(MAXIMUM_METASERVER_BUILD_DATE + 1),
    buildTime: r.readFixedString(MAXIMUM_METASERVER_BUILD_TIME + 1),
    username: r.readFixedString(MAXIMUM_METASERVER_USERNAME + 1),
    playerData: r.readBytes(MAXIMUM_METASERVER_PLAYER_DATA_SIZE),
    countryCode: r.readInt16(),
  };
}

// ---------------------------------------------------------------------------------------
// version_control_packet (client -> server)
// ---------------------------------------------------------------------------------------

export function encodeVersionControlData(data: VersionControlData): Buffer {
  return new PacketWriter()
    .writeInt32(data.platformType)
    .writeInt32(data.applicationVersion)
    .writeInt32(data.patchNumber)
    .writeInt32(data.bnupdateVersion)
    .toBuffer();
}

export function decodeVersionControlData(body: Buffer): VersionControlData {
  const r = new PacketReader(body);
  return {
    platformType: r.readInt32(),
    applicationVersion: r.readInt32(),
    patchNumber: r.readInt32(),
    bnupdateVersion: r.readInt32(),
  };
}

// ---------------------------------------------------------------------------------------
// user_successful_login_packet (server -> client)
// ---------------------------------------------------------------------------------------

export function encodeUserSuccessfulLoginData(data: UserSuccessfulLoginData): Buffer {
  const token = Buffer.alloc(MAXIMUM_HANDOFF_TOKEN_SIZE);
  data.token.copy(token);

  return new PacketWriter()
    .writeInt32(data.userId)
    .writeInt16(data.order)
    .writeInt16(data.order) // unused, mirrors the original layout
    .writeBytes(token)
    .toBuffer();
}

export function decodeUserSuccessfulLoginData(body: Buffer): UserSuccessfulLoginData {
  const r = new PacketReader(body);
  const userId = r.readInt32();
  const order = r.readInt16();
  r.readInt16(); // unused
  const token = r.readBytes(MAXIMUM_HANDOFF_TOKEN_SIZE);
  return { userId, order, token };
}

// ---------------------------------------------------------------------------------------
// server_message_packet (server -> client)
// ---------------------------------------------------------------------------------------

export function encodeServerMessageData(code: number): Buffer {
  const message = SERVER_MESSAGES[code] ?? '';
  return new PacketWriter()
    .writeInt32(code)
    .writeBytes(Buffer.from(message + '\0', 'ascii'))
    .toBuffer();
}

export function decodeServerMessageData(body: Buffer): ServerMessageData {
  const r = new PacketReader(body);
  const code = r.readInt32();
  const message = r.readCString();
  return { code, message };
}

// ---------------------------------------------------------------------------------------
// password_challenge_packet (server -> client) / password_response_packet (client -> server)
// ---------------------------------------------------------------------------------------

export function encodePasswordChallengeData(data: PasswordChallengeData): Buffer {
  const salt = Buffer.alloc(MAXIMUM_SALT_SIZE);
  data.salt.copy(salt);
  return new PacketWriter().writeInt16(data.authenticationType).writeBytes(salt).toBuffer();
}

export function decodePasswordChallengeData(body: Buffer): PasswordChallengeData {
  const r = new PacketReader(body);
  const authenticationType = r.readInt16();
  const salt = r.readBytes(MAXIMUM_SALT_SIZE);
  return { authenticationType, salt };
}

/** password_response_packet has no fixed struct - its body IS the encrypted password bytes,
 * length depending on the challenge's authenticationType (see auth/password.ts). */
export function encodePasswordResponseData(data: PasswordResponseData): Buffer {
  return data.encryptedPassword;
}

export function decodePasswordResponseData(body: Buffer): PasswordResponseData {
  return { encryptedPassword: body };
}

// ---------------------------------------------------------------------------------------
// message_of_the_day_packet (server -> client)
// ---------------------------------------------------------------------------------------

export function encodeMessageOfTheDayData(motd: string): Buffer {
  return new PacketWriter().writeCString(motd).toBuffer();
}

export function decodeMessageOfTheDayData(body: Buffer): string {
  return new PacketReader(body).readCString();
}

// ---------------------------------------------------------------------------------------
// you_just_got_blammed_sucka_packet (server -> client): the kick reason, as a NUL-terminated
// string (build_you_just_got_blammed_sucka_packet, common/metaserver_packets.c:374-380).
// ---------------------------------------------------------------------------------------

export function encodeYouJustGotBlammedSuckaData(reason: string): Buffer {
  return new PacketWriter().writeCString(reason).toBuffer();
}

export function decodeYouJustGotBlammedSuckaData(body: Buffer): string {
  return new PacketReader(body).readCString();
}

// ---------------------------------------------------------------------------------------
// room_list_packet (server -> client)
//
// Matches the original's 24-byte struct room_info (6 live fields + 5 unused padding shorts)
// so a real Myth client's `body.length / sizeof(room_info)` entry count comes out right -
//. Entry count is derived from body length either way, exactly
// like the original (no explicit count field, no terminator).
// ---------------------------------------------------------------------------------------

const ROOM_INFO_ENTRY_SIZE = 24; // roomId(2) + playerCount(2) + host(4) + port(2) + gameCount(2) + roomType(2) + padding(10)
const ROOM_INFO_PADDING_SIZE = 10; // 5 "unused" shorts in the original struct; the first carries ROOM_INFO_FILMS_FLAGS

/** room_info's first unused short is ROOM_INFO_FILMS_FLAGS for a Films room;
 * the other four stay 0. */
export function encodeRoomListData(rooms: RoomInfo[]): Buffer {
  const w = new PacketWriter();
  for (const room of rooms) {
    w.writeInt16(room.roomId)
      .writeInt16(room.playerCount)
      .writeUInt32(room.host) // ipv4ToInt's range is unsigned - 128.0.0.0 and up overflow an int32
      .writeUInt16(room.port) // ports are unsigned 0-65535, not signed -
      .writeInt16(room.gameCount)
      .writeInt16(room.roomType)
      .writeUInt16(room.films ? ROOM_INFO_FILMS_FLAGS : 0)
      .writePadding(ROOM_INFO_PADDING_SIZE - 2);
  }
  return w.toBuffer();
}

export function decodeRoomListData(body: Buffer): RoomInfo[] {
  const count = Math.floor(body.length / ROOM_INFO_ENTRY_SIZE);
  const r = new PacketReader(body);
  const rooms: RoomInfo[] = [];
  for (let i = 0; i < count; i++) {
    rooms.push({
      roomId: r.readInt16(),
      playerCount: r.readInt16(),
      host: r.readUInt32(),
      port: r.readUInt16(),
      gameCount: r.readInt16(),
      roomType: r.readInt16() as RoomType,
      films: (r.readUInt16() & ROOM_INFO_FILMS_FLAGS) === ROOM_INFO_FILMS_FLAGS,
    });
    r.skip(ROOM_INFO_PADDING_SIZE - 2);
  }
  return rooms;
}
