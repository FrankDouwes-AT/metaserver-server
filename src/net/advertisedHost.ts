/**
 * The address an in-process room is advertised as in a client's _room_list_packet
 *. The original sends each room's `room->host` - the address
 * its roomd_new process connected to userd from (users_new/main.c:1341-1346, unless built
 * RUNNING_LOCALLY, which forces 127.0.0.1). Every room in this port runs in-process and
 * registers over loopback, so that address is always 127.0.0.1, which no other machine can
 * reach. Rooms bind every interface, so what a remote client needs is an address of this
 * machine it can actually reach:
 *
 * - the ADVERTISED_HOST setting, when the operator gives one (behind NAT, the public address);
 * - otherwise the local address of the client's own userd login socket - the interface it
 *   already reached this machine on, which makes LAN play work with no configuration.
 *
 * A client on this same machine (loopback) keeps 127.0.0.1 either way, so a local player
 * never depends on the router hairpinning its own public address.
 */

import { isLoopbackHost, tryIpv4ToInt } from './ipv4';

/** Parses ADVERTISED_HOST: undefined when unset/blank, else an IPv4 literal. Throws on
 * anything else (hostnames included - this port resolves nothing at startup) and on a
 * loopback or 0.0.0.0 value, which would advertise an address no remote client can use. */
export function advertisedHostFromConfig(value: string | undefined): number | undefined {
  const trimmed = (value ?? '').trim();
  if (trimmed === '') return undefined;
  const host = trimmed.includes(':') ? null : tryIpv4ToInt(trimmed);
  if (host === null || host === 0 || isLoopbackHost(host)) throw new Error(`invalid ADVERTISED_HOST: "${value}" (expected a non-loopback IPv4 address)`);
  return host;
}

/** The host to advertise in-process rooms as to one client, from its userd login socket's
 * addresses - undefined means "leave each room's registered host alone" (a loopback client,
 * or no usable IPv4 address to offer). */
export function advertisedHostForClient(remoteAddress: string | undefined, localAddress: string | undefined, configured: number | undefined): number | undefined {
  const remote = remoteAddress === undefined ? null : tryIpv4ToInt(remoteAddress);
  if (remote !== null && isLoopbackHost(remote)) return undefined;
  if (remoteAddress === undefined) return undefined;
  if (configured !== undefined) return configured;
  const local = localAddress === undefined ? null : tryIpv4ToInt(localAddress);
  return local === null || isLoopbackHost(local) ? undefined : local;
}
