/**
 * The crash-loop halt: the supervisor (docker, systemd)
 * restarts the process after every crash, so a crash that comes back at every start would loop forever. At startup,
 * before any server opens, the crashes of the last CRASH_LOOP_WINDOW_MINUTES are counted (crashes/ plus the
 * last-crash.json the previous process just left; admin restarts don't count). More than CRASH_LOOP_MAX_RESTARTS
 * and the process halts: it serves nothing and stays alive, which is the only way to stop a supervisor that also
 * restarts after exit 0. An operator's restart (SIGTERM, then the supervisor starts it) resumes, and only crashes
 * after the resume count from then on. Status lines for a chat status channel are built here too.
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { listCrashRecords, pendingCrashRecord } from './crashRecord';
import type { CrashLoopDecision, CrashLoopOptions, CrashLoopState, CrashRecord } from '../types';

export const CRASH_LOOP_FILE = 'crash-loop.json';
export const CRASH_LOOP_MAX_RESTARTS = 3;
export const CRASH_LOOP_WINDOW_MS = 60 * 60_000;
/** A crash message longer than this is cut in a one-line chat status (chat services limit a message to a few thousand characters). */
const MAX_MESSAGE_CHARS = 300;

function readState(dataDir: string): CrashLoopState | null {
  try {
    const state = JSON.parse(readFileSync(join(dataDir, CRASH_LOOP_FILE), 'utf8')) as CrashLoopState;
    return typeof state.halted === 'boolean' && typeof state.at === 'string' ? state : null;
  } catch {
    return null;
  }
}

function writeState(dataDir: string, state: CrashLoopState): void {
  try {
    mkdirSync(dataDir, { recursive: true });
    writeFileSync(join(dataDir, CRASH_LOOP_FILE), `${JSON.stringify(state, null, 2)}\n`);
  } catch (err) {
    console.error(`couldn't write ${CRASH_LOOP_FILE}: ${(err as Error).message}`);
  }
}

/** Decides (and records) whether this start serves or halts. Reads last-crash.json without consuming it. */
export function checkCrashLoop(dataDir: string, options: CrashLoopOptions): CrashLoopDecision {
  const now = options.now ?? Date.now();
  const { maxRestarts, windowMs } = options;
  const previous = pendingCrashRecord(dataDir);
  const state = existsSync(join(dataDir, CRASH_LOOP_FILE)) ? readState(dataDir) : null;
  if (state?.halted) {
    writeState(dataDir, { halted: false, at: new Date(now).toISOString() });
    return { action: 'resume', crashes: 0, maxRestarts, windowMs, previous };
  }
  // Crashes before the last resume were already answered by a halt.
  const since = Math.max(now - windowMs, state ? Date.parse(state.at) : -Infinity);
  const records = previous ? [previous, ...listCrashRecords(dataDir)] : listCrashRecords(dataDir);
  const crashes = records.filter((record) => record.kind !== 'manual' && Date.parse(record.at) > since).length;
  if (crashes <= maxRestarts) return { action: 'start', crashes, maxRestarts, windowMs, previous };
  writeState(dataDir, { halted: true, at: new Date(now).toISOString() });
  return { action: 'halt', crashes, maxRestarts, windowMs, previous };
}

/** CRASH_LOOP_MAX_RESTARTS / CRASH_LOOP_WINDOW_MINUTES (.env.example); unset or blank = the default. */
export function crashLoopOptionsFromEnv(env: NodeJS.ProcessEnv): CrashLoopOptions {
  const read = (name: string, fallback: number): number => {
    const raw = env[name]?.trim();
    if (!raw) return fallback;
    const value = Number(raw);
    if (!Number.isInteger(value) || value < 0) throw new Error(`${name} must be a whole number >= 0, got: ${raw}`);
    return value;
  };
  return {
    maxRestarts: read('CRASH_LOOP_MAX_RESTARTS', CRASH_LOOP_MAX_RESTARTS),
    windowMs: read('CRASH_LOOP_WINDOW_MINUTES', CRASH_LOOP_WINDOW_MS / 60_000) * 60_000,
  };
}

function why(record: CrashRecord): string {
  const message = record.message.length > MAX_MESSAGE_CHARS ? `${record.message.slice(0, MAX_MESSAGE_CHARS)}...` : record.message;
  return `${record.kind} at ${record.at}: ${message}`;
}

function minutes(windowMs: number): string {
  return `${Math.round(windowMs / 60_000)} minutes`;
}

/** The status channel's line for a start, or null for a start nothing to report on (no record, not a resume). */
export function startNotice(decision: CrashLoopDecision): string | null {
  const { previous } = decision;
  if (decision.action === 'resume') return 'The metaserver was restarted by an operator after its crash-loop halt and is running again.';
  if (decision.action === 'halt') {
    return (
      `The metaserver crashed ${decision.crashes} times in ${minutes(decision.windowMs)} and has stopped restarting. ` +
      `Last crash: ${previous ? why(previous) : 'unknown'}. Fix the cause, then restart it (docker compose restart metaserver).`
    );
  }
  if (!previous) return null;
  if (previous.kind === 'manual') return `The metaserver restarted (requested by ${previous.actor ?? 'the admin'}).`;
  return (
    `The metaserver restarted after a crash (${why(previous)}). ` +
    `Crashes in the last ${minutes(decision.windowMs)}: ${decision.crashes}; it stops restarting after ${decision.maxRestarts}.`
  );
}
