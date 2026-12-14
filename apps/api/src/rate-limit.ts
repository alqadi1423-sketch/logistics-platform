/**
 * In-memory fixed-window rate limiter (Phase A hardening).
 *
 * One limiter instance per process; buckets are keyed by
 * `${bucket}:${clientIp}`. This protects the unauthenticated
 * endpoints (/login, /bootstrap, /track/:token) from brute force
 * and token guessing in a single-process deployment. A multi-node
 * deployment must move this to a shared store (Phase B/C).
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

interface WindowState {
  count: number;
  resetAt: number;
}

const MAX_TRACKED_KEYS = 10_000;

export class RateLimiter {
  private windows = new Map<string, WindowState>();
  private rules: Record<string, RateLimitRule>;

  constructor(rules: Record<string, RateLimitRule>) {
    this.rules = rules;
  }

  check(bucket: string, clientIp: string, now: number = Date.now()): RateLimitResult {
    const rule = this.rules[bucket];
    if (!rule || rule.limit <= 0) {
      return { allowed: true, retryAfterSeconds: 0, remaining: Infinity };
    }
    const key = `${bucket}:${clientIp}`;
    let state = this.windows.get(key);
    if (!state || state.resetAt <= now) {
      if (this.windows.size >= MAX_TRACKED_KEYS) {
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
    while (this.windows.size >= MAX_TRACKED_KEYS) {
      const oldest = this.windows.keys().next().value;
      if (oldest === undefined) break;
      this.windows.delete(oldest);
    }
  }
}

export const DEFAULT_RATE_LIMITS: Record<string, RateLimitRule> = {
  login: { limit: 10, windowMs: 5 * 60 * 1000 },
  bootstrap: { limit: 5, windowMs: 60 * 60 * 1000 },
  track: { limit: 60, windowMs: 60 * 1000 },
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
};
