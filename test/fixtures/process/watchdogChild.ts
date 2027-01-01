/**
 * A child process for test/functional/crashRestart.test.ts: starts the watchdog with a 500 ms stall
 * limit, then either blocks its event loop for good (`stall`) or stays responsive and exits 0 after a
 * while (`responsive`). Args: <dataDir> <stall|responsive>.
 */

import { startWatchdog } from '../../../src/process/watchdog';

const [dataDir, mode] = process.argv.slice(2);
startWatchdog({ stallMs: 500, warnMs: 0, dataDir: dataDir!, tickMs: 50 });
process.stdout.write('ready\n');

if (mode === 'stall') {
  setTimeout(() => {
    // Blocked for good: only the watchdog's worker can end this.
    for (;;);
  }, 100);
} else {
  setTimeout(() => process.exit(0), 1500);
}
