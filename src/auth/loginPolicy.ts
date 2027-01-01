/** Parses the LOGINS_CLOSED / ALLOW_GUESTS environment variables into a LoginPolicy, and the
 * MINIMUM_VERSION_<GAME> ones into per-game seed values - see .env.example. Unset keeps the
 * defaults (DEFAULT_LOGIN_POLICY). */
import type { GameName, LoginPolicy, MinimumApplicationVersions } from '../types';
import { GAME_NAMES } from '../protocol/constants';

export function loginPolicyFromConfig(env: NodeJS.ProcessEnv): LoginPolicy {
  return {
    loginsClosed: env.LOGINS_CLOSED === 'true',
    allowGuests: env.ALLOW_GUESTS !== 'false',
    disabledGames: disabledGamesFromConfig(env.DISABLED_GAMES),
  };
}

/** DISABLED_GAMES: a comma- or space-separated list of MYTH1, MYTH2, MYTH3 (case ignored). Unset = every game is open. */
export function disabledGamesFromConfig(raw: string | undefined): GameName[] {
  const names = (raw ?? '').split(/[\s,]+/).filter(Boolean).map((name) => name.toUpperCase());
  const unknown = names.filter((name) => !(GAME_NAMES as readonly string[]).includes(name));
  if (unknown.length) throw new Error(`DISABLED_GAMES must list ${GAME_NAMES.join(', ')}, got: ${unknown.join(', ')}`);
  return GAME_NAMES.filter((game) => names.includes(game));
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
