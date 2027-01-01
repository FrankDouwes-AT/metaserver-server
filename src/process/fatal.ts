/**
 * The fatal path: an uncaught exception or
 * unhandled rejection, a deaf listener (selfCheck.ts) or a listener error after listen all end here:
 * log, write the crash record, close the servers, exit 1 for the supervisor (docker, systemd) to restart.
 * Never resumes: after an uncaught exception the state is unknown. Installed by src/index.ts only, so the
 * tests and any embedding code keep Node's own behaviour.
 */

import { crashRecordFor, writeCrashRecord } from './crashRecord';
import type { FatalHandler, FatalHandlerOptions } from '../types';

/** How long close() may take before the process exits anyway. */
export const FATAL_EXIT_TIMEOUT_MS = 3000;

export function installFatalHandlers(options: FatalHandlerOptions): FatalHandler {
  const proc = options.process ?? process;
  const startedAt = options.startedAt ?? Date.now();
  let dying = false;

  const fatal: FatalHandler = (kind, error) => {
    // A second fatal while closing (close() threw into a handler, or another listener failed): no second record.
    if (dying) {
      console.error(`FATAL (${kind}) while already stopping: ${error instanceof Error ? error.message : String(error)}`);
      proc.exit(1);
      return;
    }
    dying = true;
    console.error(`FATAL (${kind}): ${error instanceof Error ? (error.stack ?? error.message) : String(error)}`);
    writeCrashRecord(options.dataDir, crashRecordFor(kind, error, startedAt));
    const hardExit = setTimeout(() => {
      console.error(`FATAL: closing took over ${options.exitTimeoutMs ?? FATAL_EXIT_TIMEOUT_MS} ms, exiting anyway`);
      proc.exit(1);
    }, options.exitTimeoutMs ?? FATAL_EXIT_TIMEOUT_MS);
    hardExit.unref();
    try {
      options.close();
    } catch (err) {
      console.error(`FATAL: closing failed: ${(err as Error).message}`);
    }
    clearTimeout(hardExit);
    proc.exit(1);
  };

  proc.on('uncaughtException', (error) => fatal('exception', error));
  proc.on('unhandledRejection', (reason) => fatal('rejection', reason));
  return fatal;
}
