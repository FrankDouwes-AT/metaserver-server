/** Room rosters and map score factors (db/roomRosterStore.ts, db/mapScoreFactorStore.ts): the generic hooks the web's
 * tournaments and map of the month use. */

/** `solo`: every entrant is one player. `teams`: every entrant is a whole in-game team. */
export type RoomRosterMode = 'solo' | 'teams';

export interface RoomRosterEntry {
  playerId: number;
  /** Players with the same entrant are one team (teams mode); in solo mode each player is their own entrant. null = admitted
   * to the room but not on the scoring roster (the organiser): a game they play counts as an outsider's. */
  entrantId: number | null;
}

export interface RoomRoster {
  roomId: number;
  mode: RoomRosterMode;
  /** The owner's opaque id (the web's tournament id), stored on the games scored in the room. */
  ref: number;
  /** false: the room admits the roster's players but its games are not scored or stored (practice before the event). */
  scored: boolean;
  players: RoomRosterEntry[];
}

export interface MapScoreFactor {
  id: number;
  mapName: string;
  factor: number;
  /** Unix seconds. */
  startsAt: number;
  endsAt: number | null;
  ref: number;
}

export interface MapScoreFactorInput {
  mapName: string;
  factor: number;
  startsAt: number;
  endsAt?: number | null;
  ref?: number;
}

/** May this player (undefined for a guest) enter this roster room? */
export type RosterRoomTest = (playerId: number | undefined, roomId: number) => boolean;
