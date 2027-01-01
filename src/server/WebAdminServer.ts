/**
 * The web-admin listener: userd's side of the account-administration protocol driven by webadmin/cli.ts (this port's
 * stand-in for webd_new).
 *
 * There is no login/handshake on this socket at all - reaching this port is fully
 * privileged, exactly like the original. What gates it instead is
 * the original's connection-level check, valid_remote_host(): only peers on a trusted network
 * (net/trustedNetworks.ts) are accepted at all. Still keep it firewalled.
 */

import { createServer, Server } from 'net';
import { ShortHeaderConnection } from '../net/ShortHeaderConnection';
import { resolvedPort } from '../net/resolvedPort';
import { isTrustedHost, LOOPBACK_SUBNET } from '../net/trustedNetworks';
import type { DbContext } from './DbContext';
import type { RoomLinkServer } from './RoomLinkServer';
import { MAXIMUM_ORDER_MEMBERS } from '../db/constants';
import { resetScoreSets } from '../db/scoreSets';
import { unlockPlayer } from '../db/bans';
import { lockAndEject } from './banPlayer';
import { joinOrder } from '../db/orderMembership';
import { resetGameTypeScores, resetGameTypeTargetFromSelector } from '../db/resetGameType';
import {
  buildSimpleWebResponse,
  buildWebResponse,
  decodeAnnounceRequest,
  decodeBootPlayerFromOrderRequest,
  decodeChangeMotdRequest,
  decodeChangePasswordRequest,
  decodeCreateOrderRequest,
  decodeJoinOrderRequest,
  decodeLeaveOrderRequest,
  decodeLockAccountRequest,
  decodeLoginOnlyRequest,
  decodeNewUserRequest,
  decodeOrderNameOnlyRequest,
  decodeQueryOrderRequest,
  decodeResetGameTypeRequest,
  encodeNewUserResponse,
  encodeQueryMotdResponse,
  encodeQueryOrderResponse,
  responseTypeFor,
} from '../protocol/webAdmin/packets';
import { WEB_SERVER_RESPONSE_PACKET_TYPE } from '../protocol/webAdmin/constants';
import { WebOperationCode, WebRequestType } from '../types';
import type { Ipv4Subnet, RawPacket, ListenerErrorHandler } from '../types';
import { watchListenerErrors } from '../net/listenerErrors';

// The original's message for a login that isn't found, in la/ua/ra/bp (users_new/main.c).
const NO_SUCH_PLAYER = 'could not find a player with that login name';

/** A web-admin packet type for traffic capture: a request's name, or the response envelope. */
function webAdminTypeName(type: number): string {
  return type === WEB_SERVER_RESPONSE_PACKET_TYPE ? 'Response' : (WebRequestType[type] ?? `Unknown(${type})`);
}

export class WebAdminServer {
  private readonly server: Server;
  /** Set by startMetaserver(): a listener error after listen goes to the fatal path (net/listenerErrors.ts). */
  onListenerError: ListenerErrorHandler | undefined;
  private readonly connections = new Set<ShortHeaderConnection>();
  private boundPort = 0;

  constructor(
    private readonly requestedPort: number,
    private readonly db: DbContext,
    private readonly roomLinkServer: RoomLinkServer,
    /** valid_remote_host()'s allow-list (_web_client_type) - see RoomLinkServer's. */
    private readonly trustedNetworks: Ipv4Subnet[] = [LOOPBACK_SUBNET],
  ) {
    // noDelay: no Nagle, so a small reply isn't held back waiting on the previous packet's ACK.
    this.server = createServer({ noDelay: true }, (socket) => {
      if (!isTrustedHost(socket.remoteAddress, this.trustedNetworks)) {
        console.warn(`[web-admin] refused connection from untrusted host ${socket.remoteAddress}`);
        socket.destroy();
        return;
      }
      const conn = new ShortHeaderConnection(
        socket,
        (c, p) => this.handlePacket(c, p),
        (c, err) => console.error(`[web-admin ${c.id}] framing error: ${err.message}`),
        'web-admin',
        webAdminTypeName,
      );
      this.connections.add(conn);
      console.log(`[web-admin ${conn.id}] connected from ${conn.remoteAddress}`);
      socket.on('close', () => this.connections.delete(conn));
      socket.on('error', (err) => console.error(`[web-admin ${conn.id}] socket error: ${err.message}`));
    });
    watchListenerErrors(this.server, 'web admin', () => this.onListenerError);
  }

  /** The actual bound port - only meaningful after listen()'s callback has fired. */
  get port(): number {
    return this.boundPort;
  }

  /** `host`: see UserServer.listen(). */
  listen(host?: string): void {
    this.server.listen(this.requestedPort, host, () => {
      this.boundPort = resolvedPort(this.server);
      console.log(`userd listening on port ${this.boundPort} (web admin)`);
    });
  }

  /** net.Server.close() alone never closes already-open connections - see
   * UserServer.close()'s doc comment for why this destroys them explicitly. */
  close(): void {
    for (const conn of this.connections) conn.destroy();
    this.server.close();
  }

  private handlePacket(conn: ShortHeaderConnection, packet: RawPacket): void {
    const type = packet.type as WebRequestType;
    console.log(`[web-admin ${conn.id}] request type=${WebRequestType[type] ?? type}`);

    switch (type) {
      case WebRequestType.QueryMotd:
        conn.send(buildWebResponse(responseTypeFor(type), WebOperationCode.Success, encodeQueryMotdResponse(this.db.motd.get())));
        break;

      case WebRequestType.ChangeMotd: {
        const { motd, pushNow } = decodeChangeMotdRequest(packet.body);
        this.db.motd.set(motd);
        this.roomLinkServer.broadcastMotdChanged(motd);
        // pushNow is this port's own extension - the original change_motd never delivers to players already in a
        // room, only future joiners (see broadcastMotdChanged above).
        if (pushNow) this.roomLinkServer.broadcastAnnounce(motd);
        conn.send(buildSimpleWebResponse(type, true));
        break;
      }

      case WebRequestType.NewUser:
        this.handleNewUser(conn, type, packet.body);
        break;

      case WebRequestType.ChangePassword:
        this.handleChangePassword(conn, type, packet.body);
        break;

      case WebRequestType.CreateOrder:
        this.handleCreateOrder(conn, type, packet.body);
        break;

      case WebRequestType.JoinOrder:
        this.handleJoinOrder(conn, type, packet.body);
        break;

      case WebRequestType.LeaveOrder:
        this.handleLeaveOrder(conn, type, packet.body);
        break;

      case WebRequestType.UpdateOrderInformation:
        this.handleUpdateOrder(conn, type, packet.body);
        break;

      case WebRequestType.QueryOrderInformation:
        this.handleQueryOrder(conn, type, packet.body);
        break;

      case WebRequestType.BootPlayerFromOrder:
        this.handleBootPlayerFromOrder(conn, type, packet.body);
        break;

      case WebRequestType.LockAccount:
        this.handleLockAccount(conn, type, packet.body);
        break;

      case WebRequestType.UnlockAccount:
        this.handleUnlockAccount(conn, type, packet.body);
        break;

      case WebRequestType.ResetAccount:
        this.handleResetAccount(conn, type, packet.body);
        break;

      case WebRequestType.ResetGameType:
        this.handleResetGameType(conn, type, packet.body);
        break;

      case WebRequestType.ResetOrder:
        this.handleResetOrder(conn, type, packet.body);
        break;

      case WebRequestType.Announce: {
        // This port's own addition - request
        // types 0-14 above are the original's 15 webd_new commands; this 16th one isn't.
        const message = decodeAnnounceRequest(packet.body);
        this.roomLinkServer.broadcastAnnounce(message);
        conn.send(buildSimpleWebResponse(type, true));
        break;
      }

      default:
        console.log(`[web-admin ${conn.id}] unhandled request type ${packet.type}`);
    }
  }

  private handleNewUser(conn: ShortHeaderConnection, type: WebRequestType, body: Buffer): void {
    const { login, password } = decodeNewUserRequest(body);
    try {
      const player = this.db.players.create(login, password);
      conn.send(buildWebResponse(responseTypeFor(type), WebOperationCode.Success, encodeNewUserResponse(player.playerId)));
    } catch {
      // handle_new_user_packet (main.c:1544-1548): a failure carries player_id = NONE, not a
      // message.
      conn.send(buildWebResponse(responseTypeFor(type), WebOperationCode.Failure, encodeNewUserResponse(-1)));
    }
  }

  private handleChangePassword(conn: ShortHeaderConnection, type: WebRequestType, body: Buffer): void {
    const { login, newPassword } = decodeChangePasswordRequest(body);
    const player = this.db.players.findByLogin(login);
    if (!player) {
      conn.send(buildSimpleWebResponse(type, false, `The login ${login} is invalid.`));
      return;
    }
    player.password = newPassword;
    this.db.players.update(player);
    conn.send(buildSimpleWebResponse(type, true));
  }

  private handleCreateOrder(conn: ShortHeaderConnection, type: WebRequestType, body: Buffer): void {
    const req = decodeCreateOrderRequest(body);
    try {
      this.db.orders.create(req.name, req.maintenancePassword, req.memberPassword, req.url, req.contactEmail, req.motto);
      conn.send(buildSimpleWebResponse(type, true));
    } catch {
      conn.send(buildSimpleWebResponse(type, false, 'order already exists'));
    }
  }

  /** handle_join_order_packet (users_new/main.c:1665-1724): the checks and failure messages
   * in the original's order, including the MAXIMUM_ORDER_MEMBERS cap. */
  private handleJoinOrder(conn: ShortHeaderConnection, type: WebRequestType, body: Buffer): void {
    const req = decodeJoinOrderRequest(body);
    const fail = (message: string) => conn.send(buildSimpleWebResponse(type, false, message));

    const player = this.db.players.findByLogin(req.login);
    if (!player) return fail('login does not exist');
    if (player.password !== req.password) return fail('player password is incorrect');
    const order = this.db.orders.findByName(req.orderName);
    if (!order) return fail('order does not exist');
    if (this.db.players.membersOfOrder(order.orderId).length >= MAXIMUM_ORDER_MEMBERS) {
      return fail(`there are already ${MAXIMUM_ORDER_MEMBERS} members in the order`);
    }
    if (order.memberPassword !== req.memberPassword) return fail('the member password is incorrect');
    try {
      joinOrder(this.db.players, order, player);
    } catch (err) {
      return fail((err as Error).message);
    }
    conn.send(buildSimpleWebResponse(type, true));
  }

  private handleLeaveOrder(conn: ShortHeaderConnection, type: WebRequestType, body: Buffer): void {
    const { login, password } = decodeLeaveOrderRequest(body);
    const fail = (message: string) => conn.send(buildSimpleWebResponse(type, false, message));
    const player = this.db.players.findByLogin(login);
    if (!player) return fail('could not find any such player');
    if (player.password !== password) return fail('incorrect password');
    player.orderIndex = 0;
    this.db.players.update(player);
    conn.send(buildSimpleWebResponse(type, true));
  }

  private handleUpdateOrder(conn: ShortHeaderConnection, type: WebRequestType, body: Buffer): void {
    const req = decodeCreateOrderRequest(body); // same 6-field shape as create_order
    const fail = (message: string) => conn.send(buildSimpleWebResponse(type, false, message));
    const order = this.db.orders.findByName(req.name);
    if (!order) return fail('could not find an order by that name');
    if (order.maintenancePassword !== req.maintenancePassword) return fail('incorrect order password');
    order.memberPassword = req.memberPassword;
    order.url = req.url;
    order.contactEmail = req.contactEmail;
    order.motto = req.motto;
    this.db.orders.update(order);
    conn.send(buildSimpleWebResponse(type, true));
  }

  private handleQueryOrder(conn: ShortHeaderConnection, type: WebRequestType, body: Buffer): void {
    const orderName = decodeQueryOrderRequest(body);
    const order = this.db.orders.findByName(orderName);
    if (!order) {
      // failure_reason is never assigned here in the original, so it's the empty string
      // (main.c:1848-1882).
      conn.send(buildWebResponse(responseTypeFor(type), WebOperationCode.Failure, Buffer.from('\0')));
      return;
    }
    conn.send(
      buildWebResponse(
        responseTypeFor(type),
        WebOperationCode.Success,
        encodeQueryOrderResponse({
          memberPassword: order.memberPassword,
          url: order.url,
          contactEmail: order.contactEmail,
          motto: order.motto,
        }),
      ),
    );
  }

  private handleBootPlayerFromOrder(conn: ShortHeaderConnection, type: WebRequestType, body: Buffer): void {
    const req = decodeBootPlayerFromOrderRequest(body);
    // handle_boot_player_from_order_packet's checks, in order (main.c:1917-1926).
    const fail = (message: string) => conn.send(buildSimpleWebResponse(type, false, message));
    const order = this.db.orders.findByName(req.orderName);
    if (!order) return fail('could not find an order with that name');
    if (order.maintenancePassword !== req.maintenancePassword) return fail('incorrect order maintenance password');
    const player = this.db.players.findByLogin(req.login);
    if (!player) return fail(NO_SUCH_PLAYER);
    if (player.orderIndex !== order.orderId) return fail('that player is not in your order!');
    player.orderIndex = 0;
    this.db.players.update(player);
    conn.send(buildSimpleWebResponse(type, true));
  }

  private handleLockAccount(conn: ShortHeaderConnection, type: WebRequestType, body: Buffer): void {
    const { banDurationSeconds, login } = decodeLockAccountRequest(body);
    const player = this.db.players.findByLogin(login);
    if (!player) {
      conn.send(buildSimpleWebResponse(type, false, NO_SUCH_PLAYER));
      return;
    }
    const failure = lockAndEject(this.db, this.roomLinkServer, player, banDurationSeconds);
    if (failure) {
      conn.send(buildSimpleWebResponse(type, false, failure));
      return;
    }
    conn.send(buildSimpleWebResponse(type, true));
  }

  private handleUnlockAccount(conn: ShortHeaderConnection, type: WebRequestType, body: Buffer): void {
    const login = decodeLoginOnlyRequest(body);
    const player = this.db.players.findByLogin(login);
    if (!player) {
      conn.send(buildSimpleWebResponse(type, false, NO_SUCH_PLAYER));
      return;
    }
    unlockPlayer(player);
    this.db.players.update(player);
    conn.send(buildSimpleWebResponse(type, true));
  }

  private handleResetAccount(conn: ShortHeaderConnection, type: WebRequestType, body: Buffer): void {
    const login = decodeLoginOnlyRequest(body);
    const player = this.db.players.findByLogin(login);
    if (!player) {
      conn.send(buildSimpleWebResponse(type, false, NO_SUCH_PLAYER));
      return;
    }
    resetScoreSets(player); // every game's: the binary request names none
    this.db.players.update(player, { kind: 'reset', actor: actorOf(conn) });
    conn.send(buildSimpleWebResponse(type, true));
  }

  /** reset_game_type_packet: `order` is a selector, not an id - nonzero resets the game
   * type for every order, zero for every player (users_new/main.c:2091-2094). See
   * db/resetGameType.ts. */
  private handleResetGameType(conn: ShortHeaderConnection, type: WebRequestType, body: Buffer): void {
    const req = decodeResetGameTypeRequest(body);
    const target = resetGameTypeTargetFromSelector(req.order);
    if (!resetGameTypeScores(this.db.players, this.db.orders, target, req.gameType, actorOf(conn))) {
      // The original's failure carries no data at all (main.c:2099).
      conn.send(buildWebResponse(responseTypeFor(type), WebOperationCode.Failure));
      return;
    }
    conn.send(buildSimpleWebResponse(type, true));
  }

  private handleResetOrder(conn: ShortHeaderConnection, type: WebRequestType, body: Buffer): void {
    const orderName = decodeOrderNameOnlyRequest(body);
    const order = this.db.orders.findByName(orderName);
    if (!order) {
      conn.send(buildSimpleWebResponse(type, false, 'could not find an order with that name'));
      return;
    }
    resetScoreSets(order);
    this.db.orders.update(order, { kind: 'reset', actor: actorOf(conn) });
    conn.send(buildSimpleWebResponse(type, true));
  }
}

/** Who a score revision names for a reset over this socket, which has no login: the peer. */
function actorOf(conn: ShortHeaderConnection): string {
  return `webadmin ${conn.remoteAddress}`;
}
