/**
 * Constants for the room-link protocol (userd <-> roomd), ported from common/room_packets.h.
 *
 */

export const ROOM_PASSWORD_SIZE = 16;
export const ROOM_MAXIMUM_MOTD_SIZE = 256;
export const MAXIMUM_ROOMS = 128;

// users_new/main.c: idle_userd() pings every logged-in room connection on this interval.
export const ROOM_PING_INTERVAL_SECONDS = 60;

// room_new/roomd_new.c: roomd tears down and reconnects if it hasn't heard a ping in this long.
export const ROOM_LINK_STALE_SECONDS = 10 * 60;

// room_new/roomd_new.c pushes its short player/game count status to userd every 30 s; this port does so every 10 s
// and also right away when a game is added or removed (RoomServer.sendStatusUpdate).
export const ROOM_STATUS_UPDATE_INTERVAL_SECONDS = 10;

// users_new/main.c: TICKS_BEFORE_UPDATING_ROOM_LIST - send_room_list_to_rooms(FALSE), called on
// every room status update, only actually re-sends the room list once this long has passed
// since the last send (a room registering forces one regardless).
export const ROOM_LIST_UPDATE_INTERVAL_SECONDS = 45;
