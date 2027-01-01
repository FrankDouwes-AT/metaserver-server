// ---------------------------------------------------------------------------------------
// Web admin protocol (common/web_server_packets.h, webd_new <-> userd's web socket) - 4-byte
// room_packet_header framing, same as the room-link protocol.
// ---------------------------------------------------------------------------------------

export enum WebRequestType {
  QueryMotd = 0,
  ChangeMotd,
  NewUser,
  ChangePassword,
  CreateOrder,
  JoinOrder,
  LeaveOrder,
  UpdateOrderInformation,
  QueryOrderInformation,
  BootPlayerFromOrder,
  LockAccount,
  UnlockAccount,
  ResetAccount,
  ResetGameType,
  ResetOrder,
  /** This port's own addition - request types
   * 0-14 above are exactly the original's 15 webd_new commands; this is a 16th, port-only one. */
  Announce,
}

export enum WebOperationCode {
  Failure = 0,
  Success = 1,
}

/** The envelope every response is wrapped in - see build_web_server_response_packet() in
 * (the original writes operation_code twice, once into an "unused"
 * slot; this port only models the meaningful fields). */
export interface WebResponseEnvelope {
  responseType: number;
  operationCode: WebOperationCode;
  data: Buffer;
}

/** `change_motd`'s request body. `pushNow` is this port's own extension (a second field the
 * original's single-string `change_motd_packet` doesn't have) - defaults to false, so a
 * request built without it (the original's exact one-string layout) still decodes correctly.
 * */
export interface ChangeMotdRequest {
  motd: string;
  pushNow: boolean;
}

export interface NewUserRequest {
  login: string;
  password: string;
}

export interface ChangePasswordRequest {
  login: string;
  newPassword: string;
}

export interface CreateOrderRequest {
  name: string;
  maintenancePassword: string;
  memberPassword: string;
  url: string;
  contactEmail: string;
  motto: string;
}

export interface JoinOrderRequest {
  orderName: string;
  memberPassword: string;
  login: string;
  password: string;
}

export interface LeaveOrderRequest {
  login: string;
  password: string;
}

export interface QueryOrderInformationResponse {
  memberPassword: string;
  url: string;
  contactEmail: string;
  motto: string;
}

export interface BootPlayerFromOrderRequest {
  orderName: string;
  maintenancePassword: string;
  login: string;
}

export interface LockAccountRequest {
  banDurationSeconds: number;
  login: string;
}

/** reset_game_type_packet: `order` is a SELECTOR, not an order id (the original's
 * handle_reset_game_type_packet, users_new/main.c:2091-2094) - nonzero resets `gameType` for
 * every order, zero for every player. See db/resetGameType.ts. */
export interface ResetGameTypeRequest {
  order: number;
  gameType: number;
}

/** Whose per-game-type scores db/resetGameType.ts zeroes. */
export enum ResetGameTypeTarget {
  Players,
  Orders,
}
