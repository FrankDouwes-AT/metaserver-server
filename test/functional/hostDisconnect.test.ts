/**
 * A host leaving takes its game with it (porting-status.md G11). The original's
 * remove_client_from_room (room_new/server_code.c:2272-2300), run on both logout and
 * disconnect, calls delete_game_from_room for a hosting client before it broadcasts the
 * player's own removal: a game-list Delete, the game dropped from game search, and gone from
 * the room status count.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { waitUntil, withUserdRoom } from '../helpers/testHarness';
import { hostGame, joinAs } from '../helpers/flows';
import type { JoinRoomResult } from '../helpers/flows';
import { anyGsQuery, queryGameSearch } from '../helpers/gameSearchClient';
import { decodeGameListData, decodePlayerListData } from '../../src/protocol/roomProtocol';
import { ListVerb, PacketType } from '../../src/types';

async function expectGameDeletedBeforePlayer(watcher: JoinRoomResult, gameId: number, hostId: number): Promise<void> {
  const [deleted] = decodeGameListData((await watcher.client.waitFor(PacketType.GameList)).body);
  assert.equal(deleted!.verb, ListVerb.Delete);
  assert.equal(deleted!.game.gameId, gameId);
  for (;;) {
    const [entry] = decodePlayerListData((await watcher.client.waitFor(PacketType.PlayerList)).body);
    if (entry!.player.playerId !== hostId) continue;
    assert.equal(entry!.verb, ListVerb.Delete);
    return;
  }
}

for (const how of ['disconnects', 'logs out'] as const) {
  test(`a host who ${how} has its game deleted from the room and from game search`, async () => {
    await withUserdRoom(async ({ userd, room }) => {
      const host = await joinAs(userd, room.playerPort, 'host');
      const watcher = await joinAs(userd, room.playerPort, 'watcher');
      const gameId = await hostGame(host, [host.playerId]);
      await watcher.client.waitFor(PacketType.GameList); // Add; the roster itself broadcasts nothing (G13)
      await waitUntil(async () => {
        const r = await queryGameSearch(userd.gameSearchServer.port, anyGsQuery({ playerId: watcher.playerId }));
        return r.results.some((entry) => entry.game.gameId === gameId);
      });

      if (how === 'logs out') host.client.send(PacketType.Logout);
      else host.client.end();

      await expectGameDeletedBeforePlayer(watcher, gameId, host.playerId);
      assert.equal(room.games.size, 0);
      await waitUntil(async () => {
        const r = await queryGameSearch(userd.gameSearchServer.port, anyGsQuery({ playerId: watcher.playerId }));
        return r.results.every((entry) => entry.game.creatingPlayerId !== host.playerId);
      });

      const late = await joinAs(userd, room.playerPort, 'late');
      assert.equal(late.client.queued(PacketType.GameList), 0, 'a newcomer was sent the departed host\'s game');

      late.client.end();
      watcher.client.end();
      host.userdClient.end();
      watcher.userdClient.end();
      late.userdClient.end();
    });
  });
}

test('a roster member leaving does not delete the host\'s game', async () => {
  await withUserdRoom(async ({ userd, room }) => {
    const host = await joinAs(userd, room.playerPort, 'host');
    const member = await joinAs(userd, room.playerPort, 'member');
    const gameId = await hostGame(host, [host.playerId, member.playerId]);

    member.client.end();
    for (;;) {
      const [entry] = decodePlayerListData((await host.client.waitFor(PacketType.PlayerList)).body);
      if (entry!.player.playerId === member.playerId && entry!.verb === ListVerb.Delete) break;
    }
    assert.ok(room.games.has(gameId));
    assert.equal(host.client.queued(PacketType.GameList), 0);

    host.client.end();
    host.userdClient.end();
    member.userdClient.end();
  });
});
