/**
 * Chat carries the client's own screen name (porting-status.md G12). The original's
 * handle_room_broadcast_packet and handle_directed_data_packet (room_new/server_code.c:1360,
 * :1768) overwrite only the chat struct's player_id and relay the client's own name. Its
 * client->name stays the room-login name, and everything that shows a player's name
 * (GET_CLIENT_SCREEN_NAME, find_client_id_from_screen_name at :390) reads the screen name out
 * of player_data. So the account's stored name, which the
 * room learns from its self-lookup at login, never replaces the name a player chats under.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { withUserdRoom } from '../helpers/testHarness';
import type { TestUserd } from '../helpers/testHarness';
import { buildTestPlayerData, joinAs, joinRoom, login, roomLinkBarrier } from '../helpers/flows';
import type { JoinRoomResult } from '../helpers/flows';
import { ProtocolClient } from '../helpers/protocolClient';
import { decodeMessageOfTheDayData } from '../../src/protocol/packets';
import { decodeChatMessageData, decodeDirectedMessageData, decodeRoomLoginSuccessfulData, encodeChatMessageData, encodeCreateGameData, encodeGameDescription, encodeRoomLoginData } from '../../src/protocol/roomProtocol';
import { PacketType } from '../../src/types';
import type { ChatMessageData } from '../../src/types';

const SCREEN_NAME = 'FrankD';

function chat(playerName: string, message: string, flags = 0, selectedPlayerId = 0xffffffff): Buffer {
  return encodeChatMessageData({ playerId: 0, playerName, message, color: { red: 0, green: 0, blue: 0, flags: 0 }, flags, selectedPlayerId });
}

async function hear(player: JoinRoomResult, message: string): Promise<ChatMessageData> {
  for (;;) {
    const data = decodeChatMessageData((await player.client.waitFor(PacketType.RoomBroadcast)).body);
    if (data.message === message) return data;
  }
}

/** A real account whose stored name differs from both its login and the screen name its
 * client uploads, joined to the room. Resolves once the room's self-lookup reply (which
 * carries the stored name) has been applied. */
async function joinWithScreenName(userd: TestUserd, roomPort: number): Promise<JoinRoomResult & { userdClient: ProtocolClient }> {
  const record = userd.db.players.create('frank', 'pw');
  record.name = 'Stored Name';
  userd.db.players.update(record);
  const { token, client: userdClient } = await login(userd.userServer.port, { username: 'frank', password: 'pw' });

  const client = await ProtocolClient.connect(roomPort);
  client.send(PacketType.RoomLogin, encodeRoomLoginData({ token, name: 'frank' }));
  const { playerId, maximumPlayers } = decodeRoomLoginSuccessfulData((await client.waitFor(PacketType.RoomLoginSuccessful)).body);
  client.send(PacketType.SetPlayerData, buildTestPlayerData(SCREEN_NAME));
  await client.waitFor(PacketType.PlayerList);
  await client.waitFor(PacketType.SetPlayerDataFromMetaserver);

  const joined = { client, playerId, maximumPlayers };
  // The self-lookup went out on the room-link socket before this query, so its reply is in.
  await roomLinkBarrier(joined);
  return { ...joined, userdClient };
}

test('room chat and whispers carry the client\'s own screen name, not the account\'s stored name', async () => {
  await withUserdRoom(async ({ userd, room }) => {
    const bob = await joinAs(userd, room.playerPort, 'bob');
    const frank = await joinWithScreenName(userd, room.playerPort);

    frank.client.send(PacketType.RoomBroadcast, chat(SCREEN_NAME, 'hello room'));
    const heard = await hear(bob, 'hello room');
    assert.equal(heard.playerId, frank.playerId);
    assert.equal(heard.playerName, SCREEN_NAME);

    const prefix = Buffer.alloc(8);
    prefix.writeUInt32BE(bob.playerId, 0);
    frank.client.send(PacketType.DirectedData, Buffer.concat([prefix, chat(SCREEN_NAME, 'psst', 1, bob.playerId)]));
    const whispered = decodeDirectedMessageData((await bob.client.waitFor(PacketType.DirectedData)).body);
    assert.equal(whispered.message, 'psst');
    assert.equal(whispered.playerId, frank.playerId);
    assert.equal(whispered.playerName, SCREEN_NAME);

    frank.client.end();
    bob.client.end();
    frank.userdClient.end();
    bob.userdClient.end();
  });
});

test('.gameinfo names the host by the screen name from their player data', async () => {
  await withUserdRoom(async ({ userd, room }) => {
    const guest = await login(userd.userServer.port, { username: 'guest' });
    const bob = await joinRoom(room.playerPort, guest.token, 'bob');
    const frank = await joinWithScreenName(userd, room.playerPort);

    const gameData = encodeGameDescription({ gameType: 0, scoring: 0, optionFlags: 0, gameName: 'g', mapName: 'm' });
    frank.client.send(PacketType.CreateGame, encodeCreateGameData({ port: 6500, order: 0, gameData }));
    await bob.client.waitFor(PacketType.GameList);
    bob.client.send(PacketType.RoomBroadcast, chat('bob', '.gameinfo'));
    for (;;) {
      const reply = decodeMessageOfTheDayData((await bob.client.waitFor(PacketType.MessageOfTheDay)).body);
      if (reply.startsWith('Game created by: ')) {
        assert.equal(reply, `Game created by: ${SCREEN_NAME}`);
        break;
      }
    }

    frank.client.end();
    bob.client.end();
    frank.userdClient.end();
    guest.client.end();
  });
});
