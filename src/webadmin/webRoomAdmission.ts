/**
 * Whether a site member may enter a room: the same account must be able to log in with that game's
 * client and see the room in its room list. Applies userd's checks and the room list filter
 * (rooms/availability.ts) in the same order; the room itself trusts whoever it admits.
 */

import { findPlayerAvailableRooms, roomListPlayerOf } from '../rooms/availability';
import { banHasExpired } from '../db/bans';
import { APPLICATION_TYPE_BY_NAME } from '../protocol/constants';
import type { GameName, PlayerRecord, RoomInfo, WebRoomAdmission, WebRoomAdmissionInput } from '../types';

export const LOGINS_CLOSED_MESSAGE = 'Logins are closed.';
export const ACCOUNT_LOCKED_BY_ADMIN = 'Your account is locked.';
export const ROOM_NOT_AVAILABLE_MESSAGE = 'That room is not available to you.';
export const ROOM_NOT_RUNNING_MESSAGE = 'That room is not running.';
export const ROOM_FULL_MESSAGE = 'The room is full.';
export const ALREADY_IN_ROOM_MESSAGE = 'You are already in this room.';

/** The rooms the account would be sent by userd on logging in with `game`'s client: the picker's list. */
export function webAvailableRooms(input: WebRoomAdmissionInput, player: PlayerRecord, game: GameName): RoomInfo[] {
  const context = { applicationType: APPLICATION_TYPE_BY_NAME[game]!, game, countryCode: player.countryCode, loginName: player.login, isDemo: false };
  return findPlayerAvailableRooms(input.registrations, roomListPlayerOf(player), context, input.testRosterRoom, input.roomListPolicy);
}

export function webRoomAdmission(input: WebRoomAdmissionInput, player: PlayerRecord, game: GameName, roomId: number): WebRoomAdmission {
  if (input.loginsClosed) return { ok: false, reason: LOGINS_CLOSED_MESSAGE };
  if (player.isBanned && !banHasExpired(player)) return { ok: false, reason: ACCOUNT_LOCKED_BY_ADMIN };
  if (!webAvailableRooms(input, player, game).some((room) => room.roomId === roomId)) return { ok: false, reason: ROOM_NOT_AVAILABLE_MESSAGE };
  const room = input.room(roomId);
  if (!room) return { ok: false, reason: ROOM_NOT_RUNNING_MESSAGE };
  if (room.isFull) return { ok: false, reason: ROOM_FULL_MESSAGE };
  if (room.hasClient(player.playerId)) return { ok: false, reason: ALREADY_IN_ROOM_MESSAGE };
  return { ok: true };
}
