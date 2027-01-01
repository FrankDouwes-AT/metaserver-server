/**
 * Time remaining (porting-status.md G27). handle_start_game_packet (room_new/server_code.c:
 * 1943-1990) stores _start_game_packet's game_time_in_seconds (NONE when it isn't > 0), and
 * every game-list entry reports seconds_remaining as that length minus the time since the
 * start (:2245-2250), or NONE for an infinite game.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { withUserdRoom } from '../helpers/testHarness';
import { hostGame, joinAs, roomLinkBarrier } from '../helpers/flows';
import type { TestUserd } from '../helpers/testHarness';
import type { RoomServer } from '../../src/rooms/RoomServer';
import { decodeGameListData, encodeStartGameData } from '../../src/protocol/roomProtocol';
import { PacketType } from '../../src/types';

/** What a player joining now is told about `gameId`'s seconds_remaining, via the game list the
 * room sends every new arrival. */
async function secondsRemainingSeenByNewcomer(userd: TestUserd, room: RoomServer, name: string, gameId: number): Promise<number> {
  const newcomer = await joinAs(userd, room.playerPort, name);
  const entries = decodeGameListData((await newcomer.client.waitFor(PacketType.GameList)).body);
  const entry = entries.find((e) => e.game.gameId === gameId);
  assert.ok(entry, `game ${gameId} missing from the newcomer's game list`);
  return entry.game.secondsRemaining;
}

test('a started timed game reports its time remaining; not started, infinite and reset games report NONE', async () => {
  await withUserdRoom(async ({ userd, room }) => {
    const host = await joinAs(userd, room.playerPort, 'host');
    const gameId = await hostGame(host, [host.playerId]);
    assert.equal(await secondsRemainingSeenByNewcomer(userd, room, 'early', gameId), -1, 'not started yet');

    host.client.send(PacketType.StartGame, encodeStartGameData({ gameTimeInSeconds: 600 }));
    await roomLinkBarrier(host);
    const remaining = await secondsRemainingSeenByNewcomer(userd, room, 'timed', gameId);
    assert.ok(remaining >= 599 && remaining <= 600, `expected ~600 seconds remaining, got ${remaining}`);

    host.client.send(PacketType.ResetGame);
    await roomLinkBarrier(host);
    assert.equal(await secondsRemainingSeenByNewcomer(userd, room, 'afterreset', gameId), -1, 'reset back to pregame');

    host.client.send(PacketType.StartGame, encodeStartGameData({ gameTimeInSeconds: 0 }));
    await roomLinkBarrier(host);
    assert.equal(await secondsRemainingSeenByNewcomer(userd, room, 'infinite', gameId), -1, 'game_time_in_seconds 0 is infinite');

    host.client.send(PacketType.StartGame, encodeStartGameData({ gameTimeInSeconds: -5 }));
    await roomLinkBarrier(host);
    assert.equal(await secondsRemainingSeenByNewcomer(userd, room, 'negative', gameId), -1, 'a negative length is infinite too');
  });
});
