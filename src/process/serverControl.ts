/**
 * The admin's Server page: the crash records, and the restart
 * button. A restart is a clean exit that the supervisor (docker `unless-stopped`, systemd `Restart=always`)
 * turns into a start; this class only schedules it, announces it to the rooms and writes the `manual`
 * record. src/index.ts passes `onRestartRequested` only when METASERVER_SUPERVISED=true; without it (tests,
 * a plain `npm run start`) a restart would only stop the server, so it is refused.
 */

import { crashRecordFor, listCrashRecords, writeCrashRecord } from './crashRecord';
import type { CrashRecord, PendingRestart, ServerControlOptions } from '../types';

/** The announcements before a delayed restart: at the request, then this long before it. */
export const RESTART_REMINDERS_MS = [60_000, 10_000];
/** "Now": the fallback wait for the response to go out, if the HTTP server didn't run it sooner. */
export const RESTART_IMMEDIATE_DELAY_MS = 1000;

/** "5 minutes", "1 minute", "10 seconds". */
export function formatDelay(ms: number): string {
  const seconds = Math.round(ms / 1000);
  if (seconds >= 60 && seconds % 60 === 0) return `${seconds / 60} minute${seconds === 60 ? '' : 's'}`;
  return `${seconds} second${seconds === 1 ? '' : 's'}`;
}

export class ServerControl {
  private pendingRestart: (PendingRestart & { timers: NodeJS.Timeout[]; immediate: boolean }) | undefined;
  private readonly startedAt: number;
  private restarting = false;

  constructor(private readonly options: ServerControlOptions) {
    this.startedAt = options.startedAt ?? Date.now();
  }

  /** Run under a supervisor that starts the process again: the restart button works. */
  get supervised(): boolean {
    return this.options.onRestartRequested !== undefined;
  }

  /** The kept crash and restart records, newest first. */
  crashRecords(): CrashRecord[] {
    return listCrashRecords(this.options.dataDir);
  }

  get uptimeSeconds(): number {
    return Math.round((Date.now() - this.startedAt) / 1000);
  }

  pending(): PendingRestart | undefined {
    if (!this.pendingRestart) return undefined;
    const { dueAt, actor, message } = this.pendingRestart;
    return { dueAt, actor, message };
  }

  /** Schedules the restart `delaySeconds` from now (0 = once this response is sent), replacing a pending one.
   * A delayed one is announced to every room now and RESTART_REMINDERS_MS before it. */
  requestRestart(actor: string, delaySeconds: number, message: string): void {
    if (!this.supervised) throw new Error('not run under a supervisor: a restart would only stop the server');
    if (!Number.isInteger(delaySeconds) || delaySeconds < 0) throw new Error(`bad delay: ${delaySeconds}`);
    this.clearPending();
    const delayMs = delaySeconds * 1000;
    const immediate = delayMs === 0;
    const dueAt = Date.now() + (immediate ? (this.options.immediateDelayMs ?? RESTART_IMMEDIATE_DELAY_MS) : delayMs);
    const text = message.trim();
    const announce = (leftMs: number): void => this.options.announce(`Server restarting in ${formatDelay(leftMs)}${text ? `: ${text}` : ''}`);
    const timers = [setTimeout(() => this.restartNow(), dueAt - Date.now())];
    if (!immediate) {
      announce(delayMs);
      for (const before of RESTART_REMINDERS_MS) {
        if (before < delayMs) timers.push(setTimeout(() => announce(before), delayMs - before));
      }
    }
    this.pendingRestart = { dueAt, actor, message: text, timers, immediate };
    console.warn(`restart requested by ${actor}${immediate ? '' : ` in ${formatDelay(delayMs)}`}${text ? `: ${text}` : ''}`);
  }

  /** Drops the pending restart; true if there was one. A delayed one that was announced is called off in the rooms too. */
  cancelRestart(actor: string): boolean {
    const pending = this.pendingRestart;
    if (!pending) return false;
    this.clearPending();
    if (!pending.immediate) this.options.announce('Server restart cancelled');
    console.warn(`restart cancelled by ${actor}`);
    return true;
  }

  /** The HTTP server calls this once a response is sent: a "Now" restart runs then, after the admin got the page. */
  runImmediateRestart(): void {
    if (this.pendingRestart?.immediate) this.restartNow();
  }

  /** Clears the timers (MetaserverHandle.close). */
  close(): void {
    this.clearPending();
  }

  private restartNow(): void {
    const pending = this.pendingRestart;
    if (!pending || this.restarting) return;
    this.restarting = true;
    this.clearPending();
    writeCrashRecord(this.options.dataDir, crashRecordFor('manual', pending.message || 'restart requested', this.startedAt, pending.actor));
    console.warn(`restarting: requested by ${pending.actor}`);
    this.options.onRestartRequested?.();
  }

  private clearPending(): void {
    for (const timer of this.pendingRestart?.timers ?? []) clearTimeout(timer);
    this.pendingRestart = undefined;
  }
}
