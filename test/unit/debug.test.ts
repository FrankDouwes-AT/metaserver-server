import { mock, test } from 'node:test';
import assert from 'node:assert/strict';
import { debugHexDump, formatHexDump, isDebugEnabled } from '../../src/debug';

test('formatHexDump: empty buffer', () => {
  assert.equal(formatHexDump(Buffer.alloc(0)), '(empty)');
});

test('formatHexDump: single short line includes offset, hex bytes, and ASCII gutter', () => {
  const dump = formatHexDump(Buffer.from('Hi!', 'ascii'));
  assert.equal(dump, '00000000  48 69 21                                         Hi!');
});

test('formatHexDump: non-printable bytes render as dots in the ASCII gutter', () => {
  const dump = formatHexDump(Buffer.from([0x00, 0x41, 0xff]));
  assert.match(dump, /\.A\.$/);
});

test('formatHexDump: wraps to a new 16-byte line per row, with offsets in hex', () => {
  const dump = formatHexDump(Buffer.alloc(17, 0x61));
  const lines = dump.split('\n');
  assert.equal(lines.length, 2);
  assert.match(lines[0]!, /^00000000  /);
  assert.match(lines[1]!, /^00000010  /);
});

test('debugHexDump formats the body only when DEBUG is on (performance-wins.md it runs for every packet)', () => {
  const log = mock.method(console, 'log', () => undefined);
  try {
    if (!isDebugEnabled()) {
      // Reading this body at all throws: with DEBUG off it must never be formatted.
      const untouchable = new Proxy(Buffer.alloc(4), { get: () => { throw new Error('the body was read'); } });
      debugHexDump('[conn 1] -> Packet body:', untouchable);
      assert.equal(log.mock.callCount(), 0);
    } else {
      debugHexDump('[conn 1] -> Packet body:', Buffer.from('Hi!', 'ascii'));
      assert.deepEqual(log.mock.calls[0]!.arguments, ['[debug]', `[conn 1] -> Packet body:\n${formatHexDump(Buffer.from('Hi!', 'ascii'))}`]);
    }
  } finally {
    log.mock.restore();
  }
});
