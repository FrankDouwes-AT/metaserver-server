/**
 * The address of the client behind an HTTP request. Behind the reverse proxy (Caddy,
 * deploy/caddy/Caddyfile) the socket peer is the proxy for every visitor, so the proxy's
 * `X-Forwarded-For` is read instead - but only when the peer is a trusted proxy
 * (TRUSTED_PROXIES): from anyone else the header is the client's own claim and is ignored.
 * The right-most entry is the one the nearest proxy appended (Caddy replaces a client-sent
 * header outright, so there is normally just one).
 * "Client address".
 */

import type { IncomingMessage } from 'http';
import { isTrustedHost } from './trustedNetworks';
import type { Ipv4Subnet } from '../types';

const IPV4_MAPPED_PREFIX = '::ffff:';

/** `::ffff:1.2.3.4` as `1.2.3.4`, so a dual-stack listener's IPv4 peers read as plain IPv4. */
function plainAddress(address: string): string {
  return address.toLowerCase().startsWith(IPV4_MAPPED_PREFIX) && address.includes('.') ? address.slice(IPV4_MAPPED_PREFIX.length) : address;
}

export function clientAddress(req: IncomingMessage, trustedProxies: Ipv4Subnet[]): string {
  const peer = plainAddress(req.socket.remoteAddress ?? '');
  if (!isTrustedHost(peer, trustedProxies)) return peer;
  const header = req.headers['x-forwarded-for'];
  const forwarded = (Array.isArray(header) ? header.join(',') : header ?? '').split(',').map((entry) => entry.trim()).filter(Boolean);
  const last = forwarded[forwarded.length - 1];
  return last === undefined ? peer : plainAddress(last);
}
