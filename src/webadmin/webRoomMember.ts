/**
 * What a site visitor enters a room with (D4a): their appearance as the game's own login echo
 * would build it, under the "(web)" name, and the chat packet fields of what they type. Pure, so the
 * gateway and the tests build members the same way.
 */

import { encodeMythPlayerAppearance } from '../protocol/roomProtocol';
import { scoreSetFor } from '../db/scoreSets';
import { webScreenName } from './webScreenName';
import type { ChatMessageData, GameName, PlayerRecord, WebMemberJoin } from '../types';

/** The longest line a member may send, in bytes (latin1 is one byte per character). */
export const MAXIMUM_WEB_CHAT_LENGTH = 255;

/** The "no player selected" value of selected_player_id (NONE). */
export const NO_SELECTED_PLAYER = 0xffffffff;

/** The member's wire name: the account's screen name, or its login while that is empty, with " (web)". */
export function webMemberName(player: PlayerRecord): string {
  return webScreenName(player.name || player.login);
}

/** The appearance blob like userd's SetPlayerDataFromMetaserver echo builds it, under the web name, build_version 0. */
export function buildWebMemberJoin(player: PlayerRecord, game: GameName): WebMemberJoin {
  const name = webMemberName(player);
  const { rankedScore } = scoreSetFor(player, game);
  return {
    playerId: player.playerId,
    name,
    game,
    allowAllRooms: player.isAdmin || player.isBungieEmployee,
    playerData: encodeMythPlayerAppearance({ ...player, name, buildVersion: 0 }, rankedScore.rank, player.orderIndex),
  };
}

/** What a member typed, as a chat packet: trimmed, cut to the packet's limit, characters outside latin1 as '?'
 * (null when nothing is left). `selectedPlayerId` is the player selected in the list, the target of a `.` command. */
export function webChatMessage(player: PlayerRecord, text: string, selectedPlayerId: number | undefined): ChatMessageData | null {
  const message = latin1Safe(text.trim()).slice(0, MAXIMUM_WEB_CHAT_LENGTH);
  if (!message) return null;
  return {
    playerId: player.playerId,
    playerName: webMemberName(player),
    message,
    color: player.primaryColor,
    flags: 0,
    selectedPlayerId: selectedPlayerId ?? NO_SELECTED_PLAYER,
  };
}

function latin1Safe(text: string): string {
  return [...text].map((ch) => (ch.charCodeAt(0) <= 0xff ? ch : '?')).join('');
}
