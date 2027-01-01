/**
 * _request_full_update_packet (porting-status.md G26). In the original, a logged-in client
 * that isn't deaf gets the whole room re-sent: synchronize_player_list with
 * _add_player_verb, then synchronize_game_list with _add_game_verb
 * (handle_request_full_update_packet / send_full_update_to_client,
 * room_new/server_code.c:1850-1872, :2302-2314). A client that isn't logged in only gets a
 * log line, and a deaf one gets nothing.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { waitUntil, withUserdRoom } from '../helpers/testHarness';
import { hostGame, joinAs, roomLinkBarrier } from '../helpers/flows';
import type { JoinRoomResult } from '../helpers/flows';
import { ProtocolClient } from '../helpers/protocolClient';
import { decodeServerMessageData } from '../../src/protocol/packets';
import { decodeGameListData, decodePlayerListData, encodeSetPlayerModeData } from '../../src/protocol/roomProtocol';
import { ListVerb, PacketType, PlayerMode, ServerMessageCode } from '../../src/types';

const LISTS = [PacketType.PlayerList, PacketType.GameList];

/** Consumes every already-received player-list and game-list push. */
async function drainLists(player: JoinRoomResult): Promise<void> {
  for (const type of LISTS) {
    while (player.client.queued(type) > 0) await player.client.waitFor(type);
  }
}

test('_request_full_update_packet re-sends every player and every game as Adds', async () => {
  await withUserdRoom(async ({ userd, room }) => {
    const asker = await joinAs(userd, room.playerPort, 'asker');
    const host = await joinAs(userd, room.playerPort, 'host');
    const gameId = await hostGame(host, [host.playerId]);

    // Let both self-lookups and the game pushes land, then start from an empty queue.
    await roomLinkBarrier(host);
    await roomLinkBarrier(asker);
    await drainLists(asker);

    asker.client.send(PacketType.RequestFullUpdate);
    const players = decodePlayerListData((await asker.client.waitFor(PacketType.PlayerList)).body);
    const games = decodeGameListData((await asker.client.waitFor(PacketType.GameList)).body);

    assert.deepEqual(players.map((p) => p.verb), [ListVerb.Add, ListVerb.Add]);
    assert.deepEqual(players.map((p) => p.player.playerId).sort(), [asker.playerId, host.playerId].sort());
    assert.deepEqual(games.map((g) => g.verb), [ListVerb.Add]);
    assert.equal(games[0]!.game.gameId, gameId);
    assert.equal(games[0]!.game.creatingPlayerId, host.playerId);

    // One packet each, like the original's single-buffer synchronize_* calls.
    await roomLinkBarrier(asker);
    assert.deepEqual(LISTS.map((t) => asker.client.queued(t)), [0, 0]);
  });
});

test('with no games up, _request_full_update_packet sends only the player list', async () => {
  await withUserdRoom(async ({ userd, room }) => {
    const asker = await joinAs(userd, room.playerPort, 'asker');
    await roomLinkBarrier(asker);
    await drainLists(asker);

    asker.client.send(PacketType.RequestFullUpdate);
    const players = decodePlayerListData((await asker.client.waitFor(PacketType.PlayerList)).body);
    assert.deepEqual(players.map((p) => p.player.playerId), [asker.playerId]);

    await roomLinkBarrier(asker);
    assert.equal(asker.client.queued(PacketType.GameList), 0, 'an empty game list was sent');
  });
});

test('a deaf client gets nothing back for _request_full_update_packet', async () => {
  await withUserdRoom(async ({ userd, room }) => {
    const deaf = await joinAs(userd, room.playerPort, 'deaf');
    await roomLinkBarrier(deaf);
    await drainLists(deaf);

    deaf.client.send(PacketType.SetPlayerMode, encodeSetPlayerModeData({ mode: PlayerMode.Deaf }));
    await waitUntil(() => room.clients.get(deaf.playerId)!.isDeaf);
    deaf.client.send(PacketType.RequestFullUpdate);
    deaf.client.send(PacketType.SetPlayerMode, encodeSetPlayerModeData({ mode: PlayerMode.Listening }));
    // The PlayerInfo reply is a gated push too, so it only arrives once listening again,
    // after anything the full-update request could have produced.
    await roomLinkBarrier(deaf);
    assert.deepEqual(LISTS.map((t) => deaf.client.queued(t)), [0, 0]);
  });
});

test('_request_full_update_packet before room login is ignored without disconnecting', async () => {
  await withUserdRoom(async ({ room }) => {
    const client = await ProtocolClient.connect(room.playerPort);
    client.send(PacketType.RequestFullUpdate);
    // A pre-login _set_player_mode_packet gets a reply, so it doubles as a barrier.
    client.send(PacketType.SetPlayerMode, encodeSetPlayerModeData({ mode: PlayerMode.Listening }));
    const reply = decodeServerMessageData((await client.waitFor(PacketType.ServerMessage)).body);
    assert.equal(reply.code, ServerMessageCode.UserNotLoggedIn);
    assert.equal(client.closed, false);
    assert.deepEqual(LISTS.map((t) => client.queued(t)), [0, 0]);
    client.end();
  });
});
