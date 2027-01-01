import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { repoPath } from '../../src/paths';

test('repoPath() is the repository root: it holds src/ and package.json', () => {
  for (const dir of ['src', 'test']) assert.ok(existsSync(repoPath(dir)), `${dir}/ under ${repoPath()}`);
  assert.ok(existsSync(repoPath('package.json')));
});
