# Deviations from the original server (mythserver_rev74)

This TypeScript server is a from-scratch port of `mythserver_rev74` (the C `userd_new`, `roomd_new`, `game_search_server` and `webd_new`). Wire behaviour towards the Myth clients is kept the same unless listed here. Each row says what differs and why.

## 1. Architecture

| Area | Original | Here | Why |
|---|---|---|---|
| Processes | `userd_new`, `roomd_new` (one per room set), `game_search_server`, `webd_new` daemon | One Node process: userd, every room, game search. `webadmin` is a one-shot CLI | Simpler deployment; the room link is just a socket, so rooms connect to `127.0.0.1` in the same process. Rooms on another machine are no longer possible |
| Room directory | `config/rooms.lst` | `rooms` table in SQLite | The database is the whole configuration; rooms start at boot and immediately when added |
| Room ports | `6335 + position in rooms.lst`, skipping busy ports | `ROOM_BASE_PORT + room id`; a busy port is an error, the room retries with backoff | Ports stay the same across restarts, so they can be forwarded through NAT |
| Room address | The address `roomd_new` connected from | Always `127.0.0.1` internally; clients get `ADVERTISED_HOST` (or the interface they reached userd on) in the room list | In-process rooms would otherwise advertise loopback |
| Room ids | Dynamic assignment, queuing for a full slot | Static ids from the database | Not needed with a database-driven directory |
| Storage | Flat binary files | SQLite (`node:sqlite`), WAL, real columns | Atomic writes, queryable, no custom file format |
| Passwords | Plaintext | AES-256-GCM at rest, key outside the database; `PASSWORD_ENCRYPTION_ENABLED=false` restores plaintext | A leaked database file does not leak passwords. Nothing changes on the wire |
| IPv6 | IPv4 only | Dual-stack; an IPv6 peer maps to a stable 32-bit value so its token still validates | Real clients connect over IPv6 |
| Dependencies | C + libc | Node built-ins only at runtime | Easy to audit and host |

## 2. Network and security

| Area | Original | Here | Why |
|---|---|---|---|
| Source gate | Room-link and web-admin accept the host's /24 | Loopback by default, extra subnets via `TRUSTED_NETWORKS` | Explicit configuration instead of deriving the subnet from `USERD_HOST` |
| Login salt | Can pick a salt byte equal to a password byte, so the MD5 challenge can hash an empty tail | The salt never contains a byte equal to the password byte at that position | Closes a hole where `md5("")` matches |
| Salt source | Weak PRNG | CSPRNG | Predictable salts weaken the challenge |
| Token layout | Platform-native struct | Big-endian layout of this port, with extra bytes for demo flag, game and minimum client version | Portable; the security model (IP-pinned, no MAC, 2-day expiry) is unchanged |
| Login throttle | Attempt limit | Per-name limit; the account's own last login address is exempt; at most 8 unauthenticated sockets per host on the login and room ports | Stops idle sockets and password guessing without locking out the owner |
| Output buffers | A client whose 64 KB / 16 KB queue overflows is dropped | Disconnect above 256 KB (userd) / 64 KB (room) unsent | Bounded memory per connection |
| Packet handlers | A bug can take the process down | A handler that throws drops only that connection | Availability |
| Field lengths | `strncpy` into fixed buffers, tail of an over-long field becomes the next field | Same limits (login/password 15, order name 31, url/email 127, motto 511); fields are still split on the real NULs | Same visible limits without the framing quirk |

## 3. Protocol encodings

| Area | Original | Here | Why |
|---|---|---|---|
| Web-admin socket | Host byte order, 15 named response types | Big-endian like the rest of the wire; one generic response wrapper (type = command + 101) | The original's order is platform dependent; the on-wire result is the same for the CLI |
| Game-search packets | Own bodies | Ids coincide with the original's 0-3, bodies are this port's encodings | Only rooms speak it |
| Game-search query | Writes `game_scoring` into the `game_type` slot, duplicates a field at the tail | Separate fields; `game_scoring` is filtered on, `game_type` is carried but not filtered | Avoid reproducing a real bug; filtering on `game_type` could hide every game |
| Game-search matching | First match case-sensitive substring, later ones whole-string | One case-insensitive substring rule for name and map | Consistent behaviour; partial names find all matches |
| Game-search results | Up to 6 (off by one, writes past the array) | At most 5 | Memory safety |
| Game-search index | Keyed by creating player id, never expires | Keyed by `(roomId, gameId)`, dropped when the registering room disconnects | No collisions, no stale games after a crash |
| Game data | Header and names | The whole game-data blob | The client needs it |
| Demo rooms | n/a | Rooms 55/56; a demo client or demo room is never scored; other rooms' games are hidden from demo askers | Support the demo client |
| Games | Myth 1, 2, Marathon | `MYTH1`, `MYTH2`, `MYTH3`; a Marathon login is an unknown application and is disconnected | Marathon dropped |

## 4. Rooms and room list

| Area | Original | Here | Why |
|---|---|---|---|
| Room list filtering | Userd sends the raw list, rooms filter per client | Userd filters per player and sends each room one list per player; guests keep their login-time list | Userd already holds every filter input |
| Staff | The admin/employee bypass is computed then overwritten with false | Staff skip the caste, country and roster checks and see hidden rooms (application check and the 24-room cap still apply) | Admins need to reach every room |
| Tournament rooms | `troomN` files | A room with a roster (`room_rosters`) admits only its players; without a roster a flagged room admits nobody but staff | Generic hook for an external owner; the original opened the room when its file was missing |
| Per-room player limit | One global maximum | Per-room `maximum_players` (falls back to `MAXIMUM_PLAYERS_PER_ROOM`) | Different room sizes |
| Ranked-room rules | Only the client's dialog checks them | The room enforces them (time limit at least 10800 ticks, forbidden option flags); a breaking game is unranked | Clients can be modified |
| Bans | Refuse the next login | A ban also removes the player from their room at once (kick to every room); an old token is kicked on room entry | The ban takes effect immediately |
| Minimum client version | Checked at login only (tokens last 2 days) | Re-checked at room login; versions are pushed to rooms on change | A token would otherwise outlive a raised minimum |
| Presence | Partial | Online buddies get unsolicited list refreshes and "wants to be your buddy" notices; online order members get the full roster on enter/leave | Matches the client's expectations |
| Chat | Client's screen name | Chat keeps the Myth screen name; films and mute flags per room | Parity with the client's display |
| Resilience | Rooms die with their process | A room whose listener fails restarts with backoff (5 s doubling to 5 min); one room can be restarted alone | Stability |
| Films | n/a | A room's `films` flag makes a Myth II 1.8.x host stream its game; the room saves it | New feature |

## 5. Scoring and ranking

| Area | Original | Here | Why |
|---|---|---|---|
| Points | First place +3, last -1, others 0 | Elo-style rating change per bucket (team strength from rating, size and a divisor from the average of active players) | Rewards beating stronger opponents |
| Unranked rooms | Practice | Normal games score the same way into the unranked bucket | Unranked play still counts somewhere |
| Score sets | One set per player | One set per game (`MYTH1/2/3`), a game scores into its host's set | Games are separate ladders |
| Ranked games | Any | Need enough finishers (`too_few_players` otherwise) | Avoid farming |
| Rerank | Every 2 hours | Every 15 minutes, in chunks so the loop is never blocked; also refreshes the Elo averages | Fresher castes; a pass is cheap |
| Caste push | Told to the player only | Broadcast to the whole room | Everyone sees the new caste |
| Tournament bucket | Per tournament file | Bucket -3; a game in a roster room is judged against the roster (outsiders, mixed or repeated teams discard it) | Generic roster rules |
| Map factor | n/a | `map_score_factors`: ranked games on a map in a window score times a factor | Lets an operator feature a map |
| Extra stats | Damage | Also units killed and lost per bucket | Kill ratio |
| History | None | A revision per changed bucket per write (cause, game, actor) and a daily rank snapshot | Progress charts and audit |
| Stats dialog | Built in the rank pass | Server-wide part computed once per game per rerank; the player's own scores stay live | Same data, no per-request cost |
| Order expiry | Daily sweep | Same rules; can be disabled with `ORDER_EXPIRY_ENABLED` | Operator choice |

## 6. Web-admin socket and CLI

| Area | Original | Here | Why |
|---|---|---|---|
| Daemon | `webd_new` stays connected | `npm run webadmin` is a one-shot command | Nothing needs a persistent daemon |
| Failure text | Prints only `failure` | Prints the reason after `failure`; usage names the arguments; a closed connection ends at once instead of waiting 20 s | Better diagnostics |
| `jo` (join order) | Silently moves a player already in an order | Refuses: leave the order first | Avoids unintended moves |
| Everything else | | Replies, order of checks and messages match the original, including `nu` failing with id -1, `la` rejecting a duration of 0 or less, `ua` resetting both fields to 0 and `rg` rejecting an out-of-range game type | Compatibility |

## 7. Additions (not in the original)

| Feature | Notes |
|---|---|
| JSON API (`/api/v1`) | Bearer-token API on its own port (loopback by default) used by the web; status, players, orders, games, scores, rooms, rosters, map factors, chat, files and an event stream |
| Event feed | In-memory ring (SSE with `Last-Event-ID`) for `game.scored`, `game.opened`, `game.changed`, `game.closed` |
| Web room chat | A logged-in player chats in a room as a real room member (`(web)` after the name) that game clients see; a game login evicts the same account's web member |
| Crash handling | Fatal handlers, event-loop watchdog, listener self-check, crash records, crash-loop halt, restart under a supervisor |
| Traffic capture | Optional recording of all traffic for debugging |
| Schema ownership | The server creates and migrates only its own tables (`db:setup`), versioned in `schema_versions` |

## 8. Not ported (dead in the original)

The update-server protocol and `player_search_packets` (never used), SLIP/FTP helpers, `_url_packet`, `_data_chunk_packet`, `_patch_packet`, `_update_info_packet`, `_rs_public_announcement`, `_rs_ban_player`, `_rs_update_ranking`, `_rs_send_status`/`_rs_status`, the games log, `order_stats.c`, the Elo code in `stats.c`, the stats-export timer, the room-wide squelch flag and file locking.

## 9. Known client limits

"Go To" (Find Player, the Buddies and Order tabs, joining a game in another room) crashes the Myth II 1.8.5 client: it switches rooms outside the dialog's modal loop and calls a NULL idle proc. It happens before any server reply, so the server cannot prevent it; the room selector works.
