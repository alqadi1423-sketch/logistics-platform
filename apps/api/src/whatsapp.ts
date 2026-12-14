import { createHmac, timingSafeEqual } from "node:crypto";
import {
  STATUS_AR,
  type NotificationMessage,
  type NotificationProvider,
} from "./notifications.ts";

/**
 * Official WhatsApp provider adapter (Meta WhatsApp Cloud API),
 * behind the existing NotificationProvider abstraction.
 *
 * OFF by default: it is constructed only when the operator sets
 * NOTIFICATION_PROVIDER=whatsapp plus the WHATSAPP_* variables
 * (see config.ts / docs/NOTIFICATIONS.md). No account, token, or
 * approved template is bundled; enabling it is an owner decision
 * with per-message cost. Secrets come from env only, are sent as
 * an Authorization header to graph.facebook.com, and are never
 * logged or echoed in errors.
 *
 * Messages are Meta *template* messages (required to start a
 * conversation outside the 24h customer-service window): the
 * outbox templateKey + recipientType selects an Arabic template
 * whose positional body parameters are filled from the structured
 * NotificationMessage fields. Template names are
 * `${WHATSAPP_TEMPLATE_PREFIX}${name}` and must exist, approved,
 * in the operator's WhatsApp Business account in the configured
 * language (default `ar`) with exactly the documented parameter
 * count — see docs/NOTIFICATIONS.md for the template texts.
 *
 * Cost guard: a persisted daily counter caps accepted sends at
 * WHATSAPP_DAILY_MESSAGE_CAP per calendar day (configured
 * timezone). At the cap, sending stops: the notification is
 * deferred to the next day WITHOUT consuming a retry attempt
 * (error carries deferUntilMs; see dispatchNotifications) and one
 * `whatsapp_daily_cap_reached` alert event is emitted per day.
 *
 * Delivery-status callbacks arrive on the webhook route in
 * server.ts, verified with the app secret
 * (x-hub-signature-256, HMAC-SHA256 of the raw body) and matched
 * to sends by provider message id / biz_opaque_callback_data.
 */

export interface WhatsAppConfig {
  accessToken: string;
  phoneNumberId: string;
  appSecret: string;
  webhookVerifyToken: string;
  apiVersion: string;
  templateLanguage: string;
  templatePrefix: string;
  dailyMessageCap: number;
  /** IANA timezone defining the cap day (default Asia/Riyadh). */
  capTimezone: string;
  defaultCountryCode: string;
  /** Optional destination for merchant alerts (E.164-ish). */
  merchantPhone: string | null;
  timeoutMs: number;
}

/** Template name (before prefix) + body parameter meanings. */
export const WHATSAPP_TEMPLATES: Record<
  string,
  { parameters: string[] }
> = {
  order_new: {
    parameters: ["merchantName", "orderShortId", "trackingUrl", "confirmationCode"],
  },
  order_assigned: { parameters: ["merchantName", "orderShortId", "statusAr"] },
  order_picked_up: { parameters: ["merchantName", "orderShortId", "statusAr"] },
  order_in_transit: { parameters: ["merchantName", "orderShortId", "statusAr"] },
  order_delivered: { parameters: ["merchantName", "orderShortId", "statusAr"] },
  order_failed: { parameters: ["merchantName", "orderShortId", "statusAr"] },
  order_returned: { parameters: ["merchantName", "orderShortId", "statusAr"] },
  order_cancelled: { parameters: ["merchantName", "orderShortId", "statusAr"] },
  customer_request_approved: {
    parameters: ["merchantName", "orderShortId", "requestTypeAr"],
  },
  customer_request_rejected: {
    parameters: ["merchantName", "orderShortId", "requestTypeAr"],
  },
  merchant_order_delivered: {
    parameters: ["merchantName", "orderShortId", "statusAr"],
  },
  merchant_order_failed: {
    parameters: ["merchantName", "orderShortId", "statusAr"],
  },
  merchant_order_returned: {
    parameters: ["merchantName", "orderShortId", "statusAr"],
  },
  merchant_order_cancelled: {
    parameters: ["merchantName", "orderShortId", "statusAr"],
  },
  merchant_customer_request: {
    parameters: ["merchantName", "orderShortId", "requestTypeAr"],
  },
};

const REQUEST_TYPE_AR: Record<string, string> = {
  reschedule: "تغيير موعد التوصيل",
  address_note: "ملاحظة على العنوان",
  delivery_instructions: "تعليمات التوصيل",
};

/** Template for one message, or null when the key has no template. */
export function whatsappTemplateFor(
  message: NotificationMessage,
): { name: string; parameters: string[] } | null {
  const shortOrder = message.orderId.slice(0, 8);
  const merchantName = message.merchantName ?? "";
  const statusAr =
    STATUS_AR[message.status ?? ""] ?? message.status ?? message.templateKey;
  const requestTypeAr =
    REQUEST_TYPE_AR[message.requestType ?? ""] ?? message.requestType ?? "";
  let name: string;
  let parameters: string[];
  if (message.recipientType === "merchant") {
    name =
      message.templateKey === "customer_request"
        ? "merchant_customer_request"
        : `merchant_${message.templateKey}`;
    parameters =
      message.templateKey === "customer_request"
        ? [merchantName, shortOrder, requestTypeAr]
        : [merchantName, shortOrder, statusAr];
  } else if (message.templateKey === "order_new") {
    name = "order_new";
    parameters = [
      merchantName,
      shortOrder,
      message.trackingUrl || "—",
      message.confirmationCode || "—",
    ];
  } else if (
    message.templateKey === "customer_request_approved" ||
    message.templateKey === "customer_request_rejected"
  ) {
    name = message.templateKey;
    parameters = [merchantName, shortOrder, requestTypeAr];
  } else {
    name = message.templateKey;
    parameters = [merchantName, shortOrder, statusAr];
  }
  if (!(name in WHATSAPP_TEMPLATES)) return null;
  // Meta rejects empty body parameters.
  return { name, parameters: parameters.map((p) => (p.trim() ? p : "—")) };
}

/**
 * Normalizes a stored phone to the digits-only international form
 * the Cloud API expects (no +, no leading 00). A local number
 * starting with 0 gets the configured default country code
 * (e.g. 05xxxxxxxx -> 9665xxxxxxxx with the Saudi default).
 * Returns null when the result is not a plausible E.164 number.
 */
export function normalizeWhatsAppPhone(
  raw: string | null | undefined,
  defaultCountryCode: string,
): string | null {
  if (!raw) return null;
  let digits = raw.replace(/[^\d]/g, "");
  if (digits.startsWith("00")) digits = digits.slice(2);
  if (digits.startsWith("0")) digits = defaultCountryCode + digits.slice(1);
  if (!/^[1-9]\d{6,14}$/.test(digits)) return null;
  return digits;
}

/** Calendar day (YYYY-MM-DD) of `now` in the cap timezone. */
export function capDayKey(now: Date, timezone: string): string {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: timezone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(now);
}

/** Epoch ms of the next midnight in the cap timezone after `now`. */
export function nextCapDayStartMs(now: Date, timezone: string): number {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: timezone,
    hourCycle: "h23",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  }).formatToParts(now);
  const get = (type: string) =>
    Number(parts.find((part) => part.type === type)?.value ?? 0);
  // Wall-clock time in the timezone, re-interpreted as UTC, gives
  // the zone offset at `now`; next local midnight in UTC terms is
  // then corrected by that offset (off by at most a DST shift,
  // which only moves the deferral slightly, never before midnight
  // of the following day in fixed-offset zones such as Riyadh).
  const wallAsUtc = Date.UTC(
    get("year"), get("month") - 1, get("day"),
    get("hour"), get("minute"), get("second"),
  );
  const offsetMs = wallAsUtc - Math.floor(now.getTime() / 1000) * 1000;
  const nextMidnightWall = Date.UTC(get("year"), get("month") - 1, get("day") + 1);
  return nextMidnightWall - offsetMs;
}

/**
 * Daily-cap + delivery-record persistence. The server backs this
 * with SQLite; tests use the in-memory implementation. All
 * operations must be atomic enough that two sends cannot both
 * reserve the last slot.
 */
export interface WhatsAppStore {
  /** Reserve one send slot for `day`; false = cap reached. */
  tryReserve(day: string, cap: number): boolean;
  /** Give a reserved slot back (definite send failure). */
  release(day: string): void;
  /** True only the first time per day (alert deduplication). */
  markCapAlerted(day: string): boolean;
  recordDelivery(delivery: {
    providerMessageId: string;
    notificationId: string;
    merchantId: string;
    orderId: string;
    recipientPhone: string;
    templateName: string;
    at: string;
  }): void;
  /** Apply a webhook status; returns false for unknown messages. */
  updateDeliveryStatus(
    providerMessageId: string,
    status: string,
    errorCode: string | null,
    at: string,
  ): boolean;
}

export function createMemoryWhatsAppStore(): WhatsAppStore & {
  counts: Map<string, number>;
  deliveries: Map<string, any>;
} {
  const counts = new Map<string, number>();
  const alerted = new Set<string>();
  const deliveries = new Map<string, any>();
  return {
    counts,
    deliveries,
    tryReserve(day, cap) {
      const count = counts.get(day) ?? 0;
      if (count >= cap) return false;
      counts.set(day, count + 1);
      return true;
    },
    release(day) {
      counts.set(day, Math.max(0, (counts.get(day) ?? 0) - 1));
    },
    markCapAlerted(day) {
      if (alerted.has(day)) return false;
      alerted.add(day);
      return true;
    },
    recordDelivery(delivery) {
      deliveries.set(delivery.providerMessageId, {
        ...delivery,
        status: "sent",
        errorCode: null,
        updatedAt: delivery.at,
      });
    },
    updateDeliveryStatus(providerMessageId, status, errorCode, at) {
      const existing = deliveries.get(providerMessageId);
      if (!existing) {
        deliveries.set(providerMessageId, {
          providerMessageId,
          status,
          errorCode,
          updatedAt: at,
        });
        return false;
      }
      existing.status = status;
      existing.errorCode = errorCode;
      existing.updatedAt = at;
      return true;
    },
  };
}

/** Cap reached: defer, do not burn a retry attempt. */
export class WhatsAppDailyCapError extends Error {
  deferUntilMs: number;
  constructor(day: string, cap: number, deferUntilMs: number) {
    super(
      `WhatsApp daily message cap reached (${cap} on ${day}); ` +
        "sending stopped until the next day",
    );
    this.name = "WhatsAppDailyCapError";
    this.deferUntilMs = deferUntilMs;
  }
}

export interface WhatsAppProviderOptions {
  config: WhatsAppConfig;
  store: WhatsAppStore;
  fetchImpl?: typeof fetch;
  now?: () => Date;
  /** Structured alert/info lines; never receives secrets or text. */
  logger?: ((line: string) => void) | null;
}

export class WhatsAppNotificationProvider implements NotificationProvider {
  readonly name = "whatsapp";
  private config: WhatsAppConfig;
  private store: WhatsAppStore;
  private fetchImpl: typeof fetch;
  private now: () => Date;
  private logger: ((line: string) => void) | null;

  constructor(options: WhatsAppProviderOptions) {
    this.config = options.config;
    this.store = options.store;
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.now = options.now ?? (() => new Date());
    this.logger = options.logger ?? null;
  }

  async send(message: NotificationMessage): Promise<void> {
    const template = whatsappTemplateFor(message);
    if (!template) {
      throw new Error(
        `No WhatsApp template mapped for ${message.templateKey}`,
      );
    }
    const rawPhone =
      message.recipientType === "merchant"
        ? this.config.merchantPhone
        : message.recipientPhone;
    const phone = normalizeWhatsAppPhone(
      rawPhone,
      this.config.defaultCountryCode,
    );
    if (!phone) {
      // Merchant alerts have no destination until the operator
      // sets WHATSAPP_MERCHANT_PHONE; customer phones that cannot
      // be normalized would be rejected by Meta anyway. Failing
      // loudly (visible in the outbox) beats a fake "sent".
      throw new Error(
        message.recipientType === "merchant"
          ? "No WhatsApp destination for merchant alerts (set WHATSAPP_MERCHANT_PHONE)"
          : "Customer phone is not a valid international number for WhatsApp",
      );
    }
    const now = this.now();
    const day = capDayKey(now, this.config.capTimezone);
    if (!this.store.tryReserve(day, this.config.dailyMessageCap)) {
      if (this.store.markCapAlerted(day)) {
        this.logger?.(
          JSON.stringify({
            ts: now.toISOString(),
            kind: "whatsapp_daily_cap_reached",
            level: "alert",
            day,
            cap: this.config.dailyMessageCap,
            timezone: this.config.capTimezone,
          }),
        );
      }
      throw new WhatsAppDailyCapError(
        day,
        this.config.dailyMessageCap,
        nextCapDayStartMs(now, this.config.capTimezone),
      );
    }
    const templateName = `${this.config.templatePrefix}${template.name}`;
    let response: Response;
    try {
      response = await this.fetchImpl(
        `https://graph.facebook.com/${this.config.apiVersion}/` +
          `${this.config.phoneNumberId}/messages`,
        {
          method: "POST",
          redirect: "manual",
          signal: AbortSignal.timeout(this.config.timeoutMs),
          headers: {
            "content-type": "application/json",
            authorization: `Bearer ${this.config.accessToken}`,
          },
          body: JSON.stringify({
            messaging_product: "whatsapp",
            recipient_type: "individual",
            to: phone,
            type: "template",
            // Correlates status webhooks back to the outbox row.
            biz_opaque_callback_data: message.notificationId,
            template: {
              name: templateName,
              language: { code: this.config.templateLanguage },
              components: [
                {
                  type: "body",
                  parameters: template.parameters.map((text) => ({
                    type: "text",
                    text,
                  })),
                },
              ],
            },
          }),
        },
      );
    } catch (error) {
      // Network/timeout: Meta may or may not have accepted (and
      // charged) the message, so the reserved slot stays counted
      // (conservative for cost) and the outbox retry may duplicate
      // the message — the Cloud API has no idempotency key.
      throw new Error(
        `WhatsApp Cloud API request failed (${
          error instanceof Error ? error.name : "network error"
        })`,
      );
    }
    const bodyText = await response.text().catch(() => "");
    if (response.status < 200 || response.status >= 300) {
      // Definite rejection: not charged, give the slot back. Only
      // Meta's numeric error code is surfaced — never the response
      // body, which can echo the recipient number.
      this.store.release(day);
      let code = "";
      try {
        const parsed = JSON.parse(bodyText);
        if (parsed?.error?.code !== undefined) {
          code = ` (Meta error ${String(parsed.error.code)})`;
        }
      } catch {
        // Non-JSON error body: status alone is enough.
      }
      throw new Error(
        `WhatsApp Cloud API returned HTTP ${response.status}${code}`,
      );
    }
    let providerMessageId: string | null = null;
    try {
      const parsed = JSON.parse(bodyText);
      providerMessageId = parsed?.messages?.[0]?.id ?? null;
    } catch {
      // Accepted but unparseable: still sent; status callbacks
      // simply cannot be matched to this row.
    }
    if (providerMessageId) {
      this.store.recordDelivery({
        providerMessageId: String(providerMessageId),
        notificationId: message.notificationId,
        merchantId: message.merchantId,
        orderId: message.orderId,
        recipientPhone: phone,
        templateName,
        at: now.toISOString(),
      });
    }
  }
}

/**
 * Verifies Meta's x-hub-signature-256 header:
 * `sha256=<hex HMAC-SHA256(appSecret, rawBody)>`, constant-time.
 */
export function verifyWhatsAppSignature(
  appSecret: string,
  rawBody: string,
  header: string | undefined,
): boolean {
  if (!header || !header.startsWith("sha256=")) return false;
  const given = header.slice("sha256=".length);
  if (!/^[0-9a-f]{64}$/.test(given)) return false;
  const expected = createHmac("sha256", appSecret)
    .update(rawBody, "utf8")
    .digest("hex");
  return timingSafeEqual(Buffer.from(given), Buffer.from(expected));
}

export interface WhatsAppStatusUpdate {
  providerMessageId: string;
  status: string;
  errorCode: string | null;
  at: string;
  notificationId: string | null;
}

const KNOWN_STATUSES = new Set(["sent", "delivered", "read", "failed"]);

/**
 * Extracts delivery-status updates from a Cloud API webhook
 * payload (entry[].changes[].value.statuses[]). Unknown shapes
 * and inbound-message events yield no updates; the caller still
 * acknowledges with 200 so Meta does not retry-storm. Recipient
 * numbers in the payload are deliberately not propagated.
 */
export function parseWhatsAppStatusUpdates(
  payload: unknown,
): WhatsAppStatusUpdate[] {
  const updates: WhatsAppStatusUpdate[] = [];
  const entries = (payload as any)?.entry;
  if (!Array.isArray(entries)) return updates;
  for (const entry of entries) {
    const changes = Array.isArray(entry?.changes) ? entry.changes : [];
    for (const change of changes) {
      const statuses = change?.value?.statuses;
      if (!Array.isArray(statuses)) continue;
      for (const status of statuses) {
        if (
          typeof status?.id !== "string" ||
          !KNOWN_STATUSES.has(status?.status)
        ) {
          continue;
        }
        const ts = Number(status.timestamp);
        updates.push({
          providerMessageId: status.id,
          status: status.status,
          errorCode:
            Array.isArray(status.errors) &&
            status.errors[0]?.code !== undefined
              ? String(status.errors[0].code)
              : null,
          at: Number.isFinite(ts)
            ? new Date(ts * 1000).toISOString()
            : new Date().toISOString(),
          notificationId:
            typeof status.biz_opaque_callback_data === "string"
              ? status.biz_opaque_callback_data
              : null,
        });
      }
    }
  }
  return updates;
}
