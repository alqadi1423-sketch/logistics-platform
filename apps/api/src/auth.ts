import { createHash, randomBytes, timingSafeEqual } from "node:crypto";

/**
 * Interim authentication for the pre-NestJS stepping stone.
 *
 * Each user receives a random access key exactly once, at creation.
 * Only its SHA-256 hash is stored here (never in the domain layer).
 * Presenting the access key to POST /login exchanges it for a bearer
 * session token; only the token's hash is stored, with an expiry.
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

function hashSecret(secret: string): string {
  return createHash("sha256").update(secret).digest("hex");
}

function secretsEqual(a: string, b: string): boolean {
  const bufA = Buffer.from(a);
  const bufB = Buffer.from(b);
  return bufA.length === bufB.length && timingSafeEqual(bufA, bufB);
}

export class AuthStore {
  /** access-key hash -> userId */
  credentials: Map<string, string>;
  /** userId -> access-key hash (to replace a key if re-issued) */
  credentialByUser: Map<string, string>;
  /** session-token hash -> session */
  sessions: Map<string, Session>;

  constructor() {
    this.credentials = new Map();
    this.credentialByUser = new Map();
    this.sessions = new Map();
  }

  /** Issues a new access key for a user; the plaintext is returned once. */
  issueAccessKey(userId: string): string {
    const previous = this.credentialByUser.get(userId);
    if (previous) {
      this.credentials.delete(previous);
    }
    const accessKey = `ak_${randomBytes(24).toString("base64url")}`;
    const hash = hashSecret(accessKey);
    this.credentials.set(hash, userId);
    this.credentialByUser.set(userId, hash);
    return accessKey;
  }

  /**
   * Verifies an access key. If userId is given it must match the key's
   * owner. Returns the userId on success, null on failure.
   */
  verifyAccessKey(accessKey: unknown, userId?: unknown): string | null {
    if (typeof accessKey !== "string" || accessKey.length === 0) {
      return null;
    }
    const hash = hashSecret(accessKey);
    const owner = this.credentials.get(hash);
    if (!owner) {
      return null;
    }
    if (userId !== undefined && userId !== null && userId !== "") {
      if (typeof userId !== "string" || !secretsEqual(owner, userId)) {
        return null;
      }
    }
    return owner;
  }

  /** Creates a bearer session token; plaintext returned once. */
  createSession(userId: string): string {
    const token = `st_${randomBytes(32).toString("base64url")}`;
    this.sessions.set(hashSecret(token), {
      userId,
      expiresAt: Date.now() + SESSION_TTL_MS,
    });
    return token;
  }

  /** Resolves a bearer token to a userId, or null if invalid/expired. */
  authenticate(token: unknown): string | null {
    if (typeof token !== "string" || token.length === 0) {
      return null;
    }
    const hash = hashSecret(token);
    const session = this.sessions.get(hash);
    if (!session) {
      return null;
    }
    if (session.expiresAt <= Date.now()) {
      this.sessions.delete(hash);
      return null;
    }
    return session.userId;
  }

  revokeSession(token: unknown): void {
    if (typeof token === "string") {
      this.sessions.delete(hashSecret(token));
    }
  }
}
