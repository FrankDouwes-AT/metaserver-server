/**
 * Traffic capture: records everything the server sends and receives, for working out what a
 * client does (it's how Myth II 1.8.x's film protocol was found). Off
 * unless TRAFFIC_CAPTURE=true (see .env.example and COMMANDS.md). While on:
 *
 * - every packet on every TCP socket the server accepts - player login (userd), room player
 *   sockets, the room-link, the binary web-admin and game search - is appended to one file
 *   per connection in TRAFFIC_CAPTURE_DIR, as a timestamped hex dump with the packet type's
 *   name (player packets after session decryption);
 * - every HTML web admin request (method, path, form fields) and its response status goes to
 *   one http-admin file per server start;
 * - on the two player sockets, an unknown packet type is logged and kept instead of
 *   disconnecting the client, a packet that fails to frame switches that connection to raw
 *   capture (its bytes from then on are dumped as-is, the connection stays open), and the
 *   packet size caps are raised to TRAFFIC_CAPTURE_MAXIMUM_PACKET_LENGTH;
 * - the IP checks are off, so several clients can play from one machine: a room login token
 *   isn't pinned to the address it was issued to, and failed logins are throttled per
 *   connection instead of per address (per account name still applies).
 *
 * Captures hold everything, password responses and admin form fields included - not for a
 * public server.
 */

import { appendFileSync, mkdirSync } from 'fs';
import { join } from 'path';
import { formatHexDump } from './debug';
import { capturePath, deleteAllCaptures, deleteCapture, listCaptures, readCapture } from './captureFiles';

export { capturePath, deleteAllCaptures, deleteCapture, listCaptures, readCapture };
import type { TrafficCaptureConfig, TrafficCaptureKind } from './types';
import { repoPath } from './paths';

/** The player sockets' framer cap while capturing - unknown packets may be bigger than the
 * room socket's 1536 bytes. */
export const TRAFFIC_CAPTURE_MAXIMUM_PACKET_LENGTH = 1 << 20;

/** Where capture files go (TRAFFIC_CAPTURE_DIR, else <METASERVER_DATA_DIR>/captures), whether
 * or not capture is on - the web admin still lists what an earlier run left behind. */
export function trafficCaptureDir(env: NodeJS.ProcessEnv, defaultDataDir: string): string {
  return env.TRAFFIC_CAPTURE_DIR || join(env.METASERVER_DATA_DIR ?? defaultDataDir, 'captures');
}

/** Parses TRAFFIC_CAPTURE / TRAFFIC_CAPTURE_DIR; null when capture is off (the default). */
export function loadTrafficCaptureConfig(env: NodeJS.ProcessEnv, defaultDataDir: string): TrafficCaptureConfig | null {
  if (env.TRAFFIC_CAPTURE !== 'true') return null;
  return { dir: trafficCaptureDir(env, defaultDataDir) };
}

let active = loadTrafficCaptureConfig(process.env, repoPath('data'));

/** Replaces the environment's settings - for tests, which run servers in-process. */
export function configureTrafficCapture(config: TrafficCaptureConfig | null): void {
  active = config;
}

export function isTrafficCaptureEnabled(): boolean {
  return active !== null;
}

/** The host to check a room login token against: the token's own host while capturing (so
 * it validates from whatever address the client reaches the room from), otherwise the
 * connection's own. */
export function captureTokenHost(token: Buffer, connectionHost: number): number {
  return active && token.length >= 4 ? token.readUInt32BE(0) : connectionHost;
}

/** The per-source key failed logins are throttled under: per connection while capturing,
 * otherwise the address. */
export function captureThrottleHostKey(connectionId: number, connectionHost: number): string {
  return active ? `conn-${connectionId}` : String(connectionHost);
}

/** One capture file. `typeName` names a packet type for this protocol. */
export class TrafficCaptureLog {
  constructor(
    readonly path: string,
    private readonly typeName: (type: number) => string,
  ) {}

  received(type: number, body: Buffer): void {
    this.write(`<- ${this.typeName(type)} type=${type} (${body.length} byte body)\n${formatHexDump(body)}`);
  }

  sent(type: number, body: Buffer): void {
    this.write(`-> ${this.typeName(type)} type=${type} (${body.length} byte body)\n${formatHexDump(body)}`);
  }

  /** Bytes that didn't frame as packets, as they came off the socket (still encrypted, if a
   * session key was set). */
  rawReceived(bytes: Buffer, note: string): void {
    this.write(`<- RAW ${note} (${bytes.length} bytes)\n${formatHexDump(bytes)}`);
  }

  note(text: string): void {
    this.write(`## ${text}`);
  }

  private write(entry: string): void {
    try {
      appendFileSync(this.path, `${new Date().toISOString()} ${entry}\n\n`);
    } catch (err) {
      console.error(`[traffic-capture] failed to write ${this.path}: ${(err as Error).message}`);
    }
  }
}

/** Starts a capture file, or returns null when capture is off. */
export function openTrafficCapture(kind: TrafficCaptureKind, connectionId: number, remoteAddress: string, typeName: (type: number) => string): TrafficCaptureLog | null {
  if (!active) return null;
  mkdirSync(active.dir, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const log = new TrafficCaptureLog(join(active.dir, `${stamp}-${kind}-${connectionId}.log`), typeName);
  log.note(`${kind} connection ${connectionId} from ${remoteAddress}`);
  return log;
}

/** An enum's member name for a packet type, or Unknown(n). */
export function enumTypeName(values: Record<number, string>): (type: number) => string {
  return (type) => values[type] ?? `Unknown(${type})`;
}
