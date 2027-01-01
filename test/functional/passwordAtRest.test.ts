/**
 * Passwords are encrypted at rest without changing anything on the wire: every way a password
 * gets into the database (binary web admin, HTML web admin) leaves only ciphertext in its
 * column, and the stored password still logs in with both the MD5 and the plaintext
 * challenge, and comes back unchanged from get_order_info.'s
 * "Encryption at rest".
 */

import { api } from '../helpers/apiClient';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { join } from 'path';
import { withUserd } from '../helpers/testHarness';
import type { TestUserd } from '../helpers/testHarness';
import { login, LoginRejected } from '../helpers/flows';
import { sendWebRequest } from '../helpers/webAdminClient';
import {
  buildWebRequest,
  decodeQueryOrderResponse,
  encodeChangePasswordRequest,
  encodeCreateOrderRequest,
  encodeNewUserRequest,
  encodeQueryOrderRequest,
} from '../../src/protocol/webAdmin/packets';
import { WebOperationCode, WebRequestType } from '../../src/types';
import type { SecretColumnRow } from '../../src/types';

/** Every encrypted column of the live database, read straight from the file. */
function rawSecrets(userd: TestUserd): string[] {
  const db = new DatabaseSync(join(userd.dataDir, 'metaserver.db'), { readOnly: true });
  try {
    const players = db.prepare('SELECT id, password AS value FROM players').all() as unknown as SecretColumnRow[];
    const maintenance = db.prepare('SELECT id, maintenance_password AS value FROM orders').all() as unknown as SecretColumnRow[];
    const member = db.prepare('SELECT id, member_password AS value FROM orders').all() as unknown as SecretColumnRow[];
    return [...players, ...maintenance, ...member].map((row) => row.value);
  } finally {
    db.close();
  }
}

function assertNoPlaintext(userd: TestUserd, plaintexts: string[]): void {
  const secrets = rawSecrets(userd);
  assert.ok(secrets.length > 0);
  for (const secret of secrets) {
    assert.match(secret, /^v1:/);
    for (const plain of plaintexts) assert.ok(!secret.includes(plain), `a stored column contains "${plain}"`);
  }
}

async function assertLogsIn(userd: TestUserd, username: string, password: string): Promise<void> {
  for (const maxAuthentication of [2, 0]) {
    const result = await login(userd.userServer.port, { username, password, maxAuthentication });
    result.client.destroy();
  }
}

async function assertLoginRejected(userd: TestUserd, username: string, password: string): Promise<void> {
  for (const maxAuthentication of [2, 0]) {
    await assert.rejects(login(userd.userServer.port, { username, password, maxAuthentication }), LoginRejected);
  }
}

test('binary web admin new_user / change_password store ciphertext; MD5 and plaintext logins still work', async () => {
  await withUserd({}, async (userd) => {
    const port = userd.webAdminServer.port;
    const created = await sendWebRequest(port, buildWebRequest(WebRequestType.NewUser, encodeNewUserRequest({ login: 'alice', password: 'firstpw' })));
    assert.equal(created.operationCode, WebOperationCode.Success);
    assertNoPlaintext(userd, ['firstpw']);
    await assertLogsIn(userd, 'alice', 'firstpw');

    const changed = await sendWebRequest(port, buildWebRequest(WebRequestType.ChangePassword, encodeChangePasswordRequest({ login: 'alice', newPassword: 'secondpw' })));
    assert.equal(changed.operationCode, WebOperationCode.Success);
    assertNoPlaintext(userd, ['firstpw', 'secondpw']);
    await assertLogsIn(userd, 'alice', 'secondpw');
    await assertLoginRejected(userd, 'alice', 'firstpw');
  });
});

test('binary web admin create_order stores ciphertext; get_order_info still returns the plaintext member password', async () => {
  await withUserd({}, async (userd) => {
    const port = userd.webAdminServer.port;
    const created = await sendWebRequest(
      port,
      buildWebRequest(
        WebRequestType.CreateOrder,
        encodeCreateOrderRequest({ name: 'Clan', maintenancePassword: 'bosspw', memberPassword: 'joinpw', url: '', contactEmail: '', motto: '' }),
      ),
    );
    assert.equal(created.operationCode, WebOperationCode.Success);
    assertNoPlaintext(userd, ['bosspw', 'joinpw']);

    const queried = await sendWebRequest(port, buildWebRequest(WebRequestType.QueryOrderInformation, encodeQueryOrderRequest('Clan')));
    assert.equal(queried.operationCode, WebOperationCode.Success);
    assert.equal(decodeQueryOrderResponse(queried.data).memberPassword, 'joinpw');
  });
});

test('API player and order writes store ciphertext; the player still logs in', async () => {
  await withUserd({}, async (userd) => {
    const created = await api(userd, 'POST', '/players', { login: 'bob', password: 'htmlpw' });
    assert.equal(created.status, 201);
    assert.equal(JSON.stringify(created.json).includes('htmlpw'), false, 'the API never returns a password');
    assertNoPlaintext(userd, ['htmlpw']);
    await assertLogsIn(userd, 'bob', 'htmlpw');

    assert.equal((await api(userd, 'POST', '/players/1/password', { password: 'changedpw' })).status, 200);
    assertNoPlaintext(userd, ['htmlpw', 'changedpw']);
    await assertLogsIn(userd, 'bob', 'changedpw');

    assert.equal((await api(userd, 'POST', '/orders', { name: 'Clan', maintenancePassword: 'htmlboss', memberPassword: 'htmljoin' })).status, 201);
    assertNoPlaintext(userd, ['htmlboss', 'htmljoin']);
    assert.equal(userd.db.orders.findByName('Clan')!.memberPassword, 'htmljoin');
  });
});

test('with password encryption off the columns hold plaintext and MD5 and plaintext logins work the same', async () => {
  await withUserd({ passwordEncryption: false }, async (userd) => {
    const port = userd.webAdminServer.port;
    const created = await sendWebRequest(port, buildWebRequest(WebRequestType.NewUser, encodeNewUserRequest({ login: 'alice', password: 'plainpw' })));
    assert.equal(created.operationCode, WebOperationCode.Success);
    assert.deepEqual(rawSecrets(userd), ['plainpw']);
    await assertLogsIn(userd, 'alice', 'plainpw');
    await assertLoginRejected(userd, 'alice', 'wrongpw');
  });
});
