/**
 * Environment configuration with fail-fast validation (Phase B).
 * Every variable is documented in .env.example. Invalid values
 * abort startup with all problems listed at once, instead of
 * silently falling back to a surprising default.
 */

export interface AppConfig {
  nodeEnv: "development" | "test" | "production";
  port: number;
  databasePath: string;
  /** Optional; postgres:// is recognized but not yet implemented. */
  databaseUrl: string | null;
  trustProxy: boolean;
  enableHsts: boolean;
  sessionTtlMs: number;
  /** User access-key lifetime in days (G-12); default 90. */
  accessKeyTtlDays: number;
  /**
   * Dev-only: include reset/verification tokens in API responses so
   * flows can be exercised before an email provider exists.
   * Refused in production.
   */
  devAuthTokens: boolean;
  /**
   * Notification channel (Phase D): "log" drains the outbox to the
   * log (development only in effect — it delivers nothing), "none"
   * leaves the outbox accumulating until a real WhatsApp/SMS
   * provider is chosen. Default: log outside production, none in
   * production. See docs/NOTIFICATIONS.md.
   */
  notificationProvider: "log" | "none";
  /** Seconds between outbox drain passes when a provider is on. */
  notificationIntervalSeconds: number;
  /** Public base URL for tracking links in notifications; "" = relative. */
  publicBaseUrl: string;
  /**
   * Directory for proof-of-delivery photos. Default: a `proofs`
   * folder next to the database file (inside the data volume).
   */
  proofsDir: string | null;
  /** Self-service signup (Phase F). Disable to run invite-only. */
  signupEnabled: boolean;
  /** Trial length for self-service signups, days (1-90). */
  trialDays: number;
  /**
   * VAT rate for invoices in basis points (1500 = 15%). Default 0:
   * VAT treatment is an owner/legal decision (docs/BILLING.md).
   */
  vatRateBps: number;
  /**
   * Require verified email before order creation for self-service
   * merchants (default true; admin-onboarded merchants exempt).
   */
  requireEmailVerificationForOrders: boolean;
  /**
   * Allow http:// webhook URLs (integrations). Local development
   * only; refused in production — webhook payloads and signatures
   * must travel over TLS.
   */
  webhookAllowHttp: boolean;
  /** Seconds between webhook delivery drain passes. */
  webhookIntervalSeconds: number;
}

export class ConfigError extends Error {
  problems: string[];
  constructor(problems: string[]) {
    super(`Invalid configuration:\n- ${problems.join("\n- ")}`);
    this.problems = problems;
  }
}

function parseBool(
  env: Record<string, string | undefined>,
  name: string,
  fallback: boolean,
  problems: string[],
): boolean {
  const raw = env[name];
  if (raw === undefined || raw === "") return fallback;
  if (["1", "true", "yes"].includes(raw.toLowerCase())) return true;
  if (["0", "false", "no"].includes(raw.toLowerCase())) return false;
  problems.push(`${name} must be 1/0 or true/false, got "${raw}"`);
  return fallback;
}

function parseIntInRange(
  env: Record<string, string | undefined>,
  name: string,
  fallback: number,
  min: number,
  max: number,
  problems: string[],
): number {
  const raw = env[name];
  if (raw === undefined || raw === "") return fallback;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < min || value > max) {
    problems.push(`${name} must be an integer ${min}-${max}, got "${raw}"`);
    return fallback;
  }
  return value;
}

export function loadConfig(
  env: Record<string, string | undefined> = process.env,
): AppConfig {
  const problems: string[] = [];

  const nodeEnvRaw = env.NODE_ENV ?? "development";
  const nodeEnv = ["development", "test", "production"].includes(nodeEnvRaw)
    ? (nodeEnvRaw as AppConfig["nodeEnv"])
    : "development";
  if (!["development", "test", "production"].includes(nodeEnvRaw)) {
    problems.push(
      `NODE_ENV must be development|test|production, got "${nodeEnvRaw}"`,
    );
  }

  const port = parseIntInRange(env, "PORT", 3000, 1, 65535, problems);

  const databasePath = env.DATABASE_PATH ?? "./data/logistics.db";
  if (databasePath.trim().length === 0) {
    problems.push("DATABASE_PATH must not be empty");
  }

  const databaseUrl = env.DATABASE_URL?.trim() ? env.DATABASE_URL.trim() : null;
  if (databaseUrl !== null) {
    if (/^postgres(ql)?:\/\//.test(databaseUrl)) {
      problems.push(
        "DATABASE_URL postgres:// is not implemented yet (Phase C); " +
          "use DATABASE_PATH with SQLite for now — see docs/DATABASE.md",
      );
    } else if (!databaseUrl.startsWith("sqlite:")) {
      problems.push(
        "DATABASE_URL must start with sqlite: or postgres:// (see docs/DATABASE.md)",
      );
    }
  }

  const trustProxy = parseBool(env, "TRUST_PROXY", false, problems);
  const enableHsts = parseBool(env, "ENABLE_HSTS", false, problems);
  const devAuthTokens = parseBool(env, "AUTH_DEV_TOKENS", false, problems);
  if (devAuthTokens && nodeEnv === "production") {
    problems.push(
      "AUTH_DEV_TOKENS must never be enabled in production " +
        "(it exposes password-reset/verification tokens in responses)",
    );
  }

  // SESSION_TTL is in seconds; 5 minutes to 30 days.
  const sessionTtlSeconds = parseIntInRange(
    env,
    "SESSION_TTL",
    12 * 60 * 60,
    300,
    30 * 24 * 60 * 60,
    problems,
  );

  const accessKeyTtlDays = parseIntInRange(
    env,
    "ACCESS_KEY_TTL_DAYS",
    90,
    1,
    365,
    problems,
  );

  const providerRaw = (env.NOTIFICATION_PROVIDER ?? "").trim().toLowerCase();
  let notificationProvider: AppConfig["notificationProvider"] =
    nodeEnv === "production" ? "none" : "log";
  if (providerRaw === "log" || providerRaw === "none") {
    notificationProvider = providerRaw;
  } else if (providerRaw !== "") {
    problems.push(
      `NOTIFICATION_PROVIDER must be log|none, got "${env.NOTIFICATION_PROVIDER}" ` +
        "(a real WhatsApp/SMS provider is not implemented yet — docs/NOTIFICATIONS.md)",
    );
  }
  const notificationIntervalSeconds = parseIntInRange(
    env,
    "NOTIFICATION_INTERVAL_SECONDS",
    30,
    5,
    3600,
    problems,
  );

  const publicBaseUrl = (env.PUBLIC_BASE_URL ?? "").trim().replace(/\/+$/, "");
  if (publicBaseUrl !== "" && !/^https?:\/\/[^\s/]+/.test(publicBaseUrl)) {
    problems.push(
      `PUBLIC_BASE_URL must be an http(s) URL, got "${env.PUBLIC_BASE_URL}"`,
    );
  }

  const proofsDir = env.PROOFS_DIR?.trim() ? env.PROOFS_DIR.trim() : null;

  const signupEnabled = parseBool(env, "SIGNUP_ENABLED", true, problems);
  const trialDays = parseIntInRange(env, "TRIAL_DAYS", 14, 1, 90, problems);
  const vatRateBps = parseIntInRange(env, "VAT_RATE_BPS", 0, 0, 10_000, problems);
  const requireEmailVerificationForOrders = parseBool(
    env,
    "REQUIRE_EMAIL_VERIFICATION_FOR_ORDERS",
    true,
    problems,
  );
  const webhookAllowHttp = parseBool(env, "WEBHOOK_ALLOW_HTTP", false, problems);
  if (webhookAllowHttp && nodeEnv === "production") {
    problems.push(
      "WEBHOOK_ALLOW_HTTP must never be enabled in production " +
        "(webhook URLs must be https)",
    );
  }
  const webhookIntervalSeconds = parseIntInRange(
    env,
    "WEBHOOK_INTERVAL_SECONDS",
    15,
    5,
    3600,
    problems,
  );

  if (problems.length > 0) {
    throw new ConfigError(problems);
  }

  return {
    nodeEnv,
    port,
    databasePath,
    databaseUrl,
    trustProxy,
    enableHsts,
    sessionTtlMs: sessionTtlSeconds * 1000,
    accessKeyTtlDays,
    devAuthTokens,
    notificationProvider,
    notificationIntervalSeconds,
    publicBaseUrl,
    proofsDir,
    signupEnabled,
    trialDays,
    vatRateBps,
    requireEmailVerificationForOrders,
    webhookAllowHttp,
    webhookIntervalSeconds,
  };
}
