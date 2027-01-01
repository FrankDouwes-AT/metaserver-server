// ---------------------------------------------------------------------------------------
// Packet header (protocol/packets.ts)
// ---------------------------------------------------------------------------------------

export interface PacketHeader {
  identifier: number;
  type: number;
  /** Total packet length in bytes, header included. */
  length: number;
}

/** A framed-but-undecoded packet, as produced by net/packetFramer.ts (8-byte packet_header)
 * or net/shortHeaderFramer.ts (4-byte room_packet_header: room-link, web-admin, game-search). */
export interface RawPacket {
  type: number;
  body: Buffer;
}

// ---------------------------------------------------------------------------------------
// login_data (client -> server, packet type _login_packet)
// ---------------------------------------------------------------------------------------

export interface LoginData {
  metaserverVersion: number;
  platformType: number;
  flags: number;
  userId: number;
  maxAuthentication: number;
  playerDataSize: number;
  application: string;
  buildDate: string;
  buildTime: string;
  username: string;
  playerData: Buffer;
  countryCode: number;
}

// ---------------------------------------------------------------------------------------
// version_control_packet (client -> server)
// ---------------------------------------------------------------------------------------

export interface VersionControlData {
  platformType: number;
  applicationVersion: number;
  patchNumber: number;
  bnupdateVersion: number;
}

// ---------------------------------------------------------------------------------------
// user_successful_login_packet (server -> client)
// ---------------------------------------------------------------------------------------

export interface UserSuccessfulLoginData {
  userId: number;
  order: number;
  token: Buffer;
}

// ---------------------------------------------------------------------------------------
// server_message_packet (server -> client)
// ---------------------------------------------------------------------------------------

export interface ServerMessageData {
  code: number;
  message: string;
}

// ---------------------------------------------------------------------------------------
// Packet type ids, split into the three ranges the original protocol defines:
//   0..99    sent by the server
//   100..199 sent by the client
//   200..    sent by either side
// Only a subset of handlers exist yet (see server/UserServer.ts); the rest of the enum is
// kept here so future work has the right numeric ids to build against.
// ---------------------------------------------------------------------------------------

export enum PacketType {
  // ---- server -> client ----
  RoomList = 0,
  PlayerList,
  GameList,
  ServerMessage,
  Url,
  DataChunk,
  PasswordChallenge,
  UserSuccessfulLogin,
  SetPlayerDataFromMetaserver,
  RoomLoginSuccessful,
  MessageOfTheDay,
  Patch,
  SendVersions,
  GameListPref,
  PlayerSearchList,
  BuddyList,
  OrderList,
  PlayerInfo,
  UpdateInfo,
  UpdatePlayerBuddyList,
  UpdateOrderMemberList,
  YouJustGotBlammedSucka,

  // ---- client -> server ----
  Login = 100,
  RoomLogin,
  Logout,
  SetPlayerData,
  CreateGame,
  RemoveGame,
  ChangeRoom,
  SetPlayerMode,
  DataChunkReply,
  PasswordResponse,
  RequestFullUpdate,
  GamePlayerList,
  GameScore,
  ResetGame,
  StartGame,
  VersionControl,
  GameSearchQuery,
  PlayerSearchQuery,
  BuddyQuery,
  OrderQuery,
  UpdateBuddy,
  PlayerInfoQuery,
  UpdatePlayerInformation,
  /** 123: not in the original - sent by Myth II 1.8.x clients (host and joiners) right after the
   * host's _start_game_packet: the game's roster with each player's team. Seen on the wire,
   * */
  GamePlayerTeamList,

  // ---- either direction ----
  RoomBroadcast = 200,
  DirectedData,
  Keepalive,
  SessionKey,
  /** 204-206: not in the original - Myth II 1.8.x's film streaming, sent by a game's host in a room
   * whose room_info carries ROOM_INFO_FILMS_FLAGS. 204: a chunk of the
   * film header, right after the start. */
  FilmHeader,
  /** 205: one film command (or several, each self-delimiting by its length field), sent as
   * the game runs. */
  FilmCommand,
  /** 206: the end of the film - a long, the film's length in game ticks. */
  FilmEnd,
}

// enum from common/metaserver_codes.h
export enum ServerMessageCode {
  SyntaxError = 0,
  LoginFailedGamesNotAllowed,
  LoginFailedInvalidVersion,
  LoginFailedBadUserOrPassword,
  UserNotLoggedIn,
  BadMetaserverVersion,
  UserAlreadyLoggedIn,
  UnknownGameType,
  LoginSuccessful,
  LogoutSuccessful,
  PlayerNotInRoom,
  GameAlreadyExists,
  AccountAlreadyLoggedIn,
  RoomFull,
  MetaserverAccountLocked,
  MetaserverNotSupported,
  // Not in common/metaserver_codes.h: client-only codes from the Myth II 1.8.5 client's own
  // message sub-table. Codes 1 and 2 above already exist
  // in the original and are what the client shows for "temporarily down" / "too old".
  LoginFailedGuestsNotAllowed = 16,
  LoginFailedGuestNameInUse,
}

/** Operator switches for who may log in - see UserServer's `policy` constructor argument and
 * auth/loginPolicy.ts for the env parsing. Every field defaults to the original's behavior. */
export interface LoginPolicy {
  /** Reject every new login with LoginFailedGamesNotAllowed ("temporarily down"). */
  loginsClosed: boolean;
  /** `false` rejects guest logins with LoginFailedGuestsNotAllowed. */
  allowGuests: boolean;
  /** Games nobody can log in as (DISABLED_GAMES): LoginFailedGamesNotAllowed, and no web chat for them. */
  disabledGames?: readonly GameName[];
}

/** A game a client can log in as (login_data.application, `MYTH` being MYTH2). */
export type GameName = 'MYTH1' | 'MYTH2' | 'MYTH3';

/** version_control_packet.applicationVersion floor per game, below which a login is rejected
 * with LoginFailedInvalidVersion ("your copy of Myth II is too old"). 0 = no minimum. Held in
 * db/minimumVersionStore.ts, editable at runtime. */
export type MinimumApplicationVersions = Record<GameName, number>;

/** Mirrors the userd_new client state machine (see users_new/main.c) for the subset we support. */
export enum ClientState {
  AwaitingLogin,
  AwaitingVersion,
  AwaitingPasswordResponse,
  LoggedIn,
}
