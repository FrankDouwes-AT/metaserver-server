/**
 * Not in the original - see src/auth/loginThrottle.ts and's
 * "Failed-login throttling". MAXIMUM_BAD_LOGIN_ATTEMPTS is 1 in the original, but nothing
 * stops a client reconnecting and retrying at once; this adds a sliding-window limit across
 * connections, keyed by login name and by source IP.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { withUserd } from '../helpers/testHarness';
import { login, LoginRejected } from '../helpers/flows';
import { LOGIN_THROTTLE_MAX_ATTEMPTS } from '../../src/auth/constants';
import { PacketType, ServerMessageCode } from '../../src/types';
import { ProtocolClient } from '../helpers/protocolClient';
import { decodePasswordChallengeData, encodeLoginData } from '../../src/protocol/packets';
import { METASERVER_PACKET_VERSION } from '../../src/protocol/constants';

test('after enough wrong passwords, even the correct one is rejected (login-name throttle)', async () => {
  await withUserd({}, async (userd) => {
    userd.db.players.create('alice', 'hunter2');

    for (let i = 0; i < LOGIN_THROTTLE_MAX_ATTEMPTS; i++) {
      await assert.rejects(
        login(userd.userServer.port, { username: 'alice', password: 'wrong' }),
        (err: unknown) => err instanceof LoginRejected && err.code === ServerMessageCode.LoginFailedBadUserOrPassword,
      );
    }

    // The account is now throttled - the real password no longer gets in either, and it's
    // rejected with the same message as a genuine wrong password (not observable).
    await assert.rejects(
      login(userd.userServer.port, { username: 'alice', password: 'hunter2' }),
      (err: unknown) => err instanceof LoginRejected && err.code === ServerMessageCode.LoginFailedBadUserOrPassword,
    );
  });
});

test('the per-source-IP limit also throttles a different, never-attempted account from the same connection source', async () => {
  await withUserd({}, async (userd) => {
    userd.db.players.create('alice', 'hunter2');
    userd.db.players.create('bob', 'password1');

    for (let i = 0; i < LOGIN_THROTTLE_MAX_ATTEMPTS; i++) {
      await assert.rejects(
        login(userd.userServer.port, { username: 'alice', password: 'wrong' }),
        (err: unknown) => err instanceof LoginRejected && err.code === ServerMessageCode.LoginFailedBadUserOrPassword,
      );
    }

    // bob has never attempted a login before, but every attempt above came from the same
    // source IP (127.0.0.1, loopback) - so bob's very first, correct-password attempt is
    // throttled too.
    await assert.rejects(
      login(userd.userServer.port, { username: 'bob', password: 'password1' }),
      (err: unknown) => err instanceof LoginRejected && err.code === ServerMessageCode.LoginFailedBadUserOrPassword,
    );
  });
});

test('the password challenge\'s salt never matches a password byte, so md5("") can never log in (T1)', async () => {
  await withUserd({}, async (userd) => {
    const password = 'aaaaaaaaaaaaaaa';
    userd.db.players.create('alice', password);
    // Only the challenge is read: no answer, so nothing counts as a failed login.
    for (let i = 0; i < 60; i++) {
      const client = await ProtocolClient.connect(userd.userServer.port);
      try {
        client.send(PacketType.Login, encodeLoginData({ metaserverVersion: METASERVER_PACKET_VERSION, platformType: 0, flags: 0, userId: 0, maxAuthentication: 2, playerDataSize: 0, application: 'MYTH2', buildDate: 'Jan  1 2026', buildTime: '00:00:00', username: 'alice', playerData: Buffer.alloc(0), countryCode: 0 }));
        const { salt } = decodePasswordChallengeData((await client.waitFor(PacketType.PasswordChallenge)).body);
        for (let k = 0; k < password.length; k++) assert.notEqual(salt[k], password.charCodeAt(k), `salt byte ${k}`);
      } finally {
        client.destroy();
      }
    }
  });
});

test('the account\'s own last login address still logs in while its name is throttled (T2)', async () => {
  await withUserd({}, async (userd) => {
    const player = userd.db.players.create('alice', 'hunter2');
    for (let i = 0; i < LOGIN_THROTTLE_MAX_ATTEMPTS - 1; i++) {
      await assert.rejects(login(userd.userServer.port, { username: 'alice', password: 'wrong' }), LoginRejected);
    }
    // One more failure from "elsewhere" throttles the name; loopback has 4 failures, under the host limit.
    userd.userServer.loginThrottle.recordFailure('alice', 'elsewhere');
    player.lastLoginIpAddress = 0x7f000001; // 127.0.0.1, as the last successful login left it
    userd.db.players.update(player);
    const ok = await login(userd.userServer.port, { username: 'alice', password: 'hunter2' });
    ok.client.destroy();
  });
});

test('another address stays locked out of a throttled name (T2)', async () => {
  await withUserd({}, async (userd) => {
    userd.db.players.create('alice', 'hunter2'); // never logged in: no own address
    for (let i = 0; i < LOGIN_THROTTLE_MAX_ATTEMPTS; i++) userd.userServer.loginThrottle.recordFailure('alice', `elsewhere${i}`);
    await assert.rejects(login(userd.userServer.port, { username: 'alice', password: 'hunter2' }), LoginRejected);
  });
});
