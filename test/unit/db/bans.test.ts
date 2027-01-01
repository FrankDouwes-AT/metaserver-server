import { test } from 'node:test';
import assert from 'node:assert/strict';
import { banHasExpired, INVALID_BAN_DURATION, liftExpiredBan, lockPlayer, unlockPlayer } from '../../../src/db/bans';
import { createPlayerRecord } from '../../../src/db/factories';

test('lockPlayer bans for a positive whole duration and counts it', () => {
  const player = createPlayerRecord(1, 'alice', 'pw');
  assert.equal(lockPlayer(player, 60, 1000), null);
  assert.equal(player.isBanned, true);
  assert.equal(player.bannedTime, 1000);
  assert.equal(player.banDuration, 60);
  assert.equal(player.timesBanned, 1);
});

test('lockPlayer rejects 0, negative, fractional and NaN durations without touching the record', () => {
  for (const duration of [0, -1, 1.5, NaN]) {
    const player = createPlayerRecord(1, 'alice', 'pw');
    assert.equal(lockPlayer(player, duration, 1000), INVALID_BAN_DURATION);
    assert.equal(player.isBanned, false);
    assert.equal(player.bannedTime, 0);
    assert.equal(player.timesBanned, 0);
  }
});

test('banHasExpired uses a strict > like the original', () => {
  const player = createPlayerRecord(1, 'alice', 'pw');
  lockPlayer(player, 60, 1000);
  assert.equal(banHasExpired(player, 1060), false);
  assert.equal(banHasExpired(player, 1061), true);
});

test('unlockPlayer resets the ban fields to 0, liftExpiredBan to NONE', () => {
  const unlocked = createPlayerRecord(1, 'alice', 'pw');
  lockPlayer(unlocked, 60, 1000);
  unlockPlayer(unlocked);
  assert.deepEqual([unlocked.isBanned, unlocked.bannedTime, unlocked.banDuration, unlocked.timesBanned], [false, 0, 0, 1]);

  const lifted = createPlayerRecord(2, 'bob', 'pw');
  lockPlayer(lifted, 60, 1000);
  liftExpiredBan(lifted);
  assert.deepEqual([lifted.isBanned, lifted.bannedTime, lifted.banDuration, lifted.timesBanned], [false, -1, -1, 1]);
});
