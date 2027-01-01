/**
 * Small helpers for building/reading the fixed-layout, big-endian binary structs the
 * metaserver protocol uses. The original C server builds packets by memcpy-ing native
 * structs into a buffer and then byteswapping multi-byte fields to network order before
 * sending (see byteswap_packet in common/metaserver_packets.c) - here we just write
 * everything big-endian directly.
 */

/** The writer's first buffer: most packets fit; a long list grows it by doubling. */
const INITIAL_WRITER_CAPACITY = 256;

export class PacketWriter {
  // One buffer, doubled when full, instead of a Buffer per field. Bytes past `length` are
  // always zero (Buffer.alloc), which writeFixedString's and writePadding's NUL fill rely on.
  private buffer = Buffer.alloc(INITIAL_WRITER_CAPACITY);
  private length = 0;

  /** Makes room for `size` more bytes; returns where they start. */
  private reserve(size: number): number {
    const offset = this.length;
    if (offset + size > this.buffer.length) {
      const grown = Buffer.alloc(Math.max(this.buffer.length * 2, offset + size));
      this.buffer.copy(grown, 0, 0, offset);
      this.buffer = grown;
    }
    this.length += size;
    return offset;
  }

  writeUInt16(value: number): this {
    const offset = this.reserve(2);
    this.buffer.writeUInt16BE(value, offset);
    return this;
  }

  writeInt16(value: number): this {
    const offset = this.reserve(2);
    this.buffer.writeInt16BE(value, offset);
    return this;
  }

  writeInt32(value: number): this {
    const offset = this.reserve(4);
    this.buffer.writeInt32BE(value, offset);
    return this;
  }

  writeUInt32(value: number): this {
    const offset = this.reserve(4);
    this.buffer.writeUInt32BE(value, offset);
    return this;
  }

  writeUInt8(value: number): this {
    const offset = this.reserve(1);
    this.buffer.writeUInt8(value & 0xff, offset);
    return this;
  }

  writeBytes(data: Buffer): this {
    const offset = this.reserve(data.length);
    data.copy(this.buffer, offset);
    return this;
  }

  /** Writes a fixed-width, null-padded C string (truncated if too long). */
  writeFixedString(value: string, length: number): this {
    const offset = this.reserve(length);
    this.buffer.write(value, offset, length, 'ascii');
    return this;
  }

  /** Writes a variable-length, NUL-terminated C string. */
  writeCString(value: string): this {
    // 'ascii' writes one byte per UTF-16 unit; the NUL after it is already there.
    const offset = this.reserve(value.length + 1);
    this.buffer.write(value, offset, value.length, 'ascii');
    return this;
  }

  /** Writes `length` zero bytes - for matching an original struct's unused padding fields. */
  writePadding(length: number): this {
    this.reserve(length);
    return this;
  }

  /** A copy of what was written, so the writer's buffer is never shared. */
  toBuffer(): Buffer {
    return Buffer.from(this.buffer.subarray(0, this.length));
  }
}

export class PacketReader {
  private offset = 0;

  constructor(private readonly buffer: Buffer) {}

  readUInt16(): number {
    const v = this.buffer.readUInt16BE(this.offset);
    this.offset += 2;
    return v;
  }

  readInt16(): number {
    const v = this.buffer.readInt16BE(this.offset);
    this.offset += 2;
    return v;
  }

  readInt32(): number {
    const v = this.buffer.readInt32BE(this.offset);
    this.offset += 4;
    return v;
  }

  readUInt32(): number {
    const v = this.buffer.readUInt32BE(this.offset);
    this.offset += 4;
    return v;
  }

  readUInt8(): number {
    const v = this.buffer.readUInt8(this.offset);
    this.offset += 1;
    return v;
  }

  readBytes(length: number): Buffer {
    const v = this.buffer.subarray(this.offset, this.offset + length);
    this.offset += length;
    return v;
  }

  /** Skips `length` bytes - for an original struct's unused padding fields. */
  skip(length: number): void {
    this.offset += length;
  }

  /** Reads a fixed-width C string field, stopping at the first NUL. */
  readFixedString(length: number): string {
    const raw = this.readBytes(length);
    const nul = raw.indexOf(0);
    return raw.toString('ascii', 0, nul === -1 ? raw.length : nul);
  }

  /** Reads a variable-length, NUL-terminated C string (rest-of-buffer if no NUL is found). */
  readCString(): string {
    const start = this.offset;
    let end = start;
    while (end < this.buffer.length && this.buffer[end] !== 0) end++;
    this.offset = Math.min(end + 1, this.buffer.length);
    return this.buffer.toString('ascii', start, end);
  }

  get remaining(): number {
    return this.buffer.length - this.offset;
  }
}
