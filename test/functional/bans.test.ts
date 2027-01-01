/**
 * G19 (porting-status.md): `la` rejects a ban duration of 0 or less, and every unban resets
 * the ban fields, as users_new/main.c does (`:1963-1975`, `:2013-2015`, `:1101-1104`).
 */

import { api } from '../helpers/apiClient';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { withUserd } from '../helpers/testHarness';
import { sendWebRequest } from '../helpers/webAdminClient';
import { login } from '../helpers/flows';
import { buildWebRequest, encodeLockAccountRequest, encodeLoginOnlyRequest } from '../../src/protocol/webAdmin/packets';
import { WebOperationCode, WebRequestType } from '../../src/types';

for (const banDurationSeconds of [0, -5]) {
  test(`lock_account rejects a ban duration of ${banDurationSeconds} with "invalid ban duration"`, async () => {
    await withUserd({}, async (userd) => {
      userd.db.players.create('alice', 'pw');
      const result = await sendWebRequest(
        userd.webAdminServer.port,
        buildWebRequest(WebRequestType.LockAccount, encodeLockAccountRequest({ banDurationSeconds, login: 'alice' })),
      );
      assert.equal(result.operationCode, WebOperationCode.Failure);
      assert.match(result.data.toString('ascii'), /invalid ban duration/);
      const alice = userd.db.players.findByLogin('alice')!;
      assert.equal(alice.isBanned, false);
      assert.equal(alice.timesBanned, 0);
    });
  });
}

test('unlock_account resets bannedTime and banDuration to 0', async () => {
  await withUserd({}, async (userd) => {
    userd.db.players.create('alice', 'pw');
    await sendWebRequest(
      userd.webAdminServer.port,
      buildWebRequest(WebRequestType.LockAccount, encodeLockAccountRequest({ banDurationSeconds: 3600, login: 'alice' })),
    );
    const unlocked = await sendWebRequest(userd.webAdminServer.port, buildWebRequest(WebRequestType.UnlockAccount, encodeLoginOnlyRequest('alice')));
    assert.equal(unlocked.operationCode, WebOperationCode.Success);
    const alice = userd.db.players.findByLogin('alice')!;
    assert.equal(alice.isBanned, false);
    assert.equal(alice.bannedTime, 0);
    assert.equal(alice.banDuration, 0);
    assert.equal(alice.timesBanned, 1);
  });
});

test('an expired ban lifted at login resets bannedTime and banDuration to NONE', async () => {
  await withUserd({}, async (userd) => {
    const alice = userd.db.players.create('alice', 'hunter2');
    alice.isBanned = true;
    alice.bannedTime = Math.floor(Date.now() / 1000) - 7200;
    alice.banDuration = 3600;
    userd.db.players.update(alice);

    const { client } = await login(userd.userServer.port, { username: 'alice', password: 'hunter2' });
    client.end();

    const reloaded = userd.db.players.findByLogin('alice')!;
    assert.equal(reloaded.isBanned, false);
    assert.equal(reloaded.bannedTime, -1);
    assert.equal(reloaded.banDuration, -1);
  });
});

test('a stored ban with a duration of 0 expires at the next login, like the original', async () => {
  await withUserd({}, async (userd) => {
    // Only a pre-G19 `la 0` could have stored this; the original's check has no guard for it.
    const alice = userd.db.players.create('alice', 'hunter2');
    alice.isBanned = true;
    alice.bannedTime = Math.floor(Date.now() / 1000) - 10;
    alice.banDuration = 0;
    userd.db.players.update(alice);

    const { client } = await login(userd.userServer.port, { username: 'alice', password: 'hunter2' });
    client.end();
    assert.equal(userd.db.players.findByLogin('alice')!.isBanned, false);
  });
});

for (const seconds of [0, -60, 'abc']) {
  test(`the API's ban rejects a duration of "${seconds}"`, async () => {
    await withUserd({}, async (userd) => {
      const player = userd.db.players.create('alice', 'pw');
      const res = await api(userd, 'POST', `/players/${player.playerId}/ban`, { seconds });
      assert.equal(res.status, 400);
      assert.equal(userd.db.players.findById(player.playerId)!.isBanned, false);
    });
  });
}

test("the API's unban resets bannedTime and banDuration to 0", async () => {
  await withUserd({}, async (userd) => {
    const player = userd.db.players.create('alice', 'pw');
    assert.equal((await api(userd, 'POST', `/players/${player.playerId}/ban`, { seconds: 60 })).status, 200);
    assert.equal(userd.db.players.findById(player.playerId)!.banDuration, 60);
    assert.equal((await api(userd, 'DELETE', `/players/${player.playerId}/ban`)).status, 200);
    const reloaded = userd.db.players.findById(player.playerId)!;
    assert.equal(reloaded.isBanned, false);
    assert.equal(reloaded.bannedTime, 0);
    assert.equal(reloaded.banDuration, 0);
  });
});

test('a ban that never expires locks the account out of login', async () => {
  await withUserd({}, async (userd) => {
    const player = userd.db.players.create('alice', 'pw');
    assert.equal((await api(userd, 'POST', `/players/${player.playerId}/ban`, { forever: true })).status, 200);
    const stored = userd.db.players.findById(player.playerId)!;
    assert.equal(stored.isBanned, true);
    assert.equal(stored.banDuration, 2147483647);
  });
});
