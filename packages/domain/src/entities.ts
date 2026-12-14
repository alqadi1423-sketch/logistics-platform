import type { GeoPoint } from "./geo.ts";
import type { OrderStatus } from "./order.ts";

export type { GeoPoint };

export type Role =
  | "platform_admin"
  | "merchant_manager"
  | "merchant_staff"
  | "driver";

export type MerchantStatus = "active" | "suspended";
/** How the merchant arrived: admin/pilot onboarding or self-service. */
export type MerchantOrigin = "admin" | "self_service";

/** Merchant business profile (Phase F settings). */
export interface MerchantProfile {
  phone: string | null;
  city: string | null;
  /** Logo image URL placeholder; upload/storage is a later decision. */
  logoUrl: string | null;
}

/** Merchant notification toggles (Phase F); all default to true. */
export interface MerchantNotificationPreferences {
  /** Status updates sent to the end customer. */
  customerOrderUpdates: boolean;
  /** Outcome alerts (delivered/failed/returned/cancelled) to merchant. */
  merchantOutcomeAlerts: boolean;
}

/** A tenant. Every operational record belongs to exactly one merchant. */
export interface Merchant {
  id: string;
  name: string;
  createdAt: string;
  /** Phase F. Absent on pre-Phase-F records = "active". */
  status?: MerchantStatus;
  suspendedAt?: string | null;
  suspensionReason?: string | null;
  /** Absent on pre-Phase-F records = "admin" (pilot onboarding). */
  origin?: MerchantOrigin;
  profile?: MerchantProfile;
  notificationPreferences?: MerchantNotificationPreferences;
}

export function merchantStatus(merchant: Merchant): MerchantStatus {
  return merchant.status === "suspended" ? "suspended" : "active";
}

export function merchantProfile(merchant: Merchant): MerchantProfile {
  return {
    phone: merchant.profile?.phone ?? null,
    city: merchant.profile?.city ?? null,
    logoUrl: merchant.profile?.logoUrl ?? null,
  };
}

export function merchantNotificationPreferences(
  merchant: Merchant,
): MerchantNotificationPreferences {
  return {
    customerOrderUpdates:
      merchant.notificationPreferences?.customerOrderUpdates !== false,
    merchantOutcomeAlerts:
      merchant.notificationPreferences?.merchantOutcomeAlerts !== false,
  };
}

// ---- Commercial: plans, subscriptions, invoices (Phase F) -----------

/** Plan limits; null = unlimited. */
export interface PlanLimits {
  maxDrivers: number | null;
  maxOrdersPerMonth: number | null;
  maxStaffSeats: number | null;
}

/**
 * A subscription plan. Seeded defaults are editable data with
 * monthlyPriceMinor = 0 and pricePlaceholder = true: real pricing is
 * an owner decision that has NOT been made yet (docs/BILLING.md).
 */
export interface Plan {
  id: string;
  slug: string;
  name: string;
  /** Monthly price, integer minor units (halalas). */
  monthlyPriceMinor: number;
  currency: string;
  /** True while the price is a 0 placeholder awaiting owner pricing. */
  pricePlaceholder: boolean;
  limits: PlanLimits;
  /** Plan given to self-service signups for their trial. */
  isDefault: boolean;
  active: boolean;
  createdAt: string;
  updatedAt: string;
}

export type SubscriptionStatus =
  | "trial"
  | "active"
  | "past_due"
  | "cancelled";

/**
 * One subscription per merchant. Merchants created by a platform
 * admin (pilot onboarding) may have NO subscription: they are
 * unrestricted until an admin assigns a plan. Self-service signups
 * always start on a trial subscription.
 *
 * Billing periods are calendar months (UTC). Plan changes take
 * effect immediately with NO proration and no credit/refund for the
 * current period; the next invoice uses the new plan's price
 * (documented rule, docs/BILLING.md).
 */
export interface Subscription {
  id: string;
  merchantId: string;
  planId: string;
  status: SubscriptionStatus;
  trialEndsAt: string | null;
  currentPeriodStart: string;
  currentPeriodEnd: string;
  cancelledAt: string | null;
  /**
   * Cancellation requested: access continues until currentPeriodEnd,
   * then refresh moves the subscription to "cancelled" (no invoice).
   */
  cancelAtPeriodEnd?: boolean;
  createdAt: string;
  updatedAt: string;
}

export type InvoiceStatus = "draft" | "issued" | "paid" | "void";

export interface InvoiceLine {
  description: string;
  quantity: number;
  unitAmountMinor: number;
  amountMinor: number;
}

/**
 * A subscription invoice. Amounts are integer minor units.
 * vatRateBps defaults to 0: the VAT rate/treatment (and ZATCA
 * e-invoicing) is an owner/legal decision not yet made. Payment is
 * recorded manually by a platform admin until a gateway is chosen
 * (docs/BILLING.md).
 */
export interface Invoice {
  id: string;
  /** Human-facing sequential number, e.g. INV-202612-0001. */
  number: string;
  merchantId: string;
  subscriptionId: string;
  planId: string;
  periodStart: string;
  periodEnd: string;
  lines: InvoiceLine[];
  subtotalMinor: number;
  /** VAT rate in basis points (1500 = 15%); 0 = placeholder. */
  vatRateBps: number;
  vatMinor: number;
  totalMinor: number;
  currency: string;
  status: InvoiceStatus;
  issuedAt: string | null;
  dueAt: string | null;
  paidAt: string | null;
  /** e.g. "manual_transfer"; null until paid. Gateway later. */
  paymentMethod: string | null;
  paymentReference: string | null;
  note: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface User {
  id: string;
  /** Null only for platform_admin, who belongs to no merchant. */
  merchantId: string | null;
  name: string;
  email: string;
  role: Role;
  /** Set true only via the email-verification token flow (Phase B). */
  emailVerified?: boolean;
  createdAt: string;
}

export interface Driver {
  id: string;
  merchantId: string;
  /** The login user (role "driver") behind this driver profile. */
  userId: string;
  name: string;
  phone: string;
  vehicle: string | null;
  active: boolean;
  /**
   * Location-sharing opt-in (Phase D). Defaults to false; the driver
   * turns it on explicitly in the driver view and can turn it off at
   * any time. Location updates are refused while it is off. Only the
   * last known point is kept — no track history.
   */
  locationSharing?: boolean;
  createdAt: string;
}

export interface OrderItem {
  description: string;
  quantity: number;
}

export interface Order {
  id: string;
  merchantId: string;
  customerName: string;
  customerPhone: string;
  pickupAddress: string;
  dropoffAddress: string;
  /** Optional WGS84 coordinates for pickup/dropoff (Phase D). */
  pickupLocation?: GeoPoint | null;
  dropoffLocation?: GeoPoint | null;
  items: OrderItem[];
  /**
   * Merchant's own reference from their store system (integrations).
   * Optional; unique per merchant when present, so a store can look
   * the order up and cannot double-create it by retrying.
   */
  externalRef?: string | null;
  weightGrams: number | null;
  /** Cash to collect on delivery, integer minor units (halalas). */
  codAmountMinor: number;
  status: OrderStatus;
  driverId: string | null;
  /** Unguessable token for the public customer tracking page. */
  trackingToken: string;
  /**
   * SHA-256 hash of the customer confirmation code. The plaintext code
   * is only ever sent to the customer (via the notification outbox);
   * it is never stored on the order.
   */
  confirmationCodeHash: string;
  createdBy: string;
  createdAt: string;
  updatedAt: string;
}

/** Append-only audit record of every order status change. */
export interface OrderStatusEvent {
  id: string;
  merchantId: string;
  orderId: string;
  fromStatus: OrderStatus | null;
  toStatus: OrderStatus;
  actorId: string;
  note: string | null;
  at: string;
}

export type ProofType = "confirmation_code" | "photo";

/** Proof that an order was handed to the customer. Append-only. */
export interface ProofOfDelivery {
  id: string;
  merchantId: string;
  orderId: string;
  driverId: string;
  type: ProofType;
  /** Storage reference of the delivery photo; null for code proof. */
  photoRef: string | null;
  at: string;
}

/**
 * Cash collected by the driver at delivery. Amounts are integer minor
 * units. A partial collection is explicit: `partial` is true and
 * `outstandingMinor` tracks what the customer still owes.
 */
export interface CodCollection {
  id: string;
  merchantId: string;
  orderId: string;
  driverId: string;
  expectedMinor: number;
  collectedMinor: number;
  outstandingMinor: number;
  partial: boolean;
  at: string;
}

export type NotificationRecipient = "customer" | "merchant";
export type NotificationStatus = "pending" | "sent" | "failed";

/**
 * Channel-agnostic notification outbox record. Every order status
 * change enqueues records here; a dispatcher delivers them through an
 * injected sender (SMS/WhatsApp/email adapters live outside domain).
 * Payloads may contain sensitive values (e.g. the confirmation code);
 * the dispatcher scrubs them after a successful send.
 */
export interface Notification {
  id: string;
  merchantId: string;
  orderId: string;
  recipientType: NotificationRecipient;
  templateKey: string;
  payload: Record<string, string | number>;
  status: NotificationStatus;
  attempts: number;
  lastError: string | null;
  createdAt: string;
  sentAt: string | null;
  /**
   * Earliest time the dispatcher may retry after a failure
   * (exponential backoff, Phase D). Null/absent = due immediately.
   */
  nextAttemptAt?: string | null;
}

/** Last known location of a driver, scoped to their merchant. */
export interface DriverLocation {
  driverId: string;
  merchantId: string;
  lat: number;
  lng: number;
  at: string;
}

/**
 * Cash a driver hands back to the merchant. Append-only: a mistake is
 * corrected by a new record, never by editing or deleting. Recorded
 * by the merchant manager who received the cash.
 */
export interface CodHandover {
  id: string;
  merchantId: string;
  driverId: string;
  amountMinor: number;
  recordedBy: string;
  note: string | null;
  at: string;
}

export type ReturnStatus = "pending" | "confirmed";

/**
 * A returned order on its way back to the merchant. Created when the
 * order is marked returned; stays pending until a manager confirms
 * the goods were physically received back.
 */
export interface OrderReturn {
  id: string;
  merchantId: string;
  orderId: string;
  driverId: string | null;
  reportedBy: string;
  reason: string;
  conditionNote: string | null;
  status: ReturnStatus;
  createdAt: string;
  receivedBackAt: string | null;
  confirmedBy: string | null;
}

export type AuditAction =
  | "cod_collected"
  | "cod_handed_over"
  | "return_confirmed"
  // Integrations: API keys and webhooks.
  | "api_key_created"
  | "api_key_revoked"
  | "webhook_created"
  | "webhook_updated"
  | "webhook_deleted"
  | "webhook_auto_disabled"
  // Phase F platform-admin actions.
  | "merchant_suspended"
  | "merchant_reactivated"
  | "trial_extended"
  | "plan_changed"
  | "subscription_cancelled"
  | "subscription_reactivated"
  | "plan_created"
  | "plan_updated"
  | "invoice_generated"
  | "invoice_issued"
  | "invoice_paid"
  | "invoice_voided";

/**
 * Append-only audit entry for money movements, return confirmations,
 * and platform-admin commercial actions. merchantId is null only for
 * platform-level actions (plan catalogue edits).
 */
export interface AuditEntry {
  id: string;
  merchantId: string | null;
  actorId: string;
  action: AuditAction;
  orderId: string | null;
  driverId: string | null;
  amountMinor: number | null;
  note: string | null;
  at: string;
}

// ---- Integrations: merchant API keys and webhooks -------------------

/** What a merchant API key may do. Nothing else is reachable by key. */
export type ApiKeyScope = "orders:read" | "orders:write" | "reports:read";

export const API_KEY_SCOPES: readonly ApiKeyScope[] = [
  "orders:read",
  "orders:write",
  "reports:read",
];

/**
 * A merchant API key for store integrations. The plaintext secret
 * (`lk_...`) is shown exactly once at creation; only its SHA-256
 * hash is stored. `prefix` is the non-secret head of the secret so
 * the merchant can identify which key is which in lists and logs.
 * A key is scoped to exactly one merchant and to its scopes; it is
 * not a user and cannot act as one.
 */
export interface ApiKey {
  id: string;
  merchantId: string;
  name: string;
  /** Non-secret identifier head of the secret, e.g. "lk_a1b2c3d4". */
  prefix: string;
  /** SHA-256 hex of the full secret. Never returned over HTTP. */
  keyHash: string;
  scopes: ApiKeyScope[];
  createdBy: string;
  createdAt: string;
  lastUsedAt: string | null;
  revokedAt: string | null;
}

/** API-key view safe to return: no hash, no secret. */
export type ApiKeyView = Omit<ApiKey, "keyHash">;

export function apiKeyView(key: ApiKey): ApiKeyView {
  const { keyHash: _keyHash, ...view } = key;
  return view;
}

/** Events a merchant can subscribe a webhook endpoint to. */
export type WebhookEventType =
  | "order.created"
  | "order.status_changed"
  | "order.delivered"
  | "order.failed"
  | "cod.handed_over";

export const WEBHOOK_EVENT_TYPES: readonly WebhookEventType[] = [
  "order.created",
  "order.status_changed",
  "order.delivered",
  "order.failed",
  "cod.handed_over",
];

/**
 * A merchant webhook endpoint. `secret` signs every delivery
 * (HMAC-SHA256); unlike an API key it cannot be stored only as a
 * hash, because the server must compute the signature. It is shown
 * once at creation and never returned again; the database file must
 * be protected like a credential store (docs/API.md). An endpoint
 * that keeps failing is auto-disabled (enabled=false with
 * disabledReason set) until the manager re-enables it.
 */
export interface WebhookEndpoint {
  id: string;
  merchantId: string;
  url: string;
  events: WebhookEventType[];
  /** Signing secret (`whsec_...`). Never returned after creation. */
  secret: string;
  enabled: boolean;
  disabledReason: string | null;
  /** Exhausted deliveries in a row; reset by any success. */
  consecutiveFailures: number;
  createdBy: string;
  createdAt: string;
  updatedAt: string;
}

/** Webhook view safe to return: no signing secret. */
export type WebhookEndpointView = Omit<WebhookEndpoint, "secret">;

export function webhookEndpointView(
  endpoint: WebhookEndpoint,
): WebhookEndpointView {
  const { secret: _secret, ...view } = endpoint;
  return view;
}

export type WebhookDeliveryStatus = "pending" | "delivered" | "failed";

/**
 * One webhook delivery attempt series (outbox-style, like
 * notifications). Payload is the exact JSON body sent; it never
 * contains tracking tokens or confirmation codes. Retries use
 * exponential backoff until attempts are exhausted, then the
 * delivery is failed and counts toward auto-disable.
 */
export interface WebhookDelivery {
  id: string;
  merchantId: string;
  endpointId: string;
  /** Subscribed event, or "webhook.test" for the test ping. */
  event: WebhookEventType | "webhook.test";
  payload: Record<string, unknown>;
  status: WebhookDeliveryStatus;
  attempts: number;
  lastError: string | null;
  lastStatusCode: number | null;
  nextAttemptAt: string | null;
  createdAt: string;
  deliveredAt: string | null;
}
