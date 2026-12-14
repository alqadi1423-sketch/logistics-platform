import type { SmtpConfig } from "./email.ts";
import { tileUrlProblem, type MapConfig } from "./maps.ts";
import type { WhatsAppConfig } from "./whatsapp.ts";

/**
 * Environment configuration with fail-fast validation (Phase B,
 * extended Wave 2: G-16/G-17/G-18/G-19/G-25/G-26).
 * Variables are documented in .env.example and docs/NOTIFICATIONS.md
 * / docs/DEPLOYMENT.md. Secret values (tokens, SMTP password,
 * encryption keys) are validated without ever being echoed into
 * error messages, and must never be logged by callers. Invalid values
 * abort startup with all problems listed at once, instead of
 * silently falling back to a surprising default.
 */

export interface AppConfig {
  nodeEnv: "development" | "test" | "production";
  port: number;
  databasePath: string;
  /**
   * Optional; postgres:// is recognized but REFUSED: the schema/RLS
   * SQL exists (db/postgres/001_schema.sql, G-16/G-24) but there is
   * no PostgreSQL driver/repository yet (zero-dependency rule), so
   * startup fails loudly instead of silently using SQLite.
   */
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
  notificationProvider: "log" | "none" | "http" | "whatsapp";
  /**
   * Official WhatsApp Cloud API adapter config; null unless
   * NOTIFICATION_PROVIDER=whatsapp (OFF by default). Secrets are
   * env-only and never logged. See docs/NOTIFICATIONS.md.
   */
  whatsapp: WhatsAppConfig | null;
  /** Embedded live map; tileUrl null = off (default). docs/MAPS.md. */
  map: MapConfig;
  /** Generic HTTPS notification endpoint (NOTIFICATION_HTTP_URL). */
  notificationHttpUrl: string | null;
  /** Bearer token for that endpoint (secret; never log). */
  notificationHttpToken: string | null;
  notificationHttpTimeoutMs: number;
  /** Dev-only http:// notification endpoint; refused in production. */
  notificationAllowHttp: boolean;
  /** SMTP sender config (G-17); null = no email provider configured. */
  smtp: SmtpConfig | null;
  /** Expose GET /metrics (integrator wires the route). Default true. */
  metricsEnabled: boolean;
  /** Optional bearer token required for /metrics (secret; never log). */
  metricsToken: string | null;
  /** AES-256-GCM key, 32-byte base64 (secret; never log). */
  backupEncryptionKey: string | null;
  /** Offsite backup hook command, execFile without shell (G-19). */
  backupOffsiteCommand: string | null;
  /** AES-256-GCM key for webhook secrets at rest (secret; never log). */
  webhookSecretEncryptionKey: string | null;
  /** Per-merchant request cap per minute (G-25 multi-dimension limits). */
  rateLimitPerMerchantPerMinute: number;
  /** Per-user request cap per minute (G-25). */
  rateLimitPerUserPerMinute: number;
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
  /** AES-256-GCM key for MFA TOTP secrets at rest (G-32; secret). */
  mfaSecretEncryptionKey: string | null;
  /** Issuer label shown in authenticator apps (MFA_ISSUER). */
  mfaIssuer: string;
  /**
   * Generic payment provider preparation (G-31): provider key +
   * webhook signing secret. Both null until a gateway is chosen
   * (Q-013); checkout sessions then stay requires_provider and the
   * webhook endpoint refuses. Secret never logged.
   */
  paymentProvider: string | null;
  paymentWebhookSecret: string | null;
  /** Platform seller identity for invoice tax snapshots (G-31). */
  sellerName: string | null;
  sellerVatNumber: string | null;
  /** Wave 8 distance-matrix provider (pattern 6): off unless URL set. */
  distanceProviderUrl: string | null;
  distanceProviderStyle: "osrm" | "graphhopper";
  distanceProviderApiKey: string | null;
  /** Wave 12 proposal: analytics cache TTL seconds (default 60, 0=off). */
  analyticsCacheTtlSeconds: number;
  /** Wave 12 proposal: analytics requests per minute per IP (default 30). */
  analyticsRateLimitPerMinute: number;
  /** Wave 12: MFA_REQUIRE_ENCRYPTION=1 fails startup without a key. */
  mfaRequireEncryption: boolean;
  /** Non-fatal configuration warnings (never contain secret values). */
  warnings: string[];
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

/** Validates a 32-byte base64 secret key without echoing its value. */
function parseEncryptionKeyVar(
  env: Record<string, string | undefined>,
  name: string,
  problems: string[],
): string | null {
  const raw = env[name]?.trim();
  if (!raw) return null;
  if (Buffer.from(raw, "base64").length !== 32) {
    problems.push(
      `${name} must be a 32-byte key, base64-encoded ` +
        "(generate: node -e \"console.log(require('crypto').randomBytes(32).toString('base64'))\")",
    );
    return null;
  }
  return raw;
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
        "DATABASE_URL postgres:// is not implemented yet: the PostgreSQL " +
          "schema + RLS policies exist (db/postgres/001_schema.sql) but " +
          "there is no PostgreSQL driver/repository in this build " +
          "(zero-dependency rule; adding one is an owner decision). " +
          "Unset DATABASE_URL and use DATABASE_PATH with SQLite — " +
          "see docs/DATABASE.md",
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
  if (
    providerRaw === "log" ||
    providerRaw === "none" ||
    providerRaw === "http" ||
    providerRaw === "whatsapp"
  ) {
    notificationProvider = providerRaw;
  } else if (providerRaw !== "") {
    problems.push(
      `NOTIFICATION_PROVIDER must be log|none|http|whatsapp, got "${env.NOTIFICATION_PROVIDER}" ` +
        "(http = generic HTTPS endpoint, whatsapp = Meta Cloud API, docs/NOTIFICATIONS.md)",
    );
  }
  const notificationAllowHttp = parseBool(
    env,
    "NOTIFICATION_ALLOW_HTTP",
    false,
    problems,
  );
  if (notificationAllowHttp && nodeEnv === "production") {
    problems.push(
      "NOTIFICATION_ALLOW_HTTP must never be enabled in production " +
        "(notification payloads carry confirmation codes; https only)",
    );
  }
  const notificationHttpUrl = env.NOTIFICATION_HTTP_URL?.trim()
    ? env.NOTIFICATION_HTTP_URL.trim()
    : null;
  if (notificationProvider === "http" && notificationHttpUrl === null) {
    problems.push(
      "NOTIFICATION_HTTP_URL is required when NOTIFICATION_PROVIDER=http",
    );
  }
  if (notificationHttpUrl !== null) {
    let parsed: URL | null = null;
    try {
      parsed = new URL(notificationHttpUrl);
    } catch {
      problems.push("NOTIFICATION_HTTP_URL must be a valid URL");
    }
    if (parsed) {
      const httpsOk = parsed.protocol === "https:";
      const httpOk = parsed.protocol === "http:" && notificationAllowHttp;
      if (!httpsOk && !httpOk) {
        problems.push(
          "NOTIFICATION_HTTP_URL must be https:// " +
            "(http:// only with NOTIFICATION_ALLOW_HTTP=1 outside production)",
        );
      }
      if (parsed.username || parsed.password) {
        problems.push(
          "NOTIFICATION_HTTP_URL must not contain credentials; " +
            "use NOTIFICATION_HTTP_TOKEN instead",
        );
      }
    }
  }
  const notificationHttpToken = env.NOTIFICATION_HTTP_TOKEN?.trim()
    ? env.NOTIFICATION_HTTP_TOKEN.trim()
    : null;
  const notificationHttpTimeoutMs =
    parseIntInRange(env, "NOTIFICATION_HTTP_TIMEOUT_SECONDS", 10, 1, 60, problems) *
    1000;
  const notificationIntervalSeconds = parseIntInRange(
    env,
    "NOTIFICATION_INTERVAL_SECONDS",
    30,
    5,
    3600,
    problems,
  );

  // WhatsApp Cloud API (official adapter): OFF unless the provider
  // is explicitly whatsapp. When on, every credential is required
  // up front — a half-configured channel must fail at startup, not
  // silently drop customer codes. Values are never echoed.
  const whatsappVars = [
    "WHATSAPP_ACCESS_TOKEN",
    "WHATSAPP_PHONE_NUMBER_ID",
    "WHATSAPP_APP_SECRET",
    "WHATSAPP_WEBHOOK_VERIFY_TOKEN",
  ] as const;
  const whatsappRaw = Object.fromEntries(
    whatsappVars.map((name) => [name, env[name]?.trim() ? env[name]!.trim() : null]),
  ) as Record<(typeof whatsappVars)[number], string | null>;
  const whatsappDailyCap = parseIntInRange(
    env, "WHATSAPP_DAILY_MESSAGE_CAP", 1000, 1, 1_000_000, problems,
  );
  const whatsappTimeoutMs =
    parseIntInRange(env, "WHATSAPP_TIMEOUT_SECONDS", 10, 1, 60, problems) * 1000;
  const whatsappApiVersion = env.WHATSAPP_API_VERSION?.trim() || "v21.0";
  if (!/^v\d+\.\d+$/.test(whatsappApiVersion)) {
    problems.push("WHATSAPP_API_VERSION must look like v21.0");
  }
  const whatsappTemplateLanguage =
    env.WHATSAPP_TEMPLATE_LANGUAGE?.trim() || "ar";
  if (!/^[a-z]{2,3}(_[A-Z]{2})?$/.test(whatsappTemplateLanguage)) {
    problems.push("WHATSAPP_TEMPLATE_LANGUAGE must be a Meta language code like ar");
  }
  const whatsappTemplatePrefix = env.WHATSAPP_TEMPLATE_PREFIX?.trim() || "";
  if (!/^[a-z0-9_]*$/.test(whatsappTemplatePrefix)) {
    problems.push("WHATSAPP_TEMPLATE_PREFIX must be lowercase letters, digits, underscores");
  }
  const whatsappCountryCode = env.WHATSAPP_DEFAULT_COUNTRY_CODE?.trim() || "966";
  if (!/^[1-9]\d{0,2}$/.test(whatsappCountryCode)) {
    problems.push("WHATSAPP_DEFAULT_COUNTRY_CODE must be 1-3 digits, e.g. 966");
  }
  const whatsappCapTimezone = env.WHATSAPP_CAP_TIMEZONE?.trim() || "Asia/Riyadh";
  try {
    new Intl.DateTimeFormat("en", { timeZone: whatsappCapTimezone });
  } catch {
    problems.push("WHATSAPP_CAP_TIMEZONE must be an IANA timezone like Asia/Riyadh");
  }
  const whatsappMerchantPhone = env.WHATSAPP_MERCHANT_PHONE?.trim()
    ? env.WHATSAPP_MERCHANT_PHONE.trim()
    : null;
  let whatsapp: WhatsAppConfig | null = null;
  if (notificationProvider === "whatsapp") {
    for (const name of whatsappVars) {
      if (!whatsappRaw[name]) {
        problems.push(
          `${name} is required when NOTIFICATION_PROVIDER=whatsapp`,
        );
      }
    }
    if (
      whatsappRaw.WHATSAPP_PHONE_NUMBER_ID &&
      !/^\d+$/.test(whatsappRaw.WHATSAPP_PHONE_NUMBER_ID)
    ) {
      problems.push("WHATSAPP_PHONE_NUMBER_ID must be digits (Meta phone number id)");
    }
    if (whatsappVars.every((name) => whatsappRaw[name])) {
      whatsapp = {
        accessToken: whatsappRaw.WHATSAPP_ACCESS_TOKEN!,
        phoneNumberId: whatsappRaw.WHATSAPP_PHONE_NUMBER_ID!,
        appSecret: whatsappRaw.WHATSAPP_APP_SECRET!,
        webhookVerifyToken: whatsappRaw.WHATSAPP_WEBHOOK_VERIFY_TOKEN!,
        apiVersion: whatsappApiVersion,
        templateLanguage: whatsappTemplateLanguage,
        templatePrefix: whatsappTemplatePrefix,
        dailyMessageCap: whatsappDailyCap,
        capTimezone: whatsappCapTimezone,
        defaultCountryCode: whatsappCountryCode,
        merchantPhone: whatsappMerchantPhone,
        timeoutMs: whatsappTimeoutMs,
      };
    }
  }

  // Embedded live map: OFF by default (no tile URL bundled, no
  // tile server contacted). Attribution is mandatory with a tile
  // URL — every tile provider's terms require it.
  const mapTileUrl = env.MAP_TILE_URL?.trim() ? env.MAP_TILE_URL.trim() : null;
  const mapAttribution = env.MAP_TILE_ATTRIBUTION?.trim()
    ? env.MAP_TILE_ATTRIBUTION.trim()
    : null;
  if (mapTileUrl !== null) {
    const problem = tileUrlProblem(mapTileUrl, nodeEnv === "production");
    if (problem) problems.push(problem);
    if (mapAttribution === null) {
      problems.push(
        "MAP_TILE_ATTRIBUTION is required with MAP_TILE_URL (tile provider terms)",
      );
    }
  }
  if (mapAttribution !== null && mapAttribution.length > 300) {
    problems.push("MAP_TILE_ATTRIBUTION must be at most 300 characters");
  }
  const map: MapConfig = {
    tileUrl: mapTileUrl,
    attribution: mapAttribution,
    maxZoom: parseIntInRange(env, "MAP_TILE_MAX_ZOOM", 18, 1, 22, problems),
    refreshSeconds: parseIntInRange(
      env, "MAP_REFRESH_SECONDS", 30, 10, 300, problems,
    ),
  };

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

  // SMTP (G-17): configured iff SMTP_HOST is set; partial config is
  // an error, never a silent fallback. Password never echoed.
  let smtp: SmtpConfig | null = null;
  const smtpHost = env.SMTP_HOST?.trim() ? env.SMTP_HOST.trim() : null;
  const smtpFrom = env.SMTP_FROM?.trim() ? env.SMTP_FROM.trim() : null;
  const smtpUser = env.SMTP_USER?.trim() ? env.SMTP_USER.trim() : null;
  const smtpPass = env.SMTP_PASS ? env.SMTP_PASS : null;
  if (smtpHost !== null || smtpFrom !== null || smtpUser !== null) {
    if (smtpHost === null) problems.push("SMTP_HOST is required to enable email");
    if (smtpFrom === null || !smtpFrom.includes("@")) {
      problems.push("SMTP_FROM must be an email address (required with SMTP_HOST)");
    }
    if ((smtpUser === null) !== (smtpPass === null)) {
      problems.push("SMTP_USER and SMTP_PASS must be set together");
    }
    const smtpSecure = parseBool(env, "SMTP_SECURE", false, problems);
    const smtpPort = parseIntInRange(
      env,
      "SMTP_PORT",
      smtpSecure ? 465 : 587,
      1,
      65535,
      problems,
    );
    if (smtpHost !== null && smtpFrom !== null && smtpFrom.includes("@")) {
      smtp = {
        host: smtpHost,
        port: smtpPort,
        secure: smtpSecure,
        starttls: parseBool(env, "SMTP_STARTTLS", !smtpSecure, problems),
        user: smtpUser,
        pass: smtpPass,
        from: smtpFrom,
        timeoutMs:
          parseIntInRange(env, "SMTP_TIMEOUT_SECONDS", 15, 1, 120, problems) *
          1000,
      };
    }
  }

  const metricsEnabled = parseBool(env, "METRICS_ENABLED", true, problems);
  const metricsToken = env.METRICS_TOKEN?.trim() ? env.METRICS_TOKEN.trim() : null;
  const backupEncryptionKey = parseEncryptionKeyVar(
    env,
    "BACKUP_ENCRYPTION_KEY",
    problems,
  );
  const backupOffsiteCommand = env.BACKUP_OFFSITE_COMMAND?.trim()
    ? env.BACKUP_OFFSITE_COMMAND.trim()
    : null;
  const webhookSecretEncryptionKey = parseEncryptionKeyVar(
    env,
    "WEBHOOK_SECRET_ENCRYPTION_KEY",
    problems,
  );
  const mfaSecretEncryptionKey = parseEncryptionKeyVar(
    env,
    "MFA_SECRET_ENCRYPTION_KEY",
    problems,
  );
  const mfaRequireEncryption = parseBool(
    env, "MFA_REQUIRE_ENCRYPTION", false, problems,
  );
  const warnings: string[] = [];
  if (
    notificationProvider !== "whatsapp" &&
    whatsappVars.some((name) => whatsappRaw[name])
  ) {
    warnings.push(
      "WHATSAPP_* credentials are set but NOTIFICATION_PROVIDER is not " +
        "whatsapp: WhatsApp sending and its webhook stay OFF",
    );
  }
  if (!mfaSecretEncryptionKey && mfaRequireEncryption) {
    problems.push(
      "MFA_REQUIRE_ENCRYPTION=1 but MFA_SECRET_ENCRYPTION_KEY is not set: " +
        "set a 32-byte base64 key or unset MFA_REQUIRE_ENCRYPTION",
    );
  } else if (!mfaSecretEncryptionKey && nodeEnv === "production") {
    warnings.push(
      "MFA_SECRET_ENCRYPTION_KEY is not set in production: MFA secrets " +
        "will be stored plain:-prefixed (proposal: set the key and " +
        "MFA_REQUIRE_ENCRYPTION=1; run scripts/migrate-mfa-secrets.mjs)",
    );
  }
  const analyticsCacheTtlSeconds = parseIntInRange(
    env, "ANALYTICS_CACHE_TTL_SECONDS", 60, 0, 3600, problems,
  );
  const analyticsRateLimitPerMinute = parseIntInRange(
    env, "ANALYTICS_RATE_LIMIT_PER_MINUTE", 30, 1, 100_000, problems,
  );
  const mfaIssuer = env.MFA_ISSUER?.trim() ? env.MFA_ISSUER.trim() : "Logistics Platform";
  if (mfaIssuer.length > 64) problems.push("MFA_ISSUER must be at most 64 characters");
  const paymentProvider = env.PAYMENT_PROVIDER?.trim()
    ? env.PAYMENT_PROVIDER.trim()
    : null;
  const paymentWebhookSecret = env.PAYMENT_WEBHOOK_SECRET
    ? env.PAYMENT_WEBHOOK_SECRET
    : null;
  if ((paymentProvider === null) !== (paymentWebhookSecret === null)) {
    problems.push(
      "PAYMENT_PROVIDER and PAYMENT_WEBHOOK_SECRET must be set together",
    );
  }
  if (paymentWebhookSecret !== null && paymentWebhookSecret.length < 16) {
    problems.push("PAYMENT_WEBHOOK_SECRET must be at least 16 characters");
  }
  const sellerName = env.SELLER_NAME?.trim() ? env.SELLER_NAME.trim() : null;
  const sellerVatNumber = env.SELLER_VAT_NUMBER?.trim()
    ? env.SELLER_VAT_NUMBER.trim()
    : null;
  if (sellerVatNumber !== null && !/^3\d{13}3$/.test(sellerVatNumber)) {
    problems.push(
      "SELLER_VAT_NUMBER must be 15 digits starting and ending with 3",
    );
  }
  const distanceProviderUrl = env.DISTANCE_PROVIDER_URL?.trim()
    ? env.DISTANCE_PROVIDER_URL.trim() : null;
  if (distanceProviderUrl !== null) {
    try { const u = new URL(distanceProviderUrl);
      if (u.protocol !== "https:" && !(u.protocol === "http:" && nodeEnv !== "production"))
        problems.push("DISTANCE_PROVIDER_URL must be https (http only outside production)");
    } catch { problems.push("DISTANCE_PROVIDER_URL must be a valid URL"); }
  }
  const distanceProviderStyleRaw = env.DISTANCE_PROVIDER_STYLE?.trim() || "osrm";
  if (!["osrm","graphhopper"].includes(distanceProviderStyleRaw))
    problems.push("DISTANCE_PROVIDER_STYLE must be osrm or graphhopper");
  const distanceProviderStyle = distanceProviderStyleRaw as "osrm"|"graphhopper";
  const distanceProviderApiKey = env.DISTANCE_PROVIDER_API_KEY ? env.DISTANCE_PROVIDER_API_KEY : null;
  const rateLimitPerMerchantPerMinute = parseIntInRange(
    env,
    "RATE_LIMIT_PER_MERCHANT_PER_MINUTE",
    600,
    1,
    100_000,
    problems,
  );
  const rateLimitPerUserPerMinute = parseIntInRange(
    env,
    "RATE_LIMIT_PER_USER_PER_MINUTE",
    300,
    1,
    100_000,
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
    whatsapp,
    map,
    notificationIntervalSeconds,
    publicBaseUrl,
    proofsDir,
    signupEnabled,
    trialDays,
    vatRateBps,
    requireEmailVerificationForOrders,
    webhookAllowHttp,
    webhookIntervalSeconds,
    notificationHttpUrl,
    notificationHttpToken,
    notificationHttpTimeoutMs,
    notificationAllowHttp,
    smtp,
    metricsEnabled,
    metricsToken,
    backupEncryptionKey,
    backupOffsiteCommand,
    webhookSecretEncryptionKey,
    rateLimitPerMerchantPerMinute,
    rateLimitPerUserPerMinute,
    mfaSecretEncryptionKey,
    mfaIssuer,
    paymentProvider,
    paymentWebhookSecret,
    sellerName,
    sellerVatNumber,
    distanceProviderUrl,
    distanceProviderStyle,
    distanceProviderApiKey,
    analyticsCacheTtlSeconds,
    analyticsRateLimitPerMinute,
    mfaRequireEncryption,
    warnings,
  };
}
