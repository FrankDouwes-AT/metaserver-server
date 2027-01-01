/**
 * docker-compose.yml's healthcheck (`node dist/process/healthCheck.js`): exits 0 when the player login
 * port (USERD_PORT) and, when API_TOKEN is set, the JSON API (API_PORT) accept a connection on loopback, else 1.
 * Visibility only (`docker compose ps`): compose doesn't restart an unhealthy container, the watchdog
 * and the self-check do that from inside.
 */

import { probeTcp } from '../net/probeTcp';

const ports: [string, number][] = [['userd', Number(process.env.USERD_PORT ?? 6321)]];
if (process.env.API_TOKEN?.trim()) ports.push(['api', Number(process.env.API_PORT ?? 6330)]);

void Promise.all(ports.map(async ([name, port]) => [name, port, await probeTcp('127.0.0.1', port, 3000)] as const)).then((results) => {
  const down = results.filter(([, , up]) => !up);
  for (const [name, port] of down) console.error(`${name} (port ${port}) is not answering`);
  process.exit(down.length === 0 ? 0 : 1);
});
