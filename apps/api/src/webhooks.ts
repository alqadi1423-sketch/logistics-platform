import { createHmac } from "node:crypto";
import { lookup } from "node:dns/promises";
import { isIP } from "node:net";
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
 * Known limit: DNS is resolved for the check and again by fetch
 * (TOCTOU / rebinding window). Pinning the connection to the
 * checked IP needs a custom agent; until then the check plus
 * no-redirect plus https-only is the documented mitigation.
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
    return url;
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
  return url;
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
  /** Injected in tests; defaults to global fetch. */
  fetchImpl?: typeof fetch;
  /** Per-delivery timeout (default 10s). */
  timeoutMs?: number;
  now?: () => number;
}

/**
 * The production sender: SSRF-checks the endpoint URL, then POSTs
 * the signed JSON body without following redirects. Returns the
 * receiver's status code; throws on network/SSRF failure (the
 * domain dispatcher records the message and retries with backoff).
 */
export function createWebhookSender(
  options: WebhookSenderOptions = {},
): WebhookSender {
  const fetchImpl = options.fetchImpl ?? fetch;
  const timeoutMs = options.timeoutMs ?? 10_000;
  const now = options.now ?? Date.now;
  return async (delivery: WebhookDelivery, endpoint: WebhookEndpoint) => {
    const url = await assertWebhookUrlAllowed(endpoint.url, {
      allowHttp: options.allowHttp,
      resolver: options.resolver,
    });
    const rawBody = JSON.stringify(delivery.payload);
    const timestamp = Math.floor(now() / 1000);
    const response = await fetchImpl(url, {
      method: "POST",
      redirect: "manual",
      signal: AbortSignal.timeout(timeoutMs),
      headers: {
        "content-type": "application/json",
        "user-agent": "logistics-platform-webhooks/1",
        "x-webhook-id": delivery.id,
        "x-webhook-event": delivery.event,
        "x-webhook-timestamp": String(timestamp),
        "x-webhook-signature": signWebhookBody(
          endpoint.secret,
          timestamp,
          rawBody,
        ),
      },
      body: rawBody,
    });
    // Drain the body so the socket can be reused/closed cleanly.
    await response.arrayBuffer().catch(() => undefined);
    return response.status;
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
