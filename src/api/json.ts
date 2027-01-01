/** What the API sends of the server's records: never a password, dates as unix seconds. */

import type { OrderRecord, PlayerRecord } from '../types';

export function playerJson(player: PlayerRecord, online: boolean): Omit<PlayerRecord, 'password'> & { online: boolean } {
  const { password: _password, ...rest } = player;
  return { ...rest, online };
}

/** An order without its passwords, or with them when the caller asked (`?passwords=1`): the admin pages show them and the
 * site checks what a visitor types against them. */
export function orderJson(order: OrderRecord, withPasswords = false): Omit<OrderRecord, 'maintenancePassword' | 'memberPassword'> & { hasMemberPassword: boolean; maintenancePassword?: string; memberPassword?: string } {
  const { maintenancePassword, memberPassword, ...rest } = order;
  return withPasswords ? { ...rest, hasMemberPassword: memberPassword !== '', maintenancePassword, memberPassword } : { ...rest, hasMemberPassword: memberPassword !== '' };
}
