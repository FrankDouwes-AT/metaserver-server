import { WebRequestType } from './webAdminProtocol';

// ---------------------------------------------------------------------------------------
// Web admin CLI (webadmin/cli.ts) - not wire protocol data,
// kept here per this project's "all types in types.ts" convention.
// ---------------------------------------------------------------------------------------

/** webadmin/webdClient.ts's runWebdCommand: where userd's web-admin port is, how long to wait
 * for the reply (webd_new's 20 seconds by default), and where each output line goes. */
export interface WebdCliOptions {
  host: string;
  port: number;
  timeoutMs?: number;
  print: (line: string) => void;
}

export interface CommandSpec {
  short: string;
  long: string;
  type: WebRequestType;
  argNames: string[];
  /** Trailing optional arguments, shown as `[name]` in usage - this port's own extension
   * (currently only cm/change_motd's `push` flag). The original webd_new's commands[] table has no concept of an
   * optional
   * argument; every original command's argNames is still exact-count only. */
  optionalArgNames?: string[];
  encode: (args: string[]) => Buffer;
  describeResponse?: (data: Buffer) => string;
}
