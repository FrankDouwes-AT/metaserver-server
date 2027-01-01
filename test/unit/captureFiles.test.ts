/** trafficCapture.ts's capture-file helpers behind the web admin's /captures page. */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { deleteAllCaptures, deleteCapture, listCaptures, readCapture, trafficCaptureDir } from '../../src/trafficCapture';

function withDir(fn: (dir: string, root: string) => void): void {
  const root = mkdtempSync(join(tmpdir(), 'metaserver-captures-'));
  const dir = join(root, 'captures');
  mkdirSync(dir);
  try {
    fn(dir, root);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

test('trafficCaptureDir: TRAFFIC_CAPTURE_DIR, else <METASERVER_DATA_DIR>/captures, else <default>/captures', () => {
  assert.equal(trafficCaptureDir({ TRAFFIC_CAPTURE_DIR: '/x/c', METASERVER_DATA_DIR: '/d' }, '/def'), '/x/c');
  assert.equal(trafficCaptureDir({ METASERVER_DATA_DIR: '/d' }, '/def'), '/d/captures');
  assert.equal(trafficCaptureDir({}, '/def'), '/def/captures');
});

test('listCaptures: newest first, with size; only capture files; [] for a missing directory', () => {
  withDir((dir) => {
    writeFileSync(join(dir, '2026-01-01T00-00-00-000Z-userd-1.log'), 'old');
    writeFileSync(join(dir, '2026-01-02T00-00-00-000Z-room-2.log'), 'newer!');
    writeFileSync(join(dir, 'notes.txt'), 'not a capture');
    mkdirSync(join(dir, 'sub.log'));
    utimesSync(join(dir, '2026-01-01T00-00-00-000Z-userd-1.log'), 1000, 1000);
    utimesSync(join(dir, '2026-01-02T00-00-00-000Z-room-2.log'), 2000, 2000);
    assert.deepEqual(listCaptures(dir), [
      { file: '2026-01-02T00-00-00-000Z-room-2.log', size: 6, modifiedAt: 2000 },
      { file: '2026-01-01T00-00-00-000Z-userd-1.log', size: 3, modifiedAt: 1000 },
    ]);
    assert.deepEqual(listCaptures(join(dir, 'missing')), []);
  });
});

test('readCapture returns the bytes of a capture file only', () => {
  withDir((dir, root) => {
    writeFileSync(join(dir, 'a-userd-1.log'), 'hello');
    writeFileSync(join(root, 'secret.log'), 'outside');
    symlinkSync(join(root, 'secret.log'), join(dir, 'link-userd-2.log'));
    mkdirSync(join(dir, 'sub.log'));
    assert.equal(readCapture(dir, 'a-userd-1.log')?.toString(), 'hello');
    for (const bad of ['../secret.log', `${root}/secret.log`, 'sub/../a-userd-1.log', 'a-userd-1.log/', 'sub.log', 'link-userd-2.log', 'missing.log', '', 'notes.txt', '..\\secret.log']) {
      assert.equal(readCapture(dir, bad), null, `refused: ${JSON.stringify(bad)}`);
    }
  });
});

test('deleteCapture removes one capture file and nothing else', () => {
  withDir((dir, root) => {
    writeFileSync(join(dir, 'a-userd-1.log'), 'a');
    writeFileSync(join(dir, 'b-userd-2.log'), 'b');
    writeFileSync(join(dir, 'notes.txt'), 'keep');
    writeFileSync(join(root, 'secret.log'), 'outside');
    symlinkSync(join(root, 'secret.log'), join(dir, 'link-userd-3.log'));
    assert.equal(deleteCapture(dir, 'a-userd-1.log'), true);
    assert.equal(existsSync(join(dir, 'a-userd-1.log')), false);
    assert.equal(deleteCapture(dir, 'a-userd-1.log'), false); // already gone
    for (const bad of ['../secret.log', `${root}/secret.log`, 'notes.txt', 'link-userd-3.log']) {
      assert.equal(deleteCapture(dir, bad), false, `refused: ${JSON.stringify(bad)}`);
    }
    assert.ok(existsSync(join(dir, 'b-userd-2.log')));
    assert.ok(existsSync(join(dir, 'notes.txt')));
    assert.ok(existsSync(join(root, 'secret.log')));
    assert.ok(existsSync(join(dir, 'link-userd-3.log')));
  });
});

test('deleteAllCaptures removes every capture file, counts them, and leaves other files', () => {
  withDir((dir) => {
    writeFileSync(join(dir, 'a-userd-1.log'), 'a');
    writeFileSync(join(dir, 'b-room-2.log'), 'b');
    writeFileSync(join(dir, 'notes.txt'), 'keep');
    assert.equal(deleteAllCaptures(dir), 2);
    assert.deepEqual(listCaptures(dir), []);
    assert.ok(existsSync(join(dir, 'notes.txt')));
    assert.equal(deleteAllCaptures(join(dir, 'missing')), 0);
  });
});
