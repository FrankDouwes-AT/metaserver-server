/**
 * Dev/demo seed script - flushes the database file (deletes it outright, so DbContext
 * recreates it from scratch, including reseeding `rooms` from DEFAULT_ROOMS
 * ) and fills it with 116 players (16 specialists + 100 bulk players) and 8 orders so the ranking system, the webadmin
 * UI, and the client's Stats screen all have something realistic to look at instead of an
 * empty roster. Safe to re-run any time - every run starts from a genuinely empty database,
 * not on top of whatever was there before.
 *
 * What it seeds, per player:
 *  - password "123456" for all of them (a memorable shared password for manually logging in and
 *  poking around, not meant for anything but local dev).
 *  - a distinct "specialty" game type (player index i <-> game type i, since there are
 *  MAXIMUM_NUMBER_OF_GAME_TYPES(16) game types and 16 players) where that player's score is
 *  high enough to be the undisputed #1 after recomputeRankings - every other player's
 *  entry for that same game type is capped low enough (see fillGameTypeScores's doc
 *  comment) to never catch up, regardless of RNG.
 *  - the 16 specialists are the players described below; the 100 bulk players after them (BULK_PLAYER_COUNT) get a
 *  mid-table favorite game type of 10-25 games (never enough to beat a specialist), a Myth II set (90%) and sometimes
 *  a Myth I (35%) or Myth III (20%) one, and everything else below (appearance, profile, team name, buddies,
 *  order, score history).
 *  - a Myth II score set for most of them (some also have a Myth I or Myth III one, SEED_GAME_PLAYERS), each with a
 *  realistic, independently-randomized overall rankedScore (and a smaller unrankedScore)
 *  with enough games played to count as "active" for caste purposes, so all 16 end up with
 *  a real (non-Dagger-by-default) caste and a full 1-16 numericalRank spread on the overall
 *  leaderboard, not just their one specialty game type.
 *  - at least 3 mutual (Active-status) buddies, via a fixed ring topology (each player is
 *  buddies with the next 3 players and is added back by the previous 3), which in practice
 *  gives everyone 6.
 *  - a random icon (0-62, matching assets/player-icons/icon/icon_N.webp) and random
 *  primary/secondary colors, so the roster doesn't look like 16 identical default
 *  avatars in the client's player list/room roster.
 *  - a distinct Myth-flavored team name (PlayerRecord.teamName), dealt from a shuffled list.
 *
 * It also creates 8 orders (maintenance and member password both "123456") and deals all
 * but the last 3 players into them round-robin, leaving those 3 without an
 * order, so the webadmin order pages and the client's order roster/Stats data have both
 * members and unaffiliated players to show. Each order's ranked/unranked/per-game-type
 * scores are the sum of its members' (see fillOrderScores), so recomputeRankings gives
 * the 4 orders a real leaderboard too instead of 4 zeroed, tied records. Each order's founder is a random member.
 *
 * It also adds a ranked and an unranked Myth II room on top of the twelve rooms DEFAULT_ROOMS
 * already seeds (see db/roomsStore.ts), so the room list looks like a real Myth II lobby
 * LiveRoomManager starts all of them, old and new, the next time userd runs.
 *
 *
 * Score history: HISTORY_DAYS of backdated revisions and daily rank
 * snapshots for every set, each ending exactly at the seeded scores, so the charts have something to draw. Revisions
 * are marked as games (with no stored game behind them: the seed stores no games) and one player gets an admin reset
 * part-way. The snapshot day is set to today, so the server's startup rerank doesn't take another one.
 *
 * Usage: npm run db:seed
 */

import { join } from 'path';
import { rmSync } from 'fs';
import type { DatabaseSync } from 'node:sqlite';
import { DbContext } from '../src/server/DbContext';
import { loadPasswordKey } from '../src/auth/passwordKey';
import { PASSWORD_ENCRYPTION_ENABLED } from '../src/auth/constants';
import { recomputeRankings } from '../src/db/rankingRecompute';
import { MAXIMUM_NUMBER_OF_GAME_TYPES } from '../src/db/constants';
import { ensureScoreSet, gamesWithScores, scoreSetFor } from '../src/db/scoreSets';
import { computeCasteRanks } from '../src/db/ranking';
import { RANKED_BUCKET } from '../src/db/scoreSetRows';
import { GAME_NAMES } from '../src/protocol/constants';
import { parseApplicationFlags } from '../src/rooms/roomsList';
import { ladderBucket, ladderOf } from '../src/db/gameEvaluator';
import { BuddyStatus, Caste, GameClassification, ScoredGameDiscardReason, ScoredGameOutcome } from '../src/types';
import type { GameName, GameStandings, ScoredGameResult, OrderRecord, PlayerRecord, RgbColor, RoomListEntry, ScoreDatum, ScoreRevisionPoint, ScoreSet, ScoreSets } from '../src/types';
import { repoPath } from '../src/paths';

const SPECIALIST_COUNT = MAXIMUM_NUMBER_OF_GAME_TYPES; // one specialist per game type
const BULK_PLAYER_COUNT = 100; // the rest of the roster: mid-table players that never beat a specialist at their own game type
const PLAYER_COUNT = SPECIALIST_COUNT + BULK_PLAYER_COUNT;
const SEED_PASSWORD = '123456';
const LOCATIONS: { city: string; state: string; country: string }[] = [
  { city: 'Utrecht', state: 'UT', country: 'Netherlands' },
  { city: 'Seattle', state: 'WA', country: 'United States' },
  { city: 'Chicago', state: 'IL', country: 'United States' },
  { city: 'Hamburg', state: 'HH', country: 'Germany' },
  { city: 'Lyon', state: 'ARA', country: 'France' },
  { city: 'Leeds', state: 'ENG', country: 'United Kingdom' },
  { city: 'Gothenburg', state: 'O', country: 'Sweden' },
  { city: 'Toronto', state: 'ON', country: 'Canada' },
];

const QUOTES = [
  'Hold the line.',
  'Satchels first, questions later.',
  'Never trust a quiet forest.',
  'One more game.',
  'The Trow always lose the high ground.',
  'Dwarves do it with fire.',
];

const BUDDY_RING_OFFSETS = [1, 2, 3];
const MAX_ICON_INDEX = 62;
const UNAFFILIATED_PLAYER_COUNT = 3;
const HISTORY_DAYS = 120;
const DAY = 86400;

const STYLED_PLAYER_NAMES = ['|iItalic|p Wight', '|bBold|iBoth|p Plain', 'Shadow|i Fetch', 'Pipe||Man', 'Not|uUnderlined'];

const SEED_ORDERS = [
  { name: 'Fallen Lords', color: '#8b1e1e', motto: 'The Leveler walks with us.' },
  { name: '|bHeron|p Guard', color: '#2e6f9e', motto: 'Hold the line, whatever comes.' },
  { name: 'Sons of Myrgard', color: '#b5832a', motto: 'Satchels first, questions later.' },
  { name: 'Black Tower', color: '#3b3b4f', motto: 'From the shadow, we strike.' },
  { name: 'Watchers of Tyr', color: '#5a7d3a', motto: 'Nothing passes the gate.' },
  { name: '|iAsh|p Wolves', color: '#7a4a8c', motto: 'We run when the forest burns.' },
  { name: 'Cloudspine Rangers', color: '', motto: 'High ground, clear sky.' },
  { name: 'Crow Bridge Company', color: '#1f6f6a', motto: 'Coin first, blood second.' },
];

const TEAM_NAMES = [
  'Cloudspine Raiders', 'Forest Heart', 'Rainy Day Satchels', 'Tyr Pact', 'Stoneford Watch', 'Crow Bridge Crew',
  'Silvermines Six', 'Seven Gates', 'Heron Fen', 'Bagrada Burners', 'Madrigal Lights', 'Muirthemne Ghosts',
  'Wolf Road', 'Covenant Keepers', 'Shiver Bay', 'Ermine Fields',
];

function randomInt(min: number, max: number): number {
  return min + Math.floor(Math.random() * (max - min + 1));
}

/** Fisher-Yates shuffle into a new array - leaves `items` untouched. */
function shuffled<T>(items: readonly T[]): T[] {
  const result = [...items];
  for (let i = result.length - 1; i > 0; i--) {
    const j = randomInt(0, i);
    [result[i], result[j]] = [result[j]!, result[i]!];
  }
  return result;
}

// Channels are 16-bit (0-0xffff), not 8-bit - see RgbColor in src/types/. 0-255 would
// render as near-black in the client.
function randomColor(): RgbColor {
  return { red: randomInt(0, 0xffff), green: randomInt(0, 0xffff), blue: randomInt(0, 0xffff), flags: 0 };
}

// Flat +3/win, -1/loss - matches RoomLinkServer.handleRsScoreGame's real scoring formula
// ('s "Stats/scoring structs" section), so the seeded numbers
// look like something the server itself could have produced.
function pointsFor(wins: number, losses: number): number {
  return Math.max(0, wins * 3 - losses); // points never go below 0 (db/gameEvaluator.ts)
}

const NAME_PREFIXES = ['Iron', 'Shadow', 'Blood', 'Storm', 'Night', 'War', 'Dark', 'Grim', 'Frost', 'Ember', 'Silent', 'Wild', 'Ashen', 'Bone', 'Feral', 'Rogue'];
const NAME_SUFFIXES = ['Wight', 'Fetch', 'Trow', 'Ghol', 'Berserk', 'Dwarf', 'Soulless', 'Journeyman', 'Thrall', 'Myrmidon', 'Reaper', 'Warlock', 'Hunter', 'Widow', 'Stalker', 'Marksman'];

/** Random Myth-flavored handles, e.g. "ShadowWight" - retries on collision so all `count`
 * come back distinct (logins must be unique). */
function generateNames(count: number): string[] {
  const used = new Set<string>();
  while (used.size < count) {
    const prefix = NAME_PREFIXES[randomInt(0, NAME_PREFIXES.length - 1)]!;
    const suffix = NAME_SUFFIXES[randomInt(0, NAME_SUFFIXES.length - 1)]!;
    used.add(`${prefix}${suffix}`);
  }
  return Array.from(used);
}

/** Fills all 16 rankedScoresByGameType buckets: a dominant entry at `specialtyGameType`, plus
 * an occasional smaller "dabbled a little" entry elsewhere for realism. The dabbler range
 * (1-8 games, <=100% win rate -> at most 24 points) is capped well under the specialist range
 * (30-60 games at a 75-95% win rate -> at least 58 points), so the specialist is guaranteed to
 * rank #1 for its game type no matter how the other players' dabbling or (bulk players') favorite rolls. */
function fillGameTypeScores(set: ScoreSet, specialtyGameType: number, bulk = false): void {
  for (let gameType = 0; gameType < MAXIMUM_NUMBER_OF_GAME_TYPES; gameType++) {
    const score = set.rankedScoresByGameType[gameType]!;
    if (gameType === specialtyGameType) {
      // A bulk player's favorite is a middling 10-25 games at 40-70% (at most 45 points), still under any specialist's 58.
      score.gamesPlayed = bulk ? randomInt(10, 25) : randomInt(30, 60);
      score.wins = Math.round(score.gamesPlayed * (bulk ? 0.4 + Math.random() * 0.3 : 0.75 + Math.random() * 0.2));
      score.losses = score.gamesPlayed - score.wins;
    } else if (Math.random() < 0.7) {
      score.gamesPlayed = randomInt(1, 8);
      score.wins = Math.round(score.gamesPlayed * (0.2 + Math.random() * 0.4));
      score.losses = score.gamesPlayed - score.wins;
    } else {
      continue; // never played this game type - stays zeroed
    }
    score.points = pointsFor(score.wins, score.losses);
    score.highestPoints = score.points;
    score.damageInflicted = score.gamesPlayed * randomInt(50, 150);
    score.damageReceived = score.gamesPlayed * randomInt(40, 140);
    score.unitsKilled = score.gamesPlayed * randomInt(20, 90);
    score.unitsLost = score.gamesPlayed * randomInt(20, 90);
    score.disconnects = randomInt(0, 2);
  }
}

/** Overall ranked/unranked scores - independent of a player's game-type specialty, so the
 * overall leaderboard ordering isn't just a copy of the per-game-type one. */
function fillOverallScores(set: ScoreSet): void {
  const ranked = set.rankedScore;
  ranked.gamesPlayed = randomInt(15, 60);
  ranked.wins = Math.round(ranked.gamesPlayed * (0.3 + Math.random() * 0.5));
  ranked.losses = ranked.gamesPlayed - ranked.wins;
  ranked.points = pointsFor(ranked.wins, ranked.losses);
  ranked.highestPoints = ranked.points;
  ranked.damageInflicted = ranked.gamesPlayed * randomInt(50, 150);
  ranked.damageReceived = ranked.gamesPlayed * randomInt(40, 140);
  ranked.unitsKilled = ranked.gamesPlayed * randomInt(20, 90);
  ranked.unitsLost = ranked.gamesPlayed * randomInt(20, 90);
  ranked.disconnects = randomInt(0, 3);

  const unranked = set.unrankedScore;
  unranked.gamesPlayed = randomInt(0, 20);
  if (unranked.gamesPlayed > 0) {
    unranked.wins = Math.round(unranked.gamesPlayed * (0.3 + Math.random() * 0.4));
    unranked.losses = unranked.gamesPlayed - unranked.wins;
    unranked.points = pointsFor(unranked.wins, unranked.losses);
    unranked.highestPoints = unranked.points;
    unranked.unitsKilled = unranked.gamesPlayed * randomInt(20, 90);
    unranked.unitsLost = unranked.gamesPlayed * randomInt(20, 90);
  }
}

/** A random icon and random primary/secondary colors - purely cosmetic fields, but a roster
 * of 16 identical default-black, icon-0 avatars would look obviously fake. */
function fillAppearance(player: PlayerRecord): void {
  player.iconIndex = randomInt(0, MAX_ICON_INDEX);
  player.primaryColor = randomColor();
  player.secondaryColor = randomColor();
}

/** City/state/country for most players and a quote for about half (the rest left empty, as most real accounts are), a
 * last login within the last two weeks for all but one player (who never logged), and the
 * last player banned for 30 days from three days ago - so the player pages show every state of these fields. A
 * banned account can't log in with the shared password until the ban runs out. */
function fillProfile(players: PlayerRecord[]): void {
  const now = Math.floor(Date.now() / 1000);
  players.forEach((player, i) => {
    if (i % 5 !== 4) Object.assign(player, LOCATIONS[randomInt(0, LOCATIONS.length - 1)]);
    if (i % 2 === 0) player.quote = QUOTES[randomInt(0, QUOTES.length - 1)]!;
    if (i !== players.length - UNAFFILIATED_PLAYER_COUNT) player.lastLoginTime = now - randomInt(60, 14 * DAY);
  });
  const banned = players[players.length - 1]!;
  banned.isBanned = true;
  banned.bannedTime = now - 3 * DAY;
  banned.banDuration = 30 * DAY;
  banned.timesBanned = 1;
}

/** One distinct team name per player, dealt from a shuffled TEAM_NAMES so who gets which
 * changes between runs. Independent of order membership - it's the player's own
 * appearance field, not an order tag. */
function assignTeamNames(players: PlayerRecord[]): void {
  const teamNames = shuffled(TEAM_NAMES);
  players.forEach((player, i) => {
    // Past the first TEAM_NAMES.length players the names repeat with a number, so every team stays distinct.
    const round = Math.floor(i / teamNames.length);
    player.teamName = round === 0 ? teamNames[i]! : `${teamNames[i % teamNames.length]} ${round + 1}`;
  });
}

/** Creates SEED_ORDERS and deals every player except the last UNAFFILIATED_PLAYER_COUNT into
 * them round-robin. With the full roster every order starts at or
 * above MINIMUM_NUMBER_OF_PLAYERS_IN_ORDER and db/orderExpiry.ts's sweep never starts an
 * expiry countdown on a freshly seeded order. Membership is just PlayerRecord.orderIndex
 * (orders have no member list of their own - see db/orderStore.ts), so this only sets that
 * field, and picks each order's founder from its members; the caller persists both. */
function seedOrders(db: DbContext, players: PlayerRecord[]): OrderRecord[] {
  const orders = SEED_ORDERS.map(({ name, motto, color }) => {
    const slug = name.toLowerCase().replace(/[^a-z0-9]+/g, '-');
    return db.orders.create(name, SEED_PASSWORD, SEED_PASSWORD, `https://example.com/orders/${slug}`, `${slug}@example.com`, motto, color);
  });
  players.slice(0, players.length - UNAFFILIATED_PLAYER_COUNT).forEach((player, i) => {
    player.orderIndex = orders[i % orders.length]!.orderId;
  });
  // A random member of each order as its founder (OrderRecord.founderId).
  for (const order of orders) {
    const members = players.filter((player) => player.orderIndex === order.orderId);
    order.founderId = members[randomInt(0, members.length - 1)]!.playerId;
  }
  return orders;
}

// Every ScoreDatum field except the three recomputeRankings derives (rank, highestRank,
// numericalRank).
const SUMMED_SCORE_FIELDS = ['gamesPlayed', 'wins', 'losses', 'ties', 'damageInflicted', 'damageReceived', 'unitsKilled', 'unitsLost', 'disconnects', 'points', 'highestPoints'] as const;

function addScore(total: ScoreDatum, score: ScoreDatum): void {
  for (const field of SUMMED_SCORE_FIELDS) total[field] += score[field];
}

/** Sums each order's members' overall ranked, unranked, and per-game-type scores into the
 * order's own, game by game. A seed-only stand-: the original's order scoring
 * (order_stats.c's calculate_order_delta_score) isn't ported
 *  - and a plain sum double-counts any game two members played
 * together, which is fine for demo data. Must run after the player score fillers and
 * seedOrders, and before recomputeRankings. */
function fillOrderScores(orders: OrderRecord[], players: PlayerRecord[]): void {
  for (const order of orders) {
    for (const member of players.filter((player) => player.orderIndex === order.orderId)) {
      for (const game of GAME_NAMES) {
        const memberSet = member.scores[game];
        if (!memberSet) continue;
        const orderSet = order.scores[game]!;
        addScore(orderSet.rankedScore, memberSet.rankedScore);
        addScore(orderSet.unrankedScore, memberSet.unrankedScore);
        memberSet.rankedScoresByGameType.forEach((score, gameType) => addScore(orderSet.rankedScoresByGameType[gameType]!, score));
      }
    }
  }
}

/** Ring topology: player i is buddies with the next 3 players (and gets added back by the
 * previous 3), so everyone ends up with 6 mutual, Active-status buddies - comfortably over
 * the "at least 3" ask. Built as a set of ids per player first so the forward and reciprocal
 * edges naturally dedupe instead of needing separate bookkeeping. */
function assignBuddies(players: PlayerRecord[]): void {
  const buddyIds = players.map(() => new Set<number>());
  for (let i = 0; i < players.length; i++) {
    for (const offset of BUDDY_RING_OFFSETS) {
      const j = (i + offset) % players.length;
      buddyIds[i]!.add(players[j]!.playerId);
      buddyIds[j]!.add(players[i]!.playerId);
    }
  }
  players.forEach((player, i) => {
    player.buddies = Array.from(buddyIds[i]!).map((playerId) => ({ playerId, status: BuddyStatus.Active }));
  });
}

/** A ranked and an unranked Myth II room, on the first free ids after the default tournament
 * room (7 and 8, see DEFAULT_ROOMS in db/roomsStore.ts, which already seeds the general, per-game,
 * tournament and demo rooms), so the room list looks like a real Myth II lobby. */
/** Which players have a set for which game: mostly Myth II, some Myth I and Myth III, a few (10-12 and 13) in two. */
const SEED_GAME_PLAYERS: Record<GameName, [number, number]> = { MYTH2: [0, 12], MYTH1: [10, 14], MYTH3: [13, 15] };

/** The chance a bulk player has a set for each game. */
const BULK_GAME_CHANCE: Record<GameName, number> = { MYTH2: 0.9, MYTH1: 0.35, MYTH3: 0.2 };

/** Gives each specialist a score set for the games SEED_GAME_PLAYERS lists them, and each bulk player a random few
 * (at least one), filled like a Myth II one always was. */
function seedScoreSets(players: PlayerRecord[]): void {
  players.forEach((player, i) => {
    const bulk = i >= SPECIALIST_COUNT;
    let games = GAME_NAMES.filter((game) => (bulk ? Math.random() < BULK_GAME_CHANCE[game] : i >= SEED_GAME_PLAYERS[game][0] && i <= SEED_GAME_PLAYERS[game][1]));
    if (games.length === 0) games = ['MYTH2'];
    for (const game of games) {
      const set = ensureScoreSet(player, game, players.length);
      fillGameTypeScores(set, bulk ? randomInt(0, MAXIMUM_NUMBER_OF_GAME_TYPES - 1) : i, bulk);
      fillOverallScores(set);
    }
  });
}

function seedMythIIRooms(db: DbContext): RoomListEntry[] {
  const taken = new Set(db.roomsList.map((room) => room.roomId));
  const freeIds: number[] = [];
  for (let id = 0; freeIds.length < 2; id++) if (!taken.has(id)) freeIds.push(id);
  const mythIIFlags = parseApplicationFlags('MYTH2');
  const entries: RoomListEntry[] = [
    { applicationFlags: mythIIFlags, ranked: true, countryCode: 0, minimumCaste: -1, maximumCaste: 99, tournamentRoom: 0, films: false, roomId: freeIds[0]! }, // ranked
    { applicationFlags: mythIIFlags, ranked: false, countryCode: 0, minimumCaste: -1, maximumCaste: 99, tournamentRoom: 0, films: false, roomId: freeIds[1]! }, // unranked
  ];
  entries.forEach((entry) => db.addRoomListEntry(entry));
  return entries;
}

/** `count` sorted random unix times in [, to). */
function randomTimes(count: number, from: number, to: number): number[] {
  return Array.from({ length: count }, () => from + Math.floor(Math.random() * (to - from))).sort((a, b) => a - b);
}

/** One revision per game played, ending exactly at `final`: wins and losses in a random order, damage growing about
 * evenly, points a random walk bent to land on the final value. */
function revisionPath(final: ScoreDatum, times: number[]): ScoreRevisionPoint[] {
  const games = times.length;
  const results = shuffled([...Array<'W'>(final.wins).fill('W'), ...Array<'L'>(final.losses).fill('L'), ...Array<'-'>(Math.max(0, games - final.wins - final.losses)).fill('-')]).slice(0, games);
  const walk: number[] = [];
  let points = 0;
  for (const result of results) walk.push((points += result === 'W' ? randomInt(8, 20) : result === 'L' ? -randomInt(4, 12) : 0));
  let wins = 0;
  let losses = 0;
  return times.map((at, i) => {
    const k = i + 1;
    if (results[i] === 'W') wins++;
    if (results[i] === 'L') losses++;
    const last = k === games;
    return {
      at,
      cause: 'game',
      gamesPlayed: k,
      wins,
      losses,
      damageInflicted: last ? final.damageInflicted : Math.round((final.damageInflicted * k) / games),
      damageReceived: last ? final.damageReceived : Math.round((final.damageReceived * k) / games),
      points: last ? final.points : Math.max(0, Math.round(walk[i]! + ((final.points - walk[games - 1]!) * k) / games)),
    };
  });
}

/** A season before an admin reset: its own path, then the reset to zero. */
function pathBeforeReset(from: number, resetAt: number): ScoreRevisionPoint[] {
  const games = randomInt(8, 20);
  const wins = randomInt(3, games);
  const final: ScoreDatum = { gamesPlayed: games, wins, losses: games - wins, ties: 0, damageInflicted: games * 120, damageReceived: games * 90, unitsKilled: games * 50, unitsLost: games * 45, disconnects: 0, points: pointsFor(wins, games - wins) * 4, rank: 0, highestPoints: 0, highestRank: 0, numericalRank: 0 };
  const zero = { at: resetAt, cause: 'reset', gamesPlayed: 0, wins: 0, losses: 0, damageInflicted: 0, damageReceived: 0, points: 0 } as const;
  return [...revisionPath(final, randomTimes(games, from, resetAt)), zero];
}

/** Revisions for every played bucket of every set, then a snapshot per day of every ranked bucket - see the header. */
function seedScoreHistory(database: DatabaseSync, players: PlayerRecord[], orders: OrderRecord[]): void {
  const now = Math.floor(Date.now() / 1000);
  const today = Math.floor(now / DAY);
  const start = now - HISTORY_DAYS * DAY;
  database.exec('BEGIN');
  database.exec('DELETE FROM player_score_revisions; DELETE FROM order_score_revisions; DELETE FROM player_rank_snapshots; DELETE FROM order_rank_snapshots;');
  const owners = [
    ...players.map((p, i) => ({ kind: 'player' as const, id: p.playerId, scores: p.scores, resetsAt: i === 0 ? now - 30 * DAY : undefined })),
    ...orders.map((o) => ({ kind: 'order' as const, id: o.orderId, scores: o.scores as ScoreSets, resetsAt: undefined })),
  ];
  // (owner kind, game, bucket) -> each owner's path, for the snapshots.
  const ladders = new Map<string, { id: number; path: ScoreRevisionPoint[] }[]>();
  for (const owner of owners) {
    const insert = database.prepare(
      `INSERT INTO ${owner.kind}_score_revisions (${owner.kind}_id, game, bucket, at, cause, actor, games_played, wins, losses, ties, damage_inflicted, damage_received, disconnects, points)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, 0, ?)`,
    );
    const joined = start + randomInt(0, 40) * DAY; // not everyone was there from the start
    for (const game of GAME_NAMES) {
      const set = owner.scores[game];
      if (!set) continue;
      const buckets: [number, ScoreDatum][] = [[RANKED_BUCKET, set.rankedScore], ...set.rankedScoresByGameType.map((score, gameType) => [gameType, score] as [number, ScoreDatum])];
      for (const [bucket, final] of buckets) {
        if (final.gamesPlayed === 0) continue;
        const reset = bucket === RANKED_BUCKET && game === 'MYTH2' ? owner.resetsAt : undefined;
        const from = reset ?? joined;
        const path = [...(reset ? pathBeforeReset(joined, reset) : []), ...revisionPath(final, randomTimes(final.gamesPlayed, from + 60, now - 3600))];
        for (const r of path) insert.run(owner.id, game, bucket, r.at, r.cause, r.cause === 'reset' ? 'admin' : null, r.gamesPlayed, r.wins, r.losses, r.damageInflicted, r.damageReceived, r.points);
        const key = `${owner.kind}:${game}:${bucket}`;
        ladders.set(key, [...(ladders.get(key) ?? []), { id: owner.id, path }]);
      }
    }
  }

  // Daily snapshots: each owner's last revision by the end of the day, ranked like a rerank would.
  const population = new Map(GAME_NAMES.map((game) => [game, players.filter((p) => p.scores[game]).length]));
  for (const [key, entries] of ladders) {
    const [kind, game, bucketText] = key.split(':') as ['player' | 'order', GameName, string];
    const insert = database.prepare(
      kind === 'player'
        ? `INSERT INTO player_rank_snapshots (player_id, game, bucket, day, points, games_played, numerical_rank, caste, population) VALUES (?, ?, ?, ?, ?, ?, ?, 0, ?)`
        : `INSERT INTO order_rank_snapshots (order_id, game, bucket, day, points, games_played, numerical_rank, population) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    for (let day = today - HISTORY_DAYS; day <= today; day++) {
      const end = (day + 1) * DAY;
      const standing = entries.flatMap(({ id, path }) => {
        const last = [...path].reverse().find((r) => r.at < end);
        return last && last.gamesPlayed > 0 ? [{ id, gamesPlayed: last.gamesPlayed, points: last.points }] : [];
      });
      computeCasteRanks(standing).forEach(({ numericalRank }, i) => {
        const s = standing[i]!;
        insert.run(s.id, game, Number(bucketText), day, s.points, s.gamesPlayed, numericalRank, kind === 'player' ? population.get(game)! : orders.length);
      });
    }
  }
  database.exec('COMMIT');
  database.prepare(`INSERT INTO server_settings (key, value) VALUES ('rank_snapshot_day', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value`).run(String(today));
}

// Real Myth II maps and game names for the seeded scored games (the public "Recent games" table).
const SEED_MAPS = ['Seven Gates', 'Rhodes', 'Dark Waters', 'Tyr', 'Ambush', 'Mountain Pass', 'Bridge Over the Sihr', 'Crossing the Khyrn'];
const SEED_GAME_NAMES = ['Friday night rumble', 'Newbies welcome', 'Last stand', 'Order duel', 'Rematch', 'Lords of the hill'];

interface SeedSide {
  /** Whose result row it is: player ids, or order ids in an order game. */
  owners: number[];
  /** Everyone on the side, shown in the standings. */
  playerIds: number[];
  won: boolean;
}

/** One two-sided scored game with both reports, its results in `bucket` and (for ranked games) none in the other. */
function seedScoredGame(
  db: DbContext,
  n: number,
  classification: GameClassification,
  outcome: ScoredGameOutcome,
  sides: [SeedSide, SeedSide],
  when: number,
  tournament?: { id: number; discard?: { reason: ScoredGameDiscardReason; playerId: number } },
): number {
  const ticks = outcome === ScoredGameOutcome.TooShort ? 1800 : 30 * 60 * (10 + (n % 25));
  const players = sides.flatMap((side, teamIndex) =>
    side.playerIds.map((playerId) => ({
      teamIndex,
      playerFinishedGameFlag: 1,
      timePlayed: 0,
      unitsKilled: randomInt(40, 400),
      unitsLost: randomInt(40, 400),
      pointsKilled: randomInt(2000, 30000),
      pointsLost: randomInt(2000, 30000),
      playerId,
    })),
  );
  const standings: GameStandings = {
    gameEndedCode: 0,
    gameScoring: n % 6,
    versionNumber: 1,
    timeLimit: 0,
    actualTimeElapsed: ticks,
    reportingPlayerId: 0,
    numberOfPlayers: players.length,
    numberOfTeams: 2,
    teams: Array.from({ length: 16 }, (_, i) => ({ place: i === 1 ? 1 : 0, captainPlayerIndex: 0, teamValidFlag: i < 2 ? 1 : 0, teamEliminatedFlag: 0, timeOfElimination: 0 })),
    players: Array.from({ length: 16 }, (_, i) => players[i] ?? { teamIndex: 0, playerFinishedGameFlag: 0, timePlayed: 0, unitsKilled: 0, unitsLost: 0, pointsKilled: 0, pointsLost: 0, playerId: 0 }),
  };
  standings.teams[0]!.place = sides[0].won ? 0 : 1;
  standings.teams[1]!.place = sides[1].won ? 0 : 1;
  const scored = outcome === ScoredGameOutcome.Scored;
  const results: ScoredGameResult[] = scored
    ? sides.flatMap((side, teamIndex) =>
        side.owners.map((playerId) => {
          const change = side.won ? randomInt(6, 24) : -randomInt(2, 12);
          const pointsBefore = randomInt(300, 1500);
          return {
            playerId,
            bucket: ladderBucket(ladderOf(classification)),
            teamIndex,
            won: side.won,
            lastPlace: !side.won,
            leaver: false,
            rating: pointsBefore,
            provisional: false,
            teamSize: side.playerIds.length,
            teamRating: pointsBefore,
            opponentTeams: 1,
            opponentSize: sides[1 - teamIndex]!.playerIds.length,
            opponentRating: pointsBefore,
            expected: 0.5,
            rankPart: 0.5,
            damagePart: 0.5,
            repeatFactor: 1,
            mapFactor: 1,
            pointsBefore,
            rawChange: change,
            change,
            pointsAfter: pointsBefore + change,
          };
        }),
      )
    : [];
  const reporters = [sides[0].playerIds[0]!, sides[1].playerIds[0]!];
  return db.scoredGames.insert({
    scoredAt: when,
    roomId: 0,
    classification,
    game: 'MYTH2',
    reports: reporters.map((reporterId) => ({ reporterId, standings: { ...standings, reportingPlayerId: reporterId } })),
    timeElapsed: ticks,
    evaluation: { scored, outcome, totalDivisor: 100, gameTypeDivisor: 100, results },
    tournamentId: tournament?.id,
    discard: tournament?.discard,
    mapName: SEED_MAPS[n % SEED_MAPS.length]!,
    gameName: SEED_GAME_NAMES[n % SEED_GAME_NAMES.length]!,
    filmFile: '',
  });
}

/** Scored games for the first seeded players and orders: ranked, unranked, an order game and a too-short one, so every
 * column of the public player/game page shows something. */
function seedScoredGames(db: DbContext, players: PlayerRecord[]): void {
  const now = Math.floor(Date.now() / 1000);
  const [a, b, c, d, e, f] = players.slice(0, 6).map((p) => p.playerId) as [number, number, number, number, number, number];
  const side = (ids: number[], won: boolean): SeedSide => ({ owners: ids, playerIds: ids, won });
  let n = 0;
  const add = (classification: GameClassification, outcome: ScoredGameOutcome, sides: [SeedSide, SeedSide]) =>
    seedScoredGame(db, n++, classification, outcome, sides, now - (14 - n) * 3600);
  const normal = ScoredGameOutcome.Scored;
  for (let i = 0; i < 12; i++) {
    const ranked = i % 3 !== 2;
    const teams: [number[], number[]] = i % 2 ? [[a, b], [c, d]] : [[a, c], [b, e, f]];
    add(ranked ? GameClassification.RankedNormal : GameClassification.UnrankedNormal, normal, [side(teams[0], i % 4 !== 1), side(teams[1], i % 4 === 1)]);
  }
  add(GameClassification.RankedNormal, ScoredGameOutcome.TooShort, [side([a], true), side([b], false)]);
  add(GameClassification.RankedNormal, ScoredGameOutcome.TooFewPlayers, [side([a], true), side([b], false)]);
  add(GameClassification.RankedNormal, ScoredGameOutcome.NoContest, [side([a, c], false), side([b, d], false)]);
  // An order game: the results belong to the players' orders.
  const orderOf = (id: number) => db.players.findById(id)!.orderIndex;
  if (orderOf(a) !== orderOf(b)) {
    add(GameClassification.RankedOrder, normal, [
      { owners: [orderOf(a)], playerIds: [a], won: true },
      { owners: [orderOf(b)], playerIds: [b], won: false },
    ]);
  }
}


function main(): void {
  const dataDir = process.env.METASERVER_DATA_DIR ?? repoPath('data');
  const databaseFile = join(dataDir, 'metaserver.db');

  // Flush first, so this is safe to re-run: a fresh file means a fresh, empty `players`
  // table (no "login already exists" collisions from a previous seed run or leftover dev
  // data) and DbContext reseeding `rooms` from DEFAULT_ROOMS again, exactly like a brand-new
  // install
  // WAL mode (db/database.ts): the -wal/-shm files belong to the old database and must go with it.
  for (const file of [databaseFile, `${databaseFile}-wal`, `${databaseFile}-shm`]) rmSync(file, { force: true });
  // The same key the server will load (auth/passwordKey.ts), so it can read what this writes.
  const passwordKey = PASSWORD_ENCRYPTION_ENABLED ? loadPasswordKey(process.env, dataDir).key : undefined;
  const db = new DbContext({ databaseFile, passwordKey });

  const names = generateNames(PLAYER_COUNT);
  // The first few handles carry Myth II name codes (|b bold, |i italic, |p plain, || a literal pipe), to
  // exercise the styled-name rendering.
  STYLED_PLAYER_NAMES.forEach((styled, i) => { if (i < names.length) names[i] = styled; });
  const players = names.map((name) => db.players.create(name, SEED_PASSWORD));

  seedScoreSets(players);
  players.forEach((player) => fillAppearance(player));
  fillProfile(players);
  assignTeamNames(players);
  assignBuddies(players);
  const orders = seedOrders(db, players);
  fillOrderScores(orders, players);
  players.forEach((player) => db.players.update(player));
  orders.forEach((order) => db.orders.update(order));

  recomputeRankings(db.players, db.orders);
  seedScoreHistory(db['database'], players.map((p) => db.players.findById(p.playerId)!), orders.map((o) => db.orders.findById(o.orderId)!));
  seedScoredGames(db, players.map((p) => db.players.findById(p.playerId)!));
  const mythIIRooms = seedMythIIRooms(db);

  const orderNames = new Map(orders.map((order) => [order.orderId, order.name]));
  console.log(`Seeded ${PLAYER_COUNT} players (password: ${SEED_PASSWORD}):\n`);
  players.forEach((player, i) => {
    const reloaded = db.players.findById(player.playerId)!;
    const mythII = scoreSetFor(reloaded, 'MYTH2').rankedScore;
    const standing = reloaded.scores.MYTH2 ? `Myth II overall #${mythII.numericalRank} (${Caste[mythII.rank] ?? mythII.rank})` : 'no Myth II set';
    console.log(
      `  ${reloaded.login.padEnd(20)} ${standing}  games: ${gamesWithScores(reloaded).join(', ')}` +
        `  ${i < SPECIALIST_COUNT ? `top rank on game type ${i}` : 'bulk player'}  ${reloaded.buddies.length} buddies` +
        `  team "${reloaded.teamName}"  order: ${orderNames.get(reloaded.orderIndex) ?? '-'}`,
    );
  });

  console.log(`\nSeeded orders (maintenance/member password: ${SEED_PASSWORD}):\n`);
  orders.forEach((order) => {
    const reloaded = db.orders.findById(order.orderId)!;
    const mythII = scoreSetFor(reloaded, 'MYTH2').rankedScore;
    const caste = Caste[mythII.rank] ?? mythII.rank;
    console.log(
      `  order ${reloaded.orderId}: ${reloaded.name.padEnd(20)} ${db.players.membersOfOrder(reloaded.orderId).length} members` +
        `  Myth II overall #${mythII.numericalRank} (${caste})  ${mythII.points} points over ${mythII.gamesPlayed} games`,
    );
  });

  console.log('\nSeeded Myth II rooms (on top of the default rooms):\n');
  const mythIIRoomLabels = ['ranked', 'unranked'];
  mythIIRooms.forEach((room, i) => console.log(`  room ${room.roomId}: ${mythIIRoomLabels[i]}`));


  db.close();
}

main();
