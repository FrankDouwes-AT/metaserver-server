/**
 * G22/G23: the login-time room list follows find_client_available_rooms()
 * (common/room_packets.c:1388-1467) - a tournament room admits only the players on its
 * roster (db/roomRosterStore.ts), the list is sorted by
 * compare_player_room_list(), and the rooms.lst token MYTH means Myth I|II|III.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { startTestRoom, startTestUserd } from '../helpers/testHarness';
import { login } from '../helpers/flows';

const ROOMS_LST = ['MYTH 0 0 0 -1 99 0', 'MYTH2 1 0 0 -1 99 1', 'MYTH2 2 0 0 -1 99 1'].join('\n');

test('login room list: a roster player sees the tournament room, others and a guest do not, admins see all, tournament rooms sort first', async () => {
  const userd = await startTestUserd({ roomsList: ROOMS_LST });
  const rooms = [];
  try {
    for (const roomId of [0, 1, 2]) rooms.push(await startTestRoom(userd, roomId));
    const bobId = userd.db.players.create('bob', 'pw').playerId;
    userd.db.players.create('alice', 'pw');
    userd.db.rosters.set(1, 'solo', 1, [{ playerId: bobId, entrantId: 1 }]);

    const roomIds = async (username: string): Promise<number[]> => {
      const session = await login(userd.userServer.port, username === 'guest' ? { username } : { username, password: 'pw' });
      session.client.end();
      return session.rooms.map((r) => r.roomId);
    };
    assert.deepEqual(await roomIds('alice'), [0], 'alice is not on a roster; room 2 has none at all');
    assert.deepEqual(await roomIds('bob'), [1, 0], 'bob is on the roster, tournament room first');
    assert.deepEqual(await roomIds('guest'), [0]);

    // Admins see every room (a deliberate deviation: the original forces allow_all_rooms = FALSE).
    const admin = userd.db.players.create('root', 'pw');
    admin.isAdmin = true;
    userd.db.players.update(admin);
    assert.deepEqual(await roomIds('root'), [2, 1, 0]);

    // Replacing the roster changes who gets in; removing it closes the room to everyone.
    userd.db.rosters.set(1, 'solo', 1, [{ playerId: userd.db.players.findByLogin('alice')!.playerId, entrantId: 1 }]);
    assert.deepEqual(await roomIds('bob'), [0]);
    assert.deepEqual(await roomIds('alice'), [1, 0]);

    userd.db.rosters.remove(1);
    assert.deepEqual(await roomIds('alice'), [0], 'no roster: closed to everyone');
    assert.deepEqual(await roomIds('root'), [2, 1, 0], 'except staff');
  } finally {
    for (const room of rooms) room.stop();
    userd.close();
  }
});

test('login room list: a team roster admits every member of its teams', async () => {
  const userd = await startTestUserd({ roomsList: ROOMS_LST });
  const rooms = [];
  try {
    for (const roomId of [0, 1]) rooms.push(await startTestRoom(userd, roomId));
    const a = userd.db.players.create('alice', 'pw').playerId;
    const b = userd.db.players.create('bob', 'pw').playerId;
    userd.db.players.create('carol', 'pw');
    userd.db.rosters.set(1, 'teams', 3, [{ playerId: a, entrantId: 1 }, { playerId: b, entrantId: 1 }]);

    const roomIds = async (username: string): Promise<number[]> => {
      const session = await login(userd.userServer.port, { username, password: 'pw' });
      session.client.end();
      return session.rooms.map((r) => r.roomId);
    };
    assert.deepEqual(await roomIds('alice'), [1, 0]);
    assert.deepEqual(await roomIds('bob'), [1, 0]);
    assert.deepEqual(await roomIds('carol'), [0]);
  } finally {
    for (const room of rooms) room.stop();
    userd.close();
  }
});

test('login room list: a room declared MYTH accepts Myth I, II and III clients (room_list_file.c room_types[])', async () => {
  const userd = await startTestUserd({ roomsList: ROOMS_LST });
  const rooms = [];
  try {
    rooms.push(await startTestRoom(userd, 0));
    for (const application of ['MYTH1', 'MYTH2', 'MYTH3']) {
      const guest = await login(userd.userServer.port, { username: 'guest', application });
      assert.deepEqual(guest.rooms.map((r) => r.roomId), [0], application);
      guest.client.end();
    }
  } finally {
    for (const room of rooms) room.stop();
    userd.close();
  }
});
