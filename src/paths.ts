/** Paths under the repository root (one level up from both src/ and dist/): every repo-level path is built here
 * instead of a hand-counted `__dirname` chain per file. A function, not a constant, so nothing touches `__dirname`
 * at import time. */

import { join } from 'node:path';

export const repoPath = (...parts: string[]): string => join(__dirname, '..', ...parts);
