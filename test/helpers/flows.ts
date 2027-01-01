/**
 * Full protocol sequences (login handshake, room join) built on ProtocolClient - see
 * and for the exact packet sequences these
 * implement.
 */

import { ProtocolClient } from './protocolClient';
import { encryptPassword } from '../../src/auth/password';
import {
  GUEST_ACCOUNT_NAME,
  METASERVER_PACKET_VERSION,
  MINIMUM_PATCH_VERSION_REQUIRED,
  MYTH_METASERVER_PLAYER_DATA_HEADER_SIZE,
} from '../../src/protocol/constants';
import {
  decodePasswordChallengeData,
  decodeMessageOfTheDayData,
  decodeRoomListData,
  decodeServerMessageData,
  decodeUserSuccessfulLoginData,
  encodeLoginData,
  encodePasswordResponseData,
  encodeVersionControlData,
} from '../../src/protocol/packets';
import {
  decodeGameListData,
  decodeRoomLoginSuccessfulData,
  encodeCreateGameData,
  encodeGameDescription,
  encodeGamePlayerListData,
  encodePlayerInfoQueryData,
  encodeRoomLoginData,
} from '../../src/protocol/roomProtocol';
import { PacketType } from '../../src/types';
import type { RoomInfo, ServerMessageData } from '../../src/types';
import type { TestUserd } from './testHarness';

export interface LoginOptions {
  username: string;
  password?: string;
  application?: string;
  countryCode?: number;
  /** login_data.flags - e.g. LOGIN_RESET_PLAYER_DATA_FLAG for the "update server appearance"
   * checkbox. Defaults to 0 (unset). */
  flags?: number;
  /** version_control_packet.applicationVersion - defaults to 1. */
  applicationVersion?: number;
  /** login_data.player_data - the client's appearance/identity blob (see
   * protocol/roomProtocol.ts's encodeMythPlayerAppearance). Defaults to empty. */
  playerData?: Buffer;
  /** Address to connect from/to - defaults to 127.0.0.1. `::1` exercises an IPv6 peer. */
  host?: string;
  /** login_data.max_authentication - defaults to 2 (MD5), 0 for guests. 0 makes the server
   * challenge with the plaintext scheme. */
  maxAuthentication?: number;
}

export interface LoginResult {
  client: ProtocolClient;
  userId: number;
  order: number;
  token: Buffer;
  rooms: RoomInfo[];
}

/** Runs the full login handshake and returns once the room list has arrived. Throws (with
 * the server's message) if the server rejects the login instead. */
export async function login(port: number, options: LoginOptions): Promise<LoginResult> {
  const client = await ProtocolClient.connect(port, options.host);
  const isGuest = options.username.toLowerCase() === GUEST_ACCOUNT_NAME;

  const playerData = options.playerData ?? Buffer.alloc(0);
  client.send(
    PacketType.Login,
    encodeLoginData({
      metaserverVersion: METASERVER_PACKET_VERSION,
      platformType: 0,
      flags: options.flags ?? 0,
      userId: 0,
      maxAuthentication: options.maxAuthentication ?? (isGuest ? 0 : 2),
      playerDataSize: playerData.length,
      application: options.application ?? 'MYTH2',
      buildDate: 'Jan  1 2026',
      buildTime: '00:00:00',
      username: options.username,
      playerData,
      countryCode: options.countryCode ?? 0,
    }),
  );

  let packet = await client.waitFor([PacketType.PasswordChallenge, PacketType.SendVersions, PacketType.ServerMessage]);
  if (packet.type === PacketType.ServerMessage) throw new LoginRejected(decodeServerMessageData(packet.body));

  if (packet.type === PacketType.PasswordChallenge) {
    const challenge = decodePasswordChallengeData(packet.body);
    const encryptedPassword = encryptPassword(options.password ?? '', challenge.salt, challenge.authenticationType);
    client.send(PacketType.PasswordResponse, encodePasswordResponseData({ encryptedPassword }));
    packet = await client.waitFor([PacketType.SendVersions, PacketType.ServerMessage]);
    if (packet.type === PacketType.ServerMessage) throw new LoginRejected(decodeServerMessageData(packet.body));
  }

  client.send(
    PacketType.VersionControl,
    encodeVersionControlData({
      platformType: 0,
      applicationVersion: options.applicationVersion ?? 1,
      patchNumber: MINIMUM_PATCH_VERSION_REQUIRED,
      bnupdateVersion: 0,
    }),
  );

  const successPacket = await client.waitFor([PacketType.UserSuccessfulLogin, PacketType.ServerMessage]);
  if (successPacket.type === PacketType.ServerMessage) throw new LoginRejected(decodeServerMessageData(successPacket.body));
  const { userId, order, token } = decodeUserSuccessfulLoginData(successPacket.body);

  const roomListPacket = await client.waitFor(PacketType.RoomList);
  const rooms = decodeRoomListData(roomListPacket.body);

  return { client, userId, order, token, rooms };
}

/** Thrown by login() when the server responds with a _server_message_packet instead of
 * proceeding - e.g. bad password, banned account, unknown application. */
export class LoginRejected extends Error {
  readonly code: number;

  constructor(message: ServerMessageData) {
    super(message.message);
    this.code = message.code;
  }
}

/** How roomWelcome() starts. */
export const WELCOME_PREFIX = 'Welcome to ';

export interface JoinRoomResult {
  client: ProtocolClient;
  playerId: number;
  maximumPlayers: number;
}

/** A minimal but real-shaped _set_player_data_packet body: the fixed 38-byte
 * myth_metaserver_player_data header (contents don't matter to the server, it's opaque)
 * followed by a NUL-terminated screen name and protocol/roomProtocol.ts's extractScreenName. */
export function buildTestPlayerData(screenName: string): Buffer {
  return Buffer.concat([Buffer.alloc(MYTH_METASERVER_PLAYER_DATA_HEADER_SIZE), Buffer.from(screenName + '\0', 'ascii')]);
}

/** Room login, immediately followed by _set_player_data_packet - exactly what a real client
 * does, and what this port's player-list sync is gated on
 * (RoomServer.handleSetPlayerData). Drains the batched player_list_packet the server sends
 * the caller about themselves before returning, so it doesn't linger in the connection's
 * packet queue and get mistaken later for a notification about someone else. */
export async function joinRoom(port: number, token: Buffer, name: string, host?: string): Promise<JoinRoomResult> {
  const client = await ProtocolClient.connect(port, host);
  client.send(PacketType.RoomLogin, encodeRoomLoginData({ token, name }));
  const packet = await client.waitFor([PacketType.RoomLoginSuccessful, PacketType.ServerMessage]);
  if (packet.type === PacketType.ServerMessage) throw new LoginRejected(decodeServerMessageData(packet.body));
  const { playerId, maximumPlayers } = decodeRoomLoginSuccessfulData(packet.body);

  client.send(PacketType.SetPlayerData, buildTestPlayerData(name));
  await client.waitFor(PacketType.PlayerList); // the batched roster sent to ourselves
  await client.waitFor(PacketType.SetPlayerDataFromMetaserver);
  // The "Welcome to <room>." notice (rooms/roomNames.ts roomWelcome) arrived before the roster, in every
  // named room; dropped so the tests that wait for the first MOTD-type notice see the one they mean.
  client.discardQueued(PacketType.MessageOfTheDay, (packet) => decodeMessageOfTheDayData(packet.body).startsWith(WELCOME_PREFIX));

  return { client, playerId, maximumPlayers };
}

/** Every room -> userd packet travels over the room's single, ordered room-link socket, so a
 * PlayerInfoQuery round trip proves userd has already processed anything this room sent it
 * before - the way to assert "no score was forwarded" without a sleep. */
export async function roomLinkBarrier(player: JoinRoomResult): Promise<void> {
  player.client.send(PacketType.PlayerInfoQuery, encodePlayerInfoQueryData({ requestedPlayerId: player.playerId }));
  await player.client.waitFor(PacketType.PlayerInfo);
}

/** Creates an account, logs it in to userd and joins it to the room on `roomPort`. */
export async function joinAs(userd: TestUserd, roomPort: number, name: string): Promise<JoinRoomResult & { userdClient: ProtocolClient }> {
  userd.db.players.create(name, 'pw');
  const { token, client: userdClient } = await login(userd.userServer.port, { username: name, password: 'pw' });
  const joined = await joinRoom(roomPort, token, name);
  return { ...joined, userdClient };
}

/** A real-shaped game description that keeps the ranked-room rules (rooms/rankedRules.ts): an hour, no forbidden flags. */
export const RANKED_OK_GAME_DATA = encodeGameDescription({ gameType: 0, scoring: 0, optionFlags: 0, gameName: 'test game', mapName: 'test map' });

/** Host creates a game and sets its roster; resolves with the new game's id once the room
 * has applied the roster. The roster update broadcasts nothing (G13), so a room-link round
 * trip after it is the barrier. */
export async function hostGame(host: JoinRoomResult, rosterIds: number[], order = 0, gameData = RANKED_OK_GAME_DATA): Promise<number> {
  host.client.send(PacketType.CreateGame, encodeCreateGameData({ port: 6500, order, gameData }));
  const [added] = decodeGameListData((await host.client.waitFor(PacketType.GameList)).body);
  const gameId = added!.game.gameId;
  host.client.send(PacketType.GamePlayerList, encodeGamePlayerListData({ gameId, playerIds: rosterIds }));
  await roomLinkBarrier(host);
  return gameId;
}
