import { test } from 'node:test';
import assert from 'node:assert/strict';
import { PacketReader, PacketWriter } from '../../../src/protocol/binary';

test('PacketWriter/PacketReader: big-endian round trip for every integer width', () => {
  const buffer = new PacketWriter().writeUInt16(0xdead).writeInt16(-1).writeInt32(-70000).toBuffer();
  // 0xDEAD big-endian, then -1 as 0xFFFF, then -70000 as a 4-byte two's complement value.
  assert.deepEqual(buffer.subarray(0, 2), Buffer.from([0xde, 0xad]));

  const r = new PacketReader(buffer);
  assert.equal(r.readUInt16(), 0xdead);
  assert.equal(r.readInt16(), -1);
  assert.equal(r.readInt32(), -70000);
});

test('writeUInt16/readUInt16: represents values above the signed int16 range (ports go up to 65535)', () => {
  const buffer = new PacketWriter().writeUInt16(54321).toBuffer();
  assert.equal(new PacketReader(buffer).readUInt16(), 54321);
});

test('writeFixedString/readFixedString: pads with NUL, truncates on read at the first NUL', () => {
  const buffer = new PacketWriter().writeFixedString('hi', 8).toBuffer();
  assert.equal(buffer.length, 8);
  assert.deepEqual(buffer, Buffer.from('hi\0\0\0\0\0\0', 'ascii'));
  assert.equal(new PacketReader(buffer).readFixedString(8), 'hi');
});

test('writeFixedString: truncates a value longer than the field', () => {
  const buffer = new PacketWriter().writeFixedString('this is way too long', 5).toBuffer();
  assert.equal(buffer.length, 5);
  assert.equal(new PacketReader(buffer).readFixedString(5), 'this ');
});

test('writeCString/readCString: variable-length, NUL-terminated, offset advances past the NUL', () => {
  const buffer = new PacketWriter().writeCString('hello').writeCString('world').toBuffer();
  const r = new PacketReader(buffer);
  assert.equal(r.readCString(), 'hello');
  assert.equal(r.readCString(), 'world');
  assert.equal(r.remaining, 0);
});

test('readCString: reads to end of buffer if no NUL is present', () => {
  const r = new PacketReader(Buffer.from('nonul', 'ascii'));
  assert.equal(r.readCString(), 'nonul');
});

test('readBytes/writeBytes: raw passthrough, offset tracked correctly alongside other fields', () => {
  const payload = Buffer.from([1, 2, 3, 4]);
  const buffer = new PacketWriter().writeInt16(7).writeBytes(payload).writeInt16(9).toBuffer();
  const r = new PacketReader(buffer);
  assert.equal(r.readInt16(), 7);
  assert.deepEqual(r.readBytes(4), payload);
  assert.equal(r.readInt16(), 9);
});

test('PacketWriter: the one growing buffer writes exactly what a Buffer per field did, past its first size too', () => {
  // The per-field writer it replaced (performance-wins.md P10), as the reference.
  const fields: Array<[string, (w: PacketWriter) => PacketWriter, Buffer]> = [];
  const u16 = Buffer.alloc(2); u16.writeUInt16BE(65535);
  const i32 = Buffer.alloc(4); i32.writeInt32BE(-70000);
  const u32 = Buffer.alloc(4); u32.writeUInt32BE(0xfeedface);
  const fixed = Buffer.alloc(10); fixed.write('room', 0, 10, 'ascii');
  fields.push(['u16', (w) => w.writeUInt16(65535), u16]);
  fields.push(['i32', (w) => w.writeInt32(-70000), i32]);
  fields.push(['u32', (w) => w.writeUInt32(0xfeedface), u32]);
  fields.push(['u8 wraps like Buffer.from', (w) => w.writeUInt8(-1), Buffer.from([255])]);
  fields.push(['fixed', (w) => w.writeFixedString('room', 10), fixed]);
  fields.push(['empty fixed', (w) => w.writeFixedString('x', 0), Buffer.alloc(0)]);
  fields.push(['cstring', (w) => w.writeCString('h\u00e9llo'), Buffer.from('h\u00e9llo\0', 'ascii')]);
  fields.push(['padding', (w) => w.writePadding(3), Buffer.alloc(3)]);
  fields.push(['bytes', (w) => w.writeBytes(Buffer.from([1, 2, 3])), Buffer.from([1, 2, 3])]);
  // Enough rounds to grow the buffer several times, with fields straddling each boundary.
  const writer = new PacketWriter();
  const expected: Buffer[] = [];
  for (let round = 0; round < 200; round++) {
    for (const [, write, bytes] of fields) {
      write(writer);
      expected.push(bytes);
    }
  }
  const out = writer.toBuffer();
  assert.deepEqual(out, Buffer.concat(expected));
  // A copy: more writes don't change a buffer already handed out.
  writer.writeUInt32(1);
  assert.equal(out.length, Buffer.concat(expected).length);
  assert.deepEqual(new PacketWriter().toBuffer(), Buffer.alloc(0));
});
