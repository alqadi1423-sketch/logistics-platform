import { createServer } from "node:http";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import { gzip } from "node:zlib";
import { promisify } from "node:util";

const gzipAsync = promisify(gzip);
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  DomainError,
  haversineMeters,
  HttpMatrixDistanceProvider,
  isOrderReasonCode,
  LogisticsService,
  navigationUrl,
  OrderImportError,
  REASON_CODES_BY_STATUS,
  SqliteRepository,
  csvRow,
  toCsv,
} from "../../../packages/domain/src/index.ts";
import {
  ProofPhotoError,
  stripProofPhotoMetadata,
  type ProofPhotoContentType,
} from "./proof-photo.ts";
import {
  createNotificationProvider,
  createNotificationWorker,
  type NotificationProvider,
  type NotificationWorker,
} from "./notifications.ts";
import { createMetricsRegistry, normalizeRoute } from "./metrics.ts";
import {
  MAP_OFF,
  publicMapConfig,
  tileCspSource,
  type MapConfig,
} from "./maps.ts";
import {
  parseWhatsAppStatusUpdates,
  verifyWhatsAppSignature,
  WhatsAppNotificationProvider,
  type WhatsAppStore,
} from "./whatsapp.ts";
import { pwaIcon, type PwaIconSize } from "./pwa-icons.ts";
import { createEmailSender, type EmailSender } from "./email.ts";
import {
  encryptWebhookSecret,
  rotateWebhookSecret,
} from "./webhooks.ts";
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
  listWebhookDeliveryObservability,
  replayWebhookDelivery,
  webhookDeliveryView,
  webhookDeliveryViewById,
  WebhookReplayError,
  WebhookUrlError,
  type WebhookResolver,
  type WebhookWorker,
} from "./webhooks.ts";
import {
  DEFAULT_RATE_LIMITS,
  RateLimiter,
  rateLimitKey,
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
    "connect-src 'self'; font-src 'self'; worker-src 'self'; " +
    "manifest-src 'self'; object-src 'none'; " +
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

function applySecurityHeaders(
  req: any,
  res: any,
  trustProxy: boolean,
  tileSource: string | null = null,
): void {
  for (const [name, value] of Object.entries(SECURITY_HEADERS)) {
    // Embedded map (docs/MAPS.md): when the operator configures a
    // tile host, img-src gains exactly that origin (tiles are
    // <img> loads); everything else in the CSP is unchanged, and
    // with the map off the header is byte-identical to before.
    res.setHeader(
      name,
      name === "content-security-policy" && tileSource
        ? value.replace("img-src 'self' data:;", `img-src 'self' data: ${tileSource};`)
        : value,
    );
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
  return path.replace(/^\/track\/[^/]+/, "/track/[redacted]");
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
  // Wave 1: confirmation-code lockout (G-08), attempt cap (G-10).
  CONFIRMATION_CODE_LOCKED: 423,
  MAX_DELIVERY_ATTEMPTS: 409,
  // Wave 3: closed financial period (S-052), invoice overlap (G-29).
  FINANCIAL_PERIOD_CLOSED: 409,
  INVOICE_PERIOD_OVERLAP: 409,
  INVOICE_OVERPAYMENT: 409,
  // Wave 7 driver cash limit.
  DRIVER_CASH_LIMIT: 409,
  DRIVER_ZONE_MISMATCH: 409,
  DRIVER_AT_CAPACITY: 409,
  // Wave 8: sync conflict + duplicate money source key.
  SYNC_CONFLICT: 409,
  DUPLICATE_SOURCE_KEY: 409,
  DISTANCE_PROVIDER_NOT_CONFIGURED: 503,
  DISTANCE_PROVIDER_ERROR: 502,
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

/**
 * Wave 6/7 response compression: async gzip (node:zlib, no
 * dependency; Wave 7 moved off gzipSync so a large CSV/JSON body
 * never blocks the event loop) for
 * compressible text bodies at/above GZIP_MIN_BYTES when the client
 * accepts it. Small bodies (most API replies, every secret-issuing
 * response) and binary bodies (proof photos image/*) are never
 * compressed — gzip overhead / already-compressed data would only
 * cost CPU. Correctness rules: Content-Encoding only when actually
 * gzipped, Vary: Accept-Encoding on every compressible response
 * (caches must not serve a gzipped variant to a plain client),
 * Content-Length always the on-the-wire length, HEAD gets the GET
 * headers with no body, and a body that does not shrink is sent
 * as-is. The request's Accept-Encoding/method are stashed on `res`
 * by the server callback (see createServer) so every send path —
 * JSON, CSV, HTML pages, static assets, metrics — shares this.
 */
export const GZIP_MIN_BYTES = 1024;
const COMPRESSIBLE_TYPES = new Set([
  "application/json",
  "application/javascript",
  "image/svg+xml",
  "text/css",
  "text/csv",
  "text/html",
  "text/javascript",
  "text/plain",
]);

export function acceptsGzip(header: unknown): boolean {
  if (typeof header !== "string" || header.length === 0) return false;
  let gzipQ: number | null = null;
  let starQ: number | null = null;
  for (const part of header.split(",")) {
    const [tokenRaw, ...params] = part.split(";");
    const token = tokenRaw.trim().toLowerCase();
    if (token !== "gzip" && token !== "*") continue;
    let q = 1;
    for (const param of params) {
      const match = /^\s*q\s*=\s*([0-9.]+)\s*$/.exec(param);
      if (match) q = Number(match[1]);
    }
    if (!Number.isFinite(q)) q = 0;
    if (token === "gzip") gzipQ = q;
    else starQ = q;
  }
  // An explicit gzip entry (including q=0 refusal) beats "*".
  return (gzipQ ?? starQ ?? 0) > 0;
}

async function sendBody(
  res: any,
  status: number,
  contentType: string,
  body: string | Buffer,
  extraHeaders: Record<string, string> = {},
): Promise<void> {
  const raw = Buffer.isBuffer(body) ? body : Buffer.from(body, "utf8");
  const baseType = contentType.split(";")[0].trim().toLowerCase();
  const compressible = COMPRESSIBLE_TYPES.has(baseType);
  const headers: Record<string, string> = {
    ...extraHeaders,
    "content-type": contentType,
  };
  let payload = raw;
  if (compressible) {
    headers["vary"] = "Accept-Encoding";
    if (
      raw.length >= GZIP_MIN_BYTES &&
      acceptsGzip(res.__acceptEncoding) &&
      headers["content-encoding"] === undefined
    ) {
      const gzipped = await gzipAsync(raw, { level: 6 });
      if (gzipped.length < raw.length) {
        payload = gzipped;
        headers["content-encoding"] = "gzip";
      }
    }
  }
  headers["content-length"] = String(payload.length);
  res.writeHead(status, headers);
  res.end(res.__method === "HEAD" ? undefined : payload);
}

function sendJson(res: any, status: number, body: unknown): void {
  sendBody(res, status, "application/json; charset=utf-8", JSON.stringify(body));
}


/**
 * Error-message locale (Wave 10, closing the Wave 7 limit that
 * server errors and formatting stayed Arabic in English mode).
 * Server messages are authored in English; Arabic is carried as
 * messageAr (specific when the domain provides one, otherwise a
 * per-code fallback below). Resolution: ?lang=ar|en wins, then
 * Accept-Language (first ar/en entry with q>0), then Arabic —
 * the merchant dashboard default is unchanged.
 */
export type ErrorLocale = "ar" | "en";
export function resolveErrorLocale(
  queryLang: unknown,
  acceptLanguage: unknown,
): ErrorLocale {
  if (queryLang === "en" || queryLang === "ar") return queryLang;
  if (typeof acceptLanguage === "string") {
    for (const part of acceptLanguage.split(",")) {
      const [tokenRaw, ...params] = part.split(";");
      const token = tokenRaw.trim().toLowerCase();
      let q = 1;
      for (const param of params) {
        const match = /^\s*q\s*=\s*([0-9.]+)\s*$/.exec(param);
        if (match) q = Number(match[1]);
      }
      if (!(q > 0)) continue;
      if (token === "en" || token.startsWith("en-")) return "en";
      if (token === "ar" || token.startsWith("ar-")) return "ar";
    }
  }
  return "ar";
}

const ERROR_MESSAGE_AR: Record<string, string> = {
  VALIDATION: "تحقق من البيانات المدخلة.",
  NOT_FOUND: "غير موجود.",
  FORBIDDEN: "ليست لديك صلاحية لهذا الإجراء.",
  TENANT_ISOLATION: "هذا العنصر يخص متجرًا آخر.",
  UNAUTHORIZED: "سجّل الدخول أولًا.",
  CONFLICT: "تعارض مع الحالة الحالية؛ حدّث الصفحة وحاول مجددًا.",
  RATE_LIMITED: "طلبات كثيرة؛ حاول بعد قليل.",
  PAYLOAD_TOO_LARGE: "الطلب أكبر من الحد المسموح.",
  UNSUPPORTED_MEDIA_TYPE: "نوع محتوى غير مدعوم.",
  METHOD_NOT_ALLOWED: "طريقة غير مسموحة.",
  INTERNAL: "حدث خطأ داخلي؛ حاول مجددًا.",
  NOT_READY: "الخادم غير جاهز بعد.",
  CSRF: "انتهت الجلسة؛ حدّث الصفحة وسجّل الدخول مجددًا.",
  ACCOUNT_DISABLED: "هذا الحساب معطّل؛ تواصل مع مدير المتجر.",
  MERCHANT_SUSPENDED: "حساب المتجر موقوف مؤقتًا؛ تواصل مع دعم المنصة.",
  PLAN_LIMIT_EXCEEDED: "تجاوزت حد باقتك الحالية.",
  SUBSCRIPTION_INACTIVE: "الاشتراك غير نشط.",
  EMAIL_NOT_VERIFIED: "أكّد بريدك الإلكتروني أولًا.",
  CONFIRMATION_CODE_LOCKED: "رمز التأكيد مقفل بعد محاولات فاشلة.",
  MAX_DELIVERY_ATTEMPTS: "بلغ الطلب حد محاولات التسليم؛ يلزم قرار مدير.",
  FINANCIAL_PERIOD_CLOSED: "الفترة المالية مغلقة.",
  INVOICE_PERIOD_OVERLAP: "تتداخل فترة الفاتورة مع فاتورة أخرى.",
  INVOICE_OVERPAYMENT: "الدفع يتجاوز رصيد الفاتورة.",
  DRIVER_CASH_LIMIT: "تجاوز المندوب حد النقد المسموح.",
  DRIVER_ZONE_MISMATCH: "المندوب لا يخدم منطقة هذا الطلب.",
  DRIVER_AT_CAPACITY: "المندوب عند حد سعته.",
  SYNC_CONFLICT: "تعارض مزامنة؛ راجعه من سلامة التشغيل.",
  DUPLICATE_SOURCE_KEY: "حركة نقد مكررة المصدر.",
  DUPLICATE_INBOX_EVENT: "حدث وارد مكرر.",
  DISTANCE_PROVIDER_NOT_CONFIGURED: "مزود المسافات غير مهيأ.",
  DISTANCE_PROVIDER_ERROR: "تعذّر الوصول لمزود المسافات.",
  URI_TOO_LONG: "رابط الطلب طويل جدًا.",
};

function sendError(
  res: any,
  status: number,
  code: string,
  message: string,
  extra: Record<string, unknown> = {},
): void {
  // `message` is the English server message by construction;
  // messageAr is the Arabic counterpart (specific or per-code).
  // Both are always present so either UI language can render
  // without another request; `locale` echoes the resolution.
  const locale: ErrorLocale = res.__locale === "en" ? "en" : "ar";
  const messageAr =
    typeof extra.messageAr === "string"
      ? extra.messageAr
      : (ERROR_MESSAGE_AR[code] ?? message);
  sendJson(res, status, {
    error: { code, message, messageEn: message, messageAr, locale, ...extra },
  });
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

/**
 * Raw body for signature-verified webhooks (G-31): exact bytes as
 * text, JSON content type, size-capped. Parsing happens in the
 * handler only after the signature verifies.
 */
async function readRawBody(req: any, maxBytes: number): Promise<string> {
  const contentType = String(req.headers["content-type"] ?? "")
    .split(";")[0]
    .trim()
    .toLowerCase();
  if (contentType !== "application/json") {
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
  return Buffer.concat(chunks).toString("utf8");
}

/** CSV download response (BOM so Excel renders Arabic correctly). */
function sendCsv(res: any, filename: string, csv: string): void {
  sendBody(res, 200, "text/csv; charset=utf-8", "\uFEFF" + csv, {
    "content-disposition": `attachment; filename="${filename}"`,
  });
}


/**
 * Streaming CSV download (Wave 10): rows are serialized in
 * bounded chunks (default 100 rows) and written with backpressure
 * (await drain), so the serialized document is never built whole
 * in memory and no Content-Length is set (chunked encoding).
 * Concatenated chunks are byte-identical to BOM + toCsv(header,
 * rows) — proven by equivalence tests. Honest bound: the source
 * rows are still materialized by the repository list call; what
 * is bounded here is serialization/write memory. No gzip on this
 * path (streaming and whole-body compression conflict); clients
 * still get correct CSV either way.
 */
export const CSV_STREAM_CHUNK_ROWS = 100;
export async function sendCsvStream(
  res: any,
  filename: string,
  header: readonly string[],
  rows: Iterable<readonly (string | number | boolean | null | undefined)[]>,
  chunkRows: number = CSV_STREAM_CHUNK_ROWS,
): Promise<void> {
  const bounded = Math.max(1, Math.min(1000, Math.floor(chunkRows) || 1));
  res.writeHead(200, {
    "content-type": "text/csv; charset=utf-8",
    "content-disposition": `attachment; filename="${filename}"`,
    "x-content-type-options": "nosniff",
  });
  const write = async (chunk: string): Promise<boolean> => {
    if (res.writableEnded || res.destroyed) return false;
    if (res.write(chunk)) return true;
    await new Promise<void>((resolve) => {
      const done = () => {
        res.off?.("drain", done);
        res.off?.("close", done);
        resolve();
      };
      res.once("drain", done);
      res.once("close", done);
    });
    return !(res.writableEnded || res.destroyed);
  };
  let buffer = "\uFEFF" + csvRow(header);
  let inChunk = 0;
  for (const row of rows) {
    buffer += csvRow(row);
    inChunk += 1;
    if (inChunk >= bounded) {
      if (!(await write(buffer))) return;
      buffer = "";
      inChunk = 0;
    }
  }
  if (buffer.length > 0) {
    if (!(await write(buffer))) return;
  }
  res.end();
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

/**
 * Order view over HTTP (G-15 least privilege): confirmation-code
 * fields never leave the server, and the tracking token — a
 * bearer credential for the public tracking page — is shown only
 * to the merchant manager (who shares/rotates the link). Staff,
 * drivers, and API keys read the order without it.
 */
function publicOrder(order: any, includeTrackingToken = false): any {
  const {
    confirmationCodeHash,
    confirmationCodeAttempts,
    confirmationCodeLockedAt,
    trackingToken,
    ...rest
  } = order;
  if (includeTrackingToken) {
    rest.trackingToken = trackingToken;
  }
  // Normalize Phase D coordinates for pre-Phase-D stored orders.
  rest.pickupLocation = rest.pickupLocation ?? null;
  rest.dropoffLocation = rest.dropoffLocation ?? null;
  rest.externalRef = rest.externalRef ?? null;
  rest.branchId = rest.branchId ?? null;
  rest.orderNumber = rest.orderNumber ?? null;
  rest.deliveryAttempts = rest.deliveryAttempts ?? 0;
  return rest;
}

/**
 * Response fields that carry a one-time secret (G-07). Stored
 * idempotency responses have these redacted at any depth, so a
 * replay can never re-disclose a secret and the database never
 * holds one in plaintext.
 */
const SECRET_RESPONSE_KEYS = new Set([
  "accessKey",
  "secret",
  "token",
  "csrfToken",
  "devToken",
  "trackingToken",
  "confirmationCode",
  "confirmationCodeHash",
  "password",
  "currentPassword",
  "newPassword",
  "keyHash",
  // Wave 3 MFA one-time secrets (G-32).
  "recoveryCodes",
  "otpauthUrl",
]);

function redactSecretsDeep(value: any): any {
  if (Array.isArray(value)) {
    return value.map(redactSecretsDeep);
  }
  if (value !== null && typeof value === "object") {
    const out: Record<string, any> = {};
    for (const [key, entry] of Object.entries(value)) {
      out[key] = SECRET_RESPONSE_KEYS.has(key)
        ? "[redacted]"
        : redactSecretsDeep(entry);
    }
    return out;
  }
  return value;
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
  bodyKind?: "json" | "text" | "raw";
  /**
   * The response carries a one-time secret (access key, API-key or
   * webhook secret, dev token, session token, tracking token).
   * Such responses are never stored for idempotent replay in
   * plaintext: the stored copy is redacted (G-07), so a replay
   * returns the same resource with the secret as "[redacted]" and
   * the caller reissues if they lost the original.
   */
  secretIssuing?: boolean;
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
  notificationProvider?:
    | NotificationProvider
    | "log"
    | "none"
    | "http"
    | "whatsapp";
  /** Fetch for the WhatsApp Cloud API (tests inject a mock). */
  whatsappFetch?: typeof fetch;
  /** Clock for the WhatsApp daily cap (tests). */
  whatsappNow?: () => Date;
  /** Embedded-map overrides (tests); default from config / off. */
  map?: Partial<MapConfig>;
  emailSender?: EmailSender | null;
  metricsEnabled?: boolean;
  metricsToken?: string | null;
  webhookSecretEncryptionKey?: string | null;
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
  /** User access-key lifetime (G-12); default 90 days / config. */
  accessKeyTtlDays?: number;
  accessKeyTtlMs?: number;
  /** Wave 3 MFA (G-32): TOTP secret encryption key + issuer label. */
  mfaSecretEncryptionKey?: string | null;
  mfaIssuer?: string;
  /** Wave 3 payments (G-31): generic provider + webhook secret. */
  paymentProvider?: string | null;
  paymentWebhookSecret?: string | null;
  /** Wave 3 tax (G-31): platform seller identity for snapshots. */
  sellerName?: string | null;
  sellerVatNumber?: string | null;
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
  const auth = new AuthStore(db, {
    mfaEncryptionKey:
      options.mfaSecretEncryptionKey ??
      config?.mfaSecretEncryptionKey ??
      null,
    sessionTtlMs: options.sessionTtlMs ?? config?.sessionTtlMs,
    accessKeyTtlMs:
      options.accessKeyTtlMs ??
      (options.accessKeyTtlDays !== undefined
        ? options.accessKeyTtlDays * 24 * 60 * 60 * 1000
        : config?.accessKeyTtlDays !== undefined
          ? config.accessKeyTtlDays * 24 * 60 * 60 * 1000
          : undefined),
  });
  const service = new LogisticsService(repo, {
    trialDays: options.trialDays ?? config?.trialDays,
    vatRateBps: options.vatRateBps ?? config?.vatRateBps,
    requireVerifiedEmailForOrders:
      options.requireEmailVerificationForOrders ??
      config?.requireEmailVerificationForOrders,
    sellerName: options.sellerName ?? config?.sellerName ?? null,
    sellerVatNumber:
      options.sellerVatNumber ?? config?.sellerVatNumber ?? null,
    paymentProvider:
      options.paymentProvider ?? config?.paymentProvider ?? null,
    analyticsCacheTtlMs:
      config?.analyticsCacheTtlSeconds !== undefined
        ? config.analyticsCacheTtlSeconds * 1000
        : undefined,
    // Wave 4 retention: expired reset/verification tokens live in
    // the auth store; the domain purge calls this hook (scoped).
    authTokenRetention: ({ dryRun, nowMs, userIds }) =>
      auth.purgeExpiredOneTimeTokens({ dryRun, nowMs, userIds }),
    ...(config?.distanceProviderUrl
      ? { distanceProvider: new HttpMatrixDistanceProvider({
          baseUrl: config.distanceProviderUrl,
          style: config.distanceProviderStyle,
          apiKey: config.distanceProviderApiKey ?? undefined,
        }) }
      : {}),
    ...(options.serviceOptions ?? {}),
  });
  const paymentProvider =
    options.paymentProvider ?? config?.paymentProvider ?? null;
  const paymentWebhookSecret =
    options.paymentWebhookSecret ?? config?.paymentWebhookSecret ?? null;
  const mfaIssuer = options.mfaIssuer ?? config?.mfaIssuer ?? "Logistics Platform";
  const signupEnabled =
    options.signupEnabled ?? config?.signupEnabled ?? true;
  const trustProxy =
    options.trustProxy ?? config?.trustProxy ?? process.env.TRUST_PROXY === "1";
  const devAuthTokens =
    options.devAuthTokens ?? config?.devAuthTokens ?? false;
  const isProduction = config?.nodeEnv === "production";
  const logger = options.logger ?? null;
  const rateLimiter = new RateLimiter({
    ...DEFAULT_RATE_LIMITS,
    ...(config ? {
      merchant: { limit: config.rateLimitPerMerchantPerMinute, windowMs: 60000 },
      user: { limit: config.rateLimitPerUserPerMinute, windowMs: 60000 },
      analytics: { limit: config.analyticsRateLimitPerMinute, windowMs: 60000 },
    } : {}),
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
  // G-07 migration: rows stored before redaction may hold plaintext
  // secrets (access keys, tracking tokens). Redact them in place
  // so no stored response contains a secret after upgrade.
  {
    const rows = db
      .prepare("SELECT actor_id, key, response FROM idempotency_keys")
      .all() as any[];
    const update = db.prepare(
      "UPDATE idempotency_keys SET response = ? WHERE actor_id = ? AND key = ?",
    );
    for (const row of rows) {
      try {
        const redacted = JSON.stringify(
          redactSecretsDeep(JSON.parse(row.response)),
        );
        if (redacted !== row.response) {
          update.run(redacted, row.actor_id, row.key);
        }
      } catch {
        // Unparseable stored response: drop it rather than keep a
        // possible secret; the mutation simply re-runs on replay.
        db.prepare(
          "DELETE FROM idempotency_keys WHERE actor_id = ? AND key = ?",
        ).run(row.actor_id, row.key);
      }
    }
  }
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
  // WhatsApp daily-cap counter + delivery-status records. The
  // recipient number is stored only as an HMAC hash (matching a
  // status callback needs the provider message id, not the
  // number); no message text, code, or secret is stored here.
  db.exec(`
    CREATE TABLE IF NOT EXISTS whatsapp_daily_usage (
      day TEXT PRIMARY KEY,
      count INTEGER NOT NULL DEFAULT 0,
      cap_alerted_at TEXT
    );
    CREATE TABLE IF NOT EXISTS whatsapp_deliveries (
      provider_message_id TEXT PRIMARY KEY,
      notification_id TEXT,
      merchant_id TEXT,
      order_id TEXT,
      recipient_phone_hash TEXT,
      template_name TEXT,
      status TEXT NOT NULL,
      error_code TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
  `);
  const whatsappStore: WhatsAppStore = {
    tryReserve(day, cap) {
      const row = db
        .prepare(
          `INSERT INTO whatsapp_daily_usage (day, count) VALUES (?, 1)
           ON CONFLICT(day) DO UPDATE SET count = count + 1
           WHERE whatsapp_daily_usage.count < ?
           RETURNING count`,
        )
        .get(day, cap) as any;
      return row !== undefined;
    },
    release(day) {
      db.prepare(
        "UPDATE whatsapp_daily_usage SET count = MAX(count - 1, 0) WHERE day = ?",
      ).run(day);
    },
    markCapAlerted(day) {
      const row = db
        .prepare(
          `INSERT INTO whatsapp_daily_usage (day, count, cap_alerted_at)
           VALUES (?, 0, ?)
           ON CONFLICT(day) DO UPDATE SET cap_alerted_at = excluded.cap_alerted_at
           WHERE whatsapp_daily_usage.cap_alerted_at IS NULL
           RETURNING day`,
        )
        .get(day, new Date().toISOString()) as any;
      return row !== undefined;
    },
    recordDelivery(delivery) {
      db.prepare(
        `INSERT INTO whatsapp_deliveries
           (provider_message_id, notification_id, merchant_id, order_id,
            recipient_phone_hash, template_name, status, error_code,
            created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, 'sent', NULL, ?, ?)
         ON CONFLICT(provider_message_id) DO NOTHING`,
      ).run(
        delivery.providerMessageId,
        delivery.notificationId,
        delivery.merchantId,
        delivery.orderId,
        createHmac("sha256", config?.whatsapp?.appSecret ?? "whatsapp")
          .update(delivery.recipientPhone)
          .digest("hex"),
        delivery.templateName,
        delivery.at,
        delivery.at,
      );
    },
    updateDeliveryStatus(providerMessageId, status, errorCode, at) {
      const result = db
        .prepare(
          `UPDATE whatsapp_deliveries
           SET status = ?, error_code = ?, updated_at = ?
           WHERE provider_message_id = ?`,
        )
        .run(status, errorCode, at, providerMessageId) as any;
      if (Number(result.changes) > 0) return true;
      // Unknown id (e.g. sent before this table existed): keep a
      // stub so the callback is not lost, without inventing a
      // notification/merchant link.
      db.prepare(
        `INSERT INTO whatsapp_deliveries
           (provider_message_id, status, error_code, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(provider_message_id) DO NOTHING`,
      ).run(providerMessageId, status, errorCode, at, at);
      return false;
    },
  };
  const whatsappConfig = config?.whatsapp ?? null;
  const notificationProvider: NotificationProvider | null =
    typeof providerOption === "object"
      ? providerOption
      : providerOption === "whatsapp"
        ? whatsappConfig
          ? new WhatsAppNotificationProvider({
              config: whatsappConfig,
              store: whatsappStore,
              fetchImpl: options.whatsappFetch,
              now: options.whatsappNow,
              logger,
            })
          : (() => {
              throw new Error(
                "NOTIFICATION_PROVIDER=whatsapp requires the WHATSAPP_* " +
                  "variables (see docs/NOTIFICATIONS.md)",
              );
            })()
        : createNotificationProvider({
            notificationProvider: providerOption,
            notificationHttpUrl: config?.notificationHttpUrl ?? null,
            notificationHttpToken: config?.notificationHttpToken ?? null,
            notificationHttpTimeoutMs: config?.notificationHttpTimeoutMs,
            notificationAllowHttp: config?.notificationAllowHttp ?? false,
            logger: logger ?? undefined,
          });
  const mapConfig: MapConfig = {
    ...MAP_OFF,
    ...(config?.map ?? {}),
    ...(options.map ?? {}),
  };
  const tileSource = tileCspSource(mapConfig.tileUrl);
  const emailSender: EmailSender | null =
    options.emailSender ?? (config?.smtp ? createEmailSender(config.smtp) : null);
  const metrics = createMetricsRegistry();
  const metricsEnabled = options.metricsEnabled ?? config?.metricsEnabled ?? true;
  const metricsToken = options.metricsToken ?? config?.metricsToken ?? null;
  const webhookSecretKey =
    options.webhookSecretEncryptionKey ??
    config?.webhookSecretEncryptionKey ??
    null;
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
    secretEncryptionKey: webhookSecretKey,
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
  // PWA icons are generated in code (see pwa-icons.ts), not read
  // from disk: binary assets do not survive the repository
  // snapshot push, so files under apps/web/public would 404 on
  // a fresh clone. Same URLs, same ETag/revalidation behavior.
  function generatedIconAsset(
    size: PwaIconSize,
  ): { body: Buffer; etag: string } {
    const body = pwaIcon(size);
    const etag =
      '"' + createHash("sha256").update(body).digest("hex").slice(0, 32) + '"';
    return { body, etag };
  }
  const staticAssets: Record<
    string,
    {
      asset: { body: string | Buffer; etag: string } | null;
      contentType: string;
      headers?: Record<string, string>;
    }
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
    "/i18n.js": {
      asset: loadAsset("i18n.js"),
      contentType: "text/javascript; charset=utf-8",
    },
    "/track.js": {
      asset: loadAsset("track.js"),
      contentType: "text/javascript; charset=utf-8",
    },
    "/map.js": {
      asset: loadAsset("map.js"),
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
    // Wave 10 driver PWA preparation (installable web app shell;
    // no native-app claim). The service worker must never be
    // served stale, hence no-cache + root scope allowance.
    "/manifest.webmanifest": {
      asset: loadAsset("manifest.webmanifest"),
      contentType: "application/manifest+json; charset=utf-8",
    },
    "/service-worker.js": {
      asset: loadAsset("service-worker.js"),
      contentType: "text/javascript; charset=utf-8",
      headers: {
        "service-worker-allowed": "/",
        "cache-control": "no-cache",
      },
    },
    "/driver-icon-192.png": {
      asset: generatedIconAsset(192),
      contentType: "image/png",
    },
    "/driver-icon-512.png": {
      asset: generatedIconAsset(512),
      contentType: "image/png",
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
      active: user.active !== false,
      driverId: driver?.id ?? null,
      merchantName: merchant?.name ?? null,
    };
  }

  /** Only the merchant manager sees an order's tracking token (G-15). */
  async function viewerSeesTrackingToken(
    actorId: string | null,
    apiKey: any,
  ): Promise<boolean> {
    if (apiKey || !actorId) return false;
    const actor = await repo.getUser(actorId);
    return actor?.role === "merchant_manager";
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
  async function sendAuthEmail(user: any, purpose: string, token: string): Promise<void> {
    if (!emailSender || !user?.email) return;
    const base = (options.publicBaseUrl ?? config?.publicBaseUrl ?? "").replace(/\/+$/, "");
    const isReset = purpose === "password_reset";
    try {
      await emailSender.send({
        to: user.email,
        subject: isReset ? "استعادة كلمة المرور" : "تأكيد البريد الإلكتروني",
        text: `${isReset ? "لاستعادة كلمة المرور" : "لتأكيد بريدك"} استخدم الرمز التالي:\n${token}\n${base ? `أو افتح: ${base}/?authToken=${encodeURIComponent(token)}&purpose=${purpose}` : ""}\nإن لم تطلب هذا فتجاهل الرسالة.`,
      });
    } catch {
      logger?.(JSON.stringify({ ts: new Date().toISOString(), kind: "auth_email_failed", purpose }));
    }
  }
  function issueVerification(userId: string): Record<string, unknown> {
    const token = auth.createOneTimeToken(
      userId,
      "email_verification",
      VERIFY_TOKEN_TTL_MS,
    );
    void repo.getUser(userId).then((u) => sendAuthEmail(u, "email_verification", token));
    return devAuthTokens ? { devToken: token } : {};
  }

  /**
   * Validates and stores an uploaded proof photo (base64). Strict:
   * declared type must match the magic bytes, decoded size capped,
   * EXIF/metadata stripped before storage (G-09 — a driver's photo
   * must not leak GPS/device data), file named by the stripped
   * content hash so the stored reference reveals nothing and
   * identical photos deduplicate. Returns the photoRef, the only
   * shape the domain accepts as photo proof.
   */
  function storeProofPhoto(proof: any): string {
    const types: Record<string, { ext: string }> = {
      "image/jpeg": { ext: "jpg" },
      "image/png": { ext: "png" },
      "image/webp": { ext: "webp" },
    };
    const contentType = String(proof?.photoContentType ?? "");
    const spec = types[contentType];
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
    let stripped: Buffer;
    try {
      stripped = stripProofPhotoMetadata(
        bytes,
        contentType as ProofPhotoContentType,
      );
    } catch (error) {
      if (error instanceof ProofPhotoError) {
        throw new HttpError(400, "VALIDATION", error.message);
      }
      throw error;
    }
    const hash = createHash("sha256").update(stripped).digest("hex");
    const filename = `${hash}.${spec.ext}`;
    try {
      writeFileSync(join(proofsDir, filename), stripped, { flag: "wx" });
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
      secretIssuing: true,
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
            accessKeyExpiresAt: auth.accessKeyInfo(admin.id)?.expiresAt ?? null,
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
      bodyFields: ["accessKey", "userId", "email", "password", "totpCode", "recoveryCode"],
      auth: false,
      secretIssuing: true,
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
        // Disabled users cannot log in by password or access key
        // (G-11). Checked only after the credential verified, so
        // the response does not enumerate accounts.
        const loginUser = await repo.getUser(userId);
        if (!loginUser || loginUser.active === false) {
          throw new HttpError(
            403,
            "ACCOUNT_DISABLED",
            "This account is disabled; contact your merchant manager",
            "هذا الحساب معطّل؛ تواصل مع مدير المتجر.",
          );
        }
        // Suspended merchant (D-066): members may still log in to
        // complete in-flight orders and read/export during grace;
        // the domain layer refuses new orders and administration
        // with MERCHANT_SUSPENDED. No blanket login block here.
        // Wave 3 MFA (G-32): when enabled, the second factor is
        // required on every login path (password and access key).
        if (auth.mfaStatus(userId).enabled) {
          const code = body.totpCode ?? body.recoveryCode;
          if (code === undefined || code === null || code === "") {
            throw new HttpError(
              401,
              "MFA_REQUIRED",
              "MFA code required",
              "يلزم رمز التحقق بخطوتين.",
            );
          }
          if (!auth.verifyMfa(userId, code)) {
            throw new HttpError(
              401,
              "MFA_INVALID",
              "Invalid MFA code",
              "رمز التحقق غير صحيح.",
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
        // Changing the password revokes every other session and
        // the access key (G-12): a leaked key must not survive a
        // password change. Reissue from the account page if needed.
        auth.revokeAllSessions(actorId, token);
        auth.revokeAccessKey(actorId);
        return { body: { ok: true } };
      },
    },
    {
      method: "POST",
      pattern: /^\/auth\/password-reset\/request$/,
      bodyFields: ["email"],
      rateLimit: "passwordReset",
      auth: false,
      secretIssuing: true,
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
          await sendAuthEmail(user, "password_reset", token);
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
        // Reset revokes all sessions and the access key (G-12).
        auth.revokeAllSessions(userId);
        auth.revokeAccessKey(userId);
        auth.clearLoginLockout(userId);
        return { body: { ok: true } };
      },
    },
    {
      method: "POST",
      pattern: /^\/auth\/email-verification\/request$/,
      bodyFields: [],
      rateLimit: "passwordReset",
      auth: true,
      secretIssuing: true,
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
      // Own access-key metadata (G-12): existence + expiry, never
      // the key itself.
      method: "GET",
      pattern: /^\/auth\/access-key$/,
      auth: true,
      handler: async ({ actorId }) => ({
        body: { accessKey: auth.accessKeyInfo(actorId) },
      }),
    },
    {
      // Self-revocation (G-12): kills the caller's access key
      // immediately; the current session is unaffected.
      method: "POST",
      pattern: /^\/auth\/access-key\/revoke$/,
      bodyFields: [],
      auth: true,
      handler: async ({ actorId }) => ({
        body: { ok: true, revoked: auth.revokeAccessKey(actorId) },
      }),
    },
    {
      // Self-reissue (G-12): replaces any existing key (the old
      // one stops working) and returns the new secret once.
      method: "POST",
      pattern: /^\/auth\/access-key\/reissue$/,
      bodyFields: [],
      auth: true,
      secretIssuing: true,
      handler: async ({ actorId }) => {
        const accessKey = auth.issueAccessKey(actorId);
        return {
          body: {
            accessKey,
            accessKeyExpiresAt:
              auth.accessKeyInfo(actorId)?.expiresAt ?? null,
          },
        };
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
      secretIssuing: true,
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
          body: {
            user,
            accessKey,
            accessKeyExpiresAt: auth.accessKeyInfo(user.id)?.expiresAt ?? null,
            ...issueVerification(user.id),
          },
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
      // Disable a member login (G-11): manager/platform-admin,
      // last-manager protected in the domain; live sessions are
      // revoked here so access ends immediately.
      method: "POST",
      pattern:
        /^\/merchants\/(?<merchantId>[^/]+)\/users\/(?<userId>[^/]+)\/disable$/,
      auth: true,
      bodyFields: ["reason"],
      handler: async ({ actorId, params, body }) => {
        const user = await service.disableUser(
          actorId,
          params.merchantId,
          params.userId,
          { reason: body.reason ?? null },
        );
        auth.revokeAllSessions(user.id);
        return { body: { user } };
      },
    },
    {
      method: "POST",
      pattern:
        /^\/merchants\/(?<merchantId>[^/]+)\/users\/(?<userId>[^/]+)\/enable$/,
      auth: true,
      bodyFields: [],
      handler: async ({ actorId, params }) => ({
        body: {
          user: await service.enableUser(
            actorId,
            params.merchantId,
            params.userId,
          ),
        },
      }),
    },
    {
      // Role change manager<->staff (G-11); demoting the last
      // active manager is rejected by the domain.
      method: "POST",
      pattern:
        /^\/merchants\/(?<merchantId>[^/]+)\/users\/(?<userId>[^/]+)\/role$/,
      auth: true,
      bodyFields: ["role"],
      handler: async ({ actorId, params, body }) => ({
        body: {
          user: await service.changeUserRole(
            actorId,
            params.merchantId,
            params.userId,
            body.role,
          ),
        },
      }),
    },
    {
      // Manager revokes a member's access key (G-12).
      method: "POST",
      pattern:
        /^\/merchants\/(?<merchantId>[^/]+)\/users\/(?<userId>[^/]+)\/access-key\/revoke$/,
      auth: true,
      bodyFields: [],
      handler: async ({ actorId, params }) => {
        const target = await service.authorizeMerchantUserAdministration(
          actorId,
          params.merchantId,
          params.userId,
        );
        return {
          body: { ok: true, revoked: auth.revokeAccessKey(target.id) },
        };
      },
    },
    {
      // Manager reissues a member's access key (G-12): the old key
      // stops working; the new secret is returned once for the
      // manager to hand over.
      method: "POST",
      pattern:
        /^\/merchants\/(?<merchantId>[^/]+)\/users\/(?<userId>[^/]+)\/access-key\/reissue$/,
      auth: true,
      bodyFields: [],
      secretIssuing: true,
      handler: async ({ actorId, params }) => {
        const target = await service.authorizeMerchantUserAdministration(
          actorId,
          params.merchantId,
          params.userId,
        );
        const accessKey = auth.issueAccessKey(target.id);
        return {
          body: {
            userId: target.id,
            accessKey,
            accessKeyExpiresAt:
              auth.accessKeyInfo(target.id)?.expiresAt ?? null,
          },
        };
      },
    },
    {
      method: "POST",
      pattern: /^\/merchants\/(?<merchantId>[^/]+)\/drivers$/,
      auth: true,
      secretIssuing: true,
      bodyFields: ["name", "email", "phone", "vehicle", "password", "maxActiveOrders", "zoneIds"],
      handler: async ({ actorId, params, body }) => {
        const driver = await service.createDriver(actorId, params.merchantId, {
          name: body.name,
          email: body.email,
          phone: body.phone,
          vehicle: body.vehicle ?? null,
          maxActiveOrders: body.maxActiveOrders ?? null,
          zoneIds: body.zoneIds ?? [],
        });
        await maybeSetPassword(driver.userId, body.password);
        const accessKey = auth.issueAccessKey(driver.userId);
        return {
          status: 201,
          body: {
            driver,
            accessKey,
            accessKeyExpiresAt:
              auth.accessKeyInfo(driver.userId)?.expiresAt ?? null,
            ...issueVerification(driver.userId),
          },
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
      // Embedded live map data (docs/MAPS.md): merchant manager
      // only, matching the driver-location privacy rule (staff
      // and drivers never read other drivers' locations). Only
      // drivers with sharing ON and a stored point get a marker;
      // everyone else is listed with location null so the UI can
      // say why there is no marker. Map config is public tile
      // settings (enabled=false when MAP_TILE_URL is unset).
      method: "GET",
      pattern: /^\/merchants\/(?<merchantId>[^/]+)\/map$/,
      auth: true,
      handler: async ({ actorId, params }) => {
        const drivers = await service.listDrivers(actorId, params.merchantId);
        const actor = await repo.getUser(actorId);
        if (actor?.role !== "merchant_manager") {
          throw new HttpError(
            403,
            "FORBIDDEN",
            "Only the merchant manager can read the driver map",
          );
        }
        const nowMs = Date.now();
        return {
          body: {
            map: publicMapConfig(mapConfig),
            drivers: await Promise.all(
              drivers.map(async (driver) => {
                const location =
                  driver.locationSharing === true
                    ? await repo.getDriverLocation(driver.id)
                    : null;
                return {
                  id: driver.id,
                  name: driver.name,
                  locationSharing: driver.locationSharing === true,
                  location: location
                    ? { lat: location.lat, lng: location.lng, at: location.at }
                    : null,
                  ageSeconds: location
                    ? Math.max(
                        0,
                        Math.round((nowMs - Date.parse(location.at)) / 1000),
                      )
                    : null,
                };
              }),
            ),
          },
        };
      },
    },
    {
      // Activate/deactivate a driver profile (G-11). Deactivation
      // blocks assignment and field work immediately; the login
      // stays usable for read/acknowledge unless also disabled.
      method: "POST",
      pattern:
        /^\/merchants\/(?<merchantId>[^/]+)\/drivers\/(?<driverId>[^/]+)\/active$/,
      auth: true,
      bodyFields: ["active", "reason"],
      handler: async ({ actorId, params, body }) => ({
        body: {
          driver: await service.setDriverActive(
            actorId,
            params.merchantId,
            params.driverId,
            body.active,
            { reason: body.reason ?? null },
          ),
        },
      }),
    },
    {
      method: "POST",
      pattern: /^\/merchants\/(?<merchantId>[^/]+)\/orders$/,
      auth: true,
      apiKeyScope: "orders:write",
      bodyFields: ["externalRef", "customerName", "customerPhone", "pickupAddress", "dropoffAddress", "pickupLocation", "dropoffLocation", "items", "weightGrams", "parcel", "addressNote", "deliveryInstructions", "codAmountMinor", "zoneId", "branchId", "customerAddressId", "deliveryWindowStart", "deliveryWindowEnd", "priority", "slaDueAt"],
      handler: async ({ actorId, apiKey, params, body }) => {
        rejectUnknownKeys(body.items, ["description", "quantity", "unitAmountMinor"], "items");
        rejectUnknownKeys(body.parcel, ["lengthCm", "widthCm", "heightCm", "declaredValueMinor", "fragile"], "parcel");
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
          parcel: body.parcel ?? null,
          addressNote: body.addressNote ?? null,
          deliveryInstructions: body.deliveryInstructions ?? null,
          // Undefined (not 0) when omitted so priced items can
          // define the COD total in the domain (Wave 7).
          codAmountMinor: body.codAmountMinor,
          zoneId: body.zoneId ?? null,
          branchId: body.branchId ?? null,
          deliveryWindowStart: body.deliveryWindowStart ?? null,
          deliveryWindowEnd: body.deliveryWindowEnd ?? null,
          priority: body.priority ?? "normal",
          slaDueAt: body.slaDueAt ?? null,
        };
        const order = apiKey
          ? await service.apiCreateOrder(apiKey, input)
          : await service.createOrder(actorId, params.merchantId, input);
        return {
          status: 201,
          body: {
            order: publicOrder(
              order,
              await viewerSeesTrackingToken(actorId, apiKey),
            ),
          },
        };
      },
    },
    {
      method: "GET",
      pattern: /^\/merchants\/(?<merchantId>[^/]+)\/orders$/,
      auth: true,
      apiKeyScope: "orders:read",
      handler: async ({ actorId, apiKey, params, query }) => {
        const includeToken = await viewerSeesTrackingToken(actorId, apiKey);
        if (!apiKey && (query.has("limit") || query.has("cursor"))) {
          const page = await service.listOrdersPage(actorId, params.merchantId, {
            limit: query.has("limit") ? Number(query.get("limit")) : undefined,
            cursor: query.get("cursor") ?? undefined,
            status: (query.get("status") as any) ?? undefined,
            driverId: query.get("driverId") ?? undefined,
            zoneId: query.get("zoneId") ?? undefined,
            branchId: query.get("branchId") ?? undefined,
          });
          return { body: { orders: page.items.map((o) => publicOrder(o, includeToken)), nextCursor: page.nextCursor, total: page.total } };
        }
        const branchId = query.get("branchId") ?? undefined;
        const orders = apiKey
          ? (await service.apiListOrders(apiKey)).filter(
              (order: any) =>
                branchId === undefined ||
                (order.branchId ?? null) === branchId,
            )
          : await service.listOrders(actorId, params.merchantId, {
              branchId,
            });
        return {
          body: { orders: orders.map((o) => publicOrder(o, includeToken)) },
        };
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
        return {
          body: {
            order: publicOrder(
              order,
              await viewerSeesTrackingToken(actorId, apiKey),
            ),
          },
        };
      },
    },
    {
      // Stuck-order escalation list (G-10); before /orders/:orderId
      // so "stuck" is not read as an order id.
      method: "GET",
      pattern: /^\/merchants\/(?<merchantId>[^/]+)\/orders\/stuck$/,
      auth: true,
      handler: async ({ actorId, params, query }) => {
        const raw = query.get("thresholdHours");
        const stuck = await service.listStuckOrders(
          actorId,
          params.merchantId,
          raw === null ? {} : { thresholdHours: Number(raw) },
        );
        const includeToken = await viewerSeesTrackingToken(actorId, null);
        return {
          body: {
            stuckOrders: stuck.map((entry) => ({
              order: publicOrder(entry.order, includeToken),
              statusSince: entry.statusSince,
              ageHours: entry.ageHours,
              deliveryAttempts: entry.deliveryAttempts,
              awaitingManagerDecision: entry.awaitingManagerDecision,
            })),
          },
        };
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
        if (apiKey) {
          return { body: { order: publicOrder(order, false) } };
        }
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
        const changes = await service.listOrderChanges(
          actorId,
          params.merchantId,
          params.orderId,
        );
        const geofenceArrivals = await service.listGeofenceArrivals(
          actorId,
          params.merchantId,
          params.orderId,
        );
        return {
          body: {
            order: publicOrder(
              order,
              await viewerSeesTrackingToken(actorId, null),
            ),
            events: events.map((e) => ({
              fromStatus: e.fromStatus,
              toStatus: e.toStatus,
              note: e.note,
              reasonCode: e.reasonCode ?? null,
              at: e.at,
            })),
            proofs: proofs.map((pr) => ({ type: pr.type, at: pr.at })),
            changes,
            geofenceArrivals,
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
        return { body: { order: publicOrder(order, true) } };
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
        return { body: { order: publicOrder(order, true) } };
      },
    },
    {
      method: "POST",
      pattern:
        /^\/merchants\/(?<merchantId>[^/]+)\/orders\/(?<orderId>[^/]+)\/status$/,
      auth: true,
      bodyFields: ["to", "note", "reasonCode", "expectedStatus", "clientActionId", "clientActionAt"],
      handler: async ({ actorId, params, body }) => {
        // Canonical reason codes are required at HTTP for outcome
        // transitions (G-10); the domain validates the same rule
        // for structured callers.
        if (["failed", "returned", "cancelled"].includes(body.to)) {
          const allowed =
            REASON_CODES_BY_STATUS[
              body.to as "failed" | "returned" | "cancelled"
            ];
          if (
            !isOrderReasonCode(body.reasonCode) ||
            !allowed.includes(body.reasonCode)
          ) {
            throw new HttpError(
              400,
              "VALIDATION",
              `reasonCode is required for ${body.to} and must be one of: ${allowed.join(", ")}`,
            );
          }
        }
        const order = await service.advanceOrderStatus(
          actorId,
          params.merchantId,
          params.orderId,
          body.to,
          { reasonCode: body.reasonCode, note: body.note ?? null },
          { expectedStatus: body.expectedStatus, clientActionId: body.clientActionId, clientActionAt: body.clientActionAt },
        );
        return {
          body: {
            order: publicOrder(
              order,
              await viewerSeesTrackingToken(actorId, null),
            ),
          },
        };
      },
    },
    {
      method: "POST",
      pattern:
        /^\/merchants\/(?<merchantId>[^/]+)\/orders\/(?<orderId>[^/]+)\/deliver$/,
      auth: true,
      rateLimit: "deliver",
      maxBodyBytes: MAX_DELIVER_BODY_BYTES,
      bodyFields: ["proof", "collectedMinor", "allowPartial", "note", "itemOutcomes", "expectedStatus", "clientActionId", "clientActionAt", "sourceKey"],
      handler: async ({ actorId, params, body }) => {
        rejectUnknownKeys(
          body.itemOutcomes,
          ["itemId", "deliveredQuantity"],
          "itemOutcomes",
        );
        rejectUnknownKeys(
          body.proof,
          ["type", "code", "photoRef", "photoBase64", "photoContentType"],
          "proof",
        );
        // Photo upload (Phase D): validate + store the file here,
        // the domain only ever sees the resulting reference.
        let proof = body.proof;
        if (proof?.type === "photo") {
          // Only an uploaded photo counts (G-09): a caller-supplied
          // photoRef is never accepted over HTTP, so a stored
          // reference cannot be replayed as proof for another order.
          if (proof.photoBase64 === undefined) {
            throw new HttpError(
              400,
              "VALIDATION",
              "Photo proof must be uploaded as photoBase64 with photoContentType",
            );
          }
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
            itemOutcomes: body.itemOutcomes,
            expectedStatus: body.expectedStatus,
            clientActionId: body.clientActionId,
            clientActionAt: body.clientActionAt,
            sourceKey: body.sourceKey,
          },
        );
        return {
          body: {
            order: publicOrder(result.order, false),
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
      bodyFields: ["reason", "reasonCode", "note", "conditionNote"],
      handler: async ({ actorId, params, body }) => {
        if (
          !isOrderReasonCode(body.reasonCode) ||
          !REASON_CODES_BY_STATUS.returned.includes(body.reasonCode)
        ) {
          throw new HttpError(
            400,
            "VALIDATION",
            `reasonCode is required for returned and must be one of: ${REASON_CODES_BY_STATUS.returned.join(", ")}`,
          );
        }
        const orderReturn = await service.markOrderReturned(
          actorId,
          params.merchantId,
          params.orderId,
          {
            reasonCode: body.reasonCode,
            // Legacy free-text "reason" is kept as the note.
            note: body.note ?? body.reason ?? null,
            conditionNote: body.conditionNote ?? null,
          },
        );
        return { status: 201, body: { return: orderReturn } };
      },
    },
    {
      // Edit an order before pickup (G-10); change-logged in domain.
      method: "POST",
      pattern:
        /^\/merchants\/(?<merchantId>[^/]+)\/orders\/(?<orderId>[^/]+)\/edit$/,
      auth: true,
      bodyFields: [
        "customerName", "customerPhone", "pickupAddress",
        "dropoffAddress", "pickupLocation", "dropoffLocation",
        "items", "parcel", "addressNote", "deliveryInstructions",
        "codAmountMinor", "branchId", "note",
      ],
      handler: async ({ actorId, params, body }) => {
        rejectUnknownKeys(body.items, ["description", "quantity", "unitAmountMinor"], "items");
        rejectUnknownKeys(body.parcel, ["lengthCm", "widthCm", "heightCm", "declaredValueMinor", "fragile"], "parcel");
        rejectUnknownKeys(body.pickupLocation, ["lat", "lng"], "pickupLocation");
        rejectUnknownKeys(body.dropoffLocation, ["lat", "lng"], "dropoffLocation");
        const order = await service.editOrder(
          actorId,
          params.merchantId,
          params.orderId,
          body,
        );
        return {
          body: {
            order: publicOrder(
              order,
              await viewerSeesTrackingToken(actorId, null),
            ),
          },
        };
      },
    },
    {
      method: "GET",
      pattern:
        /^\/merchants\/(?<merchantId>[^/]+)\/orders\/(?<orderId>[^/]+)\/changes$/,
      auth: true,
      handler: async ({ actorId, params }) => ({
        body: {
          changes: await service.listOrderChanges(
            actorId,
            params.merchantId,
            params.orderId,
          ),
        },
      }),
    },
    {
      // Manager approves one retry past the attempt cap (G-10).
      method: "POST",
      pattern:
        /^\/merchants\/(?<merchantId>[^/]+)\/orders\/(?<orderId>[^/]+)\/approve-retry$/,
      auth: true,
      bodyFields: ["note"],
      handler: async ({ actorId, params, body }) => {
        const order = await service.approveDeliveryRetry(
          actorId,
          params.merchantId,
          params.orderId,
          { note: body.note ?? null },
        );
        return { body: { order: publicOrder(order, true) } };
      },
    },
    {
      // Manager resets the confirmation code (G-08): fresh code to
      // the customer via outbox, attempts/lock cleared. The code
      // itself is never in this response.
      method: "POST",
      pattern:
        /^\/merchants\/(?<merchantId>[^/]+)\/orders\/(?<orderId>[^/]+)\/confirmation-code\/reset$/,
      auth: true,
      bodyFields: [],
      handler: async ({ actorId, params }) => {
        const order = await service.resetOrderConfirmationCode(
          actorId,
          params.merchantId,
          params.orderId,
        );
        return { body: { ok: true, order: publicOrder(order, true) } };
      },
    },
    {
      // Manager rotates the tracking token (G-08): old link 404s,
      // new token returned once and sent to the customer.
      method: "POST",
      pattern:
        /^\/merchants\/(?<merchantId>[^/]+)\/orders\/(?<orderId>[^/]+)\/tracking-token\/rotate$/,
      auth: true,
      bodyFields: [],
      secretIssuing: true,
      handler: async ({ actorId, params }) => {
        const { order, trackingToken } =
          await service.rotateOrderTrackingToken(
            actorId,
            params.merchantId,
            params.orderId,
          );
        return {
          body: { trackingToken, order: publicOrder(order, true) },
        };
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
      bodyFields: ["amountMinor", "note", "sourceKey"],
      handler: async ({ actorId, params, body }) => {
        const handover = await service.recordCodHandover(
          actorId,
          params.merchantId,
          params.driverId,
          { amountMinor: body.amountMinor, note: body.note ?? null, sourceKey: body.sourceKey },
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
      handler: async ({ actorId, params, query }) => ({
        body: {
          handovers: await service.listCodHandovers(
            actorId,
            params.merchantId,
            query.get("driverId") ?? undefined,
          ),
        },
      }),
    },
    {
      // Driver acknowledges a cash handover (G-04), own only.
      method: "POST",
      pattern:
        /^\/merchants\/(?<merchantId>[^/]+)\/handovers\/(?<handoverId>[^/]+)\/acknowledge$/,
      auth: true,
      bodyFields: [],
      handler: async ({ actorId, params }) => ({
        body: {
          handover: await service.acknowledgeCodHandover(
            actorId,
            params.merchantId,
            params.handoverId,
          ),
        },
      }),
    },
    {
      // Driver disputes a cash handover with a reason (G-04).
      method: "POST",
      pattern:
        /^\/merchants\/(?<merchantId>[^/]+)\/handovers\/(?<handoverId>[^/]+)\/dispute$/,
      auth: true,
      bodyFields: ["reason"],
      handler: async ({ actorId, params, body }) => ({
        body: {
          handover: await service.disputeCodHandover(
            actorId,
            params.merchantId,
            params.handoverId,
            { reason: body.reason },
          ),
        },
      }),
    },
    {
      // Manager resolves a handover dispute (G-04).
      method: "POST",
      pattern:
        /^\/merchants\/(?<merchantId>[^/]+)\/handovers\/(?<handoverId>[^/]+)\/resolve-dispute$/,
      auth: true,
      bodyFields: ["resolutionNote", "note"],
      handler: async ({ actorId, params, body }) => ({
        body: {
          handover: await service.resolveCodHandoverDispute(
            actorId,
            params.merchantId,
            params.handoverId,
            { resolutionNote: body.resolutionNote ?? body.note },
          ),
        },
      }),
    },
    {
      // Reverse (part of) a handover via the cash ledger (G-01).
      method: "POST",
      pattern:
        /^\/merchants\/(?<merchantId>[^/]+)\/handovers\/(?<handoverId>[^/]+)\/reverse$/,
      auth: true,
      bodyFields: ["amountMinor", "reason", "note"],
      handler: async ({ actorId, params, body }) => ({
        status: 201,
        body: {
          adjustment: await service.reverseCodHandover(
            actorId,
            params.merchantId,
            params.handoverId,
            {
              amountMinor: body.amountMinor,
              reason: body.reason,
              note: body.note ?? null,
              amountMinor: body.amountMinor,
            },
          ),
        },
      }),
    },
    {
      // Record a cash adjustment for a driver (G-01), manager only.
      method: "POST",
      pattern:
        /^\/merchants\/(?<merchantId>[^/]+)\/drivers\/(?<driverId>[^/]+)\/cash-adjustments$/,
      auth: true,
      bodyFields: [
        "kind", "amountMinor", "reason", "note",
        "handoverId", "collectionId", "sourceKey",
      ],
      handler: async ({ actorId, params, body }) => ({
        status: 201,
        body: {
          adjustment: await service.recordCashAdjustment(
            actorId,
            params.merchantId,
            params.driverId,
            {
              kind: body.kind,
              amountMinor: body.amountMinor,
              reason: body.reason,
              note: body.note ?? null,
              handoverId: body.handoverId ?? null,
              collectionId: body.collectionId ?? null,
              sourceKey: body.sourceKey,
            },
          ),
        },
      }),
    },
    {
      // Cash adjustment ledger (G-01): manager all, driver own.
      method: "GET",
      pattern: /^\/merchants\/(?<merchantId>[^/]+)\/cash-adjustments$/,
      auth: true,
      handler: async ({ actorId, params, query }) => ({
        body: {
          adjustments: await service.listCashAdjustments(
            actorId,
            params.merchantId,
            query.get("driverId") ?? undefined,
          ),
        },
      }),
    },
    {
      // Customer debts from partial COD (G-03).
      method: "GET",
      pattern: /^\/merchants\/(?<merchantId>[^/]+)\/customer-debts$/,
      auth: true,
      handler: async ({ actorId, params, query }) => ({
        body: {
          debts: await service.listCustomerDebts(actorId, params.merchantId, {
            onlyOutstanding: query.get("onlyOutstanding") !== "false",
          }),
        },
      }),
    },
    {
      method: "GET",
      pattern:
        /^\/merchants\/(?<merchantId>[^/]+)\/orders\/(?<orderId>[^/]+)\/customer-debt$/,
      auth: true,
      handler: async ({ actorId, params }) => ({
        body: {
          debt: await service.getCustomerDebt(
            actorId,
            params.merchantId,
            params.orderId,
          ),
        },
      }),
    },
    {
      // Later collection of a customer debt (G-03), manager records.
      method: "POST",
      pattern:
        /^\/merchants\/(?<merchantId>[^/]+)\/orders\/(?<orderId>[^/]+)\/debt-collections$/,
      auth: true,
      bodyFields: ["amountMinor", "collectedBy", "driverId", "note"],
      handler: async ({ actorId, params, body }) => ({
        status: 201,
        body: {
          collection: await service.recordDebtCollection(
            actorId,
            params.merchantId,
            params.orderId,
            {
              amountMinor: body.amountMinor,
              collectedBy: body.collectedBy,
              driverId: body.driverId ?? null,
              note: body.note ?? null,
            },
          ),
        },
      }),
    },
    {
      // Write off (part of) a customer debt (G-03), manager only.
      method: "POST",
      pattern:
        /^\/merchants\/(?<merchantId>[^/]+)\/orders\/(?<orderId>[^/]+)\/debt-write-off$/,
      auth: true,
      bodyFields: ["amountMinor", "reason"],
      handler: async ({ actorId, params, body }) => ({
        status: 201,
        body: {
          writeOff: await service.writeOffCustomerDebt(
            actorId,
            params.merchantId,
            params.orderId,
            { amountMinor: body.amountMinor, reason: body.reason },
          ),
        },
      }),
    },
    {
      // Notification outbox (G-15): manager only, payloads redacted
      // by the domain service.
      method: "GET",
      pattern: /^\/merchants\/(?<merchantId>[^/]+)\/notifications$/,
      auth: true,
      handler: async ({ actorId, params, query }) => ({
        body: {
          notifications: await service.listNotifications(
            actorId,
            params.merchantId,
            (query.get("status") ?? undefined) as any,
          ),
        },
      }),
    },
    {
      // Merchant audit log (manager only in the domain).
      method: "GET",
      pattern: /^\/merchants\/(?<merchantId>[^/]+)\/audit$/,
      auth: true,
      handler: async ({ actorId, params }) => ({
        body: { audit: await service.listAuditLog(actorId, params.merchantId) },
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
      bodyFields: ["conditionNote", "disposition", "dispositionNote"],
      handler: async ({ actorId, params, body }) => {
        const orderReturn = await service.confirmReturnReceipt(
          actorId,
          params.merchantId,
          params.returnId,
          {
            conditionNote: body.conditionNote ?? null,
            disposition: body.disposition,
            dispositionNote: body.dispositionNote ?? null,
          },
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
        // Default date is merchant-local today (G-14), resolved in
        // the domain from the merchant timezone — never UTC today.
        const date = query.get("date") ?? undefined;
        const branchId = query.get("branchId") ?? undefined;
        return {
          body: {
            report: apiKey
              ? await service.apiDailyReport(apiKey, date, branchId)
              : await service.dailyReport(actorId, params.merchantId, date, {
                  branchId,
                }),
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
          // Default: Monday of the merchant-local current week.
          const today = await service.merchantLocalToday(params.merchantId);
          const monday = new Date(`${today}T00:00:00.000Z`);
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
      // Order export (Phase E; Wave 10 streaming): manager only,
      // no tokens/hashes, chunked bounded serialization.
      method: "GET",
      pattern: /^\/merchants\/(?<merchantId>[^/]+)\/export\/orders\.csv$/,
      auth: true,
      handler: async ({ actorId, params, res }) => {
        const rows = await service.exportOrders(actorId, params.merchantId);
        await sendCsvStream(
          res,
          "orders.csv",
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
        );
        return { raw: true };
      },
    },
    {
      // COD settlement export (Phase E; Wave 10 streaming).
      method: "GET",
      pattern:
        /^\/merchants\/(?<merchantId>[^/]+)\/export\/settlements\.csv$/,
      auth: true,
      handler: async ({ actorId, params, res }) => {
        const rows = await service.exportSettlements(
          actorId,
          params.merchantId,
        );
        await sendCsvStream(
          res,
          "settlements.csv",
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
        const { driver, orders, returnPickups } =
          await service.listDriverToday(actorId);
        const location =
          driver.locationSharing === true
            ? await repo.getDriverLocation(driver.id)
            : null;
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
            returnPickups,
            orders: orders.map((order) => ({
              // Driver never needs the customer's tracking token.
              ...publicOrder(order, false),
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
      // Wave 9: retained location history (driver themself or
      // manager only; enforced in the domain service).
      method: "GET",
      pattern:
        /^\/merchants\/(?<merchantId>[^/]+)\/drivers\/(?<driverId>[^/]+)\/location-history$/,
      auth: true,
      handler: async ({ actorId, params, query }) => {
        const rawLimit = query.get("limit");
        return {
          body: {
            history: await service.getDriverLocationHistory(
              actorId,
              params.merchantId,
              params.driverId,
              rawLimit === null ? {} : { limit: Number(rawLimit) },
            ),
          },
        };
      },
    },
    {
      // Wave 9 (pattern 3): event-sourced timeline verification,
      // manager only, never mutates.
      method: "GET",
      pattern:
        /^\/merchants\/(?<merchantId>[^/]+)\/orders\/(?<orderId>[^/]+)\/timeline\/verify$/,
      auth: true,
      handler: async ({ actorId, params }) => ({
        body: {
          verification: await service.verifyOrderTimeline(
            actorId,
            params.merchantId,
            params.orderId,
          ),
        },
      }),
    },
    {
      // Wave 9: idempotent consumer inbox (manager only; no
      // payloads/secrets/PII in the view).
      method: "GET",
      pattern: /^\/merchants\/(?<merchantId>[^/]+)\/consumer-inbox$/,
      auth: true,
      handler: async ({ actorId, params, query }) => {
        const rawLimit = query.get("limit");
        return {
          body: {
            entries: await service.listConsumerInbox(
              actorId,
              params.merchantId,
              {
                ...(rawLimit === null ? {} : { limit: Number(rawLimit) }),
                ...(query.get("status")
                  ? { status: query.get("status") }
                  : {}),
              },
            ),
          },
        };
      },
    },
    {
      // Wave 10: record a non-payment inbound event through the
      // idempotent consumer inbox (manager only; payload hashed,
      // never stored; payment types refused — signed webhook only).
      method: "POST",
      pattern: /^\/merchants\/(?<merchantId>[^/]+)\/consumer-inbox\/events$/,
      auth: true,
      bodyFields: ["provider", "eventId", "eventType", "payload"],
      handler: async ({ actorId, params, body }) => {
        const result = await service.recordConsumerInboxEvent(
          actorId,
          params.merchantId,
          body,
        );
        return {
          status: result.duplicate ? 200 : 201,
          body: { entry: result.entry, duplicate: result.duplicate },
        };
      },
    },
    {
      // Wave 10: merchant analytics (manager only, read-only):
      // cohorts/retention, duration percentiles, zone heat counts,
      // driver scorecard with transparent proposal formula.
      method: "GET",
      pattern: /^\/merchants\/(?<merchantId>[^/]+)\/analytics$/,
      auth: true,
      rateLimit: "analytics",
      handler: async ({ actorId, params, query }) => ({
        body: {
          analytics: await service.merchantAnalytics(
            actorId,
            params.merchantId,
            {
              from: query.get("from") ?? undefined,
              to: query.get("to") ?? undefined,
            },
          ),
        },
      }),
    },
    {
      // Wave 10: column-mapping import wizard — preview/dry-run
      // (never writes) and commit (all-or-nothing import path).
      method: "POST",
      pattern: /^\/merchants\/(?<merchantId>[^/]+)\/orders\/import\/preview$/,
      auth: true,
      bodyFields: ["csvText", "mapping", "defaults", "codAmountUnit", "weightUnit", "batchKey", "previewToken"],
      maxBodyBytes: MAX_IMPORT_BODY_BYTES,
      handler: async ({ actorId, params, body }) => ({
        body: {
          preview: await service.previewMappedOrderImport(
            actorId,
            params.merchantId,
            body,
          ),
        },
      }),
    },
    {
      method: "POST",
      pattern: /^\/merchants\/(?<merchantId>[^/]+)\/orders\/import\/commit$/,
      auth: true,
      bodyFields: ["csvText", "mapping", "defaults", "codAmountUnit", "weightUnit", "batchKey", "previewToken"],
      maxBodyBytes: MAX_IMPORT_BODY_BYTES,
      handler: async ({ actorId, params, body }) => {
        try {
          const result = await service.commitMappedOrderImport(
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
      // Wave 9: distance-provider status (manager/staff; never a
      // URL, credential, or API key).
      method: "GET",
      pattern: /^\/merchants\/(?<merchantId>[^/]+)\/distance-provider$/,
      auth: true,
      handler: async ({ actorId, params }) => ({
        body: await service.getDistanceProviderStatus(
          actorId,
          params.merchantId,
        ),
      }),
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
      secretIssuing: true,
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
      bodyFields: ["name", "phone", "city", "logoUrl", "legalName", "vatNumber", "commercialRegistrationNumber", "notificationPreferences", "timezone", "geofenceRadiusMeters"],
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
            legalName: body.legalName,
            vatNumber: body.vatNumber,
            commercialRegistrationNumber: body.commercialRegistrationNumber,
            notificationPreferences: body.notificationPreferences,
            timezone: body.timezone,
            geofenceRadiusMeters: body.geofenceRadiusMeters,
          },
        );
        return { body: { merchant } };
      },
    },
    {
      // Wave 6: onboarding wizard progress (manager only, resumable
      // server-side; settings has no free-form store for it).
      method: "GET",
      pattern: /^\/merchants\/(?<merchantId>[^/]+)\/onboarding$/,
      auth: true,
      handler: async ({ actorId, params }) => ({
        body: {
          onboarding: await service.getOnboardingProgress(
            actorId,
            params.merchantId,
          ),
        },
      }),
    },
    {
      method: "POST",
      pattern: /^\/merchants\/(?<merchantId>[^/]+)\/onboarding$/,
      auth: true,
      bodyFields: ["steps", "currentStep", "completed", "dismissed", "reset"],
      handler: async ({ actorId, params, body }) => {
        rejectUnknownKeys(
          body.steps,
          ["branch", "zone", "driver", "pricing"],
          "steps",
        );
        return {
          body: {
            onboarding: await service.updateOnboardingProgress(
              actorId,
              params.merchantId,
              {
                steps: body.steps,
                currentStep: body.currentStep,
                completed: body.completed,
                dismissed: body.dismissed,
                reset: body.reset,
              },
            ),
          },
        };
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
        sendBody(res, 200, "text/html; charset=utf-8", page);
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
      secretIssuing: true,
      bodyFields: ["name", "scopes", "expiresInDays"],
      handler: async ({ actorId, params, body }) => {
        const { apiKey, secret } = await service.createApiKey(
          actorId,
          params.merchantId,
          { name: body.name, scopes: body.scopes, expiresInDays: body.expiresInDays ?? null },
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
      secretIssuing: true,
      bodyFields: ["url", "events"],
      handler: async ({ actorId, params, body }) => {
        await assertWebhookUrl(body.url);
        const { webhook, secret } = await service.createWebhookEndpoint(
          actorId,
          params.merchantId,
          { url: body.url, events: body.events },
          { allowHttp: webhookAllowHttp },
        );
        if (webhookSecretKey) {
          await service.replaceWebhookSecret(actorId, params.merchantId, webhook.id, encryptWebhookSecret(secret, webhookSecretKey, webhook.id));
        }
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
      // Wave 8 observability (manager only, tenant isolated):
      // newest-first delivery log without payloads, optional
      // ?status=pending|delivered|failed and ?endpointId= filters,
      // limit capped at 200, plus summary over the filtered set.
      method: "GET",
      pattern:
        /^\/merchants\/(?<merchantId>[^/]+)\/webhook-deliveries$/,
      auth: true,
      handler: async ({ actorId, params, query }) => {
        const rawLimit = query.get("limit");
        const parsedLimit = rawLimit === null ? 50 : Number(rawLimit);
        if (!Number.isInteger(parsedLimit) || parsedLimit < 1) {
          throw new HttpError(
            400,
            "VALIDATION",
            "limit must be a positive integer (capped at 200)",
          );
        }
        const rawStatus = query.get("status");
        if (
          rawStatus !== null &&
          rawStatus !== "pending" &&
          rawStatus !== "delivered" &&
          rawStatus !== "failed"
        ) {
          throw new HttpError(
            400,
            "VALIDATION",
            "status must be one of pending, delivered, failed",
          );
        }
        const endpointId = query.get("endpointId");
        return {
          body: await listWebhookDeliveryObservability(
            { service, repo },
            actorId,
            params.merchantId,
            {
              status: rawStatus ?? undefined,
              endpointId: endpointId ?? undefined,
              limit: Math.min(parsedLimit, 200),
            },
          ),
        };
      },
    },
    {
      // Wave 8 manual replay (manager only): a NEW delivery copying
      // the original's endpoint/event/payload (original preserved,
      // replay audited), sent immediately through the existing
      // SSRF-checked dispatcher like the test ping. Disabled or
      // deleted endpoints reject 409. The generic Idempotency-Key
      // middleware covers this POST /merchants/... route, so a
      // duplicate request with the same key returns the stored
      // response without creating or sending a second replay.
      method: "POST",
      pattern:
        /^\/merchants\/(?<merchantId>[^/]+)\/webhook-deliveries\/(?<deliveryId>[^/]+)\/replay$/,
      auth: true,
      bodyFields: [],
      handler: async ({ actorId, params }) => {
        let replay;
        try {
          replay = await replayWebhookDelivery(
            { service, repo },
            actorId,
            params.merchantId,
            params.deliveryId,
          );
        } catch (error) {
          if (error instanceof WebhookReplayError) {
            throw new HttpError(error.status, error.code, error.message);
          }
          throw error;
        }
        await webhookWorker.drainOnce();
        const delivery =
          (await webhookDeliveryViewById(
            repo,
            params.merchantId,
            replay.id,
          )) ?? webhookDeliveryView(replay);
        return { status: 202, body: { delivery } };
      },
    },
    {
      // Wave 8 (pattern 12): offline sync conflicts, merchant-visible.
      method: "GET",
      pattern: /^\/merchants\/(?<merchantId>[^/]+)\/sync-conflicts$/,
      auth: true,
      handler: async ({ actorId, params, query }) => {
        const status = query.get("status") ?? undefined;
        if (status !== undefined && status !== "open" && status !== "resolved")
          throw new HttpError(400, "VALIDATION", "status must be open or resolved");
        return { body: { conflicts: await service.listSyncConflicts(actorId, params.merchantId, { status }) } };
      },
    },
    {
      method: "POST",
      pattern: /^\/merchants\/(?<merchantId>[^/]+)\/sync-conflicts\/(?<conflictId>[^/]+)\/resolve$/,
      auth: true,
      bodyFields: ["resolution", "note"],
      handler: async ({ actorId, params, body }) => ({
        body: { conflict: await service.resolveSyncConflict(actorId, params.merchantId, params.conflictId, { resolution: body.resolution, note: body.note ?? null }) },
      }),
    },
    {
      // Wave 8 (patterns 9/11): derived-balance verification.
      method: "GET",
      pattern: /^\/merchants\/(?<merchantId>[^/]+)\/money-ledger\/verify$/,
      auth: true,
      handler: async ({ actorId, params }) => ({
        body: { verification: await service.verifyMoneyLedger(actorId, params.merchantId) },
      }),
    },
    {
      // Wave 8 (pattern 5): usage events ledger + recompute.
      method: "GET",
      pattern: /^\/merchants\/(?<merchantId>[^/]+)\/usage-events$/,
      auth: true,
      handler: async ({ actorId, params, query }) => ({
        body: { events: await service.getUsageEvents(actorId, params.merchantId, {
          from: query.get("from") ?? undefined, to: query.get("to") ?? undefined,
          resource: query.get("resource") ?? undefined, type: query.get("type") ?? undefined,
        }) },
      }),
    },
    {
      method: "GET",
      pattern: /^\/merchants\/(?<merchantId>[^/]+)\/usage\/recompute$/,
      auth: true,
      handler: async ({ actorId, params, query }) => ({
        body: { usage: await service.recomputeUsage(actorId, params.merchantId, {
          periodStart: query.get("periodStart") ?? undefined,
          periodEnd: query.get("periodEnd") ?? undefined,
        }) },
      }),
    },
    {
      method: "POST",
      pattern: /^\/merchants\/(?<merchantId>[^/]+)\/usage-events\/backfill$/,
      auth: true,
      bodyFields: [],
      handler: async ({ actorId, params }) => ({
        body: await service.backfillUsageEvents(actorId, params.merchantId),
      }),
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
      bodyFields: ["method", "reference", "note", "amountMinor"],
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
    // ---- Wave 2 routes -------------------------------------------------
    { method: "GET", pattern: /^\/metrics$/, auth: false, handler: async ({ req, res }) => {
        if (!metricsEnabled) throw new HttpError(404, "NOT_FOUND", "Metrics disabled");
        if (metricsToken) {
          const header = String(req.headers.authorization ?? "");
          if (header !== `Bearer ${metricsToken}`) throw new HttpError(401, "UNAUTHORIZED", "Metrics token required");
        }
        const body = metrics.render();
        sendBody(res, 200, "text/plain; version=0.0.4; charset=utf-8", body);
        return { raw: true };
      } },
    { method: "POST", pattern: /^\/merchants\/(?<merchantId>[^/]+)\/zones$/, auth: true, bodyFields: ["name","description"], handler: async ({actorId,params,body}) => ({ status: 201, body: { zone: await service.createZone(actorId, params.merchantId, body) } }) },
    { method: "GET", pattern: /^\/merchants\/(?<merchantId>[^/]+)\/zones$/, auth: true, handler: async ({actorId,params,query}) => query.has("limit")||query.has("cursor") ? { body: await service.listZonesPage(actorId, params.merchantId, { limit: query.has("limit")?Number(query.get("limit")):undefined, cursor: query.get("cursor") ?? undefined }) } : { body: { zones: await service.listZones(actorId, params.merchantId) } } },
    { method: "POST", pattern: /^\/merchants\/(?<merchantId>[^/]+)\/zones\/(?<zoneId>[^/]+)$/, auth: true, bodyFields: ["name","description","active"], handler: async ({actorId,params,body}) => ({ body: { zone: await service.updateZone(actorId, params.merchantId, params.zoneId, body) } }) },
    { method: "DELETE", pattern: /^\/merchants\/(?<merchantId>[^/]+)\/zones\/(?<zoneId>[^/]+)$/, auth: true, handler: async ({actorId,params}) => { await service.deleteZone(actorId, params.merchantId, params.zoneId); return { body: { ok: true } }; } },
    { method: "POST", pattern: /^\/merchants\/(?<merchantId>[^/]+)\/drivers\/(?<driverId>[^/]+)\/capacity$/, auth: true, bodyFields: ["maxActiveOrders","zoneIds","codCashLimitMinor"], handler: async ({actorId,params,body}) => ({ body: { driver: await service.updateDriverCapacity(actorId, params.merchantId, params.driverId, body) } }) },
    { method: "POST", pattern: /^\/merchants\/(?<merchantId>[^/]+)\/orders\/bulk-assign$/, auth: true, bodyFields: ["assignments","reassign"], handler: async ({actorId,params,body}) => ({ body: { results: await service.bulkAssignOrders(actorId, params.merchantId, body.assignments, { reassign: body.reassign === true }) } }) },
    { method: "POST", pattern: /^\/merchants\/(?<merchantId>[^/]+)\/orders\/(?<orderId>[^/]+)\/reassign$/, auth: true, bodyFields: ["driverId"], handler: async ({actorId,params,body}) => ({ body: { order: publicOrder(await service.reassignOrder(actorId, params.merchantId, params.orderId, body.driverId), true) } }) },
    { method: "POST", pattern: /^\/merchants\/(?<merchantId>[^/]+)\/api-keys\/(?<keyId>[^/]+)\/rotate$/, auth: true, secretIssuing: true, bodyFields: [], handler: async ({actorId,params}) => ({ body: await service.rotateApiKey(actorId, params.merchantId, params.keyId) }) },
    { method: "POST", pattern: /^\/merchants\/(?<merchantId>[^/]+)\/webhooks\/(?<webhookId>[^/]+)\/rotate-secret$/, auth: true, secretIssuing: true, bodyFields: [], handler: async ({actorId,params}) => {
        const { secret, storedSecret } = rotateWebhookSecret(webhookSecretKey, params.webhookId);
        const webhook = await service.replaceWebhookSecret(actorId, params.merchantId, params.webhookId, storedSecret);
        return { body: { webhook, secret } };
      } },
    { method: "GET", pattern: /^\/merchants\/(?<merchantId>[^/]+)\/audit\/verify$/, auth: true, handler: async ({actorId,params}) => ({ body: { verification: await service.verifyAuditChain(actorId, params.merchantId), orderEventVerification: await service.verifyOrderEventChain(actorId, params.merchantId) } }) },
    { method: "GET", pattern: /^\/merchants\/(?<merchantId>[^/]+)\/audit\/export$/, auth: true, handler: async ({actorId,params}) => ({ body: await service.exportAuditLog(actorId, params.merchantId) }) },
    { method: "GET", pattern: /^\/admin\/audit\/verify$/, auth: true, handler: async ({actorId}) => ({ body: { verification: await service.verifyAuditChain(actorId) } }) },
    { method: "GET", pattern: /^\/admin\/audit\/export$/, auth: true, handler: async ({actorId}) => ({ body: await service.exportAuditLog(actorId) }) },
    { method: "POST", pattern: /^\/admin\/invoices\/(?<invoiceId>[^/]+)\/credit-notes$/, auth: true, bodyFields: ["amountMinor","reason"], handler: async ({actorId,params,body}) => ({ status: 201, body: await service.applyCreditNote(actorId, params.invoiceId, body) }) },
    { method: "GET", pattern: /^\/merchants\/(?<merchantId>[^/]+)\/credit-notes$/, auth: true, handler: async ({actorId,params}) => ({ body: { creditNotes: await service.listCreditNotes(actorId, params.merchantId) } }) },
    { method: "POST", pattern: /^\/admin\/invoices\/dunning-sweep$/, auth: true, bodyFields: ["reminderIntervalDays"], handler: async ({actorId,body}) => ({ body: await service.sweepInvoiceDunning(actorId, { reminderIntervalDays: body.reminderIntervalDays }) }) },
    { method: "POST", pattern: /^\/merchants\/(?<merchantId>[^/]+)\/data-requests$/, auth: true, bodyFields: ["type","subjectRef","description"], handler: async ({actorId,params,body}) => ({ status: 201, body: { dataRequest: await service.createDataRequest(actorId, params.merchantId, body) } }) },
    { method: "GET", pattern: /^\/merchants\/(?<merchantId>[^/]+)\/data-requests$/, auth: true, handler: async ({actorId,params}) => ({ body: { dataRequests: await service.listDataRequests(actorId, params.merchantId) } }) },
    { method: "POST", pattern: /^\/merchants\/(?<merchantId>[^/]+)\/data-requests\/(?<requestId>[^/]+)\/status$/, auth: true, bodyFields: ["status","note"], handler: async ({actorId,params,body}) => ({ body: await service.updateDataRequestStatus(actorId, params.merchantId, params.requestId, body) }) },
    { method: "GET", pattern: /^\/merchants\/(?<merchantId>[^/]+)\/data-export$/, auth: true, handler: async ({actorId,params}) => ({ body: await service.exportMerchantData(actorId, params.merchantId) }) },
    { method: "POST", pattern: /^\/merchants\/(?<merchantId>[^/]+)\/retention-purge$/, auth: true, bodyFields: ["dryRun","notificationDays","driverLocationDays","webhookDeliveryDays"], handler: async ({actorId,params,body}) => ({ body: await service.runRetentionPurge(actorId, params.merchantId, { dryRun: body.dryRun !== false, notificationDays: body.notificationDays, driverLocationDays: body.driverLocationDays, webhookDeliveryDays: body.webhookDeliveryDays }) }) },
    { method: "POST", pattern: /^\/admin\/retention-purge$/, auth: true, bodyFields: ["dryRun","notificationDays","driverLocationDays","webhookDeliveryDays"], handler: async ({actorId,body}) => ({ body: await service.runRetentionPurge(actorId, undefined, { dryRun: body.dryRun !== false, notificationDays: body.notificationDays, driverLocationDays: body.driverLocationDays, webhookDeliveryDays: body.webhookDeliveryDays }) }) },
    // ---- Wave 4: branches, labels/scan, operations intelligence -----
    { method: "POST", pattern: /^\/merchants\/(?<merchantId>[^/]+)\/branches$/, auth: true, bodyFields: ["name","code","address","city","phone","location"], handler: async ({actorId,params,body}) => { rejectUnknownKeys(body.location, ["lat","lng"], "location"); return { status: 201, body: { branch: await service.createBranch(actorId, params.merchantId, body) } }; } },
    { method: "GET", pattern: /^\/merchants\/(?<merchantId>[^/]+)\/branches$/, auth: true, handler: async ({actorId,params}) => ({ body: { branches: await service.listBranches(actorId, params.merchantId) } }) },
    { method: "GET", pattern: /^\/merchants\/(?<merchantId>[^/]+)\/branches\/(?<branchId>[^/]+)$/, auth: true, handler: async ({actorId,params}) => ({ body: { branch: await service.getBranch(actorId, params.merchantId, params.branchId) } }) },
    { method: "POST", pattern: /^\/merchants\/(?<merchantId>[^/]+)\/branches\/(?<branchId>[^/]+)$/, auth: true, bodyFields: ["name","code","address","city","phone","location","active"], handler: async ({actorId,params,body}) => { rejectUnknownKeys(body.location, ["lat","lng"], "location"); return { body: { branch: await service.updateBranch(actorId, params.merchantId, params.branchId, body) } }; } },
    { method: "DELETE", pattern: /^\/merchants\/(?<merchantId>[^/]+)\/branches\/(?<branchId>[^/]+)$/, auth: true, handler: async ({actorId,params}) => { await service.deleteBranch(actorId, params.merchantId, params.branchId); return { body: { ok: true } }; } },
    // ---- Wave 5: address book, recurring, shifts, vehicles, inbox,
    // search, saved filters, config round-trip, data quality --------
    { method: "POST", pattern: /^\/merchants\/(?<merchantId>[^/]+)\/customer-addresses$/, auth: true, bodyFields: ["label","customerName","customerPhone","address","city","zoneId","location","notes","active"], handler: async ({actorId,params,body}) => { rejectUnknownKeys(body.location, ["lat","lng"], "location"); return { status: 201, body: { address: await service.createCustomerAddress(actorId, params.merchantId, body) } }; } },
    { method: "GET", pattern: /^\/merchants\/(?<merchantId>[^/]+)\/customer-addresses$/, auth: true, handler: async ({actorId,params,query}) => ({ body: { addresses: await service.listCustomerAddresses(actorId, params.merchantId, { includeInactive: query.get("includeInactive") === "true" }) } }) },
    { method: "POST", pattern: /^\/merchants\/(?<merchantId>[^/]+)\/customer-addresses\/(?<addressId>[^/]+)$/, auth: true, bodyFields: ["label","customerName","customerPhone","address","city","zoneId","location","notes","active"], handler: async ({actorId,params,body}) => { rejectUnknownKeys(body.location, ["lat","lng"], "location"); return { body: { address: await service.updateCustomerAddress(actorId, params.merchantId, params.addressId, body) } }; } },
    { method: "DELETE", pattern: /^\/merchants\/(?<merchantId>[^/]+)\/customer-addresses\/(?<addressId>[^/]+)$/, auth: true, handler: async ({actorId,params}) => { await service.deleteCustomerAddress(actorId, params.merchantId, params.addressId); return { body: { ok: true } }; } },
    { method: "POST", pattern: /^\/merchants\/(?<merchantId>[^/]+)\/customer-addresses\/(?<addressId>[^/]+)\/orders$/, auth: true, bodyFields: ["externalRef","customerName","customerPhone","pickupAddress","dropoffAddress","pickupLocation","dropoffLocation","items","weightGrams","codAmountMinor","zoneId","branchId","deliveryWindowStart","deliveryWindowEnd","priority","slaDueAt"], handler: async ({actorId,params,body}) => { rejectUnknownKeys(body.pickupLocation, ["lat","lng"], "pickupLocation"); rejectUnknownKeys(body.dropoffLocation, ["lat","lng"], "dropoffLocation"); const order = await service.createOrderFromAddress(actorId, params.merchantId, params.addressId, body); return { status: 201, body: { order: publicOrder(order, await viewerSeesTrackingToken(actorId, null)) } }; } },
    { method: "POST", pattern: /^\/merchants\/(?<merchantId>[^/]+)\/recurring-templates$/, auth: true, bodyFields: ["name","active","cadence","intervalCount","nextRunAt","endsAt","order"], handler: async ({actorId,params,body}) => { rejectUnknownKeys(body.order, ["externalRef","customerName","customerPhone","pickupAddress","dropoffAddress","pickupLocation","dropoffLocation","items","weightGrams","codAmountMinor","zoneId","branchId","customerAddressId","deliveryWindowStart","deliveryWindowEnd","priority","slaDueAt"], "order"); return { status: 201, body: { template: await service.createRecurringTemplate(actorId, params.merchantId, body) } }; } },
    { method: "GET", pattern: /^\/merchants\/(?<merchantId>[^/]+)\/recurring-templates$/, auth: true, handler: async ({actorId,params}) => ({ body: { templates: await service.listRecurringTemplates(actorId, params.merchantId) } }) },
    { method: "POST", pattern: /^\/merchants\/(?<merchantId>[^/]+)\/recurring-templates\/generate$/, auth: true, bodyFields: ["asOf","maxPerTemplate"], handler: async ({actorId,params,body}) => ({ body: await service.generateRecurringOrders(actorId, params.merchantId, body) }) },
    { method: "POST", pattern: /^\/merchants\/(?<merchantId>[^/]+)\/recurring-templates\/(?<templateId>[^/]+)$/, auth: true, bodyFields: ["name","active","cadence","intervalCount","nextRunAt","endsAt","order"], handler: async ({actorId,params,body}) => { rejectUnknownKeys(body.order, ["externalRef","customerName","customerPhone","pickupAddress","dropoffAddress","pickupLocation","dropoffLocation","items","weightGrams","codAmountMinor","zoneId","branchId","customerAddressId","deliveryWindowStart","deliveryWindowEnd","priority","slaDueAt"], "order"); return { body: { template: await service.updateRecurringTemplate(actorId, params.merchantId, params.templateId, body) } }; } },
    { method: "DELETE", pattern: /^\/merchants\/(?<merchantId>[^/]+)\/recurring-templates\/(?<templateId>[^/]+)$/, auth: true, handler: async ({actorId,params}) => { await service.deleteRecurringTemplate(actorId, params.merchantId, params.templateId); return { body: { ok: true } }; } },
    { method: "POST", pattern: /^\/merchants\/(?<merchantId>[^/]+)\/vehicles$/, auth: true, bodyFields: ["plate","label","type","capacityKg","capacityOrders","maintenanceDueAt","insuranceDueAt","active","assignedDriverId"], handler: async ({actorId,params,body}) => ({ status: 201, body: { vehicle: await service.createVehicle(actorId, params.merchantId, body) } }) },
    { method: "GET", pattern: /^\/merchants\/(?<merchantId>[^/]+)\/vehicles$/, auth: true, handler: async ({actorId,params}) => ({ body: { vehicles: await service.listVehicles(actorId, params.merchantId) } }) },
    { method: "POST", pattern: /^\/merchants\/(?<merchantId>[^/]+)\/vehicles\/(?<vehicleId>[^/]+)$/, auth: true, bodyFields: ["plate","label","type","capacityKg","capacityOrders","maintenanceDueAt","insuranceDueAt","active","assignedDriverId"], handler: async ({actorId,params,body}) => ({ body: { vehicle: await service.updateVehicle(actorId, params.merchantId, params.vehicleId, body) } }) },
    { method: "DELETE", pattern: /^\/merchants\/(?<merchantId>[^/]+)\/vehicles\/(?<vehicleId>[^/]+)$/, auth: true, handler: async ({actorId,params}) => { await service.deleteVehicle(actorId, params.merchantId, params.vehicleId); return { body: { ok: true } }; } },
    { method: "POST", pattern: /^\/merchants\/(?<merchantId>[^/]+)\/driver-shifts$/, auth: true, bodyFields: ["driverId","vehicleId","startsAt","endsAt","status","note"], handler: async ({actorId,params,body}) => ({ status: 201, body: { shift: await service.createDriverShift(actorId, params.merchantId, body) } }) },
    { method: "GET", pattern: /^\/merchants\/(?<merchantId>[^/]+)\/driver-shifts$/, auth: true, handler: async ({actorId,params,query}) => ({ body: { shifts: await service.listDriverShifts(actorId, params.merchantId, { driverId: query.get("driverId") ?? undefined, from: query.get("from") ?? undefined, to: query.get("to") ?? undefined }) } }) },
    { method: "POST", pattern: /^\/merchants\/(?<merchantId>[^/]+)\/driver-shifts\/(?<shiftId>[^/]+)$/, auth: true, bodyFields: ["driverId","vehicleId","startsAt","endsAt","status","note"], handler: async ({actorId,params,body}) => ({ body: { shift: await service.updateDriverShift(actorId, params.merchantId, params.shiftId, body) } }) },
    { method: "DELETE", pattern: /^\/merchants\/(?<merchantId>[^/]+)\/driver-shifts\/(?<shiftId>[^/]+)$/, auth: true, handler: async ({actorId,params}) => { await service.deleteDriverShift(actorId, params.merchantId, params.shiftId); return { body: { ok: true } }; } },
    { method: "GET", pattern: /^\/merchants\/(?<merchantId>[^/]+)\/driver-availability$/, auth: true, handler: async ({actorId,params}) => ({ body: { availability: await service.driverAvailability(actorId, params.merchantId) } }) },
    { method: "GET", pattern: /^\/merchants\/(?<merchantId>[^/]+)\/inbox$/, auth: true, handler: async ({actorId,params,query}) => ({ body: await service.listInboxAlerts(actorId, params.merchantId, { includeResolved: query.get("includeResolved") === "true" }) }) },
    { method: "POST", pattern: /^\/merchants\/(?<merchantId>[^/]+)\/inbox\/sweep$/, auth: true, bodyFields: ["slaAtRiskMinutes","stuckHours","vehicleDueDays","driverCashThresholdMinor"], handler: async ({actorId,params,body}) => ({ body: await service.sweepInboxAlerts(actorId, params.merchantId, body) }) },
    { method: "POST", pattern: /^\/merchants\/(?<merchantId>[^/]+)\/inbox\/(?<alertId>[^/]+)\/ack$/, auth: true, bodyFields: [], handler: async ({actorId,params}) => ({ body: { alert: await service.acknowledgeInboxAlert(actorId, params.merchantId, params.alertId) } }) },
    { method: "POST", pattern: /^\/merchants\/(?<merchantId>[^/]+)\/inbox\/(?<alertId>[^/]+)\/snooze$/, auth: true, bodyFields: ["minutes"], handler: async ({actorId,params,body}) => ({ body: { alert: await service.snoozeInboxAlert(actorId, params.merchantId, params.alertId, body.minutes) } }) },
    { method: "POST", pattern: /^\/merchants\/(?<merchantId>[^/]+)\/inbox\/(?<alertId>[^/]+)\/resolve$/, auth: true, bodyFields: [], handler: async ({actorId,params}) => ({ body: { alert: await service.resolveInboxAlert(actorId, params.merchantId, params.alertId) } }) },
    { method: "GET", pattern: /^\/merchants\/(?<merchantId>[^/]+)\/search$/, auth: true, handler: async ({actorId,params,query}) => ({ body: { results: await service.searchMerchant(actorId, params.merchantId, query.get("q") ?? "", { limit: query.has("limit") ? Number(query.get("limit")) : undefined }) } }) },
    { method: "POST", pattern: /^\/merchants\/(?<merchantId>[^/]+)\/saved-filters$/, auth: true, bodyFields: ["name","query","filters"], handler: async ({actorId,params,body}) => ({ status: 201, body: { filter: await service.createSavedFilter(actorId, params.merchantId, body) } }) },
    { method: "GET", pattern: /^\/merchants\/(?<merchantId>[^/]+)\/saved-filters$/, auth: true, handler: async ({actorId,params}) => ({ body: { filters: await service.listSavedFilters(actorId, params.merchantId) } }) },
    { method: "DELETE", pattern: /^\/merchants\/(?<merchantId>[^/]+)\/saved-filters\/(?<filterId>[^/]+)$/, auth: true, handler: async ({actorId,params}) => { await service.deleteSavedFilter(actorId, params.merchantId, params.filterId); return { body: { ok: true } }; } },
    { method: "GET", pattern: /^\/merchants\/(?<merchantId>[^/]+)\/config-export$/, auth: true, handler: async ({actorId,params}) => ({ body: { bundle: await service.exportMerchantConfig(actorId, params.merchantId) } }) },
    { method: "POST", pattern: /^\/merchants\/(?<merchantId>[^/]+)\/config-import$/, auth: true, bodyFields: ["format","exportedAt","zonesCsv","branchesCsv","pricing"], handler: async ({actorId,params,body}) => ({ body: { result: await service.importMerchantConfig(actorId, params.merchantId, body) } }) },
    { method: "GET", pattern: /^\/merchants\/(?<merchantId>[^/]+)\/data-quality$/, auth: true, handler: async ({actorId,params}) => ({ body: { report: await service.dataQualityReport(actorId, params.merchantId) } }) },
    { method: "GET", pattern: /^\/merchants\/(?<merchantId>[^/]+)\/orders\/(?<orderId>[^/]+)\/label$/, auth: true, handler: async ({actorId,params}) => ({ body: { label: await service.getOrderLabel(actorId, params.merchantId, params.orderId) } }) },
    { method: "GET", pattern: /^\/merchants\/(?<merchantId>[^/]+)\/orders\/by-order-number\/(?<orderNumber>[^/]+)$/, auth: true, handler: async ({actorId,params}) => {
        if (!/^\d{1,12}$/.test(params.orderNumber)) throw new HttpError(400, "VALIDATION", "orderNumber must be a positive integer");
        const order = await service.getOrderByOrderNumber(actorId, params.merchantId, Number(params.orderNumber));
        return { body: { order: publicOrder(order, await viewerSeesTrackingToken(actorId, null)) } };
      } },
    { method: "POST", pattern: /^\/merchants\/(?<merchantId>[^/]+)\/operations\/route-suggestion$/, auth: true, bodyFields: ["driverId","source","orderIds","startLocation","maxStops"], handler: async ({actorId,params,body}) => { rejectUnknownKeys(body.startLocation, ["lat","lng"], "startLocation"); return { body: { suggestion: await service.suggestRouteSequence(actorId, params.merchantId, body) } }; } },
    { method: "GET", pattern: /^\/merchants\/(?<merchantId>[^/]+)\/operations\/cash-anomalies$/, auth: true, handler: async ({actorId,params,query}) => {
        const num = (name: string) => query.has(name) ? Number(query.get(name)) : undefined;
        return { body: { report: await service.cashAnomalyReport(actorId, params.merchantId, {
          from: query.get("from") ?? undefined,
          to: query.get("to") ?? undefined,
          thresholds: {
            minCollections: num("minCollections"),
            partialRateThreshold: num("partialRateThreshold"),
            shortageCountThreshold: num("shortageCountThreshold"),
            shortageMinorThreshold: num("shortageMinorThreshold"),
            outstandingMinorThreshold: num("outstandingMinorThreshold"),
          },
        }) } };
      } },
    // Daily reconciliation; ?format=csv streams the same figures
    // (summary, checks, per-driver rows) as bounded CSV chunks.
    { method: "GET", pattern: /^\/merchants\/(?<merchantId>[^/]+)\/operations\/reconciliation$/, auth: true, handler: async ({actorId,params,query,res}) => {
        const reconciliation = await service.dailyReconciliation(actorId, params.merchantId, query.get("date") ?? undefined);
        if (query.get("format") !== "csv") return { body: { reconciliation } };
        const r: any = reconciliation;
        const rows: (string | number | boolean | null)[][] = [
          ["summary", "date", r.date, r.timezone, r.balanced],
          ["summary", "openingDriverCashMinor", r.openingDriverCashMinor, null, null],
          ["summary", "collectionsMinor", r.collectionsMinor, null, null],
          ["summary", "expectedCollectionsMinor", r.expectedCollectionsMinor, null, null],
          ["summary", "partialOutstandingCreatedMinor", r.partialOutstandingCreatedMinor, null, null],
          ["summary", "debtCollectedByDriverMinor", r.debtCollectedByDriverMinor, null, null],
          ["summary", "debtCollectedDirectMinor", r.debtCollectedDirectMinor, null, null],
          ["summary", "debtWrittenOffMinor", r.debtWrittenOffMinor, null, null],
          ["summary", "handoversMinor", r.handoversMinor, null, null],
          ["summary", "adjustmentsMinor", r.adjustmentsMinor, null, null],
          ["summary", "closingDriverCashMinor", r.closingDriverCashMinor, null, null],
          ["summary", "openingCustomerDebtMinor", r.openingCustomerDebtMinor, null, null],
          ["summary", "closingCustomerDebtMinor", r.closingCustomerDebtMinor, null, null],
          ["summary", "deliveryFeesMinor", r.deliveryFeesMinor, null, null],
          ["summary", "driverEarningsMinor", r.driverEarningsMinor, null, null],
          ["summary", "differenceMinor", r.equation.differenceMinor, null, r.equation.differenceMinor === 0],
          ...r.checks.map((check: any) => [
            "check", check.key, check.actualMinor, check.expectedMinor, check.ok,
          ]),
          ...r.drivers.map((driver: any) => [
            "driver", driver.driverId, driver.closingMinor,
            driver.openingMinor, driver.driverName,
          ]),
        ];
        await sendCsvStream(
          res,
          `reconciliation-${r.date}.csv`,
          ["section", "key", "amountMinor", "expectedMinor", "note"],
          rows,
        );
        return { raw: true };
      } },
    { method: "GET", pattern: /^\/merchants\/(?<merchantId>[^/]+)\/operations\/accounting-journal\.csv$/, auth: true, handler: async ({actorId,params,query,res}) => {
        const journal = await service.accountingJournal(actorId, params.merchantId, {
          from: query.get("from") ?? undefined,
          to: query.get("to") ?? undefined,
          date: query.get("date") ?? undefined,
        });
        if (query.get("format") === "json") return { body: { journal } };
        // Wave 10 streaming: byte-identical to journal.csv.
        await sendCsvStream(
          res,
          "accounting-journal.csv",
          ["entryId", "date", "accountCode", "accountName", "debitMinor",
            "creditMinor", "currency", "memo", "sourceType", "sourceId",
            "driverId", "orderId"],
          journal.entries.flatMap((entry: any) =>
            entry.lines.map((line: any) => [
              entry.entryId, entry.at, line.accountCode, line.accountName,
              line.debitMinor, line.creditMinor, journal.currency,
              entry.memo, entry.sourceType, entry.sourceId,
              line.driverId, line.orderId,
            ]),
          ),
        );
        return { raw: true };
      } },
    // ---- Wave 3: MFA (G-32) -------------------------------------------
    {
      method: "GET",
      pattern: /^\/auth\/mfa$/,
      auth: true,
      handler: async ({ actorId }) => ({
        body: { mfa: auth.mfaStatus(actorId) },
      }),
    },
    {
      method: "POST",
      pattern: /^\/auth\/mfa\/enroll$/,
      auth: true,
      rateLimit: "mfa",
      bodyFields: [],
      secretIssuing: true,
      handler: async ({ actorId }) => {
        const user = await repo.getUser(actorId);
        if (
          !user ||
          (user.role !== "merchant_manager" && user.role !== "platform_admin")
        ) {
          throw new HttpError(
            403,
            "FORBIDDEN",
            "MFA enrollment is available to merchant managers and platform admins",
          );
        }
        try {
          const enrollment = auth.beginMfaEnrollment(actorId, {
            issuer: mfaIssuer,
            account: user.email,
          });
          return {
            body: {
              secret: enrollment.secret,
              otpauthUrl: enrollment.otpauthUrl,
              mfa: auth.mfaStatus(actorId),
            },
          };
        } catch (error) {
          throw new HttpError(
            409,
            "CONFLICT",
            error instanceof Error ? error.message : "MFA enrollment failed",
          );
        }
      },
    },
    {
      method: "POST",
      pattern: /^\/auth\/mfa\/confirm$/,
      auth: true,
      rateLimit: "mfa",
      bodyFields: ["code"],
      secretIssuing: true,
      handler: async ({ actorId, body }) => {
        const confirmed = auth.confirmMfaEnrollment(actorId, body.code);
        if (!confirmed) {
          throw new HttpError(401, "MFA_INVALID", "Invalid MFA code");
        }
        // Enabling MFA revokes other sessions: they were opened
        // without the second factor.
        return {
          body: {
            ok: true,
            recoveryCodes: confirmed.recoveryCodes,
            mfa: auth.mfaStatus(actorId),
          },
        };
      },
    },
    {
      method: "POST",
      pattern: /^\/auth\/mfa\/disable$/,
      auth: true,
      rateLimit: "mfa",
      bodyFields: ["password", "code"],
      handler: async ({ actorId, body }) => {
        if (!auth.mfaStatus(actorId).enabled) {
          throw new HttpError(409, "CONFLICT", "MFA is not enabled");
        }
        if (auth.hasPassword(actorId)) {
          const ok = await auth.verifyPassword(actorId, body.password);
          if (!ok) {
            throw new HttpError(401, "UNAUTHORIZED", "Invalid password");
          }
        }
        if (!auth.verifyMfa(actorId, body.code)) {
          throw new HttpError(401, "MFA_INVALID", "Invalid MFA code");
        }
        auth.disableMfa(actorId);
        return { body: { ok: true, mfa: auth.mfaStatus(actorId) } };
      },
    },
    // ---- Wave 3: pricing, driver pay, period close (G-33/S-052) -------
    { method: "GET", pattern: /^\/merchants\/(?<merchantId>[^/]+)\/pricing-policy$/, auth: true, handler: async ({actorId,params}) => ({ body: { policy: await service.getPricingPolicy(actorId, params.merchantId) } }) },
    { method: "POST", pattern: /^\/merchants\/(?<merchantId>[^/]+)\/pricing-policy$/, auth: true, bodyFields: ["enabled","currency","deliveryFee","driverPay"], handler: async ({actorId,params,body}) => ({ body: { policy: await service.updatePricingPolicy(actorId, params.merchantId, body) } }) },
    { method: "GET", pattern: /^\/merchants\/(?<merchantId>[^/]+)\/drivers\/(?<driverId>[^/]+)\/pay-statement$/, auth: true, handler: async ({actorId,params,query}) => ({ body: { statement: await service.driverPayStatement(actorId, params.merchantId, params.driverId, { from: query.get("from") ?? "", to: query.get("to") ?? "" }) } }) },
    { method: "GET", pattern: /^\/merchants\/(?<merchantId>[^/]+)\/financial-periods$/, auth: true, handler: async ({actorId,params}) => ({ body: { periods: await service.listFinancialPeriodCloses(actorId, params.merchantId) } }) },
    { method: "POST", pattern: /^\/merchants\/(?<merchantId>[^/]+)\/financial-periods\/close$/, auth: true, bodyFields: ["periodStart","periodEnd","note"], handler: async ({actorId,params,body}) => ({ status: 201, body: { period: await service.closeFinancialPeriod(actorId, params.merchantId, body) } }) },
    { method: "POST", pattern: /^\/merchants\/(?<merchantId>[^/]+)\/financial-periods\/(?<closeId>[^/]+)\/reopen$/, auth: true, bodyFields: ["reason"], handler: async ({actorId,params,body}) => ({ body: { period: await service.reopenFinancialPeriod(actorId, params.merchantId, params.closeId, body) } }) },
    // ---- Wave 3: checkout, refunds, tax (G-31) ------------------------
    { method: "POST", pattern: /^\/merchants\/(?<merchantId>[^/]+)\/invoices\/(?<invoiceId>[^/]+)\/checkout-sessions$/, auth: true, bodyFields: ["successUrl","cancelUrl","idempotencyKey"], handler: async ({actorId,params,body}) => ({ status: 201, body: { checkoutSession: await service.createCheckoutSession(actorId, params.merchantId, params.invoiceId, body) } }) },
    { method: "GET", pattern: /^\/merchants\/(?<merchantId>[^/]+)\/checkout-sessions$/, auth: true, handler: async ({actorId,params}) => ({ body: { checkoutSessions: await service.listCheckoutSessions(actorId, params.merchantId) } }) },
    { method: "POST", pattern: /^\/merchants\/(?<merchantId>[^/]+)\/checkout-sessions\/(?<sessionId>[^/]+)\/cancel$/, auth: true, bodyFields: [], handler: async ({actorId,params}) => ({ body: { checkoutSession: await service.cancelCheckoutSession(actorId, params.merchantId, params.sessionId) } }) },
    { method: "POST", pattern: /^\/admin\/invoices\/(?<invoiceId>[^/]+)\/refunds$/, auth: true, bodyFields: ["amountMinor","reason"], handler: async ({actorId,params,body}) => ({ status: 201, body: { refund: await service.requestRefund(actorId, params.invoiceId, body) } }) },
    { method: "POST", pattern: /^\/admin\/refunds\/(?<refundId>[^/]+)\/cancel$/, auth: true, bodyFields: [], handler: async ({actorId,params}) => ({ body: { refund: await service.cancelRefund(actorId, params.refundId) } }) },
    { method: "GET", pattern: /^\/admin\/refunds$/, auth: true, handler: async ({actorId,query}) => ({ body: { refunds: await service.listRefunds(actorId, query.get("merchantId") ?? undefined) } }) },
    { method: "GET", pattern: /^\/merchants\/(?<merchantId>[^/]+)\/refunds$/, auth: true, handler: async ({actorId,params}) => ({ body: { refunds: await service.listRefunds(actorId, params.merchantId) } }) },
    { method: "GET", pattern: /^\/admin\/payment-events$/, auth: true, handler: async ({actorId}) => ({ body: { paymentEvents: await service.listPaymentEvents(actorId) } }) },
    { method: "GET", pattern: /^\/admin\/tax-report$/, auth: true, handler: async ({actorId,query}) => ({ body: { taxReport: await service.taxReport(actorId, { from: query.get("from") ?? "", to: query.get("to") ?? "" }) } }) },
    {
      // Generic payment-provider webhook (G-31). Signature:
      // x-payment-signature: t=<unixSeconds>,v1=<hex hmac-sha256(
      // secret, `${t}.${rawBody}`)>, 5-minute tolerance, constant
      // time. Unconfigured (no gateway chosen, Q-013) = explicit
      // 503, never a fake acknowledgement of money.
      method: "POST",
      pattern: /^\/payments\/webhook$/,
      auth: false,
      rateLimit: "paymentWebhook",
      bodyKind: "raw",
      maxBodyBytes: 65536,
      handler: async ({ body, req }) => {
        if (!paymentProvider || !paymentWebhookSecret) {
          throw new HttpError(
            503,
            "PAYMENT_PROVIDER_NOT_CONFIGURED",
            "No payment provider is configured",
          );
        }
        const rawBody = typeof body === "string" ? body : "";
        const header = String(req.headers["x-payment-signature"] ?? "");
        const parts = Object.fromEntries(
          header.split(",").map((part) => {
            const eq = part.indexOf("=");
            return eq > 0
              ? [part.slice(0, eq).trim(), part.slice(eq + 1).trim()]
              : [part.trim(), ""];
          }),
        );
        const timestamp = Number(parts.t);
        const signature = parts.v1 ?? "";
        if (
          !Number.isInteger(timestamp) ||
          Math.abs(Date.now() / 1000 - timestamp) > 300 ||
          !/^[0-9a-f]{64}$/.test(signature)
        ) {
          throw new HttpError(401, "INVALID_SIGNATURE", "Invalid payment signature");
        }
        const expected = createHmac("sha256", paymentWebhookSecret)
          .update(`${timestamp}.${rawBody}`)
          .digest("hex");
        const givenBuf = Buffer.from(signature, "utf8");
        const expectedBuf = Buffer.from(expected, "utf8");
        if (
          givenBuf.length !== expectedBuf.length ||
          !timingSafeEqual(givenBuf, expectedBuf)
        ) {
          throw new HttpError(401, "INVALID_SIGNATURE", "Invalid payment signature");
        }
        let event: any;
        try {
          event = JSON.parse(rawBody);
        } catch {
          throw new HttpError(400, "VALIDATION", "Webhook body must be JSON");
        }
        if (event === null || typeof event !== "object" || Array.isArray(event)) {
          throw new HttpError(400, "VALIDATION", "Webhook body must be a JSON object");
        }
        const allowed = ["id","type","checkoutSessionId","providerSessionId","refundId","providerRefundId","amountMinor","currency","failureReason"];
        for (const key of Object.keys(event)) {
          if (!allowed.includes(key)) {
            throw new HttpError(400, "VALIDATION", `Unknown field: ${key}`);
          }
        }
        const result = await service.applyPaymentEvent({
          provider: paymentProvider,
          providerEventId: event.id,
          type: event.type,
          checkoutSessionId: event.checkoutSessionId ?? null,
          providerSessionId: event.providerSessionId ?? null,
          refundId: event.refundId ?? null,
          providerRefundId: event.providerRefundId ?? null,
          amountMinor: event.amountMinor,
          currency: event.currency,
          failureReason: event.failureReason ?? null,
          payload: event,
        });
        return {
          body: {
            ok: true,
            duplicate: result.duplicate,
            outcome: result.event.outcome,
            detail: result.event.detail,
          },
        };
      },
    },
    // ---- Wave 3: feature flags + self-service subscription ------------
    { method: "GET", pattern: /^\/admin\/feature-flags$/, auth: true, handler: async ({actorId}) => ({ body: { featureFlags: await service.listFeatureFlags(actorId) } }) },
    { method: "POST", pattern: /^\/admin\/feature-flags$/, auth: true, bodyFields: ["key","description","enabled","rolloutPercent","merchantIds"], handler: async ({actorId,body}) => ({ body: { featureFlag: await service.upsertFeatureFlag(actorId, body) } }) },
    { method: "GET", pattern: /^\/merchants\/(?<merchantId>[^/]+)\/feature-flags\/(?<flagKey>[^/]+)$/, auth: true, handler: async ({actorId,params}) => ({ body: await service.evaluateFeatureFlag(actorId, params.flagKey, params.merchantId) }) },
    { method: "POST", pattern: /^\/merchants\/(?<merchantId>[^/]+)\/subscription\/change-plan$/, auth: true, bodyFields: ["planId"], handler: async ({actorId,params,body}) => ({ body: { subscription: await service.merchantChangePlan(actorId, params.merchantId, body) } }) },
    { method: "POST", pattern: /^\/merchants\/(?<merchantId>[^/]+)\/subscription\/cancel$/, auth: true, bodyFields: [], handler: async ({actorId,params}) => ({ body: { subscription: await service.merchantCancelSubscription(actorId, params.merchantId) } }) },
    { method: "POST", pattern: /^\/merchants\/(?<merchantId>[^/]+)\/subscription\/reactivate$/, auth: true, bodyFields: [], handler: async ({actorId,params}) => ({ body: { subscription: await service.merchantReactivateSubscription(actorId, params.merchantId) } }) },
    // ---- Wave 7: batch labels, customer requests, return pickups --
    { method: "POST", pattern: /^\/merchants\/(?<merchantId>[^/]+)\/orders\/labels$/, auth: true, bodyFields: ["orderIds"], handler: async ({actorId,params,body}) => ({ body: await service.getOrderLabels(actorId, params.merchantId, body.orderIds) }) },
    { method: "GET", pattern: /^\/merchants\/(?<merchantId>[^/]+)\/customer-requests$/, auth: true, handler: async ({actorId,params,query}) => ({ body: { customerRequests: await service.listCustomerRequests(actorId, params.merchantId, { status: query.get("status") ?? undefined }) } }) },
    { method: "POST", pattern: /^\/merchants\/(?<merchantId>[^/]+)\/orders\/(?<orderId>[^/]+)\/customer-requests\/(?<requestId>[^/]+)\/decide$/, auth: true, bodyFields: ["decision","note"], handler: async ({actorId,params,body}) => { const result = await service.decideCustomerRequest(actorId, params.merchantId, params.orderId, params.requestId, body); return { body: { order: publicOrder(result.order, true), request: result.request } }; } },
    { method: "POST", pattern: /^\/merchants\/(?<merchantId>[^/]+)\/orders\/(?<orderId>[^/]+)\/return-pickup$/, auth: true, bodyFields: ["reasonCode","note","pickupWindowStart","pickupWindowEnd","driverId"], handler: async ({actorId,params,body}) => ({ status: 201, body: { return: await service.createReturnPickup(actorId, params.merchantId, params.orderId, body) } }) },
    { method: "POST", pattern: /^\/merchants\/(?<merchantId>[^/]+)\/returns\/(?<returnId>[^/]+)\/assign-pickup$/, auth: true, bodyFields: ["driverId"], handler: async ({actorId,params,body}) => ({ body: { return: await service.assignReturnPickup(actorId, params.merchantId, params.returnId, body.driverId) } }) },
    { method: "POST", pattern: /^\/merchants\/(?<merchantId>[^/]+)\/returns\/(?<returnId>[^/]+)\/collect-pickup$/, auth: true, bodyFields: ["conditionNote"], handler: async ({actorId,params,body}) => ({ body: { return: await service.collectReturnPickup(actorId, params.merchantId, params.returnId, body) } }) },
    { method: "POST", pattern: /^\/merchants\/(?<merchantId>[^/]+)\/returns\/(?<returnId>[^/]+)\/cancel-pickup$/, auth: true, bodyFields: ["reason"], handler: async ({actorId,params,body}) => ({ body: { return: await service.cancelReturnPickup(actorId, params.merchantId, params.returnId, body) } }) },
    { method: "POST", pattern: /^\/merchants\/(?<merchantId>[^/]+)\/returns\/(?<returnId>[^/]+)\/inspect$/, auth: true, bodyFields: ["outcome","note","itemsReceived"], handler: async ({actorId,params,body}) => { rejectUnknownKeys(body.itemsReceived, ["itemId","quantity"], "itemsReceived"); return { body: { return: await service.inspectReturn(actorId, params.merchantId, params.returnId, body) } }; } },
    {
      // WhatsApp Cloud API webhook verification handshake (Meta
      // sends hub.mode/hub.verify_token/hub.challenge). Answers
      // the challenge as plain text only on an exact token match;
      // unconfigured (provider off) is an explicit 503.
      method: "GET",
      pattern: /^\/webhooks\/whatsapp$/,
      auth: false,
      rateLimit: "whatsappWebhook",
      handler: async ({ query, res }) => {
        if (!whatsappConfig) {
          throw new HttpError(
            503,
            "WHATSAPP_NOT_CONFIGURED",
            "WhatsApp provider is not configured",
          );
        }
        const mode = query.get("hub.mode");
        const token = query.get("hub.verify_token") ?? "";
        const challenge = query.get("hub.challenge") ?? "";
        const given = Buffer.from(token);
        const expected = Buffer.from(whatsappConfig.webhookVerifyToken);
        if (
          mode !== "subscribe" ||
          given.length !== expected.length ||
          !timingSafeEqual(given, expected) ||
          challenge.length === 0 ||
          challenge.length > 256
        ) {
          throw new HttpError(403, "FORBIDDEN", "Webhook verification failed");
        }
        sendBody(res, 200, "text/plain; charset=utf-8", challenge);
        return { raw: true };
      },
    },
    {
      // WhatsApp delivery-status callbacks. Signature verified
      // over the raw body with the app secret BEFORE parsing;
      // statuses update whatsapp_deliveries by provider message
      // id. Inbound customer messages are acknowledged and
      // ignored (no inbox is built here) so Meta stops retrying.
      method: "POST",
      pattern: /^\/webhooks\/whatsapp$/,
      auth: false,
      rateLimit: "whatsappWebhook",
      bodyKind: "raw",
      maxBodyBytes: 262144,
      handler: async ({ body, req }) => {
        if (!whatsappConfig) {
          throw new HttpError(
            503,
            "WHATSAPP_NOT_CONFIGURED",
            "WhatsApp provider is not configured",
          );
        }
        const rawBody = typeof body === "string" ? body : "";
        if (
          !verifyWhatsAppSignature(
            whatsappConfig.appSecret,
            rawBody,
            req.headers["x-hub-signature-256"],
          )
        ) {
          throw new HttpError(401, "INVALID_SIGNATURE", "Invalid WhatsApp signature");
        }
        let payload: unknown;
        try {
          payload = JSON.parse(rawBody);
        } catch {
          throw new HttpError(400, "VALIDATION", "Webhook body must be JSON");
        }
        const updates = parseWhatsAppStatusUpdates(payload);
        let matched = 0;
        for (const update of updates) {
          if (
            whatsappStore.updateDeliveryStatus(
              update.providerMessageId,
              update.status,
              update.errorCode,
              update.at,
            )
          ) {
            matched += 1;
          }
        }
        return { body: { ok: true, processed: updates.length, matched } };
      },
    },
    {
      method: "POST",
      pattern: /^\/track\/(?<token>[^/]+)\/requests$/,
      rateLimit: "trackRequests",
      auth: false,
      bodyFields: ["type", "requestedWindowStart", "requestedWindowEnd", "note"],
      handler: async ({ params, body }) => ({
        status: 201,
        body: await service.createCustomerRequest(params.token, body),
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
          sendBody(res, 200, "text/html; charset=utf-8", trackHtml);
          return { raw: true };
        }
        const tracking = await service.getPublicTracking(params.token);
        // Customer map (docs/MAPS.md): the driver marker exists
        // ONLY while the driver has location sharing on AND the
        // order is in transit; in every other state driver is
        // null and no coordinates leave the server. No driver
        // name/phone, no customer address coordinates.
        let driverMarker: any = null;
        if (tracking.status === "in_transit") {
          const order = await repo.getOrderByTrackingToken(params.token);
          const driver = order?.driverId
            ? await repo.getDriver(order.driverId)
            : null;
          if (driver && driver.locationSharing === true) {
            const location = await repo.getDriverLocation(driver.id);
            if (location) {
              driverMarker = {
                lat: location.lat,
                lng: location.lng,
                at: location.at,
                ageSeconds: Math.max(
                  0,
                  Math.round((Date.now() - Date.parse(location.at)) / 1000),
                ),
              };
            }
          }
        }
        return {
          body: {
            tracking: {
              ...tracking,
              map: { ...publicMapConfig(mapConfig), driver: driverMarker },
            },
          },
        };
      },
    },
  ];

  const server = createServer(async (req: any, res: any) => {
    // For sendBody compression (Wave 6); see GZIP_MIN_BYTES.
    res.__acceptEncoding = req.headers["accept-encoding"];
    res.__method = req.method;
    {
      let queryLang: string | null = null;
      try {
        queryLang = new URL(req.url ?? "/", "http://localhost")
          .searchParams.get("lang");
      } catch { /* locale falls back to the header */ }
      res.__locale = resolveErrorLocale(
        queryLang,
        req.headers["accept-language"],
      );
      res.setHeader("content-language", res.__locale);
    }
    inFlight += 1;
    res.on("close", () => {
      inFlight -= 1;
    });
    const startedAt = Date.now();
    const requestId = crypto.randomUUID();
    res.setHeader("x-request-id", requestId);
    applySecurityHeaders(req, res, trustProxy, tileSource);
    let logPath = "/";
    res.on("finish", () => {
      metrics.observeHttp({ method: req.method ?? "GET", route: normalizeRoute(logPath), status: res.statusCode, durationMs: Date.now() - startedAt });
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
        sendBody(res, 200, "text/html; charset=utf-8", page);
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
        // A gzipped variant is a different representation: it gets
        // its own ETag so a cache never revalidates one variant
        // against the other (sendBody decides compression the same
        // way: compressible type, >= threshold, client accepts).
        const willGzip =
          COMPRESSIBLE_TYPES.has(
            staticAsset.contentType.split(";")[0].trim().toLowerCase(),
          ) &&
          (Buffer.isBuffer(body) ? body.length : Buffer.byteLength(body)) >=
            GZIP_MIN_BYTES &&
          acceptsGzip(req.headers["accept-encoding"]);
        const variantEtag = willGzip
          ? etag.replace(/"$/, '-gzip"')
          : etag;
        res.setHeader("etag", variantEtag);
        // Short cache + revalidation: deploys take effect within
        // minutes, repeat visits are cheap, no stale-forever risk.
        res.setHeader(
          "cache-control",
          "public, max-age=300, must-revalidate",
        );
        for (const [name, value] of Object.entries(
          staticAsset.headers ?? {},
        )) {
          res.setHeader(name, value);
        }
        if (req.headers["if-none-match"] === variantEtag) {
          res.setHeader("vary", "Accept-Encoding");
          res.writeHead(304);
          res.end();
          return;
        }
        sendBody(res, 200, staticAsset.contentType, body);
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
          // D-066: a suspended merchant's API key keeps read/report
          // grace; order creation is refused in the domain layer.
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
          // Disabled users lose access immediately, even for
          // sessions opened before (G-11; logout stays available).
          // Suspended merchants (D-066) keep their session for
          // in-flight completion and read/export grace; the domain
          // layer refuses everything else per operation.
          if (path !== "/logout") {
            const actor = await repo.getUser(actorId);
            if (!actor || actor.active === false) {
              sendError(
                res,
                403,
                "ACCOUNT_DISABLED",
                "This account is disabled; contact your merchant manager",
                { messageAr: "هذا الحساب معطّل؛ تواصل مع مدير المتجر." },
              );
              return;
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
          ? route.bodyKind === "raw"
            ? await readRawBody(req, route.maxBodyBytes ?? MAX_BODY_BYTES)
            : route.bodyKind === "text"
              ? await readTextBody(req, route.maxBodyBytes ?? MAX_BODY_BYTES)
              : await readJsonBody(req, route.maxBodyBytes ?? MAX_BODY_BYTES)
          : {};
      if (route.bodyFields && route.bodyKind !== "text" && route.bodyKind !== "raw") {
        for (const key of Object.keys(body)) {
          if (!route.bodyFields.includes(key)) {
            throw new HttpError(400, "VALIDATION", `Unknown field: ${key}`);
          }
        }
      }
      if (route.auth && (actorId || apiKey)) {
        const checks: Array<{bucket:string;key:string}> = [];
        if (actorId) checks.push({ bucket: "user", key: rateLimitKey.user(actorId) });
        const merchantIdForLimit = params.merchantId ?? apiKey?.merchantId;
        if (merchantIdForLimit) checks.push({ bucket: "merchant", key: rateLimitKey.merchant(merchantIdForLimit) });
        const limited = rateLimiter.checkMany(checks);
        if (!limited.allowed) {
          res.setHeader("retry-after", String(limited.retryAfterSeconds));
          sendError(res, 429, "RATE_LIMITED", "Too many requests; try again later");
          return;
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
      // Secret-issuing routes (route.secretIssuing) participate in
      // deduplication but their stored response is redacted (G-07):
      // the database never holds a plaintext secret and a replay
      // returns "[redacted]" in its place. The same redaction is
      // applied to every stored response, since ordinary order
      // views can carry a tracking token for the manager.
      const idempotencyActor =
        actorId ?? (apiKey ? `api-key:${apiKey.id}` : null);
      const idempotent =
        req.method === "POST" &&
        route.auth &&
        idempotencyActor !== null &&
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
              JSON.stringify(redactSecretsDeep(result.body ?? {})),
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
  for (const warning of config.warnings) {
    console.warn(`Configuration warning: ${warning}`);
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
