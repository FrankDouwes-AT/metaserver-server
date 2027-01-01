/**
 * The web-admin protocol (webd_new<->userd's web socket)
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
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
  decodeNewUserResponse,
  decodeOrderNameOnlyRequest,
  decodeQueryMotdResponse,
  decodeQueryOrderRequest,
  decodeQueryOrderResponse,
  decodeResetGameTypeRequest,
  decodeWebResponse,
  encodeAnnounceRequest,
  encodeBootPlayerFromOrderRequest,
  encodeChangeMotdRequest,
  encodeChangePasswordRequest,
  encodeCreateOrderRequest,
  encodeJoinOrderRequest,
  encodeLeaveOrderRequest,
  encodeLockAccountRequest,
  encodeLoginOnlyRequest,
  encodeNewUserRequest,
  encodeNewUserResponse,
  encodeQueryMotdResponse,
  encodeQueryOrderRequest,
  encodeQueryOrderResponse,
  encodeResetGameTypeRequest,
} from '../../../src/protocol/webAdmin/packets';
import { WEB_SERVER_RESPONSE_PACKET_TYPE } from '../../../src/protocol/webAdmin/constants';
import { PacketWriter } from '../../../src/protocol/binary';
import { WebOperationCode, WebRequestType } from '../../../src/types';


test('new_user request/response round trip', () => {
  assert.deepEqual(decodeNewUserRequest(encodeNewUserRequest({ login: 'alice', password: 'hunter2' })), {
    login: 'alice',
    password: 'hunter2',
  });
  assert.equal(decodeNewUserResponse(encodeNewUserResponse(42)), 42);
});

test('change_password request round trip', () => {
  assert.deepEqual(decodeChangePasswordRequest(encodeChangePasswordRequest({ login: 'alice', newPassword: 'new' })), {
    login: 'alice',
    newPassword: 'new',
  });
});

test('create_order / update_order (same 6-field shape) request round trip', () => {
  const data = { name: 'Order', maintenancePassword: 'm', memberPassword: 'j', url: 'http://x', contactEmail: 'a@b.c', motto: 'motto' };
  assert.deepEqual(decodeCreateOrderRequest(encodeCreateOrderRequest(data)), data);
});

test('join_order / leave_order request round trip', () => {
  const join = { orderName: 'Order', memberPassword: 'm', login: 'alice', password: 'p' };
  assert.deepEqual(decodeJoinOrderRequest(encodeJoinOrderRequest(join)), join);
  assert.deepEqual(decodeLeaveOrderRequest(encodeLeaveOrderRequest({ login: 'alice', password: 'p' })), {
    login: 'alice',
    password: 'p',
  });
});

test('query_order request/response round trip', () => {
  assert.equal(decodeQueryOrderRequest(encodeQueryOrderRequest('Order')), 'Order');
  const response = { memberPassword: 'm', url: 'http://x', contactEmail: 'a@b.c', motto: 'motto' };
  assert.deepEqual(decodeQueryOrderResponse(encodeQueryOrderResponse(response)), response);
});

test('boot_player_from_order request round trip', () => {
  const data = { orderName: 'Order', maintenancePassword: 'm', login: 'alice' };
  assert.deepEqual(decodeBootPlayerFromOrderRequest(encodeBootPlayerFromOrderRequest(data)), data);
});

test('lock_account: the one mixed binary+string request (long ban_duration then a string)', () => {
  const data = { banDurationSeconds: 86400, login: 'alice' };
  assert.deepEqual(decodeLockAccountRequest(encodeLockAccountRequest(data)), data);
});

test('unlock_account / reset_account / reset_order (single string) round trip', () => {
  assert.equal(decodeLoginOnlyRequest(encodeLoginOnlyRequest('alice')), 'alice');
});

test('reset_game_type: pure binary, no strings', () => {
  const data = { order: 3, gameType: 5 };
  assert.deepEqual(decodeResetGameTypeRequest(encodeResetGameTypeRequest(data)), data);
});

test('change_motd request / query_motd response round trip', () => {
  assert.deepEqual(decodeChangeMotdRequest(encodeChangeMotdRequest('hello')), { motd: 'hello', pushNow: false });
  assert.equal(decodeQueryMotdResponse(encodeQueryMotdResponse('hello')), 'hello');
});

test('change_motd request: pushNow (this port\'s own extension, no original field) round-trips, and defaults false for a body with no flag at all', () => {
  assert.deepEqual(decodeChangeMotdRequest(encodeChangeMotdRequest('hello', true)), { motd: 'hello', pushNow: true });
  assert.deepEqual(decodeChangeMotdRequest(encodeChangeMotdRequest('hello', false)), { motd: 'hello', pushNow: false });
  // A body encoded the original's exact one-string way still decodes.
  const motdOnlyBody = new PacketWriter().writeCString('hello').toBuffer();
  assert.deepEqual(decodeChangeMotdRequest(motdOnlyBody), { motd: 'hello', pushNow: false });
});

test('announce request round trip (this port\'s own addition, no original request type)', () => {
  assert.equal(decodeAnnounceRequest(encodeAnnounceRequest('server restarting soon')), 'server restarting soon');
});

test('response envelope: writes operation_code twice (the original\'s duplicated "unused" slot), both readable', () => {
  const packet = buildWebResponse(103, WebOperationCode.Success, Buffer.from('payload'));
  // header(4) + responseType(2) + operationCode(2) + dataLength(2) + duplicate operationCode(2) + payload(7)
  assert.equal(packet.length, 4 + 2 + 2 + 2 + 2 + 7);

  const body = packet.subarray(4);
  const envelope = decodeWebResponse(body);
  assert.equal(envelope.responseType, 103);
  assert.equal(envelope.operationCode, WebOperationCode.Success);
  assert.deepEqual(envelope.data, Buffer.from('payload'));
});

test('response envelope: outer packet type is always the generic 100, not the specific response type', () => {
  const packet = buildWebResponse(105, WebOperationCode.Failure);
  assert.equal(packet.readInt16BE(0), WEB_SERVER_RESPONSE_PACKET_TYPE);
});

test('buildSimpleWebResponse: success has no payload, failure carries the error message', () => {
  const success = decodeWebResponse(buildSimpleWebResponse(WebRequestType.ChangeMotd, true).subarray(4));
  assert.equal(success.operationCode, WebOperationCode.Success);
  assert.equal(success.data.length, 0);

  const failure = decodeWebResponse(buildSimpleWebResponse(WebRequestType.ChangeMotd, false, 'nope').subarray(4));
  assert.equal(failure.operationCode, WebOperationCode.Failure);
  assert.equal(failure.data.toString('ascii').replace(/\0+$/, ''), 'nope');
});

test('request decoders cut every string field to its record width, still splitting on the real NULs', () => {
  const long = (n: number) => 'x'.repeat(n);
  assert.deepEqual(decodeNewUserRequest(encodeNewUserRequest({ login: long(20), password: 'p'.repeat(20) })), {
    login: long(15),
    password: 'p'.repeat(15),
  });
  assert.deepEqual(
    decodeCreateOrderRequest(
      encodeCreateOrderRequest({
        name: long(40),
        maintenancePassword: long(20),
        memberPassword: long(20),
        url: long(200),
        contactEmail: long(200),
        motto: long(600),
      }),
    ),
    { name: long(31), maintenancePassword: long(15), memberPassword: long(15), url: long(127), contactEmail: long(127), motto: long(511) },
  );
  assert.equal(decodeLoginOnlyRequest(encodeLoginOnlyRequest(long(40))), long(15));
  assert.equal(decodeOrderNameOnlyRequest(encodeLoginOnlyRequest(long(40))), long(31));
  assert.equal(decodeLockAccountRequest(encodeLockAccountRequest({ banDurationSeconds: 5, login: long(40) })).login, long(15));
});
