/**
 * The listener self-check: every
 * SELF_CHECK_INTERVAL_MS, a TCP connect to each main listener on loopback. A listener that refuses
 * SELF_CHECK_FAILURES probes in a row while the event loop is fine (closed after an error, fds
 * exhausted) goes to the fatal path, so the supervisor restarts the process. Rooms are not probed:
 * LiveRoomManager restarts those itself.
 */

import { probeTcp } from '../net/probeTcp';
import type { SelfCheck, SelfCheckOptions } from '../types';

export const SELF_CHECK_INTERVAL_MS = 30_000;
export const SELF_CHECK_FAILURES = 3;

export function startSelfCheck(options: SelfCheckOptions): SelfCheck {
  const probe = options.probe ?? ((host, port) => probeTcp(host, port));
  const limit = options.failuresBeforeFatal ?? SELF_CHECK_FAILURES;
  const failures = new Map<string, number>();
  let stopped = false;
  let running = false;

  const tick = async (): Promise<void> => {
    if (running || stopped) return;
    running = true;
    try {
      for (const target of options.targets) {
        const port = target.port();
        // Not bound yet (or no such listener): nothing to probe.
        if (port <= 0) continue;
        if (await probe('127.0.0.1', port)) {
          failures.delete(target.name);
          continue;
        }
        const count = (failures.get(target.name) ?? 0) + 1;
        failures.set(target.name, count);
        console.warn(`self-check: ${target.name} (port ${port}) did not answer (${count} of ${limit})`);
        if (count >= limit && !stopped) {
          stopped = true;
          options.onDeaf(target, port);
          return;
        }
      }
    } finally {
      running = false;
    }
  };

  const timer = options.intervalMs === 0 ? undefined : setInterval(() => void tick(), options.intervalMs ?? SELF_CHECK_INTERVAL_MS);
  timer?.unref();
  return {
    tick,
    stop() {
      stopped = true;
      clearInterval(timer);
    },
  };
}
