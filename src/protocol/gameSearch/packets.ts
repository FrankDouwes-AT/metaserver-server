/**
 * Encode/decode functions for the game-search protocol. Shared by both ends: rooms
 * (rooms/RoomServer.ts) encode gs_login/gs_update/gs_query and decode gs_query_response;
 * the daemon (server/GameSearchServer.ts) does the reverse. and src/types/'s "Game search protocol"
 * section for the scope/deviation notes.
 */

import { PacketReader, PacketWriter } from '../binary';
import { decodeGameSearchQueryData, encodeGameSearchQueryData } from '../roomProtocol';
import { buildShortPacket } from '../shortHeader';
import { GAME_NAMES } from '../constants';
import type { GameListEntry, GsLoginData, GsQueryData, GsQueryResponseData, GsQueryResultEntry, GsUpdateData } from '../../types';
import type { ListVerb, GsTriState } from '../../types';
import { GameSearchPacketType } from '../../types';

export function buildGameSearchPacket(type: GameSearchPacketType, body: Buffer = Buffer.alloc(0)): Buffer {
  return buildShortPacket(type, body);
}

// ---- gs_login_packet (room -> daemon) ----

export function encodeGsLoginData(data: GsLoginData): Buffer {
  return new PacketWriter().writeInt32(data.roomId).toBuffer();
}

export function decodeGsLoginData(body: Buffer): GsLoginData {
  return { roomId: new PacketReader(body).readInt32() };
}

// ---- shared game-entry fields (roomId + ranked + GameListEntry), used by both
//      gs_update_packet and each segment of gs_query_response_packet ----

function encodeGameEntryFields(w: PacketWriter, roomId: number, ranked: boolean, game: GameListEntry): void {
  w.writeInt32(roomId)
    .writeUInt8(ranked ? 1 : 0)
    .writeInt32(game.gameId)
    .writeUInt32(game.host)
    // ports are unsigned 0-65535, not signed -
    .writeUInt16(game.port)
    .writeUInt8(game.version)
    .writeInt32(game.secondsRemaining)
    .writeUInt32(game.creatingPlayerId)
    .writeInt16(game.gameData.length)
    .writeBytes(game.gameData);
}

function decodeGameEntryFields(r: PacketReader): { roomId: number; ranked: boolean; game: GameListEntry } {
  const roomId = r.readInt32();
  const ranked = r.readUInt8() !== 0;
  const gameId = r.readInt32();
  const host = r.readUInt32();
  const port = r.readUInt16();
  const version = r.readUInt8();
  const secondsRemaining = r.readInt32();
  const creatingPlayerId = r.readUInt32();
  const gameDataSize = r.readInt16();
  const gameData = Buffer.from(r.readBytes(gameDataSize));
  return { roomId, ranked, game: { gameId, host, port, version, secondsRemaining, creatingPlayerId, gameData } };
}

// ---- gs_update_packet (room -> daemon) ----

export function encodeGsUpdateData(data: GsUpdateData): Buffer {
  const w = new PacketWriter().writeUInt8(data.verb);
  encodeGameEntryFields(w, data.roomId, data.ranked, data.game);
  // This port's own: the host's game, as an int16 index into GAME_NAMES (the room link's encoding).
  w.writeInt16(GAME_NAMES.indexOf(data.application));
  w.writeUInt8(data.started ? 1 : 0);
  return w.toBuffer();
}

export function decodeGsUpdateData(body: Buffer): GsUpdateData {
  const r = new PacketReader(body);
  const verb = r.readUInt8() as ListVerb;
  const { roomId, ranked, game } = decodeGameEntryFields(r);
  // An index outside GAME_NAMES, or a body from before the field, is MYTH2.
  const application = (r.remaining >= 2 ? GAME_NAMES[r.readInt16()] : undefined) ?? 'MYTH2';
  const started = r.remaining >= 1 && r.readUInt8() !== 0;
  return { verb, roomId, ranked, game, application, started };
}

// ---- gs_query_packet (room -> daemon) ----
// The requester's player id and this port's own `ranked` tri-state, then the client's
// _game_search_query_packet body verbatim (protocol/roomProtocol.ts) - the room relays a
// client's filters without reinterpreting them, see GsQueryData's doc comment.

export function encodeGsQueryData(data: GsQueryData): Buffer {
  const { playerId, ranked, allowAllRooms, ...clientQuery } = data;
  return new PacketWriter().writeUInt32(playerId).writeInt16(ranked).writeUInt8(allowAllRooms ? 1 : 0).writeBytes(encodeGameSearchQueryData(clientQuery)).toBuffer();
}

export function decodeGsQueryData(body: Buffer): GsQueryData {
  const r = new PacketReader(body);
  const playerId = r.readUInt32();
  const ranked = r.readInt16() as GsTriState;
  const allowAllRooms = r.readUInt8() !== 0;
  return { playerId, ranked, allowAllRooms, ...decodeGameSearchQueryData(Buffer.from(r.readBytes(r.remaining))) };
}

// ---- gs_query_response_packet (daemon -> client) ----

export function encodeGsQueryResponseData(data: GsQueryResponseData): Buffer {
  const w = new PacketWriter().writeInt32(data.playerId).writeUInt8(data.results.length);
  for (const result of data.results) encodeGameEntryFields(w, result.roomId, result.ranked, result.game);
  return w.toBuffer();
}

export function decodeGsQueryResponseData(body: Buffer): GsQueryResponseData {
  const r = new PacketReader(body);
  const playerId = r.readInt32();
  const count = r.readUInt8();
  const results: GsQueryResultEntry[] = [];
  for (let i = 0; i < count; i++) {
    const { roomId, ranked, game } = decodeGameEntryFields(r);
    results.push({ roomId, ranked, game });
  }
  return { playerId, results };
}
