/**
 * G30: an account or order created through the web admin starts every bucket's numerical
 * rank at count+1 (users_new/main.c:1533-1537, :1643-1647), so a brand-new account's Stats
 * screen shows "Rank N/N" straight away instead of "Rank 0/N" until the next timed rerank.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { withUserdRoom, withUserd } from '../helpers/testHarness';
import { joinRoom, login } from '../helpers/flows';
import { sendWebRequest } from '../helpers/webAdminClient';
import { buildWebRequest, encodeCreateOrderRequest, encodeNewUserRequest } from '../../src/protocol/webAdmin/packets';
import { decodePlayerInfoData, encodePlayerInfoQueryData } from '../../src/protocol/roomProtocol';
import { PacketType, WebOperationCode, WebRequestType } from '../../src/types';
import { myth2 } from '../helpers/scores';

test('an account created with new_user shows numerical rank count+1 in the Stats reply before any rerank, counting the players with the game', async () => {
  await withUserdRoom(async ({ userd, room }) => {
    for (const name of ['first', 'second']) {
      const created = await sendWebRequest(
        userd.webAdminServer.port,
        buildWebRequest(WebRequestType.NewUser, encodeNewUserRequest({ login: name, password: 'pw' })),
      );
      assert.equal(created.operationCode, WebOperationCode.Success);
    }

    // A player's set for a game is made at their first login with it, at the bottom of that game's ladder.
    const { client: firstClient } = await login(userd.userServer.port, { username: 'first', password: 'pw' });
    const { token, client: userdClient } = await login(userd.userServer.port, { username: 'second', password: 'pw' });
    const { playerId, client } = await joinRoom(room.playerPort, token, 'second');

    client.send(PacketType.PlayerInfoQuery, encodePlayerInfoQueryData({ requestedPlayerId: playerId }));
    const reply = decodePlayerInfoData((await client.waitFor(PacketType.PlayerInfo)).body);
    assert.equal(reply.rankedScore.numericalRank, 2);
    assert.equal(reply.unrankedScore.numericalRank, 2);
    assert.ok(reply.rankedScoresByGameType.every((s) => s.numericalRank === 2));
    assert.equal(reply.totalRankedPlayers, 2);

    client.end();
    userdClient.end();
    firstClient.end();
  });
});

test('an order created with create_order starts every bucket at numerical rank count+1', async () => {
  await withUserd({}, async (userd) => {
    for (const name of ['Order A', 'Order B']) {
      const created = await sendWebRequest(
        userd.webAdminServer.port,
        buildWebRequest(
          WebRequestType.CreateOrder,
          encodeCreateOrderRequest({ name, maintenancePassword: 'maint', memberPassword: 'member', url: '', contactEmail: '', motto: '' }),
        ),
      );
      assert.equal(created.operationCode, WebOperationCode.Success);
    }

    const order = userd.db.orders.findByName('Order B')!;
    for (const s of [myth2(order).unrankedScore, myth2(order).rankedScore, ...myth2(order).rankedScoresByGameType]) {
      assert.equal(s.numericalRank, 2);
    }
  });
});
