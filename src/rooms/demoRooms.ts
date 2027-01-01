/**
 * Demo rooms (55 Willow Creek, 56 Tandem): a new feature, not in the original.
 * A demo client (login_data.flags has _login_application_is_demo_flag) sees and enters only
 * these; every other client neither sees nor enters them; staff (`allowAllRooms`) do both.
 * Finding players follows the room they are in: a demo client finds only players in demo
 * rooms, a regular client never does. An admin sitting in a demo room is therefore hidden from
 * regular players' searches, and the other way round.
 */

import type { RoomListEntry } from '../types';

export const DEMO_ROOM_IDS: readonly number[] = [55, 56];

export function isDemoRoom(roomId: number): boolean {
  return DEMO_ROOM_IDS.includes(roomId);
}

/** The room's ranked flag as far as behaviour goes: a demo room is never ranked, whatever its
 * stored flag says (no game in it is ever scored). */
export function isRankedRoom(entry: Pick<RoomListEntry, 'roomId' | 'ranked'>): boolean {
  return entry.ranked && !isDemoRoom(entry.roomId);
}

/** May a viewer in viewerRoomId (who is staff iff viewerAllowAll) see a player online in targetRoomId? */
export function canFindAcross(viewerRoomId: number, viewerAllowAll: boolean, targetRoomId: number): boolean {
  return viewerAllowAll || isDemoRoom(viewerRoomId) === isDemoRoom(targetRoomId);
}

/** May a client enter this room: staff any, a demo client only demo rooms, anyone else only the rest. */
export function mayEnterRoom(roomId: number, isDemo: boolean, allowAllRooms: boolean): boolean {
  return allowAllRooms || isDemoRoom(roomId) === isDemo;
}

/** The notice sent on entering a demo room; empty for any other. */
export function roomDemoNotice(roomId: number): string {
  return isDemoRoom(roomId) ? 'This room is for demo players only.' : '';
}
