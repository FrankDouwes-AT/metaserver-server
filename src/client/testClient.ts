/**
 * Test client: connects to userd, runs through the login handshake (guest or a real account,
 * chosen interactively unless given positionally), prints the room list, then lets you join
 * a room and chat/host games from a REPL. See COMMANDS.md for the full command reference.
 *
 * Usage:
 *   npm run dev:client -- [--demo] [host] [port] [username] [password]
 *   npm run dev:client                              # prompts for guest/account, then connects
 *   npm run dev:client -- 127.0.0.1 6321 alice hunter2   # skips the prompt
 */

import { connect, Socket } from 'net';
import { createInterface } from 'readline';
import { PacketFramer } from '../net/packetFramer';
import { encryptPassword } from '../auth/password';
import {
  AUX_PLAYER_IS_ADMIN,
  CHAT_MESSAGE_DIRECTED_FLAG,
  GUEST_ACCOUNT_NAME,
  METASERVER_PACKET_VERSION,
  LOGIN_APPLICATION_IS_DEMO_FLAG,
  MINIMUM_PATCH_VERSION_REQUIRED,
  MYTH_METASERVER_PLAYER_DATA_HEADER_SIZE,
  NONE,
  NONE_SHORT,
  packetTypeName,
} from '../protocol/constants';
import {
  buildPacket,
  decodeMessageOfTheDayData,
  decodePasswordChallengeData,
  decodeRoomListData,
  decodeServerMessageData,
  decodeUserSuccessfulLoginData,
  decodeYouJustGotBlammedSuckaData,
  encodeLoginData,
  encodePasswordResponseData,
  encodeVersionControlData,
} from '../protocol/packets';
import {
  decodeChatMessageData,
  decodeDirectedMessageData,
  decodeGameDescription,
  decodeGameListData,
  decodePlayerListData,
  decodeRoomLoginSuccessfulData,
  encodeChatMessageData,
  encodeCreateGameData,
  encodeDirectedMessageData,
  encodeGameDescription,
  encodeGameSearchQueryData,
  encodeRoomLoginData,
  encodeStartGameData,
  extractScreenName,
} from '../protocol/roomProtocol';
import { ListVerb, GsTriState, PacketType, RoomType } from '../types';
import type { GameListEntry, PlayerListEntry, RawPacket, RoomInfo } from '../types';

// `--demo` logs in as a demo client (rooms/demoRooms.ts); the rest stay positional.
const args = process.argv.slice(2).filter((arg) => arg !== '--demo');
const demo = process.argv.includes('--demo');
const host = args[0] ?? '127.0.0.1';
const port = Number(args[1] ?? 6321);

// Username/password can still be passed positionally (for scripting); if omitted, promptLogin()
// below asks interactively instead.
let username = args[2] ?? '';
let password = args[3] ?? '';

let loginToken: Buffer = Buffer.alloc(0);
let lastRooms: RoomInfo[] = [];
let userdSocket: Socket;

// ---------------------------------------------------------------------------------------
// userd connection: login, then hand off to a room connection once the player joins one.
// ---------------------------------------------------------------------------------------

async function promptLogin(): Promise<void> {
  const prompt = createInterface({ input: process.stdin, output: process.stdout });
  const ask = (question: string): Promise<string> => new Promise((resolve) => prompt.question(question, resolve));

  const choice = (await ask('Login as (g)uest or (a)ccount? [g] ')).trim().toLowerCase();
  if (choice === 'a' || choice === 'account') {
    username = (await ask('Username: ')).trim();
    password = await ask('Password: ');
  } else {
    username = GUEST_ACCOUNT_NAME;
    password = '';
  }
  prompt.close();
}

async function main(): Promise<void> {
  if (!username) await promptLogin();

  userdSocket = connect(port, host, () => {
    console.log(`connected to ${host}:${port} as "${username}"`);
    sendTo(userdSocket, PacketType.Login, encodeLoginData({
      metaserverVersion: METASERVER_PACKET_VERSION,
      platformType: 0,
      flags: demo ? LOGIN_APPLICATION_IS_DEMO_FLAG : 0,
      userId: 0,
      // 2 = request MD5 challenges when we have a real password to answer with; guests ignore this.
      maxAuthentication: username.toLowerCase() === GUEST_ACCOUNT_NAME ? 0 : 2,
      playerDataSize: 0,
      application: 'MYTH2',
      buildDate: 'Jan  1 2026',
      buildTime: '00:00:00',
      username,
      playerData: Buffer.alloc(0),
      countryCode: 0,
    }));
  });

  userdSocket.on('data', (chunk: Buffer) => {
    for (const packet of framePackets(userdFramer, chunk, userdSocket)) handleUserdPacket(packet);
  });
  userdSocket.on('error', (err) => console.error(`userd socket error: ${err.message}`));
  userdSocket.on('close', () => {
    if (!roomSocket) {
      console.log('disconnected from userd');
      process.exit(0);
    }
  });
}

function sendTo(socket: Socket, type: PacketType, body?: Buffer): void {
  const packet = buildPacket(type, body);
  console.log(`-> ${packetTypeName(type)} (${packet.length} bytes)`);
  socket.write(packet);
}

const userdFramer = new PacketFramer();

function framePackets(framer: PacketFramer, chunk: Buffer, socket: Socket): RawPacket[] {
  try {
    return framer.push(chunk);
  } catch (err) {
    console.error(`framing error: ${(err as Error).message}`);
    socket.destroy();
    return [];
  }
}

function handleUserdPacket(packet: RawPacket): void {
  console.log(`<- ${packetTypeName(packet.type)} (${packet.body.length} byte body)`);

  switch (packet.type) {
    case PacketType.PasswordChallenge: {
      const challenge = decodePasswordChallengeData(packet.body);
      const encryptedPassword = encryptPassword(password, challenge.salt, challenge.authenticationType);
      sendTo(userdSocket, PacketType.PasswordResponse, encodePasswordResponseData({ encryptedPassword }));
      break;
    }

    case PacketType.SendVersions:
      sendTo(userdSocket, PacketType.VersionControl, encodeVersionControlData({
        platformType: 0,
        applicationVersion: 1,
        patchNumber: MINIMUM_PATCH_VERSION_REQUIRED,
        bnupdateVersion: 0,
      }));
      break;

    case PacketType.UserSuccessfulLogin: {
      const login = decodeUserSuccessfulLoginData(packet.body);
      loginToken = login.token;
      console.log(`   logged in (userId=${login.userId}, order=${login.order})`);
      break;
    }

    case PacketType.RoomList: {
      lastRooms = decodeRoomListData(packet.body);
      printRooms();
      startRepl();
      break;
    }

    case PacketType.ServerMessage: {
      const message = decodeServerMessageData(packet.body);
      console.log(`   server message [${message.code}]: ${message.message}`);
      break;
    }

    default:
      console.log(`   (no decoder for this packet type yet) ${packet.body.toString('hex')}`);
  }
}

function printRooms(): void {
  console.log(`   ${lastRooms.length} room(s) available:`);
  for (const room of lastRooms) {
    console.log(`     room ${room.roomId}: ${room.playerCount} players, ${room.gameCount} games, ${RoomType[room.roomType] ?? room.roomType}`);
  }
}

// ---------------------------------------------------------------------------------------
// room connection, opened on `join <roomId>`
// ---------------------------------------------------------------------------------------

let roomSocket: Socket | null = null;
let myPlayerId = 0;
/** The player a real client would have clicked in the room list: the target of "." commands
 * such as .kick and .message (the chat packet's selected_player_id). Set with "select". */
let selectedPlayerId = NONE;
const roomPlayers = new Map<number, PlayerListEntry>();
const roomGames = new Map<number, GameListEntry>();

function displayName(player: PlayerListEntry): string {
  return extractScreenName(player.playerData) ?? `player ${player.playerId}`;
}

/** A minimal but real-shaped _set_player_data_packet body: the fixed 38-byte
 * myth_metaserver_player_data header (contents don't matter to the server, it's opaque)
 * followed by this client's own screen name. Sent right after room login - player-list
 * visibility (seeing others, and being seen) is entirely gated on this, both here and for
 * a real client. */
function buildOwnPlayerData(): Buffer {
  return Buffer.concat([Buffer.alloc(MYTH_METASERVER_PLAYER_DATA_HEADER_SIZE), Buffer.from(username + '\0', 'ascii')]);
}

function joinRoom(roomId: number): void {
  const room = lastRooms.find((r) => r.roomId === roomId);
  if (!room) {
    console.log(`no such room: ${roomId}`);
    return;
  }

  const roomHost = room.host === 0x7f000001 || room.host === 0 ? '127.0.0.1' : intToIpv4(room.host);
  console.log(`joining room ${roomId} at ${roomHost}:${room.port}...`);

  // Written synchronously (not from a 'connect' listener) so Node's pre-connect write buffer
  // guarantees this is the first thing the room sees, even if more REPL input is queued
  // right behind it in the same tick (see the pendingLines queue above `startRepl`).
  const socket = connect(room.port, roomHost);
  sendTo(socket, PacketType.RoomLogin, encodeRoomLoginData({ token: loginToken, name: username }));
  roomSocket = socket;

  const framer = new PacketFramer();
  socket.on('data', (chunk: Buffer) => {
    for (const packet of framePackets(framer, chunk, socket)) handleRoomPacket(packet);
  });
  socket.on('error', (err) => console.error(`room socket error: ${err.message}`));
  socket.on('close', () => {
    console.log('disconnected from room');
    roomSocket = null;
    roomPlayers.clear();
    selectedPlayerId = NONE;
    roomGames.clear();
    if (userdSocket.destroyed) process.exit(0);
  });
}

function handleRoomPacket(packet: RawPacket): void {
  console.log(`<- ${packetTypeName(packet.type)} (${packet.body.length} byte body)`);

  switch (packet.type) {
    case PacketType.RoomLoginSuccessful: {
      const data = decodeRoomLoginSuccessfulData(packet.body);
      myPlayerId = data.playerId;
      console.log(`   in room as player ${myPlayerId} (max ${data.maximumPlayers} players)`);
      if (roomSocket) sendTo(roomSocket, PacketType.SetPlayerData, buildOwnPlayerData());
      break;
    }

    case PacketType.PlayerList: {
      for (const { verb, player } of decodePlayerListData(packet.body)) {
        if (verb === ListVerb.Delete) roomPlayers.delete(player.playerId);
        else roomPlayers.set(player.playerId, player);
        console.log(`   [players] ${ListVerb[verb]}: ${displayName(player)}${player.flags & AUX_PLAYER_IS_ADMIN ? ' (admin)' : ''}`);
      }
      break;
    }

    case PacketType.GameList: {
      for (const { verb, game } of decodeGameListData(packet.body)) {
        if (verb === ListVerb.Delete) roomGames.delete(game.gameId);
        else roomGames.set(game.gameId, game);
        console.log(`   [games] ${ListVerb[verb]}: ${describeGame(game)}`);
      }
      break;
    }

    case PacketType.GameListPref:
      for (const { game } of decodeGameListData(packet.body)) console.log(`   [search] ${describeGame(game)}`);
      break;

    case PacketType.RoomBroadcast: {
      const chat = decodeChatMessageData(packet.body);
      console.log(`   ${chat.playerName}: ${chat.message}`);
      break;
    }

    case PacketType.DirectedData: {
      const chat = decodeDirectedMessageData(packet.body);
      console.log(`   (whisper) ${chat.playerName}: ${chat.message}`);
      break;
    }

    case PacketType.MessageOfTheDay:
      console.log(`   [server] ${decodeMessageOfTheDayData(packet.body)}`);
      break;

    case PacketType.YouJustGotBlammedSucka:
      console.log(`   [kicked] ${decodeYouJustGotBlammedSuckaData(packet.body)}`);
      break;

    case PacketType.Keepalive:
      break;

    default:
      console.log(`   (no decoder for this packet type yet) ${packet.body.toString('hex')}`);
  }
}

function intToIpv4(value: number): string {
  return [(value >>> 24) & 0xff, (value >>> 16) & 0xff, (value >>> 8) & 0xff, value & 0xff].join('.');
}

main();

// ---------------------------------------------------------------------------------------
// REPL
// ---------------------------------------------------------------------------------------

// Created lazily (not at module load) so piped/typed input isn't consumed - and piped
// input's EOF doesn't close our sockets - until the login handshake has actually finished.
let rl: ReturnType<typeof createInterface> | undefined;

function startRepl(): void {
  if (rl) return;

  console.log('\nCommands: rooms | join <id> | say <text> | to <name> <text> | select [<name>] | .<command> args');
  console.log('          creategame <name> | <map> | searchgames <name> | <map> | removegame | startgame');
  console.log('          players | games | keepalive | quit\n');

  rl = createInterface({ input: process.stdin, output: process.stdout, prompt: '> ' });
  rl.on('line', processLine);
  rl.on('close', () => {
    roomSocket?.end();
    if (!userdSocket.destroyed) userdSocket.end();
  });
  rl.prompt();
}

function processLine(line: string): void {
  const trimmed = line.trim();
  if (!trimmed) {
    rl?.prompt();
    return;
  }

  const [cmd, ...rest] = trimmed.split(/\s+/);
  const argsText = trimmed.slice(cmd?.length ?? 0).trim();

  switch (cmd?.toLowerCase()) {
    case 'rooms':
      printRooms();
      break;

    case 'join':
      joinRoom(Number(rest[0]));
      break;

    case 'say':
      if (roomSocket)
        sendTo(
          roomSocket,
          PacketType.RoomBroadcast,
          encodeChatMessageData({ playerId: myPlayerId, playerName: username, message: argsText, color: { red: 0, green: 0, blue: 0, flags: 0 }, flags: 0, selectedPlayerId: NONE }),
        );
      else console.log('not in a room - use "join <id>" first');
      break;

    case 'select': {
      if (!rest[0]) {
        selectedPlayerId = NONE;
        console.log('selection cleared');
        break;
      }
      const target = [...roomPlayers.values()].find((p) => displayName(p).toLowerCase() === argsText.toLowerCase());
      if (!target) {
        console.log(`no such player: ${argsText}`);
        break;
      }
      selectedPlayerId = target.playerId;
      console.log(`selected ${displayName(target)} (id ${target.playerId}) - "." commands now target them`);
      break;
    }

    case 'to': {
      if (!roomSocket) {
        console.log('not in a room - use "join <id>" first');
        break;
      }
      const target = [...roomPlayers.values()].find((p) => displayName(p).toLowerCase() === rest[0]?.toLowerCase());
      const text = argsText.slice((rest[0]?.length ?? 0)).trim();
      if (!target) {
        console.log(`no such player: ${rest[0] ?? ''}`);
        break;
      }
      sendTo(
        roomSocket,
        PacketType.DirectedData,
        encodeDirectedMessageData({
          targetPlayerId: target.playerId,
          localEcho: true,
          playerId: myPlayerId,
          playerName: username,
          message: text,
          color: { red: 0, green: 0, blue: 0, flags: 0 },
          flags: CHAT_MESSAGE_DIRECTED_FLAG,
          selectedPlayerId: target.playerId,
        }),
      );
      break;
    }

    case 'creategame':
      if (roomSocket) {
        // A real-shaped blob (see GameDescription's doc comment) with just the name and map
        // filled in - enough for the game-search daemon to match it by name/map. A real
        // client fills in the rest of its Myth-engine metaserver_game_description too.
        const [gameName, mapName] = splitNameAndMap(argsText);
        const gameData = encodeGameDescription({ gameType: 0, scoring: 0, optionFlags: 0, gameName: gameName || 'game', mapName: mapName || 'map' });
        sendTo(roomSocket, PacketType.CreateGame, encodeCreateGameData({ port: 0, order: 0, gameData }));
      } else console.log('not in a room - use "join <id>" first');
      break;

    case 'searchgames':
      if (roomSocket) {
        // Every game in every room whose name/map contains the given substrings; results
        // arrive as a _game_list_pref_packet (nothing at all for zero matches).
        const [gameName, mapName] = splitNameAndMap(argsText);
        sendTo(
          roomSocket,
          PacketType.GameSearchQuery,
          encodeGameSearchQueryData({
            gameType: NONE_SHORT,
            gameScoring: NONE_SHORT,
            veterans: GsTriState.DontCare,
            unitTrading: GsTriState.DontCare,
            teams: GsTriState.DontCare,
            alliances: GsTriState.DontCare,
            enemyVisibility: GsTriState.DontCare,
            gameName,
            mapName,
          }),
        );
      } else console.log('not in a room - use "join <id>" first');
      break;

    case 'removegame':
      if (roomSocket) {
        sendTo(roomSocket, PacketType.RemoveGame);
      }
      break;

    case 'startgame':
      if (roomSocket) sendTo(roomSocket, PacketType.StartGame, encodeStartGameData({ gameTimeInSeconds: 0 }));
      break;

    case 'players':
      for (const p of roomPlayers.values()) console.log(`   ${displayName(p)}${p.flags & AUX_PLAYER_IS_ADMIN ? ' (admin)' : ''}`);
      break;

    case 'games':
      for (const g of roomGames.values()) console.log(`   ${describeGame(g)}`);
      break;

    case 'keepalive':
      sendTo(roomSocket ?? userdSocket, PacketType.Keepalive);
      break;

    case 'quit':
    case 'exit':
      rl?.close();
      roomSocket?.end();
      userdSocket.end();
      return;

    default:
      if (trimmed.startsWith('.')) {
        if (roomSocket)
          sendTo(
            roomSocket,
            PacketType.RoomBroadcast,
            encodeChatMessageData({ playerId: myPlayerId, playerName: username, message: trimmed, color: { red: 0, green: 0, blue: 0, flags: 0 }, flags: 0, selectedPlayerId }),
          );
        else console.log('not in a room - use "join <id>" first');
      } else {
        console.log(`unknown command: ${cmd ?? ''}`);
      }
  }

  rl?.prompt();
}

/** "<name> | <map>" -> [name, map]; either side may be empty. */
function splitNameAndMap(text: string): [string, string] {
  const [name = '', map = ''] = text.split('|').map((part) => part.trim());
  return [name, map];
}

function describeGame(game: GameListEntry): string {
  const { gameName, mapName } = decodeGameDescription(game.gameData);
  const title = gameName ? `"${gameName}" on ${mapName || '?'}` : `game ${game.gameId}`;
  return `${title} - port ${game.port}, hosted by player ${game.creatingPlayerId}`;
}
