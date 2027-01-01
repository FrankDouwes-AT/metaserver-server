/**
 * The "." chat commands, ported from room_new/remote_commands.c.
 * and COMMANDS.md for the full reference.
 *
 * As in the original, a command's target is the chat packet's `selected_player_id`, which the
 * real Myth client fills in from whoever the player has clicked in the room's player list;
 * there's no text syntax for a target. Commands are matched by case-sensitive prefix in table
 * order (memcmp, remote_commands.c:154-166), and the handler gets the rest of the line after
 * the prefix unchanged, leading space included.
 *
 * Matches the original's (arguably surprising) behavior for admin-only commands: if a
 * non-admin issues one, it's silently treated as NOT a command and falls through to being
 * broadcast as plain chat text - handleRemoteCommand returns false in that case.
 */

import type { RoomConnection } from './RoomConnection';
import type { RoomServer } from './RoomServer';
import { roomName } from './roomNames';
import { decodeGameDescription } from '../protocol/roomProtocol';
import { GAME_LABELS } from '../protocol/constants';
import { Caste } from '../types';
import type { Command } from '../types';

const SELECT_A_PLAYER = 'You must first select a player by clicking on their name.';
const NOT_UNDERSTOOD = "I'm sorry, I didn't understand your command. Please try again.";

const COMMANDS: Command[] = [
  { name: '.help', adminOnly: false, description: 'Prints this text', handler: handleHelp },
  { name: '.time', adminOnly: false, description: "Tells the server's current time", handler: handleTime },
  { name: '.caste', adminOnly: false, description: 'Gives the caste of the selected player', handler: handleCaste },
  { name: '.mute', adminOnly: true, description: "Mute/unmute the whole room - use '.mute off' to unmute", handler: handleMute },
  { name: '.message', adminOnly: false, description: 'Sends selected player a private message', handler: handleMessage },
  { name: '.gag', adminOnly: true, description: "Gag/ungag selected player - use '.gag off' to un-gag a player", handler: handleGag },
  { name: '.kick', adminOnly: true, description: 'Kick selected user from the server', handler: handleKick },
  // This port's own addition, no original equivalent - broadcasts to every currently-connected room, not just this
  // one.
  { name: '.announce', adminOnly: true, description: 'Sends a message to everyone in every currently-connected room, right now', handler: handleAnnounce },
  { name: '.whereami', adminOnly: false, description: 'Shows the name of the room you are in', handler: handleWhereami },
  { name: '.gameinfo', adminOnly: false, description: 'Shows information on the first game in the room (experimental)', handler: handleGameinfo },
];

/** handle_caste's descriptions. The original's switch has no case for _crossed_axes, so it
 * reports "Unknown Caste" for it; this port names it. */
const CASTE_NAMES: Record<Caste, string> = {
  [Caste.Dagger]: 'Dagger',
  [Caste.DaggerWithHilt]: 'Dagger with Hilt',
  [Caste.KrisKnife]: 'Kris Knife',
  [Caste.SwordAndDagger]: 'Sword and Dagger',
  [Caste.CrossedSwords]: 'Crossed Swords',
  [Caste.CrossedAxes]: 'Crossed Axes',
  [Caste.Shield]: 'Shield',
  [Caste.ShieldCrossedSwords]: 'Shield Crossed Swords',
  [Caste.ShieldCrossedAxes]: 'Shield Crossed Axes',
  [Caste.SimpleCrown]: 'Simple Crown',
  [Caste.Crown]: 'Crown',
  [Caste.NiceCrown]: 'Imperial Crown',
  [Caste.EclipsedMoon]: 'Eclipsed Moon',
  [Caste.Moon]: 'Moon',
  [Caste.EclipsedSun]: 'Eclipsed Sun',
  [Caste.Sun]: 'Sun',
  [Caste.Comet]: 'Comet',
};

/** Returns true if `message` was a recognised command (and thus should NOT be broadcast as
 * chat text). */
export function handleRemoteCommand(room: RoomServer, conn: RoomConnection, message: string, selectedPlayerId: number): boolean {
  for (const command of COMMANDS) {
    if (!message.startsWith(command.name)) continue;
    if (command.adminOnly && !conn.isAdmin) continue;
    command.handler(room, conn, message.slice(command.name.length), selectedPlayerId);
    return true;
  }
  return false;
}

function handleHelp(room: RoomServer, conn: RoomConnection, rest: string): void {
  if (rest) {
    room.sendSystem(conn, NOT_UNDERSTOOD);
    return;
  }
  for (const command of COMMANDS) {
    if (command.adminOnly && !conn.isAdmin) continue;
    room.sendSystem(conn, `${command.name} - ${command.description}`);
  }
}

function handleTime(room: RoomServer, conn: RoomConnection, rest: string): void {
  if (rest) {
    room.sendSystem(conn, NOT_UNDERSTOOD);
    return;
  }
  room.sendSystem(conn, formatServerTime(new Date()));
}

/** strftime's "%H:%M:%S %Z" in local time. The zone comes from Intl, so outside the US it can
 * read "GMT+2" where the C library would print "CEST". */
function formatServerTime(now: Date): string {
  const pad = (n: number) => String(n).padStart(2, '0');
  const zone = new Intl.DateTimeFormat('en-US', { timeZoneName: 'short' }).formatToParts(now).find((p) => p.type === 'timeZoneName')?.value ?? '';
  return `${pad(now.getHours())}:${pad(now.getMinutes())}:${pad(now.getSeconds())} ${zone}`.trimEnd();
}

function handleCaste(room: RoomServer, conn: RoomConnection, rest: string, selectedPlayerId: number): void {
  const target = room.clients.get(selectedPlayerId);
  if (!target) {
    room.sendSystem(conn, SELECT_A_PLAYER);
    return;
  }
  if (rest) {
    room.sendSystem(conn, NOT_UNDERSTOOD);
    return;
  }
  // The caste of the game the player runs: in a mixed room, each player's own.
  room.sendSystem(conn, `User's caste (${GAME_LABELS[target.game]}): ${target.caste} - ${CASTE_NAMES[target.caste as Caste] ?? 'Unknown Caste'}`);
}

function handleMessage(room: RoomServer, conn: RoomConnection, rest: string, selectedPlayerId: number): void {
  const target = room.clients.get(selectedPlayerId);
  if (!target) {
    room.sendSystem(conn, SELECT_A_PLAYER);
    return;
  }
  room.sendMessage(conn, target, rest);
}

function handleGag(room: RoomServer, conn: RoomConnection, rest: string, selectedPlayerId: number): void {
  const target = room.clients.get(selectedPlayerId);
  if (!target) {
    room.sendSystem(conn, SELECT_A_PLAYER);
    return;
  }
  const gag = rest !== ' off'; // strcmp(rest, " off"), exact
  room.gagPlayer(target, gag);
  room.sendSystem(conn, gag ? 'Player was successfully gagged!' : 'Player was successfully un-gagged!');
}

/** This port's own addition: no selected-player target.
 * Exactly `.mute` mutes and exactly `.mute off` unmutes, like `.gag off`. */
function handleMute(room: RoomServer, conn: RoomConnection, rest: string): void {
  if (rest !== '' && rest !== ' off') {
    room.sendSystem(conn, NOT_UNDERSTOOD);
    return;
  }
  const mute = rest === '';
  if (room.isMuted === mute) {
    room.sendSystem(conn, mute ? 'Room is already muted.' : 'Room is not muted.');
    return;
  }
  room.setMuted(mute, conn.name);
  room.sendSystem(conn, mute ? 'Room muted.' : 'Room unmuted.');
}

function handleKick(room: RoomServer, conn: RoomConnection, rest: string, selectedPlayerId: number): void {
  const target = room.clients.get(selectedPlayerId);
  if (!target) {
    room.sendSystem(conn, SELECT_A_PLAYER);
    return;
  }
  room.kickPlayer(target, rest);
  room.sendSystem(conn, 'Player was successfully kicked!');
}

/** This port's own addition - unlike every
 * other command here, has no selected-player target and reaches every currently-connected
 * room, not just this one (RoomServer.requestAnnounce() -> RoomLinkServer.broadcastAnnounce()).
 * `rest` is trimmed before use: unlike `.message` there's no original byte behavior to match,
 * so the leading space `message.startsWith()` leaves in place is just noise here. */
function handleAnnounce(room: RoomServer, conn: RoomConnection, rest: string): void {
  const message = rest.trim();
  if (!message) {
    room.sendSystem(conn, NOT_UNDERSTOOD);
    return;
  }
  room.requestAnnounce(message);
  room.sendSystem(conn, 'Announcement sent.');
}

function handleWhereami(room: RoomServer, conn: RoomConnection): void {
  room.sendSystem(conn, `You are currently in room ${roomName(room.roomId)}.`);
}

function handleGameinfo(room: RoomServer, conn: RoomConnection): void {
  const game = room.games.values().next().value;
  if (!game) {
    room.sendSystem(conn, 'There are no available games in this room.');
    return;
  }
  const { gameName, mapName } = decodeGameDescription(game.gameData);
  const creator = room.clients.get(game.creatingPlayerId);
  room.sendSystem(conn, `Game name: ${gameName}`);
  room.sendSystem(conn, `Game map: ${mapName}`);
  room.sendSystem(conn, `Game created by: ${creator?.screenName ?? ''}`);
}
