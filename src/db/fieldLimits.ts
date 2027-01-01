/**
 * the original keeps every string in a fixed-width char array and fills it with
 * `strncpy(dst, src, MAX + 1); dst[MAX] = '\0'` (users_new/main.c:1071-1072, :1515-1640 and
 * every other web-admin handler), so anything longer than MAX is silently cut to its first
 * MAX characters - both what gets stored and the key a lookup uses.
 *
 * Wire strings are decoded one character per byte (protocol/binary.ts), so slicing by
 * characters here is the same as the original's byte count.
 */

import {
  MAXIMUM_EMAIL_LENGTH,
  MAXIMUM_LOGIN_LENGTH,
  MAXIMUM_ORDER_CONTACT_EMAIL_LENGTH,
  MAXIMUM_ORDER_MOTTO_LENGTH,
  MAXIMUM_ORDER_NAME_LENGTH,
  MAXIMUM_ORDER_URL_LENGTH,
  MAXIMUM_PASSWORD_LENGTH,
} from './constants';

export function truncateField(value: string, maximumLength: number): string {
  return value.length > maximumLength ? value.slice(0, maximumLength) : value;
}

export const truncateLogin = (login: string): string => truncateField(login, MAXIMUM_LOGIN_LENGTH);
export const truncatePassword = (password: string): string => truncateField(password, MAXIMUM_PASSWORD_LENGTH);
export const truncateOrderName = (name: string): string => truncateField(name, MAXIMUM_ORDER_NAME_LENGTH);
export const truncateOrderUrl = (url: string): string => truncateField(url, MAXIMUM_ORDER_URL_LENGTH);
export const truncateOrderContactEmail = (email: string): string => truncateField(email, MAXIMUM_ORDER_CONTACT_EMAIL_LENGTH);
/** An email address as the sign-up forms take it: one `@`, a dotted domain, no spaces, at most MAXIMUM_EMAIL_LENGTH. Not a
 * proof the mailbox exists (only a delivered reset link is), just enough to catch a typo. */
export const isValidEmail = (email: string): boolean => email.length <= MAXIMUM_EMAIL_LENGTH && /^[^\s@]+@[^\s@.]+(\.[^\s@.]+)+$/.test(email);
/** An order's colour as lowercase `#rrggbb`; anything else (an empty form field, a bad value) is no colour, ''. */
export const normalizeOrderColor = (color: string): string => (/^#[0-9a-f]{6}$/i.test(color.trim()) ? color.trim().toLowerCase() : '');
export const truncateOrderMotto = (motto: string): string => truncateField(motto, MAXIMUM_ORDER_MOTTO_LENGTH);
