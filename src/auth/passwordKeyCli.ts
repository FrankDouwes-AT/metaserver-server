/**
 * `password-key rotate | decrypt`: the stored-password key follow-ups, run with the server stopped. The logic is in
 * passwordKeyCommand.ts;
 *
 * Usage: npm run password-key:rotate   (dev, reads .env)
 *        node dist/auth/passwordKeyCli.js rotate   (built, e.g. in the container)
 */

import { runPasswordKeyCommand } from './passwordKeyCommand';
import { repoPath } from '../paths';

// The same default as metaserver.ts (<repo>/data), from src/auth or dist/auth.
const dataDir = process.env.METASERVER_DATA_DIR ?? repoPath('data');

process.exitCode = runPasswordKeyCommand(process.argv.slice(2), { env: process.env, dataDir, print: (line) => console.log(line) });
