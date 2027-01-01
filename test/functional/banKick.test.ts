/**
 * G52 (porting-status.md): a ban removes the player from their room at once, and an old token
 * can't get back in. Not in rev74, which only refuses the next login.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { withUserdRoom, waitUntil } from '../helpers/testHarness';
import type { TestUserd } from '../helpers/testHarness';
import { hostGame, joinAs, joinRoom, login, roomLinkBarrier } from '../helpers/flows';
import { ProtocolClient } from '../helpers/protocolClient';
import { sendWebRequest } from '../helpers/webAdminClient';
import { decodeMessageOfTheDayData, decodeYouJustGotBlammedSuckaData } from '../../src/protocol/packets';
import { buildWebRequest, encodeLockAccountRequest } from '../../src/protocol/webAdmin/packets';
import { decodeGameListData, decodePlayerListData, encodeRoomLoginData } from '../../src/protocol/roomProtocol';
import { api } from '../helpers/apiClient';
import { ListVerb, PacketType, WebOperationCode, WebRequestType } from '../../src/types';

const LOCKED = 'Your account has been locked.';

async function banWithBinaryAdmin(userd: TestUserd, login: string): Promise<void> {
  const result = await sendWebRequest(userd.webAdminServer.port, buildWebRequest(WebRequestType.LockAccount, encodeLockAccountRequest({ banDurationSeconds: 3600, login })));
  assert.equal(result.operationCode, WebOperationCode.Success);
}

async function banWithApi(userd: TestUserd, playerId: number): Promise<void> {
  const response = await api(userd, 'POST', `/players/${playerId}/ban`, { seconds: 3600 });
  assert.equal(response.status, 200);
}

const BAN_PATHS: [string, (userd: TestUserd, login: string, playerId: number) => Promise<void>][] = [
  ['the binary web admin', (userd, name) => banWithBinaryAdmin(userd, name)],
  ['the JSON API', (userd, _name, playerId) => banWithApi(userd, playerId)],
];

for (const [label, ban] of BAN_PATHS) {
  test(`a ban from ${label} removes a client from its room at once, with the message, and takes its game off the list`, async () => {
    await withUserdRoom(async ({ userd, room }) => {
      const alice = await joinAs(userd, room.playerPort, 'alice');
      const bob = await joinAs(userd, room.playerPort, 'bob');
      alice.client.discardQueued(PacketType.PlayerList);
      await hostGame(bob, [bob.playerId]);
      await alice.client.waitFor(PacketType.GameList);

      await ban(userd, 'bob', bob.playerId);

      assert.equal(decodeYouJustGotBlammedSuckaData((await bob.client.waitFor(PacketType.YouJustGotBlammedSucka)).body), LOCKED);
      assert.equal(decodeMessageOfTheDayData((await bob.client.waitFor(PacketType.MessageOfTheDay)).body), LOCKED);
      // Other PlayerList pushes (a caste Change after the self-lookup) may come first.
      for (;;) {
        const entries = decodePlayerListData((await alice.client.waitFor(PacketType.PlayerList)).body);
        if (entries.some((e) => e.verb === ListVerb.Delete && e.player.playerId === bob.playerId)) break;
      }
      const gone = decodeGameListData((await alice.client.waitFor(PacketType.GameList)).body);
      assert.equal(gone[0]!.verb, ListVerb.Delete);
      assert.equal(room.clients.has(bob.playerId), false);
      await waitUntil(() => bob.client.closed);
    });
  });
}

test('a banned client with a still-valid token is kicked on entry and never shown to the room', async () => {
  await withUserdRoom(async ({ userd, room }) => {
    const alice = await joinAs(userd, room.playerPort, 'alice');
    alice.client.discardQueued(PacketType.PlayerList);
    userd.db.players.create('bob', 'pw');
    const { token } = await login(userd.userServer.port, { username: 'bob', password: 'pw' });
    await banWithBinaryAdmin(userd, 'bob');

    const client = await ProtocolClient.connect(room.playerPort);
    client.send(PacketType.RoomLogin, encodeRoomLoginData({ token, name: 'bob' }));
    assert.equal(decodeYouJustGotBlammedSuckaData((await client.waitFor(PacketType.YouJustGotBlammedSucka)).body), LOCKED);
    await waitUntil(() => client.closed);

    await roomLinkBarrier(alice);
    const seen: number[] = [];
    alice.client.discardQueued(PacketType.PlayerList, (packet) => {
      for (const entry of decodePlayerListData(packet.body)) seen.push(entry.player.playerId);
      return true;
    });
    assert.equal(seen.includes(userd.db.players.findByLogin('bob')!.playerId), false);
    assert.equal(userd.db.onlinePlayerIds.has(userd.db.players.findByLogin('bob')!.playerId), false);
  });
});

test('an expired ban is lifted when the client enters a room', async () => {
  await withUserdRoom(async ({ userd, room }) => {
    const bob = userd.db.players.create('bob', 'pw');
    const { token } = await login(userd.userServer.port, { username: 'bob', password: 'pw' });
    bob.isBanned = true;
    bob.bannedTime = Math.floor(Date.now() / 1000) - 7200;
    bob.banDuration = 3600;
    userd.db.players.update(bob);

    const joined = await joinRoom(room.playerPort, token, 'bob');
    await roomLinkBarrier(joined);
    assert.equal(userd.db.players.findByLogin('bob')!.isBanned, false);
    assert.equal(room.clients.has(joined.playerId), true);
  });
});
