import { test } from 'node:test';
import assert from 'node:assert/strict';
import { startSelfCheck } from '../../../src/process/selfCheck';

/** A self-check with no timer, whose probe answers from `up`, and the deaf calls it made. */
function check(up: Map<number, boolean>) {
  const deaf: string[] = [];
  const selfCheck = startSelfCheck({
    targets: [
      { name: 'userd', port: () => 1001 },
      { name: 'unbound', port: () => 0 },
      { name: 'web', port: () => 1002 },
    ],
    probe: async (_host, port) => up.get(port) ?? true,
    intervalMs: 0,
    onDeaf: (target, port) => deaf.push(`${target.name}:${port}`),
  });
  return { selfCheck, deaf };
}

test('two failures in a row are not enough, the third is fatal', async () => {
  const up = new Map([[1002, false]]);
  const { selfCheck, deaf } = check(up);
  await selfCheck.tick();
  await selfCheck.tick();
  assert.deepEqual(deaf, []);
  await selfCheck.tick();
  assert.deepEqual(deaf, ['web:1002']);
  // Stopped after the fatal: no second report.
  await selfCheck.tick();
  assert.deepEqual(deaf, ['web:1002']);
});

test('a success in between starts the count again', async () => {
  const up = new Map([[1001, false]]);
  const { selfCheck, deaf } = check(up);
  await selfCheck.tick();
  await selfCheck.tick();
  up.set(1001, true);
  await selfCheck.tick();
  up.set(1001, false);
  await selfCheck.tick();
  await selfCheck.tick();
  assert.deepEqual(deaf, []);
  await selfCheck.tick();
  assert.deepEqual(deaf, ['userd:1001']);
  selfCheck.stop();
});

test('a listener with no port yet is not probed', async () => {
  const probed: number[] = [];
  const selfCheck = startSelfCheck({ targets: [{ name: 'later', port: () => 0 }], probe: async (_h, port) => (probed.push(port), true), intervalMs: 0, onDeaf: () => {} });
  await selfCheck.tick();
  assert.deepEqual(probed, []);
});
