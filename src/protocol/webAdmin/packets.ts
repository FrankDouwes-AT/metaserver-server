/**
 * Encode/decode functions for the web-admin protocol. Shared by both ends: webadmin/cli.ts
 * (stands in for webd_new) encodes requests and decodes responses; server/WebAdminServer.ts
 * (userd's web socket) decodes requests and encodes responses.
 *
 * Every request decoder cuts each string to its record field's width, as the matching
 * handle_*_packet in users_new/main.c does (db/fieldLimits.ts). Unlike the original, the
 * fields are still split on their real NULs: after truncating, the original only skips
 * strlen(truncated) + 1 bytes, so an over-long field's tail is read as the next field.
 */

import { PacketReader, PacketWriter } from '../binary';
import { buildShortPacket } from '../shortHeader';
import { WEB_RESPONSE_TYPE_OFFSET, WEB_SERVER_RESPONSE_PACKET_TYPE } from './constants';
import {
  WebOperationCode,
  type BootPlayerFromOrderRequest,
  type ChangeMotdRequest,
  type ChangePasswordRequest,
  type CreateOrderRequest,
  type JoinOrderRequest,
  type LeaveOrderRequest,
  type LockAccountRequest,
  type NewUserRequest,
  type QueryOrderInformationResponse,
  type ResetGameTypeRequest,
  type WebRequestType,
  type WebResponseEnvelope,
} from '../../types';
import {
  truncateLogin,
  truncateOrderContactEmail,
  truncateOrderMotto,
  truncateOrderName,
  truncateOrderUrl,
  truncatePassword,
} from '../../db/fieldLimits';

function encodeCStrings(...values: string[]): Buffer {
  const w = new PacketWriter();
  for (const value of values) w.writeCString(value);
  return w.toBuffer();
}

function decodeCStrings(body: Buffer, count: number): string[] {
  const r = new PacketReader(body);
  const out: string[] = [];
  for (let i = 0; i < count; i++) out.push(r.readCString());
  return out;
}

export function buildWebRequest(type: WebRequestType, body: Buffer = Buffer.alloc(0)): Buffer {
  return buildShortPacket(type, body);
}

export function responseTypeFor(requestType: WebRequestType): number {
  return requestType + WEB_RESPONSE_TYPE_OFFSET;
}

// ---- change_motd / query_motd ----

// `pushNow` is this port's own extension of the original's single-string change_motd_packet
// - encoded as a trailing "1"/"0" string so a
// request built the original's way (motd only) still decodes with pushNow defaulting false.
export const encodeChangeMotdRequest = (motd: string, pushNow = false): Buffer => encodeCStrings(motd, pushNow ? '1' : '0');
export const decodeChangeMotdRequest = (body: Buffer): ChangeMotdRequest => {
  const [motd = '', pushNow = '0'] = decodeCStrings(body, 2);
  return { motd, pushNow: pushNow === '1' };
};
export const encodeQueryMotdResponse = (motd: string): Buffer => encodeCStrings(motd);
export const decodeQueryMotdResponse = (body: Buffer): string => decodeCStrings(body, 1)[0] ?? '';

// ---- announce - this port's own addition, no original request type ----

export const encodeAnnounceRequest = (message: string): Buffer => encodeCStrings(message);
export const decodeAnnounceRequest = (body: Buffer): string => decodeCStrings(body, 1)[0] ?? '';

// ---- new_user ----

export function encodeNewUserRequest(data: NewUserRequest): Buffer {
  return encodeCStrings(data.login, data.password);
}
export function decodeNewUserRequest(body: Buffer): NewUserRequest {
  const [login = '', password = ''] = decodeCStrings(body, 2);
  return { login: truncateLogin(login), password: truncatePassword(password) };
}
export const encodeNewUserResponse = (playerId: number): Buffer => new PacketWriter().writeInt32(playerId).toBuffer();
export const decodeNewUserResponse = (body: Buffer): number => new PacketReader(body).readInt32();

// ---- change_password ----

export function encodeChangePasswordRequest(data: ChangePasswordRequest): Buffer {
  return encodeCStrings(data.login, data.newPassword);
}
export function decodeChangePasswordRequest(body: Buffer): ChangePasswordRequest {
  const [login = '', newPassword = ''] = decodeCStrings(body, 2);
  return { login: truncateLogin(login), newPassword: truncatePassword(newPassword) };
}

// ---- create_order / update_order (same 6-field shape) ----

export function encodeCreateOrderRequest(data: CreateOrderRequest): Buffer {
  return encodeCStrings(data.name, data.maintenancePassword, data.memberPassword, data.url, data.contactEmail, data.motto);
}
export function decodeCreateOrderRequest(body: Buffer): CreateOrderRequest {
  const [name = '', maintenancePassword = '', memberPassword = '', url = '', contactEmail = '', motto = ''] = decodeCStrings(
    body,
    6,
  );
  return {
    name: truncateOrderName(name),
    maintenancePassword: truncatePassword(maintenancePassword),
    memberPassword: truncatePassword(memberPassword),
    url: truncateOrderUrl(url),
    contactEmail: truncateOrderContactEmail(contactEmail),
    motto: truncateOrderMotto(motto),
  };
}

// ---- join_order ----

export function encodeJoinOrderRequest(data: JoinOrderRequest): Buffer {
  return encodeCStrings(data.orderName, data.memberPassword, data.login, data.password);
}
export function decodeJoinOrderRequest(body: Buffer): JoinOrderRequest {
  const [orderName = '', memberPassword = '', login = '', password = ''] = decodeCStrings(body, 4);
  return {
    orderName: truncateOrderName(orderName),
    memberPassword: truncatePassword(memberPassword),
    login: truncateLogin(login),
    password: truncatePassword(password),
  };
}

// ---- leave_order ----

export function encodeLeaveOrderRequest(data: LeaveOrderRequest): Buffer {
  return encodeCStrings(data.login, data.password);
}
export function decodeLeaveOrderRequest(body: Buffer): LeaveOrderRequest {
  const [login = '', password = ''] = decodeCStrings(body, 2);
  return { login: truncateLogin(login), password: truncatePassword(password) };
}

// ---- query_order ----

export const encodeQueryOrderRequest = (orderName: string): Buffer => encodeCStrings(orderName);
export const decodeQueryOrderRequest = (body: Buffer): string => truncateOrderName(decodeCStrings(body, 1)[0] ?? '');

export function encodeQueryOrderResponse(data: QueryOrderInformationResponse): Buffer {
  return encodeCStrings(data.memberPassword, data.url, data.contactEmail, data.motto);
}
export function decodeQueryOrderResponse(body: Buffer): QueryOrderInformationResponse {
  const [memberPassword = '', url = '', contactEmail = '', motto = ''] = decodeCStrings(body, 4);
  return { memberPassword, url, contactEmail, motto };
}

// ---- boot_player_from_order ----

export function encodeBootPlayerFromOrderRequest(data: BootPlayerFromOrderRequest): Buffer {
  return encodeCStrings(data.orderName, data.maintenancePassword, data.login);
}
export function decodeBootPlayerFromOrderRequest(body: Buffer): BootPlayerFromOrderRequest {
  const [orderName = '', maintenancePassword = '', login = ''] = decodeCStrings(body, 3);
  return { orderName: truncateOrderName(orderName), maintenancePassword: truncatePassword(maintenancePassword), login: truncateLogin(login) };
}

// ---- lock_account (the one mixed binary+string request) ----

export function encodeLockAccountRequest(data: LockAccountRequest): Buffer {
  return Buffer.concat([new PacketWriter().writeInt32(data.banDurationSeconds).toBuffer(), Buffer.from(data.login + '\0', 'ascii')]);
}
export function decodeLockAccountRequest(body: Buffer): LockAccountRequest {
  const r = new PacketReader(body);
  const banDurationSeconds = r.readInt32();
  const login = truncateLogin(r.readCString());
  return { banDurationSeconds, login };
}

// ---- unlock_account / reset_account (single login) / reset_order (single order name) ----

export const encodeLoginOnlyRequest = (login: string): Buffer => encodeCStrings(login);
export const decodeLoginOnlyRequest = (body: Buffer): string => truncateLogin(decodeCStrings(body, 1)[0] ?? '');
/** reset_order's body is the same single string, but an order name: cut to 31, not 15
 * (users_new/main.c:2118-2119). */
export const decodeOrderNameOnlyRequest = (body: Buffer): string => truncateOrderName(decodeCStrings(body, 1)[0] ?? '');

// ---- reset_game_type (pure binary) ----

export function encodeResetGameTypeRequest(data: ResetGameTypeRequest): Buffer {
  return new PacketWriter().writeInt16(data.order).writeInt16(data.gameType).toBuffer();
}
export function decodeResetGameTypeRequest(body: Buffer): ResetGameTypeRequest {
  const r = new PacketReader(body);
  return { order: r.readInt16(), gameType: r.readInt16() };
}

// ---- response envelope ----

/** build_web_server_response_packet(): the original writes operation_code twice (once into
 * an "unused" slot) - reproduced here for wire fidelity even though nothing reads it back. */
export function buildWebResponse(responseType: number, operationCode: WebOperationCode, data: Buffer = Buffer.alloc(0)): Buffer {
  const body = new PacketWriter()
    .writeInt16(responseType)
    .writeInt16(operationCode)
    .writeInt16(data.length)
    .writeInt16(operationCode)
    .writeBytes(data)
    .toBuffer();
  return buildShortPacket(WEB_SERVER_RESPONSE_PACKET_TYPE, body);
}

export function decodeWebResponse(body: Buffer): WebResponseEnvelope {
  const r = new PacketReader(body);
  const responseType = r.readInt16();
  const operationCode = r.readInt16() as WebOperationCode;
  const dataLength = r.readInt16();
  r.readInt16(); // unused/duplicate operation_code slot
  const data = r.readBytes(dataLength);
  return { responseType, operationCode, data };
}

/** Convenience for the many commands whose only response payload is an error string on
 * failure and nothing on success. */
export function buildSimpleWebResponse(requestType: WebRequestType, success: boolean, errorMessage?: string): Buffer {
  const operationCode = success ? WebOperationCode.Success : WebOperationCode.Failure;
  const data = !success && errorMessage ? Buffer.from(errorMessage + '\0', 'ascii') : Buffer.alloc(0);
  return buildWebResponse(responseTypeFor(requestType), operationCode, data);
}
