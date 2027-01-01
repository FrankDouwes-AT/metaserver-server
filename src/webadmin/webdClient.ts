/**
 * The web-admin CLI's logic - this port's webd_new (web_new/webd_new.c): connect to userd's
 * web-admin port, send one command, print the one response, done. Split out of cli.ts so the
 * functional tests can drive it (test/functional/webdCli.test.ts).
 * and COMMANDS.md.
 *
 * Matches webd_new's behavior: its messages, a 20-second wait for the
 * reply (SECONDS_TO_WAIT_FOR_RESPONSE), and the checks that the reply is a
 * _web_server_response_packet whose response_type answers this command. Exit codes too: 1 for
 * an error before anything is sent, 0 once a request went out, whatever came back.
 * Deviations: no "debug:" lines; a failure's reason is printed after "failure" (webd_new
 * prints only "failure"); usage names the arguments instead of arg1, arg2, ...; and a
 * connection userd closes without replying ends at once instead of waiting out the timeout.
 */

import { connect } from 'net';
import { ShortHeaderFramer } from '../net/shortHeaderFramer';
import {
  buildWebRequest,
  decodeNewUserResponse,
  decodeQueryMotdResponse,
  decodeQueryOrderResponse,
  decodeWebResponse,
  encodeAnnounceRequest,
  encodeBootPlayerFromOrderRequest,
  encodeChangeMotdRequest,
  encodeChangePasswordRequest,
  encodeCreateOrderRequest,
  encodeJoinOrderRequest,
  encodeLeaveOrderRequest,
  encodeLockAccountRequest,
  encodeLoginOnlyRequest,
  encodeNewUserRequest,
  encodeQueryOrderRequest,
  encodeResetGameTypeRequest,
  responseTypeFor,
} from '../protocol/webAdmin/packets';
import { WEB_SERVER_RESPONSE_PACKET_TYPE } from '../protocol/webAdmin/constants';
import { WebOperationCode, WebRequestType } from '../types';
import type { CommandSpec, RawPacket, WebdCliOptions } from '../types';

// webd_new.c's SECONDS_TO_WAIT_FOR_RESPONSE.
const RESPONSE_TIMEOUT_MS = 20_000;

/** webd_new.c's commands[] table. */
export const WEBD_COMMANDS: CommandSpec[] = [
  { short: 'qm', long: 'query_motd', type: WebRequestType.QueryMotd, argNames: [], encode: () => Buffer.alloc(0), describeResponse: (d) => `motd: ${decodeQueryMotdResponse(d)}` },
  {
    short: 'cm',
    long: 'change_motd',
    type: WebRequestType.ChangeMotd,
    argNames: ['motd'],
    // This port's own extension - optional,
    // defaults to off, so a bare `cm <motd>` still matches the original exactly. Pass any
    // value ("push", "1", ...) to also deliver it to everyone already in a room right now.
    optionalArgNames: ['push'],
    encode: ([motd, push]) => encodeChangeMotdRequest(motd ?? '', !!push),
  },
  {
    short: 'nu',
    long: 'new_user',
    type: WebRequestType.NewUser,
    argNames: ['login', 'password'],
    encode: ([login, password]) => encodeNewUserRequest({ login: login ?? '', password: password ?? '' }),
    describeResponse: (d) => `player_id: ${decodeNewUserResponse(d)}`,
  },
  {
    short: 'cp',
    long: 'change_password',
    type: WebRequestType.ChangePassword,
    argNames: ['login', 'new_password'],
    encode: ([login, newPassword]) => encodeChangePasswordRequest({ login: login ?? '', newPassword: newPassword ?? '' }),
  },
  {
    short: 'co',
    long: 'create_order',
    type: WebRequestType.CreateOrder,
    argNames: ['order_name', 'maintenance_password', 'member_password', 'url', 'contact_email', 'motto'],
    encode: ([name, maintenancePassword, memberPassword, url, contactEmail, motto]) =>
      encodeCreateOrderRequest({
        name: name ?? '',
        maintenancePassword: maintenancePassword ?? '',
        memberPassword: memberPassword ?? '',
        url: url ?? '',
        contactEmail: contactEmail ?? '',
        motto: motto ?? '',
      }),
  },
  {
    short: 'jo',
    long: 'join_order',
    type: WebRequestType.JoinOrder,
    argNames: ['order_name', 'member_password', 'login', 'password'],
    encode: ([orderName, memberPassword, login, password]) =>
      encodeJoinOrderRequest({ orderName: orderName ?? '', memberPassword: memberPassword ?? '', login: login ?? '', password: password ?? '' }),
  },
  {
    short: 'lo',
    long: 'leave_order',
    type: WebRequestType.LeaveOrder,
    argNames: ['login', 'password'],
    encode: ([login, password]) => encodeLeaveOrderRequest({ login: login ?? '', password: password ?? '' }),
  },
  {
    short: 'uo',
    long: 'update_order',
    type: WebRequestType.UpdateOrderInformation,
    argNames: ['order_name', 'maintenance_password', 'member_password', 'url', 'contact_email', 'motto'],
    encode: ([name, maintenancePassword, memberPassword, url, contactEmail, motto]) =>
      encodeCreateOrderRequest({
        name: name ?? '',
        maintenancePassword: maintenancePassword ?? '',
        memberPassword: memberPassword ?? '',
        url: url ?? '',
        contactEmail: contactEmail ?? '',
        motto: motto ?? '',
      }),
  },
  {
    short: 'qo',
    long: 'query_order',
    type: WebRequestType.QueryOrderInformation,
    argNames: ['order_name'],
    encode: ([orderName]) => encodeQueryOrderRequest(orderName ?? ''),
    describeResponse: (d) => {
      const r = decodeQueryOrderResponse(d);
      return `member_password: ${r.memberPassword}\nurl: ${r.url}\ncontact_email: ${r.contactEmail}\nmotto: ${r.motto}`;
    },
  },
  {
    short: 'bp',
    long: 'boot_player_from_order',
    type: WebRequestType.BootPlayerFromOrder,
    argNames: ['order_name', 'maintenance_password', 'login'],
    encode: ([orderName, maintenancePassword, login]) =>
      encodeBootPlayerFromOrderRequest({ orderName: orderName ?? '', maintenancePassword: maintenancePassword ?? '', login: login ?? '' }),
  },
  {
    short: 'la',
    long: 'lock_account',
    type: WebRequestType.LockAccount,
    argNames: ['ban_duration_seconds', 'login'],
    encode: ([banDuration, login]) => encodeLockAccountRequest({ banDurationSeconds: Number(banDuration ?? 0), login: login ?? '' }),
  },
  { short: 'ua', long: 'unlock_account', type: WebRequestType.UnlockAccount, argNames: ['login'], encode: ([login]) => encodeLoginOnlyRequest(login ?? '') },
  { short: 'ra', long: 'reset_account', type: WebRequestType.ResetAccount, argNames: ['login'], encode: ([login]) => encodeLoginOnlyRequest(login ?? '') },
  {
    short: 'rg',
    long: 'reset_game_type',
    type: WebRequestType.ResetGameType,
    // `orders` is the original's selector (webd_new's atoi(args[0])): nonzero = every order,
    // 0 = every player. Not an order id - see db/resetGameType.ts.
    argNames: ['orders', 'type'],
    encode: ([orders, type]) => encodeResetGameTypeRequest({ order: Number(orders ?? 0), gameType: Number(type ?? 0) }),
  },
  { short: 'ro', long: 'reset_order', type: WebRequestType.ResetOrder, argNames: ['order_name'], encode: ([orderName]) => encodeLoginOnlyRequest(orderName ?? '') },
  // This port's own addition - not one of the
  // original webd_new's 15 commands. Delivered at once to every player already in every
  // currently-connected room, unlike cm/change_motd above (which only affects future logins).
  { short: 'an', long: 'announce', type: WebRequestType.Announce, argNames: ['message'], encode: ([message]) => encodeAnnounceRequest(message ?? '') },
];

function usageLines(): string[] {
  return WEBD_COMMANDS.map((c, i) => {
    const optional = (c.optionalArgNames ?? []).map((a) => `[${a}]`);
    return `${i ? '      ' : 'usage:'} webadmin ${[c.short, ...c.argNames, ...optional].join(' ')} (${c.long} command)`;
  });
}

/** Runs one command (`argv` is what follows the program name) and resolves with the exit code. */
export function runWebdCommand(argv: string[], options: WebdCliOptions): Promise<number> {
  const { print } = options;
  const [name, ...args] = argv;
  if (name === undefined) {
    usageLines().forEach((line) => print(line));
    return Promise.resolve(1);
  }
  const command = WEBD_COMMANDS.find((c) => c.short === name || c.long === name);
  if (!command) {
    print(`error: ${name} is not a valid command`);
    return Promise.resolve(1);
  }
  const minArgs = command.argNames.length;
  const maxArgs = minArgs + (command.optionalArgNames?.length ?? 0);
  if (args.length < minArgs || args.length > maxArgs) {
    // The original's exact "takes N arguments" text for every fixed-arg command;
    // a range only for cm's optional push flag, which the original has no equivalent for.
    print(`error: command ${command.long} takes ${minArgs === maxArgs ? minArgs : `${minArgs} to ${maxArgs}`} arguments`);
    return Promise.resolve(1);
  }

  return new Promise((resolve) => {
    const socket = connect(options.port, options.host);
    const framer = new ShortHeaderFramer();
    let connected = false;
    let finished = false;
    let timer: ReturnType<typeof setTimeout> | undefined;

    const finish = (code: number, ...lines: string[]) => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      lines.forEach((line) => print(line));
      socket.destroy();
      resolve(code);
    };

    socket.once('connect', () => {
      connected = true;
      timer = setTimeout(() => finish(0, 'error: timed out while waiting for response from userd'), options.timeoutMs ?? RESPONSE_TIMEOUT_MS);
      socket.write(buildWebRequest(command.type, command.encode(args)));
    });
    socket.on('error', () => {
      if (!connected) finish(1, "error: can't connect to socket");
    });
    socket.on('close', () => finish(0, 'error: userd closed the connection without responding'));
    socket.on('data', (chunk: Buffer) => {
      let packets: RawPacket[];
      try {
        packets = framer.push(chunk);
      } catch {
        finish(0, 'error: received an unknown packet type');
        return;
      }
      const packet = packets[0];
      if (packet) finish(0, ...describeReply(command, packet));
    });
  });
}

/** handle_response's checks and output (webd_new.c:136-196). */
function describeReply(command: CommandSpec, packet: RawPacket): string[] {
  if (packet.type !== WEB_SERVER_RESPONSE_PACKET_TYPE) return ['error: received an unknown packet type'];
  const response = decodeWebResponse(packet.body);
  if (response.responseType !== responseTypeFor(command.type)) return ['error: received the wrong type of response'];
  if (response.operationCode !== WebOperationCode.Success) {
    // A command whose reply has its own payload (nu's player_id) has no reason to print.
    const reason = command.describeResponse ? '' : response.data.toString('latin1').replace(/\0+$/, '');
    return reason ? ['failure', reason] : ['failure'];
  }
  return command.describeResponse ? ['success', command.describeResponse(response.data)] : ['success'];
}
