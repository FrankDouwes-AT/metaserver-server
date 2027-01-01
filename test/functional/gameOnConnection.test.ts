/**
 * The game a client logs in with (MYTH1/MYTH2/MYTH3) travels userd -> token -> room, so
 * a game it hosts counts in that game's scores, "Where the game
 * comes from"). "MYTH" with no number is MYTH2.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { startTestRoom, withUserd } from '../helpers/testHarness';
import { hostGame, joinRoom, login } from '../helpers/flows';
import { LOGIN_APPLICATION_IS_DEMO_FLAG } from '../../src/protocol/constants';
import type { GameName } from '../../src/types';

const ROOMS = 'MYTH 0 0 0 -1 99 0';
const APPLICATIONS: [string, GameName][] = [
  ['MYTH1', 'MYTH1'],
  ['MYTH', 'MYTH2'],
  ['MYTH2', 'MYTH2'],
  ['MYTH3', 'MYTH3'],
];

test('the room sees the game of each login, account or guest, and a hosted game carries its host\'s', async () => {
  await withUserd({ roomsList: ROOMS }, async (userd) => {
    const room = await startTestRoom(userd, 0);
    try {
      for (const [application, game] of APPLICATIONS) {
        const name = `acc${application}`.toLowerCase();
        userd.db.players.create(name, 'pw');

        const account = await login(userd.userServer.port, { username: name, password: 'pw', application });
        const joined = await joinRoom(room.playerPort, account.token, name);
        assert.equal(room.clients.get(joined.playerId)!.game, game, `${application} account`);

        const guest = await login(userd.userServer.port, { username: 'guest', application });
        const guestJoined = await joinRoom(room.playerPort, guest.token, `g${application}`);
        assert.equal(room.clients.get(guestJoined.playerId)!.game, game, `${application} guest`);

        const gameId = await hostGame(joined, [joined.playerId]);
        assert.equal(room.games.get(gameId)!.game, game, `${application} hosted game`);

        for (const c of [joined.client, guestJoined.client, account.client, guest.client]) c.end();
      }
    } finally {
      room.stop();
    }
  });
});

test('a demo guest keeps its game too', async () => {
  await withUserd({ roomsList: 'MYTH 55 0 0 -1 99 0' }, async (userd) => {
    const room = await startTestRoom(userd, 55);
    try {
      const guest = await login(userd.userServer.port, { username: 'guest', application: 'MYTH3', flags: LOGIN_APPLICATION_IS_DEMO_FLAG });
      const joined = await joinRoom(room.playerPort, guest.token, 'demo');
      assert.equal(room.clients.get(joined.playerId)!.game, 'MYTH3');
      assert.equal(room.clients.get(joined.playerId)!.isDemo, true);
      joined.client.end();
      guest.client.end();
    } finally {
      room.stop();
    }
  });
});
