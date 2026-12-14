import { createServer } from "node:http";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createHash } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  DomainError,
  haversineMeters,
  LogisticsService,
  navigationUrl,
  OrderImportError,
  SqliteRepository,
  toCsv,
} from "../../../packages/domain/src/index.ts";
import {
  createNotificationWorker,
  LogNotificationProvider,
  type NotificationProvider,
  type NotificationWorker,
} from "./notifications.ts";
import {
  AuthStore,
  RESET_TOKEN_TTL_MS,
  VERIFY_TOKEN_TTL_MS,
} from "./auth.ts";
import { loadConfig, type AppConfig } from "./config.ts";
import {
  assertWebhookUrlAllowed,
  createWebhookSender,
  createWebhookWorker,
  WebhookUrlError,
  type WebhookResolver,
  type WebhookWorker,
} from "./webhooks.ts";
import {
  DEFAULT_RATE_LIMITS,
  RateLimiter,
  type RateLimitRule,
} from "./rate-limit.ts";

/**
 * Runnable HTTP API over LogisticsService, Node built-ins only.
 * Interim stepping stone before NestJS/PostgreSQL: all business rules
 * stay in the domain service; this layer only does HTTP, auth
 * (see auth.ts: email/password + access keys, cookie sessions with
 * CSRF for the dashboard, Bearer for API clients), input-shape
 * checks, and error mapping.
 *
 * State persists in one SQLite file (domain data + auth) via
 * node:sqlite, so restarts keep merchants, orders, credentials, and
 * sessions. `npm start` uses DATABASE_PATH, defaulting to
 * ./data/logistics.db; createApp() without a path uses :memory:
 * (tests pass a temp file or :memory: explicitly).
 */

const MAX_BODY_BYTES = 64 * 1024;
/** Deliver route carries a base64 proof photo; decoded cap below. */
const MAX_DELIVER_BODY_BYTES = 2_500_000;
/** CSV order import (Phase E): 500 rows fit comfortably. */
const MAX_IMPORT_BODY_BYTES = 1_000_000;
const MAX_PROOF_PHOTO_BYTES = 1_500_000;
const MAX_ID_LENGTH = 128;
const ID_PATTERN = /^[A-Za-z0-9_-]+$/;

/**
 * Security headers on every response. Dashboard JS/CSS are separate
 * same-origin files (/app.js, /style.css, Phase C), so the CSP needs
 * no inline allowances. Framing is denied and API responses are
 * never cached (static assets override cache-control). HSTS is
 * added only when the request is known to be HTTPS (see trustProxy).
 */
const SECURITY_HEADERS: Record<string, string> = {
  "content-security-policy":
    "default-src 'self'; script-src 'self'; " +
    "style-src 'self'; img-src 'self' data:; " +
    "connect-src 'self'; font-src 'self'; object-src 'none'; " +
    "base-uri 'none'; form-action 'self'; frame-ancestors 'none'",
  "x-content-type-options": "nosniff",
  "referrer-policy": "no-referrer",
  "x-frame-options": "DENY",
  "cross-origin-resource-policy": "same-origin",
  // Driver view (Phase D) needs camera capture + geolocation on
  // this origin only; everything else stays denied.
  "permissions-policy": "camera=(self), microphone=(), geolocation=(self)",
  "cache-control": "no-store",
};

function applySecurityHeaders(req: any, res: any, trustProxy: boolean): void {
  for (const [name, value] of Object.entries(SECURITY_HEADERS)) {
    res.setHeader(name, value);
  }
  const forwardedProto = trustProxy
    ? String(req.headers["x-forwarded-proto"] ?? "").split(",")[0].trim()
    : "";
  if (forwardedProto === "https" || process.env.ENABLE_HSTS === "1") {
    res.setHeader(
      "strict-transport-security",
      "max-age=31536000; includeSubDomains",
    );
  }
}

/** Path safe for logs/errors: tracking tokens and query strings removed. */
function redactedPath(path: string): string {
  return path.replace(/^\/track\/[^/]+$/, "/track/[redacted]");
}

function clientIp(req: any, trustProxy: boolean): string {
  if (trustProxy) {
    const forwarded = String(req.headers["x-forwarded-for"] ?? "")
      .split(",")[0]
      .trim();
    if (forwarded.length > 0 && forwarded.length <= 64) {
      return forwarded;
    }
  }
  return String(req.socket?.remoteAddress ?? "unknown").slice(0, 64);
}

function parseCookies(header: unknown): Record<string, string> {
  const cookies: Record<string, string> = {};
  if (typeof header !== "string" || header.length > 4096) return cookies;
  for (const part of header.split(";")) {
    const eq = part.indexOf("=");
    if (eq <= 0) continue;
    const name = part.slice(0, eq).trim();
    const value = part.slice(eq + 1).trim();
    if (name === "session" || name === "csrf") {
      cookies[name] = value.slice(0, 512);
    }
  }
  return cookies;
}

function safeDecode(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    throw new HttpError(400, "VALIDATION", "Malformed URL encoding");
  }
}

function requireIdParam(value: string, field: string): string {
  if (
    value.length === 0 ||
    value.length > MAX_ID_LENGTH ||
    !ID_PATTERN.test(value)
  ) {
    throw new HttpError(400, "VALIDATION", `Invalid ${field}`);
  }
  return value;
}

const ERROR_STATUS: Record<string, number> = {
  VALIDATION: 400,
  NOT_FOUND: 404,
  FORBIDDEN: 403,
  TENANT_ISOLATION: 403,
  // Phase F commercial errors (Arabic message + details included).
  PLAN_LIMIT_EXCEEDED: 403,
  SUBSCRIPTION_INACTIVE: 402,
  EMAIL_NOT_VERIFIED: 403,
  MERCHANT_SUSPENDED: 403,
};

class HttpError extends Error {
  status: number;
  code: string;
  messageAr?: string;
  constructor(
    status: number,
    code: string,
    message: string,
    messageAr?: string,
  ) {
    super(message);
    this.status = status;
    this.code = code;
    this.messageAr = messageAr;
  }
}

function sendJson(res: any, status: number, body: unknown): void {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(payload),
  });
  res.end(payload);
}

function sendError(
  res: any,
  status: number,
  code: string,
  message: string,
  extra: Record<string, unknown> = {},
): void {
  sendJson(res, status, { error: { code, message, ...extra } });
}

function escapeHtml(value: unknown): string {
  return String(value ?? "").replace(/[&<>"']/g, (c) =>
    ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c] as string,
  );
}

function moneyAr(minor: number): string {
  return `${(minor / 100).toFixed(2)} ر.س`;
}

/** Printable Arabic invoice page (Phase F; no PDF dependency). */
function invoiceHtml(invoice: any, merchantName: string): string {
  const statusAr: Record<string, string> = {
    draft: "مسودة",
    issued: "صادرة",
    paid: "مدفوعة",
    void: "ملغاة",
  };
  const lines = (invoice.lines ?? [])
    .map(
      (line: any) =>
        `<tr><td>${escapeHtml(line.description)}</td>` +
        `<td>${escapeHtml(line.quantity)}</td>` +
        `<td>${moneyAr(line.unitAmountMinor)}</td>` +
        `<td>${moneyAr(line.amountMinor)}</td></tr>`,
    )
    .join("");
  return `<!DOCTYPE html>
<html lang="ar" dir="rtl">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>فاتورة ${escapeHtml(invoice.number)}</title>
<link rel="stylesheet" href="/style.css">
</head>
<body>
<main class="narrow-main">
<section>
<h2>فاتورة اشتراك — <span dir="ltr">${escapeHtml(invoice.number)}</span></h2>
<p>المتجر: <b>${escapeHtml(merchantName)}</b></p>
<p>الحالة: <span class="badge">${escapeHtml(statusAr[invoice.status] ?? invoice.status)}</span></p>
<p>الفترة: <span dir="ltr">${escapeHtml(String(invoice.periodStart).slice(0, 10))}</span>
إلى <span dir="ltr">${escapeHtml(String(invoice.periodEnd).slice(0, 10))}</span></p>
${invoice.dueAt ? `<p>تاريخ الاستحقاق: <span dir="ltr">${escapeHtml(String(invoice.dueAt).slice(0, 10))}</span></p>` : ""}
<div class="table-wrap"><table>
<thead><tr><th>البند</th><th>الكمية</th><th>سعر الوحدة</th><th>المبلغ</th></tr></thead>
<tbody>${lines}</tbody>
</table></div>
<table>
<tr><th>المجموع قبل الضريبة</th><td>${moneyAr(invoice.subtotalMinor)}</td></tr>
<tr><th>ضريبة القيمة المضافة (${(invoice.vatRateBps / 100).toFixed(2)}٪)</th><td>${moneyAr(invoice.vatMinor)}</td></tr>
<tr><th>الإجمالي المستحق</th><td><b>${moneyAr(invoice.totalMinor)}</b></td></tr>
</table>
${invoice.paidAt ? `<p>دُفعت في <span dir="ltr">${escapeHtml(String(invoice.paidAt).slice(0, 10))}</span>${invoice.paymentReference ? ` — مرجع: <span dir="ltr">${escapeHtml(invoice.paymentReference)}</span>` : ""}</p>` : ""}
${invoice.note ? `<p class="muted">${escapeHtml(invoice.note)}</p>` : ""}
<p class="muted">هذه الفاتورة صادرة من المنصة؛ الدفع حاليًا بتحويل يدوي يُسجَّل من إدارة المنصة حتى اعتماد بوابة دفع.</p>
</section>
</main>
</body>
</html>`;
}

async function readJsonBody(
  req: any,
  maxBytes: number = MAX_BODY_BYTES,
): Promise<Record<string, any>> {
  const contentType = String(req.headers["content-type"] ?? "")
    .split(";")[0]
    .trim()
    .toLowerCase();
  const declaredLength = Number(req.headers["content-length"] ?? 0);
  if (declaredLength > maxBytes) {
    throw new HttpError(413, "PAYLOAD_TOO_LARGE", "Request body too large");
  }
  if (declaredLength > 0 && contentType !== "application/json") {
    throw new HttpError(
      415,
      "UNSUPPORTED_MEDIA_TYPE",
      "Request body must be application/json",
    );
  }
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > maxBytes) {
      throw new HttpError(413, "PAYLOAD_TOO_LARGE", "Request body too large");
    }
    chunks.push(chunk);
  }
  if (size === 0) {
    return {};
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    throw new HttpError(400, "VALIDATION", "Request body must be valid JSON");
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new HttpError(400, "VALIDATION", "Request body must be a JSON object");
  }
  return parsed as Record<string, any>;
}

/** Raw text body for the CSV import route (Phase E). */
async function readTextBody(req: any, maxBytes: number): Promise<string> {
  const contentType = String(req.headers["content-type"] ?? "")
    .split(";")[0]
    .trim()
    .toLowerCase();
  if (contentType !== "text/csv" && contentType !== "text/plain") {
    throw new HttpError(
      415,
      "UNSUPPORTED_MEDIA_TYPE",
      "Request body must be text/csv",
    );
  }
  const declaredLength = Number(req.headers["content-length"] ?? 0);
  if (declaredLength > maxBytes) {
    throw new HttpError(413, "PAYLOAD_TOO_LARGE", "Request body too large");
  }
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > maxBytes) {
      throw new HttpError(413, "PAYLOAD_TOO_LARGE", "Request body too large");
    }
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString("utf8");
}

/** CSV download response (BOM so Excel renders Arabic correctly). */
function sendCsv(res: any, filename: string, csv: string): void {
  const payload = "\uFEFF" + csv;
  res.writeHead(200, {
    "content-type": "text/csv; charset=utf-8",
    "content-length": Buffer.byteLength(payload),
    "content-disposition": `attachment; filename="${filename}"`,
  });
  res.end(payload);
}

/** Rejects unknown keys in a nested object / array of objects. */
function rejectUnknownKeys(
  value: unknown,
  allowed: readonly string[],
  field: string,
): void {
  const objects = Array.isArray(value) ? value : [value];
  for (const obj of objects) {
    if (obj !== null && typeof obj === "object" && !Array.isArray(obj)) {
      for (const key of Object.keys(obj)) {
        if (!allowed.includes(key)) {
          throw new HttpError(400, "VALIDATION", `Unknown field: ${field}.${key}`);
        }
      }
    }
  }
}

/** Orders never expose the confirmation-code hash over HTTP. */
function publicOrder(order: any): any {
  const { confirmationCodeHash, ...rest } = order;
  // Normalize Phase D coordinates for pre-Phase-D stored orders.
  rest.pickupLocation = rest.pickupLocation ?? null;
  rest.dropoffLocation = rest.dropoffLocation ?? null;
  rest.externalRef = rest.externalRef ?? null;
  return rest;
}

interface Route {
  method: string;
  pattern: RegExp;
  auth: boolean;
  /**
   * Integrations: a merchant API key (Bearer lk_...) may call this
   * route if it holds this scope and the path merchant is its own.
   * Routes without a scope reject API keys outright.
   */
  apiKeyScope?: "orders:read" | "orders:write" | "reports:read";
  /** Rate-limit bucket for unauthenticated endpoints. */
  rateLimit?: string;
  /** Allowlist of JSON body fields; anything else is rejected. */
  bodyFields?: readonly string[];
  /** Body size cap override (deliver carries a base64 photo). */
  maxBodyBytes?: number;
  /** "text" reads a raw CSV body instead of JSON (order import). */
  bodyKind?: "json" | "text";
  handler: (
    ctx: any,
  ) => Promise<{ status?: number; body?: unknown; raw?: boolean }>;
}

export interface AppOptions {
  serviceOptions?: Record<string, any>;
  /** SQLite file path, or ":memory:" (default, for tests). */
  databasePath?: string;
  /** Override per-bucket rate limits (tests use tiny limits). */
  rateLimits?: Record<string, RateLimitRule>;
  /**
   * Trust X-Forwarded-For/-Proto. Only enable behind a proxy that
   * sets them; default from TRUST_PROXY=1, otherwise off so clients
   * cannot spoof their IP to dodge rate limits.
   */
  trustProxy?: boolean;
  /**
   * Structured request logger; receives one JSON line per request
   * (method, redacted path, status, duration). Never receives
   * tokens, keys, codes, or bodies. The main entry passes
   * console.log; tests pass a capture function.
   */
  logger?: ((line: string) => void) | null;
  /** Full validated config; individual options above override it. */
  config?: AppConfig;
  /** Dev-only token surfacing; refused in production (config.ts). */
  devAuthTokens?: boolean;
  sessionTtlMs?: number;
  /**
   * Proof-of-delivery photo directory. Default: `proofs/` next to
   * the database file (a temp dir for :memory:). Config: PROOFS_DIR.
   */
  proofsDir?: string;
  /**
   * Notification provider instance (tests inject a fake), or
   * "log"/"none". Default from config; without config, "none" so
   * tests never drain the outbox implicitly.
   */
  notificationProvider?: NotificationProvider | "log" | "none";
  publicBaseUrl?: string;
  notificationRetryBaseMs?: number;
  /** Self-service signup on/off (Phase F; config SIGNUP_ENABLED). */
  signupEnabled?: boolean;
  trialDays?: number;
  vatRateBps?: number;
  requireEmailVerificationForOrders?: boolean;
  /** Allow http webhook URLs (dev/tests; config WEBHOOK_ALLOW_HTTP). */
  webhookAllowHttp?: boolean;
  /** DNS resolver for webhook SSRF checks (tests inject a fake). */
  webhookResolver?: WebhookResolver;
  /** Fetch implementation for webhook delivery (tests inject). */
  webhookFetch?: typeof fetch;
  webhookRetryBaseMs?: number;
  webhookMaxAttempts?: number;
  webhookAutoDisableAfter?: number;
}

export function createApp(options: AppOptions = {}): any {
  const databasePath = options.databasePath ?? ":memory:";
  if (databasePath !== ":memory:") {
    mkdirSync(dirname(databasePath), { recursive: true });
  }
  const db = new DatabaseSync(databasePath);
  if (databasePath !== ":memory:") {
    db.exec("PRAGMA journal_mode = WAL;");
  }
  const repo = new SqliteRepository(db);
  const config = options.config;
  const service = new LogisticsService(repo, {
    trialDays: options.trialDays ?? config?.trialDays,
    vatRateBps: options.vatRateBps ?? config?.vatRateBps,
    requireVerifiedEmailForOrders:
      options.requireEmailVerificationForOrders ??
      config?.requireEmailVerificationForOrders,
    ...(options.serviceOptions ?? {}),
  });
  const signupEnabled =
    options.signupEnabled ?? config?.signupEnabled ?? true;
  const auth = new AuthStore(db, {
    sessionTtlMs: options.sessionTtlMs ?? config?.sessionTtlMs,
  });
  const trustProxy =
    options.trustProxy ?? config?.trustProxy ?? process.env.TRUST_PROXY === "1";
  const devAuthTokens =
    options.devAuthTokens ?? config?.devAuthTokens ?? false;
  const isProduction = config?.nodeEnv === "production";
  const logger = options.logger ?? null;
  const rateLimiter = new RateLimiter({
    ...DEFAULT_RATE_LIMITS,
    ...(options.rateLimits ?? {}),
  });
  auth.cleanupExpiredSessions();
  const sessionCleanup = setInterval(
    () => {
      try {
        auth.cleanupExpiredSessions();
      } catch {
        // Database already closed during shutdown; nothing to clean.
      }
    },
    60 * 60 * 1000,
  );
  sessionCleanup.unref?.();

  // Proof-of-delivery photos (Phase D): files named by content hash
  // under proofsDir; the order proof record stores `proofs/<hash>.<ext>`.
  const proofsDir =
    options.proofsDir ??
    config?.proofsDir ??
    (databasePath === ":memory:"
      ? mkdtempSync(join(tmpdir(), "logistics-proofs-"))
      : join(dirname(databasePath), "proofs"));
  mkdirSync(proofsDir, { recursive: true });

  // Idempotency keys for offline driver sync (Phase D). Persisted so
  // a replay after a server restart still deduplicates. Only
  // successful merchant/driver mutations are stored — never auth
  // responses (they carry tokens/access keys). Pruned after 7 days.
  db.exec(`
    CREATE TABLE IF NOT EXISTS idempotency_keys (
      actor_id TEXT NOT NULL,
      key TEXT NOT NULL,
      method TEXT NOT NULL,
      path TEXT NOT NULL,
      request_hash TEXT NOT NULL,
      status INTEGER NOT NULL,
      response TEXT NOT NULL,
      created_at TEXT NOT NULL,
      PRIMARY KEY (actor_id, key)
    );
  `);
  db.prepare("DELETE FROM idempotency_keys WHERE created_at < ?").run(
    new Date(Date.now() - 7 * 24 * 60 * 60 * 1000).toISOString(),
  );
  // Serialize idempotent executions so two parallel replays of the
  // same key cannot both run the mutation.
  let idempotencyQueue: Promise<unknown> = Promise.resolve();
  function withIdempotencyLock<T>(fn: () => Promise<T>): Promise<T> {
    const run = idempotencyQueue.then(fn, fn);
    idempotencyQueue = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  // Notification worker (Phase D): created when a provider is
  // configured, started only by the main entry (never in tests).
  const providerOption =
    options.notificationProvider ?? config?.notificationProvider ?? "none";
  const notificationProvider: NotificationProvider | null =
    providerOption === "none"
      ? null
      : providerOption === "log"
        ? new LogNotificationProvider(logger ?? undefined)
        : providerOption;
  const notificationWorker: NotificationWorker | null =
    notificationProvider === null
      ? null
      : createNotificationWorker({
          service,
          repo,
          provider: notificationProvider,
          publicBaseUrl: options.publicBaseUrl ?? config?.publicBaseUrl ?? "",
          retryBaseMs: options.notificationRetryBaseMs,
          logger,
        });

  // Webhook delivery worker (integrations): always available for
  // test pings; the interval loop starts only from the main entry.
  const webhookAllowHttp =
    options.webhookAllowHttp ?? config?.webhookAllowHttp ?? false;
  const webhookSender = createWebhookSender({
    allowHttp: webhookAllowHttp,
    resolver: options.webhookResolver,
    fetchImpl: options.webhookFetch,
  });
  const webhookWorker: WebhookWorker = createWebhookWorker({
    service,
    sender: webhookSender,
    retryBaseMs: options.webhookRetryBaseMs,
    maxAttempts: options.webhookMaxAttempts,
    autoDisableAfter: options.webhookAutoDisableAfter,
    logger,
  });
  /** SSRF-checks a merchant-supplied webhook URL before storing it. */
  async function assertWebhookUrl(url: unknown): Promise<void> {
    if (typeof url !== "string") return; // domain validation reports it
    try {
      await assertWebhookUrlAllowed(url, {
        allowHttp: webhookAllowHttp,
        resolver: options.webhookResolver,
      });
    } catch (error) {
      if (error instanceof WebhookUrlError) {
        throw new HttpError(400, "VALIDATION", error.message);
      }
      throw error;
    }
  }

  const publicDir = join(
    dirname(fileURLToPath(import.meta.url)),
    "../../web/public",
  );
  function loadAsset(name: string): { body: string; etag: string } | null {
    try {
      const body = readFileSync(join(publicDir, name), "utf8");
      const etag =
        '"' + createHash("sha256").update(body).digest("hex").slice(0, 32) + '"';
      return { body, etag };
    } catch {
      return null;
    }
  }
  const indexHtml = loadAsset("index.html")?.body ?? null;
  const driverHtml = loadAsset("driver.html")?.body ?? null;
  const trackHtml = loadAsset("track.html")?.body ?? null;
  const adminHtml = loadAsset("admin.html")?.body ?? null;
  const staticAssets: Record<
    string,
    { asset: { body: string; etag: string } | null; contentType: string }
  > = {
    "/ui.js": {
      asset: loadAsset("ui.js"),
      contentType: "text/javascript; charset=utf-8",
    },
    "/app.js": {
      asset: loadAsset("app.js"),
      contentType: "text/javascript; charset=utf-8",
    },
    "/driver.js": {
      asset: loadAsset("driver.js"),
      contentType: "text/javascript; charset=utf-8",
    },
    "/track.js": {
      asset: loadAsset("track.js"),
      contentType: "text/javascript; charset=utf-8",
    },
    "/admin.js": {
      asset: loadAsset("admin.js"),
      contentType: "text/javascript; charset=utf-8",
    },
    "/style.css": {
      asset: loadAsset("style.css"),
      contentType: "text/css; charset=utf-8",
    },
  };

  // Graceful-shutdown state: /ready flips to 503 first so load
  // balancers stop sending traffic, in-flight requests drain, then
  // the database closes. See close() below.
  let shuttingDown = false;
  let inFlight = 0;

  async function userView(userId: string): Promise<any> {
    const user = await repo.getUser(userId);
    if (!user) {
      throw new HttpError(401, "UNAUTHORIZED", "Session user no longer exists");
    }
    const driver =
      user.role === "driver" ? await repo.getDriverByUserId(user.id) : null;
    const merchant = user.merchantId
      ? await repo.getMerchant(user.merchantId)
      : null;
    return {
      ...user,
      emailVerified: user.emailVerified ?? false,
      driverId: driver?.id ?? null,
      merchantName: merchant?.name ?? null,
    };
  }

  function isHttps(req: any): boolean {
    if (trustProxy) {
      const proto = String(req.headers["x-forwarded-proto"] ?? "")
        .split(",")[0]
        .trim();
      if (proto === "https") return true;
    }
    return isProduction || process.env.ENABLE_HSTS === "1";
  }

  /**
   * Starts a session and sets the dashboard cookies on the response:
   * httpOnly session cookie + readable CSRF cookie (double-submit).
   * The Bearer token is still returned in the body for API clients.
   */
  function startSession(req: any, res: any, userId: string) {
    const { token, csrfToken } = auth.createSessionWithCsrf(userId);
    const maxAge = Math.floor(auth.sessionTtlMs / 1000);
    const secure = isHttps(req) ? "; Secure" : "";
    res.setHeader("set-cookie", [
      `session=${token}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${maxAge}${secure}`,
      `csrf=${csrfToken}; SameSite=Lax; Path=/; Max-Age=${maxAge}${secure}`,
    ]);
    return { token, csrfToken };
  }

  function clearSessionCookies(req: any, res: any): void {
    const secure = isHttps(req) ? "; Secure" : "";
    res.setHeader("set-cookie", [
      `session=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0${secure}`,
      `csrf=; SameSite=Lax; Path=/; Max-Age=0${secure}`,
    ]);
  }

  async function maybeSetPassword(
    userId: string,
    password: unknown,
  ): Promise<void> {
    if (password === undefined || password === null) return;
    try {
      await auth.setPassword(userId, password);
    } catch (error) {
      throw new HttpError(
        400,
        "VALIDATION",
        error instanceof Error ? error.message : "Invalid password",
      );
    }
  }

  /** Verification token + outbox row; dev token only in dev mode. */
  function issueVerification(userId: string): Record<string, unknown> {
    const token = auth.createOneTimeToken(
      userId,
      "email_verification",
      VERIFY_TOKEN_TTL_MS,
    );
    return devAuthTokens ? { devToken: token } : {};
  }

  /**
   * Validates and stores an uploaded proof photo (base64). Strict:
   * declared type must match the magic bytes, decoded size capped,
   * file named by content hash so the stored reference reveals
   * nothing and identical photos deduplicate. Returns the photoRef.
   */
  function storeProofPhoto(proof: any): string {
    const types: Record<string, { ext: string; magic: (b: Buffer) => boolean }> =
      {
        "image/jpeg": {
          ext: "jpg",
          magic: (b) => b.length > 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff,
        },
        "image/png": {
          ext: "png",
          magic: (b) =>
            b.length > 8 &&
            b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47,
        },
        "image/webp": {
          ext: "webp",
          magic: (b) =>
            b.length > 12 &&
            b.toString("ascii", 0, 4) === "RIFF" &&
            b.toString("ascii", 8, 12) === "WEBP",
        },
      };
    const spec = types[String(proof?.photoContentType ?? "")];
    if (!spec) {
      throw new HttpError(
        400,
        "VALIDATION",
        "photoContentType must be image/jpeg, image/png, or image/webp",
      );
    }
    const base64 = proof?.photoBase64;
    if (
      typeof base64 !== "string" ||
      base64.length === 0 ||
      base64.length % 4 !== 0 ||
      !/^[A-Za-z0-9+/]+={0,2}$/.test(base64)
    ) {
      throw new HttpError(400, "VALIDATION", "photoBase64 must be valid base64");
    }
    const bytes = Buffer.from(base64, "base64");
    if (bytes.length === 0 || bytes.length > MAX_PROOF_PHOTO_BYTES) {
      throw new HttpError(
        413,
        "PAYLOAD_TOO_LARGE",
        `Proof photo must be at most ${MAX_PROOF_PHOTO_BYTES} bytes`,
      );
    }
    if (!spec.magic(bytes)) {
      throw new HttpError(
        400,
        "VALIDATION",
        "Proof photo content does not match its declared type",
      );
    }
    const hash = createHash("sha256").update(bytes).digest("hex");
    const filename = `${hash}.${spec.ext}`;
    try {
      writeFileSync(join(proofsDir, filename), bytes, { flag: "wx" });
    } catch (error: any) {
      if (error?.code !== "EEXIST") throw error;
    }
    return `proofs/${filename}`;
  }

  const routes: Route[] = [
    {
      method: "GET",
      pattern: /^\/health$/,
      auth: false,
      // Liveness: the process is up. Deliberately no DB access, so a
      // database problem does not get the process killed/restarted.
      handler: async () => ({ body: { ok: true, status: "ok" } }),
    },
    {
      method: "GET",
      pattern: /^\/ready$/,
      auth: false,
      // Readiness: safe to receive traffic (DB answers, not draining).
      handler: async () => {
        if (shuttingDown) {
          throw new HttpError(503, "NOT_READY", "Server is shutting down");
        }
        try {
          db.prepare("SELECT 1").get();
        } catch {
          throw new HttpError(503, "NOT_READY", "Database unavailable");
        }
        return { body: { ok: true, status: "ready", db: "ok" } };
      },
    },
    {
      method: "POST",
      pattern: /^\/bootstrap$/,
      rateLimit: "bootstrap", bodyFields: ["name", "email", "password"],
      auth: false,
      handler: async ({ body, req, res }) => {
        let admin;
        try {
          admin = await service.bootstrapPlatformAdmin({
            name: body.name,
            email: body.email,
          });
        } catch (error) {
          if (error instanceof DomainError && error.code === "FORBIDDEN") {
            throw new HttpError(409, "CONFLICT", error.message);
          }
          throw error;
        }
        await maybeSetPassword(admin.id, body.password);
        const accessKey = auth.issueAccessKey(admin.id);
        const { token } = startSession(req, res, admin.id);
        return {
          status: 201,
          body: {
            user: await userView(admin.id),
            accessKey,
            token,
            ...issueVerification(admin.id),
          },
        };
      },
    },
    {
      method: "POST",
      pattern: /^\/login$/,
      rateLimit: "login",
      bodyFields: ["accessKey", "userId", "email", "password"],
      auth: false,
      handler: async ({ body, req, res }) => {
        let userId: string | null = null;
        if (body.email !== undefined || body.password !== undefined) {
          const email =
            typeof body.email === "string"
              ? body.email.trim().toLowerCase()
              : "";
          const user = email ? await repo.getUserByEmail(email) : null;
          // verifyPassword runs scrypt even for unknown emails.
          const ok = await auth.verifyPassword(user?.id ?? null, body.password);
          userId = ok && user ? user.id : null;
          if (!userId) {
            throw new HttpError(
              401,
              "UNAUTHORIZED",
              "Invalid email or password",
            );
          }
        } else {
          userId = auth.verifyAccessKey(body.accessKey, body.userId);
          if (!userId) {
            throw new HttpError(401, "UNAUTHORIZED", "Invalid access key");
          }
        }
        // Suspended merchant (Phase F): members cannot log in;
        // platform admin (no merchant) is unaffected.
        const loginUser = await repo.getUser(userId);
        if (loginUser?.merchantId) {
          const merchant = await repo.getMerchant(loginUser.merchantId);
          if (merchant?.status === "suspended") {
            throw new HttpError(
              403,
              "MERCHANT_SUSPENDED",
              "Merchant account is suspended; contact platform support",
              "حساب المتجر موقوف مؤقتًا؛ تواصل مع دعم المنصة.",
            );
          }
        }
        const { token } = startSession(req, res, userId);
        return { body: { user: await userView(userId), token } };
      },
    },
    {
      method: "POST",
      pattern: /^\/logout$/,
      bodyFields: [],
      auth: true,
      handler: async ({ token, req, res }) => {
        auth.revokeSession(token);
        clearSessionCookies(req, res);
        return { body: { ok: true } };
      },
    },
    {
      method: "GET",
      pattern: /^\/me$/,
      auth: true,
      handler: async ({ actorId }) => ({ body: { user: await userView(actorId) } }),
    },
    {
      method: "POST",
      pattern: /^\/auth\/password\/set$/,
      bodyFields: ["password"],
      auth: true,
      handler: async ({ actorId, body }) => {
        if (auth.hasPassword(actorId)) {
          throw new HttpError(
            409,
            "CONFLICT",
            "Password already set; use change instead",
          );
        }
        await maybeSetPassword(actorId, body.password);
        return { body: { ok: true } };
      },
    },
    {
      method: "POST",
      pattern: /^\/auth\/password\/change$/,
      bodyFields: ["currentPassword", "newPassword"],
      auth: true,
      rateLimit: "authToken",
      handler: async ({ actorId, token, body }) => {
        const ok = await auth.verifyPassword(actorId, body.currentPassword);
        if (!ok) {
          throw new HttpError(401, "UNAUTHORIZED", "Invalid current password");
        }
        await maybeSetPassword(actorId, body.newPassword);
        // Changing the password revokes every other session.
        auth.revokeAllSessions(actorId, token);
        return { body: { ok: true } };
      },
    },
    {
      method: "POST",
      pattern: /^\/auth\/password-reset\/request$/,
      bodyFields: ["email"],
      rateLimit: "passwordReset",
      auth: false,
      handler: async ({ body }) => {
        // Always 202: never reveal whether the email exists.
        const email =
          typeof body.email === "string"
            ? body.email.trim().toLowerCase()
            : "";
        const user = email ? await repo.getUserByEmail(email) : null;
        let dev: Record<string, unknown> = {};
        if (user) {
          const token = auth.createOneTimeToken(
            user.id,
            "password_reset",
            RESET_TOKEN_TTL_MS,
          );
          if (devAuthTokens) dev = { devToken: token };
        }
        return { status: 202, body: { ok: true, ...dev } };
      },
    },
    {
      method: "POST",
      pattern: /^\/auth\/password-reset\/confirm$/,
      bodyFields: ["token", "newPassword"],
      rateLimit: "authToken",
      auth: false,
      handler: async ({ body }) => {
        // Validate the new password before consuming the token.
        try {
          AuthStore.validatePassword(body.newPassword);
        } catch (error) {
          throw new HttpError(
            400,
            "VALIDATION",
            error instanceof Error ? error.message : "Invalid password",
          );
        }
        const userId = auth.consumeOneTimeToken(body.token, "password_reset");
        if (!userId) {
          throw new HttpError(
            400,
            "VALIDATION",
            "Invalid or expired reset token",
          );
        }
        await auth.setPassword(userId, body.newPassword);
        auth.revokeAllSessions(userId);
        return { body: { ok: true } };
      },
    },
    {
      method: "POST",
      pattern: /^\/auth\/email-verification\/request$/,
      bodyFields: [],
      rateLimit: "passwordReset",
      auth: true,
      handler: async ({ actorId }) => {
        const user = await repo.getUser(actorId);
        if (user?.emailVerified) {
          return { status: 202, body: { ok: true, alreadyVerified: true } };
        }
        return { status: 202, body: { ok: true, ...issueVerification(actorId) } };
      },
    },
    {
      method: "POST",
      pattern: /^\/auth\/email-verification\/confirm$/,
      bodyFields: ["token"],
      rateLimit: "authToken",
      auth: false,
      handler: async ({ body }) => {
        const userId = auth.consumeOneTimeToken(
          body.token,
          "email_verification",
        );
        if (!userId) {
          throw new HttpError(
            400,
            "VALIDATION",
            "Invalid or expired verification token",
          );
        }
        const user = await service.markEmailVerified(userId);
        return { body: { ok: true, user: await userView(user.id) } };
      },
    },
    {
      method: "POST",
      pattern: /^\/merchants$/,
      bodyFields: ["name"],
      auth: true,
      handler: async ({ actorId, body }) => {
        const merchant = await service.createMerchant(actorId, {
          name: body.name,
        });
        return { status: 201, body: { merchant } };
      },
    },
    {
      method: "POST",
      pattern: /^\/merchants\/(?<merchantId>[^/]+)\/users$/,
      auth: true,
      bodyFields: ["name", "email", "role", "password"],
      handler: async ({ actorId, params, body }) => {
        const user = await service.createUser(actorId, params.merchantId, {
          name: body.name,
          email: body.email,
          role: body.role,
        });
        await maybeSetPassword(user.id, body.password);
        const accessKey = auth.issueAccessKey(user.id);
        return {
          status: 201,
          body: { user, accessKey, ...issueVerification(user.id) },
        };
      },
    },
    {
      method: "GET",
      pattern: /^\/merchants\/(?<merchantId>[^/]+)\/users$/,
      auth: true,
      handler: async ({ actorId, params }) => ({
        body: { users: await service.listUsers(actorId, params.merchantId) },
      }),
    },
    {
      method: "POST",
      pattern: /^\/merchants\/(?<merchantId>[^/]+)\/drivers$/,
      auth: true,
      bodyFields: ["name", "email", "phone", "vehicle", "password"],
      handler: async ({ actorId, params, body }) => {
        const driver = await service.createDriver(actorId, params.merchantId, {
          name: body.name,
          email: body.email,
          phone: body.phone,
          vehicle: body.vehicle ?? null,
        });
        await maybeSetPassword(driver.userId, body.password);
        const accessKey = auth.issueAccessKey(driver.userId);
        return {
          status: 201,
          body: { driver, accessKey, ...issueVerification(driver.userId) },
        };
      },
    },
    {
      method: "GET",
      pattern: /^\/merchants\/(?<merchantId>[^/]+)\/drivers$/,
      auth: true,
      handler: async ({ actorId, params }) => ({
        body: { drivers: await service.listDrivers(actorId, params.merchantId) },
      }),
    },
    {
      method: "POST",
      pattern: /^\/merchants\/(?<merchantId>[^/]+)\/orders$/,
      auth: true,
      apiKeyScope: "orders:write",
      bodyFields: ["externalRef", "customerName", "customerPhone", "pickupAddress", "dropoffAddress", "pickupLocation", "dropoffLocation", "items", "weightGrams", "codAmountMinor"],
      handler: async ({ actorId, apiKey, params, body }) => {
        rejectUnknownKeys(body.items, ["description", "quantity"], "items");
        rejectUnknownKeys(body.pickupLocation, ["lat", "lng"], "pickupLocation");
        rejectUnknownKeys(body.dropoffLocation, ["lat", "lng"], "dropoffLocation");
        const input = {
          externalRef: body.externalRef ?? null,
          customerName: body.customerName,
          customerPhone: body.customerPhone,
          pickupAddress: body.pickupAddress,
          dropoffAddress: body.dropoffAddress,
          pickupLocation: body.pickupLocation ?? null,
          dropoffLocation: body.dropoffLocation ?? null,
          items: body.items,
          weightGrams: body.weightGrams ?? null,
          codAmountMinor: body.codAmountMinor ?? 0,
        };
        const order = apiKey
          ? await service.apiCreateOrder(apiKey, input)
          : await service.createOrder(actorId, params.merchantId, input);
        return { status: 201, body: { order: publicOrder(order) } };
      },
    },
    {
      method: "GET",
      pattern: /^\/merchants\/(?<merchantId>[^/]+)\/orders$/,
      auth: true,
      apiKeyScope: "orders:read",
      handler: async ({ actorId, apiKey, params }) => {
        const orders = apiKey
          ? await service.apiListOrders(apiKey)
          : await service.listOrders(actorId, params.merchantId);
        return { body: { orders: orders.map(publicOrder) } };
      },
    },
    {
      // Store-integration lookup by the merchant's own reference.
      method: "GET",
      pattern:
        /^\/merchants\/(?<merchantId>[^/]+)\/orders\/by-external-ref\/(?<externalRef>[^/]+)$/,
      auth: true,
      apiKeyScope: "orders:read",
      handler: async ({ actorId, apiKey, params }) => {
        if (params.externalRef.length > 120) {
          throw new HttpError(400, "VALIDATION", "Invalid externalRef");
        }
        const order = apiKey
          ? await service.apiGetOrderByExternalRef(apiKey, params.externalRef)
          : await service.getOrderByExternalRef(
              actorId,
              params.merchantId,
              params.externalRef,
            );
        return { body: { order: publicOrder(order) } };
      },
    },
    {
      method: "GET",
      pattern: /^\/merchants\/(?<merchantId>[^/]+)\/orders\/(?<orderId>[^/]+)$/,
      auth: true,
      apiKeyScope: "orders:read",
      handler: async ({ actorId, apiKey, params }) => {
        const order = apiKey
          ? await service.apiGetOrder(apiKey, params.orderId)
          : await service.getOrder(actorId, params.merchantId, params.orderId);
        if (apiKey) return { body: { order: publicOrder(order) } };
        // Detail drawer (UX rebuild): status timeline + proof kinds.
        // Photo storage references stay internal.
        const events = await service.listOrderEvents(
          actorId,
          params.merchantId,
          params.orderId,
        );
        const proofs = await service.listOrderProofs(
          actorId,
          params.merchantId,
          params.orderId,
        );
        return {
          body: {
            order: publicOrder(order),
            events: events.map((e) => ({
              fromStatus: e.fromStatus,
              toStatus: e.toStatus,
              note: e.note,
              at: e.at,
            })),
            proofs: proofs.map((pr) => ({ type: pr.type, at: pr.at })),
          },
        };
      },
    },
    {
      method: "POST",
      pattern:
        /^\/merchants\/(?<merchantId>[^/]+)\/orders\/(?<orderId>[^/]+)\/assign$/,
      auth: true,
      bodyFields: ["driverId"],
      handler: async ({ actorId, params, body }) => {
        requireIdParam(
          typeof body.driverId === "string" ? body.driverId : "",
          "driverId",
        );
        const order = await service.assignOrder(
          actorId,
          params.merchantId,
          params.orderId,
          body.driverId,
        );
        return { body: { order: publicOrder(order) } };
      },
    },
    {
      method: "POST",
      pattern:
        /^\/merchants\/(?<merchantId>[^/]+)\/orders\/(?<orderId>[^/]+)\/unassign$/,
      auth: true,
      bodyFields: [],
      handler: async ({ actorId, params }) => {
        const order = await service.unassignOrder(
          actorId,
          params.merchantId,
          params.orderId,
        );
        return { body: { order: publicOrder(order) } };
      },
    },
    {
      method: "POST",
      pattern:
        /^\/merchants\/(?<merchantId>[^/]+)\/orders\/(?<orderId>[^/]+)\/status$/,
      auth: true,
      bodyFields: ["to", "note"],
      handler: async ({ actorId, params, body }) => {
        const order = await service.advanceOrderStatus(
          actorId,
          params.merchantId,
          params.orderId,
          body.to,
          body.note ?? null,
        );
        return { body: { order: publicOrder(order) } };
      },
    },
    {
      method: "POST",
      pattern:
        /^\/merchants\/(?<merchantId>[^/]+)\/orders\/(?<orderId>[^/]+)\/deliver$/,
      auth: true,
      rateLimit: "deliver",
      maxBodyBytes: MAX_DELIVER_BODY_BYTES,
      bodyFields: ["proof", "collectedMinor", "allowPartial", "note"],
      handler: async ({ actorId, params, body }) => {
        rejectUnknownKeys(
          body.proof,
          ["type", "code", "photoRef", "photoBase64", "photoContentType"],
          "proof",
        );
        // Photo upload (Phase D): validate + store the file here,
        // the domain only ever sees the resulting reference.
        let proof = body.proof;
        if (proof?.type === "photo" && proof.photoBase64 !== undefined) {
          proof = { type: "photo", photoRef: storeProofPhoto(proof) };
        }
        const result = await service.deliverOrder(
          actorId,
          params.merchantId,
          params.orderId,
          {
            proof,
            collectedMinor: body.collectedMinor,
            allowPartial: body.allowPartial,
            note: body.note ?? null,
          },
        );
        return {
          body: {
            order: publicOrder(result.order),
            proof: result.proof,
            cod: result.cod,
          },
        };
      },
    },
    {
      method: "POST",
      pattern:
        /^\/merchants\/(?<merchantId>[^/]+)\/orders\/(?<orderId>[^/]+)\/return$/,
      auth: true,
      bodyFields: ["reason", "conditionNote"],
      handler: async ({ actorId, params, body }) => {
        const orderReturn = await service.markOrderReturned(
          actorId,
          params.merchantId,
          params.orderId,
          { reason: body.reason, conditionNote: body.conditionNote ?? null },
        );
        return { status: 201, body: { return: orderReturn } };
      },
    },
    {
      method: "GET",
      pattern:
        /^\/merchants\/(?<merchantId>[^/]+)\/drivers\/(?<driverId>[^/]+)\/cod-summary$/,
      auth: true,
      handler: async ({ actorId, params }) => ({
        body: {
          summary: await service.driverCodSummary(
            actorId,
            params.merchantId,
            params.driverId,
          ),
        },
      }),
    },
    {
      method: "POST",
      pattern:
        /^\/merchants\/(?<merchantId>[^/]+)\/drivers\/(?<driverId>[^/]+)\/handovers$/,
      auth: true,
      bodyFields: ["amountMinor", "note"],
      handler: async ({ actorId, params, body }) => {
        const handover = await service.recordCodHandover(
          actorId,
          params.merchantId,
          params.driverId,
          { amountMinor: body.amountMinor, note: body.note ?? null },
        );
        return { status: 201, body: { handover } };
      },
    },
    {
      // Cash handover history for the settlements view (UX rebuild);
      // domain service already enforced who may read whose.
      method: "GET",
      pattern: /^\/merchants\/(?<merchantId>[^/]+)\/handovers$/,
      auth: true,
      handler: async ({ actorId, params }) => ({
        body: {
          handovers: await service.listCodHandovers(actorId, params.merchantId),
        },
      }),
    },
    {
      method: "GET",
      pattern: /^\/merchants\/(?<merchantId>[^/]+)\/returns\/pending$/,
      auth: true,
      handler: async ({ actorId, params }) => ({
        body: {
          returns: await service.listPendingReturns(actorId, params.merchantId),
        },
      }),
    },
    {
      method: "GET",
      pattern: /^\/merchants\/(?<merchantId>[^/]+)\/returns$/,
      auth: true,
      handler: async ({ actorId, params }) => ({
        body: { returns: await service.listReturns(actorId, params.merchantId) },
      }),
    },
    {
      method: "POST",
      pattern:
        /^\/merchants\/(?<merchantId>[^/]+)\/returns\/(?<returnId>[^/]+)\/confirm$/,
      auth: true,
      bodyFields: ["conditionNote"],
      handler: async ({ actorId, params, body }) => {
        const orderReturn = await service.confirmReturnReceipt(
          actorId,
          params.merchantId,
          params.returnId,
          { conditionNote: body.conditionNote ?? null },
        );
        return { body: { return: orderReturn } };
      },
    },
    {
      method: "GET",
      pattern: /^\/merchants\/(?<merchantId>[^/]+)\/reports\/daily$/,
      auth: true,
      apiKeyScope: "reports:read",
      handler: async ({ actorId, apiKey, params, query }) => {
        const date =
          query.get("date") ?? new Date().toISOString().slice(0, 10);
        return {
          body: {
            report: apiKey
              ? await service.apiDailyReport(apiKey, date)
              : await service.dailyReport(actorId, params.merchantId, date),
          },
        };
      },
    },
    {
      // Pilot weekly metrics (Phase E): manager/platform only.
      method: "GET",
      pattern: /^\/merchants\/(?<merchantId>[^/]+)\/reports\/weekly$/,
      auth: true,
      handler: async ({ actorId, params, query }) => {
        let weekStart = query.get("weekStart");
        if (!weekStart) {
          // Default: Monday of the current UTC week.
          const now = new Date();
          const monday = new Date(
            Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()),
          );
          monday.setUTCDate(monday.getUTCDate() - ((monday.getUTCDay() + 6) % 7));
          weekStart = monday.toISOString().slice(0, 10);
        }
        return {
          body: {
            report: await service.weeklyReport(
              actorId,
              params.merchantId,
              weekStart,
            ),
          },
        };
      },
    },
    {
      // Order export (Phase E): manager only, no tokens/hashes.
      method: "GET",
      pattern: /^\/merchants\/(?<merchantId>[^/]+)\/export\/orders\.csv$/,
      auth: true,
      handler: async ({ actorId, params, res }) => {
        const rows = await service.exportOrders(actorId, params.merchantId);
        sendCsv(
          res,
          "orders.csv",
          toCsv(
            [
              "id", "createdAt", "updatedAt", "status", "customerName",
              "customerPhone", "pickupAddress", "dropoffAddress",
              "pickupLat", "pickupLng", "dropoffLat", "dropoffLng",
              "items", "externalRef", "weightGrams", "codAmountMinor", "driverId",
              "driverName",
            ],
            rows.map((row) => [
              row.id, row.createdAt, row.updatedAt, row.status,
              row.customerName, row.customerPhone, row.pickupAddress,
              row.dropoffAddress, row.pickupLat, row.pickupLng,
              row.dropoffLat, row.dropoffLng, row.items, row.externalRef,
              row.weightGrams,
              row.codAmountMinor, row.driverId, row.driverName,
            ]),
          ),
        );
        return { raw: true };
      },
    },
    {
      // COD settlement export (Phase E): manager only.
      method: "GET",
      pattern:
        /^\/merchants\/(?<merchantId>[^/]+)\/export\/settlements\.csv$/,
      auth: true,
      handler: async ({ actorId, params, res }) => {
        const rows = await service.exportSettlements(
          actorId,
          params.merchantId,
        );
        sendCsv(
          res,
          "settlements.csv",
          toCsv(
            [
              "recordType", "id", "at", "driverId", "driverName",
              "orderId", "expectedMinor", "collectedMinor",
              "outstandingMinor", "partial", "amountMinor", "note",
            ],
            rows.map((row) => [
              row.recordType, row.id, row.at, row.driverId, row.driverName,
              row.orderId, row.expectedMinor, row.collectedMinor,
              row.outstandingMinor, row.partial, row.amountMinor, row.note,
            ]),
          ),
        );
        return { raw: true };
      },
    },
    {
      // Bulk order import (Phase E): manager only, CSV text body,
      // all-or-nothing with row-numbered errors.
      method: "POST",
      pattern: /^\/merchants\/(?<merchantId>[^/]+)\/orders\/import$/,
      auth: true,
      bodyKind: "text",
      maxBodyBytes: MAX_IMPORT_BODY_BYTES,
      handler: async ({ actorId, params, body }) => {
        try {
          const result = await service.importOrders(
            actorId,
            params.merchantId,
            body,
          );
          return { status: 201, body: result };
        } catch (error) {
          if (error instanceof OrderImportError) {
            return {
              status: 400,
              body: {
                error: { code: "VALIDATION", message: error.message },
                errors: error.errors,
              },
            };
          }
          throw error;
        }
      },
    },
    {
      // Proof photo file (Phase D). Authorized exactly like reading
      // the order: merchant members, or the assigned driver.
      method: "GET",
      pattern:
        /^\/merchants\/(?<merchantId>[^/]+)\/orders\/(?<orderId>[^/]+)\/proof-photo$/,
      auth: true,
      handler: async ({ actorId, params, res }) => {
        const proofs = await service.listOrderProofs(
          actorId,
          params.merchantId,
          params.orderId,
        );
        const photo = proofs.find(
          (proof) => proof.type === "photo" && proof.photoRef !== null,
        );
        const match = photo?.photoRef?.match(
          /^proofs\/([a-f0-9]{64})\.(jpg|png|webp)$/,
        );
        if (!match) {
          throw new HttpError(404, "NOT_FOUND", "No proof photo for this order");
        }
        let bytes: Buffer;
        try {
          bytes = readFileSync(join(proofsDir, `${match[1]}.${match[2]}`));
        } catch {
          throw new HttpError(404, "NOT_FOUND", "Proof photo file missing");
        }
        const contentTypes: Record<string, string> = {
          jpg: "image/jpeg",
          png: "image/png",
          webp: "image/webp",
        };
        res.writeHead(200, {
          "content-type": contentTypes[match[2]],
          "content-length": bytes.length,
          "content-disposition": "inline",
        });
        res.end(bytes);
        return { raw: true };
      },
    },
    {
      // Driver field view data (Phase D): own orders only, active
      // first, with distance estimate + navigation links.
      method: "GET",
      pattern: /^\/driver\/today$/,
      auth: true,
      handler: async ({ actorId }) => {
        const { driver, orders } = await service.listDriverToday(actorId);
        const location = await repo.getDriverLocation(driver.id);
        const cod = await service.driverCodSummary(
          actorId,
          driver.merchantId,
          driver.id,
        );
        return {
          body: {
            driver: {
              id: driver.id,
              merchantId: driver.merchantId,
              name: driver.name,
              locationSharing: driver.locationSharing === true,
            },
            location,
            cod,
            orders: orders.map((order) => ({
              // Driver never needs the customer's tracking token.
              ...publicOrder({ ...order, trackingToken: undefined }),
              trackingToken: undefined,
              distanceMeters:
                location && order.dropoffLocation
                  ? haversineMeters(location, order.dropoffLocation)
                  : null,
              navigationUrl: navigationUrl(
                order.dropoffLocation,
                order.dropoffAddress,
              ),
              pickupNavigationUrl: navigationUrl(
                order.pickupLocation,
                order.pickupAddress,
              ),
            })),
          },
        };
      },
    },
    {
      method: "POST",
      pattern: /^\/driver\/location-sharing$/,
      auth: true,
      bodyFields: ["enabled"],
      handler: async ({ actorId, body }) => {
        const actor = await repo.getUser(actorId);
        if (!actor?.merchantId) {
          throw new HttpError(403, "FORBIDDEN", "Only a driver has location sharing");
        }
        const driver = await service.setDriverLocationSharing(
          actorId,
          actor.merchantId,
          body.enabled,
        );
        return {
          body: { ok: true, locationSharing: driver.locationSharing === true },
        };
      },
    },
    {
      method: "POST",
      pattern: /^\/driver\/location$/,
      auth: true,
      bodyFields: ["lat", "lng"],
      handler: async ({ actorId, body }) => {
        const actor = await repo.getUser(actorId);
        if (!actor?.merchantId) {
          throw new HttpError(403, "FORBIDDEN", "Only a driver can send location");
        }
        const location = await service.recordDriverLocation(
          actorId,
          actor.merchantId,
          { lat: body.lat, lng: body.lng },
        );
        return { body: { location } };
      },
    },
    {
      // Merchant reads a driver's last location + age (manager or
      // the driver themself; enforced in the domain service).
      method: "GET",
      pattern:
        /^\/merchants\/(?<merchantId>[^/]+)\/drivers\/(?<driverId>[^/]+)\/location$/,
      auth: true,
      handler: async ({ actorId, params }) => {
        const location = await service.getDriverLocation(
          actorId,
          params.merchantId,
          params.driverId,
        );
        const driver = await repo.getDriver(params.driverId);
        return {
          body: {
            location,
            ageSeconds: location
              ? Math.max(
                  0,
                  Math.round((Date.now() - Date.parse(location.at)) / 1000),
                )
              : null,
            locationSharing: driver?.locationSharing === true,
          },
        };
      },
    },
    {
      // Public plan catalogue for the signup page (Phase F).
      // Prices are 0 placeholders (pricePlaceholder) until the owner
      // decides pricing — the UI must say so, not show "free".
      method: "GET",
      pattern: /^\/plans$/,
      auth: false,
      handler: async () => ({ body: { plans: await service.listPlans() } }),
    },
    {
      // Self-service signup (Phase F): merchant + manager + trial.
      // Always 202 with the same generic message whether the email
      // was new or already registered, so signup cannot be used to
      // enumerate accounts; a duplicate never touches the existing
      // account's password. Rate-limited per IP; a CAPTCHA is a
      // deployment dependency before public launch (docs/BILLING.md).
      method: "POST",
      pattern: /^\/signup$/,
      rateLimit: "signup",
      bodyFields: ["merchantName", "managerName", "email", "password"],
      auth: false,
      handler: async ({ body }) => {
        if (!signupEnabled) {
          throw new HttpError(
            403,
            "SIGNUP_DISABLED",
            "Self-service signup is disabled",
            "التسجيل الذاتي متوقف حاليًا؛ تواصل مع المنصة لإنشاء حساب.",
          );
        }
        try {
          AuthStore.validatePassword(body.password);
        } catch (error) {
          throw new HttpError(
            400,
            "VALIDATION",
            error instanceof Error ? error.message : "Invalid password",
          );
        }
        const generic = {
          ok: true,
          message:
            "If this email is not registered yet, your account and " +
            "free trial were created. Verify your email, then log in.",
          messageAr:
            "إذا لم يكن هذا البريد مسجلًا من قبل فقد أُنشئ حسابك " +
            "وبدأت فترتك التجريبية. أكّد بريدك ثم سجّل الدخول.",
        };
        let result;
        try {
          result = await service.signupMerchant({
            merchantName: body.merchantName,
            managerName: body.managerName,
            email: body.email,
          });
        } catch (error) {
          if (
            error instanceof DomainError &&
            error.code === "VALIDATION" &&
            /already in use/.test(error.message)
          ) {
            // Burn similar scrypt work; reveal nothing.
            await auth.verifyPassword(null, body.password);
            return { status: 202, body: generic };
          }
          throw error;
        }
        await auth.setPassword(result.manager.id, body.password);
        return {
          status: 202,
          body: { ...generic, ...issueVerification(result.manager.id) },
        };
      },
    },
    {
      method: "GET",
      pattern: /^\/merchants\/(?<merchantId>[^/]+)\/subscription$/,
      auth: true,
      handler: async ({ actorId, params }) => ({
        body: {
          subscription: await service.getMerchantSubscription(
            actorId,
            params.merchantId,
          ),
        },
      }),
    },
    {
      method: "GET",
      pattern: /^\/merchants\/(?<merchantId>[^/]+)\/settings$/,
      auth: true,
      handler: async ({ actorId, params }) => ({
        body: await service.getMerchantSettings(actorId, params.merchantId),
      }),
    },
    {
      method: "POST",
      pattern: /^\/merchants\/(?<merchantId>[^/]+)\/settings$/,
      auth: true,
      bodyFields: ["name", "phone", "city", "logoUrl", "notificationPreferences"],
      handler: async ({ actorId, params, body }) => {
        rejectUnknownKeys(
          body.notificationPreferences,
          ["customerOrderUpdates", "merchantOutcomeAlerts"],
          "notificationPreferences",
        );
        const merchant = await service.updateMerchantSettings(
          actorId,
          params.merchantId,
          {
            name: body.name,
            phone: body.phone,
            city: body.city,
            logoUrl: body.logoUrl,
            notificationPreferences: body.notificationPreferences,
          },
        );
        return { body: { merchant } };
      },
    },
    {
      method: "GET",
      pattern: /^\/merchants\/(?<merchantId>[^/]+)\/invoices$/,
      auth: true,
      handler: async ({ actorId, params }) => ({
        body: {
          invoices: await service.listMerchantInvoices(
            actorId,
            params.merchantId,
          ),
        },
      }),
    },
    {
      // Invoice JSON, or printable HTML with a .html suffix.
      method: "GET",
      pattern:
        /^\/merchants\/(?<merchantId>[^/]+)\/invoices\/(?<invoiceRef>[^/]+)$/,
      auth: true,
      handler: async ({ actorId, params, res }) => {
        const wantsHtml = params.invoiceRef.endsWith(".html");
        const invoiceId = wantsHtml
          ? params.invoiceRef.slice(0, -".html".length)
          : params.invoiceRef;
        requireIdParam(invoiceId, "invoiceId");
        const invoice = await service.getMerchantInvoice(
          actorId,
          params.merchantId,
          invoiceId,
        );
        if (!wantsHtml) {
          return { body: { invoice } };
        }
        const merchant = await repo.getMerchant(params.merchantId);
        const page = invoiceHtml(invoice, merchant?.name ?? "");
        res.writeHead(200, {
          "content-type": "text/html; charset=utf-8",
          "content-length": Buffer.byteLength(page),
        });
        res.end(page);
        return { raw: true };
      },
    },
    // ---- platform admin console API (Phase F) -----------------------
    {
      // Integrations: merchant API keys (manager only). The secret
      // is in this response exactly once; lists never carry it or
      // its hash.
      method: "POST",
      pattern: /^\/merchants\/(?<merchantId>[^/]+)\/api-keys$/,
      auth: true,
      bodyFields: ["name", "scopes"],
      handler: async ({ actorId, params, body }) => {
        const { apiKey, secret } = await service.createApiKey(
          actorId,
          params.merchantId,
          { name: body.name, scopes: body.scopes },
        );
        return { status: 201, body: { apiKey, secret } };
      },
    },
    {
      method: "GET",
      pattern: /^\/merchants\/(?<merchantId>[^/]+)\/api-keys$/,
      auth: true,
      handler: async ({ actorId, params }) => ({
        body: { apiKeys: await service.listApiKeys(actorId, params.merchantId) },
      }),
    },
    {
      method: "POST",
      pattern:
        /^\/merchants\/(?<merchantId>[^/]+)\/api-keys\/(?<keyId>[^/]+)\/revoke$/,
      auth: true,
      bodyFields: [],
      handler: async ({ actorId, params }) => ({
        body: {
          apiKey: await service.revokeApiKey(
            actorId,
            params.merchantId,
            params.keyId,
          ),
        },
      }),
    },
    {
      // Integrations: webhook endpoints (manager only). URL is
      // SSRF-checked here and again at delivery; signing secret is
      // returned exactly once.
      method: "POST",
      pattern: /^\/merchants\/(?<merchantId>[^/]+)\/webhooks$/,
      auth: true,
      bodyFields: ["url", "events"],
      handler: async ({ actorId, params, body }) => {
        await assertWebhookUrl(body.url);
        const { webhook, secret } = await service.createWebhookEndpoint(
          actorId,
          params.merchantId,
          { url: body.url, events: body.events },
          { allowHttp: webhookAllowHttp },
        );
        return { status: 201, body: { webhook, secret } };
      },
    },
    {
      method: "GET",
      pattern: /^\/merchants\/(?<merchantId>[^/]+)\/webhooks$/,
      auth: true,
      handler: async ({ actorId, params }) => ({
        body: {
          webhooks: await service.listWebhookEndpoints(
            actorId,
            params.merchantId,
          ),
        },
      }),
    },
    {
      method: "POST",
      pattern:
        /^\/merchants\/(?<merchantId>[^/]+)\/webhooks\/(?<webhookId>[^/]+)$/,
      auth: true,
      bodyFields: ["url", "events", "enabled"],
      handler: async ({ actorId, params, body }) => {
        if (body.url !== undefined) {
          await assertWebhookUrl(body.url);
        }
        return {
          body: {
            webhook: await service.updateWebhookEndpoint(
              actorId,
              params.merchantId,
              params.webhookId,
              { url: body.url, events: body.events, enabled: body.enabled },
              { allowHttp: webhookAllowHttp },
            ),
          },
        };
      },
    },
    {
      method: "DELETE",
      pattern:
        /^\/merchants\/(?<merchantId>[^/]+)\/webhooks\/(?<webhookId>[^/]+)$/,
      auth: true,
      handler: async ({ actorId, params }) => {
        await service.deleteWebhookEndpoint(
          actorId,
          params.merchantId,
          params.webhookId,
        );
        return { body: { ok: true } };
      },
    },
    {
      // Test ping: enqueue + one immediate delivery attempt so the
      // manager sees the result (status/attempts/error) right away.
      method: "POST",
      pattern:
        /^\/merchants\/(?<merchantId>[^/]+)\/webhooks\/(?<webhookId>[^/]+)\/test$/,
      auth: true,
      bodyFields: [],
      handler: async ({ actorId, params }) => {
        const delivery = await service.sendWebhookTestPing(
          actorId,
          params.merchantId,
          params.webhookId,
        );
        await webhookWorker.drainOnce();
        const deliveries = await service.listWebhookDeliveries(
          actorId,
          params.merchantId,
          50,
        );
        const updated =
          deliveries.find((candidate) => candidate.id === delivery.id) ??
          delivery;
        return { status: 202, body: { delivery: updated } };
      },
    },
    {
      method: "GET",
      pattern:
        /^\/merchants\/(?<merchantId>[^/]+)\/webhook-deliveries$/,
      auth: true,
      handler: async ({ actorId, params, query }) => {
        const rawLimit = query.get("limit");
        const limit = rawLimit === null ? 50 : Number(rawLimit);
        return {
          body: {
            deliveries: await service.listWebhookDeliveries(
              actorId,
              params.merchantId,
              limit,
            ),
          },
        };
      },
    },
    {
      method: "GET",
      pattern: /^\/admin\/merchants$/,
      auth: true,
      handler: async ({ actorId }) => ({
        body: { merchants: await service.adminListMerchants(actorId) },
      }),
    },
    {
      method: "GET",
      pattern: /^\/admin\/merchants\/(?<merchantId>[^/]+)$/,
      auth: true,
      handler: async ({ actorId, params }) => ({
        body: {
          merchant: await service.adminGetMerchant(actorId, params.merchantId),
        },
      }),
    },
    {
      method: "POST",
      pattern: /^\/admin\/merchants\/(?<merchantId>[^/]+)\/suspend$/,
      auth: true,
      bodyFields: ["reason"],
      handler: async ({ actorId, params, body }) => ({
        body: {
          merchant: await service.suspendMerchant(
            actorId,
            params.merchantId,
            { reason: body.reason ?? null },
          ),
        },
      }),
    },
    {
      method: "POST",
      pattern: /^\/admin\/merchants\/(?<merchantId>[^/]+)\/reactivate$/,
      auth: true,
      bodyFields: [],
      handler: async ({ actorId, params }) => ({
        body: {
          merchant: await service.reactivateMerchant(
            actorId,
            params.merchantId,
          ),
        },
      }),
    },
    {
      method: "POST",
      pattern: /^\/admin\/merchants\/(?<merchantId>[^/]+)\/extend-trial$/,
      auth: true,
      bodyFields: ["days"],
      handler: async ({ actorId, params, body }) => ({
        body: {
          subscription: await service.extendTrial(
            actorId,
            params.merchantId,
            { days: body.days },
          ),
        },
      }),
    },
    {
      method: "POST",
      pattern: /^\/admin\/merchants\/(?<merchantId>[^/]+)\/change-plan$/,
      auth: true,
      bodyFields: ["planId"],
      handler: async ({ actorId, params, body }) => {
        requireIdParam(
          typeof body.planId === "string" ? body.planId : "",
          "planId",
        );
        return {
          body: {
            subscription: await service.changePlan(
              actorId,
              params.merchantId,
              { planId: body.planId },
            ),
          },
        };
      },
    },
    {
      method: "POST",
      pattern:
        /^\/admin\/merchants\/(?<merchantId>[^/]+)\/cancel-subscription$/,
      auth: true,
      bodyFields: [],
      handler: async ({ actorId, params }) => ({
        body: {
          subscription: await service.cancelSubscription(
            actorId,
            params.merchantId,
          ),
        },
      }),
    },
    {
      method: "POST",
      pattern:
        /^\/admin\/merchants\/(?<merchantId>[^/]+)\/reactivate-subscription$/,
      auth: true,
      bodyFields: [],
      handler: async ({ actorId, params }) => ({
        body: {
          subscription: await service.reactivateSubscription(
            actorId,
            params.merchantId,
          ),
        },
      }),
    },
    {
      method: "POST",
      pattern:
        /^\/admin\/merchants\/(?<merchantId>[^/]+)\/generate-invoice$/,
      auth: true,
      bodyFields: ["draft"],
      handler: async ({ actorId, params, body }) => ({
        status: 201,
        body: {
          invoice: await service.generateInvoice(actorId, params.merchantId, {
            draft: body.draft === true,
          }),
        },
      }),
    },
    {
      method: "GET",
      pattern: /^\/admin\/plans$/,
      auth: true,
      handler: async ({ actorId }) => ({
        body: { plans: await service.adminListPlans(actorId) },
      }),
    },
    {
      method: "POST",
      pattern: /^\/admin\/plans$/,
      auth: true,
      bodyFields: ["slug", "name", "monthlyPriceMinor", "limits", "isDefault", "active"],
      handler: async ({ actorId, body }) => {
        rejectUnknownKeys(
          body.limits,
          ["maxDrivers", "maxOrdersPerMonth", "maxStaffSeats"],
          "limits",
        );
        return {
          status: 201,
          body: {
            plan: await service.createPlan(actorId, {
              slug: body.slug,
              name: body.name,
              monthlyPriceMinor: body.monthlyPriceMinor,
              limits: body.limits,
              isDefault: body.isDefault,
              active: body.active,
            }),
          },
        };
      },
    },
    {
      method: "POST",
      pattern: /^\/admin\/plans\/(?<planId>[^/]+)$/,
      auth: true,
      bodyFields: ["name", "monthlyPriceMinor", "limits", "isDefault", "active"],
      handler: async ({ actorId, params, body }) => {
        rejectUnknownKeys(
          body.limits,
          ["maxDrivers", "maxOrdersPerMonth", "maxStaffSeats"],
          "limits",
        );
        return {
          body: {
            plan: await service.updatePlan(actorId, params.planId, {
              name: body.name,
              monthlyPriceMinor: body.monthlyPriceMinor,
              limits: body.limits,
              isDefault: body.isDefault,
              active: body.active,
            }),
          },
        };
      },
    },
    {
      method: "GET",
      pattern: /^\/admin\/invoices$/,
      auth: true,
      handler: async ({ actorId }) => ({
        body: { invoices: await service.adminListInvoices(actorId) },
      }),
    },
    {
      method: "POST",
      pattern: /^\/admin\/invoices\/(?<invoiceId>[^/]+)\/issue$/,
      auth: true,
      bodyFields: [],
      handler: async ({ actorId, params }) => ({
        body: { invoice: await service.issueInvoice(actorId, params.invoiceId) },
      }),
    },
    {
      method: "POST",
      pattern: /^\/admin\/invoices\/(?<invoiceId>[^/]+)\/pay$/,
      auth: true,
      bodyFields: ["method", "reference", "note"],
      handler: async ({ actorId, params, body }) => ({
        body: {
          invoice: await service.recordInvoicePayment(
            actorId,
            params.invoiceId,
            {
              method: body.method,
              reference: body.reference ?? null,
              note: body.note ?? null,
            },
          ),
        },
      }),
    },
    {
      method: "POST",
      pattern: /^\/admin\/invoices\/(?<invoiceId>[^/]+)\/void$/,
      auth: true,
      bodyFields: [],
      handler: async ({ actorId, params }) => ({
        body: { invoice: await service.voidInvoice(actorId, params.invoiceId) },
      }),
    },
    {
      method: "POST",
      pattern: /^\/admin\/subscriptions\/sweep$/,
      auth: true,
      bodyFields: [],
      handler: async ({ actorId }) => ({
        body: await service.sweepSubscriptions(actorId),
      }),
    },
    {
      method: "GET",
      pattern: /^\/admin\/totals$/,
      auth: true,
      handler: async ({ actorId }) => ({
        body: { totals: await service.platformTotals(actorId) },
      }),
    },
    {
      method: "GET",
      pattern: /^\/admin\/audit$/,
      auth: true,
      handler: async ({ actorId, query }) => ({
        body: {
          audit: await service.adminListAudit(
            actorId,
            query.get("merchantId") ?? undefined,
          ),
        },
      }),
    },
    {
      method: "GET",
      pattern: /^\/track\/(?<token>[^/]+)$/,
      rateLimit: "track",
      auth: false,
      handler: async ({ params, req, res }) => {
        // Browsers get the polished tracking page (Phase D); API
        // clients (Accept: application/json or */*) get JSON.
        const accept = String(req.headers.accept ?? "");
        if (accept.includes("text/html") && trackHtml !== null) {
          res.writeHead(200, {
            "content-type": "text/html; charset=utf-8",
            "content-length": Buffer.byteLength(trackHtml),
          });
          res.end(trackHtml);
          return { raw: true };
        }
        return {
          body: {
            tracking: await service.getPublicTracking(params.token),
          },
        };
      },
    },
  ];

  const server = createServer(async (req: any, res: any) => {
    inFlight += 1;
    res.on("close", () => {
      inFlight -= 1;
    });
    const startedAt = Date.now();
    const requestId = crypto.randomUUID();
    res.setHeader("x-request-id", requestId);
    applySecurityHeaders(req, res, trustProxy);
    let logPath = "/";
    res.on("finish", () => {
      if (logger) {
        logger(
          JSON.stringify({
            ts: new Date().toISOString(),
            requestId,
            method: req.method,
            path: logPath,
            status: res.statusCode,
            durationMs: Date.now() - startedAt,
          }),
        );
      }
    });
    try {
      const url = new URL(req.url ?? "/", "http://localhost");
      const path = url.pathname;
      logPath = redactedPath(path);
      if (path.length > 2048) {
        throw new HttpError(414, "URI_TOO_LONG", "Request URI too long");
      }

      if (
        (path === "/" ||
          path === "/index.html" ||
          path === "/driver" ||
          path === "/driver.html" ||
          path === "/admin" ||
          path === "/admin.html") &&
        (req.method === "GET" || req.method === "HEAD")
      ) {
        const page = path.startsWith("/driver")
          ? driverHtml
          : path.startsWith("/admin")
            ? adminHtml
            : indexHtml;
        if (page === null) {
          sendError(res, 404, "NOT_FOUND", "Page not built");
          return;
        }
        res.writeHead(200, {
          "content-type": "text/html; charset=utf-8",
          "content-length": Buffer.byteLength(page),
        });
        res.end(req.method === "HEAD" ? undefined : page);
        return;
      }
      if (
        (path === "/health" || path === "/ready") &&
        req.method === "HEAD"
      ) {
        let ready = path === "/health";
        if (!ready && !shuttingDown) {
          try {
            db.prepare("SELECT 1").get();
            ready = true;
          } catch {
            ready = false;
          }
        }
        res.writeHead(ready ? 200 : 503, { "content-length": 0 });
        res.end();
        return;
      }
      const staticAsset = staticAssets[path];
      if (staticAsset && (req.method === "GET" || req.method === "HEAD")) {
        if (staticAsset.asset === null) {
          sendError(res, 404, "NOT_FOUND", "Asset not built");
          return;
        }
        const { body, etag } = staticAsset.asset;
        res.setHeader("etag", etag);
        // Short cache + revalidation: deploys take effect within
        // minutes, repeat visits are cheap, no stale-forever risk.
        res.setHeader(
          "cache-control",
          "public, max-age=300, must-revalidate",
        );
        if (req.headers["if-none-match"] === etag) {
          res.writeHead(304);
          res.end();
          return;
        }
        res.writeHead(200, {
          "content-type": staticAsset.contentType,
          "content-length": Buffer.byteLength(body),
        });
        res.end(req.method === "HEAD" ? undefined : body);
        return;
      }

      const pathMatches = routes
        .map((route) => ({ route, match: route.pattern.exec(path) }))
        .filter((entry) => entry.match !== null);
      if (pathMatches.length === 0) {
        // No path reflection: the requested path may contain tokens.
        sendError(res, 404, "NOT_FOUND", "Route not found");
        return;
      }
      const found = pathMatches.find(
        (entry) => entry.route.method === req.method,
      );
      if (!found) {
        res.setHeader(
          "allow",
          [...new Set(pathMatches.map((entry) => entry.route.method))].join(
            ", ",
          ),
        );
        sendError(res, 405, "METHOD_NOT_ALLOWED", "Method not allowed");
        return;
      }

      const { route, match } = found;

      if (route.rateLimit) {
        const result = rateLimiter.check(
          route.rateLimit,
          clientIp(req, trustProxy),
        );
        if (!result.allowed) {
          res.setHeader("retry-after", String(result.retryAfterSeconds));
          sendError(
            res,
            429,
            "RATE_LIMITED",
            "Too many requests; try again later",
          );
          return;
        }
      }

      let actorId: string | null = null;
      let token: string | null = null;
      let authVia: "bearer" | "cookie" | "api_key" | null = null;
      let apiKey: any = null;
      if (route.auth) {
        const header = String(req.headers.authorization ?? "");
        const bearer =
          header.startsWith("Bearer ") && header.length <= 512
            ? header.slice(7)
            : null;
        if (bearer !== null && bearer.startsWith("lk_")) {
          // Merchant API key (integrations): only on routes that
          // declare a scope, only for its own merchant, rate-limited
          // per key. It is not a session and grants nothing else.
          apiKey = await service.authenticateApiKey(bearer);
          if (!apiKey) {
            res.setHeader("www-authenticate", "Bearer");
            sendError(res, 401, "UNAUTHORIZED", "Invalid or revoked API key");
            return;
          }
          authVia = "api_key";
          if (!route.apiKeyScope) {
            sendError(
              res,
              403,
              "FORBIDDEN",
              "API keys cannot access this endpoint",
            );
            return;
          }
          if (!apiKey.scopes.includes(route.apiKeyScope)) {
            sendError(
              res,
              403,
              "FORBIDDEN",
              `API key lacks the ${route.apiKeyScope} scope`,
            );
            return;
          }
          const pathMerchantId = match?.groups?.merchantId
            ? safeDecode(match.groups.merchantId)
            : null;
          if (pathMerchantId !== apiKey.merchantId) {
            sendError(
              res,
              403,
              "TENANT_ISOLATION",
              "API key belongs to a different merchant",
            );
            return;
          }
          const keyRate = rateLimiter.check("apiKey", apiKey.id);
          if (!keyRate.allowed) {
            res.setHeader("retry-after", String(keyRate.retryAfterSeconds));
            sendError(
              res,
              429,
              "RATE_LIMITED",
              "API key rate limit exceeded; try again later",
            );
            return;
          }
          const keyMerchant = await repo.getMerchant(apiKey.merchantId);
          if (keyMerchant?.status === "suspended") {
            sendError(
              res,
              403,
              "MERCHANT_SUSPENDED",
              "Merchant account is suspended; contact platform support",
              {
                messageAr:
                  "حساب المتجر موقوف مؤقتًا؛ تواصل مع دعم المنصة.",
              },
            );
            return;
          }
        } else {
          if (bearer !== null) {
            token = bearer;
            authVia = "bearer";
          } else {
            const cookies = parseCookies(req.headers.cookie);
            if (cookies.session) {
              token = cookies.session;
              authVia = "cookie";
            }
          }
          actorId = token ? auth.authenticate(token) : null;
          if (!actorId) {
            res.setHeader("www-authenticate", "Bearer");
            sendError(
              res,
              401,
              "UNAUTHORIZED",
              "Missing or invalid session token",
            );
            return;
          }
          // Suspension takes effect immediately, even for sessions
          // opened before it (logout stays available).
          if (path !== "/logout") {
            const actor = await repo.getUser(actorId);
            if (actor?.merchantId) {
              const merchant = await repo.getMerchant(actor.merchantId);
              if (merchant?.status === "suspended") {
                sendError(
                  res,
                  403,
                  "MERCHANT_SUSPENDED",
                  "Merchant account is suspended; contact platform support",
                  {
                    messageAr:
                      "حساب المتجر موقوف مؤقتًا؛ تواصل مع دعم المنصة.",
                  },
                );
                return;
              }
            }
          }
          // Cookie-authenticated mutations require the double-submit
          // CSRF token; Bearer requests are not ambient credentials
          // and need none.
          if (
            authVia === "cookie" &&
            req.method !== "GET" &&
            req.method !== "HEAD" &&
            !auth.verifyCsrf(token, req.headers["x-csrf-token"])
          ) {
            sendError(res, 403, "CSRF", "Missing or invalid CSRF token");
            return;
          }
        }
      }

      const params = { ...(match?.groups ?? {}) };
      for (const key of Object.keys(params)) {
        params[key] = safeDecode(params[key]);
        if (key.endsWith("Id")) {
          requireIdParam(params[key], key);
        }
      }

      const body =
        req.method === "POST" || req.method === "PUT" || req.method === "PATCH"
          ? route.bodyKind === "text"
            ? await readTextBody(req, route.maxBodyBytes ?? MAX_BODY_BYTES)
            : await readJsonBody(req, route.maxBodyBytes ?? MAX_BODY_BYTES)
          : {};
      if (route.bodyFields && route.bodyKind !== "text") {
        for (const key of Object.keys(body)) {
          if (!route.bodyFields.includes(key)) {
            throw new HttpError(400, "VALIDATION", `Unknown field: ${key}`);
          }
        }
      }
      const execute = () =>
        route.handler({
          actorId,
          apiKey,
          token,
          authVia,
          params,
          body,
          query: url.searchParams,
          req,
          res,
        });

      // Idempotent replay for offline driver sync (Phase D): a
      // repeated Idempotency-Key with the identical request returns
      // the stored success response without re-running the mutation
      // (no double delivery, no double COD). Same key with a
      // different request is a clear 409 conflict. Only successful
      // merchant/driver mutations are stored.
      const idempotencyKey = req.headers["idempotency-key"];
      // Secret-issuing routes are never stored for replay: their
      // responses carry a one-time secret.
      const secretIssuingRoute =
        /\/api-keys$/.test(path) || /\/webhooks$/.test(path);
      const idempotencyActor =
        actorId ?? (apiKey ? `api-key:${apiKey.id}` : null);
      const idempotent =
        req.method === "POST" &&
        route.auth &&
        idempotencyActor !== null &&
        !secretIssuingRoute &&
        (path.startsWith("/merchants/") || path.startsWith("/driver/")) &&
        typeof idempotencyKey === "string" &&
        idempotencyKey.length > 0;
      if (idempotent) {
        if (!/^[A-Za-z0-9_-]{8,128}$/.test(idempotencyKey)) {
          throw new HttpError(
            400,
            "VALIDATION",
            "Idempotency-Key must be 8-128 chars of [A-Za-z0-9_-]",
          );
        }
        const requestHash = createHash("sha256")
          .update(`${req.method} ${path}\n${JSON.stringify(body)}`)
          .digest("hex");
        await withIdempotencyLock(async () => {
          const existing: any = db
            .prepare(
              "SELECT request_hash, status, response FROM idempotency_keys WHERE actor_id = ? AND key = ?",
            )
            .get(idempotencyActor, idempotencyKey);
          if (existing) {
            if (existing.request_hash !== requestHash) {
              throw new HttpError(
                409,
                "CONFLICT",
                "Idempotency-Key was already used with a different request",
              );
            }
            res.setHeader("idempotent-replay", "true");
            sendJson(res, existing.status, JSON.parse(existing.response));
            return;
          }
          const result = await execute();
          const status = result.status ?? 200;
          if (!result.raw && status >= 200 && status < 300) {
            db.prepare(
              `INSERT INTO idempotency_keys
                 (actor_id, key, method, path, request_hash, status, response, created_at)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
            ).run(
              idempotencyActor,
              idempotencyKey,
              req.method,
              path,
              requestHash,
              status,
              JSON.stringify(result.body ?? {}),
              new Date().toISOString(),
            );
          }
          if (!result.raw) {
            sendJson(res, status, result.body);
          }
        });
        return;
      }

      const result = await execute();
      if (!result.raw) {
        sendJson(res, result.status ?? 200, result.body);
      }
    } catch (error) {
      if (res.headersSent) {
        res.end();
      } else if (error instanceof HttpError) {
        sendError(res, error.status, error.code, error.message, {
          ...(error.messageAr ? { messageAr: error.messageAr } : {}),
        });
      } else if (error instanceof DomainError) {
        sendError(
          res,
          ERROR_STATUS[error.code] ?? 400,
          error.code,
          error.message,
          {
            ...(error.messageAr ? { messageAr: error.messageAr } : {}),
            ...(error.details ? { details: error.details } : {}),
          },
        );
      } else {
        // Internal detail stays server-side, keyed by requestId; the
        // client only ever sees a generic message (no stack/SQL).
        console.error(
          JSON.stringify({
            ts: new Date().toISOString(),
            requestId,
            level: "error",
            error:
              error instanceof Error ? error.name : "UnknownError",
          }),
        );
        sendError(res, 500, "INTERNAL", "Internal server error");
      }
    }
  });
  // Slow-loris / hung-connection bounds.
  server.headersTimeout = 10_000;
  server.requestTimeout = 30_000;
  server.keepAliveTimeout = 5_000;
  server.maxRequestsPerSocket = 100;

  /**
   * Graceful shutdown: flip /ready to 503, stop accepting new
   * connections, let in-flight requests finish (up to
   * drainTimeoutMs, default 10s), force-close whatever remains,
   * then close the database. Safe to call more than once.
   */
  let closed = false;
  async function close(
    options: { drainTimeoutMs?: number } = {},
  ): Promise<void> {
    if (closed) return;
    closed = true;
    shuttingDown = true;
    clearInterval(sessionCleanup);
    notificationWorker?.stop();
    webhookWorker.stop();
    if (server.listening) {
      const drained = new Promise<void>((resolve) =>
        server.close(() => resolve()),
      );
      server.closeIdleConnections?.();
      const deadline = Date.now() + (options.drainTimeoutMs ?? 10_000);
      while (inFlight > 0 && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      server.closeAllConnections?.();
      await drained;
    }
    db.close();
  }

  return {
    server,
    service,
    repo,
    auth,
    db,
    close,
    isShuttingDown: () => shuttingDown,
    /** Null when NOTIFICATION_PROVIDER=none (outbox accumulates). */
    notifications: notificationWorker,
    /** Webhook delivery worker (integrations); drainOnce for tests. */
    webhooks: webhookWorker,
    proofsDir,
  };
}

const isMain =
  process.argv[1] !== undefined &&
  import.meta.url === pathToFileURL(process.argv[1]).href;
if (isMain) {
  let config;
  try {
    config = loadConfig(process.env);
  } catch (error) {
    console.error(error instanceof Error ? error.message : error);
    process.exit(1);
  }
  const port = config.port;
  const databasePath = config.databasePath;
  const { server, close, notifications, webhooks } = createApp({
    config,
    databasePath,
    logger: (line) => console.log(line),
  });
  if (notifications) {
    notifications.start(config.notificationIntervalSeconds * 1000);
    console.log(
      `Notification worker started (provider: ${config.notificationProvider}, ` +
        `every ${config.notificationIntervalSeconds}s).`,
    );
  } else {
    console.log(
      "Notification worker off (NOTIFICATION_PROVIDER=none); " +
        "outbox accumulates until a real provider is chosen.",
    );
  }
  webhooks.start(config.webhookIntervalSeconds * 1000);
  console.log(
    `Webhook worker started (every ${config.webhookIntervalSeconds}s).`,
  );
  let signalCount = 0;
  for (const signal of ["SIGTERM", "SIGINT"] as const) {
    process.on(signal, () => {
      signalCount += 1;
      if (signalCount > 1) {
        console.error(`${signal} again; exiting immediately.`);
        process.exit(1);
      }
      console.log(`${signal} received; draining and shutting down...`);
      close()
        .then(() => {
          console.log("Shutdown complete.");
          process.exit(0);
        })
        .catch((error) => {
          console.error(
            `Shutdown failed: ${error instanceof Error ? error.message : error}`,
          );
          process.exit(1);
        });
    });
  }
  server.listen(port, () => {
    console.log(`Logistics platform API listening on http://localhost:${port}`);
    console.log(`Database: ${databasePath}`);
    console.log("First run: POST /bootstrap to create the platform admin.");
  });
}
