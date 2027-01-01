/**
 * A one-shot query client for the game-search protocol,
 * mirroring how a real client would use it: connect, send one gs_query_packet, read one
 * gs_query_response_packet, done.
 */

import { connect } from 'net';
import { ShortHeaderFramer } from '../../src/net/shortHeaderFramer';
import { buildGameSearchPacket, decodeGsQueryResponseData, encodeGsLoginData, encodeGsQueryData } from '../../src/protocol/gameSearch/packets';
import { NONE_SHORT } from '../../src/protocol/constants';
import { GameSearchPacketType, GsTriState, type GameSearchQueryData, type GsQueryData, type GsQueryResponseData } from '../../src/types';

/** A client-side _game_search_query_packet that matches every game: no name/map substring,
 * any scoring, every tri-state DontCare. Note GsTriState.Required is 0, so a zeroed query
 * would match only games with every option on - hence spelling out each field. */
export function anyGameSearchQuery(overrides: Partial<GameSearchQueryData> = {}): GameSearchQueryData {
  return {
    gameType: NONE_SHORT,
    gameScoring: NONE_SHORT,
    veterans: GsTriState.DontCare,
    unitTrading: GsTriState.DontCare,
    teams: GsTriState.DontCare,
    alliances: GsTriState.DontCare,
    enemyVisibility: GsTriState.DontCare,
    gameName: '',
    mapName: '',
    ...overrides,
  };
}

/** anyGameSearchQuery() as a direct daemon query (gs_query_packet), for player 0 unless
 * overridden. */
export function anyGsQuery(overrides: Partial<GsQueryData> = {}): GsQueryData {
  return { playerId: 0, ranked: GsTriState.DontCare, allowAllRooms: false, ...anyGameSearchQuery(), ...overrides };
}

/** `asRoomId`: send gs_login for that room first, as a room's own connection does (the daemon
 * uses it as the asker's room for the demo-room filter). */
export function queryGameSearch(port: number, query: GsQueryData, timeoutMs = 2000, asRoomId?: number): Promise<GsQueryResponseData> {
  return new Promise((resolve, reject) => {
    const socket = connect(port, '127.0.0.1');
    const framer = new ShortHeaderFramer();

    const timer = setTimeout(() => {
      socket.destroy();
      reject(new Error('timed out waiting for game-search response'));
    }, timeoutMs);

    socket.once('connect', () => {
      if (asRoomId !== undefined) socket.write(buildGameSearchPacket(GameSearchPacketType.GsLogin, encodeGsLoginData({ roomId: asRoomId })));
      socket.write(buildGameSearchPacket(GameSearchPacketType.GsQuery, encodeGsQueryData(query)));
    });
    socket.once('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
    socket.on('data', (chunk: Buffer) => {
      const packets = framer.push(chunk);
      if (packets.length > 0) {
        clearTimeout(timer);
        resolve(decodeGsQueryResponseData(packets[0]!.body));
        socket.end();
      }
    });
  });
}
