/**
 * Crash handling and restarts (src/process/):
 * the crash record, the fatal handler, the event-loop watchdog, the listener self-check and the
 * admin's restart request. Not in the original, which had none of them.
 */

/** Why the process last stopped: an uncaught exception, an unhandled rejection, a blocked event
 * loop (the watchdog), a listener that stopped answering (the self-check), or the admin's restart
 * button (`manual`, not a crash). */
export type CrashKind = 'exception' | 'rejection' | 'stall' | 'deaf-listener' | 'manual';

/** `<data>/last-crash.json`, written as the process goes down and moved to `<data>/crashes/` at the next start. */
export interface CrashRecord {
  /** ISO time it was written. */
  at: string;
  kind: CrashKind;
  message: string;
  stack?: string;
  /** `manual` only: the admin who asked for the restart. */
  actor?: string;
  uptimeSeconds: number;
  /** package.json's version. */
  version: string;
}

/** The slice of `process` the fatal handler uses, injected so tests don't touch the real one. */
export interface FatalProcess {
  on(event: 'uncaughtException' | 'unhandledRejection', listener: (reason: unknown) => void): unknown;
  exit(code: number): void;
}

export interface FatalHandlerOptions {
  /** Where last-crash.json goes; null = no record. */
  dataDir: string | null;
  /** Closes every server (MetaserverHandle.close); may throw or hang. */
  close: () => void;
  process?: FatalProcess;
  /** How long close() may take before the process exits anyway. */
  exitTimeoutMs?: number;
  /** When the process started (Date.now()), for the record's uptime. */
  startedAt?: number;
}

/** What installFatalHandlers() returns: the path the self-check and listener errors take too. */
export type FatalHandler = (kind: Exclude<CrashKind, 'manual'>, error: unknown) => void;

/** A listener (net/http server) failing after it was already listening: its name and the error. */
export type ListenerErrorHandler = (name: string, error: Error) => void;

/** One port the self-check probes; `port` is read at every check (resolvedPort getters). */
export interface SelfCheckTarget {
  name: string;
  port: () => number;
}

export interface SelfCheckOptions {
  targets: SelfCheckTarget[];
  /** Called once a target failed `failuresBeforeFatal` probes in a row. */
  onDeaf: (target: SelfCheckTarget, port: number) => void;
  probe?: (host: string, port: number) => Promise<boolean>;
  intervalMs?: number;
  failuresBeforeFatal?: number;
}

export interface SelfCheck {
  /** One round of probes (the timer calls it; tests call it directly). */
  tick(): Promise<void>;
  stop(): void;
}

export interface WatchdogOptions {
  /** A loop blocked this long is killed (SIGKILL); 0 = no watchdog. */
  stallMs: number;
  /** A loop blocked this long is logged as a warning once it runs again. */
  warnMs: number;
  /** Where the worker writes last-crash.json before the kill; null = no record. */
  dataDir: string | null;
  tickMs?: number;
  startedAt?: number;
}

export interface Watchdog {
  stop(): void;
}

export interface LoopDelayLogOptions {
  /** How often the delay is logged (and the histogram reset); 0 = no timer, the caller calls tick(). */
  intervalMs: number;
  /** Where the line goes; console.log by default. */
  log?: (line: string) => void;
}

/** Event-loop delay over one interval, in milliseconds. */
export interface LoopDelaySample {
  p99Ms: number;
  maxMs: number;
  meanMs: number;
}

export interface LoopDelayLog {
  /** Logs and resets the delay since the last tick; null (nothing logged) when no delay was sampled yet. */
  tick(): LoopDelaySample | null;
  stop(): void;
}

/** A room that went down and is scheduled to start again (LiveRoomManager). */
export interface RoomRestartState {
  /** 1 for the first retry. */
  attempt: number;
  /** When it will be tried (Date.now() scale). */
  dueAt: number;
}

/** The admin's restart request while it waits for its time (ServerControl). */
export interface PendingRestart {
  dueAt: number;
  actor: string;
  message: string;
}

/** What a restart would disconnect, shown on the Server page before the button. */
export interface RestartCost {
  players: number;
  games: number;
  webMembers: number;
}

export interface ServerControlOptions {
  /** Where crash records are read and the restart record is written; null = none. */
  dataDir: string | null;
  /** Sends a message to every connected room (RoomLinkServer.broadcastAnnounce). */
  announce: (message: string) => void;
  /** Stops the process for its supervisor to start again; absent = not supervised, the button is off. */
  onRestartRequested?: () => void;
  startedAt?: number;
  /** "Now": how long to wait for the response to be sent (the HTTP server runs it sooner, once it is). */
  immediateDelayMs?: number;
}

/** `<data>/crash-loop.json`: whether the last start halted for a crash loop, and when (process/crashLoop.ts). */
export interface CrashLoopState {
  halted: boolean;
  /** ISO time of the halt, or of the resume that followed it (crashes before it no longer count). */
  at: string;
}

export interface CrashLoopOptions {
  /** How many crash restarts the window allows; one crash more halts. */
  maxRestarts: number;
  windowMs: number;
  now?: number;
}

/** What a start does: `start` as usual, `resume` after a halt (an operator restarted it), `halt` (serve nothing). */
export interface CrashLoopDecision {
  action: 'start' | 'resume' | 'halt';
  /** Crashes counted in the window, the one that caused this start included. */
  crashes: number;
  maxRestarts: number;
  windowMs: number;
  /** The record the previous process left (last-crash.json), if any. */
  previous: CrashRecord | null;
}
