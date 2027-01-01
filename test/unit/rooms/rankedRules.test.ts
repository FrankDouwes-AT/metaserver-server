import { test } from 'node:test';
import assert from 'node:assert/strict';
import { rankedRuleBreak } from '../../../src/rooms/rankedRules';
import { decodeCreateGameData, decodeGameTimeLimit, encodeGameDescription } from '../../../src/protocol/roomProtocol';
import { RANKED_FORBIDDEN_OPTION_FLAGS, RANKED_MINIMUM_TIME_LIMIT } from '../../../src/protocol/constants';
import * as captured from '../../helpers/realClientGame';

const blob = (optionFlags: number, timeLimit: number): Buffer =>
  encodeGameDescription({ gameType: 0, scoring: 2, optionFlags, gameName: 'g', mapName: 'm' }, timeLimit);

test('decodeGameTimeLimit reads parameters.time_limit, above the int16 and uint16 ranges too; a blob without the header has none', () => {
  for (const ticks of [0, 1800, 32768, 108000, 0x7fffffff]) assert.equal(decodeGameTimeLimit(blob(0, ticks)), ticks);
  assert.equal(decodeGameTimeLimit(Buffer.alloc(0)), undefined);
  assert.equal(decodeGameTimeLimit(Buffer.alloc(568)), undefined, 'the header alone, without the names, is too short');
  // The real 1.8.5 client's description: the same 3600 ticks its standings reported.
  assert.equal(decodeGameTimeLimit(decodeCreateGameData(Buffer.from(captured.hostCreateGame, 'hex')).gameData), 3600);
});

test('rankedRuleBreak: at least RANKED_MINIMUM_TIME_LIMIT ticks and neither forbidden option bit, else a reason', () => {
  assert.equal(rankedRuleBreak(blob(0, RANKED_MINIMUM_TIME_LIMIT)), undefined);
  assert.equal(rankedRuleBreak(blob(0x200c4024, 108000)), undefined, "the real client's own flags pass");
  assert.match(rankedRuleBreak(blob(0, RANKED_MINIMUM_TIME_LIMIT - 1))!, /time limit 10799 ticks \(minimum 10800\)/);
  assert.match(rankedRuleBreak(blob(0, -1))!, /time limit -1/);
  assert.match(rankedRuleBreak(blob(0x80, 108000))!, /option flags 0x80 set/);
  assert.match(rankedRuleBreak(blob(0x100000 | 0x24, 108000))!, /option flags 0x100000 set/);
  assert.match(rankedRuleBreak(blob(RANKED_FORBIDDEN_OPTION_FLAGS, 108000))!, /0x100080/);
  assert.match(rankedRuleBreak(Buffer.alloc(0))!, /no game description/);
  assert.match(rankedRuleBreak(decodeCreateGameData(Buffer.from(captured.hostCreateGame, 'hex')).gameData)!, /time limit 3600/);
});
