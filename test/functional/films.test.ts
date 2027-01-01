/**
 * Films rooms: a real Myth II 1.8.5 host's film stream, replayed over a
 * real socket, is saved as the host's own film would be; outside a Films room, from anyone but
 * the host, or cut short, it isn't; and the API turns Films on and lists and serves films.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'fs';
import { join } from 'path';
import { startTestRoom, waitUntil, withUserd } from '../helpers/testHarness';
import type { TestUserd } from '../helpers/testHarness';
import { hostGame, joinAs, login, roomLinkBarrier } from '../helpers/flows';
import type { JoinRoomResult } from '../helpers/flows';
import { fixtureFile, fixtureStream } from '../helpers/films';
import { encodeGameDescription, encodeGamePlayerTeamListData, encodeStartGameData } from '../../src/protocol/roomProtocol';
import { listFilms, saveFilm } from '../../src/rooms/filmStore';
import { PacketType } from '../../src/types';
import { api } from '../helpers/apiClient';

function filmEnd(ticks: number): Buffer {
  const body = Buffer.alloc(4);
  body.writeUInt32BE(ticks, 0);
  return body;
}

/** Starts the host's game and streams the fixture film from `sender` (the host, normally). */
function streamFilm(host: JoinRoomResult, sender: JoinRoomResult = host, { end = true } = {}): void {
  const stream = fixtureStream();
  host.client.send(PacketType.StartGame, encodeStartGameData({ gameTimeInSeconds: 180 }));
  for (const chunk of stream.headerChunks) sender.client.send(PacketType.FilmHeader, chunk);
  for (const command of stream.commands) sender.client.send(PacketType.FilmCommand, command);
  if (end) sender.client.send(PacketType.FilmEnd, filmEnd(stream.lengthTicks));
}

async function withFilmsRoom(films: boolean, run: (userd: TestUserd, host: JoinRoomResult, other: JoinRoomResult) => Promise<void>): Promise<void> {
  await withUserd({}, async (userd) => {
    userd.db.setRoomFilms(0, films);
    const room = await startTestRoom(userd, 0);
    try {
      const host = await joinAs(userd, room.playerPort, 'bloodwight');
      const other = await joinAs(userd, room.playerPort, 'ashendwarf');
      try {
        await run(userd, host, other);
      } finally {
        for (const p of [host, other]) {
          p.client.end();
          p.userdClient.end();
        }
      }
    } finally {
      room.stop();
    }
  });
}

test('films: a Films room is advertised as one, and saves the host\'s streamed film exactly as the host saved it', () =>
  withFilmsRoom(true, async (userd, host, other) => {
    const { rooms, client } = await login(userd.userServer.port, { username: 'guest' });
    client.end();
    assert.deepEqual(rooms.map((r) => [r.roomId, r.films]), [[0, true]]);

    // No game description, so no game name: the film falls back to a room/game name (checked below).
    const gameId = await hostGame(host, [host.playerId, other.playerId], 0, Buffer.alloc(0));
    const teams = [
      { playerId: host.playerId, teamIndex: 14 },
      { playerId: other.playerId, teamIndex: 0 },
    ];
    streamFilm(host);
    // Both send the roster with teams right after the start - not a reason to disconnect.
    host.client.send(PacketType.GamePlayerTeamList, encodeGamePlayerTeamListData({ gameId: -1, players: teams }));
    other.client.send(PacketType.GamePlayerTeamList, encodeGamePlayerTeamListData({ gameId, players: teams }));

    await waitUntil(() => listFilms(userd.filmsDir).length === 1);
    const [record] = listFilms(userd.filmsDir);
    const film = readFileSync(join(userd.filmsDir, record!.file));
    const expected = fixtureFile('host-last-recording.film');
    assert.deepEqual(film.subarray(64), expected.subarray(64));
    assert.equal(film.subarray(0x24, 0x28).toString('latin1'), 'reco');
    assert.equal(film.subarray(4, 4 + 'Room'.length).toString('latin1'), 'Room', 'no game name in the test game data, so a room/game name');

    assert.equal(record!.roomId, 0);
    assert.equal(record!.gameId, gameId);
    assert.equal(record!.hostPlayerId, host.playerId);
    assert.deepEqual(record!.playerIds, [host.playerId, other.playerId]);
    assert.deepEqual(record!.teams, teams);
    assert.equal(record!.lengthTicks, 5700);
    assert.equal(record!.size, film.length);

    await roomLinkBarrier(host);
    await roomLinkBarrier(other);
    assert.equal(host.client.closed || other.client.closed, false);
  }));

test('films: outside a Films room the stream is ignored and nothing is saved', () =>
  withFilmsRoom(false, async (userd, host, other) => {
    await hostGame(host, [host.playerId, other.playerId]);
    streamFilm(host);
    await roomLinkBarrier(host);
    assert.deepEqual(listFilms(userd.filmsDir), []);
    assert.equal(host.client.closed, false);
  }));

test('films: only the game\'s host can stream its film', () =>
  withFilmsRoom(true, async (userd, host, other) => {
    await hostGame(host, [host.playerId, other.playerId]);
    streamFilm(host, other);
    await roomLinkBarrier(other);
    assert.deepEqual(listFilms(userd.filmsDir), []);
    assert.equal(other.client.closed, false);
  }));

test('films: a film cut short by a new start, or by the game going away, is dropped', () =>
  withFilmsRoom(true, async (userd, host, other) => {
    await hostGame(host, [host.playerId, other.playerId]);
    streamFilm(host, host, { end: false });
    // Starting again begins a new film: the old one's end never comes.
    streamFilm(host, host, { end: false });
    host.client.send(PacketType.RemoveGame);
    host.client.send(PacketType.FilmEnd, filmEnd(5700));
    await roomLinkBarrier(host);
    assert.deepEqual(listFilms(userd.filmsDir), []);

    // The next game's film is saved normally.
    await hostGame(host, [host.playerId, other.playerId]);
    streamFilm(host);
    await waitUntil(() => listFilms(userd.filmsDir).length === 1);
  }));

test('films: a saved film replaces an earlier-saved copy of the same game that covers fewer ticks', () =>
  withFilmsRoom(true, async (userd, host, other) => {
    const now = Math.floor(Date.now() / 1000);
    const partial = saveFilm(userd.filmsDir, Buffer.alloc(100_000), {
      roomId: 0, gameId: 99, gameName: 'g', mapName: 'm', hostPlayerId: other.playerId, playerIds: [other.playerId, host.playerId],
      teams: [], lengthTicks: 1000, startedAt: now - 60, endedAt: now + 600,
    });
    await hostGame(host, [host.playerId, other.playerId]);
    streamFilm(host);
    await waitUntil(() => listFilms(userd.filmsDir).some((f) => f.file !== partial.file));
    await waitUntil(() => listFilms(userd.filmsDir).length === 1);
    const [kept] = listFilms(userd.filmsDir);
    assert.equal(kept!.lengthTicks, 5700);
    assert.equal(kept!.hostPlayerId, host.playerId);
  }));

test('films: the API turns Films on for a room, lists films and serves them', async () => {
  await withUserd({}, async (userd) => {
    // Started the way index.ts starts every room, so the API's toggle reaches it.
    userd.liveRooms.startRoom(userd.db.findRoomListEntry(0)!);
    await waitUntil(() => userd.db.liveRooms.has(0));
    const room = userd.liveRooms.get(0)!;
    try {
      const toggle = await api(userd, 'PATCH', '/rooms/0', { films: true });
      assert.equal(toggle.status, 200);
      assert.equal(userd.db.findRoomListEntry(0)?.films, true);
      assert.equal(userd.db.liveRooms.get(0)?.entry.films, true);
      assert.equal(room.films, true);
      assert.equal((await api(userd, 'PATCH', '/rooms/99', { films: true })).status, 404);

      const host = await joinAs(userd, room.playerPort, 'bloodwight');
      const other = await joinAs(userd, room.playerPort, 'ashendwarf');
      try {
        // A Hunting game (scoring 12): the record keeps the game type players picked, and the host's game.
        const hunting = encodeGameDescription({ gameType: 0, scoring: 12, optionFlags: 0, gameName: 'test game', mapName: 'test map' });
        await hostGame(host, [host.playerId, other.playerId], 0, hunting);
        streamFilm(host);
        await waitUntil(() => listFilms(userd.filmsDir).length === 1);
      } finally {
        for (const p of [host, other]) {
          p.client.end();
          p.userdClient.end();
        }
      }
      const [record] = listFilms(userd.filmsDir);
      assert.equal(record!.game, 'MYTH2');
      assert.equal(record!.gameType, 12);

      const list = await api(userd, 'GET', '/films');
      assert.equal(list.status, 200);
      assert.equal(list.json.films[0].file, record!.file);
      assert.equal(list.json.films[0].lengthTicks, 5700);
      const download = await api(userd, 'GET', `/films/${record!.file}`);
      assert.equal(download.status, 200);
      assert.deepEqual(download.bytes, readFileSync(join(userd.filmsDir, record!.file)));
      assert.equal((await api(userd, 'GET', '/films/..%2Fmetaserver.db')).status, 404);
      const etag = download.headers.get('etag');
      assert.ok(etag);
      const res = await fetch(`http://127.0.0.1:${userd.apiServer.port}/api/v1/films/${record!.file}`, { headers: { Authorization: `Bearer ${userd.apiToken}`, 'If-None-Match': etag } });
      assert.equal(res.status, 304);

      assert.equal((await api(userd, 'DELETE', `/films/${record!.file}`)).status, 200);
      assert.deepEqual(listFilms(userd.filmsDir), []);

      const off = await api(userd, 'PATCH', '/rooms/0', { films: false });
      assert.equal(off.status, 200);
      assert.equal(room.films, false);
    } finally {
      room.stop();
    }
  });
});
