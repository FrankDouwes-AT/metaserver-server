/**
 * The ranked-room rules, checked by the room (not in the original). The 1.8.5 client
 * applies them only in its own host dialog, so a modified client can host a ranked game without them: such a game is
 * classified unranked instead (RoomServer.handleCreateGame), so it never moves ranked points. The rules' third part, an
 * entry-point mesh flag, is map data the server never sees.
 */

import { RANKED_FORBIDDEN_OPTION_FLAGS, RANKED_MINIMUM_TIME_LIMIT } from '../protocol/constants';
import { decodeGameDescription, decodeGameTimeLimit } from '../protocol/roomProtocol';

/** Why a game's settings break the ranked-room rules, or undefined when they keep them. A blob without the header (no
 * real client sends one) can't be checked, so it doesn't pass. */
export function rankedRuleBreak(gameData: Buffer): string | undefined {
  const timeLimit = decodeGameTimeLimit(gameData);
  if (timeLimit === undefined) return 'no game description to check';
  if (timeLimit < RANKED_MINIMUM_TIME_LIMIT) return `time limit ${timeLimit} ticks (minimum ${RANKED_MINIMUM_TIME_LIMIT})`;
  const forbidden = decodeGameDescription(gameData).optionFlags & RANKED_FORBIDDEN_OPTION_FLAGS;
  if (forbidden !== 0) return `option flags 0x${(forbidden >>> 0).toString(16)} set`;
  return undefined;
}
