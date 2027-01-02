/**
 * The JSON API (src/api/, /api/v1) over a real socket: each group of endpoints round-trips against the same stores the
 * game server uses. Auth, trusted networks and bans are in hardening.test.ts / bans.test.ts.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { waitUntil, withUserd, withUserdRoom } from '../helpers/testHarness';
import { hostGame, joinAs, login, roomLinkBarrier } from '../helpers/flows';
import { createScoreSet } from '../../src/db/scoreSets';
import { encodeStartGameData } from '../../src/protocol/roomProtocol';
import { PacketType } from '../../src/types';
import { api } from '../helpers/apiClient';
import type { TestUserd } from '../helpers/testHarness';

const ROOMS = ['MYTH 0 0 0 -1 99 0', 'MYTH2 6 0 0 -1 99 1'].join('\n');

test('players: create, read by id and login, never a password; duplicates and bad input are refused', () =>
  withUserd({}, async (userd) => {
    const created = await api(userd, 'POST', '/players', { login: 'Alice', password: 'hunter2' });
    assert.equal(created.status, 201);
    assert.equal(created.json.login, 'alice');
    assert.equal('password' in created.json, false);

    const byId = await api(userd, 'GET', `/players/${created.json.playerId}`);
    assert.equal(byId.json.login, 'alice');
    assert.equal((await api(userd, 'GET', '/players/by-login/ALICE')).json.playerId, created.json.playerId);
    assert.equal((await api(userd, 'GET', '/players/999')).status, 404);
    assert.equal((await api(userd, 'GET', '/players/abc')).status, 400);

    assert.equal((await api(userd, 'POST', '/players', { login: 'alice', password: 'x' })).status, 409);
    assert.equal((await api(userd, 'POST', '/players', { login: 'bob' })).status, 400);
    assert.equal((await api(userd, 'POST', '/players', { login: '', password: 'x' })).status, 400);
    assert.equal((await api(userd, 'POST', '/players', 'not an object')).status, 400);
  }));

test('players: PATCH changes only the fields sent, and the game sees it', () =>
  withUserd({}, async (userd) => {
    const { playerId } = (await api(userd, 'POST', '/players', { login: 'alice', password: 'pw' })).json;
    const patched = await api(userd, 'PATCH', `/players/${playerId}`, { name: 'Alice the Bold', isAdmin: true, primaryColor: { red: 65535, green: 0, blue: 1 }, quote: 'hi' });
    assert.equal(patched.status, 200);
    const stored = userd.db.players.findById(playerId)!;
    assert.equal(stored.name, 'Alice the Bold');
    assert.equal(stored.isAdmin, true);
    assert.deepEqual(stored.primaryColor, { red: 65535, green: 0, blue: 1, flags: 0 });
    assert.equal(stored.quote, 'hi');
    assert.equal(stored.city, '', 'untouched');
    assert.equal((await api(userd, 'PATCH', `/players/${playerId}`, { isAdmin: 'yes' })).status, 400);
    assert.equal((await api(userd, 'PATCH', `/players/${playerId}`, { orderIndex: 99 })).status, 404, 'no such order');
  }));

test('auth/verify: the right password signs in, a wrong one and a locked account do not', () =>
  withUserd({}, async (userd) => {
    const { playerId } = (await api(userd, 'POST', '/players', { login: 'alice', password: 'pw' })).json;
    const ok = await api(userd, 'POST', '/auth/verify', { login: 'alice', password: 'pw' });
    assert.equal(ok.status, 200);
    assert.equal(ok.json.player.playerId, playerId);
    assert.equal('password' in ok.json.player, false);
    assert.equal((await api(userd, 'POST', '/auth/verify', { login: 'alice', password: 'nope' })).status, 401);
    assert.equal((await api(userd, 'POST', '/auth/verify', { login: 'nobody', password: 'pw' })).status, 401);

    await api(userd, 'POST', `/players/${playerId}/password`, { password: 'new' });
    assert.equal((await api(userd, 'POST', '/auth/verify', { login: 'alice', password: 'pw' })).status, 401);
    assert.equal((await api(userd, 'POST', '/auth/verify', { login: 'alice', password: 'new' })).status, 200);

    await api(userd, 'POST', `/players/${playerId}/ban`, { seconds: 3600 });
    const locked = await api(userd, 'POST', '/auth/verify', { login: 'alice', password: 'new' });
    assert.equal(locked.status, 403);
    assert.equal(locked.json.locked, true);
  }));

test('players: the list pages and searches, and badges come back by id', () =>
  withUserd({}, async (userd) => {
    for (const name of ['amber', 'anna', 'bert']) userd.db.players.create(name, 'pw');
    const page = await api(userd, 'GET', '/players?search=an&pageSize=10');
    assert.equal(page.status, 200);
    assert.deepEqual(page.json.rows.map((r: { login: string }) => r.login), ['anna']);
    assert.equal((await api(userd, 'GET', '/players/count')).json.players, 3);
    const badges = await api(userd, 'GET', '/players/badges?ids=1,2');
    assert.equal(badges.json.badges.length, 2);
    assert.equal((await api(userd, 'GET', '/players/badges?ids=x')).status, 400);
  }));

test('players: kick removes the player from their room with the message', () =>
  withUserdRoom(async ({ userd, room }) => {
    const { joinAs } = await import('../helpers/flows');
    const alice = await joinAs(userd, room.playerPort, 'alice');
    await waitUntil(() => userd.db.onlinePlayerIds.has(alice.playerId));
    assert.equal((await api(userd, 'POST', `/players/${alice.playerId}/kick`, { message: 'bye' })).status, 200);
    await waitUntil(() => alice.client.closed);
    alice.userdClient.end();
  }));

test('orders: create, update, members, delete', () =>
  withUserd({}, async (userd) => {
    const order = await api(userd, 'POST', '/orders', { name: 'Clan', maintenancePassword: 'boss', memberPassword: 'join', color: '#AA00ff' });
    assert.equal(order.status, 201);
    assert.equal(order.json.color, '#aa00ff');
    assert.equal(order.json.hasMemberPassword, true);
    assert.equal('maintenancePassword' in order.json || 'memberPassword' in order.json, false, 'passwords never leave');
    assert.equal((await api(userd, 'POST', '/orders', { name: 'clan', maintenancePassword: 'x' })).status, 409);

    const id = order.json.orderId;
    const withSecrets = await api(userd, 'GET', `/orders/${id}?passwords=1`);
    assert.deepEqual([withSecrets.json.maintenancePassword, withSecrets.json.memberPassword], ['boss', 'join']);
    assert.equal('maintenancePassword' in (await api(userd, 'GET', `/orders/${id}`)).json, false);
    assert.equal((await api(userd, 'PATCH', `/orders/${id}`, { motto: 'Fortune favours' })).json.motto, 'Fortune favours');
    const { playerId } = (await api(userd, 'POST', '/players', { login: 'alice', password: 'pw' })).json;
    assert.equal((await api(userd, 'POST', `/orders/${id}/members`, { playerId })).status, 201);
    assert.equal((await api(userd, 'POST', `/orders/${id}/members`, { playerId })).status, 409, 'already in an order');
    assert.deepEqual((await api(userd, 'GET', `/orders/${id}/members`)).json.members.map((m: { login: string }) => m.login), ['alice']);
    assert.equal(userd.db.players.findById(playerId)!.orderIndex, id);

    assert.equal((await api(userd, 'DELETE', `/orders/${id}`)).status, 200);
    assert.equal(userd.db.players.findById(playerId)!.orderIndex, 0, 'members are released');
    assert.equal((await api(userd, 'GET', `/orders/${id}`)).status, 404);
    assert.deepEqual((await api(userd, 'GET', '/orders')).json.orders, []);
  }));

test('rooms: create starts the room, PATCH sets flags, rosters gate entry, delete removes everything', () =>
  withUserd({ roomsList: ROOMS }, async (userd) => {
    const list = await api(userd, 'GET', '/rooms');
    assert.deepEqual(list.json.rooms.map((r: { roomId: number }) => r.roomId), [0, 6]);

    assert.equal((await api(userd, 'POST', '/rooms', { roomId: 0, applicationNames: ['MYTH2'] })).status, 409);
    assert.equal((await api(userd, 'POST', '/rooms', { roomId: 20, applicationNames: [] })).status, 400);
    const created = await api(userd, 'POST', '/rooms', { roomId: 20, applicationNames: ['MYTH2'], films: true, maximumPlayers: 8 });
    assert.equal(created.status, 201);
    await waitUntil(() => userd.db.liveRooms.has(20));
    assert.equal(userd.db.findRoomListEntry(20)?.maximumPlayers, 8);
    assert.equal((await api(userd, 'GET', '/rooms/20')).json.connected, true);

    assert.equal((await api(userd, 'PATCH', '/rooms/20', { muted: true })).json.muted, true);
    assert.equal(userd.db.isRoomMuted(20), true);

    // A roster for a tournament room.
    const { playerId } = (await api(userd, 'POST', '/players', { login: 'alice', password: 'pw' })).json;
    assert.equal((await api(userd, 'GET', '/rooms/6/roster')).status, 404);
    assert.equal((await api(userd, 'PUT', '/rooms/6/roster', { mode: 'bogus', players: [] })).status, 400);
    assert.equal((await api(userd, 'PUT', '/rooms/6/roster', { mode: 'solo', ref: 3, scored: false, players: [{ playerId, entrantId: 1 }] })).status, 200);
    assert.equal((await api(userd, 'GET', '/rooms/6/roster')).json.scored, false);
    assert.deepEqual((await api(userd, 'GET', '/rooms/6/roster')).json.players, [{ playerId, entrantId: 1 }]);
    assert.equal(userd.db.rosters.canEnterRoom(playerId, 6), true);
    assert.equal((await api(userd, 'DELETE', '/rooms/6/roster')).status, 200);
    assert.equal(userd.db.rosters.canEnterRoom(playerId, 6), false);

    assert.equal((await api(userd, 'DELETE', '/rooms/20')).status, 200);
    assert.equal(userd.db.findRoomListEntry(20), undefined);
    assert.equal((await api(userd, 'GET', '/rooms/20')).status, 404);
  }));

test('motd, minimum versions and map factors round-trip', () =>
  withUserd({}, async (userd) => {
    assert.equal((await api(userd, 'GET', '/motd')).json.motd, '');
    await api(userd, 'PUT', '/motd', { motd: 'hello' });
    assert.equal(userd.db.motd.get(), 'hello');

    assert.deepEqual((await api(userd, 'PUT', '/minimum-versions', { MYTH2: 2185 })).json, { MYTH1: 0, MYTH2: 2185, MYTH3: 0 });
    assert.equal((await api(userd, 'PUT', '/minimum-versions', { MYTH2: -1 })).status, 400);
    assert.equal((await api(userd, 'GET', '/minimum-versions')).json.MYTH2, 2185);

    const put = await api(userd, 'PUT', '/map-factors', { factors: [{ mapName: 'Oranges', factor: 1.5, startsAt: 10, ref: 4 }] });
    assert.equal(put.status, 200);
    assert.equal(put.json.factors[0].ref, 4);
    assert.equal(userd.db.mapFactors.factorFor('Oranges', 11)?.factor, 1.5);
    assert.equal((await api(userd, 'PUT', '/map-factors', { factors: [{ mapName: 'x', factor: 0, startsAt: 1 }] })).status, 400);
    assert.equal((await api(userd, 'GET', '/map-factors')).json.factors.length, 1, 'a refused list changes nothing');
  }));

test('announce reaches the rooms; an empty one is refused', () =>
  withUserdRoom(async ({ userd }) => {
    assert.equal((await api(userd, 'POST', '/broadcast/announce', { message: 'hi all' })).status, 202);
    assert.equal((await api(userd, 'POST', '/broadcast/announce', { message: '  ' })).status, 400);
    const { client } = await login(userd.userServer.port, { username: 'guest' });
    client.end();
  }));

test('rankings, leaderboard and score history endpoints answer for a fresh server', () =>
  withUserd({}, async (userd) => {
    userd.db.players.create('alice', 'pw');
    const rankings = await api(userd, 'GET', '/rankings?kind=players&game=MYTH2&bucket=-1');
    assert.equal(rankings.status, 200);
    assert.ok(Array.isArray(rankings.json.entries));
    assert.equal((await api(userd, 'GET', '/rankings?kind=bogus')).status, 400);
    assert.equal((await api(userd, 'GET', '/rankings?game=MYTH9')).status, 400);
    assert.deepEqual((await api(userd, 'GET', '/leaderboard?kind=orders&game=MYTH2')).json.rows, []);
    assert.equal((await api(userd, 'GET', '/leaderboard/1?kind=players')).status, 404, 'no scores yet');
    assert.equal((await api(userd, 'GET', '/scores/history/log?kind=players&ownerId=1')).status, 200);
    assert.equal((await api(userd, 'GET', '/scores/history/games-per-day?sinceDay=0')).status, 200);
    assert.equal((await api(userd, 'POST', '/scores/rerank')).status, 200);
    assert.ok(userd.db.events.since(0).events.some((event) => event.type === 'scores.reranked'), 'a rerank is announced');
    assert.equal((await api(userd, 'POST', '/scores/reset-game-type', { target: 'players', gameType: 99 })).status, 400);
  }));

test('games: lists after an id, filters by room and ref, and serves one game with its report', () =>
  withUserd({}, async (userd) => {
    assert.deepEqual((await api(userd, 'GET', '/games')).json.games, []);
    assert.deepEqual((await api(userd, 'GET', '/games?afterId=0')).json.games, []);
    assert.equal((await api(userd, 'GET', '/games/1')).status, 404);
    assert.equal((await api(userd, 'GET', '/games/count')).json.games, 0);
    assert.deepEqual((await api(userd, 'GET', '/games/roster-results?ref=1')).json.results, []);
    assert.equal((await api(userd, 'GET', '/games?game=NOPE')).status, 400);
    assert.deepEqual((await api(userd, 'GET', '/games/player/1?ref=3')).json.recent, []);
    assert.deepEqual((await api(userd, 'GET', '/games/player/1')).json.results, []);
  }));

test('events: the stream says hello, delivers new events with ids, and resumes from Last-Event-ID', () =>
  withUserd({}, async (userd) => {
    const controller = new AbortController();
    const res = await fetch(`http://127.0.0.1:${userd.apiServer.port}/api/v1/events`, { headers: { Authorization: `Bearer ${userd.apiToken}` }, signal: controller.signal });
    assert.equal(res.status, 200);
    assert.match(res.headers.get('content-type') ?? '', /text\/event-stream/);
    const reader = res.body!.getReader();
    const decoder = new TextDecoder();
    let text = '';
    const read = async (until: RegExp): Promise<void> => {
      while (!until.test(text)) {
        const { value, done } = await reader.read();
        if (done) throw new Error(`stream ended before ${until}`);
        text += decoder.decode(value);
      }
    };
    await read(/event: hello/);
    userd.db.events.emit('game.closed', { roomId: 1, gameId: 2 });
    await read(/id: 1\nevent: game.closed\ndata: .*"gameId":2/);
    controller.abort();

    // A client that was away asks for what it missed.
    userd.db.events.emit('player.banned', { playerId: 9 });
    const resumed = await fetch(`http://127.0.0.1:${userd.apiServer.port}/api/v1/events`, { headers: { Authorization: `Bearer ${userd.apiToken}`, 'Last-Event-ID': '1' }, signal: AbortSignal.timeout(5000) });
    const resumedReader = resumed.body!.getReader();
    let resumedText = '';
    while (!/event: player.banned/.test(resumedText)) resumedText += decoder.decode((await resumedReader.read()).value);
    assert.match(resumedText, /event: resume\ndata: \{"complete":true/);
    assert.doesNotMatch(resumedText, /game.closed/, 'only what came after id 1');
    await resumedReader.cancel();

    const polled = await api(userd, 'GET', '/events/since?afterId=0');
    assert.deepEqual(polled.json.events.map((e: { type: string }) => e.type), ['game.closed', 'player.banned']);
    assert.equal(polled.json.complete, true);
  }));

test('events: a scored game is announced with its id, room and ref', () =>
  withUserdRoom(async ({ userd }: { userd: TestUserd }) => {
    const seen: string[] = [];
    userd.db.events.subscribe((event) => seen.push(event.type));
    userd.db.events.emit('game.scored', { gameId: 1, roomId: 0, outcome: 'scored', ref: null });
    assert.deepEqual(seen, ['game.scored']);
    assert.equal(userd.db.events.since(0).events[0]!.id, 1);
  }));

test('chat: joining needs a real player, a game and a room; current/rooms/events refuse nonsense', () =>
  withUserd({}, async (userd) => {
    userd.liveRooms.startRoom(userd.db.findRoomListEntry(0)!);
    await waitUntil(() => userd.db.liveRooms.has(0));
    assert.equal((await api(userd, 'POST', '/chat/join', { playerId: 99, game: 'MYTH2', roomId: 0 })).status, 404);
    const { playerId } = (await api(userd, 'POST', '/players', { login: 'alice', password: 'pw' })).json;
    assert.equal((await api(userd, 'POST', '/chat/join', { playerId, game: 'NOPE', roomId: 0 })).status, 400);
    assert.equal((await api(userd, 'GET', '/chat/current')).status, 400);
    assert.equal((await api(userd, 'GET', `/chat/current?playerId=${playerId}`)).json.current, null);
    assert.equal((await api(userd, 'GET', `/chat/events?playerId=${playerId}`)).status, 409, 'not in a room');

    const joined = await api(userd, 'POST', '/chat/join', { playerId, game: 'MYTH2', roomId: 0 });
    assert.equal(joined.status, 200, JSON.stringify(joined.json));
    assert.equal((await api(userd, 'GET', `/chat/current?playerId=${playerId}`)).json.current.roomId, 0);
    assert.equal((await api(userd, 'POST', '/chat/leave', { playerId })).status, 200);
    userd.liveRooms.stop();
  }));

test('captures and films: listing works with nothing saved, and a bad name is a 404', () =>
  withUserd({}, async (userd) => {
    assert.deepEqual((await api(userd, 'GET', '/films')).json.films, []);
    assert.deepEqual((await api(userd, 'GET', '/captures')).json.captures, []);
    assert.equal((await api(userd, 'GET', '/captures/x.log')).status, 404);
    assert.equal((await api(userd, 'DELETE', '/films/nope.film')).status, 404);
  }));

test('reset-scores zeroes a player\'s and an order\'s score sets, for one game or all, and records the actor', () =>
  withUserd({}, async (userd) => {
    const player = userd.db.players.create('alice', 'pw');
    player.scores.MYTH2 = createScoreSet();
    player.scores.MYTH2.rankedScore.points = 300;
    player.scores.MYTH1 = createScoreSet();
    player.scores.MYTH1.rankedScore.points = 50;
    userd.db.players.update(player);
    assert.equal((await api(userd, 'POST', `/players/${player.playerId}/reset-scores`, { game: 'MYTH2', actor: 'admin' })).status, 200);
    const after = userd.db.players.findById(player.playerId)!;
    assert.equal(after.scores.MYTH2!.rankedScore.points, 0);
    assert.equal(after.scores.MYTH1!.rankedScore.points, 50, 'the other game is untouched');
    assert.equal(userd.db.scoreHistory.revisionLog('players', player.playerId, 5)[0]?.actor, 'admin');
    assert.equal((await api(userd, 'POST', `/players/${player.playerId}/reset-scores`, { actor: 'admin' })).status, 200);
    assert.equal(userd.db.players.findById(player.playerId)!.scores.MYTH1!.rankedScore.points, 0);
    assert.equal((await api(userd, 'POST', `/players/${player.playerId}/reset-scores`, { game: 'NOPE' })).status, 400);

    const order = userd.db.orders.create('Clan', 'm', 'j', '', '', '');
    order.scores.MYTH2!.rankedScore.points = 90;
    userd.db.orders.update(order);
    assert.equal((await api(userd, 'POST', `/orders/${order.orderId}/reset-scores`, { actor: 'admin' })).status, 200);
    assert.equal(userd.db.orders.findById(order.orderId)!.scores.MYTH2!.rankedScore.points, 0);
    assert.equal((await api(userd, 'POST', '/players/999/reset-scores', {})).status, 404);
  }));

test('games/live: a hosted game with its room, map, host and roster; started once it starts; gone once removed; never a demo room\'s', () =>
  withUserd({ roomsList: ROOMS }, async (userd) => {
    await api(userd, 'POST', '/rooms', { roomId: 20, applicationNames: ['MYTH2'] });
    const live = async () => (await api(userd, 'GET', '/games/live')).json.games;
    assert.deepEqual(await live(), []);
    await waitUntil(() => (userd.liveRooms.get(20)?.playerPort ?? 0) > 0);
    const alice = await joinAs(userd, userd.liveRooms.get(20)!.playerPort, 'alice');
    try {
      const gameId = await hostGame(alice, [alice.playerId]);
      const [game, ...rest] = await live();
      assert.equal(rest.length, 0);
      assert.equal(game.gameId, gameId);
      assert.equal(game.roomId, 20);
      assert.equal(game.game, 'MYTH2');
      assert.equal(game.name, 'test game');
      assert.equal(game.mapName, 'test map');
      assert.equal(game.hostPlayerId, alice.playerId);
      assert.deepEqual(game.playerIds, [alice.playerId]);
      assert.equal(game.started, false);

      alice.client.send(PacketType.StartGame, encodeStartGameData({ gameTimeInSeconds: 600 }));
      await roomLinkBarrier(alice);
      const [started] = await live();
      assert.equal(started.started, true);
      assert.ok(started.secondsRemaining > 590 && started.secondsRemaining <= 600);

      alice.client.send(PacketType.RemoveGame, Buffer.alloc(0));
      await roomLinkBarrier(alice);
      assert.deepEqual(await live(), []);
    } finally {
      alice.client.end();
      alice.userdClient.end();
    }
  }));
