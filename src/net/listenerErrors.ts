/** Error handling shared by the main listeners. */

import type { Server } from 'node:net';
import type { ListenerErrorHandler } from '../types';

/**
 * An `'error'` listener for a main listener (userd, room link, web admin, HTML admin, game search).
 * Before it is listening (a bind failure such as EADDRINUSE) the error is rethrown, exactly what an
 * unhandled `'error'` event did: startup fails. Once it was listening, the error is logged and handed
 * to `handler()` (src/index.ts's fatal path), or rethrown when there is none.
 */
export function watchListenerErrors(server: Server, name: string, handler: () => ListenerErrorHandler | undefined): void {
  let wasListening = false;
  server.once('listening', () => {
    wasListening = true;
  });
  server.on('error', (err: Error) => {
    const onError = handler();
    if (!wasListening || !onError) throw err;
    console.error(`[${name}] listener error: ${err.message}`);
    onError(name, err);
  });
}
