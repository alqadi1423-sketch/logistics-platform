/**
 * Fixed-window rate limiter (Phase A; G-25 multi-dimension).
 *
 * Buckets are keyed by `${bucket}:${dimensionKey}` where the
 * dimension can be a client IP (unauthenticated endpoints), a
 * merchant id, a user id, or an API key id — check() is the legacy
 * IP form, checkKey() the generic form, checkMany() applies several
 * dimensions to one request (e.g. IP + merchant + user) and blocks
 * if any dimension blocks.
 *
 * Storage sits behind RateLimitStore so a multi-node deployment can
 * swap the in-memory implementation for a shared store (Redis/PG)
 * without touching call sites. The interface is synchronous: a
 * shared-store implementation must either be sync (local cache with
 * async replication — approximate) or the integrator changes call
 * sites to await; that trade-off is documented, not hidden.
 * Single-process deployments (today) get exact counts.
 */

export interface RateLimitRule {
  /** Max requests allowed per window. */
  limit: number;
  /** Window length in milliseconds. */
  windowMs: number;
}

export interface RateLimitResult {
  allowed: boolean;
  /** Seconds until the window resets; only meaningful when blocked. */
  retryAfterSeconds: number;
  remaining: number;
}

/** Shared-store boundary (G-25). hit() counts one request. */
export interface RateLimitStore {
  hit(key: string, rule: RateLimitRule, now: number): RateLimitResult;
}

interface WindowState {
  count: number;
  resetAt: number;
}

const MAX_TRACKED_KEYS = 10_000;

export class InMemoryRateLimitStore implements RateLimitStore {
  private windows = new Map<string, WindowState>();
  private maxKeys: number;

  constructor(maxKeys: number = MAX_TRACKED_KEYS) {
    this.maxKeys = maxKeys;
  }

  hit(key: string, rule: RateLimitRule, now: number): RateLimitResult {
    let state = this.windows.get(key);
    if (!state || state.resetAt <= now) {
      if (this.windows.size >= this.maxKeys) {
        this.prune(now);
      }
      state = { count: 0, resetAt: now + rule.windowMs };
      this.windows.set(key, state);
    }
    state.count += 1;
    if (state.count > rule.limit) {
      return {
        allowed: false,
        retryAfterSeconds: Math.max(
          1,
          Math.ceil((state.resetAt - now) / 1000),
        ),
        remaining: 0,
      };
    }
    return {
      allowed: true,
      retryAfterSeconds: 0,
      remaining: rule.limit - state.count,
    };
  }

  /** Drops expired windows so the map cannot grow without bound. */
  prune(now: number = Date.now()): void {
    for (const [key, state] of this.windows) {
      if (state.resetAt <= now) {
        this.windows.delete(key);
      }
    }
    // Still full of live windows (attack): drop the oldest entries.
    while (this.windows.size >= this.maxKeys) {
      const oldest = this.windows.keys().next().value;
      if (oldest === undefined) break;
      this.windows.delete(oldest);
    }
  }

  get size(): number {
    return this.windows.size;
  }
}

/** Dimension key helpers — prefix keeps dimensions collision-free. */
export const rateLimitKey = {
  ip: (ip: string) => `ip:${ip}`,
  merchant: (merchantId: string) => `merchant:${merchantId}`,
  user: (userId: string) => `user:${userId}`,
  apiKey: (keyId: string) => `apikey:${keyId}`,
};

export class RateLimiter {
  private rules: Record<string, RateLimitRule>;
  private store: RateLimitStore;

  constructor(
    rules: Record<string, RateLimitRule>,
    store: RateLimitStore = new InMemoryRateLimitStore(),
  ) {
    this.rules = rules;
    this.store = store;
  }

  /** Generic multi-dimension check (G-25). */
  checkKey(
    bucket: string,
    dimensionKey: string,
    now: number = Date.now(),
  ): RateLimitResult {
    const rule = this.rules[bucket];
    if (!rule || rule.limit <= 0) {
      return { allowed: true, retryAfterSeconds: 0, remaining: Infinity };
    }
    return this.store.hit(`${bucket}:${dimensionKey}`, rule, now);
  }

  /** Legacy IP-dimension form, kept for existing call sites. */
  check(bucket: string, clientIp: string, now: number = Date.now()): RateLimitResult {
    return this.checkKey(bucket, rateLimitKey.ip(clientIp), now);
  }

  /**
   * Applies several dimensions to one request; blocked if any is.
   * Every dimension is counted even when an earlier one blocks —
   * a blocked request still consumed budget on the other
   * dimensions, which is the conservative (anti-abuse) choice.
   * Returns the most restrictive result (blocked first, then the
   * smallest remaining).
   */
  checkMany(
    checks: Array<{ bucket: string; key: string }>,
    now: number = Date.now(),
  ): RateLimitResult {
    let worst: RateLimitResult = {
      allowed: true,
      retryAfterSeconds: 0,
      remaining: Infinity,
    };
    for (const { bucket, key } of checks) {
      const result = this.checkKey(bucket, key, now);
      if (!result.allowed) {
        if (worst.allowed || result.retryAfterSeconds > worst.retryAfterSeconds) {
          worst = result;
        }
      } else if (worst.allowed && result.remaining < worst.remaining) {
        worst = result;
      }
    }
    return worst;
  }

  prune(now: number = Date.now()): void {
    if (this.store instanceof InMemoryRateLimitStore) {
      this.store.prune(now);
    }
  }
}

export const DEFAULT_RATE_LIMITS: Record<string, RateLimitRule> = {
  login: { limit: 10, windowMs: 5 * 60 * 1000 },
  bootstrap: { limit: 5, windowMs: 60 * 60 * 1000 },
  track: { limit: 60, windowMs: 60 * 1000 },
  // Wave 7 customer self-service writes via tracking token.
  trackRequests: { limit: 10, windowMs: 60 * 60 * 1000 },
  // Confirmation codes are 6 digits; cap guessing per client IP.
  deliver: { limit: 30, windowMs: 5 * 60 * 1000 },
  // Phase B auth flows: reset/verification requests and confirms.
  passwordReset: { limit: 5, windowMs: 60 * 60 * 1000 },
  authToken: { limit: 20, windowMs: 60 * 60 * 1000 },
  // Phase F self-service signup: account-creation abuse cap per IP.
  // A CAPTCHA is still a deployment dependency (docs/BILLING.md).
  signup: { limit: 5, windowMs: 60 * 60 * 1000 },
  // Integrations: per merchant API key (keyed by key id, not IP).
  apiKey: { limit: 300, windowMs: 60 * 1000 },
  // G-25 multi-dimension buckets (apply via checkMany alongside IP):
  // one merchant/user cannot exhaust the process for everyone else.
  merchant: { limit: 600, windowMs: 60 * 1000 },
  user: { limit: 300, windowMs: 60 * 1000 },
  // Platform admin surface and metrics scraping.
  admin: { limit: 120, windowMs: 60 * 1000 },
  metrics: { limit: 60, windowMs: 60 * 1000 },
  // Proof-photo downloads (bandwidth + privacy surface).
  proofPhoto: { limit: 120, windowMs: 60 * 1000 },
  // Wave 3: MFA code guessing + payment webhook floods (G-32/G-31).
  mfa: { limit: 10, windowMs: 5 * 60 * 1000 },
  paymentWebhook: { limit: 120, windowMs: 60 * 1000 },
  // Meta status callbacks can burst after a send wave.
  whatsappWebhook: { limit: 600, windowMs: 60 * 1000 },
  // Wave 12 proposal: analytics is the heaviest read; cap polling.
  analytics: { limit: 30, windowMs: 60 * 1000 },
};

/**
 * Default rules with operator-configured per-merchant/per-user caps
 * (RATE_LIMIT_PER_MERCHANT_PER_MINUTE / _PER_USER_, see config.ts).
 */
export function rateLimitRulesFromConfig(config: {
  rateLimitPerMerchantPerMinute?: number;
  rateLimitPerUserPerMinute?: number;
}): Record<string, RateLimitRule> {
  return {
    ...DEFAULT_RATE_LIMITS,
    merchant: {
      limit: config.rateLimitPerMerchantPerMinute ?? DEFAULT_RATE_LIMITS.merchant.limit,
      windowMs: 60 * 1000,
    },
    user: {
      limit: config.rateLimitPerUserPerMinute ?? DEFAULT_RATE_LIMITS.user.limit,
      windowMs: 60 * 1000,
    },
  };
}
