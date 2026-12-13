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

/** Orders never expose the confirmation-code hash over HTTP. */
function publicOrder(order: any): any {
  const { confirmationCodeHash, ...rest } = order;
  return rest;
}

interface Route {
  method: string;
  pattern: RegExp;
  auth: boolean;
  handler: (ctx: any) => Promise<{ status?: number; body: unknown }>;
}

export interface AppOptions {
  serviceOptions?: Record<string, any>;
  /** SQLite file path, or ":memory:" (default, for tests). */
  databasePath?: string;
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
      handler: async ({ actorId, params, body }) => {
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
      handler: async ({ actorId, params, body }) => {
        if (typeof body.driverId !== "string" || body.driverId.length === 0) {
          throw new HttpError(400, "VALIDATION", "driverId is required");
        }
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
      handler: async ({ actorId, params, body }) => {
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
      auth: false,
      handler: async ({ params }) => ({
        body: {
          tracking: await service.getPublicTracking(
            decodeURIComponent(params.token),
          ),
        },
      }),
    },
  ];

  const server = createServer(async (req: any, res: any) => {
    try {
      const url = new URL(req.url ?? "/", "http://localhost");
      const path = url.pathname;

      if (
        (path === "/" || path === "/index.html") &&
        req.method === "GET"
      ) {
        if (indexHtml === null) {
          sendError(res, 404, "NOT_FOUND", "Dashboard not built");
          return;
        }
        res.writeHead(200, {
          "content-type": "text/html; charset=utf-8",
          "content-length": Buffer.byteLength(indexHtml),
        });
        res.end(indexHtml);
        return;
      }

      const pathMatches = routes
        .map((route) => ({ route, match: route.pattern.exec(path) }))
        .filter((entry) => entry.match !== null);
      if (pathMatches.length === 0) {
        sendError(res, 404, "NOT_FOUND", `No route for ${req.method} ${path}`);
        return;
      }
      const found = pathMatches.find((entry) => entry.route.method === req.method);
      if (!found) {
        res.setHeader(
          "allow",
          [...new Set(pathMatches.map((entry) => entry.route.method))].join(", "),
        );
        sendError(
          res,
          405,
          "METHOD_NOT_ALLOWED",
          `Method ${req.method} not allowed for ${path}`,
        );
        return;
      }

      const { route, match } = found;
      const params = { ...(match?.groups ?? {}) };
      for (const key of Object.keys(params)) {
        params[key] = decodeURIComponent(params[key]);
      }

      let actorId: string | null = null;
      let token: string | null = null;
      if (route.auth) {
        const header = req.headers.authorization ?? "";
        token = header.startsWith("Bearer ") ? header.slice(7) : null;
        actorId = token ? auth.authenticate(token) : null;
        if (!actorId) {
          sendError(res, 401, "UNAUTHORIZED", "Missing or invalid session token");
          return;
        }
      }

      const body =
        req.method === "POST" || req.method === "PUT" || req.method === "PATCH"
          ? await readJsonBody(req)
          : {};
      const result = await route.handler({
        actorId,
        token,
        params,
        body,
        query: url.searchParams,
      });
      sendJson(res, result.status ?? 200, result.body);
    } catch (error) {
      if (error instanceof HttpError) {
        sendError(res, error.status, error.code, error.message);
      } else if (error instanceof DomainError) {
        sendError(
          res,
          ERROR_STATUS[error.code] ?? 400,
          error.code,
          error.message,
        );
      } else {
        console.error(error);
        sendError(res, 500, "INTERNAL", "Internal server error");
      }
    }
  });

  /** Stops the HTTP server (if listening) and closes the database. */
  async function close(): Promise<void> {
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
  const { server } = createApp({ databasePath });
  server.listen(port, () => {
    console.log(`Logistics platform API listening on http://localhost:${port}`);
    console.log(`Database: ${databasePath}`);
    console.log("First run: POST /bootstrap to create the platform admin.");
  });
}
