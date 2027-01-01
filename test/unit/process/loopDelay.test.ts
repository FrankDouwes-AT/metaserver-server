import { test } from 'node:test';
import assert from 'node:assert/strict';
import { formatLoopDelay, startLoopDelayLog } from '../../../src/process/loopDelay';
import { waitUntil } from '../../helpers/testHarness';

/** Keeps the event loop busy for `ms`, the way a long synchronous handler does. */
function block(ms: number): void {
  const until = Date.now() + ms;
  while (Date.now() < until) {
    // busy
  }
}

test('a blocked loop shows up as the max, then the next tick starts from zero', async () => {
  const lines: string[] = [];
  const loopDelay = startLoopDelayLog({ intervalMs: 0, log: (line) => lines.push(line) });
  try {
    // Right after a reset, as when a stall starts just after a log line (monitorEventLoopDelay lost this one).
    await waitUntil(() => loopDelay.tick() !== null);
    lines.length = 0;
    block(120);
    let stalled = loopDelay.tick();
    await waitUntil(() => (stalled ??= loopDelay.tick()) !== null);
    assert.ok(stalled!.maxMs >= 100, `max ${stalled!.maxMs} ms`);
    assert.ok(stalled!.p99Ms <= stalled!.maxMs);
    assert.equal(lines.length, 1);
    assert.match(lines[0]!, /^event loop delay: p99 [\d.]+ ms, max [\d.]+ ms, mean [\d.]+ ms$/);

    // Reset: the stall is not reported again.
    let second = loopDelay.tick();
    await waitUntil(() => (second ??= loopDelay.tick()) !== null);
    assert.ok(second!.maxMs < 100, `max ${second!.maxMs} ms`);
  } finally {
    loopDelay.stop();
  }
});

test('the line names the interval it covers', () => {
  assert.equal(
    formatLoopDelay({ p99Ms: 12.3, maxMs: 340, meanMs: 10.4 }, 60_000),
    'event loop delay (last 60 s): p99 12.3 ms, max 340 ms, mean 10.4 ms',
  );
});
