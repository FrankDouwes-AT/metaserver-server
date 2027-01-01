/** What new players get: the rooms made for them, and the caste range those rooms take. */

import { Caste } from '../types';
import type { RoomListPolicy } from '../types';

/** The lowest and highest caste of a "new player": Dagger up to Sword and Dagger (0-3). Haven and Sanctuary admit
 * exactly these, and a guest (caste 0) counts. */
export const NEW_PLAYER_MINIMUM_CASTE: number = Caste.Dagger;
export const NEW_PLAYER_MAXIMUM_CASTE: number = Caste.SwordAndDagger;

/** Haven (11) and Sanctuary (12), "new players only" in the client's strings. NEW_PLAYER_ROOMS overrides. */
export const DEFAULT_NEW_PLAYER_ROOMS: readonly number[] = [11, 12];

/** The original's "everyone" range: the lowest minimum and the highest maximum. */
export const DEFAULT_MINIMUM_CASTE = -1;
export const DEFAULT_MAXIMUM_CASTE = 99;

/** The original's DEFAULT_MAXIMUM_PLAYERS_PER_ROOM (rooms/LiveRoomManager.ts). */
const DEFAULT_MAXIMUM_PLAYERS = 40;

export const DEFAULT_ROOM_LIST_POLICY: RoomListPolicy = { newPlayerRooms: DEFAULT_NEW_PLAYER_ROOMS, defaultMaximumPlayers: DEFAULT_MAXIMUM_PLAYERS };

/** The caste range a new room gets when the web admin's register form leaves it blank: the new-player range for a new-player room. */
export function defaultCasteRange(roomId: number, newPlayerRooms: readonly number[] = DEFAULT_NEW_PLAYER_ROOMS): { minimumCaste: number; maximumCaste: number } {
  if (newPlayerRooms.includes(roomId)) return { minimumCaste: NEW_PLAYER_MINIMUM_CASTE, maximumCaste: NEW_PLAYER_MAXIMUM_CASTE };
  return { minimumCaste: DEFAULT_MINIMUM_CASTE, maximumCaste: DEFAULT_MAXIMUM_CASTE };
}

/** NEW_PLAYER_ROOMS ("11,12"; empty = none) and MAXIMUM_PLAYERS_PER_ROOM into a RoomListPolicy. Unset NEW_PLAYER_ROOMS keeps the default. */
export function roomListPolicyFromConfig(env: NodeJS.ProcessEnv): RoomListPolicy {
  const raw = env.NEW_PLAYER_ROOMS;
  const newPlayerRooms = raw === undefined ? DEFAULT_NEW_PLAYER_ROOMS : raw.split(',').map((part) => part.trim()).filter((part) => part !== '').map(Number);
  if (newPlayerRooms.some((id) => !Number.isInteger(id) || id < 0)) throw new Error(`NEW_PLAYER_ROOMS must be a comma-separated list of room ids, got: ${raw}`);
  const maximum = env.MAXIMUM_PLAYERS_PER_ROOM;
  const defaultMaximumPlayers = maximum ? Number(maximum) : DEFAULT_MAXIMUM_PLAYERS;
  if (!Number.isInteger(defaultMaximumPlayers) || defaultMaximumPlayers < 1) throw new Error(`MAXIMUM_PLAYERS_PER_ROOM must be a positive integer, got: ${maximum}`);
  return { newPlayerRooms, defaultMaximumPlayers };
}
