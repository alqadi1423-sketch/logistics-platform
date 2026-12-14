import { createHash, randomBytes, scrypt, timingSafeEqual } from "node:crypto";
import { promisify } from "node:util";
import { DatabaseSync } from "node:sqlite";
import {
  decryptSecret,
  encryptSecret,
  isEncryptedSecret,
  type EncryptionKey,
} from "./crypto-box.ts";
import {
  generateRecoveryCodes,
  generateTotpSecret,
  hashRecoveryCode,
  otpauthUrl,
  verifyRecoveryCode,
  verifyTotpCounter,
} from "./totp.ts";

/**
 * Interim authentication for the pre-NestJS stepping stone.
 *
 * Each user receives a random access key exactly once, at creation.
 * Only its SHA-256 hash is stored here (never in the domain layer).
 * Presenting the access key to POST /login exchanges it for a bearer
 * session token; only the token's hash is stored, with an expiry.
 *
 * Credentials and sessions persist in the same SQLite database as the
 * domain data (see sqlite-repository.ts), so logins survive restarts.
 * Constructed without a database it uses a private in-memory one.
 *
 * Phase B adds real email/password auth alongside the access keys
 * (kept working for demo/seed and API clients): scrypt password
 * hashing, hashed single-use reset/verification tokens, and cookie
 * sessions with CSRF (server.ts). Email delivery of tokens needs a
 * provider (Phase C/D); until then tokens are recorded in an
 * outbox-style table without plaintext and can only be surfaced in
 * explicit dev mode (AUTH_DEV_TOKENS=1, never in production).
 */

export interface Session {
  userId: string;
  expiresAt: number;
}

const DEFAULT_SESSION_TTL_MS = 12 * 60 * 60 * 1000;
/**
 * scrypt parameters (OWASP-recommended interactive-login profile):
 * N=16384, r=8, p=1, 64-byte key, 16-byte per-user salt.
 * Encoded as scrypt$N$r$p$saltB64url$hashB64url so params can be
 * raised later without invalidating existing hashes.
 */
export const SCRYPT_PARAMS = { N: 16384, r: 8, p: 1, keylen: 64 } as const;
const PASSWORD_MIN_LENGTH = 10;
const PASSWORD_MAX_LENGTH = 128;
export const RESET_TOKEN_TTL_MS = 60 * 60 * 1000;
/**
 * User access keys (ak_...) expire by default after 90 days
 * (Wave 1, G-12); configurable via ACCESS_KEY_TTL_DAYS. An expired
 * or revoked key never authenticates; reissue replaces it.
 */
export const DEFAULT_ACCESS_KEY_TTL_MS = 90 * 24 * 60 * 60 * 1000;
export const VERIFY_TOKEN_TTL_MS = 24 * 60 * 60 * 1000;
const scryptAsync = promisify(scrypt) as (
  password: string,
  salt: Buffer,
  keylen: number,
  options: Record<string, number>,
) => Promise<Buffer>;
/** 24 random bytes = 192 bits of entropy; 32 bytes = 256 bits. */
const ACCESS_KEY_BYTES = 24;
const SESSION_TOKEN_BYTES = 32;
/** Anything longer than this is not a credential we issued. */
const MAX_SECRET_LENGTH = 256;
const DUMMY_HASH = hashSecret("dummy-secret-for-constant-time-compare");

const SCHEMA = `
CREATE TABLE IF NOT EXISTS auth_credentials (
  access_key_hash TEXT PRIMARY KEY,
  user_id TEXT NOT NULL UNIQUE,
  created_at INTEGER,
  expires_at INTEGER
);
CREATE TABLE IF NOT EXISTS auth_sessions (
  token_hash TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  expires_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_auth_sessions_user
  ON auth_sessions (user_id);
CREATE INDEX IF NOT EXISTS idx_auth_sessions_expiry
  ON auth_sessions (expires_at);
CREATE TABLE IF NOT EXISTS auth_passwords (
  user_id TEXT PRIMARY KEY,
  password_hash TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS auth_tokens (
  token_hash TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  purpose TEXT NOT NULL,
  expires_at INTEGER NOT NULL,
  used_at INTEGER
);
CREATE INDEX IF NOT EXISTS idx_auth_tokens_user
  ON auth_tokens (user_id, purpose);
-- Outbox-style delivery record. Deliberately contains NO token
-- plaintext (only its hash lives in auth_tokens): when an email
-- provider is wired (Phase C/D) it mints/delivers through its own
-- secure channel and marks rows sent.
CREATE TABLE IF NOT EXISTS auth_login_lockout (
  user_id TEXT PRIMARY KEY,
  failures INTEGER NOT NULL DEFAULT 0,
  window_started_at INTEGER NOT NULL,
  locked_until INTEGER
);
-- Wave 3 MFA (G-32): TOTP secret encrypted at rest when
-- MFA_SECRET_ENCRYPTION_KEY is configured (AES-256-GCM, AAD=user id);
-- without a key it is stored with a plain: prefix and the deployment
-- must protect the DB file like a credential store (documented).
-- Recovery codes are stored only as SHA-256 hashes, single-use.
CREATE TABLE IF NOT EXISTS auth_mfa (
  user_id TEXT PRIMARY KEY,
  secret_stored TEXT,
  pending_secret_stored TEXT,
  enabled INTEGER NOT NULL DEFAULT 0,
  last_counter INTEGER,
  created_at INTEGER NOT NULL,
  enabled_at INTEGER
);
CREATE TABLE IF NOT EXISTS auth_mfa_recovery (
  user_id TEXT NOT NULL,
  code_hash TEXT NOT NULL,
  used_at INTEGER,
  PRIMARY KEY (user_id, code_hash)
);
CREATE TABLE IF NOT EXISTS auth_email_outbox (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id TEXT NOT NULL,
  purpose TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending_provider',
  created_at INTEGER NOT NULL
);
`;

function hashSecret(secret: string): string {
  return createHash("sha256").update(secret).digest("hex");
}

function secretsEqual(a: string, b: string): boolean {
  const bufA = Buffer.from(a);
  const bufB = Buffer.from(b);
  return bufA.length === bufB.length && timingSafeEqual(bufA, bufB);
}

export interface AuthStoreOptions {
  sessionTtlMs?: number;
  /**
   * Injectable clock (ms since epoch), Wave 6 chaos testing of
   * expiry behaviour under clock skew. Defaults to Date.now.
   * Production must leave this unset: a skewed host clock shifts
   * every expiry by the skew amount (forward = sessions/tokens die
   * early, fail-closed; backward = they live TTL + skew).
   */
  now?: () => number;
  /** AES-256-GCM key for TOTP secrets at rest (G-32). */
  mfaEncryptionKey?: EncryptionKey | null;
  /** User access-key lifetime (G-12); default 90 days. */
  accessKeyTtlMs?: number;
}

export interface AccessKeyInfo {
  createdAt: string | null;
  expiresAt: string | null;
  expired: boolean;
}

export type OneTimeTokenPurpose = "password_reset" | "email_verification";

export class AuthStore {
  db: DatabaseSync;
  ownsDb: boolean;
  sessionTtlMs: number;
  accessKeyTtlMs: number;
  mfaEncryptionKey: EncryptionKey | null;
  private nowFn: () => number;

  private nowMs(): number {
    return this.nowFn();
  }

  constructor(db?: DatabaseSync, options: AuthStoreOptions = {}) {
    this.db = db ?? new DatabaseSync(":memory:");
    this.ownsDb = db === undefined;
    this.sessionTtlMs = options.sessionTtlMs ?? DEFAULT_SESSION_TTL_MS;
    this.accessKeyTtlMs =
      options.accessKeyTtlMs !== undefined &&
      Number.isFinite(options.accessKeyTtlMs) &&
      options.accessKeyTtlMs > 0
        ? options.accessKeyTtlMs
        : DEFAULT_ACCESS_KEY_TTL_MS;
    this.mfaEncryptionKey = options.mfaEncryptionKey ?? null;
    this.nowFn = options.now ?? Date.now;
    this.db.exec(SCHEMA);
    // Migration for pre-Phase-B databases: CSRF hash per session.
    const cols = this.db
      .prepare("PRAGMA table_info(auth_sessions)")
      .all() as any[];
    if (!cols.some((c) => c.name === "csrf_hash")) {
      this.db.exec("ALTER TABLE auth_sessions ADD COLUMN csrf_hash TEXT");
    }
    // Migration for pre-G-12 databases: access-key creation/expiry.
    // Legacy keys have no recorded creation time, so they are
    // backfilled as created at migration time and expire one TTL
    // after it — a bounded grace period, never forever.
    const credCols = this.db
      .prepare("PRAGMA table_info(auth_credentials)")
      .all() as any[];
    if (!credCols.some((c) => c.name === "created_at")) {
      this.db.exec(
        "ALTER TABLE auth_credentials ADD COLUMN created_at INTEGER",
      );
    }
    if (!credCols.some((c) => c.name === "expires_at")) {
      this.db.exec(
        "ALTER TABLE auth_credentials ADD COLUMN expires_at INTEGER",
      );
    }
    const migratedAt = this.nowMs();
    this.db
      .prepare(
        `UPDATE auth_credentials
         SET created_at = COALESCE(created_at, ?),
             expires_at = COALESCE(expires_at, ?)
         WHERE created_at IS NULL OR expires_at IS NULL`,
      )
      .run(migratedAt, migratedAt + this.accessKeyTtlMs);
  }

  close(): void {
    if (this.ownsDb) {
      this.db.close();
    }
  }

  /**
   * Issues a new access key for a user; the plaintext is returned
   * once. One live key per user: re-issuing replaces (revokes) the
   * previous key. Expires after the configured TTL (G-12).
   */
  issueAccessKey(
    userId: string,
    options: { ttlMs?: number } = {},
  ): string {
    const accessKey = `ak_${randomBytes(ACCESS_KEY_BYTES).toString("base64url")}`;
    const ttlMs =
      options.ttlMs !== undefined && Number.isFinite(options.ttlMs)
        ? options.ttlMs
        : this.accessKeyTtlMs;
    const now = this.nowMs();
    this.db
      .prepare("DELETE FROM auth_credentials WHERE user_id = ?")
      .run(userId);
    this.db
      .prepare(
        `INSERT INTO auth_credentials
           (access_key_hash, user_id, created_at, expires_at)
         VALUES (?, ?, ?, ?)`,
      )
      .run(hashSecret(accessKey), userId, now, now + ttlMs);
    return accessKey;
  }

  /** Non-secret metadata of a user's access key, or null if none. */
  accessKeyInfo(userId: string): AccessKeyInfo | null {
    const row: any = this.db
      .prepare(
        "SELECT created_at, expires_at FROM auth_credentials WHERE user_id = ?",
      )
      .get(userId);
    if (!row) return null;
    const expiresAtMs =
      row.expires_at === null ? null : Number(row.expires_at);
    return {
      createdAt:
        row.created_at === null
          ? null
          : new Date(Number(row.created_at)).toISOString(),
      expiresAt:
        expiresAtMs === null ? null : new Date(expiresAtMs).toISOString(),
      expired: expiresAtMs !== null && expiresAtMs <= this.nowMs(),
    };
  }

  /** Revokes a user's access key immediately. True if one existed. */
  revokeAccessKey(userId: string): boolean {
    const result: any = this.db
      .prepare("DELETE FROM auth_credentials WHERE user_id = ?")
      .run(userId);
    return Number(result.changes ?? 0) > 0;
  }

  /**
   * Verifies an access key. If userId is given it must match the key's
   * owner. Returns the userId on success, null on failure.
   */
  verifyAccessKey(accessKey: unknown, userId?: unknown): string | null {
    if (
      typeof accessKey !== "string" ||
      accessKey.length === 0 ||
      accessKey.length > MAX_SECRET_LENGTH
    ) {
      return null;
    }
    const hash = hashSecret(accessKey);
    const row: any = this.db
      .prepare(
        "SELECT user_id, access_key_hash, expires_at FROM auth_credentials WHERE access_key_hash = ?",
      )
      .get(hash);
    // Constant-time compare, including a dummy compare on miss, so
    // response timing does not reveal whether a key exists. The DB
    // lookup is by hash of a 192-bit secret, never by the secret.
    const matches = secretsEqual(row?.access_key_hash ?? DUMMY_HASH, hash);
    if (!row || !matches) {
      return null;
    }
    // Expired keys never authenticate and are dropped on sight (G-12).
    if (row.expires_at !== null && Number(row.expires_at) <= this.nowMs()) {
      this.db
        .prepare("DELETE FROM auth_credentials WHERE access_key_hash = ?")
        .run(hash);
      return null;
    }
    const owner: string = row.user_id;
    if (userId !== undefined && userId !== null && userId !== "") {
      if (typeof userId !== "string" || !secretsEqual(owner, userId)) {
        return null;
      }
    }
    return owner;
  }

  /** Creates a bearer session token; plaintext returned once. */
  createSession(userId: string): string {
    const token = `st_${randomBytes(SESSION_TOKEN_BYTES).toString("base64url")}`;
    this.cleanupExpiredSessions();
    this.db
      .prepare(
        `INSERT INTO auth_sessions (token_hash, user_id, expires_at)
         VALUES (?, ?, ?)`,
      )
      .run(hashSecret(token), userId, this.nowMs() + this.sessionTtlMs);
    return token;
  }

  /** Resolves a bearer token to a userId, or null if invalid/expired. */
  authenticate(token: unknown): string | null {
    if (
      typeof token !== "string" ||
      token.length === 0 ||
      token.length > MAX_SECRET_LENGTH
    ) {
      return null;
    }
    const hash = hashSecret(token);
    const row: any = this.db
      .prepare(
        "SELECT user_id, expires_at, token_hash FROM auth_sessions WHERE token_hash = ?",
      )
      .get(hash);
    const matches = secretsEqual(row?.token_hash ?? DUMMY_HASH, hash);
    if (!row || !matches) {
      return null;
    }
    if (Number(row.expires_at) <= this.nowMs()) {
      this.db
        .prepare("DELETE FROM auth_sessions WHERE token_hash = ?")
        .run(hash);
      return null;
    }
    return row.user_id as string;
  }

  /** Deletes every expired session; returns how many were removed. */
  cleanupExpiredSessions(now: number = this.nowMs()): number {
    const result: any = this.db
      .prepare("DELETE FROM auth_sessions WHERE expires_at <= ?")
      .run(now);
    return Number(result.changes ?? 0);
  }

  // ---- passwords (Phase B) -------------------------------------------

  static validatePassword(password: unknown): string {
    if (
      typeof password !== "string" ||
      password.length < PASSWORD_MIN_LENGTH ||
      password.length > PASSWORD_MAX_LENGTH
    ) {
      throw new Error(
        `Password must be ${PASSWORD_MIN_LENGTH}-${PASSWORD_MAX_LENGTH} characters`,
      );
    }
    const common = new Set(["password123","1234567890","qwertyuiop","letmein123","admin12345","changeme123"]);
    if (common.has(password.toLowerCase()) || new Set(password).size < 4) {
      throw new Error("Password is too common or repetitive");
    }
    return password;
  }

  /** Wave 2 (S-014): account lockout after repeated failures. */
  loginLockStatus(userId: string, now: number = this.nowMs()): { locked: boolean; lockedUntil: string | null; failures: number } {
    const row:any=this.db.prepare("SELECT failures, locked_until FROM auth_login_lockout WHERE user_id=?").get(userId);
    if(!row) return {locked:false,lockedUntil:null,failures:0};
    const until=row.locked_until===null?null:Number(row.locked_until);
    return {locked: until!==null && until>now, lockedUntil: until?new Date(until).toISOString():null, failures:Number(row.failures)};
  }
  clearLoginLockout(userId:string):void{this.db.prepare("DELETE FROM auth_login_lockout WHERE user_id=?").run(userId);}
  private recordLoginFailure(userId:string):void{
    const now=this.nowMs(); const windowMs=15*60*1000;
    const row:any=this.db.prepare("SELECT failures, window_started_at FROM auth_login_lockout WHERE user_id=?").get(userId);
    let failures=1; let started=now;
    if(row && now-Number(row.window_started_at)<=windowMs){failures=Number(row.failures)+1;started=Number(row.window_started_at);}
    const lockedUntil=failures>=8?now+15*60*1000:null;
    this.db.prepare(`INSERT INTO auth_login_lockout(user_id,failures,window_started_at,locked_until) VALUES(?,?,?,?) ON CONFLICT(user_id) DO UPDATE SET failures=excluded.failures,window_started_at=excluded.window_started_at,locked_until=excluded.locked_until`).run(userId,failures,started,lockedUntil);
  }

  async setPassword(userId: string, password: unknown): Promise<void> {
    const valid = AuthStore.validatePassword(password);
    const salt = randomBytes(16);
    const derived = await scryptAsync(valid, salt, SCRYPT_PARAMS.keylen, {
      N: SCRYPT_PARAMS.N,
      r: SCRYPT_PARAMS.r,
      p: SCRYPT_PARAMS.p,
      maxmem: 64 * 1024 * 1024,
    });
    const encoded = [
      "scrypt",
      SCRYPT_PARAMS.N,
      SCRYPT_PARAMS.r,
      SCRYPT_PARAMS.p,
      salt.toString("base64url"),
      derived.toString("base64url"),
    ].join("$");
    this.db
      .prepare(
        `INSERT INTO auth_passwords (user_id, password_hash, updated_at)
         VALUES (?, ?, ?)
         ON CONFLICT(user_id) DO UPDATE SET
           password_hash = excluded.password_hash,
           updated_at = excluded.updated_at`,
      )
      .run(userId, encoded, this.nowMs());
  }

  hasPassword(userId: string): boolean {
    return (
      this.db
        .prepare("SELECT user_id FROM auth_passwords WHERE user_id = ?")
        .get(userId) !== undefined
    );
  }

  /** Constant-work verify: unknown users run scrypt against a dummy. */
  async verifyPassword(
    userId: string | null,
    password: unknown,
  ): Promise<boolean> {
    if (
      typeof password !== "string" ||
      password.length === 0 ||
      password.length > PASSWORD_MAX_LENGTH
    ) {
      return false;
    }
    if (userId && this.loginLockStatus(userId).locked) return false;
    const row: any = userId
      ? this.db
          .prepare(
            "SELECT password_hash FROM auth_passwords WHERE user_id = ?",
          )
          .get(userId)
      : undefined;
    const encoded: string =
      row?.password_hash ??
      // Dummy hash with production params; result is discarded.
      `scrypt$${SCRYPT_PARAMS.N}$${SCRYPT_PARAMS.r}$${SCRYPT_PARAMS.p}$` +
        `${Buffer.alloc(16).toString("base64url")}$` +
        `${Buffer.alloc(SCRYPT_PARAMS.keylen).toString("base64url")}`;
    const parts = encoded.split("$");
    if (parts.length !== 6 || parts[0] !== "scrypt") {
      return false;
    }
    const [, n, r, p, saltB64, hashB64] = parts;
    const expected = Buffer.from(hashB64, "base64url");
    let derived: Buffer;
    try {
      derived = await scryptAsync(password, Buffer.from(saltB64, "base64url"), expected.length, {
        N: Number(n),
        r: Number(r),
        p: Number(p),
        maxmem: 64 * 1024 * 1024,
      });
    } catch {
      return false;
    }
    const matches =
      derived.length === expected.length &&
      timingSafeEqual(derived, expected);
    const ok = row !== undefined && matches;
    if (userId) { if (ok) this.clearLoginLockout(userId); else if (row) this.recordLoginFailure(userId); }
    return ok;
  }

  // ---- one-time tokens: password reset / email verification ---------

  /**
   * Mints a single-use token; only its SHA-256 hash is stored.
   * Previous unused tokens for the same purpose are invalidated.
   * An outbox row records that delivery is owed (no plaintext).
   */
  createOneTimeToken(
    userId: string,
    purpose: OneTimeTokenPurpose,
    ttlMs: number,
  ): string {
    const token = `ot_${randomBytes(32).toString("base64url")}`;
    this.db
      .prepare(
        "DELETE FROM auth_tokens WHERE user_id = ? AND purpose = ? AND used_at IS NULL",
      )
      .run(userId, purpose);
    this.db
      .prepare(
        `INSERT INTO auth_tokens (token_hash, user_id, purpose, expires_at)
         VALUES (?, ?, ?, ?)`,
      )
      .run(hashSecret(token), userId, purpose, this.nowMs() + ttlMs);
    this.db
      .prepare(
        `INSERT INTO auth_email_outbox (user_id, purpose, created_at)
         VALUES (?, ?, ?)`,
      )
      .run(userId, purpose, this.nowMs());
    return token;
  }

  /** Consumes a token exactly once; returns userId or null. */
  consumeOneTimeToken(
    token: unknown,
    purpose: OneTimeTokenPurpose,
  ): string | null {
    if (
      typeof token !== "string" ||
      token.length === 0 ||
      token.length > MAX_SECRET_LENGTH
    ) {
      return null;
    }
    const hash = hashSecret(token);
    const row: any = this.db
      .prepare(
        `SELECT user_id, expires_at, used_at, token_hash
         FROM auth_tokens WHERE token_hash = ? AND purpose = ?`,
      )
      .get(hash, purpose);
    const matches = secretsEqual(row?.token_hash ?? DUMMY_HASH, hash);
    if (!row || !matches || row.used_at !== null) {
      return null;
    }
    if (Number(row.expires_at) <= this.nowMs()) {
      this.db.prepare("DELETE FROM auth_tokens WHERE token_hash = ?").run(hash);
      return null;
    }
    this.db
      .prepare("UPDATE auth_tokens SET used_at = ? WHERE token_hash = ?")
      .run(this.nowMs(), hash);
    return row.user_id as string;
  }

  // ---- cookie sessions + CSRF -----------------------------------------

  /**
   * Wave 4 retention: purge expired password-reset / email-
   * verification tokens. Dry-run counts without deleting. When
   * userIds is given the purge is scoped to those users (a
   * merchant purge never touches another merchant's tokens, or the
   * platform admin's); null purges platform-wide. Unexpired tokens
   * are never touched, used or not.
   */
  purgeExpiredOneTimeTokens(input: {
    dryRun: boolean;
    nowMs?: number;
    userIds?: string[] | null;
  }): { passwordReset: number; emailVerification: number } {
    const nowMs = input.nowMs ?? this.nowMs();
    const userIds = input.userIds ?? null;
    if (userIds !== null && userIds.length === 0) {
      return { passwordReset: 0, emailVerification: 0 };
    }
    const scope = userIds === null ? null : new Set(userIds);
    // Static SQL only (SAST rule): expired rows are fetched and the
    // merchant scope is applied in code, then deleted by hash.
    const rows = this.db
      .prepare(
        "SELECT token_hash, user_id, purpose FROM auth_tokens WHERE expires_at <= ?",
      )
      .all(nowMs) as any[];
    const counts = { passwordReset: 0, emailVerification: 0 };
    const remove = this.db.prepare(
      "DELETE FROM auth_tokens WHERE token_hash = ?",
    );
    for (const row of rows) {
      if (scope !== null && !scope.has(row.user_id)) continue;
      if (row.purpose === "password_reset") counts.passwordReset += 1;
      else if (row.purpose === "email_verification") {
        counts.emailVerification += 1;
      } else continue;
      if (!input.dryRun) remove.run(row.token_hash);
    }
    return counts;
  }

  /** Session plus its CSRF token (double-submit cookie pattern). */
  createSessionWithCsrf(userId: string): { token: string; csrfToken: string } {
    const token = this.createSession(userId);
    const csrfToken = `csrf_${randomBytes(32).toString("base64url")}`;
    this.db
      .prepare("UPDATE auth_sessions SET csrf_hash = ? WHERE token_hash = ?")
      .run(hashSecret(csrfToken), hashSecret(token));
    return { token, csrfToken };
  }

  verifyCsrf(sessionToken: unknown, csrfToken: unknown): boolean {
    if (
      typeof sessionToken !== "string" ||
      typeof csrfToken !== "string" ||
      csrfToken.length === 0 ||
      csrfToken.length > MAX_SECRET_LENGTH
    ) {
      return false;
    }
    const row: any = this.db
      .prepare("SELECT csrf_hash FROM auth_sessions WHERE token_hash = ?")
      .get(hashSecret(sessionToken));
    if (!row?.csrf_hash) {
      return false;
    }
    return secretsEqual(row.csrf_hash, hashSecret(csrfToken));
  }

  /** Revokes every session of a user, optionally keeping one token. */
  revokeAllSessions(userId: string, exceptToken?: string | null): void {
    if (exceptToken) {
      this.db
        .prepare(
          "DELETE FROM auth_sessions WHERE user_id = ? AND token_hash != ?",
        )
        .run(userId, hashSecret(exceptToken));
    } else {
      this.db
        .prepare("DELETE FROM auth_sessions WHERE user_id = ?")
        .run(userId);
    }
  }

  revokeSession(token: unknown): void {
    if (typeof token === "string" && token.length <= MAX_SECRET_LENGTH) {
      this.db
        .prepare("DELETE FROM auth_sessions WHERE token_hash = ?")
        .run(hashSecret(token));
    }
  }

  // ---- Wave 3 MFA / TOTP (G-32) --------------------------------------

  private storeMfaSecret(userId: string, secret: string): string {
    return this.mfaEncryptionKey
      ? encryptSecret(secret, this.mfaEncryptionKey, `mfa:${userId}`)
      : `plain:${secret}`;
  }

  private readMfaSecret(userId: string, stored: string): string | null {
    try {
      if (stored.startsWith("plain:")) {
        return stored.slice("plain:".length);
      }
      if (isEncryptedSecret(stored) && this.mfaEncryptionKey) {
        return decryptSecret(stored, this.mfaEncryptionKey, `mfa:${userId}`);
      }
      return null;
    } catch {
      return null;
    }
  }

  /**
   * Wave 12 migration: encrypt every plain:-stored MFA secret
   * (enabled + pending) with the configured key, in one
   * transaction. Idempotent; refuses without a key. Returns counts
   * only — never secret values.
   */
  encryptPlainMfaSecrets(): { migrated: number; alreadyEncrypted: number } {
    if (!this.mfaEncryptionKey) {
      throw new Error(
        "MFA_SECRET_ENCRYPTION_KEY is required to encrypt plain MFA secrets",
      );
    }
    const rows = this.db
      .prepare(
        "SELECT user_id, secret_stored, pending_secret_stored FROM auth_mfa",
      )
      .all() as any[];
    let migrated = 0;
    let alreadyEncrypted = 0;
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const update = this.db.prepare(
        `UPDATE auth_mfa SET secret_stored = ?, pending_secret_stored = ?
         WHERE user_id = ?`,
      );
      for (const row of rows) {
        const convert = (stored: string | null): string | null => {
          if (!stored) return stored;
          if (stored.startsWith("plain:")) {
            migrated += 1;
            return this.storeMfaSecret(
              row.user_id, stored.slice("plain:".length),
            );
          }
          alreadyEncrypted += 1;
          return stored;
        };
        update.run(
          convert(row.secret_stored),
          convert(row.pending_secret_stored),
          row.user_id,
        );
      }
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
    return { migrated, alreadyEncrypted };
  }

  mfaStatus(userId: string): {
    enabled: boolean;
    pending: boolean;
    recoveryCodesRemaining: number;
    secretEncryptedAtRest: boolean;
  } {
    const row = this.db
      .prepare("SELECT * FROM auth_mfa WHERE user_id = ?")
      .get(userId) as any;
    const remaining = this.db
      .prepare(
        "SELECT COUNT(*) AS n FROM auth_mfa_recovery WHERE user_id = ? AND used_at IS NULL",
      )
      .get(userId) as any;
    return {
      enabled: row?.enabled === 1,
      pending: Boolean(row?.pending_secret_stored),
      recoveryCodesRemaining: Number(remaining?.n ?? 0),
      secretEncryptedAtRest: Boolean(this.mfaEncryptionKey),
    };
  }

  /**
   * Starts (or restarts) enrollment: mints a pending secret and
   * returns it once with the otpauth URL. MFA is NOT enabled until
   * confirmMfaEnrollment proves the authenticator works. Refuses
   * when already enabled (disable first, with password + code).
   */
  beginMfaEnrollment(
    userId: string,
    input: { issuer: string; account: string },
  ): { secret: string; otpauthUrl: string } {
    const status = this.mfaStatus(userId);
    if (status.enabled) {
      throw new Error("MFA is already enabled; disable it before re-enrolling");
    }
    const secret = generateTotpSecret();
    const now = this.nowMs();
    this.db
      .prepare(
        `INSERT INTO auth_mfa
           (user_id, secret_stored, pending_secret_stored, enabled, last_counter, created_at, enabled_at)
         VALUES (?, NULL, ?, 0, NULL, ?, NULL)
         ON CONFLICT(user_id) DO UPDATE SET pending_secret_stored = excluded.pending_secret_stored`,
      )
      .run(userId, this.storeMfaSecret(userId, secret), now);
    return {
      secret,
      otpauthUrl: otpauthUrl({
        issuer: input.issuer,
        account: input.account,
        secret,
      }),
    };
  }

  /**
   * Confirms enrollment with a live code, enables MFA, and returns
   * recovery codes exactly once (only hashes are stored).
   */
  confirmMfaEnrollment(
    userId: string,
    code: unknown,
  ): { recoveryCodes: string[] } | null {
    const row = this.db
      .prepare("SELECT * FROM auth_mfa WHERE user_id = ?")
      .get(userId) as any;
    if (!row?.pending_secret_stored || row.enabled === 1) {
      return null;
    }
    const secret = this.readMfaSecret(userId, row.pending_secret_stored);
    if (!secret || typeof code !== "string") {
      return null;
    }
    const counter = verifyTotpCounter(secret, code);
    if (counter === null) {
      return null;
    }
    const recoveryCodes = generateRecoveryCodes(10);
    const now = this.nowMs();
    this.db.exec("BEGIN IMMEDIATE");
    try {
      this.db
        .prepare(
          `UPDATE auth_mfa
           SET secret_stored = pending_secret_stored,
               pending_secret_stored = NULL,
               enabled = 1, last_counter = ?, enabled_at = ?
           WHERE user_id = ?`,
        )
        .run(counter, now, userId);
      this.db
        .prepare("DELETE FROM auth_mfa_recovery WHERE user_id = ?")
        .run(userId);
      const insert = this.db.prepare(
        "INSERT INTO auth_mfa_recovery (user_id, code_hash, used_at) VALUES (?, ?, NULL)",
      );
      for (const recoveryCode of recoveryCodes) {
        insert.run(userId, hashRecoveryCode(recoveryCode));
      }
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
    return { recoveryCodes };
  }

  /**
   * Verifies a TOTP code (replay-proof: counter must advance) or a
   * single-use recovery code. Returns the method used, or null.
   */
  verifyMfa(
    userId: string,
    code: unknown,
  ): { method: "totp" | "recovery" } | null {
    const row = this.db
      .prepare("SELECT * FROM auth_mfa WHERE user_id = ?")
      .get(userId) as any;
    if (!row || row.enabled !== 1 || typeof code !== "string") {
      return null;
    }
    const secret = row.secret_stored
      ? this.readMfaSecret(userId, row.secret_stored)
      : null;
    if (secret) {
      const counter = verifyTotpCounter(secret, code);
      if (counter !== null) {
        if (row.last_counter !== null && counter <= row.last_counter) {
          return null; // Replay of an already-accepted code.
        }
        this.db
          .prepare("UPDATE auth_mfa SET last_counter = ? WHERE user_id = ?")
          .run(counter, userId);
        return { method: "totp" };
      }
    }
    const rows = this.db
      .prepare(
        "SELECT code_hash FROM auth_mfa_recovery WHERE user_id = ? AND used_at IS NULL",
      )
      .all(userId) as any[];
    for (const candidate of rows) {
      if (verifyRecoveryCode(code, candidate.code_hash)) {
        this.db
          .prepare(
            "UPDATE auth_mfa_recovery SET used_at = ? WHERE user_id = ? AND code_hash = ?",
          )
          .run(this.nowMs(), userId, candidate.code_hash);
        return { method: "recovery" };
      }
    }
    return null;
  }

  /** Removes MFA entirely. Caller must verify password + code first. */
  disableMfa(userId: string): boolean {
    const result = this.db
      .prepare("DELETE FROM auth_mfa WHERE user_id = ?")
      .run(userId);
    this.db
      .prepare("DELETE FROM auth_mfa_recovery WHERE user_id = ?")
      .run(userId);
    return Number(result.changes) > 0;
  }
}
