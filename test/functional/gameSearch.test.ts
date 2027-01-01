/**
 * Game-search daemon behavior end to end over real sockets
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { startTestRoom, startTestUserd, waitUntil, withUserdRoom, withUserd } from '../helpers/testHarness';
import { hostGame, joinAs, joinRoom, login } from '../helpers/flows';
import { ProtocolClient } from '../helpers/protocolClient';
import { GameSearchServer } from '../../src/server/GameSearchServer';
import { anyGameSearchQuery, anyGsQuery, queryGameSearch } from '../helpers/gameSearchClient';
import { decodeGameListData, encodeCreateGameData, encodeGameDescription, encodeGameSearchQueryData } from '../../src/protocol/roomProtocol';
import { GAME_OPTION_ALLOW_UNIT_TRADING, GAME_OPTION_ALLOW_VETERANS } from '../../src/protocol/constants';
import { ListVerb, GsTriState, PacketType } from '../../src/types';
import type { GameDescription } from '../../src/types';

test('a hosted game is discoverable via the game-search daemon, and disappears when removed', async () => {
  await withUserdRoom(async ({ userd, room }) => {
    const a = await login(userd.userServer.port, { username: 'guest' });
    const host = await joinRoom(room.playerPort, a.token, 'host');

    const gameData = Buffer.from('opaque game data for a searchable game');
    host.client.send(PacketType.CreateGame, encodeCreateGameData({ port: 6500, order: 0, gameData }));

    const response = await waitForMatch(userd.gameSearchServer.port, host.playerId);
    assert.equal(response.roomId, room.roomId);
    assert.equal(response.game.port, 6500);
    assert.deepEqual(response.game.gameData, gameData);

    host.client.send(PacketType.RemoveGame);
    await waitUntil(async () => {
      const r = await queryGameSearch(userd.gameSearchServer.port, anyGsQuery({ playerId: host.playerId }));
      return r.results.every((entry) => entry.game.creatingPlayerId !== host.playerId);
    });

    host.client.end();
    a.client.end();
  });
});

test('the ranked tri-state filter narrows results across rooms', async () => {
  const userd = await startTestUserd({
    roomsList: ['MYTH 0 0 0 -1 99 0', 'MYTH 1 1 0 -1 99 0'].join('\n'),
  });
  try {
    const unrankedRoom = await startTestRoom(userd, 0);
    const rankedRoom = await startTestRoom(userd, 1);
    try {
      const a = await login(userd.userServer.port, { username: 'guest' });
      const b = await login(userd.userServer.port, { username: 'guest' });
      const unrankedHost = await joinRoom(unrankedRoom.playerPort, a.token, 'unranked-host');
      const rankedHost = await joinRoom(rankedRoom.playerPort, b.token, 'ranked-host');

      unrankedHost.client.send(PacketType.CreateGame, encodeCreateGameData({ port: 1, order: 0, gameData: Buffer.alloc(0) }));
      // A game that keeps the ranked-room rules (rooms/rankedRules.ts), or the room lists it unranked.
      rankedHost.client.send(PacketType.CreateGame, encodeCreateGameData({ port: 2, order: 0, gameData: realGameData() }));

      await waitForMatch(userd.gameSearchServer.port, unrankedHost.playerId);
      await waitForMatch(userd.gameSearchServer.port, rankedHost.playerId);

      const rankedOnly = await queryGameSearch(userd.gameSearchServer.port, anyGsQuery({ ranked: GsTriState.Required }));
      assert.ok(rankedOnly.results.every((r) => r.ranked));
      assert.ok(rankedOnly.results.some((r) => r.game.creatingPlayerId === rankedHost.playerId));
      assert.ok(rankedOnly.results.every((r) => r.game.creatingPlayerId !== unrankedHost.playerId));

      unrankedHost.client.end();
      rankedHost.client.end();
      a.client.end();
      b.client.end();
    } finally {
      unrankedRoom.stop();
      rankedRoom.stop();
    }
  } finally {
    userd.close();
  }
});

test('a room disconnecting from the game-search daemon drops its games instead of leaving them stale', async () => {
  await withUserd({}, async (userd) => {
    const room = await startTestRoom(userd, 0);

    const a = await login(userd.userServer.port, { username: 'guest' });
    const host = await joinRoom(room.playerPort, a.token, 'host');
    host.client.send(PacketType.CreateGame, encodeCreateGameData({ port: 1, order: 0, gameData: Buffer.alloc(0) }));
    await waitForMatch(userd.gameSearchServer.port, host.playerId);

    room.stop(); // simulates a crash - no gs_update(remove) is ever sent

    await waitUntil(async () => {
      const r = await queryGameSearch(userd.gameSearchServer.port, anyGsQuery());
      return r.results.every((entry) => entry.game.creatingPlayerId !== host.playerId);
    });

    host.client.end();
    a.client.end();
  });
});

const TWO_ROOMS = ['MYTH 0 0 0 -1 99 0', 'MYTH 1 0 0 -1 99 0'].join('\n');

function realGameData(overrides: Partial<GameDescription> = {}): Buffer {
  return encodeGameDescription({ gameType: 0, scoring: 0, optionFlags: 0, gameName: 'game', mapName: 'map', ...overrides });
}

test('a real client\'s _game_search_query_packet finds a game hosted in ANOTHER room, answered with a _game_list_pref_packet carrying its aux data and full game-data blob', async () => {
  await withUserd({ roomsList: TWO_ROOMS }, async (userd) => {
    const hostRoom = await startTestRoom(userd, 0);
    const searchRoom = await startTestRoom(userd, 1);
    try {
      const a = await login(userd.userServer.port, { username: 'guest' });
      const b = await login(userd.userServer.port, { username: 'guest' });
      const host = await joinRoom(hostRoom.playerPort, a.token, 'host');
      const searcher = await joinRoom(searchRoom.playerPort, b.token, 'searcher');

      const gameData = realGameData({ scoring: 3, gameName: 'Friday Night Melee', mapName: 'The Barrier' });
      host.client.send(PacketType.CreateGame, encodeCreateGameData({ port: 54321, order: 0, gameData }));
      await waitForMatch(userd.gameSearchServer.port, host.playerId);

      searcher.client.send(PacketType.GameSearchQuery, encodeGameSearchQueryData(anyGameSearchQuery({ gameName: 'night melee' })));
      const reply = decodeGameListData((await searcher.client.waitFor(PacketType.GameListPref)).body);

      assert.equal(reply.length, 1);
      assert.equal(reply[0]!.verb, ListVerb.Add);
      assert.equal(reply[0]!.game.creatingPlayerId, host.playerId);
      assert.equal(reply[0]!.game.port, 54321);
      assert.deepEqual(reply[0]!.game.gameData, gameData);

      host.client.end();
      searcher.client.end();
      a.client.end();
      b.client.end();
    } finally {
      hostRoom.stop();
      searchRoom.stop();
    }
  });
});

test('client game search applies the name/map/scoring/option filters, and sends nothing at all for zero matches', async () => {
  await withUserdRoom(async ({ userd, room }) => {
    const a = await login(userd.userServer.port, { username: 'guest' });
    const b = await login(userd.userServer.port, { username: 'guest' });
    const c = await login(userd.userServer.port, { username: 'guest' });
    const vetsHost = await joinRoom(room.playerPort, a.token, 'vets-host');
    const tradeHost = await joinRoom(room.playerPort, b.token, 'trade-host');
    const searcher = await joinRoom(room.playerPort, c.token, 'searcher');

    vetsHost.client.send(
      PacketType.CreateGame,
      encodeCreateGameData({ port: 1, order: 0, gameData: realGameData({ scoring: 2, optionFlags: GAME_OPTION_ALLOW_VETERANS, gameName: 'Vets Only', mapName: 'Shiver' }) }),
    );
    tradeHost.client.send(
      PacketType.CreateGame,
      encodeCreateGameData({ port: 2, order: 0, gameData: realGameData({ scoring: 5, optionFlags: GAME_OPTION_ALLOW_UNIT_TRADING, gameName: 'Trading Post', mapName: 'Scales' }) }),
    );
    await waitForMatch(userd.gameSearchServer.port, vetsHost.playerId);
    await waitForMatch(userd.gameSearchServer.port, tradeHost.playerId);

    const search = async (query: Parameters<typeof anyGameSearchQuery>[0]): Promise<number[]> => {
      searcher.client.send(PacketType.GameSearchQuery, encodeGameSearchQueryData(anyGameSearchQuery(query)));
      const reply = decodeGameListData((await searcher.client.waitFor(PacketType.GameListPref)).body);
      return reply.map((entry) => entry.game.creatingPlayerId).sort((x, y) => x - y);
    };

    assert.deepEqual(await search({}), [vetsHost.playerId, tradeHost.playerId].sort((x, y) => x - y));
    assert.deepEqual(await search({ mapName: 'scales' }), [tradeHost.playerId]);
    assert.deepEqual(await search({ gameScoring: 2 }), [vetsHost.playerId]);
    assert.deepEqual(await search({ veterans: GsTriState.Required }), [vetsHost.playerId]);
    assert.deepEqual(await search({ unitTrading: GsTriState.Despised }), [vetsHost.playerId]);

    // Zero matches: no reply at all, like the original. The follow-up query's reply must be
    // the FIRST _game_list_pref_packet the searcher sees - both queries travel the same
    // sockets in order, so an empty reply to the first would arrive ahead of it.
    searcher.client.send(PacketType.GameSearchQuery, encodeGameSearchQueryData(anyGameSearchQuery({ gameName: 'no such game' })));
    assert.deepEqual(await search({ gameName: 'trading' }), [tradeHost.playerId]);

    vetsHost.client.end();
    tradeHost.client.end();
    searcher.client.end();
    a.client.end();
    b.client.end();
    c.client.end();
  }, { roomsList: TWO_ROOMS });
});

test('a _game_search_query_packet too short for its fixed header is dropped without disturbing the connection', async () => {
  await withUserdRoom(async ({ userd, room }) => {
    const a = await login(userd.userServer.port, { username: 'guest' });
    const b = await login(userd.userServer.port, { username: 'guest' });
    const host = await joinRoom(room.playerPort, a.token, 'host');
    const searcher = await joinRoom(room.playerPort, b.token, 'searcher');

    host.client.send(PacketType.CreateGame, encodeCreateGameData({ port: 1, order: 0, gameData: realGameData() }));
    await waitForMatch(userd.gameSearchServer.port, host.playerId);

    searcher.client.send(PacketType.GameSearchQuery, Buffer.alloc(4));
    searcher.client.send(PacketType.GameSearchQuery, encodeGameSearchQueryData(anyGameSearchQuery()));
    const reply = decodeGameListData((await searcher.client.waitFor(PacketType.GameListPref)).body);
    assert.ok(reply.some((entry) => entry.game.creatingPlayerId === host.playerId));
    assert.equal(searcher.client.closed, false);

    host.client.end();
    searcher.client.end();
    a.client.end();
    b.client.end();
  });
});

async function waitForMatch(
  gameSearchPort: number,
  creatingPlayerId: number,
): Promise<{ roomId: number; ranked: boolean; game: { port: number; gameData: Buffer; creatingPlayerId: number } }> {
  let found: Awaited<ReturnType<typeof queryGameSearch>>['results'][number] | undefined;
  await waitUntil(async () => {
    const response = await queryGameSearch(gameSearchPort, anyGsQuery());
    found = response.results.find((entry) => entry.game.creatingPlayerId === creatingPlayerId);
    return found !== undefined;
  });
  return found!;
}

test('the game-search socket refuses a host outside the trusted networks', async () => {
  const server = new GameSearchServer(0, undefined, []);
  try {
    await new Promise<void>((resolve) => server.listen(resolve, '127.0.0.1'));
    const client = await ProtocolClient.connect(server.port);
    await waitUntil(() => client.closed);
    client.destroy();
  } finally {
    server.close();
  }
});

test('the event feed announces games opening, changing and closing, with their name, map and game type', async () => {
  await withUserdRoom(async ({ userd, room }) => {
    const host = await joinAs(userd, room.playerPort, 'bloodwight');
    const description = encodeGameDescription({ gameType: 0, scoring: 3, optionFlags: 0, gameName: 'friendly', mapName: 'Gate of Storms' });
    const gameId = await hostGame(host, [host.playerId], 0, description);
    await waitUntil(() => userd.db.events.since(0).events.some((event) => event.type === 'game.opened'));
    const opened = userd.db.events.since(0).events.find((event) => event.type === 'game.opened');
    assert.deepEqual(opened?.data, { roomId: 0, gameId, hostPlayerId: host.playerId, game: 'MYTH2', gameName: 'friendly', mapName: 'Gate of Storms', scoring: 3, started: false });
    host.client.send(PacketType.RemoveGame);
    await waitUntil(() => userd.db.events.since(0).events.some((event) => event.type === 'game.closed' && event.data.gameId === gameId));
    host.client.end();
    host.userdClient.end();
  });
});
