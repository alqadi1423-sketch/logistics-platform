import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { DatabaseSync } from "node:sqlite";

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
 * This is deliberately minimal: no passwords, no recovery, no
 * revocation UI. It must be replaced by real auth (hashed passwords
 * or an identity provider) before any production use.
 */

export interface Session {
  userId: string;
  expiresAt: number;
}

const SESSION_TTL_MS = 12 * 60 * 60 * 1000;
/** 24 random bytes = 192 bits of entropy; 32 bytes = 256 bits. */
const ACCESS_KEY_BYTES = 24;
const SESSION_TOKEN_BYTES = 32;
/** Anything longer than this is not a credential we issued. */
const MAX_SECRET_LENGTH = 256;
const DUMMY_HASH = hashSecret("dummy-secret-for-constant-time-compare");

const SCHEMA = `
CREATE TABLE IF NOT EXISTS auth_credentials (
  access_key_hash TEXT PRIMARY KEY,
  user_id TEXT NOT NULL UNIQUE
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
`;

function hashSecret(secret: string): string {
  return createHash("sha256").update(secret).digest("hex");
}

function secretsEqual(a: string, b: string): boolean {
  const bufA = Buffer.from(a);
  const bufB = Buffer.from(b);
  return bufA.length === bufB.length && timingSafeEqual(bufA, bufB);
}

export class AuthStore {
  db: DatabaseSync;
  ownsDb: boolean;

  constructor(db?: DatabaseSync) {
    this.db = db ?? new DatabaseSync(":memory:");
    this.ownsDb = db === undefined;
    this.db.exec(SCHEMA);
  }

  close(): void {
    if (this.ownsDb) {
      this.db.close();
    }
  }

  /** Issues a new access key for a user; the plaintext is returned once. */
  issueAccessKey(userId: string): string {
    const accessKey = `ak_${randomBytes(ACCESS_KEY_BYTES).toString("base64url")}`;
    // One live key per user: re-issuing replaces the previous hash.
    this.db
      .prepare("DELETE FROM auth_credentials WHERE user_id = ?")
      .run(userId);
    this.db
      .prepare(
        "INSERT INTO auth_credentials (access_key_hash, user_id) VALUES (?, ?)",
      )
      .run(hashSecret(accessKey), userId);
    return accessKey;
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
        "SELECT user_id, access_key_hash FROM auth_credentials WHERE access_key_hash = ?",
      )
      .get(hash);
    // Constant-time compare, including a dummy compare on miss, so
    // response timing does not reveal whether a key exists. The DB
    // lookup is by hash of a 192-bit secret, never by the secret.
    const matches = secretsEqual(row?.access_key_hash ?? DUMMY_HASH, hash);
    if (!row || !matches) {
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
      .run(hashSecret(token), userId, Date.now() + SESSION_TTL_MS);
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
    if (Number(row.expires_at) <= Date.now()) {
      this.db
        .prepare("DELETE FROM auth_sessions WHERE token_hash = ?")
        .run(hash);
      return null;
    }
    return row.user_id as string;
  }

  /** Deletes every expired session; returns how many were removed. */
  cleanupExpiredSessions(now: number = Date.now()): number {
    const result: any = this.db
      .prepare("DELETE FROM auth_sessions WHERE expires_at <= ?")
      .run(now);
    return Number(result.changes ?? 0);
  }

  revokeSession(token: unknown): void {
    if (typeof token === "string" && token.length <= MAX_SECRET_LENGTH) {
      this.db
        .prepare("DELETE FROM auth_sessions WHERE token_hash = ?")
        .run(hashSecret(token));
    }
  }
}
