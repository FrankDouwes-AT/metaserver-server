/**
 * Builds a Myth II film file (a "reco" tag, what the game saves in its recordings folder) from
 * the stream a 1.8.x host sends a Films room: FilmHeader chunks, FilmCommand packets and a
 * FilmEnd. Not in the original; every rule here was read off real films and a real stream, and the
 * result was checked byte for byte against the host's own saved film.
 *
 * A film file is:
 *   64-byte tag header   (FILM_TAG_HEADER_SIZE)
 *   film header          the FilmHeader bodies joined, with the length in ticks at +8
 *   command blocks       { long last_block; short byte_count; short command_count; commands }
 *
 * Commands are the FilmCommand bodies minus the per-tick sync commands, packed into blocks of
 * at most FILM_COMMAND_BLOCK_LIMIT bytes; only the last block has last_block = 1.
 */

import { randomInt } from 'crypto';
import type { FilmFileInput } from '../types';

export const FILM_TAG_HEADER_SIZE = 64;
/** A command block's commands never exceed this many bytes. 2047-2049 all reproduce a real
 * 16-block film; 2048 is the natural buffer size. */
export const FILM_COMMAND_BLOCK_LIMIT = 2048;
/** A command's first two shorts are its length (header included) and its type; the per-tick
 * sync command (8 bytes: length, 0x00ff, tick) is streamed but never saved. */
export const FILM_SYNC_COMMAND_TYPE = 0x00ff;
const FILM_COMMAND_MINIMUM_SIZE = 4;
/** Inside the film header: the header's own size (a long at +4) and the length in ticks (a
 * long at +8, 0 in the stream, filled from FilmEnd). */
export const FILM_HEADER_SIZE_OFFSET = 4;
export const FILM_HEADER_LENGTH_OFFSET = 8;
/** Inside the film header: new_game_parameter_data (`short type; short scoring; ...`, as in a game description). */
export const FILM_HEADER_PARAMETERS_OFFSET = 0x24;
const FILM_TAG_NAME_OFFSET = 4;
const FILM_TAG_NAME_LENGTH = 31; // name[32], NUL-terminated
const FILM_TAG_VERSION = 3;
const FILM_TAG_OWNER_NONE = 0xff;

/** The film header's own declared size, or null while fewer than 8 bytes have arrived. */
export function declaredFilmHeaderSize(header: Buffer): number | null {
  return header.length >= FILM_HEADER_LENGTH_OFFSET ? header.readUInt32BE(FILM_HEADER_SIZE_OFFSET) : null;
}

/** Splits FilmCommand bodies into single commands by their length fields. Throws on a length
 * that is too small or runs past the body - the stream is then unusable. */
export function splitFilmCommands(chunks: Buffer[]): Buffer[] {
  const commands: Buffer[] = [];
  for (const chunk of chunks) {
    let offset = 0;
    while (offset < chunk.length) {
      if (chunk.length - offset < FILM_COMMAND_MINIMUM_SIZE) throw new Error(`truncated film command at byte ${offset} of a ${chunk.length}-byte chunk`);
      const length = chunk.readUInt16BE(offset);
      if (length < FILM_COMMAND_MINIMUM_SIZE || offset + length > chunk.length) {
        throw new Error(`film command length ${length} at byte ${offset} doesn't fit its ${chunk.length}-byte chunk`);
      }
      commands.push(chunk.subarray(offset, offset + length));
      offset += length;
    }
  }
  return commands;
}

export function isFilmSyncCommand(command: Buffer): boolean {
  return command.readUInt16BE(2) === FILM_SYNC_COMMAND_TYPE;
}

/** Four random printable characters - Myth gives each saved film its own; any will do. */
export function randomFilmTagId(): string {
  return Array.from({ length: 4 }, () => String.fromCharCode(randomInt(0x61, 0x7b))).join('');
}

export function buildFilmFile(input: FilmFileInput): Buffer {
  const declared = declaredFilmHeaderSize(input.header);
  if (declared === null || declared !== input.header.length) {
    throw new Error(`film header is ${input.header.length} bytes, but declares ${declared ?? 'no size'}`);
  }
  if (declared < FILM_HEADER_LENGTH_OFFSET + 4) throw new Error(`film header is only ${declared} bytes`);
  const header = Buffer.from(input.header);
  header.writeUInt32BE(input.lengthTicks >>> 0, FILM_HEADER_LENGTH_OFFSET);

  const commands = splitFilmCommands(input.commandChunks).filter((command) => !isFilmSyncCommand(command));
  const blocks: Buffer[][] = [[]];
  let blockBytes = 0;
  for (const command of commands) {
    if (blockBytes + command.length > FILM_COMMAND_BLOCK_LIMIT && blocks[blocks.length - 1]!.length > 0) {
      blocks.push([]);
      blockBytes = 0;
    }
    blocks[blocks.length - 1]!.push(command);
    blockBytes += command.length;
  }
  const blockBuffers = blocks.map((block, index) => {
    const bytes = block.reduce((sum, command) => sum + command.length, 0);
    const prefix = Buffer.alloc(8);
    prefix.writeUInt32BE(index === blocks.length - 1 ? 1 : 0, 0);
    prefix.writeUInt16BE(bytes, 4);
    prefix.writeUInt16BE(block.length, 6);
    return Buffer.concat([prefix, ...block]);
  });

  const data = Buffer.concat([header, ...blockBuffers]);
  const tag = Buffer.alloc(FILM_TAG_HEADER_SIZE);
  // short identifier, byte flags, byte type: all 0 (bytes 0-3)
  Buffer.from(input.name, 'latin1').subarray(0, FILM_TAG_NAME_LENGTH).copy(tag, FILM_TAG_NAME_OFFSET);
  tag.write('reco', 0x24, 'latin1');
  Buffer.from(input.tagId.padEnd(4, ' '), 'latin1').subarray(0, 4).copy(tag, 0x28);
  tag.writeUInt32BE(FILM_TAG_HEADER_SIZE, 0x2c); // data offset
  tag.writeUInt32BE(data.length, 0x30); // data size, as a named (saved) film has it
  // long user_data 0 (0x34)
  tag.writeUInt16BE(FILM_TAG_VERSION, 0x38);
  tag.writeUInt8(0, 0x3a); // destination
  tag.writeUInt8(FILM_TAG_OWNER_NONE, 0x3b);
  tag.write('mth2', 0x3c, 'latin1');
  return Buffer.concat([tag, data]);
}
