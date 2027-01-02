import type { GameName } from './packets';

// ---------------------------------------------------------------------------------------
// Authentication (common/authentication.c) -
// ---------------------------------------------------------------------------------------

/** enum from common/authentication.h. _simple_encryption's algorithm was never released by
 * Bungie and is unimplemented upstream too - determineAuthenticationType() downgrades it to
 * Plaintext, exactly like the original server. */
export enum EncryptionType {
  Plaintext = 0,
  Simple = 1,
  Md5 = 2,
}

// password_challenge_packet (server -> client)
export interface PasswordChallengeData {
  authenticationType: EncryptionType;
  salt: Buffer;
}

// password_response_packet (client -> server): body is just the raw encrypted password bytes,
// length depends on authenticationType (see auth/password.ts).
export interface PasswordResponseData {
  encryptedPassword: Buffer;
}

/** Decoded form of the 32-byte authentication_token handed from userd to roomd on room login. */
export interface AuthenticationTokenPayload {
  hostAddress: number;
  expirationTime: number;
  userId: number;
  /** TOKEN_FLAG_* bits from byte 12. */
  flags: number;
  /** The game the login was made with (byte 13). */
  game: GameName;
  /** The client's version_control applicationVersion (bytes 14-17); 0 in a token from before it was recorded. */
  applicationVersion: number;
}

/** An IPv4 network (address & mask, both unsigned 32-bit) a privileged listener accepts
 * connections from - see net/trustedNetworks.ts and users_new/main.c's valid_remote_host(). */
export interface Ipv4Subnet {
  network: number;
  mask: number;
}

/** The 32-byte AES-256-GCM key passwords are encrypted with at rest (auth/passwordKey.ts).
 * `id` is the first 8 hex characters of sha256(bytes), written into every ciphertext so a
 * wrong key is reported as such. */
export interface PasswordKey {
  id: string;
  bytes: Buffer;
}

/** Where the password key came from (auth/passwordKey.ts): `generated` means a new key file
 * was just written next to the database. */
export interface LoadedPasswordKey {
  key: PasswordKey;
  source: 'env' | 'file' | 'generated';
  /** The key file read or written; undefined for `env`. */
  file?: string;
}

/** Where the token-signing secret came from (auth/tokenSecret.ts); `generated` means a new key file was just written
 * next to the database. */
export interface LoadedTokenSecret {
  secret: Buffer;
  source: 'env' | 'file' | 'generated';
  /** The key file read or written; undefined for `env`. */
  file?: string;
}

/** auth/passwordKeyCommand.ts: what `password-key rotate|decrypt` runs against. */
export interface PasswordKeyCommandOptions {
  env: NodeJS.ProcessEnv;
  /** METASERVER_DATA_DIR: holds metaserver.db and the default password.key. */
  dataDir: string;
  print: (line: string) => void;
}

/** The HTML web admin's HTTP Basic login (WEBADMIN_USER / WEBADMIN_PASSWORD). */
export interface WebAdminCredentials {
  user: string;
  password: string;
}

// ---------------------------------------------------------------------------------------
// Session-key handshake (protocol/sessionEncryption.ts) - see its own doc comment for the
// common/DiffieHellman.cpp / encodePackets.cpp port this implements.
// ---------------------------------------------------------------------------------------

export interface DhKeyPair {
  publicKey: Buffer;
  privateKey: Buffer;
}
