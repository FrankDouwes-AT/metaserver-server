# JSON API (`/api/v1`)

How a separate program (the web site) reads and drives the game server. Contract types are in `src/types/api.ts`; the routes are in `src/api/routes/`.

## Generating an API key

The API key is a long random secret that you make yourself. The server has no key store: whatever you put in `API_TOKEN` is the key, and anyone who sends it can drive the server, so treat it like a password.

```bash
openssl rand -hex 32
```

That prints 64 hex characters (32 random bytes). Without OpenSSL, Node does the same:

```bash
node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"
```

1. Put the value in the server's `.env`: `API_TOKEN=<the value>`. It must be at least 32 bytes or the server refuses to start; unset means the API is off.
2. Give the same value to the program that calls the API (the website's `.env`), and send it as `Authorization: Bearer <value>`.
3. Check it: `curl -H "Authorization: Bearer <value>" http://127.0.0.1:6330/api/v1/status` returns the server status. A missing or wrong key answers `401`.

To rotate the key, generate a new one, change it in both places and restart the server. Don't commit `.env`, and don't put the key in a URL or in logs. If the website runs on another host, keep the API on a private network or behind TLS (see `API_HOST` and `TRUSTED_NETWORKS` in `.env.example`).

## Basics

| | |
|---|---|
| Enabled | Only when `API_TOKEN` is set (at least 32 bytes, e.g. `openssl rand -hex 32`) |
| Listens on | `API_HOST:API_PORT`, default `127.0.0.1:6330` |
| Auth | `Authorization: Bearer <API_TOKEN>` on every request (constant-time compare). Missing or wrong: `401` |
| Network | The caller must also be in `TRUSTED_NETWORKS` (loopback by default). Otherwise `403` |
| Body | JSON object, at most 1 MB (`413` above). Not valid JSON or not an object: `400` |
| Responses | `application/json`, `Cache-Control: no-store`. Success is the body shown below (`{}` when none) |
| Errors | `{ "error": "message" }` with `400` bad input, `404` not found, `405` wrong method (`Allow` header), `409` conflict, `429` rate limited, `500` internal |
| Passwords | Never returned. Players omit `password`; orders omit both passwords and add `hasMemberPassword` |
| Games | `game` is `MYTH1`, `MYTH2` or `MYTH3` (default `MYTH2` where optional) |
| Buckets | `-3` tournament, `-2` unranked, `-1` total ranked, `0..15` a game type |
| Times | Unix seconds. Days are `floor(unix / 86400)` |
| Page sizes | `limit`/`pageSize` are capped per route (shown below) |

## Status and control

| Method and path | Body / query | Response |
|---|---|---|
| `GET /status` | | `{ up, time, uptimeSeconds, gameServerPort, rooms, games, players, supervised }` |
| `GET /crashes` | | `{ records: CrashRecord[], pending: { dueAt, actor, message } \| null }` |
| `POST /restart` | `{ delaySeconds?: 0..86400, actor?, message? }` | `202 { pending }`. `409` when not run under a supervisor. Delay 0 restarts once the response is sent |
| `DELETE /restart` | `{ actor? }` | `{ cancelled: boolean }` |

## Players

| Method and path | Body / query | Response |
|---|---|---|
| `GET /players` | `?game&search&page&pageSize(max 200)` | A page of players with the game's score summary |
| `GET /players/count` | `?game` | `{ players, withScores }` |
| `GET /players/online` | | `{ playerIds: number[] }` |
| `GET /players/badges` | `?ids=1,2,3` (max 500) | `{ badges: PlayerBadge[] }` (name, caste, colours, icon) |
| `GET /players/by-login/:login` | | Player |
| `GET /players/:id` | | Player (all scores included) plus `online` |
| `POST /players` | `{ login, password }` | `201` Player. `409` login taken |
| `PATCH /players/:id` | Any of `name, teamName, city, state, country, quote` (strings), `isAdmin, isBungieEmployee` (bool), `iconIndex, countryCode, orderIndex` (int; `0` leaves the order), `primaryColor, secondaryColor` (`{ red, green, blue, flags? }`, 0..65535) | Player |
| `POST /players/:id/password` | `{ password }` | `{}` |
| `POST /auth/verify` | `{ login, password }` | `{ ok: true, player }`; `401 { ok: false }` wrong; `403 { ok: false, locked: true }` banned |
| `POST /players/:id/ban` | `{ seconds }` or `{ forever: true }` | Player. Removes the player from their room; emits `player.banned` |
| `DELETE /players/:id/ban` | | Player (unbanned) |
| `POST /players/:id/kick` | `{ message? }` | `{}`. Removes the player from their room |
| `POST /players/:id/reset-scores` | `{ game?, actor? }` (no game = all) | `{}`. Recorded on the score history |

## Orders

| Method and path | Body / query | Response |
|---|---|---|
| `GET /orders` | | `{ orders: Order[] }` |
| `GET /orders/:id` | | Order |
| `GET /orders/:id/members` | | `{ members: Player[] }` |
| `POST /orders` | `{ name, maintenancePassword, memberPassword?, url?, contactEmail?, motto?, color? (#rrggbb), founderId? }` | `201` Order. `409` name taken |
| `PATCH /orders/:id` | Any of `name, url, contactEmail, motto, color, maintenancePassword, memberPassword` | Order |
| `DELETE /orders/:id` | | `{}`. Members leave the order |
| `POST /orders/:id/members` | `{ playerId }` | `201 {}`. `409` already in an order or the order is full. No password check |
| `DELETE /orders/:id/members/:playerId` | | `{}` |
| `POST /orders/:id/reset-scores` | `{ game?, actor? }` | `{}` |

## Games (scored games)

| Method and path | Body / query | Response |
|---|---|---|
| `GET /games` | `?limit(max 500)&game&roomId&ref&afterId` | `{ games }`. Without `afterId`: newest first. With `afterId`: games after that id, oldest first, for catching up on `game.scored` events |
| `GET /games/live` | | `{ games: [{ roomId, gameId, game, name, mapName, scoringName, hostPlayerId, playerIds, maximumPlayers, maximumTeams, timeLimitSeconds, secondsRemaining, started, ranked }] }`: the games hosted right now, waiting or being played (demo rooms left out) |
| `GET /games/count` | | `{ games }` |
| `GET /games/:id` | | `{ game, results }` |
| `GET /games/:id/report` | | `{ reports, teams, players }` (the agreeing reports behind the game) |
| `GET /games/player/:playerId` | `?game&bucket&limit(max 500)` | `{ recent, results }` |
| `GET /games/roster-results` | `?ref` | `{ results }` of the games tagged with that roster ref |
| `GET /games/discarded` | `?ref` | `{ games }` discarded in rooms with that roster ref |

## Rankings and score history

`kind` is `players` or `orders` (default `players`).

| Method and path | Query / body | Response |
|---|---|---|
| `GET /rankings` | `?kind&game&bucket` | `{ entries: RankingEntry[], lastRerankAt }` |
| `GET /leaderboard` | `?kind&game&limit(max 100)` | `{ rows }` with the 30-day trend of each |
| `GET /leaderboard/:id` | `?kind&game` | One ranked row; `404` when unranked |
| `GET /stats/rank-summary` | `?game` | Totals, top-ranked name, averages and bests (computed per rerank) |
| `GET /scores/history/revisions` | `?kind&ownerId&game&buckets=-1,0&since` | `{ revisions: { [bucket]: point[] } }` |
| `GET /scores/history/revisions-before` | `?kind&ownerId&game&buckets&at` | `{ revisions: { [bucket]: point } }` |
| `GET /scores/history/buckets` | `?kind&ownerId&game` | `{ buckets: number[] }` |
| `GET /scores/history/snapshots` | `?kind&ownerId&game&bucket&sinceDay` | `{ snapshots }` (daily rank) |
| `GET /scores/history/board-trends` | `?kind&game&ids&days(max 365)` | `{ trends: { [id]: trend } }` |
| `GET /scores/history/rank-changes` | `?kind&game&bucket` | `{ changes: { [id]: number } }` |
| `GET /scores/history/active-owners` | `?kind&game&bucket&since` | `{ ids }` |
| `GET /scores/history/log` | `?kind&ownerId&limit(max 1000)` | `{ log }` |
| `GET /scores/history/games-per-day` | `?sinceDay` | `{ days: [{ day, count }] }` |
| `GET /scores/history/active-players-per-day` | `?sinceDay` | `{ days }` |
| `GET /scores/history/member-games-per-day` | `?ids&game&since` | `{ days }` |
| `POST /scores/rerank` | | `{ lastRerankAt }`. Recomputes castes and ranks now |
| `POST /scores/reset-game-type` | `{ target: 'players'\|'orders', gameType: 0..15, game?, actor? }` | `{}`. `409` when nothing to reset |

## Rooms

A room: `{ roomId, applicationFlags, ranked, countryCode, minimumCaste, maximumCaste, tournamentRoom, maximumPlayers?, films, muted, running, port, playerCount, gameCount, connected, maximumPlayersEffective, pendingRestart, hasRoster, listeningPort }`.

| Method and path | Body | Response |
|---|---|---|
| `GET /rooms` | | `{ rooms, newPlayerRooms }` |
| `GET /rooms/:id` | | Room |
| `POST /rooms` | `{ roomId, applicationNames: ['MYTH2'], ranked?, tournamentRoom?, films?, minimumCaste?, maximumCaste?, maximumPlayers? }` | Room (started at once). `409` id exists; `400` demo-room rules |
| `PATCH /rooms/:id` | `{ films?, muted?, tournamentRoom? }` | Room |
| `DELETE /rooms/:id` | | `{}`. Stops the room and disconnects its players |
| `POST /rooms/:id/start` | | `202` Room |
| `POST /rooms/:id/stop` | | `202` Room |
| `POST /rooms/:id/restart` | | `202` Room. Only that room's players are dropped |
| `GET /rooms/:id/roster` | | `{ roomId, mode, ref, players: [{ playerId, entrantId }] }`; `404` when none |
| `PUT /rooms/:id/roster` | `{ mode: 'solo'\|'teams', ref?, players: [{ playerId, entrantId }] }` (max 5000) | The roster. The room admits only these players and scores on the tournament bucket |
| `DELETE /rooms/:id/roster` | | `{}` |

## Messages, versions and map factors

| Method and path | Body | Response |
|---|---|---|
| `GET /motd` | | `{ motd }` |
| `PUT /motd` | `{ motd, push? }` (max 4000) | `{ motd, pushed }`. Rooms learn the new text; `push` also announces it to everyone connected |
| `POST /broadcast/announce` | `{ message }` (max 500) | `202 {}`. Shown in every room |
| `GET /minimum-versions` | | `{ MYTH1, MYTH2, MYTH3 }` (0 = no minimum) |
| `PUT /minimum-versions` | `{ MYTH1?, MYTH2?, MYTH3? }` (0..65535) | The versions. Rooms re-check connected clients |
| `GET /map-factors` | | `{ factors: [{ id, mapName, factor, startsAt, endsAt, ref }] }` |
| `PUT /map-factors` | `{ factors: [{ mapName, factor (1..10), startsAt, endsAt?, ref? }] }` | `{ factors }`. Replaces the whole list. Ranked games on `mapName` started inside the window score times `factor` |

## Room chat (site members)

A player joins a room through the API and chats as a real room member (their name gets "(web)").

| Method and path | Body / query | Response |
|---|---|---|
| `POST /chat/join` | `{ playerId, game, roomId }` | `{ ok: true }`; `403 { ok: false, reason }` |
| `POST /chat/say` | `{ playerId, text (max 1000), selected?, to? }` | `{ ok: true }`; `409` not in a room; `429` too fast |
| `POST /chat/leave` | `{ playerId }` | `{}` |
| `POST /chat/leave-all` | `{ playerId }` | `{}` |
| `GET /chat/current` | `?playerId` | `{ current: { roomId, game } \| null }` |
| `GET /chat/rooms` | `?playerId&game` | `{ rooms }` the player may join |
| `GET /chat/events` | `?playerId` | Server-Sent Events of the member's room; `409` when not in a room. Ends when the member leaves |

## Files

| Method and path | Response |
|---|---|
| `GET /films` | `{ films: FilmRecord[] }` |
| `GET /films/:file` | The film (`application/octet-stream`) |
| `DELETE /films/:file` | `{}` |
| `GET /captures` | `{ captures }` (traffic capture logs; empty when capture is off) |
| `GET /captures/:file` | The log (`text/plain`) |
| `DELETE /captures/:file` | `{}` |

## Events

| Method and path | Query | Response |
|---|---|---|
| `GET /events` | `Last-Event-ID` header or `?lastEventId` | Server-Sent Events. First a `hello { lastId }`, or with a resume id a `resume { complete, lastId }` followed by the missed events. `complete: false` means the in-memory ring (1000 events) no longer reaches back that far: reconcile from `GET /games?afterId=` |
| `GET /events/since` | `?afterId` (default: newest) | `{ events, complete, lastId }` for polling clients |

Each event: `{ id, type, at, data }`.

| `type` | `data` |
|---|---|
| `game.scored` | `{ gameId, roomId, outcome, ref }`. `ref` is the room roster's ref, or `null` |
| `game.opened` | `{ roomId, gameId, hostPlayerId, game, started }` |
| `game.changed` | same as `game.opened` (for example the host started the game) |
| `game.closed` | `{ roomId, gameId }` |
| `player.banned` | `{ playerId }` |
