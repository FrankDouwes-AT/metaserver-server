# Commands reference

Every command a person can run against this metaserver, grouped by who can run it. "Precise"
means: exact syntax, exact effect, and exactly which process/protocol handles it - if a
detail was simplified or adapted from the original mythserver_rev74 source, that's called
out inline (see [DEVIATIONS.md](DEVIATIONS.md)).

## Roles

| Role | Who | Where they act |
|---|---|---|
| **Guest** | Anyone, no account (`username = "guest"`) | Player login, room chat, hosting games |
| **Registered player** | Has an account (created by an operator via `webadmin nu`, or by the player on the public site's `/register`) | Everything a guest can do, plus a persisted identity, buddy list, ranked score, optional order (clan) membership |
| **Room admin** | A registered player whose `PlayerRecord.isAdmin` flag is set | Everything a registered player can do, plus the admin-only chat commands (`.gag`, `.kick`, `.mute`, `.announce`) in every room |
| **Server operator** | Whoever runs the `userd`/room processes and has access to the web-admin port (`webadmin` CLI) and the server's environment/CLI flags | Account and order administration, MOTD, server configuration |

There's no in-protocol way to grant the admin flag, and no binary `webadmin` command for it -
an operator toggles it (and the Bungie-employee flag) with the Set/Unset buttons on the HTML
admin UI's `/players` page (see §4b). The original didn't expose one either, as far as this
port's research could tell.

---

## 1. Player login handshake (userd, port 6321 by default)

Not "commands" in the interactive sense, but this is the sequence every client (including
[testClient.ts](src/client/testClient.ts)) goes through before doing anything else.

1. Client sends `_login_packet` with a `username`. `username = "guest"` (case-insensitive)
   logs in as a guest with no password; anything else is looked up as a registered account.
2. Registered accounts: server sends `_password_challenge_packet` (a salt + encryption
   type), client answers with `_password_response_packet` (the password encrypted the way
   the challenge asked for).
   One wrong answer disconnects the client immediately (`MAXIMUM_BAD_LOGIN_ATTEMPTS = 1`,
   matching the original).
3. Server sends `_send_versions_packet`; client answers `_version_control_packet` (its
   patch number must be `>= 3`).
4. Server sends `_user_successful_login_packet` (containing a 32-byte token used to log into
   a room next) and `_room_list_packet` (the rooms available to this client, filtered by
   application/caste/country and tournament rooms, sorted, at most 24).
   A tournament room is shown only to the players of the tournament assigned to it (entrants
   while it is announced, the frozen roster while it runs; nobody once it ended or while none is
   assigned); a maximum caste below 0 or below
   the minimum hides any room.
   Admins and Bungie employees skip the caste, country and tournament checks and see every
   room for their game (a deliberate deviation from the original).

## 2. Room chat commands (any room, once logged in)

Typed as a chat message starting with `.` in any room, in the game or in the site's room chat (`/rooms`, where a click on a name in the player list selects it). Ported from
`room_new/remote_commands.c`; how it differs from the original is in [DEVIATIONS.md](DEVIATIONS.md). As in the
original, commands that need a target act on **the player you've clicked** in the Myth
client's player list (the chat packet's `selected_player_id`); there's no syntax for naming
one. With nobody selected they reply "You must first select a player by clicking on their
name." In the test client, `select <name>` stands in for the click.

Commands are matched by **case-sensitive prefix**, like the original's `memcmp`: `.HELP` is
ordinary chat, and `.helpme` runs `.help` with `me` left over, which `.help`, `.time` and
`.caste` answer with "I'm sorry, I didn't understand your command. Please try again."
Everything after the command name goes to the command unchanged, leading space included.

If a non-admin issues an admin-only command, it is **not** run and **not** reported as an
error - it's silently broadcast as ordinary chat text instead. This is a faithful
reproduction of the original's behavior, not a bug in this port.

"Admin" here means `PlayerRecord.isAdmin` specifically, for `.gag`, `.kick`, `.mute` and `.announce`
alike. Unlike the room-list bypass (§1, "Admins and Bungie employees skip..."), the separate
Bungie-employee flag does **not** grant access to any admin-only chat command - a Bungie
employee who isn't also flagged as admin has these silently fall through to plain chat, same
as any other player.

| Command | Who | Syntax | Effect |
|---|---|---|---|
| `.help` | Everyone | `.help` | Privately lists every command available to you as `.<command> - <description>` (admin commands only appear if you're an admin). |
| `.time` | Everyone | `.time` | Privately reports the server's local time as `HH:MM:SS <zone>` (the zone is Intl's short name, e.g. `GMT+2`, where the original's strftime prints `CEST`). The server reads its own clock, so every player sees the same time wherever they are. It uses the server process's timezone; set `TZ` when starting the server to pin one (e.g. `TZ=Europe/Amsterdam npm run dev`). Time only, no date, as in the original. |
| `.caste` | Everyone | `.caste` | Privately reports the selected player's caste as `User's caste (<game>): <n> - <name>` (the game they run: Myth TFL, Myth II or Myth III; Myth TFL is Myth I) (Dagger, Kris Knife, ... Comet - ). Guests show as caste 0 (Dagger); the original reports "Unknown Caste" for them (its default caste is `NONE`). Caste 5 is "Crossed Axes"; the original's switch misses it and says "Unknown Caste". Caste is cached at room login and doesn't update after a scored game until the player rejoins. |
| `.message` | Everyone | `.message <text>` | Sends `<text>` (with its leading space, as in the original) as a private message to the selected player, in your primary color, with an echo back to you. Works while you're gagged and reaches a deaf player, as in the original. |
| `.gag` | **Admin only** | `.gag` or `.gag off` | Mutes/unmutes the selected player and replies "Player was successfully gagged!"/"un-gagged!". While gagged, anything they try to say is replaced with "You have been gagged." (sent only to them). Only exactly `.gag off` un-gags. |
| `.mute` | **Admin only** | `.mute` or `.mute off` | Mutes/unmutes the whole room (no selected player needed). While muted, non-admins' room chat and whispers are replaced with "This room is muted." (sent only to them); admins, `.message` and `.` commands still work. Everyone gets a notice on each change, and players joining a muted room are told. A gag's notice wins over the mute's. Saved in the database (`rooms.muted`), so it survives a room restart. The web admin's Rooms page has a Mute/Unmute button that does the same. Only exactly `.mute off` unmutes. |
| `.kick` | **Admin only** | `.kick [reason]` | Sends the selected player `_you_just_got_blammed_sucka_packet` with the reason, disconnects them, and replies "Player was successfully kicked!". The original drops them at its next idle pass rather than right away. |
| `.announce` | **Admin only** | `.announce <text>` | **Not part of the original** - this port's own addition. Unlike every other command here, it has no target and isn't limited to your own room: `<text>` (trimmed, no leading-space quirk to match since there's no original byte layout) is sent to everyone in **every** currently-connected room, right now, the same way the webadmin `an`/`announce` command does. Replies "Announcement sent." privately. With no text: "I'm sorry, I didn't understand your command. Please try again." |
| `.whereami` | Everyone | `.whereami` | Privately reports `You are currently in room <name>.`, the name coming from the original's `room_names[]` table (30 names) plus rooms 30-54 named after the flag on their banner in the retail room art and `unused` for 55-85 (86 slots, ids 0-85), by room id ("Ash" for room 0, "Bagrada", ... "The Cloudspine"; [src/rooms/roomNames.ts](src/rooms/roomNames.ts)). A room id past the table shows as its number. |
| `.gameinfo` | Everyone | `.gameinfo` | Privately reports the first hosted game in the room as three lines: `Game name:`, `Game map:` (both read from the game data, `room_new/games.h`) and `Game created by:` with the host's screen name. With no games: "There are no available games in this room." |

"Privately" means the reply is sent only to you, as a chat message from `Server`, never
broadcast to the room.

## 3. Room lobby actions (any room, once logged in)

Not chat commands - separate packet types, sent automatically by a real client's UI. In the
test client's REPL these map to plain typed commands (see §5).

| Action | Packet | Effect |
|---|---|---|
| Create/update a hosted game | `_create_game_packet` | Starts hosting a game in the current room (or updates the one you're already hosting - you can only host one game at a time). Broadcasts an `_game_list_packet` update to everyone in the room. Hosting doesn't make you deaf; see `_set_player_mode_packet` below. |
| Remove your hosted game | `_remove_game_packet` | Stops hosting; broadcasts a `_game_list_packet` delete. Only the game's host can do this; from anyone else it's ignored. |
| Report your game's roster | `_game_player_list_packet` | Tells the room who's actually in your hosted game. |
| Start your game | `_start_game_packet` | Marks your hosted game as started. Host only. The game's time limit isn't stored, so the game list never shows time remaining. |
| Reset for a new round | `_reset_game_packet` | Clears the "started" state (used for Myth's multi-round tournament games). Host only. |
| Go deaf / listen again | `_set_player_mode_packet` | Mode 1 (deaf) or 0 (listening). A real client goes deaf when it leaves the lobby for a game, and back to listening when it returns. A deaf player gets none of the room's pushes: chat, whispers, player and game list updates, notices and `.command` replies, or query replies. They aren't pinged either, and are dropped after 7 minutes with nothing received from them. Any other mode disconnects you. . |
| Report a game's result | `_game_score_packet` | The real client's body (game id + standings). Only a logged-in member of the game's roster may report, once per round, and the game is scored only when two real accounts' reports agree on the result, the teams and each team's place. userd then scores it with the Elo-style rules in  (a win +3 to +32, a loss -1 to -16, never below 0; only normally ended games of at least 2 minutes change points) and stores the game and every change. A normal game in a ranked room changes every roster player's ranked score, total and game type; one in an unranked room changes their unranked score alone; an order game (ranked or unranked room) scores the orders on the teams instead of the players. Games in a tournament room or a demo room, or with a demo client on the roster, aren't scored or stored. Ranks/castes aren't recomputed here: like the original, that happens once at startup and then every 15 minutes (the original: every 2 hours). Afterwards each player's room is sent their stored caste; if it differs from what the room has, the player and everyone else in the room see the new caste.  and . |
| View a player's stats ("Stats" button) | `_player_info_query_packet` / `_player_info_packet` | Requests another player's detailed win/loss/points/games-played breakdown (overall and per game type).  - byte-exact wire format, confirmed and corrected against a real client. |
| Add/remove a buddy | `_update_buddy_packet` / `_update_player_buddy_list_packet` | Adds or removes one player from your buddy list (one-sided - no accept step: they show as Active if they already have you as a buddy, else Unacknowledged). Replies with your refreshed buddy list; if the other player is online anywhere, they get their own refreshed list plus a "wants to be your buddy!" / "no longer wants to be your buddy ..." notice. |
| Edit your player info (Player Info dialog) | `_update_player_information_packet` | Saves your city, state, country and quote to your account (each truncated to the maximum description length). No reply. |
| View your buddy list | `_buddy_query_packet` / `_buddy_list_packet` | Replies with every buddy on your list and their current room (0 if offline). |
| View your order's members | `_order_query_packet` / `_order_list_packet` | Replies with every account in your own order (clan), online or not. |
| Search for a player by name | `_player_search_query_packet` / `_player_search_list_packet` | Replies with every currently-*online* account whose login or display name contains the search string (capped at 50 results) - offline accounts never match, matching the original exactly (unlike order-member lookup and the buddy list, which do include offline members).  for why this - not a standalone daemon - is the real client-facing search feature, and for a real client crash this port hit by getting this wrong at first. |
| Find a game ("Find Game") | `_game_search_query_packet` / `_game_list_pref_packet` | Searches hosted games in **every** room, not just yours, and replies with up to 5 matches in `_game_list_packet`'s format. The filters are: a game-name and a map-name substring (case-insensitive), the game type (`s_game_scoring`, or -1 for any), and required/despised/don't-care for unit trading, veterans, teams, alliances and enemy visibility (the overhead-map option). No reply at all if nothing matches, matching the original.  for the exact rules and how they differ from the original. |

## 4. Server operator: account/order administration (`webadmin` CLI)

This port's stand-in for the original's `webd_new` tool - a one-shot CLI that talks to
userd's web-admin port (6322 by default, **no authentication on the connection itself** -
whoever can connect to it can run any of these). Like the original, it only accepts
connections from trusted source addresses: loopback by default, plus whatever
`TRUSTED_NETWORKS` adds (see §5). That's an allow-list, not authentication, so keep the port
off public interfaces.

```bash
npm run webadmin -- <command> <args...>
```

(or, against a running compiled build: `USERD_WEB_PORT=6322 node dist/webadmin/cli.js <command> <args...>`)

| Short | Long | Args (in order) | Effect |
|---|---|---|---|
| `qm` | `query_motd` | *(none)* | Prints the current message-of-the-day. |
| `cm` | `change_motd` | `<motd> [push]` | Sets the message-of-the-day and pushes it live to every currently-connected room. Only affects the **next** player who logs into a room - players already in a room are not chat-broadcast the change (matches the original; ). The optional trailing `push` argument (any value - **not part of the original**, ) also delivers the new MOTD to everyone already in a room, right now; omit it and `cm` matches the original exactly. |
| `nu` | `new_user` | `<login> <password>` | Creates a new player account. Prints the newly assigned `player_id`. Fails if `<login>` is already taken. |
| `cp` | `change_password` | `<login> <new_password>` | Overwrites that account's password. No proof of the old password is required (matches the original - this command is only as safe as the web-admin port itself). |
| `co` | `create_order` | `<order_name> <maintenance_password> <member_password> <url> <contact_email> <motto>` | Creates a new order (clan). `maintenance_password` gates `uo`/`bp`; `member_password` gates `jo`. |
| `jo` | `join_order` | `<order_name> <member_password> <login> <password>` | Adds `<login>`'s account to the order, if `<member_password>` matches the order and `<password>` matches the account. Refused once the order has 16 members (`MAXIMUM_ORDER_MEMBERS`), like the original, and (unlike the original) refused if the account is already in an order. |
| `lo` | `leave_order` | `<login> <password>` | Removes `<login>` from whatever order it's in, if `<password>` matches the account. |
| `uo` | `update_order` | `<order_name> <maintenance_password> <member_password> <url> <contact_email> <motto>` | Rewrites an order's member password/url/contact email/motto, gated by the **current** maintenance password. (The maintenance password itself can't be changed this way - matches the original's field set.) |
| `qo` | `query_order` | `<order_name>` | Prints the order's member password, url, contact email, and motto. **No password required to run this** (matches the original). |
| `bp` | `boot_player_from_order` | `<order_name> <maintenance_password> <login>` | Removes `<login>` from the order, gated by the maintenance password. Fails if they're not actually a member. |
| `la` | `lock_account` | `<ban_duration_seconds> <login>` | Bans the account for `<ban_duration_seconds>` seconds from the moment the command runs. A banned account is rejected at login (with an automatic unban once the duration has elapsed - ). A duration of 0 or less is rejected with "invalid ban duration", as in the original. There's no permanent ban; use a very long duration. |
| `ua` | `unlock_account` | `<login>` | Clears a ban immediately, regardless of how much time is left, and resets the stored ban time and duration to 0. |
| `ra` | `reset_account` | `<login>` | Zeroes that account's ranked/unranked scores in **every game** (wins, losses, points, etc. - not its login, password, or order; the HTML admin can reset one game). Other players' ranks/castes aren't recomputed until the next 15-minute pass, as in the original. |
| `rg` | `reset_game_type` | `<orders> <type>` | Zeroes game type `<type>` (0-15) for **every order** if `<orders>` is nonzero, or for **every player** if it's 0 - a selector, not an order id, matching the original. Only that one game type's bucket changes, in **every game's** sets; the overall ranked score is left alone. Ranks/castes are not recomputed until the next 15-minute pass, as in the original. Fails for a game type outside 0-15, or when there are no orders (or players) at all. . |
| `ro` | `reset_order` | `<order_name>` | Zeroes an order's ranked/unranked scores entirely (all game types, all games). |
| `an` | `announce` | `<message>` | **Not part of the original webd_new** - this port's own addition. Sends `<message>` to every player already in every currently-connected room, right now - unlike `cm`/`change_motd` above, nothing is stored, so a player who joins afterwards never sees it. |

Every command prints `success` or `failure`. After `success`, `qm`/`nu`/`qo` print what came
back (the MOTD, `player_id: <id>`, or the order's details). After `failure`, the server's
reason is printed on the next line when there is one; the texts are the original userd's
(e.g. "could not find a player with that login name"). A failed `nu`, `qo` or `rg` has no
reason, as in the original. Other errors, all as the original `webd_new` prints them:
`error: <cmd> is not a valid command`, `error: command <long> takes <n> arguments` (for `cm`'s
optional `push` argument, this port's own addition, the message instead reads "takes 1 to 2
arguments"), `error: can't connect to socket` (these three exit 1), `error: timed out while waiting for
response from userd` (no reply within 20 seconds), `error: received the wrong type of
response` and `error: received an unknown packet type`. Once the request has been sent, the
exit code is 0 whatever the outcome, like `webd_new`'s.

## 5. Server operator: running the server

```bash
npm install
npm run dev           # everything
npm run dev    # userd: player login (6321) + room-link (6323) + web-admin (6322) + game search (7980) + every room, all in one process
npm run dev:client -- [--demo] [host] [port] [username] [password]   # test client (--demo: log in as a demo client)
npm run webadmin -- <command> <args...>                       # account/order administration
npm run db:seed                                                 # replaces the database with 116 demo players, 8 orders and 2 extra rooms (passwords encrypted with the server's key)
npm run password-key:generate                                   # prints a new PASSWORD_ENCRYPTION_KEY
npm run password-key:rotate                                     # server stopped: re-encrypts the stored passwords under a new key (below)
npm run password-key:decrypt                                    # server stopped: stores them in plaintext again (then set PASSWORD_ENCRYPTION_ENABLED false)
npm test                                                        # typecheck + full test suite
```

`npm run build` compiles to `dist/`; `npm run start` and `start:webadmin` run the compiled output.
 for this project's testing conventions.

Environment variables (all optional, shown with their defaults - see
[.env.example](.env.example) for the same list with fuller descriptions, in a copy-to-`.env`
form):

| Variable | Default | Used by | Meaning |
|---|---|---|---|
| `USERD_PORT` | `6321` | userd | Player login port. |
| `USERD_ROOM_PORT` | `6323` | userd | Room-link port (rooms register/report status here - in-process now). |
| `USERD_WEB_PORT` | `6322` | userd, `webadmin` | Web-admin port. |
| `GAME_SEARCH_PORT` | `7980` | userd | Game-search daemon port (the cross-room "Find Game" index). In-process; every room connects to it over localhost. Matches the original's `DEFAULT_GAME_SEARCH_PORT`. |
| `TRUSTED_NETWORKS` | unset (loopback only) | userd | Extra source addresses allowed to connect to the room-link (6323), web-admin (6322) and game-search (7980) ports, as a comma- or space-separated list of IPv4 subnets (`a.b.c.d/nn`, or a bare address for one host) and/or the keyword `lan` (the /24 of each of this machine's non-internal interfaces, including VPN, docker and a VPS's public NIC: for a dev machine on a home network only, ). Loopback is always allowed. Any other peer is disconnected right after connecting, and a malformed entry stops startup. Player ports are never filtered. The equivalent of the original's `valid_remote_host` - . |
| `ADVERTISED_HOST` | unset (each client's own interface) | userd | IPv4 address to list rooms at in a remote client's room list. Every room runs in-process and registers over loopback, so without this each client is shown the address of the interface it reached userd on, which works on a LAN. Set it to the public address when clients connect through NAT/port forwarding. A client on this machine itself always gets `127.0.0.1`. A hostname, loopback or malformed value stops startup. New in this port: the original got the same effect from `USERD_HOST`, because each room process connected to userd at that address. Behind NAT, forward userd's port (6321) and the room ports too (see `ROOM_BASE_PORT`).  (G6). |
| `NEW_PLAYER_ROOMS` | `11,12` (Haven, Sanctuary) | userd | Room ids put first in the room list of a new player (a guest, or a caste from `NEW_PLAYER_MINIMUM_CASTE` to `NEW_PLAYER_MAXIMUM_CASTE` in `rooms/roomDefaults.ts`, currently Dagger to Sword and Dagger, 0-3) while they are live, allowed and not full, so the client (which tries the first room) lands them there; they also default to that caste range in the web admin register form. Empty turns the steering off. New in this port. |
| `LOGINS_CLOSED` | unset | userd | `true` rejects every login with the client's "temporarily down" message (server message code 1). New in this port. |
| `ALLOW_GUESTS` | unset (allowed) | userd | `false` rejects guest logins with the client's "does not allow guests" message (code 16). New in this port. |
| `DISABLED_GAMES` | unset (all games open) | userd | Games switched off, e.g. `MYTH1,MYTH3`: logins get the "temporarily down" message (code 1), the web chat refuses them and `/status` lists them for the website. |
| `MINIMUM_VERSION_MYTH1` / `_MYTH2` / `_MYTH3` | unset (no minimum) | userd | Seeds that game's minimum `applicationVersion` (1.8.5 sends 2185) only if the database has none yet; afterwards edit it on the web admin's General page (Client versions panel), which also tells every room. Lower clients get the "copy of Myth II is too old" message (code 2), at login and, with a token issued before the minimum was raised, when entering a room. A non-integer value stops startup. Replaces the removed `MINIMUM_APPLICATION_VERSION`. New in this port. |
| `ROOM_BASE_PORT` | `6335` | userd | Each room's player port is this plus its room id, so the default rooms (0-6, 11-12, 55-57) listen on 6335-6341, 6346-6347 and 6390-6392 at every start and can be forwarded through NAT. Matches the original's `FIRST_ROOM_LISTENING_PORT`. The original used each room's position in `rooms.lst` and moved on to the next port when one was busy. This port keys on the room id, so adding a room never shifts the others, and it never moves a room to another port: if the port is busy, that room logs an error and is tried again on the same port after 5 s, 10 s, 20 s ... (up to 5 minutes) while the rest start. The web admin refuses a room id whose port would be over 65535. `0` = OS-assigned ports that change at every start.  (G40). |
| `ROOM_PASSWORD` | `login` | userd | Shared secret a room must present to register with userd - matches the original's `-r` flag default. |
| `USERD_HOST` | `127.0.0.1` | `webadmin`, test client (positional arg instead) | Host to reach userd on. |
| `FILMS_DIR` | `<METASERVER_DATA_DIR>/films` | userd | Where Films rooms save their games' films (`.film` + `.json`). |
| `METASERVER_PLUGIN_FILE` | `plugin-template/metaserver` | userd | The Myth II metaserver plugin the web admin's Plugin page copies (§4b). In git; set this to use another. |
| `METASERVER_SUPERVISED` | unset | userd | `true` when docker or systemd starts the process again after it exits (both set it): turns on the Server page's Restart, a clean exit. Not for `npm run dev`: `tsx watch` restarts only on a file change, so the server would stay stopped. |
| `WATCHDOG_STALL_MS` | `30000` | userd | Milliseconds the event loop may be blocked before the watchdog records a `stall` and kills the process for its supervisor to restart; 0 = off. |
| `WATCHDOG_WARN_MS` | `2000` | userd | Blocking this long is logged as a warning (no kill); 0 = no warnings. |
| `LOOP_DELAY_LOG_MS` | `60000` | userd | Interval of the `event loop delay (last 60 s): p99 .. ms, max .. ms, mean .. ms` log line (how late a 10 ms timer fired, since the previous line); 0 = off. |
| `SELF_CHECK_INTERVAL_MS` | `30000` | userd | How often the main listeners are probed on loopback; 3 failures in a row of one end the process; 0 = off. |
| `PASSWORD_ENCRYPTION_KEY` | unset | userd, `db:seed`, `password-key:*` | Ignored when the code constant `PASSWORD_ENCRYPTION_ENABLED` (`src/auth/constants.ts`, default `true`) is off. Key the stored player and order passwords are encrypted with: 32 bytes as 64 hex characters or base64 (`npm run password-key:generate`). A malformed key, or one that doesn't match the database, stops startup. Back it up separately from the database: without it the passwords can't be read. . |
| `PASSWORD_KEY_FILE` | unset | userd, `db:seed`, `password-key:*` | A file holding that key, used when `PASSWORD_ENCRYPTION_KEY` is unset. With neither set, `<METASERVER_DATA_DIR>/password.key` is used, and created (mode 0600) when missing, with a startup warning because a copy of the data directory then holds both the key and the database. |
| `NEW_PASSWORD_ENCRYPTION_KEY` | unset | `password-key:rotate` | The key to rotate to. Required when the current key is `PASSWORD_ENCRYPTION_KEY` (so it is stored before the database depends on it; afterwards make it `PASSWORD_ENCRYPTION_KEY` and remove this). With a key file, optional: unset, a fresh key is generated into the file, and the old one is kept as `<file>.old-<key id>`. |
| `METASERVER_DATA_DIR` | `<project>/data` | userd, `password-key:*` | Where the SQLite database (`metaserver.db`) is read/written - this is also where the room directory lives now (the `rooms` table), there's no separate config file. |
| `MAXIMUM_PLAYERS_PER_ROOM` | `40` | userd | Player cap for every room that doesn't set its own Max Players when registered in the HTML web admin (the original sets it per room process with `-m`; porting-status.md G33). A new connection is refused once the room already has this many + 15 open connections (matching the original's `ROOM_PLAYER_LIMIT_SLOP`) - . Because half-open connections count toward that cap, one that hasn't completed room login within 30 seconds is dropped (a hardening deviation - the original never times these out;  G5). |
| `TRAFFIC_CAPTURE` | `false` | userd | `true` records all server traffic to disk, and relaxes a few checks for testing - see "Traffic capture" below. |
| `TRAFFIC_CAPTURE_DIR` | `<METASERVER_DATA_DIR>/captures` | userd | Where traffic capture files go. |
| `DEBUG` | unset | userd | Set to `true` for verbose logging: full packet hex dumps and decoded login/version/room-login field values (see [src/debug.ts](src/debug.ts)), and one line per web page request with its page cache lookups (see "Page cache" below). |

There is no interactive/stdin command interface on the server - matches the original, which
is also a pure daemon with no console command loop (see
). All server-side control happens
through the `webadmin` CLI, or the `/rooms` page for adding rooms (see §4b) - registering one
there takes effect immediately, no restart needed.

### Traffic capture (`TRAFFIC_CAPTURE=true`)

For watching exactly what a client (or an admin tool) does. Set `TRAFFIC_CAPTURE=true` in
`.env` and restart; the server prints `TRAFFIC_CAPTURE is on` at startup. Files go to
`TRAFFIC_CAPTURE_DIR` (default `data/captures/`), created on first use:

| File | What's in it |
|---|---|
| `<time>-userd-<n>.log` | one player's login connection (port 6321) |
| `<time>-room-<n>.log` | one player's room connection, chat and `.` commands included |
| `<time>-room-link-<n>.log` | one room's link to userd (6323): registration, status, buddy/order/info proxying, scores |
| `<time>-web-admin-<n>.log` | one binary web-admin (`webadmin` CLI) connection (6322) |
| `<time>-game-search-<n>.log` | one room's link to game search (7980) |

Each packet is a timestamped entry: direction (`<-` received, `->` sent), the packet type's
name and number, and a hex dump of its body. Player packets are dumped after session
decryption. `## ...` lines are notes (connected, closed, an unknown packet kept).

While it's on, some checks are relaxed so testing is easier:

- A player that sends an unknown packet type stays connected (it's logged), and a player
  connection whose bytes don't frame is kept and dumped raw from then on, instead of being
  dropped. The player sockets' packet size cap goes up to 1 MiB.
- The IP checks are off, so several clients can play from one machine: a room accepts a login
  token from any address, and failed logins are throttled per connection, not per address.

Captures contain everything, password responses and admin form fields included. Leave it off
on a public server, and clear `data/captures/` when you're done (it's never cleaned up).

## 6. Test client REPL (`npm run dev:client`)

Not part of the protocol - this is [src/client/testClient.ts](src/client/testClient.ts)'s
own interface for exercising the server interactively. Available once login completes:

| Command | Effect |
|---|---|
| `rooms` | Re-prints the room list from login. |
| `join <id>` | Connects to that room (using the token from login) and logs in. |
| `say <text>` | Broadcasts `<text>` to the room (or runs it as a `.command` if it starts with `.`, with no player selected). |
| `to <name> <text>` | Sends `<text>` as a whisper to `<name>`, with a local echo. |
| `select [<name>]` | Selects a player, as clicking them in the real client's player list does: `.<command>` lines then carry their id as `selected_player_id`, so `.kick`, `.gag`, `.caste` and `.message` target them. With no name, clears the selection. |
| `creategame <name> \| <map>` | Hosts a game (note the `|` separator between name and map; both default if omitted). |
| `searchgames <name> \| <map>` | Sends a `_game_search_query_packet` for games (in any room) whose name/map contain those substrings; either may be empty, so plain `searchgames` lists everything. Matches print as `[search]` lines. Prints nothing if there are no matches, since the server doesn't reply. |
| `removegame` | Stops hosting. |
| `startgame` | Starts your hosted game. |
| `players` | Lists everyone currently known to be in the room. |
| `games` | Lists every hosted game currently known in the room. |
| `keepalive` | Sends a `_keepalive_packet` (to the room if joined, else to userd). |
| `.<command> [args]` | Sends a chat command, targeting the `select`ed player. |
| `quit` / `exit` | Disconnects and exits. |
