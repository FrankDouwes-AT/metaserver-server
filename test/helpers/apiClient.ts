/** Calls a test userd's JSON API (src/api/) with its bearer token. */

import type { TestUserd } from './testHarness';

export interface ApiReply<T = any> {
  status: number;
  json: T;
  bytes: Buffer;
  headers: Headers;
}

export async function api<T = any>(userd: TestUserd, method: string, path: string, body?: unknown, options: { token?: string | null } = {}): Promise<ApiReply<T>> {
  const token = options.token === undefined ? userd.apiToken : options.token;
  const res = await fetch(`http://127.0.0.1:${userd.apiServer.port}/api/v1${path}`, {
    method,
    headers: { ...(token ? { Authorization: `Bearer ${token}` } : {}), ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const bytes = Buffer.from(await res.arrayBuffer());
  let json: unknown = undefined;
  try {
    json = JSON.parse(bytes.toString('utf8'));
  } catch {
    // a file download
  }
  return { status: res.status, json: json as T, bytes, headers: res.headers };
}
