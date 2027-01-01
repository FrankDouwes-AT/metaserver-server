/** Process entry point: installs the crash handling (fatal handlers, watchdog, self-check), then starts every server through startMetaserver() and shuts them down cleanly on SIGINT/SIGTERM. */

import { startMetaserver } from './metaserver';
import { checkCrashLoop, crashLoopOptionsFromEnv, startNotice } from './process/crashLoop';
import { installFatalHandlers } from './process/fatal';
import { LOOP_DELAY_LOG_MS, startLoopDelayLog } from './process/loopDelay';
import { SELF_CHECK_INTERVAL_MS, startSelfCheck } from './process/selfCheck';
import { startWatchdog, WATCHDOG_STALL_MS, WATCHDOG_WARN_MS } from './process/watchdog';
import type { MetaserverHandle } from './types';
import { repoPath } from './paths';

// Crashes and restarts: an uncaught exception, an unhandled
// rejection, a listener error after listen or a deaf listener writes a crash record, closes
// everything and exits 1; the watchdog SIGKILLs a blocked event loop. The supervisor (docker's
// `restart: unless-stopped`, deploy/metaserver.service) starts the process again. Installed here
// only, never in startMetaserver(), so the tests keep Node's own behaviour.
const startedAt = Date.now();
// startMetaserver()'s own default, so a failed startup leaves a record too.
const dataDir = process.env.METASERVER_DATA_DIR ?? repoPath('data');
let metaserver: MetaserverHandle | undefined;
const fatal = installFatalHandlers({
  dataDir,
  close: () => metaserver?.close(),
  startedAt,
});

/** A number of milliseconds from the environment; unset or blank = the default. */
function msFromEnv(name: string, fallback: number): number {
  const raw = process.env[name]?.trim();
  if (!raw) return fallback;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 0) throw new Error(`${name} must be a whole number of milliseconds, got: ${raw}`);
  return value;
}

const WATCHDOG_STALL = msFromEnv('WATCHDOG_STALL_MS', WATCHDOG_STALL_MS);
const WATCHDOG_WARN = msFromEnv('WATCHDOG_WARN_MS', WATCHDOG_WARN_MS);
const LOOP_DELAY_LOG = msFromEnv('LOOP_DELAY_LOG_MS', LOOP_DELAY_LOG_MS);
const SELF_CHECK_INTERVAL = msFromEnv('SELF_CHECK_INTERVAL_MS', SELF_CHECK_INTERVAL_MS);
// The restart button only makes sense when something starts the process again (docker-compose.yml, deploy/metaserver.service).
const SUPERVISED = process.env.METASERVER_SUPERVISED === 'true';

// Crash-loop halt (process/crashLoop.ts): checked before any server opens.
const crashLoop = checkCrashLoop(dataDir, crashLoopOptionsFromEnv(process.env));
if (crashLoop.action === 'halt') halt();
else serve();

/** Too many crashes: serve nothing and stay alive, so the supervisor (which also restarts after exit 0) stops
 * restarting; an operator's restart ends it with SIGTERM and the next start resumes. */
function halt(): void {
  const notice = startNotice(crashLoop) ?? '';
  console.error(`CRASH LOOP: ${notice}`);
  const idle = setInterval(() => undefined, 60 * 60_000);
  const stop = (signal: string): void => {
    console.log(`halted metaserver received ${signal}, exiting`);
    clearInterval(idle);
    process.exit(0);
  };
  process.on('SIGINT', () => stop('SIGINT'));
  process.on('SIGTERM', () => stop('SIGTERM'));
}

function serve(): void {
  metaserver = startMetaserver({
    onListenerError: (name, error) => fatal('deaf-listener', new Error(`${name}: ${error.message}`)),
    onRestartRequested: SUPERVISED ? () => shutdown('a restart request') : undefined,
  });
  const running = metaserver;

  // Started after startMetaserver(): its film tidy and password encryption are synchronous and unbounded.
  const watchdog = startWatchdog({ stallMs: WATCHDOG_STALL, warnMs: WATCHDOG_WARN, dataDir: running.dataDir, startedAt });
  // One line a minute with the event loop's p99/max delay; 0 = off.
  const loopDelayLog = LOOP_DELAY_LOG > 0 ? startLoopDelayLog({ intervalMs: LOOP_DELAY_LOG }) : null;
  const selfCheck = startSelfCheck({
    targets: [
      { name: 'userd', port: () => running.userServer.port },
      { name: 'room link', port: () => running.roomLinkServer.port },
      { name: 'web admin', port: () => running.webAdminServer.port },
      ...(running.apiServer ? [{ name: 'api', port: () => running.apiServer!.port }] : []),
      { name: 'game search', port: () => running.gameSearchServer.port },
    ],
    intervalMs: SELF_CHECK_INTERVAL,
    onDeaf: (target, port) => fatal('deaf-listener', new Error(`${target.name} (port ${port}) stopped answering`)),
  });

  // On SIGTERM/SIGINT (e.g. `tsx watch` restarting this process on a file change) the default Node behavior of
  // terminating immediately combined with sockets still active around it can force a slow/unclean stop, so close
  // everything first. Exit 0: docker doesn't restart a
  // container it stopped itself, and does restart one that exited on its own (the admin's restart), as does systemd's
  // Restart=always.
  function shutdown(reason: string): void {
    console.log(`userd received ${reason}, shutting down`);
    watchdog?.stop();
    loopDelayLog?.stop();
    selfCheck.stop();
    running.close();
    process.exit(0);
  }

  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));

  const notice = startNotice(crashLoop);
  if (notice) console.warn(notice);
}
