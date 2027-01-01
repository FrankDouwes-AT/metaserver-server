/**
 * Failed-login throttling - not in the original. The original's MAXIMUM_BAD_LOGIN_ATTEMPTS=1 only disconnects on a
 * wrong password; nothing stops a client from reconnecting and trying again immediately, and the md5("") weakness (a byte
 * of the salt-XORed password happening to be zero) means an attacker who only knows a login name gets in on about 1
 * attempt in 256, whatever the real password is. This is an in-memory, best-effort sliding-window limit on top of
 * that, not a hardened defense.
 */

import { LOGIN_THROTTLE_MAX_ATTEMPTS, LOGIN_THROTTLE_WINDOW_MS } from './constants';

/** Every this many recorded failures, every key is pruned, so keys nobody asks about again
 * (a sprayed name or address) don't stay in memory forever. */
export const LOGIN_THROTTLE_SWEEP_EVERY = 1000;

export class LoginThrottle {
  private readonly failuresByUsername = new Map<string, number[]>();
  private readonly failuresByHost = new Map<string, number[]>();
  private recordsSinceSweep = 0;

  constructor(
    private readonly maxAttempts: number = LOGIN_THROTTLE_MAX_ATTEMPTS,
    private readonly windowMs: number = LOGIN_THROTTLE_WINDOW_MS,
    private readonly now: () => number = Date.now,
  ) {}

  /** True once either the login name or the source IP has `maxAttempts` recorded failures
   * within the window - the caller should reject the attempt without even checking the
   * password (see UserServer.handlePasswordResponse), so a client that already has one of its
   * keys throttled can't use the other to keep probing.
   *
   * `knownHost`: the attempt comes from the account's own last login address. The login-name
   * dimension then doesn't apply (only the host one does), so failures from elsewhere - anyone
   * can type a name off the leaderboards - can't lock the owner out. */
  isThrottled(username: string, host: string, knownHost = false): boolean {
    return (!knownHost && this.recentCount(this.failuresByUsername, username) >= this.maxAttempts)
      || this.recentCount(this.failuresByHost, host) >= this.maxAttempts;
  }

  /** How many keys (login names plus hosts) are held. */
  get size(): number {
    return this.failuresByUsername.size + this.failuresByHost.size;
  }

  /** Records one more failed password attempt against both dimensions. */
  recordFailure(username: string, host: string): void {
    this.record(this.failuresByUsername, username);
    this.record(this.failuresByHost, host);
    if (++this.recordsSinceSweep >= LOGIN_THROTTLE_SWEEP_EVERY) this.sweep();
  }

  private sweep(): void {
    this.recordsSinceSweep = 0;
    for (const map of [this.failuresByUsername, this.failuresByHost]) for (const key of [...map.keys()]) this.prune(map, key);
  }

  private recentCount(map: Map<string, number[]>, key: string): number {
    return this.prune(map, key).length;
  }

  private record(map: Map<string, number[]>, key: string): void {
    const recent = this.prune(map, key);
    recent.push(this.now());
    map.set(key, recent);
  }

  /** Drops timestamps outside the window, deleting the key entirely once none are left so the
   * map doesn't grow without bound from one-off attempts (a legitimate typo, or an attacker
   * spraying many distinct login names). */
  private prune(map: Map<string, number[]>, key: string): number[] {
    const existing = map.get(key);
    if (!existing) return [];
    const cutoff = this.now() - this.windowMs;
    const recent = existing.filter((timestamp) => timestamp > cutoff);
    if (recent.length === 0) map.delete(key);
    else map.set(key, recent);
    return recent;
  }
}
