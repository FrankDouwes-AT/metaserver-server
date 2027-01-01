/**
 * Locking an account and removing the player from their room in one step (a deviation:
 * the original's lock only refuses the next login). Shared by the binary web admin and /admin/players.
 */

import { ACCOUNT_LOCKED_MESSAGE, lockPlayer } from '../db/bans';
import type { DbContext } from './DbContext';
import type { RoomLinkServer } from './RoomLinkServer';
import type { PlayerRecord } from '../types';

/** lockPlayer, saved, then the player (game client or site member) is removed from whatever
 * room they are in. Returns lockPlayer's failure string, or null. */
export function lockAndEject(db: DbContext, roomLinkServer: RoomLinkServer | undefined, player: PlayerRecord, banDurationSeconds: number): string | null {
  const failure = lockPlayer(player, banDurationSeconds);
  if (failure) return failure;
  db.players.update(player);
  roomLinkServer?.kickPlayerEverywhere(player.playerId, ACCOUNT_LOCKED_MESSAGE);
  return null;
}
