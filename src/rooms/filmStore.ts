/**
 * Films saved by Films rooms: each game's
 * `<end time>-<room name>-<game id>.film` next to a same-named `.json` FilmRecord, flat in FILMS_DIR. Rooms write them (they have no database
 * access - they only talk to userd over the room-link), and the web admin reads them back,
 * matching a film to its scored game by room, roster and time (findFilmForGame).
 */

import { closeSync, existsSync, mkdirSync, openSync, readdirSync, readFileSync, readSync, renameSync, unlinkSync, writeFileSync } from 'fs';
import { rename, writeFile } from 'fs/promises';
import { join } from 'path';
import { roomName } from './roomNames';
import { FILM_HEADER_PARAMETERS_OFFSET, FILM_TAG_HEADER_SIZE } from './filmFile';
import { GAME_DESCRIPTION_SCORING_OFFSET } from '../protocol/constants';
import type { FilmMatchQuery, FilmRecord, NewFilmRecord } from '../types';

const FILM_FILE_PATTERN = /^[A-Za-z0-9_-]+\.film$/;
/** How films were named before `<end time>-<room name>-<game id>` (renameOldFilms). */
const OLD_FILM_FILE_PATTERN = /^\d{4}-\d\d-\d\dT[\d-]+Z-room\d+-game\d+(-\d+)?\.film$/;
/** How long after a film ends its game may be scored and still count as the same game - the
 * second agreeing report usually follows within a few seconds. */
export const FILM_MATCH_WINDOW_SECONDS = 5 * 60;

/** Films being written by saveFilmInBackground (full paths): taken, though not on disk yet, so two saves at once never
 * pick the same name. */
const pendingFilms = new Set<string>();

/** Writes the film and its record; returns the record. `record.file`/`size` are filled in here. */
export function saveFilm(dir: string, film: Buffer, record: NewFilmRecord): FilmRecord {
  mkdirSync(dir, { recursive: true });
  const saved: FilmRecord = { game: 'MYTH2', gameType: filmGameType(film), ...record, file: freeFilmFileName(dir, record), size: film.length };
  writeFileSync(join(dir, saved.file), film);
  writeRecord(dir, saved);
  return saved;
}

/** saveFilm without blocking (a film is up to 16 MB, and a synchronous write pauses every room).
 * The record, name included, is known at once (the room sends it with the game's score); `written` settles when both
 * files are on disk. The `.json` goes last, so the film is only listed once complete. */
export function saveFilmInBackground(dir: string, film: Buffer, record: NewFilmRecord): { record: FilmRecord; written: Promise<void> } {
  mkdirSync(dir, { recursive: true });
  const saved: FilmRecord = { game: 'MYTH2', gameType: filmGameType(film), ...record, file: freeFilmFileName(dir, record), size: film.length };
  const path = join(dir, saved.file);
  pendingFilms.add(path);
  const written = (async () => {
    try {
      await writeFile(path, film);
      // Renamed into place, so a listing never parses it half-written (and then caches that).
      const recordPath = join(dir, recordFileName(saved.file));
      await writeFile(`${recordPath}.partial`, recordText(saved));
      await rename(`${recordPath}.partial`, recordPath);
    } finally {
      pendingFilms.delete(path);
    }
  })();
  return { record: saved, written };
}

/** `<end time>-<room name>-<game id>.film`, with `-2`, `-3`... if that's taken in `dir`. */
function freeFilmFileName(dir: string, record: Pick<FilmRecord, 'endedAt' | 'roomId' | 'gameId'>): string {
  const stamp = new Date(record.endedAt * 1000).toISOString().replace(/[:.]/g, '-');
  const name = `${stamp}-${fileSafeRoomName(record.roomId)}-${record.gameId}`;
  let base = name;
  const taken = (file: string): boolean => existsSync(join(dir, file)) || pendingFilms.has(join(dir, file));
  for (let n = 2; taken(`${base}.film`); n++) base = `${name}-${n}`;
  return `${base}.film`;
}

const recordFileName = (filmFile: string): string => filmFile.replace(/\.film$/, '.json');
const recordText = (record: FilmRecord): string => `${JSON.stringify(record, null, 2)}\n`;

function writeRecord(dir: string, record: FilmRecord): void {
  writeFileSync(join(dir, recordFileName(record.file)), recordText(record));
}

/** Renames films saved under the old `<end time>-room<id>-game<id>` names to the current
 * ones, their records with them; returns how many. Run at startup. */
export function renameOldFilms(dir: string): number {
  let renamed = 0;
  for (const record of listFilms(dir)) {
    if (!OLD_FILM_FILE_PATTERN.test(record.file)) continue;
    const old = record.file;
    const moved: FilmRecord = { ...record, file: freeFilmFileName(dir, record) };
    renameSync(join(dir, old), join(dir, moved.file));
    writeRecord(dir, moved);
    unlinkSync(join(dir, old.replace(/\.film$/, '.json')));
    renamed++;
  }
  return renamed;
}

/** The room's name as FILM_FILE_PATTERN allows it: accents and apostrophes dropped, anything
 * else that isn't a letter or digit a dash ("Gonen's Bridge" -> "Gonens-Bridge"). */
function fileSafeRoomName(roomId: number): string {
  const name = roomName(roomId)
    .normalize('NFD')
    .replace(/[\u0300-\u036f'\u2019]/g, '')
    .replace(/[^A-Za-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
  return name || String(roomId);
}

/** Every saved film's record, newest first. Unreadable records are skipped. */
/** The last listing per directory, keyed by its file names: every page that shows films lists
 * them, and parsing every `.json` per view was the cost. Every change this store makes adds, renames or removes a file, so
 * the names catch it; each importer of this module keeps its own,
 * all right. A `.json` hand-edited in place shows once any film is added or removed. */
const listings = new Map<string, { names: string; records: FilmRecord[] }>();

export function listFilms(dir: string): FilmRecord[] {
  if (!existsSync(dir)) return [];
  const names = readdirSync(dir).sort();
  const key = names.join('\n');
  const cached = listings.get(dir);
  if (cached?.names === key) return [...cached.records];
  const present = new Set(names);
  const records: FilmRecord[] = [];
  let unreadable = false;
  for (const name of names) {
    if (!name.endsWith('.json')) continue;
    try {
      const record = JSON.parse(readFileSync(join(dir, name), 'utf8')) as Partial<FilmRecord> & Omit<FilmRecord, 'game' | 'gameType'>;
      if (FILM_FILE_PATTERN.test(record.file) && present.has(record.file)) {
        // A record from before `game`/`gameType` were kept: the game is Myth II's, the game type is in the film itself.
        records.push({ ...record, game: record.game ?? 'MYTH2', gameType: record.gameType !== undefined ? record.gameType : readFilmGameType(join(dir, record.file)) });
      }
    } catch {
      // a half-written or hand-edited record: not listed, and the listing isn't kept, so it is read again next time
      unreadable = true;
    }
  }
  // Same second: the later-saved one has the longer (suffixed) name, then compare plainly.
  records.sort((a, b) => b.endedAt - a.endedAt || b.file.length - a.file.length || (a.file < b.file ? 1 : a.file > b.file ? -1 : 0));
  if (unreadable) listings.delete(dir);
  else listings.set(dir, { names: key, records });
  return [...records];
}

/** Where a film's game type (new_game_parameter_data's `scoring`) is in the file. */
const FILM_GAME_TYPE_OFFSET = FILM_TAG_HEADER_SIZE + FILM_HEADER_PARAMETERS_OFFSET + GAME_DESCRIPTION_SCORING_OFFSET;

/** A film's game type from its header, or null when the film is too short to hold it. */
export function filmGameType(film: Buffer): number | null {
  return film.length >= FILM_GAME_TYPE_OFFSET + 2 ? film.readInt16BE(FILM_GAME_TYPE_OFFSET) : null;
}

/** filmGameType read from a saved film (only its two bytes), null when it can't be read. */
function readFilmGameType(path: string): number | null {
  try {
    const fd = openSync(path, 'r');
    try {
      const bytes = Buffer.alloc(2);
      return readSync(fd, bytes, 0, 2, FILM_GAME_TYPE_OFFSET) === 2 ? bytes.readInt16BE(0) : null;
    } finally {
      closeSync(fd);
    }
  } catch {
    return null;
  }
}

/** Where a saved film is, or null for a name that isn't a film in `dir` (no paths accepted). The web download streams it from there. */
export function filmPath(dir: string, file: string): string | null {
  if (!FILM_FILE_PATTERN.test(file)) return null;
  const path = join(dir, file);
  return existsSync(path) ? path : null;
}

/** A saved film's bytes, or null for a name that isn't a film in `dir` (no paths accepted). */
export function readFilm(dir: string, file: string): Buffer | null {
  const path = filmPath(dir, file);
  return path ? readFileSync(path) : null;
}

/** Whether two films are the same game: same room, same players, and their start-to-end
 * times overlap (one game can't be played twice at once by the same players in one room). */
function isSameGame(a: FilmRecord, b: FilmRecord): boolean {
  if (a.roomId !== b.roomId || a.playerIds.length !== b.playerIds.length) return false;
  if (!a.playerIds.every((id) => b.playerIds.includes(id))) return false;
  return a.startedAt < b.endedAt && b.startedAt < a.endedAt;
}

/** The films that are another saved copy of the same game (isSameGame), leaving one copy of
 * each game: the one covering the most ticks (FilmEnd's length; a copy cut short covers fewer),
 * then the largest (more commands), then the newest (`films` is newest first). */
export function findDuplicateFilms(films: FilmRecord[]): FilmRecord[] {
  const kept: FilmRecord[] = [];
  const duplicates: FilmRecord[] = [];
  for (const film of [...films].sort((a, b) => b.lengthTicks - a.lengthTicks || b.size - a.size)) {
    (kept.some((k) => isSameGame(k, film)) ? duplicates : kept).push(film);
  }
  return duplicates;
}

/** Deletes a saved film and its record; false for a name that isn't a film in `dir`. */
export function deleteFilm(dir: string, file: string): boolean {
  if (!FILM_FILE_PATTERN.test(file) || !existsSync(join(dir, file))) return false;
  unlinkSync(join(dir, file));
  const record = join(dir, file.replace(/\.film$/, '.json'));
  if (existsSync(record)) unlinkSync(record);
  return true;
}

/** Deletes every saved film (each listFilms record and its .film); returns how many. */
export function deleteAllFilms(dir: string): number {
  return listFilms(dir).filter((film) => deleteFilm(dir, film.file)).length;
}

/** Deletes every duplicate film (findDuplicateFilms); returns the deleted ones. */
export function dedupeFilms(dir: string): FilmRecord[] {
  return findDuplicateFilms(listFilms(dir)).filter((film) => deleteFilm(dir, film.file));
}

/** The film of a scored game: same room, ended at most FILM_MATCH_WINDOW_SECONDS before the
 * game was scored, with every player of the game's standings on the film's roster (the room's
 * roster can hold more) - the latest one if several fit. */
export function findFilmForGame(films: FilmRecord[], game: FilmMatchQuery): FilmRecord | undefined {
  return films
    .filter((film) => film.roomId === game.roomId && game.scoredAt >= film.endedAt && game.scoredAt - film.endedAt <= FILM_MATCH_WINDOW_SECONDS)
    .filter((film) => game.playerIds.length > 0 && game.playerIds.every((id) => film.playerIds.includes(id)))
    .sort((a, b) => b.endedAt - a.endedAt)[0];
}
