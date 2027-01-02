/**
 * TCP port equivalent of userd_new (spaghetti/users_new/main.c) - the metaserver process
 * clients log in to first. Handles the full login handshake for both guest and real
 * accounts:
 *
 *   client -> _login_packet
 *   server -> _password_challenge_packet   (real accounts only)
 *   client -> _password_response_packet    (real accounts only)
 *   server -> _send_versions_packet
 *   client -> _version_control_packet
 *   server -> _user_successful_login_packet
 *   server -> _room_list_packet
 *
 * . Real accounts, rooms, buddy lists, etc. beyond the login handshake live in
 * RoomLinkServer/WebAdminServer/RoomServer.
 */

import { createServer, Server } from 'net';
import { captureThrottleHostKey } from '../trafficCapture';
import { ClientConnection } from './ClientConnection';
import { resolvedPort } from '../net/resolvedPort';
import type { DbContext } from './DbContext';
import { determineAuthenticationType, passwordsMatch } from '../auth/password';
import { generateSaltFor } from '../auth/salt';
import { generateAuthenticationToken, guestToken, withApplicationVersion } from '../auth/token';
import { ensureScoreSet, scoreSetFor } from '../db/scoreSets';
import { AUTHENTICATION_EXPIRATION_TIME, DEFAULT_LOGIN_POLICY } from '../auth/constants';
import { LoginThrottle } from '../auth/loginThrottle';
import { MAX_PENDING_CONNECTIONS_PER_HOST, PendingConnectionLimit } from '../net/pendingConnections';
import { banHasExpired, liftExpiredBan } from '../db/bans';
import { truncateLogin } from '../db/fieldLimits';
import { findPlayerAvailableRooms, roomListPlayerOf } from '../rooms/availability';
import { advertisedHostForClient } from '../net/advertisedHost';
import {
  APPLICATION_TYPE_BY_NAME,
  gameNameForApplicationType,
  GUEST_ACCOUNT_NAME,
  LOGIN_APPLICATION_IS_DEMO_FLAG,
  LOGIN_RESET_PLAYER_DATA_FLAG,
  TOKEN_FLAG_ALLOW_ALL_ROOMS,
  TOKEN_FLAG_DEMO,
  MINIMUM_PATCH_VERSION_REQUIRED,
  packetTypeName,
  SESSION_KEY_SIZE,
} from '../protocol/constants';
import {
  decodeLoginData,
  decodePasswordResponseData,
  decodeVersionControlData,
  encodePasswordChallengeData,
  encodeRoomListData,
  encodeServerMessageData,
  encodeUserSuccessfulLoginData,
} from '../protocol/packets';
import {
  decodeMythPlayerAppearance,
  decodeMythPlayerBuildVersion,
  encodeMythPlayerAppearance,
  encodeSetPlayerDataFromMetaserverData,
} from '../protocol/roomProtocol';
import { deriveSessionKey, generateDhKeyPair } from '../protocol/sessionEncryption';
import { debugLog } from '../debug';
import { ClientState, PacketType, ListVerb, ServerMessageCode, type LoginPolicy, type GameName } from '../types';
import type { PlayerRecord, RawPacket, ListenerErrorHandler } from '../types';
import { watchListenerErrors } from '../net/listenerErrors';

/** How long a connection may take to log in: 60 s. */
export const PRE_LOGIN_TIMEOUT_MS = 60_000;

export class UserServer {
  private readonly server: Server;
  /** Set by startMetaserver(): a listener error after listen goes to the fatal path (net/listenerErrors.ts). */
  onListenerError: ListenerErrorHandler | undefined;
  private readonly connections = new Set<ClientConnection>();
  private boundPort = 0;
  // Not in the original - see auth/loginThrottle.ts and.
  readonly loginThrottle = new LoginThrottle();
  /** A connection that hasn't finished logging in by then is dropped, so silent sockets can't pile up. */
  preLoginTimeoutMs = PRE_LOGIN_TIMEOUT_MS;
  /** Not in the original: sockets not logged in yet, at most MAX_PENDING_CONNECTIONS_PER_HOST per host (net/pendingConnections.ts). */
  readonly pendingConnections = new PendingConnectionLimit();
  /** Each pending socket's release (PendingConnectionLimit.admit), called at login or close. */
  private readonly pendingReleases = new Map<ClientConnection, () => void>();

  constructor(
    private readonly requestedPort: number,
    private readonly db: DbContext,
    /** Signs the authentication tokens this server issues (auth/token.ts); every room must verify with the same
     * secret (auth/tokenSecret.ts). */
    private readonly tokenSecret: Buffer,
    /** ADVERTISED_HOST, parsed - see net/advertisedHost.ts. Unset = each client's own
     * interface address. */
    private readonly advertisedHost?: number,
    private readonly policy: LoginPolicy = DEFAULT_LOGIN_POLICY,
  ) {
    // noDelay: no Nagle, so a small reply isn't held back waiting on the previous packet's ACK.
    this.server = createServer({ noDelay: true }, (socket) => {
      const release = this.pendingConnections.admit(socket.remoteAddress);
      if (!release) {
        console.warn(`[userd] refused connection from ${socket.remoteAddress}: ${MAX_PENDING_CONNECTIONS_PER_HOST} not logged in yet from that host`);
        socket.on('error', () => {});
        socket.destroy();
        return;
      }
      const conn = new ClientConnection(socket, (c, p) => this.handlePacket(c, p));
      this.connections.add(conn);
      this.pendingReleases.set(conn, release);
      console.log(`[conn ${conn.id}] connected from ${conn.remoteAddress}`);
      const preLogin = setTimeout(() => {
        if (conn.state === ClientState.LoggedIn) return;
        console.log(`[conn ${conn.id}] not logged in after ${this.preLoginTimeoutMs} ms, disconnecting`);
        conn.destroy();
      }, this.preLoginTimeoutMs);
      preLogin.unref();

      socket.on('close', () => {
        clearTimeout(preLogin);
        this.releasePending(conn);
        this.connections.delete(conn);
        console.log(`[conn ${conn.id}] disconnected`);
      });
      socket.on('error', (err) => {
        console.error(`[conn ${conn.id}] socket error: ${err.message}`);
      });
    });
    watchListenerErrors(this.server, 'userd', () => this.onListenerError);
  }

  private releasePending(conn: ClientConnection): void {
    this.pendingReleases.get(conn)?.();
    this.pendingReleases.delete(conn);
  }

  /** The games switched off by DISABLED_GAMES. */
  get disabledGames(): readonly GameName[] {
    return this.policy.disabledGames ?? [];
  }

  /** The actual bound port - only meaningful after listen()'s callback has fired. Matches
   * requestedPort unless requestedPort was 0 (OS-assigned, used by tests - see
   * net/resolvedPort.ts). */
  get port(): number {
    return this.boundPort;
  }

  /** `host` is the address to bind - omitted, the wildcard (every interface), as in production.
   * Tests pass the exact loopback address they connect to: on macOS a wildcard bind to port 0
   * can be handed a port some other process already holds on 127.0.0.1 specifically, and a
   * connect to 127.0.0.1 then reaches that process instead (see testHarness.ts's
   * TEST_LISTEN_HOST). */
  listen(host?: string): void {
    this.server.listen(this.requestedPort, host, () => {
      this.boundPort = resolvedPort(this.server);
      console.log(`userd listening on port ${this.boundPort} (player login)`);
    });
  }

  /** net.Server.close() alone only stops accepting new connections - it never closes ones
   * already open, so without this the process would hang on shutdown waiting for every
   * connected client to disconnect on its own. */
  close(): void {
    for (const conn of this.connections) conn.destroy();
    this.server.close();
  }

  private handlePacket(conn: ClientConnection, packet: RawPacket): void {
    switch (packet.type) {
      case PacketType.Login:
        this.handleLogin(conn, packet.body);
        break;
      case PacketType.PasswordResponse:
        this.handlePasswordResponse(conn, packet.body);
        break;
      case PacketType.VersionControl:
        this.handleVersionControl(conn, packet.body);
        break;
      case PacketType.Logout:
        conn.disconnect();
        break;
      case PacketType.SessionKey:
        this.handleSessionKey(conn, packet.body);
        break;
      default:
        // main.c:1154-1178: an unrecognized packet type disconnects this socket - including
        // _keepalive_packet, which the original never actually handles here (only the room
        // socket's keepalives matter - see rooms/RoomServer.ts). This port used to guess and
        // echo it back instead.
        // Traffic capture keeps the client instead - it's what's being watched (trafficCapture.ts).
        if (conn.capture) {
          console.log(`[conn ${conn.id}] unknown packet type ${packetTypeName(packet.type)} - traffic capture on, keeping connection`);
          conn.capture.note(`unknown packet type ${packet.type} kept (would have disconnected)`);
          break;
        }
        console.log(`[conn ${conn.id}] unknown packet type ${packetTypeName(packet.type)}, disconnecting`);
        conn.disconnect();
    }
  }

  /** "_MYTHDEV" session-key handshake - see protocol/sessionEncryption.ts. Sent unprompted by
   * real Myth II clients before _login_packet; the reply must go out unencrypted (this
   * connection has no session key yet), and only after that does conn.sessionKey get set,
   * matching handle_session_key_packet()'s ordering in users_new/main.c. */
  private handleSessionKey(conn: ClientConnection, body: Buffer): void {
    const theirPublicKey = body.subarray(0, SESSION_KEY_SIZE);
    const { publicKey, privateKey } = generateDhKeyPair();
    const sessionKey = deriveSessionKey(privateKey, theirPublicKey);
    conn.send(PacketType.SessionKey, publicKey);
    conn.sessionKey = sessionKey;
  }

  private fail(conn: ClientConnection, code: ServerMessageCode): void {
    conn.send(PacketType.ServerMessage, encodeServerMessageData(code));
    conn.disconnect();
  }

  /** Logs unconditionally (not gated by DEBUG=true - see src/debug.ts) whenever a packet is
   * silently discarded by a state guard instead of producing any reply - see
   * RoomServer.dropped()'s doc comment for why this matters: a dropped packet with no log
   * line at all is much harder to diagnose than an explicit rejection. */
  private dropped(conn: ClientConnection, type: PacketType, reason: string): void {
    console.warn(`[conn ${conn.id}] dropped ${packetTypeName(type)}: ${reason}`);
  }

  private handleLogin(conn: ClientConnection, body: Buffer): void {
    if (conn.state === ClientState.AwaitingPasswordResponse) {
      // main.c:1154-1178: a second _login_packet while a real-account login is already
      // mid-challenge doesn't get dropped - the client just gets the same challenge again
      // (e.g. its first _password_challenge_packet never arrived). conn.salt and
      // conn.authenticationType are unchanged from the original challenge, and conn.username
      // stays whatever the first _login_packet set.
      this.dropped(conn, PacketType.Login, 're-sent while awaiting password response - re-sending the same challenge');
      conn.send(PacketType.PasswordChallenge, encodePasswordChallengeData({ authenticationType: conn.authenticationType, salt: conn.salt }));
      return;
    }
    if (conn.state !== ClientState.AwaitingLogin) {
      this.dropped(conn, PacketType.Login, `already ${ClientState[conn.state]}`);
      return;
    }

    const login = decodeLoginData(body);
    console.log(`[conn ${conn.id}] login attempt: application="${login.application}" username="${login.username}"`);
    debugLog(`[conn ${conn.id}] decoded login_data:`, login);

    const playerDataSize = Math.max(0, Math.min(login.playerDataSize, login.playerData.length));
    conn.playerData = login.playerData.subarray(0, playerDataSize);
    conn.resetPlayerData = (login.flags & LOGIN_RESET_PLAYER_DATA_FLAG) !== 0;
    conn.isDemo = (login.flags & LOGIN_APPLICATION_IS_DEMO_FLAG) !== 0;

    if (this.policy.loginsClosed) {
      console.log(`[conn ${conn.id}] rejecting login "${login.username}": logins are closed`);
      this.fail(conn, ServerMessageCode.LoginFailedGamesNotAllowed);
      return;
    }

    const applicationType = APPLICATION_TYPE_BY_NAME[login.application.toUpperCase()];
    if (!applicationType) {
      console.log(`[conn ${conn.id}] rejecting unknown application "${login.application}"`);
      this.fail(conn, ServerMessageCode.UnknownGameType);
      return;
    }
    conn.applicationType = applicationType;
    conn.game = gameNameForApplicationType(applicationType) ?? 'MYTH2';
    conn.countryCode = login.countryCode;
    if (this.disabledGames.includes(conn.game)) {
      console.log(`[conn ${conn.id}] rejecting login "${login.username}": ${conn.game} is disabled`);
      this.fail(conn, ServerMessageCode.LoginFailedGamesNotAllowed);
      return;
    }
    // handle_login_packet (users_new/main.c:1071-1072) cuts the login to 15 before looking it
    // up and keeps that as client->username; the guest check uses the name as sent.
    conn.username = truncateLogin(login.username);

    if (login.username.toLowerCase() === GUEST_ACCOUNT_NAME) {
      if (!this.policy.allowGuests) {
        console.log(`[conn ${conn.id}] rejecting guest login: guests are not allowed`);
        this.fail(conn, ServerMessageCode.LoginFailedGuestsNotAllowed);
        return;
      }
      conn.isGuest = true;
      conn.userId = 0;
      conn.token = guestToken(conn.game, conn.isDemo);
      conn.state = ClientState.AwaitingVersion;
      conn.send(PacketType.SendVersions);
      return;
    }

    const player = this.db.players.findByLogin(conn.username);
    if (!player) {
      // main.c:978-986: the socket stays open on an unknown login - unlike every other login
      // failure below, which disconnects via fail(). conn.state is still AwaitingLogin, so
      // the client can just retry with a different username on the same connection.
      console.log(`[conn ${conn.id}] rejecting unknown login "${conn.username}"`);
      conn.send(PacketType.ServerMessage, encodeServerMessageData(ServerMessageCode.LoginFailedBadUserOrPassword));
      return;
    }

    if (player.isBanned) {
      if (banHasExpired(player)) {
        liftExpiredBan(player);
        this.db.players.update(player);
      } else {
        console.log(`[conn ${conn.id}] rejecting banned account "${conn.username}"`);
        this.fail(conn, ServerMessageCode.MetaserverAccountLocked);
        return;
      }
    }

    // handle_login_packet saves the login's country code and resets game_type_flags to its application type before
    // the password challenge (users_new/main.c:1113,:1143-1145). A still-banned login (above) and a guest never get
    // here, as in the original. Not in the original: a login that reports country 0 (every stock client - see) keeps
    // a stored non-zero code, so one set in the web admin sticks; a non-zero login code still replaces it. The room
    // list then filters on the stored code.
    if (login.countryCode !== 0) player.countryCode = login.countryCode;
    conn.countryCode = player.countryCode;
    player.gameTypeFlags = conn.applicationType;
    this.db.players.update(player);

    conn.isGuest = false;
    conn.authenticationType = determineAuthenticationType(login.maxAuthentication);
    conn.salt = generateSaltFor(player.password);
    conn.state = ClientState.AwaitingPasswordResponse;
    conn.send(PacketType.PasswordChallenge, encodePasswordChallengeData({ authenticationType: conn.authenticationType, salt: conn.salt }));
  }

  private handlePasswordResponse(conn: ClientConnection, body: Buffer): void {
    if (conn.state !== ClientState.AwaitingPasswordResponse) {
      // main.c:1198-1200: a _password_response_packet in any other state disconnects.
      this.dropped(conn, PacketType.PasswordResponse, `state=${ClientState[conn.state]}, expected AwaitingPasswordResponse - disconnecting`);
      conn.disconnect();
      return;
    }

    // Not in the original - MAXIMUM_BAD_LOGIN_ATTEMPTS is 1 there (auth/constants.ts): any failure just disconnects,
    // and nothing stops the client reconnecting and retrying at once. Checked before touching the password at all,
    // and rejected with the same message as a genuine wrong password below, so the throttle isn't observable.
    const usernameKey = conn.username.toLowerCase();
    // Per connection instead while capturing traffic, so clients on one machine don't lock each other out.
    const hostKey = captureThrottleHostKey(conn.id, conn.host);
    const player = this.db.players.findByLogin(conn.username);
    // The account's own last login address isn't locked out by failures from elsewhere (LoginThrottle.isThrottled).
    const knownHost = player !== undefined && player.lastLoginIpAddress !== 0 && player.lastLoginIpAddress === conn.host;
    if (this.loginThrottle.isThrottled(usernameKey, hostKey, knownHost)) {
      console.log(`[conn ${conn.id}] throttled password attempt for "${conn.username}"`);
      this.fail(conn, ServerMessageCode.LoginFailedBadUserOrPassword);
      return;
    }

    const { encryptedPassword } = decodePasswordResponseData(body);

    if (!player || !passwordsMatch(player.password, encryptedPassword, conn.salt, conn.authenticationType)) {
      this.loginThrottle.recordFailure(usernameKey, hostKey);
      console.log(`[conn ${conn.id}] bad password for "${conn.username}"`);
      this.fail(conn, ServerMessageCode.LoginFailedBadUserOrPassword);
      return;
    }

    conn.userId = player.playerId;
    const tokenFlags = (conn.isDemo ? TOKEN_FLAG_DEMO : 0) | (player.isAdmin || player.isBungieEmployee ? TOKEN_FLAG_ALLOW_ALL_ROOMS : 0);
    conn.token = generateAuthenticationToken(conn.host, player.playerId, Math.floor(Date.now() / 1000) + AUTHENTICATION_EXPIRATION_TIME, this.tokenSecret, tokenFlags, conn.game);

    // login_user (users_new/main.c:3832) reports first_time = (last_login_time == 0), and a
    // first login forces reset_player_data (:1204-1209): a brand-new account adopts the
    // uploaded appearance whatever the "update server appearance" checkbox says.
    if (player.lastLoginTime === 0) conn.resetPlayerData = true;
    player.lastLoginIpAddress = conn.host;
    player.lastLoginTime = Math.floor(Date.now() / 1000);
    // A player has a score set for each game they logged in with, new ones at the
    // bottom of the ladder. Created once the password is right, not at the login packet, so a name alone
    // can't add sets to someone's account. A demo login never creates one.
    if (!conn.isDemo) ensureScoreSet(player, conn.game, this.db.players.countWithScores(conn.game) + 1);
    this.db.players.update(player);

    conn.state = ClientState.AwaitingVersion;
    conn.send(PacketType.SendVersions);
  }

  private handleVersionControl(conn: ClientConnection, body: Buffer): void {
    if (conn.state !== ClientState.AwaitingVersion) {
      // main.c:1249, :1257-1263: a _version_control_packet in any other state disconnects.
      this.dropped(conn, PacketType.VersionControl, `state=${ClientState[conn.state]}, expected AwaitingVersion - disconnecting`);
      conn.disconnect();
      return;
    }

    const version = decodeVersionControlData(body);
    debugLog(`[conn ${conn.id}] decoded version_control_packet:`, version);
    if (version.patchNumber < MINIMUM_PATCH_VERSION_REQUIRED) {
      console.log(`[conn ${conn.id}] rejecting patch ${version.patchNumber} (minimum ${MINIMUM_PATCH_VERSION_REQUIRED})`);
      this.fail(conn, ServerMessageCode.LoginFailedInvalidVersion);
      return;
    }
    const game = conn.game;
    const minimum = this.db.minimumVersions.get()[game];
    if (version.applicationVersion < minimum) {
      console.log(`[conn ${conn.id}] rejecting ${game} application version ${version.applicationVersion} (minimum ${minimum})`);
      this.fail(conn, ServerMessageCode.LoginFailedInvalidVersion);
      return;
    }
    // The token was made at the password, before the version was known; the room checks it again against the
    // minimum in force when the client enters (a raised minimum then catches tokens issued before it).
    conn.token = withApplicationVersion(conn.token, version.applicationVersion);

    conn.state = ClientState.LoggedIn;
    this.releasePending(conn);
    this.sendSuccessfulLoginSequence(conn);
    console.log(`[conn ${conn.id}] login complete as "${conn.username}" (patch ${version.patchNumber})`);
  }

  private sendSuccessfulLoginSequence(conn: ClientConnection): void {
    const player: PlayerRecord | undefined = conn.isGuest ? undefined : this.db.players.findById(conn.userId);
    const order = conn.isGuest ? -1 : (player?.orderIndex ?? -1);

    conn.send(PacketType.UserSuccessfulLogin, encodeUserSuccessfulLoginData({ userId: conn.userId, order, token: conn.token }));

    // build_myth_specific_login_packet (users_new/main.c): sent once, right after the login
    // packet, only for real accounts (`if(client->user_id)` - guests have user_id 0 and never
    // get this). verb is always _add_player_verb, unlike the room daemon's own use of this same
    // packet type (always _change_player_verb, see encodeSetPlayerDataFromMetaserverData above).
    // ranking is `convert_player_stats_to_score(&stats)`, whose entire body is #if 0'd out in the
    // original - it just returns stats->score, i.e. the player's ranked points unmodified. caste
    // is a local that's declared `= NONE` and never reassigned, so it's always -1 here (this is
    // NOT the player's actual caste/rank - that's a quirk of the original, replicated as-is).
    // room_id and order are never assigned in the original either (uninitialized stack garbage
    // there); this port sends 0 for both rather than replicate that undefined behavior.
    //
    // playerData is what set_myth_user_data()/get_myth_user_data() round-trip in the original:
    // the client's own appearance blob (name/team/icon/colors), uploaded moments earlier in
    // this same _login_packet's player_data field. set_myth_user_data only overwrites the
    // account's stored name/teamName/iconIndex/primaryColor/secondaryColor when the "update
    // server appearance" checkbox was ticked (LOGIN_RESET_PLAYER_DATA_FLAG on login_data.flags)
    // or this is the account's first login (see handlePasswordResponse) - build_version is the one field it always updates regardless of that flag. Either way,
    // get_myth_user_data then echoes back the account's own persisted appearance, NOT the raw
    // upload - so a client with the checkbox off gets its previous identity handed back rather
    // than silently losing it. A non-empty echo here is required for a real client to consider
    // itself known to the server; it won't upload `_set_player_data_packet` to a room otherwise
    // (regression, still relevant even now the content is real - guests never receive this
    // packet at all and worked fine without it).
    if (player) {
      if (conn.resetPlayerData) {
        const appearance = decodeMythPlayerAppearance(conn.playerData);
        if (appearance) {
          player.iconIndex = appearance.iconIndex;
          player.primaryColor = appearance.primaryColor;
          player.secondaryColor = appearance.secondaryColor;
          player.name = appearance.name;
          player.teamName = appearance.teamName;
          player.buildVersion = appearance.buildVersion;
          this.db.players.update(player);
        }
      } else {
        const buildVersion = decodeMythPlayerBuildVersion(conn.playerData);
        if (buildVersion !== null) {
          player.buildVersion = buildVersion;
          this.db.players.update(player);
        }
      }
      // make_packed_player_data also fills the caste-bitmap and order-icon bytes from the
      // stored ranked_score.rank and order_index (users.c:1238) - of the game this client runs.
      const { rankedScore } = scoreSetFor(player, conn.game);
      conn.playerData = encodeMythPlayerAppearance(player, rankedScore.rank, player.orderIndex);

      conn.send(
        PacketType.SetPlayerDataFromMetaserver,
        encodeSetPlayerDataFromMetaserverData(
          {
            playerId: conn.userId,
            flags: 0,
            ranking: rankedScore.points,
            roomId: 0,
            caste: -1,
            order: 0,
            playerData: conn.playerData,
          },
          ListVerb.Add,
        ),
      );
    }

    const context = {
      applicationType: conn.applicationType,
      game: conn.game,
      countryCode: conn.countryCode,
      advertisedHost: advertisedHostForClient(conn.peerAddress, conn.localAddress, this.advertisedHost),
      loginName: conn.username,
      isDemo: conn.isDemo,
    };
    // Remembered so RoomLinkServer can re-send this player's filtered room list while they sit
    // in a room, after this login socket is gone - see DbContext.roomListContexts. Guests have
    // no stable id across the handoff (rooms assign their own), so only real accounts.
    if (player) this.db.roomListContexts.set(player.playerId, context);

    const rooms = findPlayerAvailableRooms([...this.db.liveRooms.values()], player && roomListPlayerOf(player), context, this.db.testRosterRoom, this.db.roomListPolicy);
    debugLog(
      `[conn ${conn.id}] room list: ${rooms.length}/${this.db.liveRooms.size} live rooms available ` +
        `(applicationType=${conn.applicationType}, caste=${player ? scoreSetFor(player, conn.game).rankedScore.rank : 0}, countryCode=${conn.countryCode}, ` +
        `login=${conn.username}, allowAll=${player ? player.isAdmin || player.isBungieEmployee : false})`,
    );
    conn.send(PacketType.RoomList, encodeRoomListData(rooms));
  }
}
