/**
 * Ported from common/network_queues.c's get_next_packet_from_queue() - see
 *'s Framing section.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { PacketFramer } from '../../../src/net/packetFramer';
import { buildPacket, encodeHeader } from '../../../src/protocol/packets';
import { MAXIMUM_PACKET_LENGTH } from '../../../src/protocol/constants';
import { PacketType } from '../../../src/types';

test('one full packet in one chunk', () => {
  const framer = new PacketFramer();
  const packets = framer.push(buildPacket(PacketType.Keepalive));
  assert.equal(packets.length, 1);
  assert.equal(packets[0]!.type, PacketType.Keepalive);
});

test('a packet split across multiple chunks is only emitted once fully received', () => {
  const framer = new PacketFramer();
  const packet = buildPacket(PacketType.Login, Buffer.from('hello world'));

  assert.equal(framer.push(packet.subarray(0, 3)).length, 0);
  assert.equal(framer.push(packet.subarray(3, 10)).length, 0);
  const finished = framer.push(packet.subarray(10));
  assert.equal(finished.length, 1);
  assert.deepEqual(finished[0]!.body, Buffer.from('hello world'));
});

test('multiple packets delivered in one chunk are all emitted, in order', () => {
  const framer = new PacketFramer();
  const combined = Buffer.concat([buildPacket(PacketType.Login), buildPacket(PacketType.Logout), buildPacket(PacketType.Keepalive)]);
  const packets = framer.push(combined);
  assert.deepEqual(
    packets.map((p) => p.type),
    [PacketType.Login, PacketType.Logout, PacketType.Keepalive],
  );
});

test('leftover bytes after a complete packet are retained for the next push', () => {
  const framer = new PacketFramer();
  const first = buildPacket(PacketType.Login);
  const secondStart = buildPacket(PacketType.Logout).subarray(0, 4);
  const packets = framer.push(Buffer.concat([first, secondStart]));
  assert.equal(packets.length, 1);
  assert.equal(packets[0]!.type, PacketType.Login);
});

test('rejects a bad packet identifier instead of silently misparsing', () => {
  const framer = new PacketFramer();
  const bad = Buffer.concat([Buffer.from([0xba, 0xad]), Buffer.alloc(6)]);
  assert.throws(() => framer.push(bad));
});

test('rejects a packet claiming a length over MAXIMUM_PACKET_LENGTH', () => {
  const framer = new PacketFramer();
  const header = encodeHeader(PacketType.Login, MAXIMUM_PACKET_LENGTH); // body length alone already exceeds the cap
  assert.throws(() => framer.push(header));
});

test('accepts a packet whose length equals MAXIMUM_PACKET_LENGTH exactly (boundary)', () => {
  const framer = new PacketFramer();
  const body = Buffer.alloc(MAXIMUM_PACKET_LENGTH - 8);
  const packets = framer.push(buildPacket(PacketType.Login, body));
  assert.equal(packets.length, 1);
  assert.equal(packets[0]!.body.length, body.length);
});


test("a packet's body stays intact while later chunks arrive (the empty-buffer path keeps the chunk, no copy)", () => {
  const framer = new PacketFramer();
  const first = buildPacket(PacketType.Login, Buffer.from('first'));
  const second = buildPacket(PacketType.Login, Buffer.from('second'));
  const [packet] = framer.push(first);
  // The rest arrives in pieces: the buffered path (concat) and the empty path both run.
  assert.deepEqual(framer.push(second.subarray(0, 3)), []);
  const [later] = framer.push(second.subarray(3));
  assert.deepEqual(packet!.body, Buffer.from('first'));
  assert.deepEqual(later!.body, Buffer.from('second'));
  assert.equal(framer.buffered.length, 0);
});
