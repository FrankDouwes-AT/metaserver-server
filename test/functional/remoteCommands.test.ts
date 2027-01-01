/**
 * The "." chat commands against room_new/remote_commands.c (porting-status.md G28): the
 * target is the chat packet's selected_player_id (whoever the real client has clicked), the
 * dispatch is a case-sensitive prefix match, and every reply is the original's text.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { startTestRoom, waitUntil, withUserd } from '../helpers/testHarness';
import { joinRoom, login } from '../helpers/flows';
import type { JoinRoomResult } from '../helpers/flows';
import type { TestUserd } from '../helpers/testHarness';
import { decodeMessageOfTheDayData, decodeYouJustGotBlammedSuckaData } from '../../src/protocol/packets';
import { decodeChatMessageData, decodeDirectedMessageData, encodeChatMessageData, encodeDirectedMessageData, encodeCreateGameData, encodeGameDescription } from '../../src/protocol/roomProtocol';
import { PacketType } from '../../src/types';
import type { ProtocolClient } from '../helpers/protocolClient';

const NONE = 0xffffffff;
const SELECT_FIRST = 'You must first select a player by clicking on their name.';
const NOT_UNDERSTOOD = "I'm sorry, I didn't understand your command. Please try again.";

function say(client: ProtocolClient, message: string, selectedPlayerId = NONE): void {
  client.send(
    PacketType.RoomBroadcast,
    encodeChatMessageData({ playerId: 0, playerName: '', message, color: { red: 0, green: 0, blue: 0, flags: 0 }, flags: 0, selectedPlayerId }),
  );
}

async function notice(client: ProtocolClient): Promise<string> {
  return decodeMessageOfTheDayData((await client.waitFor(PacketType.MessageOfTheDay)).body);
}

/** A room with an admin and a guest ("bob") in it. */
async function withRoom(fn: (admin: JoinRoomResult, bob: JoinRoomResult, userd: TestUserd, room: Awaited<ReturnType<typeof startTestRoom>>) => Promise<void>): Promise<void> {
  await withUserd({}, async (userd) => {
    const record = userd.db.players.create('admin', 'pw');
    record.isAdmin = true;
    userd.db.players.update(record);
    const room = await startTestRoom(userd, 0);
    try {
      const a = await login(userd.userServer.port, { username: 'admin', password: 'pw' });
      const b = await login(userd.userServer.port, { username: 'guest' });
      const admin = await joinRoom(room.playerPort, a.token, 'admin');
      const bob = await joinRoom(room.playerPort, b.token, 'bob');
      try {
        await fn(admin, bob, userd, room);
      } finally {
        admin.client.end();
        bob.client.end();
        a.client.end();
        b.client.end();
      }
    } finally {
      room.stop();
    }
  });
}

test('.kick targets the selected player, sends them _you_just_got_blammed_sucka_packet with the reason, and confirms to the admin', async () => {
  await withRoom(async (admin, bob) => {
    say(admin.client, '.kick spamming', bob.playerId);
    const blammed = await bob.client.waitFor(PacketType.YouJustGotBlammedSucka);
    assert.equal(decodeYouJustGotBlammedSuckaData(blammed.body), ' spamming');
    assert.equal(await notice(admin.client), 'Player was successfully kicked!');
    await waitUntil(() => bob.client.closed);
  });
});

test('a target-taking command with nobody selected asks the player to click a name', async () => {
  await withRoom(async (admin, bob) => {
    for (const command of ['.kick bob', '.gag', '.caste', '.message hi']) {
      say(admin.client, command);
      assert.equal(await notice(admin.client), SELECT_FIRST, command);
    }
    assert.equal(bob.client.closed, false);
  });
});

test('.gag and .gag off act on the selected player with the original replies', async () => {
  await withRoom(async (admin, bob) => {
    say(admin.client, '.gag', bob.playerId);
    assert.equal(await notice(admin.client), 'Player was successfully gagged!');
    say(bob.client, 'let me talk');
    assert.equal(await notice(bob.client), 'You have been gagged.');

    say(admin.client, '.gag off', bob.playerId);
    assert.equal(await notice(admin.client), 'Player was successfully un-gagged!');
    say(bob.client, 'thanks');
    const heard = await admin.client.waitFor(PacketType.RoomBroadcast);
    assert.equal(decodeChatMessageData(heard.body).message, 'thanks');
  });
});

test('.message sends the rest of the line to the selected player, echoed to the sender', async () => {
  await withRoom(async (admin, bob) => {
    say(admin.client, '.message hi there', bob.playerId);
    const received = decodeChatMessageData((await bob.client.waitFor(PacketType.RoomBroadcast)).body);
    assert.equal(received.message, ' hi there'); // send_chat_message gets `rest` as-is
    assert.equal(received.playerId, admin.playerId);
    assert.equal(received.selectedPlayerId, bob.playerId);
    const echo = decodeChatMessageData((await admin.client.waitFor(PacketType.RoomBroadcast)).body);
    assert.equal(echo.message, ' hi there');
  });
});

test('.caste reports the selected player\'s caste, and trailing text is not understood', async () => {
  await withRoom(async (admin, bob) => {
    say(admin.client, '.caste', bob.playerId);
    // bob is a guest, so his caste stays NONE, printed with %d like handle_caste (G13).
    assert.equal(await notice(admin.client), "User's caste (Myth II): -1 - Unknown Caste");
    say(admin.client, '.caste bob', bob.playerId);
    assert.equal(await notice(admin.client), NOT_UNDERSTOOD);
  });
});

test('.caste names the game the selected player runs, each player\'s own in a mixed room', async () => {
  await withRoom(async (admin, bob, _userd, room) => {
    room.clients.get(bob.playerId)!.game = 'MYTH1';
    say(admin.client, '.caste', bob.playerId);
    assert.equal(await notice(admin.client), "User's caste (Myth TFL): -1 - Unknown Caste");
    room.clients.get(bob.playerId)!.game = 'MYTH3';
    say(admin.client, '.caste', bob.playerId);
    assert.equal(await notice(admin.client), "User's caste (Myth III): -1 - Unknown Caste");
  });
});

test('.whereami names the room from the original room_names[] table', async () => {
  await withRoom(async (admin) => {
    say(admin.client, '.whereami');
    assert.equal(await notice(admin.client), 'You are currently in room Ash.');
  });
});

test('.gameinfo reports the first game\'s name, map and creator screen name', async () => {
  await withRoom(async (admin, bob) => {
    say(admin.client, '.gameinfo');
    assert.equal(await notice(admin.client), 'There are no available games in this room.');

    const gameData = encodeGameDescription({ gameType: 0, scoring: 0, optionFlags: 0, gameName: 'Epic Battle', mapName: 'Coastal Rift' });
    bob.client.send(PacketType.CreateGame, encodeCreateGameData({ port: 6500, order: 0, gameData }));
    await admin.client.waitFor(PacketType.GameList);

    say(admin.client, '.gameinfo');
    assert.equal(await notice(admin.client), 'Game name: Epic Battle');
    assert.equal(await notice(admin.client), 'Game map: Coastal Rift');
    assert.equal(await notice(admin.client), 'Game created by: bob');
  });
});

test('commands match by case-sensitive prefix, like the original\'s memcmp', async () => {
  await withRoom(async (admin, bob) => {
    say(admin.client, '.helpme');
    assert.equal(await notice(admin.client), NOT_UNDERSTOOD);
    say(admin.client, '.time now');
    assert.equal(await notice(admin.client), NOT_UNDERSTOOD);

    say(admin.client, '.HELP');
    const heard = await bob.client.waitFor(PacketType.RoomBroadcast);
    assert.equal(decodeChatMessageData(heard.body).message, '.HELP');
  });
});

test('.help lists the original descriptions, and .time replies with HH:MM:SS and a zone', async () => {
  await withRoom(async (admin) => {
    say(admin.client, '.help');
    assert.equal(await notice(admin.client), '.help - Prints this text');
    say(admin.client, '.time');
    let reply = await notice(admin.client);
    while (reply.startsWith('.')) reply = await notice(admin.client); // the rest of .help
    assert.match(reply, /^\d{2}:\d{2}:\d{2} \S+$/);
  });
});

const MUTED = 'This room is muted.';

/** Reads the next room-broadcast chat line from `client`. */
async function heardChat(client: ProtocolClient): Promise<string> {
  return decodeChatMessageData((await client.waitFor(PacketType.RoomBroadcast)).body).message;
}

test('.mute silences non-admins\' room chat with a notice, while the admin can still talk', async () => {
  await withRoom(async (admin, bob) => {
    say(admin.client, '.mute');
    assert.equal(await notice(admin.client), 'An admin has muted this room.');
    assert.equal(await notice(bob.client), 'An admin has muted this room.');
    assert.equal(await notice(admin.client), 'Room muted.');

    say(bob.client, 'hello?');
    assert.equal(await notice(bob.client), MUTED);
    say(admin.client, 'sorry, quiet please');
    assert.equal(await heardChat(bob.client), 'sorry, quiet please'); // first broadcast admin sees would be bob's, if leaked
    assert.equal(await heardChat(admin.client), 'sorry, quiet please');
  });
});

test('.mute blocks whispers from non-admins but not from admins', async () => {
  await withRoom(async (admin, bob) => {
    say(admin.client, '.mute');
    await notice(admin.client); await notice(admin.client); await notice(bob.client);
    bob.client.send(
      PacketType.DirectedData,
      encodeDirectedMessageData({ targetPlayerId: admin.playerId, localEcho: true, playerId: 0, playerName: '', message: 'psst', color: { red: 0, green: 0, blue: 0, flags: 0 }, flags: 0, selectedPlayerId: NONE }),
    );
    assert.equal(await notice(bob.client), MUTED);
    admin.client.send(
      PacketType.DirectedData,
      encodeDirectedMessageData({ targetPlayerId: bob.playerId, localEcho: true, playerId: 0, playerName: '', message: 'ok', color: { red: 0, green: 0, blue: 0, flags: 0 }, flags: 0, selectedPlayerId: NONE }),
    );
    const got = await bob.client.waitFor(PacketType.DirectedData);
    assert.equal(decodeDirectedMessageData(got.body).message, 'ok');
  });
});

test('.mute off lets chat through again and tells everyone', async () => {
  await withRoom(async (admin, bob) => {
    say(admin.client, '.mute');
    await notice(admin.client); await notice(admin.client);
    await notice(bob.client);
    say(admin.client, '.mute off');
    assert.equal(await notice(bob.client), 'This room is no longer muted.');
    assert.equal(await notice(admin.client), 'This room is no longer muted.');
    assert.equal(await notice(admin.client), 'Room unmuted.');
    say(bob.client, 'yay');
    assert.equal(await heardChat(admin.client), 'yay');
  });
});

test('.mute is a room state: rejoining does not clear it and new arrivals are told', async () => {
  await withRoom(async (admin, bob, userd, room) => {
    say(admin.client, '.mute');
    await notice(admin.client); await notice(admin.client);
    bob.client.end();
    const again = await login(userd.userServer.port, { username: 'guest' });
    const bob2 = await joinRoom(room.playerPort, again.token, 'bob');
    try {
      // The MOTD (which may be empty and so not sent) precedes the mute notice.
      let first = await notice(bob2.client);
      if (first !== MUTED) first = await notice(bob2.client);
      assert.equal(first, MUTED);
      say(bob2.client, 'back again');
      assert.equal(await notice(bob2.client), MUTED);
    } finally {
      bob2.client.end();
      again.client.end();
    }
  });
});

test('.mute is persisted: userd stores it, and a restarted room comes back muted (and unmuting persists too)', async () => {
  await withRoom(async (admin, _bob, userd, room) => {
    say(admin.client, '.mute');
    await notice(admin.client); await notice(admin.client);
    await waitUntil(() => userd.db.isRoomMuted(0));

    room.stop();
    const restarted = await startTestRoom(userd, 0);
    try {
      await waitUntil(() => restarted.isMuted);
      const b = await login(userd.userServer.port, { username: 'guest' });
      const bob2 = await joinRoom(restarted.playerPort, b.token, 'bob2');
      try {
        say(bob2.client, 'anyone?');
        assert.equal(await notice(bob2.client), MUTED);
        restarted.setMuted(false, 'test');
        await waitUntil(() => !userd.db.isRoomMuted(0));
      } finally {
        bob2.client.end();
        b.client.end();
      }
    } finally {
      restarted.stop();
    }
  });
});

test('.mute from a non-admin is plain chat and mutes nothing; .mute foo is not understood', async () => {
  await withRoom(async (admin, bob) => {
    say(bob.client, '.mute');
    assert.equal(await heardChat(admin.client), '.mute');
    say(bob.client, 'still open');
    assert.equal(await heardChat(admin.client), 'still open');

    say(admin.client, '.mute foo');
    assert.equal(await notice(admin.client), NOT_UNDERSTOOD);
    say(bob.client, 'and open');
    assert.equal(await heardChat(admin.client), 'and open');
  });
});

test('a gagged player in a muted room is told about the gag, not the mute', async () => {
  await withRoom(async (admin, bob) => {
    say(admin.client, '.gag', bob.playerId);
    await notice(admin.client);
    say(admin.client, '.mute');
    await notice(admin.client); await notice(admin.client);
    await notice(bob.client);
    say(bob.client, 'hi');
    assert.equal(await notice(bob.client), 'You have been gagged.');
  });
});

test('.help lists .mute for admins only, and .message still works in a muted room', async () => {
  await withRoom(async (admin, bob) => {
    say(bob.client, '.help');
    const lines: string[] = [];
    do lines.push(await notice(bob.client));
    while (!lines[lines.length - 1]?.startsWith('.gameinfo')); // the last table entry
    assert.ok(!lines.some((l) => l.startsWith('.mute')));
    say(admin.client, '.help');
    let found = false;
    let line = '';
    while (!line.startsWith('.gameinfo')) {
      line = await notice(admin.client);
      found ||= line.startsWith('.mute - ');
    }
    assert.ok(found);

    say(admin.client, '.mute');
    await notice(admin.client); await notice(admin.client); await notice(bob.client);
    say(bob.client, '.message psst', admin.playerId);
    assert.equal(await heardChat(admin.client), ' psst');
    assert.equal(await heardChat(bob.client), ' psst');
  });
});
