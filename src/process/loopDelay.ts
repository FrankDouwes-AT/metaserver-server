/**
 * Event-loop delay log: once per interval, one line with the p99, max and mean delay since the last line, then the
 * histogram is reset. Real production numbers for the perf work and for tuning WATCHDOG_STALL_MS; the watchdog's own
 * warning only shows stalls over WATCHDOG_WARN_MS, this shows the everyday shape too.
 */

import { createHistogram } from 'node:perf_hooks';
import type { LoopDelayLog, LoopDelayLogOptions, LoopDelaySample } from '../types';

export const LOOP_DELAY_LOG_MS = 60_000;
/** The sampling timer's period; a delay shorter than this isn't seen. */
const RESOLUTION_MS = 10;

function round(ms: number): number {
  return Math.round(ms * 10) / 10;
}

export function formatLoopDelay(sample: LoopDelaySample, intervalMs: number): string {
  const over = intervalMs > 0 ? ` (last ${Math.round(intervalMs / 1000)} s)` : '';
  return `event loop delay${over}: p99 ${sample.p99Ms} ms, max ${sample.maxMs} ms, mean ${sample.meanMs} ms`;
}

/**
 * Its own sampling timer rather than perf_hooks.monitorEventLoopDelay(): that one records the whole timer
 * period (~10 ms on an idle loop) instead of the lateness, and drops the first sample after reset(), so a
 * stall that starts right after a log line was never reported. Here a sample is how late the timer fired,
 * in microseconds (a histogram takes integers >= 1).
 */
export function startLoopDelayLog(options: LoopDelayLogOptions): LoopDelayLog {
  const log = options.log ?? ((line: string) => console.log(line));
  const histogram = createHistogram();
  let last = performance.now();
  const sampler = setInterval(() => {
    const now = performance.now();
    histogram.record(Math.max(1, Math.round((now - last - RESOLUTION_MS) * 1000)));
    last = now;
  }, RESOLUTION_MS);
  sampler.unref();

  function tick(): LoopDelaySample | null {
    if (histogram.count === 0) return null;
    const sample = {
      p99Ms: round(histogram.percentile(99) / 1000),
      maxMs: round(histogram.max / 1000),
      meanMs: round(histogram.mean / 1000),
    };
    histogram.reset();
    log(formatLoopDelay(sample, options.intervalMs));
    return sample;
  }

  const timer = options.intervalMs > 0 ? setInterval(tick, options.intervalMs) : null;
  timer?.unref();

  return {
    tick,
    stop() {
      clearInterval(sampler);
      if (timer) clearInterval(timer);
    },
  };
}
