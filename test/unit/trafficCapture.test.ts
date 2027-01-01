import { test } from 'node:test';
import assert from 'node:assert/strict';
import { captureThrottleHostKey, captureTokenHost, configureTrafficCapture, enumTypeName, loadTrafficCaptureConfig } from '../../src/trafficCapture';
import { RoomLinkPacketType } from '../../src/types';

test('trafficCapture: off unless TRAFFIC_CAPTURE is exactly "true" - "false", the .env.example default, is off', () => {
  assert.equal(loadTrafficCaptureConfig({}, '/data'), null);
  assert.equal(loadTrafficCaptureConfig({ TRAFFIC_CAPTURE: 'false' }, '/data'), null);
  assert.equal(loadTrafficCaptureConfig({ TRAFFIC_CAPTURE: '1' }, '/data'), null);
});

test('trafficCapture: the capture dir defaults to <data dir>/captures, following METASERVER_DATA_DIR', () => {
  assert.equal(loadTrafficCaptureConfig({ TRAFFIC_CAPTURE: 'true' }, '/data')?.dir, '/data/captures');
  assert.equal(loadTrafficCaptureConfig({ TRAFFIC_CAPTURE: 'true', METASERVER_DATA_DIR: '/srv/meta' }, '/data')?.dir, '/srv/meta/captures');
  assert.equal(loadTrafficCaptureConfig({ TRAFFIC_CAPTURE: 'true', TRAFFIC_CAPTURE_DIR: '/cap' }, '/data')?.dir, '/cap');
});

test('trafficCapture: the IP checks only relax while capturing', () => {
  const token = Buffer.from('0a000001' + '00'.repeat(28), 'hex'); // issued to 10.0.0.1
  configureTrafficCapture(null);
  assert.equal(captureTokenHost(token, 0x7f000001), 0x7f000001);
  assert.equal(captureThrottleHostKey(5, 0x7f000001), String(0x7f000001));
  configureTrafficCapture({ dir: '/unused' });
  try {
    assert.equal(captureTokenHost(token, 0x7f000001), 0x0a000001);
    assert.equal(captureThrottleHostKey(5, 0x7f000001), 'conn-5');
  } finally {
    configureTrafficCapture(null);
  }
});

test('trafficCapture: packet types are named from their protocol\'s enum', () => {
  const name = enumTypeName(RoomLinkPacketType);
  assert.equal(name(RoomLinkPacketType.RsPing), 'RsPing');
  assert.equal(name(9999), 'Unknown(9999)');
});
