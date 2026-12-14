import { createHash, createHmac, randomBytes, randomUUID } from "node:crypto";
import { lookup } from "node:dns/promises";
import { request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";
import { isIP } from "node:net";
import {
  decryptSecret,
  encryptSecret,
  isEncryptedSecret,
  type EncryptionKey,
} from "./crypto-box.ts";
import type {
  AuditEntry,
  LogisticsService,
  Repository,
  WebhookDelivery,
  WebhookDeliveryStatus,
  WebhookEndpoint,
  WebhookSender,
} from "../../../packages/domain/src/index.ts";

/**
 * Webhook delivery (integrations): signed HTTP POSTs to merchant
 * endpoints, with SSRF protection.
 *
 * Signature: `x-webhook-signature: sha256=<hex>` is HMAC-SHA256 of
 * `${x-webhook-timestamp}.${rawBody}` keyed by the endpoint secret
 * (shown once at creation). Receivers should verify the signature
 * with a constant-time compare and reject timestamps older than
 * ~5 minutes (replay window); `x-webhook-id` is the delivery id for
 * deduplication. See docs/API.md.
 *
 * SSRF: only https (http only with WEBHOOK_ALLOW_HTTP=1, refused in
 * production), no URL credentials, and the hostname must resolve
 * exclusively to public IPs — private, loopback, link-local,
 * CGNAT, documentation, multicast, and reserved ranges are blocked,
 * checked at endpoint creation and again at every delivery.
 * Redirects are not followed (a 3xx is a delivery failure), so a
 * public URL cannot bounce the request somewhere internal.
 *
 * DNS pinning (G-26): delivery resolves + validates the hostname
 * once, then connects through a lookup override that can only
 * return the validated addresses — the TLS SNI/certificate name
 * stays the original hostname, so there is no second resolution
 * for a rebinding attack to poison. (When a fetchImpl is injected
 * for tests, pinning is bypassed and only the pre-check runs.)
 *
 * Secrets at rest (G-26): endpoint.secret may be stored encrypted
 * (crypto-box v1 format) when WEBHOOK_SECRET_ENCRYPTION_KEY is
 * configured; resolveWebhookSecret() decrypts for signing and
 * passes legacy plaintext through so existing rows keep working
 * until rotated. See rotateWebhookSecret().
 */

export type WebhookResolver = (hostname: string) => Promise<string[]>;

/** Default resolver: all A/AAAA answers for the hostname. */
export const defaultWebhookResolver: WebhookResolver = async (hostname) => {
  const records = await lookup(hostname, { all: true, verbatim: true });
  return records.map((record) => record.address);
};

function isPrivateIpv4(ip: string): boolean {
  const parts = ip.split(".").map(Number);
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
    return true; // Unparseable: treat as unsafe.
  }
  const [a, b] = parts;
  if (a === 0 || a === 10 || a === 127) return true; // this-net, private, loopback
  if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT 100.64/10
  if (a === 169 && b === 254) return true; // link-local (cloud metadata)
  if (a === 172 && b >= 16 && b <= 31) return true; // private 172.16/12
  if (a === 192 && b === 168) return true; // private
  if (a === 192 && b === 0) return true; // 192.0.0/24 + TEST-NET-1 192.0.2/24
  if (a === 198 && (b === 51 || b === 18 || b === 19)) return true; // TEST-NET-2, benchmarking
  if (a === 203 && b === 0) return true; // TEST-NET-3 203.0.113/24
  if (a >= 224) return true; // multicast + reserved + broadcast
  return false;
}

function isPrivateIpv6(ip: string): boolean {
  const lower = ip.toLowerCase().split("%")[0]; // strip zone id
  if (lower === "::1" || lower === "::") return true; // loopback, unspecified
  // IPv4-mapped/compatible: judge the embedded IPv4 address.
  // URL parsing normalizes ::ffff:127.0.0.1 to ::ffff:7f00:1, so
  // accept both the dotted and the hex-hextet spellings.
  const mapped = lower.match(/^::(?:ffff:)?(\d+\.\d+\.\d+\.\d+)$/);
  if (mapped) return isPrivateIpv4(mapped[1]);
  const mappedHex = lower.match(/^::(?:ffff:)?([0-9a-f]{1,4}):([0-9a-f]{1,4})$/);
  if (mappedHex) {
    const hi = parseInt(mappedHex[1], 16);
    const lo = parseInt(mappedHex[2], 16);
    return isPrivateIpv4(
      `${hi >> 8}.${hi & 0xff}.${lo >> 8}.${lo & 0xff}`,
    );
  }
  const firstHextet = parseInt(lower.split(":")[0] || "0", 16);
  if (Number.isNaN(firstHextet)) return true;
  if (firstHextet >= 0xfe80 && firstHextet <= 0xfebf) return true; // link-local fe80::/10
  if (firstHextet >= 0xfc00 && firstHextet <= 0xfdff) return true; // unique-local fc00::/7
  if (firstHextet >= 0xff00) return true; // multicast ff00::/8
  if (lower.startsWith("2001:db8:") || lower === "2001:db8::") return true; // documentation
  return false;
}

/** True for any non-public IP literal (unparseable counts as unsafe). */
export function isPrivateIp(ip: string): boolean {
  const version = isIP(ip);
  if (version === 4) return isPrivateIpv4(ip);
  if (version === 6) return isPrivateIpv6(ip);
  return true;
}

export class WebhookUrlError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "WebhookUrlError";
  }
}

/**
 * Validates a webhook URL end to end: shape, scheme, and that the
 * hostname is (or resolves only to) public IPs. Throws
 * WebhookUrlError with a merchant-safe message.
 */
export async function assertWebhookUrlAllowed(
  rawUrl: string,
  options: { allowHttp?: boolean; resolver?: WebhookResolver } = {},
): Promise<URL> {
  const { url: validated } = await resolveWebhookUrl(rawUrl, options);
  return validated;
}

/**
 * Like assertWebhookUrlAllowed, but also returns the validated
 * addresses so delivery can pin the connection to exactly them.
 */
export async function resolveWebhookUrl(
  rawUrl: string,
  options: { allowHttp?: boolean; resolver?: WebhookResolver } = {},
): Promise<{ url: URL; addresses: string[] }> {
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    throw new WebhookUrlError("Webhook url must be a valid https URL");
  }
  if (
    url.protocol !== "https:" &&
    !(options.allowHttp === true && url.protocol === "http:")
  ) {
    throw new WebhookUrlError(
      options.allowHttp
        ? "Webhook url must be an http(s) URL"
        : "Webhook url must be an https URL",
    );
  }
  if (url.username || url.password) {
    throw new WebhookUrlError("Webhook url must not contain credentials");
  }
  const hostname = url.hostname.replace(/^\[|\]$/g, "").toLowerCase();
  if (
    hostname === "localhost" ||
    hostname.endsWith(".localhost") ||
    hostname.endsWith(".local") ||
    hostname.endsWith(".internal") ||
    hostname.endsWith(".intranet") ||
    hostname.endsWith(".home") ||
    hostname.endsWith(".corp")
  ) {
    throw new WebhookUrlError(
      "Webhook url must point to a public host, not a local/internal name",
    );
  }
  if (isIP(hostname)) {
    if (isPrivateIp(hostname)) {
      throw new WebhookUrlError(
        "Webhook url must point to a public IP address",
      );
    }
    return { url, addresses: [hostname] };
  }
  const resolver = options.resolver ?? defaultWebhookResolver;
  let addresses: string[];
  try {
    addresses = await resolver(hostname);
  } catch {
    throw new WebhookUrlError(
      "Webhook url hostname could not be resolved",
    );
  }
  if (addresses.length === 0) {
    throw new WebhookUrlError("Webhook url hostname could not be resolved");
  }
  // Any private answer blocks the URL: a mixed answer set is how
  // rebinding attacks hide the internal target among public ones.
  if (addresses.some((address) => isPrivateIp(address))) {
    throw new WebhookUrlError(
      "Webhook url must resolve only to public IP addresses",
    );
  }
  return { url, addresses };
}

/**
 * Node dns.lookup-compatible override that only ever returns the
 * pre-validated addresses (G-26 pinning). Any hostname asked for
 * gets the pinned set — the connection cannot be rebound to an
 * unchecked address between validation and connect.
 */
export function createPinnedLookup(addresses: string[]) {
  if (addresses.length === 0) {
    throw new WebhookUrlError("No validated addresses to pin");
  }
  const records = addresses.map((address) => ({
    address,
    family: isIP(address) === 6 ? 6 : 4,
  }));
  return (
    _hostname: string,
    options: { all?: boolean; family?: number } | number,
    callback?: (
      err: Error | null,
      address?: string | Array<{ address: string; family: number }>,
      family?: number,
    ) => void,
  ): void => {
    const opts = typeof options === "number" ? { family: options } : options ?? {};
    const cb = (typeof options === "function" ? options : callback) as NonNullable<typeof callback>;
    const usable = opts.family
      ? records.filter((r) => r.family === opts.family)
      : records;
    if (usable.length === 0) {
      cb(new Error("No pinned address for requested family"));
      return;
    }
    if (opts.all) {
      cb(null, usable);
    } else {
      cb(null, usable[0].address, usable[0].family);
    }
  };
}

/** Generates a fresh webhook signing secret (shown once to merchant). */
export function generateWebhookSecret(): string {
  return `whsec_${randomBytes(32).toString("base64url")}`;
}

/** Encrypts a secret for storage; plaintext passthrough without a key. */
export function encryptWebhookSecret(
  secret: string,
  key: EncryptionKey | null | undefined,
  endpointId?: string,
): string {
  if (!key) return secret;
  return encryptSecret(secret, key, endpointId);
}

/**
 * Resolves a stored secret to plaintext for signing. Encrypted
 * (v1) values require the key; legacy plaintext passes through so
 * pre-G-26 rows keep delivering until rotated.
 */
export function resolveWebhookSecret(
  stored: string,
  key: EncryptionKey | null | undefined,
  endpointId?: string,
): string {
  if (!isEncryptedSecret(stored)) return stored;
  if (!key) {
    throw new Error(
      "Webhook secret is stored encrypted but WEBHOOK_SECRET_ENCRYPTION_KEY is not configured",
    );
  }
  return decryptSecret(stored, key, endpointId);
}

/**
 * Secret rotation helper for the integrator's rotate route:
 * returns the new plaintext secret (show once, never store) and
 * the value to persist (encrypted when a key is configured). The
 * old secret stops verifying as soon as the stored value swaps —
 * merchants must update their receiver; there is no overlap window
 * in this helper (documented in docs/API.md).
 */
export function rotateWebhookSecret(
  key: EncryptionKey | null | undefined,
  endpointId?: string,
): { secret: string; storedSecret: string } {
  const secret = generateWebhookSecret();
  return { secret, storedSecret: encryptWebhookSecret(secret, key, endpointId) };
}

/** HMAC-SHA256 signature header value for a delivery body. */
export function signWebhookBody(
  secret: string,
  timestampSeconds: number,
  rawBody: string,
): string {
  const digest = createHmac("sha256", secret)
    .update(`${timestampSeconds}.${rawBody}`)
    .digest("hex");
  return `sha256=${digest}`;
}

export interface WebhookSenderOptions {
  allowHttp?: boolean;
  resolver?: WebhookResolver;
  /** Injected in tests; defaults to the DNS-pinned https request. */
  fetchImpl?: typeof fetch;
  /** Per-delivery timeout (default 10s). */
  timeoutMs?: number;
  now?: () => number;
  /** Monotonic clock for attempt latency (tests inject); ms. */
  monotonicNow?: () => number;
  /** Decrypts endpoint.secret when stored encrypted (G-26). */
  secretEncryptionKey?: EncryptionKey | null;
}

/**
 * POSTs through a connection pinned to the validated addresses.
 * hostname stays the original name (Host header + TLS SNI/cert
 * verification); only address resolution is overridden.
 */
function pinnedPost(
  url: URL,
  addresses: string[],
  headers: Record<string, string>,
  body: string,
  timeoutMs: number,
): Promise<number> {
  return new Promise((resolve, reject) => {
    const isHttps = url.protocol === "https:";
    const requestImpl = isHttps ? httpsRequest : httpRequest;
    const req = requestImpl(
      {
        protocol: url.protocol,
        hostname: url.hostname.replace(/^\[|\]$/g, ""),
        port: url.port ? Number(url.port) : isHttps ? 443 : 80,
        path: `${url.pathname}${url.search}`,
        method: "POST",
        headers: { ...headers, "content-length": Buffer.byteLength(body) },
        lookup: createPinnedLookup(addresses) as never,
        // SNI + certificate name = original hostname, not pinned IP.
        servername: isIP(url.hostname.replace(/^\[|\]$/g, ""))
          ? undefined
          : url.hostname,
        timeout: timeoutMs,
      },
      (res) => {
        res.resume(); // drain; body content is never used or logged
        res.on("end", () => resolve(res.statusCode ?? 0));
        res.on("error", reject);
      },
    );
    req.on("timeout", () => {
      req.destroy(new Error(`Webhook delivery timed out after ${timeoutMs}ms`));
    });
    req.on("error", reject);
    req.end(body);
  });
}

/**
 * The production sender: SSRF-checks + resolves the endpoint URL,
 * then POSTs the signed JSON body pinned to the validated IPs,
 * without following redirects. Returns the receiver's status
 * code; throws on network/SSRF failure (the domain dispatcher
 * records the message and retries with backoff).
 */
export function createWebhookSender(
  options: WebhookSenderOptions = {},
): WebhookSender {
  const timeoutMs = options.timeoutMs ?? 10_000;
  const now = options.now ?? Date.now;
  const monotonicNow = options.monotonicNow ?? (() => performance.now());
  return async (delivery: WebhookDelivery, endpoint: WebhookEndpoint) => {
    // Wave 8 observability: time the whole attempt (SSRF check +
    // request) and record it on the delivery object. The domain
    // dispatcher persists that same object after the sender
    // returns/throws, so latency survives without a domain change.
    const startedMs = monotonicNow();
    try {
      return await sendOnce(delivery, endpoint);
    } finally {
      const latencyMs = Math.max(0, Math.round(monotonicNow() - startedMs));
      delivery.lastLatencyMs = latencyMs;
      delivery.lastAttemptAt = new Date(now()).toISOString();
      delivery.attemptLatenciesMs = [
        ...(delivery.attemptLatenciesMs ?? []),
        latencyMs,
      ].slice(-20);
    }
  };

  async function sendOnce(
    delivery: WebhookDelivery,
    endpoint: WebhookEndpoint,
  ): Promise<number> {
    const { url, addresses } = await resolveWebhookUrl(endpoint.url, {
      allowHttp: options.allowHttp,
      resolver: options.resolver,
    });
    const rawBody = JSON.stringify(delivery.payload);
    const timestamp = Math.floor(now() / 1000);
    const secret = resolveWebhookSecret(
      endpoint.secret,
      options.secretEncryptionKey,
      endpoint.id,
    );
    const headers = {
      "content-type": "application/json",
      "user-agent": "logistics-platform-webhooks/1",
      "x-webhook-id": delivery.id,
      "x-webhook-event": delivery.event,
      "x-webhook-timestamp": String(timestamp),
      "x-webhook-signature": signWebhookBody(secret, timestamp, rawBody),
    };
    if (options.fetchImpl) {
      // Test injection path: pre-check above still ran; no pinning.
      const response = await options.fetchImpl(url, {
        method: "POST",
        redirect: "manual",
        signal: AbortSignal.timeout(timeoutMs),
        headers,
        body: rawBody,
      });
      await response.arrayBuffer().catch(() => undefined);
      return response.status;
    }
    return pinnedPost(url, addresses, headers, rawBody, timeoutMs);
  }
}

export interface WebhookWorkerOptions {
  service: LogisticsService;
  sender: WebhookSender;
  retryBaseMs?: number;
  maxAttempts?: number;
  autoDisableAfter?: number;
  limit?: number;
  logger?: ((line: string) => void) | null;
}

export interface WebhookWorker {
  drainOnce(): Promise<{
    attempted: number;
    sent: number;
    failed: number;
    retrying: number;
  }>;
  start(intervalMs: number): void;
  stop(): void;
}

/** Drains pending webhook deliveries on an interval (main entry). */
export function createWebhookWorker(
  options: WebhookWorkerOptions,
): WebhookWorker {
  let timer: ReturnType<typeof setInterval> | null = null;
  let draining = false;

  async function drainOnce() {
    return options.service.dispatchWebhooks(options.sender, {
      limit: options.limit ?? 50,
      maxAttempts: options.maxAttempts ?? 5,
      retryBaseMs: options.retryBaseMs ?? 30_000,
      autoDisableAfter: options.autoDisableAfter ?? 5,
    });
  }

  return {
    drainOnce,
    start(intervalMs: number) {
      if (timer !== null) return;
      const tick = () => {
        if (draining) return;
        draining = true;
        drainOnce()
          .catch((error) => {
            options.logger?.(
              JSON.stringify({
                ts: new Date().toISOString(),
                kind: "webhook_worker_error",
                error: error instanceof Error ? error.name : "UnknownError",
              }),
            );
          })
          .finally(() => {
            draining = false;
          });
      };
      timer = setInterval(tick, intervalMs);
      timer.unref?.();
      tick();
    },
    stop() {
      if (timer !== null) {
        clearInterval(timer);
        timer = null;
      }
    },
  };
}

// ---- Wave 8: delivery observability + manual replay -----------------
// Pattern 14 (docs/LEARNING-NOTES.md): the merchant sees their own
// delivery log and can replay a delivery by hand. Implemented in the
// API layer over the existing repository/dispatcher (no domain
// service change): the manager-only gate is the domain's own
// listWebhookEndpoints (requireMerchantManager + tenant check), the
// replayed delivery is a brand-new pending row the existing worker
// sends through the same SSRF-checked sender, and the replay is
// written to the same hash-chained audit log the domain appends to.

/** Delivery shape safe for the manager's log: never the payload. */
export interface WebhookDeliveryView {
  id: string;
  endpointId: string;
  event: WebhookDelivery["event"];
  status: WebhookDeliveryStatus;
  attempts: number;
  lastLatencyMs: number | null;
  attemptLatenciesMs: number[];
  lastAttemptAt: string | null;
  nextAttemptAt: string | null;
  lastError: string | null;
  lastStatusCode: number | null;
  replayOfDeliveryId: string | null;
  createdAt: string;
  deliveredAt: string | null;
}

export function webhookDeliveryView(
  delivery: WebhookDelivery,
): WebhookDeliveryView {
  return {
    id: delivery.id,
    endpointId: delivery.endpointId,
    event: delivery.event,
    status: delivery.status,
    attempts: delivery.attempts,
    lastLatencyMs: delivery.lastLatencyMs ?? null,
    attemptLatenciesMs: [...(delivery.attemptLatenciesMs ?? [])],
    lastAttemptAt: delivery.lastAttemptAt ?? null,
    nextAttemptAt: delivery.nextAttemptAt,
    lastError: delivery.lastError,
    lastStatusCode: delivery.lastStatusCode,
    replayOfDeliveryId: delivery.replayOfDeliveryId ?? null,
    createdAt: delivery.createdAt,
    deliveredAt: delivery.deliveredAt,
  };
}

export interface WebhookDeliverySummary {
  total: number;
  delivered: number;
  failed: number;
  pending: number;
  /** Mean of lastLatencyMs over attempted deliveries; null if none. */
  avgLatencyMs: number | null;
}

export function summarizeWebhookDeliveries(
  deliveries: WebhookDelivery[],
): WebhookDeliverySummary {
  const latencies = deliveries
    .map((delivery) => delivery.lastLatencyMs)
    .filter((value): value is number => typeof value === "number");
  return {
    total: deliveries.length,
    delivered: deliveries.filter((d) => d.status === "delivered").length,
    failed: deliveries.filter((d) => d.status === "failed").length,
    pending: deliveries.filter((d) => d.status === "pending").length,
    avgLatencyMs:
      latencies.length === 0
        ? null
        : Math.round(
            latencies.reduce((sum, value) => sum + value, 0) /
              latencies.length,
          ),
  };
}

export interface WebhookObservabilityDeps {
  service: LogisticsService;
  repo: Repository;
}

/**
 * Manager-only delivery log, newest first. `status`/`endpointId`
 * filter the set; the summary describes the filtered set before the
 * (already validated, capped) limit is applied to the page.
 */
export async function listWebhookDeliveryObservability(
  deps: WebhookObservabilityDeps,
  actorId: string,
  merchantId: string,
  filters: {
    status?: WebhookDeliveryStatus;
    endpointId?: string;
    limit: number;
  },
): Promise<{
  deliveries: WebhookDeliveryView[];
  summary: WebhookDeliverySummary;
}> {
  // Domain gate: merchant manager of this merchant only.
  await deps.service.listWebhookEndpoints(actorId, merchantId);
  const mine = (await deps.repo.listWebhookDeliveries())
    .map((delivery, index) => ({ delivery, index }))
    .filter(({ delivery }) => delivery.merchantId === merchantId)
    .filter(
      ({ delivery }) =>
        filters.status === undefined || delivery.status === filters.status,
    )
    .filter(
      ({ delivery }) =>
        filters.endpointId === undefined ||
        delivery.endpointId === filters.endpointId,
    )
    // Newest first; insertion order breaks same-millisecond ties.
    .sort(
      (a, b) =>
        b.delivery.createdAt.localeCompare(a.delivery.createdAt) ||
        b.index - a.index,
    )
    .map(({ delivery }) => delivery);
  return {
    deliveries: mine.slice(0, filters.limit).map(webhookDeliveryView),
    summary: summarizeWebhookDeliveries(mine),
  };
}

/** Replay rejection the route maps straight to an HTTP error. */
export class WebhookReplayError extends Error {
  status: number;
  code: string;
  constructor(status: number, code: string, message: string) {
    super(message);
    this.name = "WebhookReplayError";
    this.status = status;
    this.code = code;
  }
}

// Serialize replay+audit appends within this process so two parallel
// replays cannot fork the audit hash chain between themselves.
let replayQueue: Promise<unknown> = Promise.resolve();
function withReplayLock<T>(fn: () => Promise<T>): Promise<T> {
  const run = replayQueue.then(fn, fn);
  replayQueue = run.then(
    () => undefined,
    () => undefined,
  );
  return run;
}

/** Stable JSON (sorted keys), matching the domain audit digest. */
function canonicalAuditJson(value: unknown): string {
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value) ?? "null";
  }
  if (Array.isArray(value)) {
    return `[${value.map(canonicalAuditJson).join(",")}]`;
  }
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => a.localeCompare(b));
  return `{${entries
    .map(([k, v]) => `${JSON.stringify(k)}:${canonicalAuditJson(v)}`)
    .join(",")}}`;
}

function auditDigest(entry: AuditEntry): string {
  const { hash: _hash, ...rest } = entry;
  return createHash("sha256").update(canonicalAuditJson(rest)).digest("hex");
}

/**
 * Appends to the domain's hash-chained audit log exactly as the
 * domain's recordAudit does (prevHash = previous entry's hash, or a
 * legacy digest anchor). Wave 10: the entry carries the dedicated
 * "webhook_delivery_replayed" AuditAction (Wave 8 recorded it as
 * webhook_updated with a replay note; old entries stay as written)
 * plus a note naming both delivery ids.
 */
async function appendReplayAudit(
  repo: Repository,
  input: {
    merchantId: string;
    actorId: string;
    original: WebhookDelivery;
    replay: WebhookDelivery;
    at: string;
  },
): Promise<void> {
  const entries = await repo.listAuditEntries();
  const last = entries[entries.length - 1];
  const entry: AuditEntry = {
    id: randomUUID(),
    merchantId: input.merchantId,
    actorId: input.actorId,
    action: "webhook_delivery_replayed",
    orderId: null,
    driverId: null,
    amountMinor: null,
    note:
      `Webhook delivery replayed: original=${input.original.id} ` +
      `replay=${input.replay.id} event=${input.original.event} ` +
      `endpoint=${input.original.endpointId}`,
    beforeSummary: `delivery=${input.original.id} status=${input.original.status} attempts=${input.original.attempts}`,
    afterSummary: `delivery=${input.replay.id} status=pending replayOf=${input.original.id}`,
    prevHash: !last ? null : (last.hash ?? `legacy:${auditDigest(last)}`),
    at: input.at,
  };
  entry.hash = auditDigest(entry);
  await repo.insertAuditEntry(entry);
}

/**
 * Manual replay: creates a NEW pending delivery copying the
 * original's endpoint, event, and payload (payload.id re-pointed at
 * the new delivery so receiver deduplication keys on it, exactly
 * like a fresh enqueue). The original row is never modified. The
 * caller drains the existing worker, so SSRF checks, signing,
 * backoff, and auto-disable all apply unchanged. A disabled (or
 * deleted) endpoint rejects clearly instead of queueing a delivery
 * that would send to an endpoint the merchant turned off.
 */
export async function replayWebhookDelivery(
  deps: WebhookObservabilityDeps,
  actorId: string,
  merchantId: string,
  deliveryId: string,
  options: { now?: () => string; idGen?: () => string } = {},
): Promise<WebhookDelivery> {
  return withReplayLock(async () => {
    // Domain gate: merchant manager of this merchant only; also the
    // tenant-scoped endpoint list the replay must target.
    const endpoints = await deps.service.listWebhookEndpoints(
      actorId,
      merchantId,
    );
    const original = (await deps.repo.listWebhookDeliveries()).find(
      (delivery) =>
        delivery.id === deliveryId && delivery.merchantId === merchantId,
    );
    if (!original) {
      // Cross-tenant ids land here too: existence is not leaked.
      throw new WebhookReplayError(
        404,
        "NOT_FOUND",
        `Webhook delivery ${deliveryId} not found`,
      );
    }
    const endpoint = endpoints.find(
      (candidate) => candidate.id === original.endpointId,
    );
    if (!endpoint) {
      throw new WebhookReplayError(
        409,
        "CONFLICT",
        "Webhook endpoint for this delivery no longer exists; " +
          "create a new endpoint instead of replaying",
      );
    }
    if (!endpoint.enabled) {
      throw new WebhookReplayError(
        409,
        "CONFLICT",
        "Webhook endpoint is disabled" +
          (endpoint.disabledReason ? ` (${endpoint.disabledReason})` : "") +
          "; re-enable it before replaying a delivery",
      );
    }
    const at = (options.now ?? (() => new Date().toISOString()))();
    const id = (options.idGen ?? randomUUID)();
    const payload = JSON.parse(
      JSON.stringify(original.payload),
    ) as Record<string, unknown>;
    payload.id = id;
    const replay: WebhookDelivery = {
      id,
      merchantId,
      endpointId: original.endpointId,
      event: original.event,
      payload,
      status: "pending",
      attempts: 0,
      lastError: null,
      lastStatusCode: null,
      nextAttemptAt: null,
      createdAt: at,
      deliveredAt: null,
      lastLatencyMs: null,
      lastAttemptAt: null,
      attemptLatenciesMs: [],
      replayOfDeliveryId: original.id,
    };
    await deps.repo.insertWebhookDelivery(replay);
    await appendReplayAudit(deps.repo, {
      merchantId,
      actorId,
      original,
      replay,
      at,
    });
    return replay;
  });
}

/** Fresh view of one delivery after a drain (replay/test response). */
export async function webhookDeliveryViewById(
  repo: Repository,
  merchantId: string,
  deliveryId: string,
): Promise<WebhookDeliveryView | null> {
  const delivery = (await repo.listWebhookDeliveries()).find(
    (candidate) =>
      candidate.id === deliveryId && candidate.merchantId === merchantId,
  );
  return delivery ? webhookDeliveryView(delivery) : null;
}
