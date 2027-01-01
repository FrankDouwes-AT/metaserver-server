/**
 * Connection-level allow-list for userd's privileged listeners (room-link, binary web-admin,
 * HTTP admin UI) - the equivalent of users_new/main.c's valid_remote_host(), which accepts a
 * _room_client_type or _web_client_type connection only when `(host & CLASS_C_NETMASK) ==
 * LOCAL_AREA_NETWORK`, i.e. from the userd host's own /24 (initialize_lan()), and silently
 * closes anything else right after accept(). Player sockets are never filtered, same as the
 * original.
 *
 * The original's single /24 comes from resolving USERD_HOST, which with its default RUNNING_LOCALLY build is
 * localhost - so by default only 127.0.0.x may connect. This port matches that default (loopback only - every room
 * runs in-process and connects over localhost anyway) and lets the TRUSTED_NETWORKS environment variable add more:
 * explicit subnets, and/or the keyword `lan` for the /24 of every non-internal IPv4 interface on this machine (the
 * equivalent of pointing USERD_HOST at the machine's LAN address).
 */

import { networkInterfaces } from 'os';
import { tryIpv4ToInt } from './ipv4';
import type { Ipv4Subnet } from '../types';

const CLASS_C_NETMASK = 0xffffff00;

/** "a.b.c.d/nn", or a bare "a.b.c.d" meaning a single host (/32). Throws on anything else -
 * this parses operator configuration, where a typo should stop startup, not silently widen
 * or narrow access. */
export function parseSubnet(cidr: string): Ipv4Subnet {
  const [address = '', bits = '32'] = cidr.trim().split('/');
  const base = address.includes(':') ? null : tryIpv4ToInt(address);
  const prefix = /^\d{1,2}$/.test(bits) ? Number(bits) : NaN;
  if (base === null || !(prefix >= 0 && prefix <= 32)) throw new Error(`invalid IPv4 subnet: "${cidr}"`);

  const mask = prefix === 0 ? 0 : (0xffffffff << (32 - prefix)) >>> 0;
  return { network: (base & mask) >>> 0, mask };
}

export const LOOPBACK_SUBNET: Ipv4Subnet = parseSubnet('127.0.0.0/8');

/** initialize_lan()'s equivalent: the /24 of every non-internal IPv4 interface. */
export function localAreaNetworks(): Ipv4Subnet[] {
  const subnets: Ipv4Subnet[] = [];
  for (const addresses of Object.values(networkInterfaces())) {
    for (const info of addresses ?? []) {
      if (info.family !== 'IPv4' || info.internal) continue;
      const host = tryIpv4ToInt(info.address);
      if (host !== null) subnets.push({ network: (host & CLASS_C_NETMASK) >>> 0, mask: CLASS_C_NETMASK });
    }
  }
  return subnets;
}

/** The trusted set for a TRUSTED_NETWORKS value (comma/space-separated subnets, or `lan` for
 * localAreaNetworks()): always loopback, plus whatever the value lists. */
export function trustedNetworksFromConfig(value: string | undefined): Ipv4Subnet[] {
  return [LOOPBACK_SUBNET, ...subnetsFromConfig(value)];
}

/** Just the subnets a TRUSTED_NETWORKS-style value lists (`lan` included), without loopback:
 * TRUSTED_PROXIES (net/clientAddress.ts), where unset means no proxy at all. */
export function subnetsFromConfig(value: string | undefined): Ipv4Subnet[] {
  const entries = (value ?? '').split(/[\s,]+/).filter(Boolean);
  return entries.flatMap((entry) => (entry.toLowerCase() === 'lan' ? localAreaNetworks() : [parseSubnet(entry)]));
}

/** valid_remote_host() for a privileged listener. Only a real IPv4 (or IPv4-mapped, or "::1")
 * address can match; any other IPv6 peer is refused, since there's no IPv4 network to check
 * it against. */
export function isTrustedHost(remoteAddress: string | undefined, networks: Ipv4Subnet[]): boolean {
  const host = remoteAddress === undefined ? null : tryIpv4ToInt(remoteAddress);
  if (host === null) return false;
  return networks.some(({ network, mask }) => ((host & mask) >>> 0) === network);
}
