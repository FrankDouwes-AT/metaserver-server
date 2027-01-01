/**
 * The JSON API (/api/v1): how the web repo reads and drives the game server. Its own HTTP listener, loopback by default,
 * checked against TRUSTED_NETWORKS, and every request needs `Authorization: Bearer <API_TOKEN>` (compared in constant
 * time). No cookies, so there is no CSRF. For a remote web host put TLS in front (Caddy) or keep both on a private network.
 */

import { createServer } from 'http';
import { timingSafeEqual, createHash } from 'crypto';
import type { IncomingMessage, Server, ServerResponse } from 'http';
import { resolvedPort } from '../net/resolvedPort';
import { isTrustedHost, LOOPBACK_SUBNET } from '../net/trustedNetworks';
import { watchListenerErrors } from '../net/listenerErrors';
import { ApiError, Router, readJsonBody, sendJson } from './router';
import { registerStatusRoutes } from './routes/status';
import { registerPlayerRoutes } from './routes/players';
import { registerOrderRoutes } from './routes/orders';
import { registerGameRoutes } from './routes/games';
import { registerScoreRoutes } from './routes/scores';
import { registerRoomRoutes } from './routes/rooms';
import { registerBroadcastRoutes } from './routes/broadcast';
import { registerChatRoutes } from './routes/chat';
import { registerFileRoutes } from './routes/files';
import { registerEventRoutes } from './routes/events';
import type { ApiContext, Ipv4Subnet, ListenerErrorHandler } from '../types';

export const API_PREFIX = '/api/v1';
export const MINIMUM_TOKEN_LENGTH = 32;

/** Compares two secrets without leaking where they differ (hashing first makes the lengths equal). */
export function tokensMatch(given: string, expected: string): boolean {
  const a = createHash('sha256').update(given).digest();
  const b = createHash('sha256').update(expected).digest();
  return timingSafeEqual(a, b);
}

export function apiTokenFromConfig(env: NodeJS.ProcessEnv): string | null {
  const token = env.API_TOKEN?.trim();
  if (!token) return null;
  if (Buffer.byteLength(token) < MINIMUM_TOKEN_LENGTH) throw new Error(`API_TOKEN must be at least ${MINIMUM_TOKEN_LENGTH} bytes (generate one with: openssl rand -hex 32)`);
  return token;
}

export class ApiServer {
  private readonly server: Server;
  private readonly router = new Router();
  onListenerError: ListenerErrorHandler | undefined;

  constructor(
    private readonly requestedPort: number,
    private readonly host: string,
    private readonly token: string,
    private readonly ctx: ApiContext,
    private readonly trustedNetworks: Ipv4Subnet[] = [LOOPBACK_SUBNET],
  ) {
    registerStatusRoutes(this.router);
    registerPlayerRoutes(this.router);
    registerOrderRoutes(this.router);
    registerGameRoutes(this.router);
    registerScoreRoutes(this.router);
    registerRoomRoutes(this.router);
    registerBroadcastRoutes(this.router);
    registerChatRoutes(this.router);
    registerFileRoutes(this.router);
    registerEventRoutes(this.router);
    this.server = createServer((req, res) => {
      this.handle(req, res).catch((err: unknown) => {
        if (res.headersSent) return res.end();
        if (err instanceof ApiError) return sendJson(res, err.status, { error: err.message });
        console.error(`[api] ${req.method} ${req.url}: ${err instanceof Error ? (err.stack ?? err.message) : String(err)}`);
        sendJson(res, 500, { error: 'internal error' });
      });
    });
  }

  get port(): number {
    return resolvedPort(this.server);
  }

  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (!isTrustedHost(req.socket.remoteAddress, this.trustedNetworks)) throw new ApiError(403, 'host not allowed');
    const header = req.headers.authorization ?? '';
    const given = header.startsWith('Bearer ') ? header.slice(7) : '';
    if (!given || !tokensMatch(given, this.token)) {
      res.setHeader('WWW-Authenticate', 'Bearer');
      throw new ApiError(401, 'a valid bearer token is required');
    }
    const url = new URL(req.url ?? '/', 'http://api');
    if (!url.pathname.startsWith(API_PREFIX + '/') && url.pathname !== API_PREFIX) throw new ApiError(404, 'not found');
    const path = url.pathname.slice(API_PREFIX.length) || '/';
    const found = this.router.match(req.method ?? 'GET', path);
    if (!found) throw new ApiError(404, 'not found');
    if ('methodNotAllowed' in found) {
      res.setHeader('Allow', found.methodNotAllowed.join(', '));
      throw new ApiError(405, 'method not allowed');
    }
    const hasBody = req.method === 'POST' || req.method === 'PUT' || req.method === 'PATCH' || req.method === 'DELETE';
    const body = hasBody ? await readJsonBody(req) : undefined;
    const result = await found.route.handler({ params: found.params, query: url.searchParams, body, req, res }, this.ctx);
    if ('streamed' in result) return;
    sendJson(res, result.status ?? 200, result.body ?? {});
  }

  listen(onListening?: () => void): void {
    watchListenerErrors(this.server, 'api', () => this.onListenerError);
    this.server.listen(this.requestedPort, this.host, () => {
      console.log(`API listening on ${this.host}:${this.port}`);
      onListening?.();
    });
  }

  close(): void {
    this.server.closeAllConnections();
    this.server.close();
  }
}
