/** Server-Sent Events on a raw response: named events with ids, and a comment ping so proxies keep an idle stream open. */

import type { ServerResponse } from 'http';

export const STREAM_PING_MS = 15_000;

export interface EventStream {
  send(event: string, data: unknown, id: number | undefined): void;
  close(): void;
}

export function openEventStream(res: ServerResponse): EventStream {
  res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-store', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' });
  res.write(': open\n\n');
  let closed = false;
  const ping = setInterval(() => {
    if (!closed) res.write(': ping\n\n');
  }, STREAM_PING_MS);
  return {
    send(event, data, id) {
      if (closed) return;
      res.write(`${id === undefined ? '' : `id: ${id}\n`}event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
    },
    close() {
      if (closed) return;
      closed = true;
      clearInterval(ping);
      res.end();
    },
  };
}
