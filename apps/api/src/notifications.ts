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
 * provider. The only provider today is log-only (development); a
 * real WhatsApp/SMS provider is an owner decision with per-message
 * cost — see docs/NOTIFICATIONS.md. Until then the worker is off in
 * production so outbox rows (which carry the confirmation code)
 * accumulate instead of being marked sent and scrubbed.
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

const STATUS_AR: Record<string, string> = {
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
  if (notification.recipientType === "merchant") {
    return `تنبيه متجر ${ctx.merchantName}: الطلب ${shortOrder} — ${statusAr}.`;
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
