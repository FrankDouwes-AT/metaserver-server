/**
 * The game-search matcher (src/server/gameSearchMatch.ts) - game_search_new/games_list.c's
 * filter rules, plus this port's documented deviations.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { matchesGameSearchQuery } from '../../../src/server/gameSearchMatch';
import {
  GAME_OPTION_ALLOW_ALLIANCES,
  GAME_OPTION_ALLOW_MULTIPLAYER_TEAMS,
  GAME_OPTION_ALLOW_OVERHEAD_MAP,
  GAME_OPTION_ALLOW_UNIT_TRADING,
  GAME_OPTION_ALLOW_VETERANS,
  NETWORK_GAME_NAME_LENGTH,
} from '../../../src/protocol/constants';
import { GsTriState } from '../../../src/types';
import type { GameDescription, GsQueryData } from '../../../src/types';
import { anyGsQuery } from '../../helpers/gameSearchClient';

function game(overrides: Partial<GameDescription> = {}): GameDescription {
  return { gameType: 0, scoring: 2, optionFlags: 0, gameName: 'Friday Night Melee', mapName: 'The Barrier', ...overrides };
}

function matches(description: GameDescription, query: Partial<GsQueryData>, ranked = false): boolean {
  return matchesGameSearchQuery(description, ranked, anyGsQuery(query));
}

test('an all-DontCare query with no names or scoring matches every game, even one with an unparseable (empty) description', () => {
  assert.ok(matches(game(), {}));
  assert.ok(matches({ gameType: 0, scoring: 0, optionFlags: 0, gameName: '', mapName: '' }, {}));
});

test('game name and map name are case-insensitive substring filters', () => {
  assert.ok(matches(game(), { gameName: 'night' }));
  assert.ok(matches(game(), { gameName: 'FRIDAY NIGHT MELEE' }));
  assert.ok(!matches(game(), { gameName: 'saturday' }));
  assert.ok(matches(game(), { mapName: 'barr' }));
  assert.ok(!matches(game(), { mapName: 'shiver' }));
  assert.ok(matches(game(), { gameName: 'melee', mapName: 'barrier' }));
  assert.ok(!matches(game(), { gameName: 'melee', mapName: 'shiver' }));
});

test('a name filter never matches a game with no parsed name', () => {
  assert.ok(!matches(game({ gameName: '' }), { gameName: 'a' }));
});

test('the stored game name is truncated to NETWORK_GAME_NAME_LENGTH before matching, like the original\'s fixed buffer', () => {
  const longName = 'x'.repeat(NETWORK_GAME_NAME_LENGTH) + 'tail';
  assert.ok(matches(game({ gameName: longName }), { gameName: 'x'.repeat(NETWORK_GAME_NAME_LENGTH) }));
  assert.ok(!matches(game({ gameName: longName }), { gameName: 'tail' }));
});

test('gameScoring: NONE (-1) matches any scoring, anything else must equal parameters.scoring exactly', () => {
  assert.ok(matches(game({ scoring: 5 }), { gameScoring: -1 }));
  assert.ok(matches(game({ scoring: 5 }), { gameScoring: 5 }));
  assert.ok(!matches(game({ scoring: 5 }), { gameScoring: 0 }));
});

test('gameType is never filtered on, matching the original', () => {
  assert.ok(matches(game({ gameType: 3 }), { gameType: 9 }));
});

test('each option tri-state tests its own GAME_OPTION bit: Required needs it, Despised rejects it, DontCare ignores it', () => {
  const cases: [keyof GsQueryData, number][] = [
    ['unitTrading', GAME_OPTION_ALLOW_UNIT_TRADING],
    ['veterans', GAME_OPTION_ALLOW_VETERANS],
    ['teams', GAME_OPTION_ALLOW_MULTIPLAYER_TEAMS],
    ['alliances', GAME_OPTION_ALLOW_ALLIANCES],
    ['enemyVisibility', GAME_OPTION_ALLOW_OVERHEAD_MAP],
  ];
  for (const [field, bit] of cases) {
    const on = game({ optionFlags: bit });
    const off = game({ optionFlags: ~bit >>> 0 }); // every OTHER option on - proves only this bit is read
    assert.ok(matches(on, { [field]: GsTriState.Required }), `${field} required, on`);
    assert.ok(!matches(off, { [field]: GsTriState.Required }), `${field} required, off`);
    assert.ok(!matches(on, { [field]: GsTriState.Despised }), `${field} despised, on`);
    assert.ok(matches(off, { [field]: GsTriState.Despised }), `${field} despised, off`);
    assert.ok(matches(on, { [field]: GsTriState.DontCare }), `${field} dontcare, on`);
    assert.ok(matches(off, { [field]: GsTriState.DontCare }), `${field} dontcare, off`);
  }
});

test('an out-of-range tri-state value from a client behaves as DontCare (games_list.c only tests for required/despised)', () => {
  assert.ok(matches(game({ optionFlags: 0 }), { veterans: 7 as GsTriState }));
  assert.ok(matches(game({ optionFlags: GAME_OPTION_ALLOW_VETERANS }), { veterans: -1 as GsTriState }));
});

test('a zeroed client query means "every option required" (GsTriState.Required is 0), not "match anything"', () => {
  const zeroed = { veterans: 0, unitTrading: 0, teams: 0, alliances: 0, enemyVisibility: 0 } as Partial<GsQueryData>;
  assert.ok(!matches(game({ optionFlags: 0 }), zeroed));
  const allOn = GAME_OPTION_ALLOW_UNIT_TRADING | GAME_OPTION_ALLOW_VETERANS | GAME_OPTION_ALLOW_MULTIPLAYER_TEAMS | GAME_OPTION_ALLOW_ALLIANCES | GAME_OPTION_ALLOW_OVERHEAD_MAP;
  assert.ok(matches(game({ optionFlags: allOn }), zeroed));
});

test('ranked is a tri-state against the registering room\'s ranked flag', () => {
  assert.ok(matches(game(), { ranked: GsTriState.Required }, true));
  assert.ok(!matches(game(), { ranked: GsTriState.Required }, false));
  assert.ok(!matches(game(), { ranked: GsTriState.Despised }, true));
  assert.ok(matches(game(), { ranked: GsTriState.Despised }, false));
});

test('every filter must pass - one failing filter rejects the game', () => {
  const description = game({ scoring: 4, optionFlags: GAME_OPTION_ALLOW_ALLIANCES });
  assert.ok(matches(description, { gameName: 'melee', gameScoring: 4, alliances: GsTriState.Required }));
  assert.ok(!matches(description, { gameName: 'melee', gameScoring: 4, alliances: GsTriState.Despised }));
});
