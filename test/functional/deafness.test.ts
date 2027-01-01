/**
 * Deafness and game ownership (porting-status.md G10). In the original, CLIENT_DEAF is set and
 * cleared only by the client's own _set_player_mode_packet (handle_set_player_mode_packet,
 * room_new/server_code.c:1812), send_message_to_player_in_room (:638) skips a deaf client
 * for every push, and client->game_id is only ever the host's own game, so only the creator
 * can remove, start or reset it.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { startTestRoom, waitUntil, withUserdRoom, withUserd } from '../helpers/testHarness';
import { hostGame, joinAs, roomLinkBarrier } from '../helpers/flows';
import type { JoinRoomResult } from '../helpers/flows';
import { ProtocolClient } from '../helpers/protocolClient';
import { decodeServerMessageData } from '../../src/protocol/packets';
import { decodeChatMessageData, encodeChatMessageData, encodeCreateGameData, encodeSetPlayerModeData, encodeStartGameData } from '../../src/protocol/roomProtocol';
import { PacketType, PlayerMode, ServerMessageCode } from '../../src/types';

function say(player: JoinRoomResult, message: string): void {
  player.client.send(
    PacketType.RoomBroadcast,
    encodeChatMessageData({ playerId: 0, playerName: '', message, color: { red: 0, green: 0, blue: 0, flags: 0 }, flags: 0, selectedPlayerId: 0xffffffff }),
  );
}

/** Waits for `player` to receive the room broadcast carrying `message`, skipping others. */
async function hear(player: JoinRoomResult, message: string): Promise<void> {
  for (;;) {
    const chat = decodeChatMessageData((await player.client.waitFor(PacketType.RoomBroadcast)).body);
    if (chat.message === message) return;
  }
}

function setMode(player: JoinRoomResult, mode: number): void {
  player.client.send(PacketType.SetPlayerMode, encodeSetPlayerModeData({ mode }));
}

test('a deaf player gets no chat, player-list or game-list pushes, and hears again once back to listening', async () => {
  await withUserdRoom(async ({ userd, room }) => {
    const deaf = await joinAs(userd, room.playerPort, 'deaf');
    const talker = await joinAs(userd, room.playerPort, 'talker');

    // Let both self-lookups land first: each ends in a PlayerList Change to the whole room,
    // sent before that player's PlayerInfo reply on the same room-link round trip.
    await roomLinkBarrier(talker);
    await roomLinkBarrier(deaf);
    const types = [PacketType.RoomBroadcast, PacketType.GameList, PacketType.PlayerList];
    const before = types.map((t) => deaf.client.queued(t));

    setMode(deaf, PlayerMode.Deaf);
    await waitUntil(() => room.clients.get(deaf.playerId)!.isDeaf);

    // Everything the talker triggers here is also pushed back to the talker, so seeing it
    // arrive there proves the room has already sent (or skipped) the deaf player's copy.
    say(talker, 'secret');
    await hear(talker, 'secret');
    talker.client.send(PacketType.CreateGame, encodeCreateGameData({ port: 6500, order: 0, gameData: Buffer.alloc(0) }));
    await talker.client.waitFor(PacketType.GameList);
    const late = await joinAs(userd, room.playerPort, 'late');
    await talker.client.waitFor(PacketType.PlayerList); // late's Add

    // Back to listening. The PlayerInfo reply is itself a gated push, so it only arrives
    // once the mode change has been processed, and after anything queued before it.
    setMode(deaf, PlayerMode.Listening);
    await roomLinkBarrier(deaf);
    assert.deepEqual(
      types.map((t) => deaf.client.queued(t)),
      before,
      'chat, a game-list push or a player-list push reached a deaf player',
    );

    say(talker, 'hello again');
    await hear(deaf, 'hello again');
    late.client.end();
  });
});

test('hosting a game does not make the host deaf - only _set_player_mode_packet does', async () => {
  await withUserdRoom(async ({ userd, room }) => {
    const host = await joinAs(userd, room.playerPort, 'host');
    const member = await joinAs(userd, room.playerPort, 'member');
    await hostGame(host, [host.playerId, member.playerId]);
    host.client.send(PacketType.StartGame, encodeStartGameData({ gameTimeInSeconds: 600 }));
    member.client.send(PacketType.StartGame, encodeStartGameData({ gameTimeInSeconds: 600 }));

    say(host, 'still here?');
    await hear(host, 'still here?');
    await hear(member, 'still here?');
  });
});

test('a roster member who is not the host cannot remove or reset the host\'s game', async () => {
  await withUserdRoom(async ({ userd, room }) => {
    const host = await joinAs(userd, room.playerPort, 'host');
    const member = await joinAs(userd, room.playerPort, 'member');
    const gameId = await hostGame(host, [host.playerId, member.playerId]);
    host.client.send(PacketType.StartGame, encodeStartGameData({ gameTimeInSeconds: 600 }));
    member.client.send(PacketType.StartGame, encodeStartGameData({ gameTimeInSeconds: 600 }));
    await roomLinkBarrier(host);
    assert.notEqual(room.games.get(gameId)!.startedAt, null);

    member.client.send(PacketType.ResetGame);
    member.client.send(PacketType.RemoveGame);
    await roomLinkBarrier(member);

    const game = room.games.get(gameId);
    assert.ok(game, 'a non-host member removed the host\'s game');
    assert.notEqual(game.startedAt, null, 'a non-host member reset the host\'s game');
    assert.equal(room.clients.get(member.playerId)!.gameId, 0);
  });
});

test('an out-of-range player mode disconnects the client', async () => {
  await withUserdRoom(async ({ userd, room }) => {
    const player = await joinAs(userd, room.playerPort, 'player');
    setMode(player, 2); // NUMBER_OF_PLAYER_MODES
    await waitUntil(() => player.client.closed);
  });
});

test('_set_player_mode_packet before room login gets _user_not_logged_in_msg', async () => {
  await withUserdRoom(async ({ room }) => {
    const client = await ProtocolClient.connect(room.playerPort);
    client.send(PacketType.SetPlayerMode, encodeSetPlayerModeData({ mode: PlayerMode.Deaf }));
    const reply = decodeServerMessageData((await client.waitFor(PacketType.ServerMessage)).body);
    assert.equal(reply.code, ServerMessageCode.UserNotLoggedIn);
    client.end();
  });
});

test('a deaf client is never pinged, and is dropped once it has been silent for the deaf timeout', async () => {
  await withUserd({}, async (userd) => {
    // A listening client idle this long would be pinged several times before the deaf timeout.
    const room = await startTestRoom(userd, 0, 40, { pingIdleMs: 150, pingCheckIntervalMs: 20, deafTimeoutMs: 700 });
    try {
      const deaf = await joinAs(userd, room.playerPort, 'deaf');
      // The client is still listening until the room processes SetPlayerMode, so under load it
      // can legitimately be pinged first. A deaf client gets no reply to act as a barrier, so
      // count on the room's side only the pings sent while it is deaf.
      const conn = room.clients.get(deaf.playerId)!;
      const send = conn.send.bind(conn);
      let pingsWhileDeaf = 0;
      conn.send = (type, body) => {
        if (type === PacketType.Keepalive && conn.isDeaf) pingsWhileDeaf += 1;
        send(type, body);
      };
      setMode(deaf, PlayerMode.Deaf);
      await waitUntil(() => deaf.client.closed);
      assert.equal(pingsWhileDeaf, 0, 'a deaf client was pinged');
    } finally {
      room.stop();
    }
  });
});
