/**
 * The event-loop watchdog. The main thread
 * stores Date.now() in a SharedArrayBuffer every tick; a worker thread, which keeps running while the
 * main loop is blocked, checks it. Stale for WATCHDOG_STALL_MS: the worker writes the crash record
 * (`stall`) and SIGKILLs the process (a worker's process.exit() only ends the worker), and the
 * supervisor restarts it. Shorter stalls over WATCHDOG_WARN_MS are logged by the main thread once it
 * runs again, so the real worst case shows in the log.
 *
 * The worker is inline JavaScript (`eval: true`), so it runs the same under tsx and from dist/.
 */

import { Worker } from 'node:worker_threads';
import { join } from 'node:path';
import { LAST_CRASH_FILE, packageVersion } from './crashRecord';
import type { Watchdog, WatchdogOptions } from '../types';

export const WATCHDOG_STALL_MS = 30_000;
export const WATCHDOG_WARN_MS = 2_000;
export const WATCHDOG_TICK_MS = 1_000;

const WORKER_SOURCE = `
const { workerData } = require('node:worker_threads');
const fs = require('node:fs');
const path = require('node:path');
const beat = new BigInt64Array(workerData.buffer);
setInterval(() => {
  const last = Atomics.load(beat, 0);
  const stalled = Date.now() - Number(last);
  if (stalled < workerData.stallMs) return;
  const message = 'the event loop was blocked for ' + stalled + ' ms (limit ' + workerData.stallMs + ' ms)';
  try { fs.writeSync(2, 'FATAL (stall): ' + message + ', killing the process\\n'); } catch {}
  if (workerData.recordFile) {
    try {
      fs.mkdirSync(path.dirname(workerData.recordFile), { recursive: true });
      fs.writeFileSync(workerData.recordFile, JSON.stringify({
        at: new Date().toISOString(),
        kind: 'stall',
        message,
        uptimeSeconds: Math.round((Date.now() - workerData.startedAt) / 1000),
        version: workerData.version,
      }, null, 2) + '\\n');
    } catch {}
  }
  process.kill(workerData.pid, 'SIGKILL');
}, workerData.checkMs);
`;

/** Starts the watchdog; null when `stallMs` is 0 (off). */
export function startWatchdog(options: WatchdogOptions): Watchdog | null {
  if (options.stallMs <= 0) return null;
  const tickMs = options.tickMs ?? WATCHDOG_TICK_MS;
  const buffer = new SharedArrayBuffer(8);
  const beat = new BigInt64Array(buffer);
  Atomics.store(beat, 0, BigInt(Date.now()));

  const worker = new Worker(WORKER_SOURCE, {
    eval: true,
    workerData: {
      buffer,
      stallMs: options.stallMs,
      checkMs: Math.max(20, Math.min(5000, Math.floor(options.stallMs / 4))),
      recordFile: options.dataDir ? join(options.dataDir, LAST_CRASH_FILE) : null,
      startedAt: options.startedAt ?? Date.now(),
      version: packageVersion(),
      pid: process.pid,
    },
  });
  worker.unref();
  worker.on('error', (err: Error) => console.error(`watchdog worker failed: ${err.message}`));

  let last = Date.now();
  const timer = setInterval(() => {
    const now = Date.now();
    const stall = now - last - tickMs;
    if (options.warnMs > 0 && stall >= options.warnMs) console.warn(`watchdog: the event loop was blocked for ${stall} ms`);
    last = now;
    Atomics.store(beat, 0, BigInt(now));
  }, tickMs);
  timer.unref();

  return {
    stop() {
      clearInterval(timer);
      void worker.terminate();
    },
  };
}
