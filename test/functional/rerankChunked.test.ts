/** DbContext.rerank: the chunked pass the timer and the admin's Rerank button share (performance-wins.md P11). */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { withUserd } from '../helpers/testHarness';
import { myth2 } from '../helpers/scores';

test('rerank() joins a pass already running, applies it once, and a pass stopped by stopRerank() applies nothing', async () => {
  await withUserd({}, async (userd) => {
    const player = userd.db.players.create('alice', 'pw');
    myth2(player).rankedScore.gamesPlayed = 5;
    myth2(player).rankedScore.points = 9;
    userd.db.players.update(player);

    const first = userd.db.rerank();
    const second = userd.db.rerank();
    assert.equal(first, second, 'one pass at a time');
    await first;
    const at = userd.db.lastRerankAt;
    assert.ok(at > 0);
    assert.equal(myth2(userd.db.players.findByLogin('alice')!).rankedScore.numericalRank, 1);

    userd.db.stopRerank();
    const lastAt = userd.db.lastRerankAt;
    await userd.db.rerank();
    assert.equal(userd.db.lastRerankAt, lastAt, 'a stopped pass applies nothing');
  });
});
