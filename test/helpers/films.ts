/**
 * A real film stream and the films it matches (test/fixtures/films/,:
 *
 * - stream-header.bin / stream-commands.bin: what a Myth II 1.8.5 host (bloodwight, player 2,
 *   with AshenDwarf, player 1) streamed to a Films room for a 3:10 game on 2026-09-28 - the
 *   three FilmHeader bodies (1024 + 1024 + 552 bytes) joined, and the 1814 FilmCommand bodies
 *   joined (one command each, so their length fields split them again). The FilmEnd said 5700.
 * - host-last-recording.film: the host's own "Last Recording" of that game.
 * - reconem2.film: a longer film from 2005 ("they're coming right for us", 16 command blocks).
 */

import { readFileSync } from 'fs';
import { join } from 'path';
import { splitFilmCommands } from '../../src/rooms/filmFile';

const FIXTURES = join(__dirname, '..', 'fixtures', 'films');

export const FIXTURE_FILM_LENGTH_TICKS = 5700;
/** The host's saved film has this tag id; any is valid, the builder is handed this one to compare. */
export const FIXTURE_FILM_TAG_ID = 's%=g';
export const FIXTURE_HOST_PLAYER_ID = 2;
export const FIXTURE_OTHER_PLAYER_ID = 1;

export function fixtureFile(name: string): Buffer {
  return readFileSync(join(FIXTURES, name));
}

/** The stream as the host sent it: header chunks and one command per FilmCommand packet. */
export function fixtureStream() {
  const header = fixtureFile('stream-header.bin');
  return {
    header,
    headerChunks: [header.subarray(0, 1024), header.subarray(1024, 2048), header.subarray(2048)],
    commands: splitFilmCommands([fixtureFile('stream-commands.bin')]),
    lengthTicks: FIXTURE_FILM_LENGTH_TICKS,
  };
}

/** A film with the tag header's size field set the way buildFilmFile writes it (the data's
 * length - "Last Recording" leaves it 0), so the rest can be compared byte for byte. */
export function withTagSize(film: Buffer): Buffer {
  const copy = Buffer.from(film);
  copy.writeUInt32BE(copy.length - 64, 0x30);
  return copy;
}
