# metaserver

A Node/TypeScript port of the Myth II Bungie.net-style metaserver from mythserver_rev74. Implements the full
login-to-room-to-game loop: real accounts with password authentication, a room daemon with chat and admin commands,
hosted games with Elo-style scoring, cross-room game search, buddy lists, order (clan) queries, film recording for Myth II
1.8.x hosts, and a JSON API for a website or other tools to read and drive it. See [COMMANDS.md](COMMANDS.md) for the
`webadmin` command reference.

Node built-ins only at runtime (`node:net`, `node:http`, `node:sqlite`); the dev dependencies are TypeScript and tsx.
Licensed under the [MIT licence](LICENSE).

## Quick start

```bash
nvm use                # Node 26 (LTS): the database is node:sqlite
npm install
cp .env.example .env   # every variable is optional; read it for the ports and the API
npm run db:setup       # creates the server's tables (also done when the server starts)
npm run dev
```

Ports: 6321 player login, 6322 binary web admin, 6323 room link, 7980 game search, 6335+ one per room, 6330 the JSON API
(off until `API_TOKEN` is set). The binary web admin and the room link only accept `TRUSTED_NETWORKS` (loopback by default).

## The JSON API

`API_TOKEN` (at least 32 bytes) turns on `/api/v1`; every request sends `Authorization: Bearer <token>`. It listens on
`127.0.0.1:6330` unless `API_HOST` says otherwise. Players, orders, rankings, score history, games, rooms (including
rosters and map score factors), MOTD and minimum versions, the web chat, films and captures, and an event stream. The
contract is in [src/types/api.ts](src/types/api.ts); every endpoint is listed in [API.md](API.md).

### Generating an API key

The key is a random secret you make yourself: `openssl rand -hex 32`, set as `API_TOKEN` in `.env`. The full steps (set, check, rotate) are in [API.md](API.md#generating-an-api-key).

## The database

One SQLite file (`DATABASE_PATH`, default `data/metaserver.db`, WAL mode). The server creates and migrates only its own
tables (`npm run db:setup`, version in `schema_versions`), so a website can share the file with tables of its own.

## Layout

```
src/
  types/            all shared interfaces/enums, one file per subsystem (import from `types`)

  protocol/         wire format of every socket
    packets.ts         userd login protocol bodies
    roomProtocol.ts    client<->room bodies (chat, games, player list)
    binary.ts          byte-level read/write helpers
    shortHeader.ts     4-byte header codec, shared by:
    roomLink/            the userd<->roomd protocol
    webAdmin/             the webadmin<->userd protocol
    gameSearch/           the roomd<->game-search protocol
    sessionEncryption.ts  "_MYTHDEV" session-key handshake
    constants.ts          wire constants, server-message table, application types

  net/              packet framing over raw TCP, trusted-network allow-list
  auth/             password challenge schemes, encryption at rest (and the password-key
                    rotate/decrypt command), salts, login tokens
  db/               player/order/MOTD/room-directory storage, ranking

  server/           userd_new + game_search_new equivalents (login, room registration, web
                    admin, cross-room game search
  rooms/            roomd_new equivalent (chat, commands, games);
                    also Films rooms' film building/saving (filmFile.ts, filmStore.ts)
  api/               the JSON API (/api/v1): bearer-token HTTP listener, routes per group, the event feed
                     (Server-Sent Events)
  webadmin/          webd_new equivalent: the `webadmin` CLI (cli.ts, webdClient.ts) and the room chat the
                     web's members use (webRooms.ts)
  process/           crashes and restarts: fatal handler, event-loop watchdog, event-loop delay
                     log, listener self-check, crash record, the restart
  client/            interactive test client
  index.ts           userd entry point (installs the crash handling, then startMetaserver())
  debug.ts           DEBUG=true verbose packet logging (per-packet lines and hex dumps)
  trafficCapture.ts  TRAFFIC_CAPTURE=true: all server traffic to data/captures/ (COMMANDS.md)

test/
  unit/              pure-function tests, mirroring src/'s layout
  functional/        full login/room/game-search/web-admin/API flows and hardening checks over real sockets
  helpers/           test harness: temp-dir DbContext + dynamic-port servers (API included), a
                     promise-based protocol client, and full login/room-join flow helpers
  fixtures/films/    a real Myth II 1.8.5 film stream and saved films
  fixtures/process/  a child process the watchdog test blocks and expects killed

scripts/             run-tests.ts (npm test), dbSetup.ts (npm run db:setup), seedDatabase.ts (npm run
                     db:seed), generatePasswordKey.ts (npm run password-key:generate)
```

## Documentation

| File | What |
|---|---|
| [COMMANDS.md](COMMANDS.md) | the `webadmin` CLI and operator commands, every environment variable in context |
| [API.md](API.md) | the JSON API: key, endpoints, event stream |
| [DEVIATIONS.md](DEVIATIONS.md) | where this server deliberately differs from the original C server |
| [docs/hosting-digitalocean.md](docs/hosting-digitalocean.md) | running it on a small VPS with Docker |

## Security

The player ports are public by design. The room-link, binary web-admin and game-search ports and the JSON API are for
trusted hosts only: leave them on loopback or a private network and set `TRUSTED_NETWORKS`. To report a vulnerability,
open a private security advisory on the repository rather than a public issue.

## Contributing

Issues and pull requests are welcome. Run `npm test` before sending a change; a new packet, handler or API route comes with
a test (round-trip for wire formats, a real-socket functional test for server behaviour).

## Tests

`npm test` typechecks `src/`, `test/` and `scripts/`, then runs every `*.test.ts` with Node's built-in test runner.
