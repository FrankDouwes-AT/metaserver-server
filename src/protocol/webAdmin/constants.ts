/**
 * Constants for the web-admin protocol (webd_new <-> userd's web socket), ported from
 * common/web_server_packets.h.
 */

export const WEB_SERVER_RESPONSE_PACKET_TYPE = 100;
/** response_type = request_type + WEB_RESPONSE_TYPE_OFFSET (webd_new.c's RESPONSE_TYPE_DIFFERENCE). */
export const WEB_RESPONSE_TYPE_OFFSET = 101;
