import type {
  LogisticsService,
  Notification,
  Repository,
} from "../../../packages/domain/src/index.ts";

/**
 * Notification channel abstraction (Phase D).
 *
 * The domain outbox stays channel-agnostic: every order status
 * change enqueues a Notification with a templateKey. This module
 * renders Arabic message text from the template and hands it to a
 * provider. Providers: log-only (development), none (worker off,
 * outbox accumulates), and a generic HTTPS endpoint (G-17) the
 * operator points at their WhatsApp/SMS gateway — channel choice
 * and per-message cost remain an owner decision, see
 * docs/NOTIFICATIONS.md. Production default stays "none" so outbox
 * rows (which carry the confirmation code) are never marked sent
 * without a real channel.
 */

export interface NotificationMessage {
  notificationId: string;
  merchantId: string;
  orderId: string;
  recipientType: "customer" | "merchant";
  /** Customer phone for customer messages; null for merchant ones. */
  recipientPhone: string | null;
  templateKey: string;
  /** Rendered Arabic text. May contain the confirmation code. */
  text: string;
  /**
   * Structured template parameters for template-based channels
   * (WhatsApp Cloud API templates take positional parameters, not
   * free text). trackingUrl/confirmationCode are customer secrets:
   * send them only to the customer, never log them.
   */
  merchantName?: string;
  status?: string;
  requestType?: string;
  trackingUrl?: string | null;
  confirmationCode?: string | null;
}

/**
 * A delivery channel (WhatsApp, SMS, email, ...). Implementations
 * throw on failure; the outbox dispatcher retries with backoff and
 * marks the record failed after maxAttempts.
 */
export interface NotificationProvider {
  readonly name: string;
  send(message: NotificationMessage): Promise<void>;
}

export const STATUS_AR: Record<string, string> = {
  new: "جديد",
  assigned: "تم إسناده لمندوب",
  picked_up: "تم استلامه من المتجر",
  in_transit: "في الطريق إليك",
  delivered: "تم التسليم",
  failed: "تعذر التسليم",
  returned: "تم إرجاعه للمتجر",
  cancelled: "تم إلغاؤه",
};

export interface RenderContext {
  merchantName: string;
  /** Public base URL for tracking links; "" = relative path. */
  publicBaseUrl?: string;
}

/**
 * Renders one outbox notification to Arabic text. Customer messages
 * for a new order carry the tracking link and the confirmation code
 * (that message is how the customer receives both); merchant
 * messages are short operational alerts with no customer secrets.
 */
export function renderNotification(
  notification: Notification,
  ctx: RenderContext,
): string {
  const status = String(notification.payload.status ?? "");
  const statusAr = STATUS_AR[status] ?? status;
  const shortOrder = notification.orderId.slice(0, 8);
  if (notification.templateKey === "customer_request") {
    return `تنبيه متجر ${ctx.merchantName}: طلب عميل جديد (${String(notification.payload.requestType ?? "")}) على الطلب ${shortOrder} بانتظار قرارك.`;
  }
  if (notification.recipientType === "merchant") {
    return `تنبيه متجر ${ctx.merchantName}: الطلب ${shortOrder} — ${statusAr}.`;
  }
  if (notification.templateKey === "customer_request_approved") {
    return `مرحبًا، وافق ${ctx.merchantName} على طلبك (${String(notification.payload.requestType ?? "")}) للطلب ${shortOrder}.`;
  }
  if (notification.templateKey === "customer_request_rejected") {
    return `مرحبًا، تعذّر على ${ctx.merchantName} قبول طلبك (${String(notification.payload.requestType ?? "")}) للطلب ${shortOrder}؛ تواصل مع المتجر مباشرة.`;
  }
  const lines = [
    `مرحبًا، طلبك من ${ctx.merchantName} (${shortOrder}): ${statusAr}.`,
  ];
  const trackingToken = notification.payload.trackingToken;
  if (typeof trackingToken === "string" && trackingToken.length > 0) {
    const base = (ctx.publicBaseUrl ?? "").replace(/\/+$/, "");
    lines.push(`رابط التتبع: ${base}/track/${trackingToken}`);
  }
  const code = notification.payload.confirmationCode;
  if (typeof code === "string" && code.length > 0) {
    lines.push(
      `رمز تأكيد الاستلام: ${code} — أعطه للمندوب عند استلام طلبك فقط.`,
    );
  }
  if (status === "in_transit") {
    lines.push("المندوب في الطريق، يرجى تجهيز مبلغ التحصيل إن وجد.");
  }
  if (status === "failed") {
    lines.push("سنحاول التسليم مرة أخرى، أو تواصل مع المتجر.");
  }
  return lines.join("\n");
}

/**
 * Development provider: writes one structured log line per message
 * and reports success. The confirmation code and tracking token are
 * redacted from the log line — logs must never carry secrets, even
 * in development. NEVER use as the production channel: it marks
 * notifications sent (and the dispatcher scrubs their payloads)
 * without delivering anything to the customer.
 */
export class LogNotificationProvider implements NotificationProvider {
  readonly name = "log";
  private log: (line: string) => void;

  constructor(log: (line: string) => void = (line) => console.log(line)) {
    this.log = log;
  }

  async send(message: NotificationMessage): Promise<void> {
    const redacted = message.text
      .replace(/رمز تأكيد الاستلام: \S+/, "رمز تأكيد الاستلام: [redacted]")
      .replace(/\/track\/\S+/, "/track/[redacted]");
    this.log(
      JSON.stringify({
        ts: new Date().toISOString(),
        kind: "notification",
        provider: this.name,
        notificationId: message.notificationId,
        merchantId: message.merchantId,
        orderId: message.orderId,
        recipientType: message.recipientType,
        templateKey: message.templateKey,
        text: redacted,
      }),
    );
  }
}

export interface NotificationWorkerOptions {
  service: LogisticsService;
  repo: Repository;
  provider: NotificationProvider;
  publicBaseUrl?: string;
  /** Backoff base for failed sends (default 30s, doubling, cap 1h). */
  retryBaseMs?: number;
  maxAttempts?: number;
  limit?: number;
  logger?: ((line: string) => void) | null;
}

export interface NotificationWorker {
  /** One drain pass over due pending notifications. */
  drainOnce(): Promise<{
    attempted: number;
    sent: number;
    failed: number;
    retrying: number;
  }>;
  start(intervalMs: number): void;
  stop(): void;
}

/**
 * Drains the domain outbox through a provider. The sender enriches
 * each record with the order's customer phone and the merchant name
 * (the outbox payload deliberately does not duplicate them).
 */
export function createNotificationWorker(
  options: NotificationWorkerOptions,
): NotificationWorker {
  const { service, repo, provider } = options;
  let timer: ReturnType<typeof setInterval> | null = null;
  let draining = false;

  async function drainOnce() {
    return service.dispatchNotifications(
      async (notification) => {
        const order = await repo.getOrder(notification.orderId);
        if (!order) {
          throw new Error(`Order ${notification.orderId} not found`);
        }
        const merchant = await repo.getMerchant(notification.merchantId);
        await provider.send({
          notificationId: notification.id,
          merchantId: notification.merchantId,
          orderId: notification.orderId,
          recipientType: notification.recipientType,
          recipientPhone:
            notification.recipientType === "customer"
              ? order.customerPhone
              : null,
          templateKey: notification.templateKey,
          text: renderNotification(notification, {
            merchantName: merchant?.name ?? "",
            publicBaseUrl: options.publicBaseUrl,
          }),
          merchantName: merchant?.name ?? "",
          status:
            typeof notification.payload.status === "string"
              ? notification.payload.status
              : undefined,
          requestType:
            typeof notification.payload.requestType === "string"
              ? notification.payload.requestType
              : undefined,
          trackingUrl:
            typeof notification.payload.trackingToken === "string" &&
            notification.payload.trackingToken.length > 0
              ? `${(options.publicBaseUrl ?? "").replace(/\/+$/, "")}/track/${notification.payload.trackingToken}`
              : null,
          confirmationCode:
            typeof notification.payload.confirmationCode === "string"
              ? notification.payload.confirmationCode
              : null,
        });
      },
      {
        limit: options.limit ?? 50,
        maxAttempts: options.maxAttempts ?? 5,
        retryBaseMs: options.retryBaseMs ?? 30_000,
      },
    );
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
                kind: "notification_worker_error",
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

/**
 * Generic HTTPS notification provider (G-17): POSTs the rendered
 * message as JSON to an operator-configured endpoint (a WhatsApp/
 * SMS gateway adapter, an internal relay, ...). The endpoint is
 * operator configuration, not merchant input, but the same SSRF
 * hygiene applies: https only (http only when explicitly allowed
 * outside production), no credentials in the URL, redirects not
 * followed, bearer token from env sent as a header and never
 * logged. Non-2xx throws (status only, response body not echoed —
 * it may contain provider-side detail); the outbox dispatcher
 * retries with backoff.
 *
 * Payload: {notificationId, merchantId, orderId, recipientType,
 * recipientPhone, templateKey, text}. `text` may contain the
 * customer confirmation code — the endpoint must be trusted.
 * Idempotency-Key = notificationId so a retry after a timeout can
 * be deduplicated by the receiver.
 */
export interface HttpNotificationProviderOptions {
  endpoint: string;
  bearerToken?: string | null;
  timeoutMs?: number;
  allowHttp?: boolean;
  fetchImpl?: typeof fetch;
}

export class HttpNotificationProvider implements NotificationProvider {
  readonly name = "http";
  private endpoint: URL;
  private bearerToken: string | null;
  private timeoutMs: number;
  private fetchImpl: typeof fetch;

  constructor(options: HttpNotificationProviderOptions) {
    let url: URL;
    try {
      url = new URL(options.endpoint);
    } catch {
      throw new Error("Notification HTTP endpoint must be a valid URL");
    }
    if (
      url.protocol !== "https:" &&
      !(options.allowHttp === true && url.protocol === "http:")
    ) {
      throw new Error(
        "Notification HTTP endpoint must be https:// " +
          "(http:// only with allowHttp outside production)",
      );
    }
    if (url.username || url.password) {
      throw new Error(
        "Notification HTTP endpoint must not contain credentials; use a bearer token",
      );
    }
    this.endpoint = url;
    this.bearerToken = options.bearerToken ?? null;
    this.timeoutMs = options.timeoutMs ?? 10_000;
    this.fetchImpl = options.fetchImpl ?? fetch;
  }

  async send(message: NotificationMessage): Promise<void> {
    const headers: Record<string, string> = {
      "content-type": "application/json",
      "user-agent": "logistics-platform-notifications/1",
      "idempotency-key": message.notificationId,
    };
    if (this.bearerToken) {
      headers.authorization = `Bearer ${this.bearerToken}`;
    }
    const response = await this.fetchImpl(this.endpoint, {
      method: "POST",
      redirect: "manual",
      signal: AbortSignal.timeout(this.timeoutMs),
      headers,
      body: JSON.stringify({
        notificationId: message.notificationId,
        merchantId: message.merchantId,
        orderId: message.orderId,
        recipientType: message.recipientType,
        recipientPhone: message.recipientPhone,
        templateKey: message.templateKey,
        text: message.text,
      }),
    });
    await response.arrayBuffer().catch(() => undefined);
    if (response.status < 200 || response.status >= 300) {
      throw new Error(
        `Notification endpoint returned HTTP ${response.status}`,
      );
    }
  }
}

/**
 * Provider selection from config (log|none|http). Returns null for
 * "none" — the worker stays off and outbox rows accumulate unsent
 * rather than being marked delivered.
 */
export function createNotificationProvider(config: {
  notificationProvider: "log" | "none" | "http";
  notificationHttpUrl?: string | null;
  notificationHttpToken?: string | null;
  notificationHttpTimeoutMs?: number;
  notificationAllowHttp?: boolean;
  logger?: (line: string) => void;
  fetchImpl?: typeof fetch;
}): NotificationProvider | null {
  switch (config.notificationProvider) {
    case "none":
      return null;
    case "log":
      return new LogNotificationProvider(config.logger);
    case "http": {
      if (!config.notificationHttpUrl) {
        throw new Error(
          "NOTIFICATION_HTTP_URL is required when NOTIFICATION_PROVIDER=http",
        );
      }
      return new HttpNotificationProvider({
        endpoint: config.notificationHttpUrl,
        bearerToken: config.notificationHttpToken ?? null,
        timeoutMs: config.notificationHttpTimeoutMs,
        allowHttp: config.notificationAllowHttp,
        fetchImpl: config.fetchImpl,
      });
    }
  }
}
