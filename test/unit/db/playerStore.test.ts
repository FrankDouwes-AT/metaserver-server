/**
 * Ported semantics from users_new/users.c - sequential never-reused ids, case-insensitive
 * login lookup, SQLite persistence instead of the original's flat file - see
 *
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { openDatabase } from '../../../src/db/database';
import { createScoreDatum } from '../../../src/db/factories';
import { PlayerStore } from '../../../src/db/playerStore';
import { roomListPlayerOf } from '../../../src/rooms/availability';
import { ensureScoreSet, gamesWithScores, scoreSetFor } from '../../../src/db/scoreSets';
import type { GameName } from '../../../src/types';
import { TEST_PASSWORD_KEY } from '../../helpers/passwordKey';

/** In-memory database, fast and needs no cleanup - used for every test except the one that
 * specifically verifies on-disk durability. Goes through the real schema (openDatabase)
 * rather than hand-rolling a subset, since the real schema now spans several tables. */
function memoryDb(): DatabaseSync {
  return openDatabase(':memory:');
}

function tempDbFile(): { file: string; cleanup: () => void } {
  const dir = mkdtempSync(join(tmpdir(), 'metaserver-playerstore-'));
  return { file: join(dir, 'metaserver.db'), cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

test('create: assigns sequential ids starting at 1', () => {
  const store = new PlayerStore(memoryDb(), TEST_PASSWORD_KEY);
  const alice = store.create('alice', 'pw1');
  const bob = store.create('bob', 'pw2');
  assert.equal(alice.playerId, 1);
  assert.equal(bob.playerId, 2);
});

test('create: rejects a duplicate login', () => {
  const store = new PlayerStore(memoryDb(), TEST_PASSWORD_KEY);
  store.create('alice', 'pw1');
  assert.throws(() => store.create('alice', 'other'));
});

test('findByLogin: case-insensitive, matching the original\'s strlwr()-before-insert', () => {
  const store = new PlayerStore(memoryDb(), TEST_PASSWORD_KEY);
  store.create('Alice', 'pw1');
  assert.ok(store.findByLogin('alice'));
  assert.ok(store.findByLogin('ALICE'));
  assert.ok(store.findByLogin('AlIcE'));
  assert.equal(store.findByLogin('bob'), undefined);
});

test('update: persists changes and survives a reload from disk', () => {
  const { file, cleanup } = tempDbFile();
  try {
    const store = new PlayerStore(openDatabase(file), TEST_PASSWORD_KEY);
    const alice = store.create('alice', 'pw1');
    alice.isAdmin = true;
    alice.city = 'Chicago';
    alice.state = 'IL';
    alice.country = 'USA';
    alice.quote = 'updated';
    store.update(alice);

    // A fresh connection to the same file, not the same store instance - proves the data
    // actually made it to disk rather than just living in an in-memory cache.
    const reloaded = new PlayerStore(openDatabase(file), TEST_PASSWORD_KEY);
    const reloadedAlice = reloaded.findByLogin('alice')!;
    assert.equal(reloadedAlice.isAdmin, true);
    assert.equal(reloadedAlice.city, 'Chicago');
    assert.equal(reloadedAlice.state, 'IL');
    assert.equal(reloadedAlice.country, 'USA');
    assert.equal(reloadedAlice.quote, 'updated');
  } finally {
    cleanup();
  }
});

test('reload: id assignment continues after the highest id on disk, never reusing one', () => {
  const { file, cleanup } = tempDbFile();
  try {
    const store = new PlayerStore(openDatabase(file), TEST_PASSWORD_KEY);
    store.create('alice', 'pw1');
    store.create('bob', 'pw2');

    const reloaded = new PlayerStore(openDatabase(file), TEST_PASSWORD_KEY);
    const carol = reloaded.create('carol', 'pw3');
    assert.equal(carol.playerId, 3);
  } finally {
    cleanup();
  }
});

test('membersOfOrder: derived from orderIndex, not a separately stored list', () => {
  const store = new PlayerStore(memoryDb(), TEST_PASSWORD_KEY);
  const alice = store.create('alice', 'pw1');
  const bob = store.create('bob', 'pw2');
  store.create('carol', 'pw3'); // not in the order

  alice.orderIndex = 7;
  bob.orderIndex = 7;
  store.update(alice);
  store.update(bob);

  const members = store.membersOfOrder(7).map((p) => p.login).sort();
  assert.deepEqual(members, ['alice', 'bob']);
});

test('a freshly created player has no score set (one is made at their first login of a game) and an empty buddy list', () => {
  const store = new PlayerStore(memoryDb(), TEST_PASSWORD_KEY);
  const alice = store.create('alice', 'pw1');
  assert.deepEqual(alice.buddies, []);
  assert.deepEqual(alice.scores, {});
  assert.deepEqual(gamesWithScores(alice), []);
  const set = scoreSetFor(alice, 'MYTH2'); // reading a missing set gives a zeroed throwaway
  assert.equal(set.rankedScore.gamesPlayed, 0);
  assert.equal(set.rankedScore.points, 0);
  assert.equal(set.rankedScoresByGameType.length, 16); // MAXIMUM_NUMBER_OF_GAME_TYPES
  assert.deepEqual(alice.scores, {}); // ... which is never stored
  assert.equal(alice.isBanned, false);
});

test('score sets round-trip per game: two sets of one player stay apart, a game without one stays missing', () => {
  const store = new PlayerStore(memoryDb(), TEST_PASSWORD_KEY);
  const alice = store.create('alice', 'pw1');
  const myth1 = ensureScoreSet(alice, 'MYTH1', 1);
  const myth2 = ensureScoreSet(alice, 'MYTH2', 1);
  myth1.rankedScore.points = 11;
  myth1.unrankedScore.wins = 2;
  myth1.tournamentScore.points = 41;
  myth2.tournamentScore.wins = 6;
  myth1.rankedScoresByGameType[4]!.gamesPlayed = 3;
  myth2.rankedScore.points = 222;
  myth2.rankedScore.unitsKilled = 31;
  myth2.rankedScoresByGameType[15]!.unitsLost = 8;
  myth1.unrankedScore.unitsLost = 5;
  myth2.rankedScoresByGameType[15]!.points = 7;
  store.update(alice);

  const reloaded = store.findById(alice.playerId)!;
  assert.deepEqual(gamesWithScores(reloaded), ['MYTH1', 'MYTH2']);
  assert.equal(reloaded.scores.MYTH1!.rankedScore.points, 11);
  assert.equal(reloaded.scores.MYTH1!.unrankedScore.wins, 2);
  assert.equal(reloaded.scores.MYTH1!.tournamentScore.points, 41);
  assert.equal(reloaded.scores.MYTH2!.tournamentScore.wins, 6);
  assert.equal(reloaded.scores.MYTH1!.tournamentScore.wins, 0, 'the tournament bucket is its own');
  assert.equal(reloaded.scores.MYTH1!.rankedScoresByGameType[4]!.gamesPlayed, 3);
  assert.equal(reloaded.scores.MYTH1!.rankedScoresByGameType[15]!.points, 0);
  assert.equal(reloaded.scores.MYTH2!.rankedScore.points, 222);
  assert.equal(reloaded.scores.MYTH2!.rankedScore.unitsKilled, 31);
  assert.equal(reloaded.scores.MYTH2!.rankedScoresByGameType[15]!.unitsLost, 8);
  assert.equal(reloaded.scores.MYTH1!.unrankedScore.unitsLost, 5);
  assert.equal(reloaded.scores.MYTH2!.rankedScoresByGameType[15]!.points, 7);
  assert.equal(reloaded.scores.MYTH2!.unrankedScore.wins, 0);
  assert.equal(reloaded.scores.MYTH3, undefined);
  assert.deepEqual(reloaded.scores, alice.scores);
});

test('countWithScores: how many players have a set for each game', () => {
  const store = new PlayerStore(memoryDb(), TEST_PASSWORD_KEY);
  const alice = store.create('alice', 'pw');
  const bob = store.create('bob', 'pw');
  store.create('carol', 'pw');
  ensureScoreSet(alice, 'MYTH1', 1);
  ensureScoreSet(alice, 'MYTH2', 1);
  ensureScoreSet(bob, 'MYTH2', 2);
  store.update(alice);
  store.update(bob);
  assert.equal(store.countWithScores('MYTH1'), 1);
  assert.equal(store.countWithScores('MYTH2'), 2);
  assert.equal(store.countWithScores('MYTH3'), 0);
});

test('rankingEntries: the ranked total lists every account, one without a set as unranked zeros; the other buckets only who played', () => {
  const store = new PlayerStore(memoryDb(), TEST_PASSWORD_KEY);
  const played = store.create('alice', 'pw');
  const never = store.create('gizmo', 'pw');
  const set = ensureScoreSet(played, 'MYTH2', 1);
  Object.assign(set.rankedScore, { gamesPlayed: 2, wins: 2, points: 40, rank: 3 });
  set.rankedScoresByGameType[0]!.gamesPlayed = 2;
  store.update(played);

  const total = store.rankingEntries('MYTH2', -1);
  assert.deepEqual(total.map((e) => e.id).sort(), [played.playerId, never.playerId]);
  const alice = total.find((e) => e.id === played.playerId)!;
  assert.deepEqual([alice.score.points, alice.score.gamesPlayed, alice.score.numericalRank, alice.caste], [40, 2, 1, 3]);
  const gizmo = total.find((e) => e.id === never.playerId)!;
  assert.equal(gizmo.name, 'gizmo');
  assert.equal(gizmo.caste, 0);
  assert.deepEqual(gizmo.score, createScoreDatum());

  assert.deepEqual(store.rankingEntries('MYTH2', 0).map((e) => e.id), [played.playerId]);
  assert.deepEqual(gamesWithScores(store.findById(never.playerId)!), [], 'listing an account gives it no set');
});

test('updateRanks: writes only rank, numerical rank and highest rank, so a score changed meanwhile survives', () => {
  const store = new PlayerStore(memoryDb(), TEST_PASSWORD_KEY);
  const alice = store.create('alice', 'pw');
  ensureScoreSet(alice, 'MYTH2', 1).rankedScore.points = 5;
  store.update(alice);

  const [stale] = store.allScoreSets(); // what a rerank pass read: score sets only
  assert.equal(stale!.id, alice.playerId);
  const live = store.findById(alice.playerId)!;
  live.scores.MYTH2!.rankedScore.points = 90; // a game scored during the pass
  store.update(live);

  stale!.scores.MYTH2!.rankedScore.rank = 12;
  stale!.scores.MYTH2!.rankedScore.numericalRank = 3;
  stale!.scores.MYTH2!.rankedScoresByGameType[2]!.numericalRank = 4;
  store.updateRanks([stale!]);

  const after = store.findById(alice.playerId)!.scores.MYTH2!;
  assert.equal(after.rankedScore.points, 90);
  assert.equal(after.rankedScore.rank, 12);
  assert.equal(after.rankedScore.numericalRank, 3);
  assert.equal(after.rankedScoresByGameType[2]!.numericalRank, 4);
});

test('count: reflects the number of players created', () => {
  const store = new PlayerStore(memoryDb(), TEST_PASSWORD_KEY);
  assert.equal(store.count(), 0);
  store.create('alice', 'pw1');
  store.create('bob', 'pw2');
  assert.equal(store.count(), 2);
});

test('update: buddies/lastOpponents/game-type scores survive a reload from disk', () => {
  const { file, cleanup } = tempDbFile();
  try {
    const store = new PlayerStore(openDatabase(file), TEST_PASSWORD_KEY);
    const alice = store.create('alice', 'pw1');
    const bob = store.create('bob', 'pw2');
    const carol = store.create('carol', 'pw3');

    alice.buddies.push({ playerId: bob.playerId, status: 2 }, { playerId: carol.playerId, status: 1 });
    alice.lastOpponents[0] = bob.playerId;
    const set = ensureScoreSet(alice, 'MYTH2', 1);
    set.rankedScoresByGameType[3]!.gamesPlayed = 5;
    set.rankedScoresByGameType[3]!.points = 12;
    store.update(alice);

    const reloaded = new PlayerStore(openDatabase(file), TEST_PASSWORD_KEY);
    const reloadedAlice = reloaded.findByLogin('alice')!;

    assert.deepEqual(reloadedAlice.buddies, [
      { playerId: bob.playerId, status: 2 },
      { playerId: carol.playerId, status: 1 },
    ]);
    assert.equal(reloadedAlice.lastOpponents[0], bob.playerId);
    assert.equal(reloadedAlice.lastOpponents[1], 0); // untouched slots stay zeroed

    const reloadedSet = reloadedAlice.scores.MYTH2!;
    assert.equal(reloadedSet.rankedScoresByGameType[3]!.gamesPlayed, 5);
    assert.equal(reloadedSet.rankedScoresByGameType[3]!.points, 12);
    // untouched game types still read back as defaults, not missing/undefined.
    assert.equal(reloadedSet.rankedScoresByGameType[0]!.gamesPlayed, 0);
    assert.equal(reloadedSet.rankedScoresByGameType.length, 16);

    // removing a buddy and updating again actually removes its row (delete+reinsert, not
    // append-only).
    reloadedAlice.buddies = reloadedAlice.buddies.filter((b) => b.playerId !== bob.playerId);
    reloaded.update(reloadedAlice);
    const afterRemoval = new PlayerStore(openDatabase(file), TEST_PASSWORD_KEY).findByLogin('alice')!;
    assert.deepEqual(afterRemoval.buddies, [{ playerId: carol.playerId, status: 1 }]);
  } finally {
    cleanup();
  }
});

test('a new set starts every bucket at numerical rank (players with the game) + 1, not 0 (handle_new_user_packet, users_new/main.c:1533-1537; D6)', () => {
  const store = new PlayerStore(memoryDb(), TEST_PASSWORD_KEY);
  const buckets = (login: string, game: GameName) => {
    const set = store.findByLogin(login)!.scores[game]!;
    return [set.unrankedScore, set.rankedScore, ...set.rankedScoresByGameType].map((s) => s.numericalRank);
  };
  const login = (name: string, game: GameName): void => {
    const player = store.findByLogin(name) ?? store.create(name, 'pw');
    ensureScoreSet(player, game, store.countWithScores(game) + 1);
    store.update(player);
  };
  login('alice', 'MYTH2');
  login('bob', 'MYTH2');
  login('bob', 'MYTH1'); // the first one in Myth I, whatever Myth II holds
  assert.ok(buckets('alice', 'MYTH2').every((n) => n === 1));
  assert.ok(buckets('bob', 'MYTH2').every((n) => n === 2));
  assert.ok(buckets('bob', 'MYTH1').every((n) => n === 1));
  // Only the position is seeded; caste stays at the zeroed default, as in the original.
  assert.equal(store.findByLogin('bob')!.scores.MYTH2!.rankedScore.rank, 0);
  // A second login of the same game keeps the set as it is.
  login('alice', 'MYTH2');
  assert.ok(buckets('alice', 'MYTH2').every((n) => n === 1));
});

test('update: rgb_color flags persist with the colors', () => {
  const store = new PlayerStore(memoryDb(), TEST_PASSWORD_KEY);
  const alice = store.create('alice', 'pw');
  alice.primaryColor = { red: 1, green: 2, blue: 3, flags: 0xabcd };
  alice.secondaryColor = { red: 4, green: 5, blue: 6, flags: 0xffff };
  store.update(alice);
  const reloaded = store.findById(alice.playerId)!;
  assert.deepEqual(reloaded.primaryColor, alice.primaryColor);
  assert.deepEqual(reloaded.secondaryColor, alice.secondaryColor);
});


test('idsInRoom: the ids whose last room is the given one, in id order', () => {
  const store = new PlayerStore(memoryDb(), TEST_PASSWORD_KEY);
  const [a, b, c] = ['a', 'b', 'c'].map((login) => store.create(login, 'pw'));
  for (const [player, roomId] of [[c!, 7], [a!, 7], [b!, 3]] as const) {
    player.roomId = roomId;
    store.update(player);
  }
  assert.deepEqual(store.idsInRoom(7), [a!.playerId, c!.playerId]);
  assert.deepEqual(store.idsInRoom(3), [b!.playerId]);
  assert.deepEqual(store.idsInRoom(99), []);
});

test('the order-member and room lookups use their indexes, not a scan of players (performance-wins.md P7c)', () => {
  const db = memoryDb();
  const plan = (sql: string): string => (db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(1) as { detail: string }[]).map((r) => r.detail).join('; ');
  assert.match(plan('SELECT * FROM players WHERE order_index = ?'), /USING INDEX players_order_index/);
  assert.match(plan('SELECT id FROM players WHERE room_id = ? ORDER BY id'), /USING (COVERING )?INDEX players_room_id/);
});

test('roomListPlayer: what the room list needs, read lean, equal to roomListPlayerOf the whole record', () => {
  const store = new PlayerStore(memoryDb(), TEST_PASSWORD_KEY);
  const plain = store.create('plain', 'pw');
  const staff = store.create('staff', 'pw');
  staff.isAdmin = true;
  staff.isBungieEmployee = true;
  staff.roomId = 7;
  ensureScoreSet(staff, 'MYTH1', 1).rankedScore.rank = 9;
  ensureScoreSet(staff, 'MYTH3', 1).rankedScore.rank = 4;
  store.update(staff);
  for (const player of [plain, staff]) assert.deepEqual(store.roomListPlayer(player.playerId), roomListPlayerOf(store.findById(player.playerId)!));
  assert.deepEqual(store.roomListPlayer(staff.playerId)!.rankedCastes, { MYTH1: 9, MYTH3: 4 });
  assert.equal(store.roomListPlayer(9999), undefined);
});

test('badge: what a name cell shows, read lean, equal to the same fields of the whole record', () => {
  const store = new PlayerStore(memoryDb(), TEST_PASSWORD_KEY);
  const plain = store.create('plain', 'pw');
  const styled = store.create('styled', 'pw');
  styled.name = 'Styled One';
  styled.isAdmin = true;
  styled.iconIndex = 12;
  styled.primaryColor = { red: 200, green: 10, blue: 30, flags: 1 };
  styled.secondaryColor = { red: 5, green: 250, blue: 6, flags: 0 };
  ensureScoreSet(styled, 'MYTH2', 1).rankedScore.rank = 7;
  store.update(styled);
  for (const player of [plain, styled]) {
    const record = store.findById(player.playerId)!;
    const badge = store.badge(player.playerId)!;
    assert.deepEqual(
      { login: badge.login, name: badge.name, iconIndex: badge.iconIndex, primaryColor: badge.primaryColor, secondaryColor: badge.secondaryColor, isAdmin: badge.isAdmin },
      { login: record.login, name: record.name, iconIndex: record.iconIndex, primaryColor: record.primaryColor, secondaryColor: record.secondaryColor, isAdmin: record.isAdmin },
    );
    for (const game of ['MYTH1', 'MYTH2', 'MYTH3'] as const) assert.equal(badge.rankedCastes[game], record.scores[game]?.rankedScore.rank);
  }
  assert.deepEqual(store.badge(styled.playerId)!.rankedCastes, { MYTH2: 7 });
  assert.equal(store.badge(9999), undefined);
});

test('adminListPage pages by id, searches login and name with LIKE wildcards escaped, and reads the picked game\'s W/L and rank', () => {
  const db = memoryDb();
  const players = new PlayerStore(db, TEST_PASSWORD_KEY);
  for (const login of ['alice', 'bob', 'a_ce', 'carol', 'dave']) players.create(login, 'pw');
  const bob = players.findByLogin('bob')!;
  bob.name = '100% Bob';
  const set = ensureScoreSet(bob, 'MYTH2', 5);
  Object.assign(set.rankedScore, { wins: 4, losses: 2, numericalRank: 3, rank: 5 });
  Object.assign(set.unrankedScore, { wins: 1, losses: 7 });
  players.update(bob);

  const first = players.adminListPage({ game: 'MYTH2', search: '', page: 1, pageSize: 2 });
  assert.deepEqual(first.rows.map((r) => r.login), ['alice', 'bob']);
  assert.deepEqual([first.total, first.page, first.pages], [5, 1, 3]);
  const row = first.rows[1]!;
  assert.deepEqual([row.rankedWins, row.rankedLosses, row.unrankedWins, row.unrankedLosses, row.numericalRank, row.caste, row.hasSet, row.games], [4, 2, 1, 7, 3, 5, true, ['MYTH2']]);
  assert.deepEqual([first.rows[0]!.hasSet, first.rows[0]!.caste, first.rows[0]!.games], [false, undefined, []]);
  assert.equal(players.adminListPage({ game: 'MYTH1', search: '', page: 1, pageSize: 2 }).rows[1]!.hasSet, false);

  assert.deepEqual(players.adminListPage({ game: 'MYTH2', search: '', page: 3, pageSize: 2 }).rows.map((r) => r.login), ['dave']);
  assert.equal(players.adminListPage({ game: 'MYTH2', search: '', page: 99, pageSize: 2 }).page, 3, 'a page past the end is clamped');
  assert.deepEqual(players.adminListPage({ game: 'MYTH2', search: 'a_c', page: 1, pageSize: 10 }).rows.map((r) => r.login), ['a_ce'], '_ is literal, not "any character"');
  assert.deepEqual(players.adminListPage({ game: 'MYTH2', search: '100%', page: 1, pageSize: 10 }).rows.map((r) => r.login), ['bob'], 'searches the name; % is literal');
  assert.deepEqual(players.adminListPage({ game: 'MYTH2', search: 'CAR', page: 1, pageSize: 10 }).total, 1);
  db.close();
});

test('memberBadges: an order\'s members by login, read lean, equal to the same fields of the whole records, excluding other orders (performance-wins.md C7)', () => {
  const db = memoryDb();
  const players = new PlayerStore(db, TEST_PASSWORD_KEY);
  for (const [login, order] of [['zed', 4], ['amy', 4], ['out', 5], ['solo', 0]] as const) {
    const player = players.create(login, 'pw');
    player.orderIndex = order;
    player.iconIndex = 3;
    if (login === 'amy') ensureScoreSet(player, 'MYTH2', 1).rankedScore.rank = 6;
    players.update(player);
  }
  const badges = players.memberBadges(4);
  assert.deepEqual(badges.map((b) => b.login), ['amy', 'zed']);
  assert.deepEqual(badges, ['amy', 'zed'].map((login) => players.badge(players.findByLogin(login)!.playerId)));
  assert.deepEqual(badges[0]!.rankedCastes, { MYTH2: 6 });
  assert.deepEqual(players.memberBadges(9), []);
  db.close();
});
