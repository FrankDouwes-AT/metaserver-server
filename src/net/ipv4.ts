/**
 * The original server keys authentication tokens off the client's raw IPv4 address (a
 * native `long`, from the connection's `sockaddr_in`). Node only gives us the address as a
 * string (`socket.remoteAddress`, often IPv4-mapped IPv6 like "::ffff:127.0.0.1" when
 * listening on both families), so this converts that string to the same kind of 32-bit
 * integer for use in auth/token.ts.
 */

const IPV4_LOOPBACK = 0x7f000001;

export function ipv4ToInt(address: string): number {
  const value = tryIpv4ToInt(address);
  if (value === null || address === '::1') throw new Error(`not an IPv4 address: ${address}`);
  return value;
}

/** True for any address in 127.0.0.0/8, as a 32-bit host value. */
export function isLoopbackHost(host: number): boolean {
  return host >>> 24 === 127;
}

/** ipv4ToInt() without the throw: null for anything that isn't a dotted-quad IPv4 address
 * (optionally "::ffff:"-mapped). The one IPv6 exception is the loopback "::1", which maps to
 * 127.0.0.1 - it's the same machine either way. */
export function tryIpv4ToInt(address: string): number | null {
  if (address === '::1') return IPV4_LOOPBACK;
  const ipv4 = address.replace(/^::ffff:/i, '');
  const match = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(ipv4);
  if (!match) return null;

  const octets = [match[1]!, match[2]!, match[3]!, match[4]!].map(Number);
  if (octets.some((octet) => octet > 255)) return null;

  const [a, b, c, d] = octets;
  return (((a ?? 0) << 24) | ((b ?? 0) << 16) | ((c ?? 0) << 8) | (d ?? 0)) >>> 0;
}

/** The 32-bit host value for a connection's peer, as used for authentication_token pinning
 * and a hosted game's advertised address. Never throws - the original could only ever see an
 * IPv4 peer, but this port listens dual-stack, and a throw here (on the login path) used to
 * take the whole process down for any IPv6 client.
 *
 * A real IPv6 peer (not "::1", not IPv4-mapped) has no 32-bit address, so it gets a stable
 * FNV-1a hash of its address string instead: the same peer always gets the same value, so a
 * token issued to it still validates at the room it then connects to from that address. It
 * isn't a routable IPv4 address - but Myth's own networking is IPv4-only, so an IPv6 peer
 * can't usefully host a game anyway. Never use this for an access-control decision (a hash
 * can land inside any subnet) - see net/trustedNetworks.ts's isTrustedHost(). */
export function hostAddressToInt(address: string): number {
  const ipv4 = tryIpv4ToInt(address);
  if (ipv4 !== null) return ipv4;

  let hash = 0x811c9dc5;
  for (const char of address.toLowerCase()) {
    hash ^= char.charCodeAt(0);
    hash = Math.imul(hash, 0x01000193);
  }
  return hash >>> 0;
}
