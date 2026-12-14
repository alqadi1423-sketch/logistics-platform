import { createHmac, randomBytes } from "node:crypto";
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
  LogisticsService,
  WebhookDelivery,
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
  return async (delivery: WebhookDelivery, endpoint: WebhookEndpoint) => {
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
  };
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
