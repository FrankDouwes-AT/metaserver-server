/** Room routes: the room directory and each room's live state, create/update/delete, start/stop/restart, and rosters (which players a room admits and how its games are judged). */

import { defaultCasteRange } from '../../rooms/roomDefaults';
import { isDemoRoom } from '../../rooms/demoRooms';
import { roomCountryCode } from '../../rooms/countries';
import { parseApplicationFlags } from '../../rooms/roomsList';
import { ApiError, bodyObject, boolField, errorMessage, intField, pathInt, stringListField } from '../router';
import type { Router } from '../router';
import type { ApiContext, RoomListEntry, RoomRoster, RoomRosterEntry } from '../../types';

function requireRoom(ctx: ApiContext, roomId: number): RoomListEntry {
  const entry = ctx.db.roomsList.find((room) => room.roomId === roomId);
  if (!entry) throw new ApiError(404, `no room ${roomId}`);
  return entry;
}

function roomJson(ctx: ApiContext, entry: RoomListEntry): Record<string, unknown> {
  const registration = ctx.db.liveRooms.get(entry.roomId);
  const live = ctx.liveRooms.get(entry.roomId);
  return {
    ...entry,
    muted: ctx.db.isRoomMuted(entry.roomId),
    running: ctx.liveRooms.isRunning(entry.roomId),
    port: registration?.port ?? null,
    playerCount: registration?.playerCount ?? 0,
    gameCount: registration?.gameCount ?? 0,
    connected: registration !== undefined,
    maximumPlayersEffective: ctx.liveRooms.maximumPlayersFor(entry),
    pendingRestart: ctx.liveRooms.pendingRestart(entry.roomId) ?? null,
    hasRoster: ctx.db.rosters.find(entry.roomId) !== undefined,
    listeningPort: live ? ctx.liveRooms.portFor(entry.roomId) : null,
  };
}

export function registerRoomRoutes(router: Router): void {
  router.get('/rooms', (_request, ctx) => ({ body: { rooms: ctx.db.roomsList.map((entry) => roomJson(ctx, entry)), newPlayerRooms: ctx.db.roomListPolicy.newPlayerRooms } }));

  router.get('/rooms/:id', ({ params }, ctx) => ({ body: roomJson(ctx, requireRoom(ctx, pathInt(params, 'id'))) }));

  /** { roomId, applicationNames: ['MYTH2'], ranked?, tournamentRoom?, films?, minimumCaste?, maximumCaste?, maximumPlayers? } */
  router.post('/rooms', ({ body }, ctx) => {
    const input = bodyObject(body);
    const roomId = intField(input, 'roomId', { min: 0, max: 65535 })!;
    if (ctx.db.roomsList.some((room) => room.roomId === roomId)) throw new ApiError(409, `room ${roomId} already exists`);
    const ranked = boolField(input, 'ranked', { optional: true }) ?? false;
    const tournamentRoom = boolField(input, 'tournamentRoom', { optional: true }) ?? false;
    if (isDemoRoom(roomId) && tournamentRoom) throw new ApiError(400, 'A demo room cannot be a tournament room');
    if (isDemoRoom(roomId) && ranked) throw new ApiError(400, 'A demo room is never ranked');
    const names = stringListField(input, 'applicationNames');
    const applicationFlags = parseApplicationFlags(names.join('|'));
    if (applicationFlags === 0) throw new ApiError(400, 'choose at least one application');
    const defaults = defaultCasteRange(roomId, ctx.db.roomListPolicy.newPlayerRooms);
    const entry: RoomListEntry = {
      roomId,
      applicationFlags,
      ranked,
      countryCode: roomCountryCode(roomId),
      minimumCaste: intField(input, 'minimumCaste', { optional: true, min: -1, max: 99 }) ?? defaults.minimumCaste,
      maximumCaste: intField(input, 'maximumCaste', { optional: true, min: -1, max: 99 }) ?? defaults.maximumCaste,
      tournamentRoom: tournamentRoom ? 1 : 0,
      films: boolField(input, 'films', { optional: true }) ?? false,
    };
    const maximumPlayers = intField(input, 'maximumPlayers', { optional: true, min: 1, max: 32767 });
    if (maximumPlayers !== undefined) entry.maximumPlayers = maximumPlayers;
    try {
      // Checked before saving, so a room that could never start doesn't end up in the directory.
      ctx.liveRooms.portFor(entry.roomId);
      ctx.db.addRoomListEntry(entry);
      ctx.liveRooms.startRoom(entry);
    } catch (err) {
      throw new ApiError(400, errorMessage(err));
    }
    return { status: 201, body: roomJson(ctx, entry) };
  });

  /** { films?, muted?, tournamentRoom? } */
  router.patch('/rooms/:id', ({ params, body }, ctx) => {
    const roomId = pathInt(params, 'id');
    requireRoom(ctx, roomId);
    const input = bodyObject(body);
    const films = boolField(input, 'films', { optional: true });
    if (films !== undefined) {
      ctx.db.setRoomFilms(roomId, films);
      ctx.liveRooms.setFilms(roomId, films);
    }
    const tournamentRoom = boolField(input, 'tournamentRoom', { optional: true });
    if (tournamentRoom !== undefined) {
      ctx.db.rooms.setTournamentRoom(roomId, tournamentRoom ? 1 : 0);
      ctx.roomLinkServer.refreshRoomLists();
    }
    const muted = boolField(input, 'muted', { optional: true });
    if (muted !== undefined) {
      ctx.db.setRoomMuted(roomId, muted);
      ctx.liveRooms.get(roomId)?.setMuted(muted, 'the API');
    }
    return { body: roomJson(ctx, requireRoom(ctx, roomId)) };
  });

  /** Removes the room and stops it, which disconnects whoever is in it. */
  router.delete('/rooms/:id', ({ params }, ctx) => {
    const roomId = pathInt(params, 'id');
    requireRoom(ctx, roomId);
    ctx.db.removeRoomListEntry(roomId);
    ctx.db.rosters.remove(roomId);
    ctx.liveRooms.stopRoom(roomId);
    return { body: {} };
  });

  router.post('/rooms/:id/start', ({ params }, ctx) => {
    const entry = requireRoom(ctx, pathInt(params, 'id'));
    try {
      ctx.liveRooms.startRoom(entry);
    } catch (err) {
      throw new ApiError(409, errorMessage(err));
    }
    return { status: 202, body: roomJson(ctx, entry) };
  });

  router.post('/rooms/:id/stop', ({ params }, ctx) => {
    const entry = requireRoom(ctx, pathInt(params, 'id'));
    ctx.liveRooms.stopRoom(entry.roomId);
    return { status: 202, body: roomJson(ctx, entry) };
  });

  /** Stops and starts one room: only its players are dropped. */
  router.post('/rooms/:id/restart', ({ params }, ctx) => {
    const entry = requireRoom(ctx, pathInt(params, 'id'));
    try {
      ctx.liveRooms.restartRoom(entry);
    } catch (err) {
      throw new ApiError(409, errorMessage(err));
    }
    return { status: 202, body: roomJson(ctx, entry) };
  });

  // --- rosters -----------------------------------------------------------------------------

  router.get('/rooms/:id/roster', ({ params }, ctx) => {
    const roomId = pathInt(params, 'id');
    const roster = ctx.db.rosters.find(roomId);
    if (!roster) throw new ApiError(404, `room ${roomId} has no roster`);
    return { body: roster };
  });

  /** { mode: 'solo'|'teams', ref, scored? (default true), players: [{ playerId, entrantId }] }. Replaces the roster; the room lists refresh. */
  router.put('/rooms/:id/roster', ({ params, body }, ctx) => {
    const roomId = pathInt(params, 'id');
    requireRoom(ctx, roomId);
    const input = bodyObject(body);
    const mode = input.mode;
    if (mode !== 'solo' && mode !== 'teams') throw new ApiError(400, "mode must be 'solo' or 'teams'");
    const ref = intField(input, 'ref', { optional: true, min: 0 }) ?? 0;
    if (!Array.isArray(input.players)) throw new ApiError(400, 'players must be an array');
    if (input.players.length > 5000) throw new ApiError(400, 'too many players');
    const players: RoomRosterEntry[] = input.players.map((raw) => {
      const entry = bodyObject(raw);
      return { playerId: intField(entry, 'playerId', { min: 1 })!, entrantId: entry.entrantId === null ? null : intField(entry, 'entrantId', { min: 0 })! };
    });
    const scored = boolField(input, 'scored', { optional: true }) ?? true;
    ctx.db.rosters.set(roomId, mode, ref, players, scored);
    ctx.roomLinkServer.refreshRoomLists();
    const roster: RoomRoster = ctx.db.rosters.find(roomId)!;
    return { body: roster };
  });

  router.delete('/rooms/:id/roster', ({ params }, ctx) => {
    const roomId = pathInt(params, 'id');
    ctx.db.rosters.remove(roomId);
    ctx.roomLinkServer.refreshRoomLists();
    return { body: {} };
  });
}
