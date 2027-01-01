import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildFilmFile, FILM_COMMAND_BLOCK_LIMIT, isFilmSyncCommand, randomFilmTagId, splitFilmCommands } from '../../../src/rooms/filmFile';
import { FIXTURE_FILM_TAG_ID, fixtureFile, fixtureStream, withTagSize } from '../../helpers/films';

test('buildFilmFile: a real stream becomes the host\'s own saved film, byte for byte', () => {
  const stream = fixtureStream();
  const film = buildFilmFile({ header: stream.header, commandChunks: stream.commands, lengthTicks: stream.lengthTicks, name: 'Last Recording', tagId: FIXTURE_FILM_TAG_ID });
  assert.deepEqual(film, withTagSize(fixtureFile('host-last-recording.film')));
});

test('buildFilmFile: the tag header names the film and marks it a version 3 reco tag', () => {
  const stream = fixtureStream();
  const film = buildFilmFile({ header: stream.header, commandChunks: stream.commands, lengthTicks: stream.lengthTicks, name: 'A name longer than the 31 characters a tag name holds', tagId: 'abcd' });
  assert.equal(film.subarray(4, 36).toString('latin1'), 'A name longer than the 31 chara\0');
  assert.equal(film.subarray(0x24, 0x2c).toString('latin1'), 'recoabcd');
  assert.equal(film.readUInt32BE(0x2c), 64);
  assert.equal(film.readUInt32BE(0x30), film.length - 64);
  assert.equal(film.readUInt16BE(0x38), 3);
  assert.equal(film.readUInt8(0x3b), 0xff);
  assert.equal(film.subarray(0x3c, 0x40).toString('latin1'), 'mth2');
  // The length the stream left at 0 is filled in from FilmEnd.
  assert.equal(stream.header.readUInt32BE(8), 0);
  assert.equal(film.readUInt32BE(64 + 8), 5700);
});

test('buildFilmFile: a long film is split into command blocks exactly as Myth does (a real 16-block film)', () => {
  const original = fixtureFile('reconem2.film');
  const headerSize = original.readUInt32BE(0x44);
  const header = Buffer.from(original.subarray(64, 64 + headerSize));
  const lengthTicks = header.readUInt32BE(8);
  header.writeUInt32BE(0, 8);
  // Its commands, block by block, as if they had been streamed.
  const commands: Buffer[] = [];
  let blocks = 0;
  for (let offset = 64 + headerSize; offset < original.length; blocks++) {
    const bytes = original.readUInt16BE(offset + 4);
    commands.push(...splitFilmCommands([original.subarray(offset + 8, offset + 8 + bytes)]));
    offset += 8 + bytes;
  }
  assert.equal(blocks, 16);
  const film = buildFilmFile({ header, commandChunks: commands, lengthTicks, name: 'x', tagId: 'nem2' });
  assert.deepEqual(film.subarray(64), original.subarray(64));
});

test('buildFilmFile: sync commands are dropped, and one chunk may carry several commands', () => {
  const header = Buffer.alloc(16);
  header.writeUInt32BE(16, 4);
  const sync = Buffer.from('000800ff00000009', 'hex');
  const command = (tick: number) => Buffer.from(`000a0100${tick.toString(16).padStart(8, '0')}abcd`, 'hex');
  const film = buildFilmFile({ header, commandChunks: [sync, Buffer.concat([command(10), sync, command(11)])], lengthTicks: 12, name: 'n', tagId: 'tttt' });
  const blocks = film.subarray(64 + 16);
  assert.equal(blocks.readUInt32BE(0), 1, 'the only block is the last one');
  assert.equal(blocks.readUInt16BE(4), 20);
  assert.equal(blocks.readUInt16BE(6), 2);
  assert.deepEqual(blocks.subarray(8), Buffer.concat([command(10), command(11)]));
  assert.ok(isFilmSyncCommand(sync));
});

test('buildFilmFile: blocks stay within FILM_COMMAND_BLOCK_LIMIT, and only the last is marked last', () => {
  const header = Buffer.alloc(12);
  header.writeUInt32BE(12, 4);
  const command = Buffer.alloc(100);
  command.writeUInt16BE(100, 0);
  command.writeUInt16BE(0x0100, 2);
  const film = buildFilmFile({ header, commandChunks: Array(50).fill(command), lengthTicks: 1, name: 'n', tagId: 'tttt' });
  const flags: number[] = [];
  for (let offset = 64 + 12; offset < film.length; ) {
    const bytes = film.readUInt16BE(offset + 4);
    assert.ok(bytes <= FILM_COMMAND_BLOCK_LIMIT);
    flags.push(film.readUInt32BE(offset));
    offset += 8 + bytes;
  }
  assert.deepEqual(flags, [0, 0, 1]); // 20 + 20 + 10 commands
});

test('buildFilmFile: a header that doesn\'t match its declared size, or a broken command, is refused', () => {
  const stream = fixtureStream();
  assert.throws(() => buildFilmFile({ header: stream.header.subarray(0, 2000), commandChunks: [], lengthTicks: 1, name: 'n', tagId: 'tttt' }), /declares 2600/);
  assert.throws(() => buildFilmFile({ header: stream.header, commandChunks: [Buffer.from('00ff0100', 'hex')], lengthTicks: 1, name: 'n', tagId: 'tttt' }), /doesn't fit/);
  const tiny = Buffer.alloc(8);
  tiny.writeUInt32BE(8, 4);
  assert.throws(() => buildFilmFile({ header: tiny, commandChunks: [], lengthTicks: 1, name: 'n', tagId: 'tttt' }), /only 8 bytes/);
  assert.throws(() => splitFilmCommands([Buffer.from('0002', 'hex')]), /truncated/);
  assert.throws(() => splitFilmCommands([Buffer.from('00020000', 'hex')]), /length 2/);
});

test('randomFilmTagId: four letters', () => {
  assert.match(randomFilmTagId(), /^[a-z]{4}$/);
});
