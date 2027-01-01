/**
 * Opt-in verbose logging for development, gated by DEBUG=true in the environment (see
 * .env.example). Normal operation logs (connect/disconnect, login attempts) happen unconditionally
 * in UserServer/RoomServer; this adds the per-packet lines (type + byte count, full hex dumps) and
 * decoded field values, which would clutter a normal run and cost a synchronous write per packet.
 */

const enabled = process.env.DEBUG === 'true';

export function isDebugEnabled(): boolean {
  return enabled;
}

export function debugLog(...args: unknown[]): void {
  if (enabled) console.log('[debug]', ...args);
}

/** debugLog of `label` and a hex dump of `body`, formatted only when DEBUG is on: the dump is the costly part, and the
 * packet paths call this for every packet in and out. */
export function debugHexDump(label: string, body: Buffer): void {
  if (enabled) console.log('[debug]', `${label}\n${formatHexDump(body)}`);
}

/** Classic hexdump -C style: 16 bytes per line, hex + ASCII gutter. */
export function formatHexDump(buffer: Buffer): string {
  const lines: string[] = [];
  for (let offset = 0; offset < buffer.length; offset += 16) {
    const chunk = buffer.subarray(offset, offset + 16);
    const hex = Array.from(chunk, (b) => b.toString(16).padStart(2, '0')).join(' ');
    const ascii = Array.from(chunk, (b) => (b >= 0x20 && b < 0x7f ? String.fromCharCode(b) : '.')).join('');
    lines.push(`${offset.toString(16).padStart(8, '0')}  ${hex.padEnd(47)}  ${ascii}`);
  }
  return lines.length > 0 ? lines.join('\n') : '(empty)';
}
