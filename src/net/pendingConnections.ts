/**
 * Not in the original: a per-host cap on sockets that have not finished logging in, for the
 * listeners the internet reaches directly (userd's login port, each room's player port).
 * Without it one host can hold any number of silent sockets until the pre-login timeouts
 * (60 s userd, 30 s room) - memory and file handles on userd, and in a room they count toward
 * the accept cap (maximumPlayers + ROOM_PLAYER_LIMIT_SLOP), so one host reopening them every
 * 30 s keeps the room full. Logged-in clients never count, so players behind one NAT are not
 * limited.
 */

/** Generous: 8 people behind one router starting the game at the same moment still fit. */
export const MAX_PENDING_CONNECTIONS_PER_HOST = 8;

/** The key a client is counted under: an IPv4 address (IPv4-mapped too), or an IPv6 address's
 * /64, since one subscriber usually holds a whole /64 and could rotate through it. */
export function hostKey(address: string | undefined): string {
  const raw = (address ?? '').toLowerCase();
  if (raw.startsWith('::ffff:') && raw.includes('.')) return raw.slice('::ffff:'.length);
  if (!raw.includes(':')) return raw;
  const [head = '', tail] = raw.split('::');
  const headGroups = head ? head.split(':') : [];
  const tailGroups = tail ? tail.split(':') : [];
  const groups = tail === undefined ? headGroups : [...headGroups, ...Array(Math.max(0, 8 - headGroups.length - tailGroups.length)).fill('0'), ...tailGroups];
  return `${groups.slice(0, 4).map((g) => g.replace(/^0+(?=.)/, '')).join(':')}::/64`;
}

export class PendingConnectionLimit {
  private readonly counts = new Map<string, number>();
  private total = 0;

  constructor(private readonly maxPerHost: number = MAX_PENDING_CONNECTIONS_PER_HOST) {}

  /** Counts a new socket from `address`. Returns the function that stops counting it (call it
   * when the socket logs in or closes; a second call does nothing), or null when its host
   * already has the maximum pending - the caller then drops the socket. */
  admit(address: string | undefined): (() => void) | null {
    const key = hostKey(address);
    const count = this.counts.get(key) ?? 0;
    if (count >= this.maxPerHost) return null;
    this.counts.set(key, count + 1);
    this.total++;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.total--;
      const left = (this.counts.get(key) ?? 1) - 1;
      if (left === 0) this.counts.delete(key);
      else this.counts.set(key, left);
    };
  }

  /** Sockets counted now, over all hosts. */
  get size(): number {
    return this.total;
  }
}
