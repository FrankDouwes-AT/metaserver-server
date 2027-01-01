import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  decodeSessionPayload,
  deriveSessionKey,
  encodeSessionPayload,
  generateDhKeyPair,
} from '../../../src/protocol/sessionEncryption';

test('generateDhKeyPair/deriveSessionKey: both sides of the handshake agree on the same session key', () => {
  const client = generateDhKeyPair();
  const server = generateDhKeyPair();

  const clientSessionKey = deriveSessionKey(client.privateKey, server.publicKey);
  const serverSessionKey = deriveSessionKey(server.privateKey, client.publicKey);

  assert.deepEqual(clientSessionKey, serverSessionKey);
});

test('encodeSessionPayload/decodeSessionPayload: round trips arbitrary packet bodies', () => {
  const sessionKey = deriveSessionKey(generateDhKeyPair().privateKey, generateDhKeyPair().publicKey);
  const original = Buffer.from('hello, metaserver');

  const encoded = encodeSessionPayload(original, sessionKey);
  assert.notDeepEqual(encoded, original);

  const decoded = decodeSessionPayload(encoded, sessionKey);
  assert.deepEqual(decoded, original);
});

test('decodeSessionPayload: returns null when the session key is wrong (checksum mismatch)', () => {
  const sessionKey = deriveSessionKey(generateDhKeyPair().privateKey, generateDhKeyPair().publicKey);
  const wrongKey = deriveSessionKey(generateDhKeyPair().privateKey, generateDhKeyPair().publicKey);
  const encoded = encodeSessionPayload(Buffer.from('secret'), sessionKey);

  assert.equal(decodeSessionPayload(encoded, wrongKey), null);
});

test('encodeSessionPayload/decodeSessionPayload: round trips an empty body', () => {
  const sessionKey = deriveSessionKey(generateDhKeyPair().privateKey, generateDhKeyPair().publicKey);
  const encoded = encodeSessionPayload(Buffer.alloc(0), sessionKey);
  assert.deepEqual(decodeSessionPayload(encoded, sessionKey), Buffer.alloc(0));
});

