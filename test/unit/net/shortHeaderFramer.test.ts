import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ShortHeaderFramer } from '../../../src/net/shortHeaderFramer';
import { buildShortPacket } from '../../../src/protocol/shortHeader';

test('one full packet in one chunk', () => {
  const framer = new ShortHeaderFramer();
  const packets = framer.push(buildShortPacket(5, Buffer.from('hi')));
  assert.equal(packets.length, 1);
  assert.equal(packets[0]!.type, 5);
  assert.deepEqual(packets[0]!.body, Buffer.from('hi'));
});

test('a packet split across multiple chunks is only emitted once fully received', () => {
  const framer = new ShortHeaderFramer();
  const packet = buildShortPacket(1, Buffer.from('hello'));
  assert.equal(framer.push(packet.subarray(0, 2)).length, 0);
  const finished = framer.push(packet.subarray(2));
  assert.equal(finished.length, 1);
  assert.deepEqual(finished[0]!.body, Buffer.from('hello'));
});

test('multiple packets in one chunk, in order', () => {
  const framer = new ShortHeaderFramer();
  const combined = Buffer.concat([buildShortPacket(1), buildShortPacket(2), buildShortPacket(3)]);
  const packets = framer.push(combined);
  assert.deepEqual(
    packets.map((p) => p.type),
    [1, 2, 3],
  );
});

test('rejects a negative/out-of-bounds length (decoded via signed readInt16)', () => {
  const framer = new ShortHeaderFramer();
  const bad = Buffer.from([0, 1, 0x80, 0x00]); // type=1, length=-32768 signed
  assert.throws(() => framer.push(bad));
});

test('waits for more data rather than throwing when a declared length just hasn\'t arrived yet', () => {
  const framer = new ShortHeaderFramer();
  const header = Buffer.from([0, 1, 0, 10]); // type=1, length=10, but body not sent yet
  assert.equal(framer.push(header).length, 0);
});

test("a packet's body stays intact while later chunks arrive (the empty-buffer path keeps the chunk, no copy)", () => {
  const framer = new ShortHeaderFramer();
  const [packet] = framer.push(buildShortPacket(5, Buffer.from('first')));
  const second = buildShortPacket(6, Buffer.from('second'));
  assert.deepEqual(framer.push(second.subarray(0, 3)), []);
  const [later] = framer.push(second.subarray(3));
  assert.deepEqual(packet!.body, Buffer.from('first'));
  assert.deepEqual([later!.type, later!.body], [6, Buffer.from('second')]);
});
