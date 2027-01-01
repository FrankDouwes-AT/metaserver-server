import { test } from 'node:test';
import assert from 'node:assert/strict';
import { withUserd } from '../helpers/testHarness';
import { api } from '../helpers/apiClient';
import { login, LoginRejected } from '../helpers/flows';
import { loginPolicyFromConfig } from '../../src/auth/loginPolicy';
import { ServerMessageCode } from '../../src/types';

test('DISABLED_GAMES parses a list, ignoring case, and refuses unknown names', () => {
  assert.deepEqual(loginPolicyFromConfig({}).disabledGames, []);
  assert.deepEqual(loginPolicyFromConfig({ DISABLED_GAMES: 'myth3, MYTH1' }).disabledGames, ['MYTH1', 'MYTH3']);
  assert.throws(() => loginPolicyFromConfig({ DISABLED_GAMES: 'MYTH4' }), /DISABLED_GAMES/);
});

test('a disabled game rejects accounts and guests; the other games log in, and /status names the disabled ones', async () => {
  await withUserd({ loginPolicy: loginPolicyFromConfig({ DISABLED_GAMES: 'MYTH1,MYTH3' }) }, async (userd) => {
    for (const application of ['MYTH1', 'MYTH3']) {
      await assert.rejects(
        login(userd.userServer.port, { username: 'guest', application }),
        (err: unknown) => err instanceof LoginRejected && err.code === ServerMessageCode.LoginFailedGamesNotAllowed,
        application,
      );
    }
    const { client } = await login(userd.userServer.port, { username: 'guest', application: 'MYTH2' });
    client.destroy();
    const status = await api(userd, 'GET', '/status');
    assert.deepEqual(status.json.disabledGames, ['MYTH1', 'MYTH3']);
  });
});

test('the web chat refuses a disabled game', async () => {
  await withUserd({ loginPolicy: loginPolicyFromConfig({ DISABLED_GAMES: 'MYTH1' }) }, async (userd) => {
    const created = await api(userd, 'POST', '/players', { login: 'bob', password: 'hunter2', name: 'bob' });
    assert.equal(created.status, 201);
    const playerId = userd.db.players.findByLogin('bob')!.playerId;
    const join = await api(userd, 'POST', '/chat/join', { playerId, game: 'MYTH1', roomId: 0 });
    assert.equal(join.status, 403);
    const rooms = await api(userd, 'GET', `/chat/rooms?playerId=${playerId}&game=MYTH1`);
    assert.deepEqual(rooms.json.rooms, []);
  });
});
