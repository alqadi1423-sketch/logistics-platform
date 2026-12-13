import { createServer } from "node:http";
import { mkdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  DomainError,
  LogisticsService,
  SqliteRepository,
} from "../../../packages/domain/src/index.ts";
import { AuthStore } from "./auth.ts";
import {
  DEFAULT_RATE_LIMITS,
  RateLimiter,
  type RateLimitRule,
} from "./rate-limit.ts";

/**
 * Runnable HTTP API over LogisticsService, Node built-ins only.
 * Interim stepping stone before NestJS/PostgreSQL: all business rules
 * stay in the domain service; this layer only does HTTP, interim auth
 * (see auth.ts), input-shape checks, and error mapping.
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
 * Security headers on every response. The dashboard is one inline
 * script/style page, so script/style allow 'unsafe-inline' for this
 * interim UI; everything else is locked to same-origin, framing is
 * denied, and API responses are never cached. HSTS is added only
 * when the request is known to be HTTPS (see trustProxy).
 */
const SECURITY_HEADERS: Record<string, string> = {
  "content-security-policy":
    "default-src 'self'; script-src 'self' 'unsafe-inline'; " +
    "style-src 'self' 'unsafe-inline'; img-src 'self' data:; " +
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
  const auth = new AuthStore(db);
  const trustProxy = options.trustProxy ?? process.env.TRUST_PROXY === "1";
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

  const indexHtmlPath = join(
    dirname(fileURLToPath(import.meta.url)),
    "../../web/public/index.html",
  );
  let indexHtml: string | null = null;
  try {
    indexHtml = readFileSync(indexHtmlPath, "utf8");
  } catch {
    indexHtml = null;
  }

  async function userView(userId: string): Promise<any> {
    const user = await repo.getUser(userId);
    if (!user) {
      throw new HttpError(401, "UNAUTHORIZED", "Session user no longer exists");
    }
    const driver =
      user.role === "driver" ? await repo.getDriverByUserId(user.id) : null;
    return { ...user, driverId: driver?.id ?? null };
  }

  const routes: Route[] = [
    {
      method: "GET",
      pattern: /^\/health$/,
      auth: false,
      handler: async () => ({ body: { ok: true } }),
    },
    {
      method: "POST",
      pattern: /^\/bootstrap$/,
      rateLimit: "bootstrap", bodyFields: ["name", "email"],
      auth: false,
      handler: async ({ body }) => {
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
        const accessKey = auth.issueAccessKey(admin.id);
        const token = auth.createSession(admin.id);
        return {
          status: 201,
          body: { user: await userView(admin.id), accessKey, token },
        };
      },
    },
    {
      method: "POST",
      pattern: /^\/login$/,
      rateLimit: "login", bodyFields: ["accessKey", "userId"],
      auth: false,
      handler: async ({ body }) => {
        const userId = auth.verifyAccessKey(body.accessKey, body.userId);
        if (!userId) {
          throw new HttpError(401, "UNAUTHORIZED", "Invalid access key");
        }
        const token = auth.createSession(userId);
        return { body: { user: await userView(userId), token } };
      },
    },
    {
      method: "POST",
      pattern: /^\/logout$/,
      bodyFields: [],
      auth: true,
      handler: async ({ token }) => {
        auth.revokeSession(token);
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
      bodyFields: ["name", "email", "role"],
      handler: async ({ actorId, params, body }) => {
        const user = await service.createUser(actorId, params.merchantId, {
          name: body.name,
          email: body.email,
          role: body.role,
        });
        const accessKey = auth.issueAccessKey(user.id);
        return { status: 201, body: { user, accessKey } };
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
      bodyFields: ["name", "email", "phone", "vehicle"],
      handler: async ({ actorId, params, body }) => {
        const driver = await service.createDriver(actorId, params.merchantId, {
          name: body.name,
          email: body.email,
          phone: body.phone,
          vehicle: body.vehicle ?? null,
        });
        const accessKey = auth.issueAccessKey(driver.userId);
        return { status: 201, body: { driver, accessKey } };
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
      if (path === "/health" && req.method === "HEAD") {
        res.writeHead(200, { "content-length": 0 });
        res.end();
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
      if (route.auth) {
        const header = String(req.headers.authorization ?? "");
        token =
          header.startsWith("Bearer ") && header.length <= 512
            ? header.slice(7)
            : null;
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
        params,
        body,
        query: url.searchParams,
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

  /** Stops the HTTP server (if listening) and closes the database. */
  async function close(): Promise<void> {
    clearInterval(sessionCleanup);
    if (server.listening) {
      server.closeAllConnections?.();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
    db.close();
  }

  return { server, service, repo, auth, db, close };
}

const isMain =
  process.argv[1] !== undefined &&
  import.meta.url === pathToFileURL(process.argv[1]).href;
if (isMain) {
  const port = Number(process.env.PORT ?? 3000);
  const databasePath = process.env.DATABASE_PATH ?? "./data/logistics.db";
  const { server } = createApp({
    databasePath,
    logger: (line) => console.log(line),
  });
  server.listen(port, () => {
    console.log(`Logistics platform API listening on http://localhost:${port}`);
    console.log(`Database: ${databasePath}`);
    console.log("First run: POST /bootstrap to create the platform admin.");
  });
}
