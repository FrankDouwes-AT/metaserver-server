import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { dedupeFilms, deleteFilm, renameOldFilms, filmGameType, findDuplicateFilms, findFilmForGame, FILM_MATCH_WINDOW_SECONDS, listFilms, readFilm, saveFilm, saveFilmInBackground } from '../../../src/rooms/filmStore';
import type { FilmRecord } from '../../../src/types';

function withDir(run: (dir: string) => void): void {
  const dir = mkdtempSync(join(tmpdir(), 'metaserver-films-'));
  try {
    run(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const record = (overrides: Partial<FilmRecord> = {}): Omit<FilmRecord, 'file' | 'size'> => ({
  game: 'MYTH2',
  gameType: 0,
  roomId: 0,
  gameId: 1,
  gameName: 'g',
  mapName: 'm',
  hostPlayerId: 2,
  playerIds: [2, 1],
  teams: [],
  lengthTicks: 5700,
  startedAt: 1_700_000_000,
  endedAt: 1_700_000_190,
  ...overrides,
});

test('filmStore: a saved film is listed newest first and read back; same-second names get a suffix', () => {
  withDir((dir) => {
    const first = saveFilm(dir, Buffer.from('one'), record());
    const second = saveFilm(dir, Buffer.from('two'), record());
    const newer = saveFilm(dir, Buffer.from('three'), record({ endedAt: 1_700_000_500, gameId: 7 }));
    assert.equal(first.file, '2023-11-14T22-16-30-000Z-Ash-1.film');
    assert.equal(second.file, first.file.replace('.film', '-2.film'));
    assert.equal(first.size, 3);
    assert.deepEqual(listFilms(dir).map((f) => f.file), [newer.file, second.file, first.file]);
    assert.deepEqual(readFilm(dir, first.file), Buffer.from('one'));
  });
});

test('filmStore: a film is named <date>-<room name>-<game id>, the room name cut down to letters, digits and dashes', () => {
  withDir((dir) => {
    assert.equal(saveFilm(dir, Buffer.from('x'), record({ roomId: 4, gameId: 12 })).file, "2023-11-14T22-16-30-000Z-Gonens-Bridge-12.film");
    assert.equal(saveFilm(dir, Buffer.from('x'), record({ roomId: 13, gameId: 3 })).file, '2023-11-14T22-16-30-000Z-The-Twelve-Duns-3.film');
    assert.equal(saveFilm(dir, Buffer.from('x'), record({ roomId: 9999, gameId: 3 })).file, '2023-11-14T22-16-30-000Z-9999-3.film');
  });
});

test('filmStore: only plain .film names in the directory can be read', () => {
  withDir((dir) => {
    writeFileSync(join(dir, 'notes.txt'), 'x');
    assert.equal(readFilm(dir, '../etc/passwd'), null);
    assert.equal(readFilm(dir, 'notes.txt'), null);
    assert.equal(readFilm(dir, 'missing.film'), null);
    assert.deepEqual(listFilms(join(dir, 'nope')), []);
    writeFileSync(join(dir, 'broken.json'), '{');
    assert.deepEqual(listFilms(dir), []);
  });
});

test('filmStore: a scored game finds the film of its room and players, ended shortly before it was scored', () => {
  const film = { ...record(), file: 'a.film', size: 1 };
  const game = { roomId: 0, scoredAt: film.endedAt + 3, playerIds: [1, 2] };
  assert.equal(findFilmForGame([film], game), film);
  assert.equal(findFilmForGame([film], { ...game, playerIds: [2] }), film, 'the roster may hold more players than the standings');
  assert.equal(findFilmForGame([film], { ...game, roomId: 1 }), undefined);
  assert.equal(findFilmForGame([film], { ...game, playerIds: [1, 3] }), undefined);
  assert.equal(findFilmForGame([film], { ...game, playerIds: [] }), undefined);
  assert.equal(findFilmForGame([film], { ...game, scoredAt: film.endedAt - 1 }), undefined, 'scored before the film ended');
  assert.equal(findFilmForGame([film], { ...game, scoredAt: film.endedAt + FILM_MATCH_WINDOW_SECONDS + 1 }), undefined);
  const later = { ...film, file: 'b.film', endedAt: film.endedAt + 2 };
  assert.equal(findFilmForGame([film, later], game), later);
});

test('filmStore: duplicates are other copies of a game (same room and players, overlapping times); the largest copy stays', () => {
  const film = (file: string, size: number, overrides: Partial<FilmRecord> = {}): FilmRecord => ({ ...record(overrides), file, size });
  const small = film('small.film', 10, { hostPlayerId: 1, playerIds: [1, 2], startedAt: 1_700_000_005, endedAt: 1_700_000_191 });
  const large = film('large.film', 50);
  const tieNewer = film('tie-newer.film', 50, { endedAt: 1_700_000_192 });
  const otherRoom = film('room.film', 5, { roomId: 1 });
  const otherPlayers = film('players.film', 5, { playerIds: [2, 1, 3] });
  const later = film('later.film', 5, { startedAt: 1_700_000_192, endedAt: 1_700_000_400 });
  // listFilms order: newest first.
  const films = [later, tieNewer, small, large, otherRoom, otherPlayers];
  assert.deepEqual(findDuplicateFilms(films).map((f) => f.file).sort(), ['large.film', 'small.film']);
  assert.deepEqual(findDuplicateFilms([later, otherRoom, otherPlayers]), []);
});

test('filmStore: dedupeFilms deletes the duplicates\' .film and .json files only', () => {
  withDir((dir) => {
    const small = saveFilm(dir, Buffer.from('one'), record());
    const large = saveFilm(dir, Buffer.from('larger'), record({ startedAt: 1_700_000_002, endedAt: 1_700_000_191 }));
    const other = saveFilm(dir, Buffer.from('x'), record({ roomId: 3 }));
    assert.deepEqual(dedupeFilms(dir).map((f) => f.file), [small.file]);
    assert.ok(!existsSync(join(dir, small.file)) && !existsSync(join(dir, small.file.replace('.film', '.json'))));
    assert.deepEqual(listFilms(dir).map((f) => f.file).sort(), [large.file, other.file].sort());
    assert.deepEqual(dedupeFilms(dir), []);
    assert.equal(deleteFilm(dir, '../x.film'), false);
    assert.equal(deleteFilm(dir, small.file), false);
  });
});

test('filmStore: of a game\'s copies, the one covering the most ticks stays, then the largest, then the newest', () => {
  const film = (file: string, size: number, lengthTicks: number, endedAt = 1_700_000_190): FilmRecord => ({ ...record({ lengthTicks, endedAt }), file, size });
  const longest = film('longest.film', 10, 5700);
  const biggerButShorter = film('bigger.film', 99, 4000);
  assert.deepEqual(findDuplicateFilms([biggerButShorter, longest]).map((f) => f.file), ['bigger.film']);
  const older = film('older.film', 10, 5700);
  const newer = film('newer.film', 10, 5700, 1_700_000_191);
  assert.deepEqual(findDuplicateFilms([newer, older]).map((f) => f.file), ['older.film']);
});

test('filmStore: films saved under the old <date>-room<id>-game<id> names are renamed, records and all', () => {
  withDir((dir) => {
    const saveOld = (file: string, overrides: Partial<FilmRecord>): void => {
      writeFileSync(join(dir, file), 'film');
      writeFileSync(join(dir, file.replace('.film', '.json')), JSON.stringify({ ...record(overrides), file, size: 4 }));
    };
    saveOld('2023-11-14T22-16-30-000Z-room4-game12.film', { roomId: 4, gameId: 12 });
    saveOld('2023-11-14T22-16-30-000Z-room4-game12-2.film', { roomId: 4, gameId: 12 });
    const current = saveFilm(dir, Buffer.from('new'), record({ roomId: 0, gameId: 5 }));

    assert.equal(renameOldFilms(dir), 2);
    const files = listFilms(dir).map((f) => f.file).sort();
    assert.deepEqual(files, [current.file, '2023-11-14T22-16-30-000Z-Gonens-Bridge-12-2.film', '2023-11-14T22-16-30-000Z-Gonens-Bridge-12.film'].sort());
    const json = JSON.parse(readFileSync(join(dir, '2023-11-14T22-16-30-000Z-Gonens-Bridge-12.json'), 'utf8')) as FilmRecord;
    assert.equal(json.file, '2023-11-14T22-16-30-000Z-Gonens-Bridge-12.film');
    assert.ok(!existsSync(join(dir, '2023-11-14T22-16-30-000Z-room4-game12.film')));
    assert.ok(!existsSync(join(dir, '2023-11-14T22-16-30-000Z-room4-game12.json')));
    assert.equal(renameOldFilms(dir), 0);
    assert.equal(renameOldFilms(join(dir, 'nope')), 0);
  });
});

test('filmStore: listFilms reuses its listing until a file is added, removed or renamed (performance-wins.md C1)', () => {
  withDir((dir) => {
    const first = saveFilm(dir, Buffer.from('one'), record());
    const files = () => listFilms(dir).map((f) => f.file);
    assert.deepEqual(files(), [first.file]);

    const second = saveFilm(dir, Buffer.from('two'), record({ endedAt: 1_700_000_500, gameId: 2 }));
    assert.deepEqual(files(), [second.file, first.file], 'a new film shows at once');

    const listed = listFilms(dir);
    listed.pop();
    assert.equal(listFilms(dir).length, 2, 'changing a returned list changes nothing cached');

    // Cached: a record edited in place (same file names) isn't re-read...
    const json = join(dir, first.file.replace('.film', '.json'));
    writeFileSync(json, JSON.stringify({ ...JSON.parse(readFileSync(json, 'utf8')), gameName: 'edited' }));
    assert.equal(listFilms(dir).find((f) => f.file === first.file)!.gameName, 'g');
    // ...until any file changes.
    deleteFilm(dir, second.file);
    assert.deepEqual(listFilms(dir).map((f) => [f.file, f.gameName]), [[first.file, 'edited']]);

    rmSync(join(dir, first.file)); // the .film gone, its .json left behind
    assert.deepEqual(files(), []);
  });
});

test('filmStore: saveFilmInBackground names the film at once, lists it only once both files are written, and never gives two saves one name (performance-wins.md N3)', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'metaserver-films-'));
  try {
    const first = saveFilmInBackground(dir, Buffer.alloc(4096, 1), record());
    const second = saveFilmInBackground(dir, Buffer.alloc(10, 2), record()); // same game, same second: needs another name
    assert.equal(first.record.file, '2023-11-14T22-16-30-000Z-Ash-1.film');
    assert.equal(second.record.file, first.record.file.replace('.film', '-2.film'));
    assert.equal(first.record.size, 4096);
    await Promise.all([first.written, second.written]);
    assert.deepEqual(listFilms(dir).map((f) => f.file).sort(), [first.record.file, second.record.file].sort());
    assert.deepEqual(readFilm(dir, first.record.file), Buffer.alloc(4096, 1));
    // Done: its name is free to reuse checks again (taken on disk now, so the next save still moves on).
    assert.equal(saveFilm(dir, Buffer.from('x'), record()).file, first.record.file.replace('.film', '-3.film'));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('filmStore: a background save that fails rejects `written`, and the film is never listed', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'metaserver-films-'));
  try {
    const { record: saved, written } = saveFilmInBackground(dir, Buffer.from('x'), record({ gameId: 9 }));
    mkdirSync(join(dir, saved.file.replace('.film', '.json'))); // the record's path is taken: writing it fails
    await assert.rejects(written);
    assert.deepEqual(listFilms(dir), []);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('filmStore: a listing that met an unreadable record is not kept, so the record shows once it is complete', () => {
  withDir((dir) => {
    const saved = saveFilm(dir, Buffer.from('one'), record());
    const json = join(dir, saved.file.replace('.film', '.json'));
    const full = readFileSync(json, 'utf8');
    writeFileSync(json, full.slice(0, 10)); // caught mid-write
    assert.deepEqual(listFilms(dir), []);
    writeFileSync(json, full); // finished: same file names as before
    assert.deepEqual(listFilms(dir).map((f) => f.file), [saved.file]);
  });
});

test('filmStore: a record saved before game and gameType were kept is listed as Myth II, with the game type from the film header', () => {
  withDir((dir) => {
    // The film header's new_game_parameter_data (file offset 0x40 + 0x24) starts `short type; short scoring`: scoring 5 is Capture the Flag.
    const film = Buffer.alloc(0x200);
    film.writeInt16BE(5, 0x40 + 0x24 + 2);
    assert.equal(filmGameType(film), 5);
    assert.equal(filmGameType(film.subarray(0, 0x40 + 0x24 + 3)), null, 'too short to hold it');
    const saved = saveFilm(dir, film, record({ endedAt: 1_700_000_200 }));
    const short = saveFilm(dir, Buffer.from('tiny'), record({ endedAt: 1_700_000_100 }));
    // Strip the two fields from both .json files, as an older server wrote them.
    for (const { file } of [saved, short]) {
      const path = join(dir, file.replace(/\.film$/, '.json'));
      const { game: _game, gameType: _gameType, ...old } = JSON.parse(readFileSync(path, 'utf8')) as FilmRecord;
      writeFileSync(path, JSON.stringify(old));
    }
    // A new file name busts listFilms' cached listing.
    writeFileSync(join(dir, 'other.txt'), '');
    assert.deepEqual(
      listFilms(dir).map((f) => [f.file, f.game, f.gameType]),
      [
        [saved.file, 'MYTH2', 5],
        [short.file, 'MYTH2', null],
      ],
    );
    // Given, they are kept as given; left out of a new save, the game is Myth II's and the type comes from the film.
    assert.equal(saveFilm(dir, film, record({ endedAt: 1_700_000_300, game: 'MYTH3', gameType: 9 })).gameType, 9);
    const { game: _g, gameType: _t, ...bare } = record({ endedAt: 1_700_000_400 });
    const filled = saveFilm(dir, film, bare);
    assert.deepEqual([filled.game, filled.gameType], ['MYTH2', 5]);
  });
});
