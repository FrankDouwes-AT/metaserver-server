/** Parses the LOGINS_CLOSED / ALLOW_GUESTS environment variables into a LoginPolicy, and the
 * MINIMUM_VERSION_<GAME> ones into per-game seed values - see .env.example. Unset keeps the
 * defaults (DEFAULT_LOGIN_POLICY). */
import type { GameName, LoginPolicy, MinimumApplicationVersions } from '../types';
import { GAME_NAMES } from '../protocol/constants';

export function loginPolicyFromConfig(env: NodeJS.ProcessEnv): LoginPolicy {
  return {
    loginsClosed: env.LOGINS_CLOSED === 'true',
    allowGuests: env.ALLOW_GUESTS !== 'false',
  };
}

/** The MINIMUM_VERSION_MYTH1 / _MYTH2 / _MYTH3 variables that are set. Each must be a
 * non-negative integer. The old global MINIMUM_APPLICATION_VERSION is not read. */
export function minimumVersionsFromConfig(env: NodeJS.ProcessEnv): Partial<MinimumApplicationVersions> {
  const minimums: Partial<MinimumApplicationVersions> = {};
  for (const game of GAME_NAMES) {
    const raw = env[`MINIMUM_VERSION_${game}`];
    if (!raw) continue;
    const value = Number(raw);
    if (!Number.isInteger(value) || value < 0) throw new Error(`MINIMUM_VERSION_${game} must be a non-negative integer, got: ${raw}`);
    minimums[game as GameName] = value;
  }
  return minimums;
}
