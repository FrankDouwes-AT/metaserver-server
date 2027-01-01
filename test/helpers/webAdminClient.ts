/**
 * A one-shot request/response client for the web-admin protocol,
 * mirroring how webd_new/webadmin/cli.ts actually uses it: connect, send one request, read
 * one response, done.
 */

import { connect } from 'net';
import { ShortHeaderFramer } from '../../src/net/shortHeaderFramer';
import { decodeWebResponse } from '../../src/protocol/webAdmin/packets';
import type { WebResponseEnvelope } from '../../src/types';

export function sendWebRequest(port: number, request: Buffer, timeoutMs = 2000): Promise<WebResponseEnvelope> {
  return new Promise((resolve, reject) => {
    const socket = connect(port, '127.0.0.1');
    const framer = new ShortHeaderFramer();

    const timer = setTimeout(() => {
      socket.destroy();
      reject(new Error('timed out waiting for web-admin response'));
    }, timeoutMs);

    socket.once('connect', () => socket.write(request));
    socket.once('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
    socket.on('data', (chunk: Buffer) => {
      const packets = framer.push(chunk);
      if (packets.length > 0) {
        clearTimeout(timer);
        resolve(decodeWebResponse(packets[0]!.body));
        socket.end();
      }
    });
  });
}
