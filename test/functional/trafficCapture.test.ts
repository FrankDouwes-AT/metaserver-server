/**
 * Traffic capture (TRAFFIC_CAPTURE=true, src/trafficCapture.ts) over real sockets: every
 * listener's traffic lands in capture files, what normally ends a player connection (an unknown
 * packet type, a framing error) is kept and recorded, and the IP checks are relaxed.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { connect } from 'net';
import { mkdtempSync, readdirSync, readFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { configureTrafficCapture } from '../../src/trafficCapture';
import { waitUntil, withUserdRoom, withUserd } from '../helpers/testHarness';
import { joinAs, joinRoom, login, LoginRejected, roomLinkBarrier } from '../helpers/flows';
import { ProtocolClient } from '../helpers/protocolClient';
import { sendWebRequest } from '../helpers/webAdminClient';
import { generateAuthenticationToken } from '../../src/auth/token';
import { LOGIN_THROTTLE_MAX_ATTEMPTS } from '../../src/auth/constants';
import { buildWebRequest } from '../../src/protocol/webAdmin/packets';
import { encodeLoginData } from '../../src/protocol/packets';
import { GUEST_ACCOUNT_NAME, METASERVER_PACKET_VERSION } from '../../src/protocol/constants';
import { PacketType, ServerMessageCode, WebRequestType } from '../../src/types';
import type { TrafficCaptureKind } from '../../src/types';

const UNKNOWN_TYPE = 150 as PacketType;

/** Every capture file of `kind` in `dir`, concatenated. */
function captured(dir: string, kind: TrafficCaptureKind): string {
  const pattern = new RegExp(`-${kind}-\\d+\\.log$`);
  return readdirSync(dir)
    .filter((name) => pattern.test(name))
    .map((name) => readFileSync(join(dir, name), 'utf8'))
    .join('\n');
}

async function withCapture(run: (dir: string) => Promise<void>): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), 'metaserver-capture-'));
  configureTrafficCapture({ dir });
  try {
    await run(dir);
  } finally {
    // The directory is left for the OS: a closing socket's last note can land after this.
    configureTrafficCapture(null);
  }
}

test('trafficCapture: the player, room-link and game-search sockets are recorded in both directions', () =>
  withCapture(async (dir) => {
    await withUserdRoom(async ({ userd, room }) => {
      const player = await joinAs(userd, room.playerPort, 'watched');
      await roomLinkBarrier(player);
      assert.match(captured(dir, 'userd'), /<- Login type=100/);
      assert.match(captured(dir, 'userd'), /-> RoomList type=0/);
      assert.match(captured(dir, 'room'), /<- RoomLogin type=101/);
      assert.match(captured(dir, 'room'), /-> RoomLoginSuccessful type=9/);
      assert.match(captured(dir, 'room-link'), /<- RsLogin type=\d+/);
      assert.match(captured(dir, 'room-link'), /-> RsLoginSuccessful type=0/);
      assert.match(captured(dir, 'room-link'), /<- RsPlayerInfoRequest type=\d+/);
      assert.match(captured(dir, 'game-search'), /<- GsLogin type=0/);
      player.client.end();
      player.userdClient.end();
    });
  }));

test('trafficCapture: the binary web admin is recorded', () =>
  withCapture(async (dir) => {
    await withUserd({}, async (userd) => {
      await sendWebRequest(userd.webAdminServer.port, buildWebRequest(WebRequestType.QueryMotd));
      await waitUntil(() => /-> Response type=100/.test(captured(dir, 'web-admin')));
      assert.match(captured(dir, 'web-admin'), /<- QueryMotd type=0/);
    });
  }));

test('trafficCapture: a room keeps a client that sends an unknown packet type, and records it', () =>
  withCapture(async (dir) => {
    await withUserdRoom(async ({ userd, room }) => {
      const player = await joinAs(userd, room.playerPort, 'watched');
      player.client.send(UNKNOWN_TYPE, Buffer.from('MYSTERY!'));
      await roomLinkBarrier(player);
      assert.equal(player.client.closed, false);
      const log = captured(dir, 'room');
      assert.match(log, /<- Unknown\(150\) type=150 \(8 byte body\)\n00000000  4d 59 53 54 45 52 59 21 .* MYSTERY!/);
      assert.match(log, /## unknown packet type 150 kept/);
      player.client.end();
      player.userdClient.end();
    });
  }));

test('trafficCapture: a room connection that fails to frame is switched to raw capture, not dropped', () =>
  withCapture(async (dir) => {
    await withUserdRoom(async ({ room }) => {
      const socket = connect(room.playerPort, '127.0.0.1');
      let closed = false;
      socket.on('close', () => (closed = true));
      await new Promise((resolve) => socket.once('connect', resolve));
      socket.write(Buffer.from('BADHEADER'));
      await waitUntil(() => /<- RAW chunk that hit a framing error: bad packet identifier/.test(captured(dir, 'room')));
      socket.write(Buffer.from('MOREBYTES'));
      await waitUntil(() => /<- RAW after framing error \(9 bytes\)\n.*MOREBYTES/.test(captured(dir, 'room')));
      assert.equal(closed, false);
      socket.destroy();
    });
  }));

test('trafficCapture: userd keeps a client that sends an unknown packet type', () =>
  withCapture(async (dir) => {
    await withUserd({}, async (userd) => {
      const client = await ProtocolClient.connect(userd.userServer.port);
      client.send(UNKNOWN_TYPE);
      client.send(
        PacketType.Login,
        encodeLoginData({
          metaserverVersion: METASERVER_PACKET_VERSION,
          platformType: 0,
          flags: 0,
          userId: 0,
          maxAuthentication: 0,
          playerDataSize: 0,
          application: 'MYTH2',
          buildDate: 'Jan  1 2026',
          buildTime: '00:00:00',
          username: GUEST_ACCOUNT_NAME,
          playerData: Buffer.alloc(0),
          countryCode: 0,
        }),
      );
      await client.waitFor([PacketType.PasswordChallenge, PacketType.SendVersions]);
      assert.equal(client.closed, false);
      assert.match(captured(dir, 'userd'), /## unknown packet type 150 kept/);
      client.end();
    });
  }));

test('trafficCapture: a room accepts a login token issued to a different address', () =>
  withCapture(async () => {
    await withUserdRoom(async ({ userd, room }) => {
      const player = userd.db.players.create('elsewhere', 'pw');
      // 10.0.0.1, not the 127.0.0.1 this test connects from - normally rejected (see
      // test/unit/auth/token.test.ts's "different host" case).
      const token = generateAuthenticationToken(0x0a000001, player.playerId, Math.floor(Date.now() / 1000) + 3600, userd.tokenSecret);
      const joined = await joinRoom(room.playerPort, token, 'elsewhere');
      assert.equal(joined.playerId, player.playerId);
      joined.client.end();
    });
  }));

test('trafficCapture: failed logins from one address do not throttle other accounts on it', () =>
  withCapture(async () => {
    await withUserd({}, async (userd) => {
      userd.db.players.create('player2', 'pw');
      // Enough failures on distinct names to trip the per-address limit outside capture mode
      // (test/functional/loginThrottle.test.ts's per-source-IP case).
      for (let i = 0; i < LOGIN_THROTTLE_MAX_ATTEMPTS; i++) {
        await assert.rejects(
          login(userd.userServer.port, { username: `nobody${i}`, password: 'wrong' }),
          (err: unknown) => err instanceof LoginRejected && err.code === ServerMessageCode.LoginFailedBadUserOrPassword,
        );
      }
      const { client } = await login(userd.userServer.port, { username: 'player2', password: 'pw' });
      client.end();
    });
  }));
