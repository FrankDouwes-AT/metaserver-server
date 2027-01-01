/**
 * Runs the whole test suite: a typecheck of src + test + scripts (tsconfig.test.json; tsconfig.json is scoped to src/
 * only, see its rootDir), then every *.test.ts under test/ in one run of Node's built-in test runner (through tsx, for
 * TypeScript support - 's "Testing" section for why this combination and not a
 * bundled framework like Jest/Vitest).
 *
 * `tsx --test <directory>` doesn't work (tsx's resolver treats the directory as an ES module
 * import and throws ERR_UNSUPPORTED_DIR_IMPORT instead of letting node:test's own recursive
 * discovery run) - so this enumerates the actual list of test files itself and passes them
 * as explicit arguments instead.
 */

import { spawnSync } from 'child_process';
import { readdirSync, statSync } from 'fs';
import { join } from 'path';

const root = join(__dirname, '..');
const testDirs = [join(root, 'test')];

function findTestFiles(dir: string): string[] {
  const files: string[] = [];
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) {
      files.push(...findTestFiles(full));
    } else if (entry.endsWith('.test.ts')) {
      files.push(full);
    }
  }
  return files.sort();
}

function run(label: string, command: string, args: string[]): void {
  console.log(`\n=== ${label} ===`);
  const result = spawnSync(command, args, { cwd: root, stdio: 'inherit' });
  if (result.error) throw result.error;
  if (result.status !== 0) {
    console.error(`\n${label} failed (exit code ${result.status}).`);
    process.exit(result.status ?? 1);
  }
}

run('typecheck (src + test + scripts)', 'npx', ['tsc', '-p', 'tsconfig.test.json']);

const testFiles = testDirs.flatMap(findTestFiles);
if (testFiles.length === 0) {
  console.error(`no *.test.ts files found under ${testDirs.join(', ')}`);
  process.exit(1);
}

console.log(`\n=== running ${testFiles.length} test file(s) ===`);
run('test run', 'npx', ['tsx', '--test', ...testFiles]);

console.log('\nAll tests passed.');
