/**
 * Not in the original - see src/auth/loginThrottle.ts and's
 * "Failed-login throttling".
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { LoginThrottle, LOGIN_THROTTLE_SWEEP_EVERY } from '../../../src/auth/loginThrottle';

test('not throttled below maxAttempts, throttled at and above it', () => {
  const throttle = new LoginThrottle(3, 60_000);

  throttle.recordFailure('alice', '127.0.0.1');
  throttle.recordFailure('alice', '127.0.0.1');
  assert.equal(throttle.isThrottled('alice', '127.0.0.1'), false);

  throttle.recordFailure('alice', '127.0.0.1');
  assert.equal(throttle.isThrottled('alice', '127.0.0.1'), true);
});

test('the username and host dimensions are independent - only the one with enough failures throttles', () => {
  const throttle = new LoginThrottle(2, 60_000);

  throttle.recordFailure('alice', '127.0.0.1');
  throttle.recordFailure('alice', '127.0.0.1');
  // Same username, different host: alice's own count still throttles it.
  assert.equal(throttle.isThrottled('alice', '10.0.0.9'), true);
  // Different username, same host as the failures above: the host's count throttles it too.
  assert.equal(throttle.isThrottled('bob', '127.0.0.1'), true);
  // Different username and different host: neither dimension has any failures recorded.
  assert.equal(throttle.isThrottled('bob', '10.0.0.9'), false);
});

test('failures older than the window no longer count', () => {
  let now = 0;
  const throttle = new LoginThrottle(2, 1000, () => now);

  throttle.recordFailure('alice', '127.0.0.1');
  now = 500;
  throttle.recordFailure('alice', '127.0.0.1');
  assert.equal(throttle.isThrottled('alice', '127.0.0.1'), true);

  now = 1600; // the first failure (t=0) is now stale, only the t=500 one is within the window
  assert.equal(throttle.isThrottled('alice', '127.0.0.1'), false);
});

test('recording a failure after old ones expired starts a fresh window, not an ever-growing one', () => {
  let now = 0;
  const throttle = new LoginThrottle(2, 1000, () => now);

  throttle.recordFailure('alice', '127.0.0.1');
  now = 2000; // well past the window - the first failure is pruned away
  throttle.recordFailure('alice', '127.0.0.1');
  assert.equal(throttle.isThrottled('alice', '127.0.0.1'), false);
});

test('knownHost: the login-name dimension does not apply to the account\'s own address, the host dimension still does (T2)', () => {
  const throttle = new LoginThrottle(2, 60_000);
  throttle.recordFailure('alice', '203.0.113.7');
  throttle.recordFailure('alice', '203.0.113.8');
  assert.equal(throttle.isThrottled('alice', '198.51.100.4'), true);
  assert.equal(throttle.isThrottled('alice', '198.51.100.4', true), false);

  throttle.recordFailure('alice', '198.51.100.4');
  throttle.recordFailure('alice', '198.51.100.4');
  assert.equal(throttle.isThrottled('alice', '198.51.100.4', true), true);
});

test('keys nobody looks at again are swept once enough failures have been recorded (T5)', () => {
  let now = 0;
  const throttle = new LoginThrottle(5, 1000, () => now);
  for (let i = 0; i < 10; i++) throttle.recordFailure(`name${i}`, `10.0.0.${i}`);
  assert.equal(throttle.size, 20);
  now = 5000;
  for (let i = 0; i < LOGIN_THROTTLE_SWEEP_EVERY; i++) throttle.recordFailure('spray', '10.9.9.9');
  assert.equal(throttle.size, 2);
});
