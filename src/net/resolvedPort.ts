/**
 * Reads back the actual TCP port a net.Server bound to - needed when it was started with
 * port 0 (let the OS assign a free one), which every server class in this project supports
 * specifically so the test suite (test/helpers/testHarness.ts) can run fully isolated,
 * collision-free servers per test instead of fighting over fixed ports like 6321/6323/6322.
 */

import type { Server } from 'net';

export function resolvedPort(server: Server): number {
  const address = server.address();
  if (address && typeof address === 'object') return address.port;
  throw new Error('server is not listening');
}
