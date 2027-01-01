/**
 * G34: userd truncates every string field it takes from the wire to the width of the
 * record field it lands in, the way the original's `strncpy(dst, src, MAX + 1); dst[MAX] = 0`
 * does: login and password to 15, order name to 31, url and contact email to 127, motto to
 * 511 (users_new/main.c:1071-1072, :1515-1640, :1683-1699, :1741-1747, :1787-1813, :1853,
 * :1904-1915, :1958, :2008, :2050, :2118, :2724). Lookups use the truncated value too, so a
 * request naming an over-long login finds the account stored under its first 15 characters.
 */

import { api } from '../helpers/apiClient';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { waitUntil, withUserdRoom, withUserd } from '../helpers/testHarness';
import { joinRoom, login } from '../helpers/flows';
import { sendWebRequest } from '../helpers/webAdminClient';
import {
  buildWebRequest,
  decodeQueryOrderResponse,
  encodeBootPlayerFromOrderRequest,
  encodeChangePasswordRequest,
  encodeCreateOrderRequest,
  encodeJoinOrderRequest,
  encodeLeaveOrderRequest,
  encodeLockAccountRequest,
  encodeLoginOnlyRequest,
  encodeNewUserRequest,
  encodeQueryOrderRequest,
} from '../../src/protocol/webAdmin/packets';
import { decodePlayerSearchListData, encodePlayerSearchQueryData } from '../../src/protocol/roomProtocol';
import { PacketType, WebOperationCode, WebRequestType } from '../../src/types';
import type { WebResponseEnvelope } from '../../src/types';

const LONG_LOGIN = 'abcdefghijklmnopqrst'; // 20 characters
const LOGIN_15 = 'abcdefghijklmno';
const LONG_PASSWORD = 'PPPPPPPPPPPPPPPxyz'; // 18 characters
const PASSWORD_15 = 'PPPPPPPPPPPPPPP';
const LONG_ORDER = 'O'.repeat(31) + 'extra';
const ORDER_31 = 'O'.repeat(31);

function web(port: number, type: WebRequestType, body: Buffer): Promise<WebResponseEnvelope> {
  return sendWebRequest(port, buildWebRequest(type, body));
}

test('new_user stores login and password truncated to 15, and every login-keyed request finds the account by the truncated name', async () => {
  await withUserd({}, async (userd) => {
    const port = userd.webAdminServer.port;
    const created = await web(port, WebRequestType.NewUser, encodeNewUserRequest({ login: LONG_LOGIN, password: LONG_PASSWORD }));
    assert.equal(created.operationCode, WebOperationCode.Success);

    const player = userd.db.players.findByLogin(LOGIN_15);
    assert.ok(player, 'the account is stored under the first 15 characters of the login');
    assert.equal(player.password, PASSWORD_15);
    assert.equal(userd.db.players.findByLogin(LONG_LOGIN), undefined);

    // change_password: an over-long login and password are both cut to 15.
    const changed = await web(port, WebRequestType.ChangePassword, encodeChangePasswordRequest({ login: LONG_LOGIN, newPassword: 'NNNNNNNNNNNNNNNzz' }));
    assert.equal(changed.operationCode, WebOperationCode.Success);
    assert.equal(userd.db.players.findByLogin(LOGIN_15)!.password, 'NNNNNNNNNNNNNNN');

    // lock_account / unlock_account / reset_account look the login up truncated as well.
    const locked = await web(port, WebRequestType.LockAccount, encodeLockAccountRequest({ banDurationSeconds: 60, login: LONG_LOGIN }));
    assert.equal(locked.operationCode, WebOperationCode.Success);
    assert.equal(userd.db.players.findByLogin(LOGIN_15)!.isBanned, true);
    const unlocked = await web(port, WebRequestType.UnlockAccount, encodeLoginOnlyRequest(LONG_LOGIN));
    assert.equal(unlocked.operationCode, WebOperationCode.Success);
    assert.equal(userd.db.players.findByLogin(LOGIN_15)!.isBanned, false);
    const reset = await web(port, WebRequestType.ResetAccount, encodeLoginOnlyRequest(LONG_LOGIN));
    assert.equal(reset.operationCode, WebOperationCode.Success);
  });
});

test('create_order stores name to 31, passwords to 15, url and email to 127 and motto to 511, and order-keyed requests find it by the truncated name', async () => {
  await withUserd({}, async (userd) => {
    const port = userd.webAdminServer.port;
    const created = await web(
      port,
      WebRequestType.CreateOrder,
      encodeCreateOrderRequest({
        name: LONG_ORDER,
        maintenancePassword: 'M'.repeat(20),
        memberPassword: 'm'.repeat(20),
        url: 'u'.repeat(200),
        contactEmail: 'e'.repeat(200),
        motto: 'x'.repeat(600),
      }),
    );
    assert.equal(created.operationCode, WebOperationCode.Success);

    const order = userd.db.orders.findByName(ORDER_31);
    assert.ok(order, 'the order is stored under the first 31 characters of the name');
    assert.equal(order.maintenancePassword, 'M'.repeat(15));
    assert.equal(order.memberPassword, 'm'.repeat(15));
    assert.equal(order.url, 'u'.repeat(127));
    assert.equal(order.contactEmail, 'e'.repeat(127));
    assert.equal(order.motto, 'x'.repeat(511));

    // update_order_information: found by the truncated name and password, fields truncated.
    const updated = await web(
      port,
      WebRequestType.UpdateOrderInformation,
      encodeCreateOrderRequest({
        name: LONG_ORDER,
        maintenancePassword: 'M'.repeat(20),
        memberPassword: 'k'.repeat(20),
        url: 'v'.repeat(200),
        contactEmail: 'f'.repeat(200),
        motto: 'y'.repeat(600),
      }),
    );
    assert.equal(updated.operationCode, WebOperationCode.Success);
    const after = userd.db.orders.findByName(ORDER_31)!;
    assert.equal(after.memberPassword, 'k'.repeat(15));
    assert.equal(after.url, 'v'.repeat(127));
    assert.equal(after.contactEmail, 'f'.repeat(127));
    assert.equal(after.motto, 'y'.repeat(511));

    // query_order_information finds it by the truncated name.
    const queried = await web(port, WebRequestType.QueryOrderInformation, encodeQueryOrderRequest(LONG_ORDER));
    assert.equal(queried.operationCode, WebOperationCode.Success);
    assert.equal(decodeQueryOrderResponse(queried.data).memberPassword, 'k'.repeat(15));

    // join_order / boot_player_from_order / leave_order with over-long names and passwords.
    userd.db.players.create(LOGIN_15, PASSWORD_15);
    const joined = await web(
      port,
      WebRequestType.JoinOrder,
      encodeJoinOrderRequest({ orderName: LONG_ORDER, memberPassword: 'k'.repeat(20), login: LONG_LOGIN, password: LONG_PASSWORD }),
    );
    assert.equal(joined.operationCode, WebOperationCode.Success);
    assert.equal(userd.db.players.findByLogin(LOGIN_15)!.orderIndex, after.orderId);

    const booted = await web(
      port,
      WebRequestType.BootPlayerFromOrder,
      encodeBootPlayerFromOrderRequest({ orderName: LONG_ORDER, maintenancePassword: 'M'.repeat(20), login: LONG_LOGIN }),
    );
    assert.equal(booted.operationCode, WebOperationCode.Success);
    assert.equal(userd.db.players.findByLogin(LOGIN_15)!.orderIndex, 0);

    await web(
      port,
      WebRequestType.JoinOrder,
      encodeJoinOrderRequest({ orderName: LONG_ORDER, memberPassword: 'k'.repeat(20), login: LONG_LOGIN, password: LONG_PASSWORD }),
    );
    const left = await web(port, WebRequestType.LeaveOrder, encodeLeaveOrderRequest({ login: LONG_LOGIN, password: LONG_PASSWORD }));
    assert.equal(left.operationCode, WebOperationCode.Success);
    assert.equal(userd.db.players.findByLogin(LOGIN_15)!.orderIndex, 0);

    // reset_order finds it by the truncated name.
    const resetOrder = await web(port, WebRequestType.ResetOrder, encodeLoginOnlyRequest(LONG_ORDER));
    assert.equal(resetOrder.operationCode, WebOperationCode.Success);
  });
});

test('a player logging in with a login over 15 characters gets the account stored under the first 15 (main.c:1071-1072)', async () => {
  await withUserd({}, async (userd) => {
    const player = userd.db.players.create(LOGIN_15, 'pw');
    const { client, userId } = await login(userd.userServer.port, { username: LONG_LOGIN, password: 'pw' });
    assert.equal(userId, player.playerId);
    client.end();
  });
});

test('player search truncates the search string to 15 characters before matching (main.c:2724-2725)', async () => {
  await withUserdRoom(async ({ userd, room }) => {
    const target = userd.db.players.create(LOGIN_15, 'pw');
    userd.db.players.create('searcher', 'pw');

    const { token: targetToken, client: targetUserdClient } = await login(userd.userServer.port, { username: LOGIN_15, password: 'pw' });
    const { client: targetClient } = await joinRoom(room.playerPort, targetToken, LOGIN_15);
    await waitUntil(() => userd.db.onlinePlayerIds.has(target.playerId));

    const { token, client: askerUserdClient } = await login(userd.userServer.port, { username: 'searcher', password: 'pw' });
    const { client: askerClient } = await joinRoom(room.playerPort, token, 'searcher');

    // 'abcdefghijklmnoZZZ' only matches the login 'abcdefghijklmno' once it's cut to 15.
    askerClient.send(PacketType.PlayerSearchQuery, encodePlayerSearchQueryData(`${LOGIN_15}ZZZ`));
    const results = decodePlayerSearchListData((await askerClient.waitFor(PacketType.PlayerSearchList)).body);
    assert.equal(results.length, 1);
    assert.equal(results[0]!.playerId, target.playerId);

    askerClient.end();
    askerUserdClient.end();
    targetClient.end();
    targetUserdClient.end();
  }, {}, 1);
});

test('the API truncates the same fields as the web-admin protocol when creating and updating players and orders', async () => {
  await withUserd({}, async (userd) => {
    assert.equal((await api(userd, 'POST', '/players', { login: LONG_LOGIN, password: LONG_PASSWORD })).status, 201);
    const player = userd.db.players.findByLogin(LOGIN_15);
    assert.ok(player);
    assert.equal(player.password, PASSWORD_15);

    await api(userd, 'POST', `/players/${player.playerId}/password`, { password: 'NNNNNNNNNNNNNNNzz' });
    assert.equal(userd.db.players.findByLogin(LOGIN_15)!.password, 'NNNNNNNNNNNNNNN');

    await api(userd, 'POST', '/orders', {
      name: LONG_ORDER,
      maintenancePassword: 'M'.repeat(20),
      memberPassword: 'm'.repeat(20),
      url: 'u'.repeat(200),
      contactEmail: 'e'.repeat(200),
      motto: 'x'.repeat(600),
    });
    const order = userd.db.orders.findByName(ORDER_31);
    assert.ok(order);
    assert.equal(order.maintenancePassword, 'M'.repeat(15));
    assert.equal(order.memberPassword, 'm'.repeat(15));
    assert.equal(order.url, 'u'.repeat(127));
    assert.equal(order.contactEmail, 'e'.repeat(127));
    assert.equal(order.motto, 'x'.repeat(511));

    await api(userd, 'PATCH', `/orders/${order.orderId}`, {
      maintenancePassword: 'N'.repeat(20),
      memberPassword: 'k'.repeat(20),
      url: 'v'.repeat(200),
      contactEmail: 'f'.repeat(200),
      motto: 'y'.repeat(600),
    });
    const after = userd.db.orders.findById(order.orderId)!;
    assert.equal(after.maintenancePassword, 'N'.repeat(15));
    assert.equal(after.memberPassword, 'k'.repeat(15));
    assert.equal(after.url, 'v'.repeat(127));
    assert.equal(after.contactEmail, 'f'.repeat(127));
    assert.equal(after.motto, 'y'.repeat(511));
  });
});
