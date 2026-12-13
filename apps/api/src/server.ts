import { createServer } from "node:http";
import { mkdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { createHash } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  DomainError,
  LogisticsService,
  SqliteRepository,
} from "../../../packages/domain/src/index.ts";
import {
  AuthStore,
  RESET_TOKEN_TTL_MS,
  VERIFY_TOKEN_TTL_MS,
} from "./auth.ts";
import { loadConfig, type AppConfig } from "./config.ts";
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
  "permissions-policy": "camera=(), microphone=(), geolocation=()",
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
};

class HttpError extends Error {
  status: number;
  code: string;
  constructor(status: number, code: string, message: string) {
    super(message);
    this.status = status;
    this.code = code;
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

function sendError(res: any, status: number, code: string, message: string): void {
  sendJson(res, status, { error: { code, message } });
}

async function readJsonBody(req: any): Promise<Record<string, any>> {
  const contentType = String(req.headers["content-type"] ?? "")
    .split(";")[0]
    .trim()
    .toLowerCase();
  const declaredLength = Number(req.headers["content-length"] ?? 0);
  if (declaredLength > MAX_BODY_BYTES) {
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
    if (size > MAX_BODY_BYTES) {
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
  return rest;
}

interface Route {
  method: string;
  pattern: RegExp;
  auth: boolean;
  /** Rate-limit bucket for unauthenticated endpoints. */
  rateLimit?: string;
  /** Allowlist of JSON body fields; anything else is rejected. */
  bodyFields?: readonly string[];
  handler: (ctx: any) => Promise<{ status?: number; body: unknown }>;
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
  const service = new LogisticsService(repo, options.serviceOptions ?? {});
  const config = options.config;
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
  const staticAssets: Record<
    string,
    { asset: { body: string; etag: string } | null; contentType: string }
  > = {
    "/app.js": {
      asset: loadAsset("app.js"),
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
    return {
      ...user,
      emailVerified: user.emailVerified ?? false,
      driverId: driver?.id ?? null,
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
      bodyFields: ["customerName", "customerPhone", "pickupAddress", "dropoffAddress", "items", "weightGrams", "codAmountMinor"],
      handler: async ({ actorId, params, body }) => {
        rejectUnknownKeys(body.items, ["description", "quantity"], "items");
        const order = await service.createOrder(actorId, params.merchantId, {
          customerName: body.customerName,
          customerPhone: body.customerPhone,
          pickupAddress: body.pickupAddress,
          dropoffAddress: body.dropoffAddress,
          items: body.items,
          weightGrams: body.weightGrams ?? null,
          codAmountMinor: body.codAmountMinor ?? 0,
        });
        return { status: 201, body: { order: publicOrder(order) } };
      },
    },
    {
      method: "GET",
      pattern: /^\/merchants\/(?<merchantId>[^/]+)\/orders$/,
      auth: true,
      handler: async ({ actorId, params }) => {
        const orders = await service.listOrders(actorId, params.merchantId);
        return { body: { orders: orders.map(publicOrder) } };
      },
    },
    {
      method: "GET",
      pattern: /^\/merchants\/(?<merchantId>[^/]+)\/orders\/(?<orderId>[^/]+)$/,
      auth: true,
      handler: async ({ actorId, params }) => {
        const order = await service.getOrder(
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
      bodyFields: ["proof", "collectedMinor", "allowPartial", "note"],
      handler: async ({ actorId, params, body }) => {
        rejectUnknownKeys(body.proof, ["type", "code", "photoRef"], "proof");
        const result = await service.deliverOrder(
          actorId,
          params.merchantId,
          params.orderId,
          {
            proof: body.proof,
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
      handler: async ({ actorId, params, query }) => {
        const date =
          query.get("date") ?? new Date().toISOString().slice(0, 10);
        return {
          body: {
            report: await service.dailyReport(actorId, params.merchantId, date),
          },
        };
      },
    },
    {
      method: "GET",
      pattern: /^\/track\/(?<token>[^/]+)$/,
      rateLimit: "track",
      auth: false,
      handler: async ({ params }) => ({
        body: {
          tracking: await service.getPublicTracking(params.token),
        },
      }),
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
        (path === "/" || path === "/index.html") &&
        (req.method === "GET" || req.method === "HEAD")
      ) {
        if (indexHtml === null) {
          sendError(res, 404, "NOT_FOUND", "Dashboard not built");
          return;
        }
        res.writeHead(200, {
          "content-type": "text/html; charset=utf-8",
          "content-length": Buffer.byteLength(indexHtml),
        });
        res.end(req.method === "HEAD" ? undefined : indexHtml);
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
      let authVia: "bearer" | "cookie" | null = null;
      if (route.auth) {
        const header = String(req.headers.authorization ?? "");
        if (header.startsWith("Bearer ") && header.length <= 512) {
          token = header.slice(7);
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

      const params = { ...(match?.groups ?? {}) };
      for (const key of Object.keys(params)) {
        params[key] = safeDecode(params[key]);
        if (key.endsWith("Id")) {
          requireIdParam(params[key], key);
        }
      }

      const body =
        req.method === "POST" || req.method === "PUT" || req.method === "PATCH"
          ? await readJsonBody(req)
          : {};
      if (route.bodyFields) {
        for (const key of Object.keys(body)) {
          if (!route.bodyFields.includes(key)) {
            throw new HttpError(400, "VALIDATION", `Unknown field: ${key}`);
          }
        }
      }
      const result = await route.handler({
        actorId,
        token,
        authVia,
        params,
        body,
        query: url.searchParams,
        req,
        res,
      });
      sendJson(res, result.status ?? 200, result.body);
    } catch (error) {
      if (res.headersSent) {
        res.end();
      } else if (error instanceof HttpError) {
        sendError(res, error.status, error.code, error.message);
      } else if (error instanceof DomainError) {
        sendError(
          res,
          ERROR_STATUS[error.code] ?? 400,
          error.code,
          error.message,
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
  const { server, close } = createApp({
    config,
    databasePath,
    logger: (line) => console.log(line),
  });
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
