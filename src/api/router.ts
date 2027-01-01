/** A tiny path router for the JSON API: `/players/:id` patterns, JSON in and out, errors as `{ error }`. */

import type { IncomingMessage, ServerResponse } from 'http';
import { GAME_NAMES } from '../protocol/constants';
import type { ApiContext, ApiHandler, ApiRequest, ApiResult, ApiRoute, GameName } from '../types';

export class ApiError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

export const MAX_BODY_BYTES = 1024 * 1024;

export class Router {
  private readonly routes: ApiRoute[] = [];

  add(method: string, pattern: string, handler: ApiHandler): void {
    const names: string[] = [];
    const regex = new RegExp(
      '^' +
        pattern.replace(/:([a-zA-Z]+)/g, (_match, name: string) => {
          names.push(name);
          return '([^/]+)';
        }) +
        '/?$',
    );
    this.routes.push({ method, regex, names, handler });
  }

  get(pattern: string, handler: ApiHandler): void {
    this.add('GET', pattern, handler);
  }
  post(pattern: string, handler: ApiHandler): void {
    this.add('POST', pattern, handler);
  }
  put(pattern: string, handler: ApiHandler): void {
    this.add('PUT', pattern, handler);
  }
  patch(pattern: string, handler: ApiHandler): void {
    this.add('PATCH', pattern, handler);
  }
  delete(pattern: string, handler: ApiHandler): void {
    this.add('DELETE', pattern, handler);
  }

  /** The matching route and its path params; `methodNotAllowed` when only the method differs. */
  match(method: string, path: string): { route: ApiRoute; params: Record<string, string> } | { methodNotAllowed: string[] } | undefined {
    const allowed: string[] = [];
    for (const route of this.routes) {
      const found = route.regex.exec(path);
      if (!found) continue;
      if (route.method !== method) {
        allowed.push(route.method);
        continue;
      }
      const params: Record<string, string> = {};
      route.names.forEach((name, index) => (params[name] = decodeURIComponent(found[index + 1]!)));
      return { route, params };
    }
    return allowed.length > 0 ? { methodNotAllowed: allowed } : undefined;
  }
}

export function readJsonBody(req: IncomingMessage): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on('data', (chunk: Buffer) => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        reject(new ApiError(413, 'request body too large'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (size === 0) return resolve({});
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      } catch {
        reject(new ApiError(400, 'the body is not valid JSON'));
      }
    });
    req.on('error', reject);
  });
}

export function sendJson(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(body));
}

export type { ApiContext, ApiHandler, ApiRequest, ApiResult };

// --- request field helpers: every one throws a 400 ApiError ---------------------------------

/** The text of anything thrown. */
export function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** `value` as a game name, or undefined when it is not one. */
export function gameName(value: unknown): GameName | undefined {
  return GAME_NAMES.find((name) => name === value);
}

/** A JSON array of strings, or a 400. */
export function stringListField(source: Record<string, unknown>, name: string): string[] {
  const value = source[name];
  if (!Array.isArray(value) || !value.every((item): item is string => typeof item === 'string')) throw new ApiError(400, `${name} must be a list of strings`);
  return value;
}

export function bodyObject(body: unknown): Record<string, unknown> {
  if (typeof body !== 'object' || body === null || Array.isArray(body)) throw new ApiError(400, 'the body must be a JSON object');
  return Object.fromEntries(Object.entries(body));
}

export function intField(source: Record<string, unknown>, name: string, options: { optional?: boolean; min?: number; max?: number } = {}): number | undefined {
  const value = source[name];
  if (value === undefined || value === null) {
    if (options.optional) return undefined;
    throw new ApiError(400, `${name} is required`);
  }
  if (typeof value !== 'number' || !Number.isInteger(value)) throw new ApiError(400, `${name} must be an integer`);
  if (options.min !== undefined && value < options.min) throw new ApiError(400, `${name} must be at least ${options.min}`);
  if (options.max !== undefined && value > options.max) throw new ApiError(400, `${name} must be at most ${options.max}`);
  return value;
}

export function stringField(source: Record<string, unknown>, name: string, options: { optional?: boolean; maxLength?: number } = {}): string | undefined {
  const value = source[name];
  if (value === undefined || value === null) {
    if (options.optional) return undefined;
    throw new ApiError(400, `${name} is required`);
  }
  if (typeof value !== 'string') throw new ApiError(400, `${name} must be a string`);
  if (options.maxLength !== undefined && value.length > options.maxLength) throw new ApiError(400, `${name} is too long`);
  return value;
}

export function boolField(source: Record<string, unknown>, name: string, options: { optional?: boolean } = {}): boolean | undefined {
  const value = source[name];
  if (value === undefined || value === null) {
    if (options.optional) return undefined;
    throw new ApiError(400, `${name} is required`);
  }
  if (typeof value !== 'boolean') throw new ApiError(400, `${name} must be true or false`);
  return value;
}

export function pathInt(params: Record<string, string>, name: string): number {
  const raw = params[name] ?? '';
  if (!/^\d{1,10}$/.test(raw)) throw new ApiError(400, `${name} must be a number`);
  return Number(raw);
}

export function queryInt(query: URLSearchParams, name: string, fallback: number, max = 1000): number {
  const raw = query.get(name);
  if (raw === null || raw === '') return fallback;
  if (!/^\d{1,10}$/.test(raw)) throw new ApiError(400, `${name} must be a number`);
  return Math.min(Number(raw), max);
}
