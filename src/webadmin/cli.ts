/**
 * This port's stand-in for webd_new - a one-shot CLI that connects to userd's web-admin
 * port, sends one command, prints the response, and exits. The logic is in webdClient.ts.
 * and COMMANDS.md for the full command reference.
 *
 * Usage: npm run webadmin -- <command> <args...>
 *   e.g. npm run webadmin -- new_user alice hunter2
 */

import { runWebdCommand } from './webdClient';

const host = process.env.USERD_HOST ?? '127.0.0.1';
const port = Number(process.env.USERD_WEB_PORT ?? 6322);

runWebdCommand(process.argv.slice(2), { host, port, print: (line) => console.log(line) }).then((code) => {
  process.exitCode = code;
});
