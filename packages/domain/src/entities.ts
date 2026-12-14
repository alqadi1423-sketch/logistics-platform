import type { GeoPoint } from "./geo.ts";
import type { OrderStatus } from "./order.ts";
import type {
  DeliveryFeePolicy,
  DriverPayPolicy,
} from "./pricing.ts";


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
  /**
   * Tax identity (Wave 3, G-31 preparation). All null until the
   * merchant supplies them; VAT/ZATCA treatment itself is an
   * owner/legal decision (Q-013) — these fields only let invoices
   * snapshot buyer identity once that decision lands.
   */
  legalName?: string | null;
  vatNumber?: string | null;
  commercialRegistrationNumber?: string | null;
}

/**
 * New-merchant onboarding wizard progress (Wave 6). Stored on the
 * merchant record so the wizard is resumable across devices and
 * sessions; every step is optional and skippable. Absent on older
 * records = not started.
 */
export const ONBOARDING_STEPS = ["branch", "zone", "driver", "pricing"] as const;
export type OnboardingStep = (typeof ONBOARDING_STEPS)[number];
export type OnboardingStepStatus = "pending" | "done" | "skipped";
export interface MerchantOnboarding {
  steps: Record<OnboardingStep, OnboardingStepStatus>;
  /** Step the wizard resumes on; null once finished. */
  currentStep: OnboardingStep | null;
  /** Set when every step is done/skipped or the manager finishes. */
  completedAt: string | null;
  /** Manager hid the reminder banner; wizard stays reachable. */
  dismissedAt: string | null;
  updatedAt: string | null;
}
export function merchantOnboarding(merchant: Merchant): MerchantOnboarding {
  const stored = merchant.onboarding;
  const steps = {} as Record<OnboardingStep, OnboardingStepStatus>;
  for (const step of ONBOARDING_STEPS) {
    const value = stored?.steps?.[step];
    steps[step] =
      value === "done" || value === "skipped" ? value : "pending";
  }
  const current = stored?.currentStep;
  return {
    steps,
    currentStep:
      current && (ONBOARDING_STEPS as readonly string[]).includes(current)
        ? current
        : ONBOARDING_STEPS.find((step) => steps[step] === "pending") ?? null,
    completedAt: stored?.completedAt ?? null,
    dismissedAt: stored?.dismissedAt ?? null,
    updatedAt: stored?.updatedAt ?? null,
  };
}

/** Merchant notification toggles (Phase F); all default to true. */
export interface MerchantNotificationPreferences {
  /** Status updates sent to the end customer. */
  customerOrderUpdates: boolean;
  /** Outcome alerts (delivered/failed/returned/cancelled) to merchant. */
  merchantOutcomeAlerts: boolean;
}

/** Default merchant timezone (Wave 1, G-14): first market is Saudi Arabia. */
export const DEFAULT_MERCHANT_TIMEZONE = "Asia/Riyadh";

/**
 * True for a usable IANA timezone name. Intl is the authority; a
 * bare UTC offset such as "+03:00" is not an IANA name and is
 * rejected even though some Intl implementations accept it.
 */
export function isValidIanaTimezone(value: unknown): value is string {
  if (
    typeof value !== "string" ||
    value.length === 0 ||
    value.length > 64 ||
    !/^[A-Za-z][A-Za-z0-9_+-]*(\/[A-Za-z0-9_+-]+)*$/.test(value)
  ) {
    return false;
  }
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: value });
    return true;
  } catch {
    return false;
  }
}

/** A tenant. Every operational record belongs to exactly one merchant. */
export interface Merchant {
  id: string;
  name: string;
  createdAt: string;
  /**
   * IANA timezone defining the merchant's business day for reports
   * (G-14). Absent on pre-Wave-1 records = DEFAULT_MERCHANT_TIMEZONE.
   * Timestamps themselves stay ISO-8601 UTC everywhere.
   */
  timezone?: string;
  /** Phase F. Absent on pre-Phase-F records = "active". */
  status?: MerchantStatus;
  suspendedAt?: string | null;
  suspensionReason?: string | null;
  /** Absent on pre-Phase-F records = "admin" (pilot onboarding). */
  origin?: MerchantOrigin;
  profile?: MerchantProfile;
  notificationPreferences?: MerchantNotificationPreferences;
  /**
   * Wave 9 (pattern 13): geofence arrival radius in meters.
   * Absent = proposal default 150 (NOT owner-approved); 0 = off.
   * Arrival is recorded once per order and never changes status.
   */
  geofenceRadiusMeters?: number;
  /** Wave 6 onboarding wizard progress; absent = not started. */
  onboarding?: MerchantOnboarding;
}

export function merchantTimezone(merchant: Merchant): string {
  return isValidIanaTimezone(merchant.timezone)
    ? merchant.timezone
    : DEFAULT_MERCHANT_TIMEZONE;
}

export function merchantStatus(merchant: Merchant): MerchantStatus {
  return merchant.status === "suspended" ? "suspended" : "active";
}

export function merchantProfile(merchant: Merchant): MerchantProfile {
  return {
    phone: merchant.profile?.phone ?? null,
    city: merchant.profile?.city ?? null,
    logoUrl: merchant.profile?.logoUrl ?? null,
    legalName: merchant.profile?.legalName ?? null,
    vatNumber: merchant.profile?.vatNumber ?? null,
    commercialRegistrationNumber:
      merchant.profile?.commercialRegistrationNumber ?? null,
  };
}

export const DEFAULT_GEOFENCE_RADIUS_METERS = 150;
export const MAX_GEOFENCE_RADIUS_METERS = 10_000;

export function merchantGeofenceRadiusMeters(merchant: Merchant): number {
  const value = merchant.geofenceRadiusMeters;
  return Number.isInteger(value) && (value as number) >= 0 &&
      (value as number) <= MAX_GEOFENCE_RADIUS_METERS
    ? (value as number)
    : DEFAULT_GEOFENCE_RADIUS_METERS;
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

export type InvoiceStatus =
  | "draft"
  | "issued"
  | "partially_paid"
  | "overdue"
  | "paid"
  | "void";

/** One recorded (possibly partial) payment against an invoice (G-29). */
export interface InvoicePayment {
  id: string;
  amountMinor: number;
  method: string;
  reference: string | null;
  note: string | null;
  recordedBy: string;
  at: string;
}

/**
 * Credit note applied to an invoice (G-29). Append-only: it reduces
 * the invoice balance without editing lines/totals; voiding a credit
 * note is a future reversal record, never a delete.
 */
export interface CreditNote {
  id: string;
  /** Human-facing sequential number, e.g. CN-202612-0001. */
  number: string;
  merchantId: string;
  invoiceId: string;
  amountMinor: number;
  reason: string;
  status: "applied";
  createdBy: string;
  createdAt: string;
  appliedAt: string;
}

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
  /** Wave 2 (G-29): partial payments; absent on older records = []. */
  payments?: InvoicePayment[];
  /** Sum of payments, minor units; absent = paid ? totalMinor : 0. */
  amountPaidMinor?: number;
  /** Sum of applied credit notes, minor units; absent = 0. */
  amountCreditedMinor?: number;
  /** Sum of succeeded refunds, minor units (Wave 3); absent = 0. */
  amountRefundedMinor?: number;
  /**
   * Tax snapshot at creation (Wave 3, G-31 preparation): seller is
   * the platform, buyer is the merchant. Nulls until identities are
   * configured. `qrPayload` is the base64 TLV payload encoded by
   * tax.ts — structure per the commonly documented ZATCA Phase-1
   * QR format, UNVERIFIED against the official source (Q-013).
   */
  tax?: InvoiceTaxSnapshot | null;
  /** When dunning first marked the invoice overdue, else null. */
  overdueAt?: string | null;
  lastDunningReminderAt?: string | null;
  dunningReminderCount?: number;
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
  /**
   * Wave 1 (G-11): false = disabled login. Absent on older records
   * means active. A disabled user cannot act in the domain at all;
   * the API layer must also refuse login/session use (Part B).
   */
  active?: boolean;
  disabledAt?: string | null;
  disabledReason?: string | null;
  createdAt: string;
}

export function userActive(user: User): boolean {
  return user.active !== false;
}

export interface Driver {
  id: string;
  merchantId: string;
  /** The login user (role "driver") behind this driver profile. */
  userId: string;
  name: string;
  phone: string;
  vehicle: string | null;
  /** False = deactivated driver (G-11): no assignment or field work. */
  active: boolean;
  disabledAt?: string | null;
  disabledReason?: string | null;
  /**
   * Location-sharing opt-in (Phase D). Defaults to false; the driver
   * turns it on explicitly in the driver view and can turn it off at
   * any time. Location updates are refused while it is off. Only the
   * last known point is kept; Wave 9 adds a capped, short-retention
   * ping history recorded only while sharing is on (pattern 13).
   */
  locationSharing?: boolean;
  /**
   * Wave 2 (G-28): max concurrently active orders
   * (assigned/picked_up/in_transit/failed). Null/absent = unlimited.
   */
  maxActiveOrders?: number | null;
  /**
   * Wave 7: cap on cash-in-hand (outstanding COD) in minor units.
   * Null/absent = no cap (proposal default OFF, owner decision:
   * whether a cap exists and its value). When set, assignment and
   * delivery collection that would push outstanding over the cap
   * are refused; handovers/adjustments bring it back under.
   */
  codCashLimitMinor?: number | null;
  /**
   * Zones this driver serves. Empty/absent = serves every zone;
   * non-empty restricts assignment of zoned orders to listed zones.
   */
  zoneIds?: string[];
  createdAt: string;
}

/** Delivery zone of one merchant (Wave 2, G-28). */
export interface Zone {
  id: string;
  merchantId: string;
  name: string;
  description: string | null;
  active: boolean;
  createdAt: string;
  updatedAt: string;
}

export type OrderPriority = "low" | "normal" | "high" | "urgent";
export const ORDER_PRIORITIES: readonly OrderPriority[] = [
  "low",
  "normal",
  "high",
  "urgent",
];
export type AssignmentResponse = "pending" | "accepted" | "rejected";

export type OrderItemStatus =
  | "pending"
  | "delivered"
  | "partially_delivered"
  | "returned"
  | "rejected";

/**
 * One order line (Wave 7 parcel depth). `unitAmountMinor` is the
 * per-unit COD value: either every line is priced (and the priced
 * total must equal the order COD, or defines it when COD is
 * omitted) or no line is (legacy unpriced orders). Priced lines are
 * what make partial item delivery exact: expected COD adjusts to
 * the delivered lines only. `id` is assigned at creation
 * ("item-1", ...); legacy lines without one are addressed by the
 * same positional id. Status/deliveredQuantity are set by a
 * (partial) delivery; absent = pending, nothing delivered.
 */
export interface OrderItem {
  description: string;
  quantity: number;
  id?: string;
  unitAmountMinor?: number | null;
  status?: OrderItemStatus;
  deliveredQuantity?: number;
}

/** Parcel measurements (Wave 7). All optional; null = unknown. */
export interface ParcelDetails {
  lengthCm: number | null;
  widthCm: number | null;
  heightCm: number | null;
  /** Declared goods value, minor units (insurance/liability prep). */
  declaredValueMinor: number | null;
  fragile: boolean;
  /**
   * Volumetric weight in grams computed at creation from dimensions
   * with the pricing policy divisor when enabled, else the
   * proposal-default divisor 5000 cm3/kg for display only; null
   * when dimensions are incomplete. Fee use is policy-gated.
   */
  volumetricWeightGrams: number | null;
}

export type CustomerRequestType =
  | "reschedule"
  | "address_note"
  | "delivery_instructions";
export type CustomerRequestStatus = "pending" | "approved" | "rejected";

/**
 * Customer self-service request made through the tracking token
 * (Wave 7). The token is the credential; a request changes
 * NOTHING until a merchant manager approves it. Approval applies
 * exactly one effect: reschedule sets the delivery window,
 * address_note sets Order.addressNote, delivery_instructions sets
 * Order.deliveryInstructions — each change-logged and audited.
 */
export interface CustomerRequest {
  id: string;
  type: CustomerRequestType;
  status: CustomerRequestStatus;
  requestedWindowStart: string | null;
  requestedWindowEnd: string | null;
  note: string | null;
  createdAt: string;
  decidedBy: string | null;
  decidedAt: string | null;
  decisionNote: string | null;
}

/**
 * Canonical outcome reason codes (Wave 1, G-10 / BR-031). Closed
 * enum: a failed/returned/cancelled transition records exactly one
 * of these plus an optional free-text note. The list is a starting
 * catalogue pending owner approval (SPEC Q-008); adding a code is a
 * spec change, not a data change.
 */
export const ORDER_REASON_CODES = [
  "customer_unavailable",
  "customer_no_answer",
  "customer_refused",
  "customer_cancelled",
  "address_incorrect",
  "address_incomplete",
  "access_blocked",
  "payment_refused",
  "payment_issue",
  "damaged_goods",
  "wrong_item",
  "out_of_stock",
  "duplicate_order",
  "merchant_cancelled",
  "merchant_recall",
  "vehicle_issue",
  "weather",
  "other",
] as const;

export type OrderReasonCode = (typeof ORDER_REASON_CODES)[number];

/** Which codes are meaningful for each outcome status. */
export const REASON_CODES_BY_STATUS: Record<
  "failed" | "returned" | "cancelled",
  readonly OrderReasonCode[]
> = {
  failed: [
    "customer_unavailable",
    "customer_no_answer",
    "address_incorrect",
    "address_incomplete",
    "access_blocked",
    "payment_refused",
    "vehicle_issue",
    "weather",
    "other",
  ],
  returned: [
    "customer_refused",
    "customer_unavailable",
    "address_incorrect",
    "payment_refused",
    "damaged_goods",
    "wrong_item",
    "merchant_recall",
    "other",
  ],
  cancelled: [
    "customer_cancelled",
    "merchant_cancelled",
    "duplicate_order",
    "out_of_stock",
    "payment_issue",
    "address_incorrect",
    "other",
  ],
};

export function isOrderReasonCode(value: unknown): value is OrderReasonCode {
  return (
    typeof value === "string" &&
    (ORDER_REASON_CODES as readonly string[]).includes(value)
  );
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
  /** Wave 7 parcel measurements; null/absent = not recorded. */
  parcel?: ParcelDetails | null;
  /** Approved customer address note (Wave 7); null = none. */
  addressNote?: string | null;
  /** Approved customer delivery instructions (Wave 7). */
  deliveryInstructions?: string | null;
  /** Customer self-service requests via tracking token (Wave 7). */
  customerRequests?: CustomerRequest[];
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
   * Salted scrypt hash of the customer confirmation code, encoded
   * scrypt$N$r$p$salt$hash (Wave 1, G-08). Pre-Wave-1 orders carry a
   * legacy unsalted SHA-256 hex hash; it still verifies once and is
   * upgraded to scrypt on success (or invalidated by a manager
   * reset). The plaintext code is only ever sent to the customer
   * (via the notification outbox); it is never stored on the order.
   */
  confirmationCodeHash: string;
  /**
   * Failed confirmation-code attempts (G-08). At the cap the code
   * proof locks (photo proof stays allowed) until a manager resets
   * the code. Absent on older records = 0.
   */
  confirmationCodeAttempts?: number;
  /** When code proof locked after too many failures, else null. */
  confirmationCodeLockedAt?: string | null;
  /**
   * Failed delivery attempts so far (G-10). Absent on older records;
   * the service also derives it from failed status events, so the
   * larger of the two wins.
   */
  deliveryAttempts?: number;
  /**
   * One manager-approved retry beyond the attempt cap (G-10).
   * Consumed by the next failed -> in_transit transition.
   */
  retryOverrideApprovedBy?: string | null;
  retryOverrideApprovedAt?: string | null;
  /**
   * Human order number, sequential per merchant starting at 1
   * (Wave 2, G-28), assigned atomically at creation on every path
   * (dashboard, CSV import, API key). Absent on pre-Wave-2 orders.
   */
  orderNumber?: number;
  /** Scheduled delivery window (ISO-8601 UTC); null/absent = none. */
  deliveryWindowStart?: string | null;
  deliveryWindowEnd?: string | null;
  /** Absent on older records = "normal". */
  priority?: OrderPriority;
  /** SLA deadline (ISO-8601 UTC); null/absent = no SLA. */
  slaDueAt?: string | null;
  /** Delivery zone; null/absent = unzoned (any driver may take it). */
  zoneId?: string | null;
  /**
   * Merchant branch the order belongs to (Wave 4). Null/absent on
   * pre-Wave-4 orders and orders created without a branch; money
   * records stay driver-scoped, so branch reports attribute cash
   * through the order where a record references one.
   */
  branchId?: string | null;
  /**
   * Delivery-fee quote snapshot at creation (Wave 3, G-33): frozen
   * even if the merchant later changes pricing policy. Null/absent
   * when pricing was disabled or on pre-Wave-3 orders. The fee is
   * merchant revenue recorded for statements; it is NOT added to
   * the COD amount the driver collects (policy proposal, Q-015).
   */
  deliveryFee?: DeliveryFeeSnapshot | null;
  /** Driver accept/reject state for the current assignment. */
  /** Wave 5 provenance: address-book entry the order was made from. */
  customerAddressId?: string | null;
  /** Wave 5 provenance: recurring template that generated the order. */
  recurringTemplateId?: string | null;
  assignmentResponse?: AssignmentResponse | null;
  assignmentRespondedAt?: string | null;
  createdBy: string;
  createdAt: string;
  updatedAt: string;
}

/** One field-level change inside an OrderChange record. */
export interface OrderFieldChange {
  field: string;
  from: unknown;
  to: unknown;
}

/**
 * Append-only order edit log (G-10 / BR-018): who changed which
 * fields from what to what, and when. Edits never rewrite history;
 * the status-event timeline stays the lifecycle record.
 */
export interface OrderChange {
  id: string;
  merchantId: string;
  orderId: string;
  actorId: string;
  changes: OrderFieldChange[];
  note: string | null;
  at: string;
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
  /**
   * Canonical reason code for failed/returned/cancelled (G-10);
   * null/absent for other transitions and pre-Wave-1 events.
   */
  reasonCode?: OrderReasonCode | null;
  /** Wave 12: per-merchant hash chain (like audit); absent = legacy. */
  prevHash?: string | null;
  hash?: string;
  at: string;
}

export type ProofType = "confirmation_code" | "photo";

/**
 * The only photo reference the domain accepts as delivery proof
 * (Wave 1, G-09): a photo the API layer validated, stripped of
 * EXIF/metadata, and stored under its content hash. A bare or
 * external reference (a URL, a made-up string) is not proof.
 */
export const STORED_PROOF_PHOTO_REF_PATTERN =
  /^proofs\/[a-f0-9]{64}\.(jpg|png|webp)$/;

export function isStoredProofPhotoRef(value: unknown): value is string {
  return (
    typeof value === "string" && STORED_PROOF_PHOTO_REF_PATTERN.test(value)
  );
}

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
  /** Wave 8 (patterns 11/9): unique source key per merchant; absent on legacy rows = derived `<type>:<id>` (see effectiveMoneySourceKey). */
  sourceKey?: string;
  orderId: string;
  driverId: string;
  /** COD expected for what was actually delivered (Wave 7: after
   *  partial-item adjustment; equals the order COD otherwise). */
  expectedMinor: number;
  collectedMinor: number;
  outstandingMinor: number;
  partial: boolean;
  at: string;
  /** Wave 7 partial item delivery: original order COD before the
   *  item adjustment; absent/null on full deliveries. */
  originalExpectedMinor?: number | null;
  /** originalExpectedMinor - expectedMinor (undelivered lines). */
  itemAdjustmentMinor?: number;
  /** Per-line delivered quantities actually handed over. */
  deliveredItems?: { itemId: string; deliveredQuantity: number }[];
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
 * Wave 9 (pattern 13): one retained location ping. Appended ONLY
 * while the driver has location sharing on, throttled and capped by
 * the service, and purged by the retention purge (proposal default
 * 7 days, same knob as the last point). Turning sharing off deletes
 * the last point immediately (existing rule); already-recorded
 * history stays readable by the driver themself and the merchant
 * manager only until retention purge — see docs/API.md privacy note.
 */
export interface DriverLocationPing {
  id: string;
  merchantId: string;
  driverId: string;
  lat: number;
  lng: number;
  at: string;
}

/**
 * Wave 9 (pattern 13): driver entered the dropoff geofence of an
 * active assigned order. Recorded at most once per order (no
 * re-arm: leaving and returning does not create a second arrival —
 * documented simplification). Informational only: it never changes
 * order status. Coordinates are deliberately NOT copied here; the
 * distance at first entry is enough for the timeline.
 */
export interface GeofenceArrival {
  id: string;
  merchantId: string;
  orderId: string;
  driverId: string;
  distanceMeters: number;
  radiusMeters: number;
  at: string;
}

export type ConsumerInboxStatus =
  | "received"
  | "processed"
  | "duplicate"
  | "rejected";

/**
 * Wave 9 (idempotent consumer inbox): one inbound provider/webhook
 * event as seen by a consumer. Wave 12: the canonical entry is
 * unique per merchant on (merchantId, provider, eventId) — the same
 * provider event id under two merchants is two events; unattributed
 * (merchantId null) rows form their own scope. A redelivery of an
 * already-final entry is
 * recorded as a separate `duplicate` row (exempt from that
 * uniqueness) and is never re-applied. Only a SHA-256 hash of the
 * payload is stored — never the payload, secrets, or PII.
 * merchantId is null when the event could not be attributed to a
 * merchant (such rows are visible to no merchant manager).
 */
export interface ConsumerInboxEntry {
  id: string;
  merchantId: string | null;
  provider: string;
  eventId: string;
  eventType: string;
  payloadHash: string;
  status: ConsumerInboxStatus;
  detail: string | null;
  receivedAt: string;
  processedAt: string | null;
}

/**
 * Wave 12: one committed column-mapping import batch. Unique per
 * merchant on batchKey and on contentHash, so re-committing the
 * same file (even without externalRef values) is reported as a
 * duplicate instead of creating the orders twice.
 */
export interface OrderImportBatch {
  id: string;
  merchantId: string;
  batchKey: string;
  contentHash: string;
  rowCount: number;
  imported: number;
  orderIds: string[];
  createdBy: string;
  createdAt: string;
}

export type HandoverAckStatus = "pending" | "acknowledged" | "disputed";

/**
 * Cash a driver hands back to the merchant. Append-only in amount:
 * a mistake is corrected by a CashAdjustment, never by editing or
 * deleting. Recorded by the merchant manager who received the cash.
 *
 * Wave 1 (G-04): the driver acknowledges or disputes the recorded
 * handover. Only the ack fields below ever change after creation,
 * and every change is audit-logged; amount/driver/at are immutable.
 * Absent ackStatus on pre-Wave-1 records means "pending".
 */
export interface CodHandover {
  id: string;
  merchantId: string;
  /** Wave 8 (patterns 11/9): unique source key per merchant; absent on legacy rows = derived `<type>:<id>` (see effectiveMoneySourceKey). */
  sourceKey?: string;
  driverId: string;
  amountMinor: number;
  recordedBy: string;
  note: string | null;
  at: string;
  ackStatus?: HandoverAckStatus;
  acknowledgedAt?: string | null;
  /** Driver's user id who acknowledged. */
  acknowledgedBy?: string | null;
  disputeReason?: string | null;
  disputedAt?: string | null;
  /** Manager's resolution note; resolving sets ackStatus acknowledged. */
  disputeResolutionNote?: string | null;
  disputeResolvedAt?: string | null;
  disputeResolvedBy?: string | null;
}

export function handoverAckStatus(handover: CodHandover): HandoverAckStatus {
  return handover.ackStatus === "acknowledged" ||
    handover.ackStatus === "disputed"
    ? handover.ackStatus
    : "pending";
}

export type CashAdjustmentKind =
  | "discrepancy_shortage"
  | "discrepancy_overage"
  | "reversal"
  | "correction";

/**
 * Append-only cash discrepancy / reversal / correction ledger
 * (Wave 1, G-01 / BR-034). History is never edited: a wrong or
 * mismatched cash record is offset by one of these, recorded by a
 * merchant manager (recording IS the approval in this wave; a
 * two-person approve flow is an owner decision).
 *
 * `amountMinor` is the SIGNED effect on the driver's outstanding
 * cash (collected - handed over + adjustments):
 * - discrepancy_shortage: cash missing at handover, written off
 *   against the driver balance -> negative.
 * - discrepancy_overage: extra cash in the driver's hands beyond
 *   recorded collections -> positive (a later handover clears it).
 * - reversal: undoes (part of) a recorded handover -> positive;
 *   handoverId is required and total reversals against a handover
 *   can never exceed its amount.
 * - correction: recording-error fix, sign as supplied.
 * `magnitudeMinor` is the absolute value for display.
 */
export interface CashAdjustment {
  id: string;
  merchantId: string;
  /** Wave 8 (patterns 11/9): unique source key per merchant; absent on legacy rows = derived `<type>:<id>` (see effectiveMoneySourceKey). */
  sourceKey?: string;
  driverId: string;
  kind: CashAdjustmentKind;
  /** Signed effect on driver outstanding, integer minor units. */
  amountMinor: number;
  magnitudeMinor: number;
  /** Required human reason; an adjustment without one is rejected. */
  reason: string;
  note: string | null;
  /** Referenced handover (required for reversal), else null. */
  handoverId: string | null;
  /** Referenced COD collection, else null. */
  collectionId: string | null;
  /** Manager who recorded (= approved) the adjustment. */
  recordedBy: string;
  status: "approved";
  at: string;
}

/**
 * Later collection of a partial-COD customer debt (G-03 / BR-030).
 * Recorded by a manager in both cases:
 * - collectedBy "driver": the driver physically took the cash, so
 *   it increases that driver's cash-in-hand (outstanding) exactly
 *   like a delivery collection.
 * - collectedBy "manager": the customer paid the merchant directly;
 *   the debt falls but no driver's cash-in-hand changes.
 * Append-only; over-collection beyond the remaining debt is rejected.
 */
export interface DebtCollection {
  id: string;
  merchantId: string;
  /** Wave 8 (patterns 11/9): unique source key per merchant; absent on legacy rows = derived `<type>:<id>` (see effectiveMoneySourceKey). */
  sourceKey?: string;
  orderId: string;
  /** Original partial CodCollection this debt came from. */
  collectionId: string;
  collectedBy: "driver" | "manager";
  /** Collecting driver when collectedBy is "driver", else null. */
  driverId: string | null;
  /** Manager who recorded the collection. */
  recordedBy: string;
  amountMinor: number;
  note: string | null;
  at: string;
}

/**
 * Manager write-off of (part of) a customer debt (G-03). Append-only
 * with a required reason; never exceeds the remaining debt.
 */
export interface DebtWriteOff {
  id: string;
  merchantId: string;
  /** Wave 8 (patterns 11/9): unique source key per merchant; absent on legacy rows = derived `<type>:<id>` (see effectiveMoneySourceKey). */
  sourceKey?: string;
  orderId: string;
  collectionId: string;
  amountMinor: number;
  reason: string;
  recordedBy: string;
  at: string;
}

export type ReturnStatus = "pending" | "confirmed";
/** Wave 7: a return reported at delivery vs a scheduled pickup of
 *  goods from the customer after a completed delivery. */
export type ReturnKind = "delivery_return" | "pickup_return";
export type ReturnPickupStatus =
  | "scheduled"
  | "assigned"
  | "picked_up"
  | "received"
  | "inspected"
  | "cancelled";
export type ReturnInspectionOutcome =
  | "restock"
  | "damaged"
  | "dispose"
  | "missing_items"
  | "wrong_item";
export const RETURN_INSPECTION_OUTCOMES: readonly ReturnInspectionOutcome[] = [
  "restock",
  "damaged",
  "dispose",
  "missing_items",
  "wrong_item",
];
/** What the merchant did with returned goods (Wave 2). */
export type ReturnDisposition = "restock" | "damaged" | "dispose";
export const RETURN_DISPOSITIONS: readonly ReturnDisposition[] = [
  "restock",
  "damaged",
  "dispose",
];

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
  /** Canonical reason code (G-10); absent on pre-Wave-1 returns. */
  reasonCode?: OrderReasonCode | null;
  conditionNote: string | null;
  /**
   * Condition note as first reported (Wave 2). Confirmation may set
   * conditionNote to the receipt note (legacy behaviour), but the
   * original report is preserved here and never overwritten.
   */
  originalConditionNote?: string | null;
  /** Manager's receipt condition note at confirmation. */
  confirmationConditionNote?: string | null;
  disposition?: ReturnDisposition | null;
  dispositionNote?: string | null;
  status: ReturnStatus;
  createdAt: string;
  receivedBackAt: string | null;
  confirmedBy: string | null;
  /** Wave 7 pickup-return workflow; absent = delivery_return. */
  kind?: ReturnKind;
  pickupStatus?: ReturnPickupStatus | null;
  pickupWindowStart?: string | null;
  pickupWindowEnd?: string | null;
  /** Driver assigned to collect the goods (pickup returns). */
  pickupDriverId?: string | null;
  pickedUpAt?: string | null;
  pickupNote?: string | null;
  cancelledAt?: string | null;
  cancelReason?: string | null;
  /** Warehouse inspection after receipt (Wave 7). */
  inspection?: {
    outcome: ReturnInspectionOutcome;
    note: string | null;
    itemsReceived: { itemId: string; quantity: number }[];
    inspectedBy: string;
    at: string;
  } | null;
}

export type AuditAction =
  | "cod_collected"
  | "cod_handed_over"
  | "return_confirmed"
  // Wave 1 money/data core.
  | "cash_adjustment_recorded"
  | "debt_collected"
  | "debt_written_off"
  | "handover_acknowledged"
  | "handover_disputed"
  | "handover_dispute_resolved"
  | "order_edited"
  | "delivery_retry_approved"
  | "user_disabled"
  | "user_enabled"
  | "user_role_changed"
  | "driver_disabled"
  | "driver_enabled"
  // Wave 1 security/field (G-08): code reset + tracking rotation.
  | "confirmation_code_reset"
  | "tracking_token_rotated"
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
  | "invoice_voided"
  // Wave 2 (G-22/G-28/G-29/G-30).
  | "zone_created"
  | "zone_updated"
  | "zone_deleted"
  | "driver_capacity_updated"
  | "order_reassigned"
  | "assignment_accepted"
  | "assignment_rejected"
  | "invoice_overdue"
  | "invoice_dunning_reminder"
  | "credit_note_issued"
  | "data_request_created"
  | "data_request_updated"
  | "merchant_data_exported"
  | "audit_exported"
  | "retention_purge_run"
  // Wave 3 (G-31/G-33 + remaining partials).
  | "pricing_policy_updated"
  | "driver_pay_recorded"
  | "checkout_session_created"
  | "payment_succeeded"
  | "payment_failed"
  | "refund_requested"
  | "refund_succeeded"
  | "refund_failed"
  | "feature_flag_updated"
  | "financial_period_closed"
  | "financial_period_reopened"
  // Wave 4: branches + invoice period-lock blocks.
  | "branch_created"
  | "branch_updated"
  | "branch_deleted"
  | "invoice_period_lock_blocked"
  // Wave 5: address book / recurring / shifts / vehicles / inbox.
  | "customer_address_created"
  | "customer_address_updated"
  | "customer_address_deleted"
  | "recurring_template_created"
  | "recurring_template_updated"
  | "recurring_template_deleted"
  | "recurring_orders_generated"
  | "driver_shift_created"
  | "driver_shift_updated"
  | "driver_shift_deleted"
  | "vehicle_created"
  | "vehicle_updated"
  | "vehicle_deleted"
  | "inbox_alert_acknowledged"
  | "inbox_alert_snoozed"
  | "inbox_alert_resolved"
  | "config_imported"
  // Wave 7: customer self-service + return pickups.
  | "customer_request_created"
  | "customer_request_approved"
  | "customer_request_rejected"
  | "return_pickup_created"
  | "return_pickup_assigned"
  | "return_pickup_collected"
  | "return_pickup_cancelled"
  | "return_inspected"
  // Wave 8: offline sync conflicts surfaced, never silently resolved.
  | "sync_conflict_recorded"
  | "sync_conflict_resolved"
  | "usage_events_backfilled"
  // Wave 9: geofence arrival + geofence setting change.
  | "geofence_arrival_recorded"
  | "merchant_settings_updated"
  // Wave 10: dedicated action for manual webhook replay (was
  // recorded as webhook_updated with a replay note in Wave 8).
  | "webhook_delivery_replayed";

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
  /** Human summary of state before/after (G-22); null when n/a. */
  beforeSummary?: string | null;
  afterSummary?: string | null;
  /**
   * Hash chain (G-22): hash = SHA-256 over the canonical entry
   * including prevHash (previous entry's hash, a legacy digest, or
   * null for the first hashed entry). Absent on pre-Wave-2 entries,
   * which verification tolerates as legacy.
   */
  prevHash?: string | null;
  hash?: string;
  at: string;
}

// ---- Data rights (Wave 2, G-30) -------------------------------------

export type DataRequestType = "export" | "delete" | "correct";
export type DataRequestStatus =
  | "pending"
  | "in_review"
  | "completed"
  | "rejected";

/**
 * A data-subject rights request handled by the merchant (manager).
 * Completion never deletes money/audit/order records: a delete
 * request anonymizes customer PII on terminal orders only.
 */
export interface DataRequest {
  id: string;
  merchantId: string;
  type: DataRequestType;
  /** Who the data is about, e.g. customer phone or user email. */
  subjectRef: string;
  description: string | null;
  status: DataRequestStatus;
  requestedBy: string;
  requestedAt: string;
  decidedBy: string | null;
  decidedAt: string | null;
  decisionNote: string | null;
  completedAt: string | null;
  /** Orders anonymized when a delete request completed. */
  anonymizedOrders?: number;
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
  expiresAt?: string | null;
}

/** API-key view safe to return: no hash, no secret. */
export type ApiKeyView = Omit<ApiKey, "keyHash">;

export function apiKeyView(key: ApiKey): ApiKeyView {
  const { keyHash: _keyHash, ...view } = key;
  return view;
}

/**
 * Events a merchant can subscribe a webhook endpoint to (Wave 6).
 * Every payload is built from an explicit field allowlist in
 * services.ts and passed through a secret-key sanitizer at enqueue
 * time: no tokens, codes, secrets, subject references, free-text
 * reasons/notes, or customer PII ever leave in a webhook payload
 * (docs/API.md documents each event and its payload shape).
 *
 * Deliberately NOT webhook events: MFA/auth changes (user security
 * state; a platform admin has no merchant), API-key and webhook
 * endpoint management (security configuration), saved filters
 * (private to their owner), feature flags / plan catalogue
 * (platform-wide), and driver location (high-frequency + privacy).
 */
export type WebhookEventType =
  | "order.created"
  | "order.status_changed"
  | "order.delivered"
  | "order.failed"
  | "cod.handed_over"
  | "cod.handover_acknowledged"
  | "cod.handover_disputed"
  | "cod.handover_dispute_resolved"
  | "cash_adjustment.recorded"
  | "debt.collected"
  | "debt.written_off"
  | "return.reported"
  | "return.confirmed"
  | "zone.created"
  | "zone.updated"
  | "zone.deleted"
  | "branch.created"
  | "branch.updated"
  | "branch.deleted"
  | "pricing_policy.updated"
  | "driver_earning.recorded"
  | "financial_period.closed"
  | "financial_period.reopened"
  | "data_request.created"
  | "data_request.status_changed"
  | "merchant.suspended"
  | "merchant.reactivated"
  | "subscription.trial_extended"
  | "subscription.plan_changed"
  | "subscription.cancelled"
  | "subscription.reactivated"
  | "subscription.status_changed"
  | "invoice.generated"
  | "invoice.issued"
  | "invoice.payment_recorded"
  | "invoice.paid"
  | "invoice.voided"
  | "invoice.overdue"
  | "invoice.credit_note_issued"
  | "checkout_session.created"
  | "checkout_session.cancelled"
  | "checkout_session.completed"
  | "checkout_session.expired"
  | "payment.succeeded"
  | "payment.failed"
  | "refund.requested"
  | "refund.cancelled"
  | "refund.succeeded"
  | "refund.failed"
  | "customer_address.created"
  | "customer_address.updated"
  | "customer_address.deleted"
  | "recurring_template.created"
  | "recurring_template.updated"
  | "recurring_template.deleted"
  | "recurring_orders.generated"
  | "vehicle.created"
  | "vehicle.updated"
  | "vehicle.deleted"
  | "driver_shift.created"
  | "driver_shift.updated"
  | "driver_shift.deleted"
  | "inbox_alert.created"
  | "inbox_alert.status_changed"
  | "config.imported";

export const WEBHOOK_EVENT_TYPES: readonly WebhookEventType[] = [
  // Orders + COD (original integrations surface).
  "order.created",
  "order.status_changed",
  "order.delivered",
  "order.failed",
  "cod.handed_over",
  // Wave 1 money: handover ack/dispute, adjustments, customer debt.
  "cod.handover_acknowledged",
  "cod.handover_disputed",
  "cod.handover_dispute_resolved",
  "cash_adjustment.recorded",
  "debt.collected",
  "debt.written_off",
  // Returns (reported + confirmed with disposition).
  "return.reported",
  "return.confirmed",
  // Zones (Wave 2) + branches (Wave 4).
  "zone.created",
  "zone.updated",
  "zone.deleted",
  "branch.created",
  "branch.updated",
  "branch.deleted",
  // Pricing / driver pay / financial periods (Wave 3).
  "pricing_policy.updated",
  "driver_earning.recorded",
  "financial_period.closed",
  "financial_period.reopened",
  // Data rights (Wave 2, G-30) — payload never carries subjectRef.
  "data_request.created",
  "data_request.status_changed",
  // Commercial: merchant + subscription lifecycle.
  "merchant.suspended",
  "merchant.reactivated",
  "subscription.trial_extended",
  "subscription.plan_changed",
  "subscription.cancelled",
  "subscription.reactivated",
  "subscription.status_changed",
  // Invoices, checkout, payments, refunds (Wave 3, G-31).
  "invoice.generated",
  "invoice.issued",
  "invoice.payment_recorded",
  "invoice.paid",
  "invoice.voided",
  "invoice.overdue",
  "invoice.credit_note_issued",
  "checkout_session.created",
  "checkout_session.cancelled",
  "checkout_session.completed",
  "checkout_session.expired",
  "payment.succeeded",
  "payment.failed",
  "refund.requested",
  "refund.cancelled",
  "refund.succeeded",
  "refund.failed",
  // Wave 5 entities.
  "customer_address.created",
  "customer_address.updated",
  "customer_address.deleted",
  "recurring_template.created",
  "recurring_template.updated",
  "recurring_template.deleted",
  "recurring_orders.generated",
  "vehicle.created",
  "vehicle.updated",
  "vehicle.deleted",
  "driver_shift.created",
  "driver_shift.updated",
  "driver_shift.deleted",
  "inbox_alert.created",
  "inbox_alert.status_changed",
  "config.imported",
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
  /**
   * Wave 8 observability (optional; absent on pre-Wave-8 rows).
   * The API-layer sender records each attempt's wall-clock latency
   * (SSRF check + request) on the delivery object the dispatcher
   * then persists: `lastLatencyMs`/`lastAttemptAt` describe the
   * most recent attempt, `attemptLatenciesMs` the recent series
   * (oldest first, capped). `replayOfDeliveryId` links a manually
   * replayed delivery back to the original it was copied from.
   */
  lastLatencyMs?: number | null;
  lastAttemptAt?: string | null;
  attemptLatenciesMs?: number[];
  replayOfDeliveryId?: string | null;
}

// ---- Wave 3: pricing & driver pay (G-33) ------------------------------

/**
 * Merchant pricing policy (Wave 3, G-33). One per merchant.
 * Defaults are DISABLED and zero: whether delivery fees / driver
 * pay live inside the platform at all is owner decision Q-015, so
 * nothing charges or earns until a manager explicitly enables a
 * policy with non-zero rules. `version` increments on every update
 * and is snapshotted onto orders/earnings so historical amounts
 * stay explainable after policy changes.
 */
export interface MerchantPricingPolicy {
  id: string;
  merchantId: string;
  enabled: boolean;
  currency: string;
  deliveryFee: DeliveryFeePolicy;
  driverPay: DriverPayPolicy;
  version: number;
  updatedBy: string;
  createdAt: string;
  updatedAt: string;
}

/** Frozen delivery-fee quote on an order (see Order.deliveryFee). */
export interface DeliveryFeeSnapshot {
  amountMinor: number;
  baseMinor: number;
  weightMinor: number;
  freeApplied: boolean;
  zoneOverrideApplied: boolean;
  /** Wave 7: billable weight actually charged (max of actual and
   *  volumetric when the policy enables it); absent on old quotes. */
  billableWeightGrams?: number | null;
  volumetricWeightGrams?: number | null;
  volumetricApplied?: boolean;
  currency: string;
  policyVersion: number;
  quotedAt: string;
}

export type DriverEarningKind = "delivery" | "failed_attempt" | "return";

/**
 * Append-only driver earning (Wave 3, G-33): created in the same
 * transaction as the outcome it pays for (delivered / failed /
 * returned), only when the merchant policy is enabled and the
 * computed amount is positive. Never edited; a correction is a
 * future reversal record. Statements are sums over these rows, so
 * they are exactly reproducible.
 */
export interface DriverEarning {
  id: string;
  merchantId: string;
  /** Wave 8 (patterns 11/9): unique source key per merchant; absent on legacy rows = derived `<type>:<id>` (see effectiveMoneySourceKey). */
  sourceKey?: string;
  driverId: string;
  orderId: string;
  kind: DriverEarningKind;
  /** Total earning for this outcome, minor units. */
  amountMinor: number;
  /** Fixed component (per-delivery / attempt / return fee). */
  baseMinor: number;
  /** COD commission component (delivery kind only, else 0). */
  commissionMinor: number;
  /** COD collected the commission was computed on (delivery only). */
  collectedMinor: number;
  currency: string;
  policyVersion: number;
  at: string;
}

// ---- Wave 3: payments preparation (G-31) ------------------------------

export type CheckoutSessionStatus =
  | "open"
  | "completed"
  | "expired"
  | "cancelled"
  /** No gateway configured: session recorded, nothing charged. */
  | "requires_provider";

/**
 * A checkout session for paying one subscription invoice through a
 * payment provider (Wave 3, G-31). With no gateway chosen (Q-013)
 * sessions are created as `requires_provider` with no redirect URL:
 * the model, expiry, and idempotency exist, but no money moves and
 * no success is ever faked. A real provider adapter fills
 * providerSessionId/redirectUrl and flips status to `open`.
 */
export interface CheckoutSession {
  id: string;
  merchantId: string;
  invoiceId: string;
  /** Provider key, e.g. "generic" until a gateway is chosen. */
  provider: string;
  providerSessionId: string | null;
  status: CheckoutSessionStatus;
  amountMinor: number;
  currency: string;
  successUrl: string | null;
  cancelUrl: string | null;
  redirectUrl: string | null;
  /** Caller-supplied deduplication key, unique per merchant. */
  idempotencyKey: string | null;
  createdBy: string;
  createdAt: string;
  expiresAt: string;
  completedAt: string | null;
}

export type PaymentEventType =
  | "checkout.completed"
  | "payment.succeeded"
  | "payment.failed"
  | "refund.succeeded"
  | "refund.failed";

export type PaymentEventOutcome =
  | "applied"
  | "duplicate"
  | "rejected"
  | "ignored";

/**
 * One inbound provider webhook event, recorded before application
 * (Wave 3, G-31). (provider, providerEventId) is unique: a replay
 * returns the stored outcome and never applies twice. The raw
 * payload is stored for audit; it must never contain card data —
 * the generic schema accepts ids/amounts/status only.
 */
export interface PaymentEventRecord {
  id: string;
  provider: string;
  providerEventId: string;
  type: PaymentEventType;
  merchantId: string | null;
  invoiceId: string | null;
  checkoutSessionId: string | null;
  amountMinor: number | null;
  currency: string | null;
  outcome: PaymentEventOutcome;
  detail: string | null;
  payload: Record<string, unknown>;
  receivedAt: string;
  appliedAt: string | null;
}

export type PaymentRefundStatus =
  | "requested"
  | "succeeded"
  | "failed"
  | "cancelled";

/**
 * Refund against amounts actually paid on an invoice (Wave 3).
 * Requested by a platform admin; only a verified provider
 * `refund.succeeded` event (or a future gateway adapter) moves it
 * to succeeded, which reopens the invoice balance by that amount.
 * Manual cash refunds stay a recorded invoice payment reversal
 * decision for the owner — never silently netted here.
 */
export interface PaymentRefund {
  id: string;
  merchantId: string;
  invoiceId: string;
  amountMinor: number;
  currency: string;
  reason: string;
  status: PaymentRefundStatus;
  provider: string;
  providerRefundId: string | null;
  requestedBy: string;
  requestedAt: string;
  resolvedAt: string | null;
  failureReason: string | null;
}

// ---- Wave 3: tax preparation (G-31) -----------------------------------

/**
 * Tax identity snapshot frozen onto an invoice at creation.
 * `qrPayload` is base64 TLV (tags: seller name, seller VAT number,
 * timestamp, invoice total incl. VAT, VAT amount) following the
 * commonly documented ZATCA Phase-1 QR structure. It is a
 * PREPARATION artifact: unverified against the official ZATCA
 * specification and not a compliant e-invoice until Q-013 closes
 * with legal/accounting review. Null when seller identity or VAT
 * rate is not configured.
 */
export interface InvoiceTaxSnapshot {
  sellerName: string | null;
  sellerVatNumber: string | null;
  buyerName: string | null;
  buyerVatNumber: string | null;
  buyerCommercialRegistrationNumber: string | null;
  /** Supply/issue timestamp the QR encodes (ISO-8601 UTC). */
  supplyAt: string;
  /** "standard" | "simplified" — proposal until Q-013 decides. */
  invoiceType: "standard" | "simplified";
  qrPayload: string | null;
  qrVerifiedAgainstOfficialSource: false;
}

// ---- Wave 3: feature flags & financial period close -------------------

/**
 * Platform feature flag (S-095). Evaluation is deterministic:
 * explicit merchant allowlist wins, then percentage rollout by
 * stable hash of (key, merchantId). Flags gate optional surfaces;
 * they never gate money/tenant-safety rules.
 */
export interface FeatureFlag {
  id: string;
  key: string;
  description: string;
  enabled: boolean;
  /** 0-100 deterministic rollout when enabled. */
  rolloutPercent: number;
  /** Merchants explicitly included regardless of rollout. */
  merchantIds: string[];
  updatedBy: string;
  createdAt: string;
  updatedAt: string;
}

export type FinancialPeriodCloseStatus = "closed" | "reopened";

/**
 * Financial period close (S-052): a manager locks money mutations
 * whose timestamp falls inside [periodStart, periodEnd) for the
 * merchant (COD handover, cash adjustment, debt collection/write-off,
 * delivery collection). Reopening is an explicit audited act with a
 * reason; the close record itself is never deleted.
 */
export interface FinancialPeriodClose {
  id: string;
  merchantId: string;
  periodStart: string;
  periodEnd: string;
  status: FinancialPeriodCloseStatus;
  note: string | null;
  closedBy: string;
  closedAt: string;
  reopenedBy: string | null;
  reopenedAt: string | null;
  reopenReason: string | null;
}

// ---- Wave 4: merchant branches ----------------------------------------

/**
 * A physical branch of one merchant (Wave 4). Orders may reference
 * a branch; existing orders without one stay valid (branchId null).
 * Deleting a branch referenced by orders is refused by the service
 * (deactivate instead), so historical orders never dangle.
 */
export interface MerchantBranch {
  id: string;
  merchantId: string;
  name: string;
  /** Optional merchant-chosen code, unique per merchant when set. */
  code: string | null;
  address: string | null;
  city: string | null;
  phone: string | null;
  /** Optional WGS84 coordinates (route-suggestion start point). */
  location?: GeoPoint | null;
  active: boolean;
  createdAt: string;
  updatedAt: string;
}

// ---- Wave 5: address book, recurring, shifts, vehicles, inbox --------

/** Saved customer address (Wave 5). Orders snapshot its fields. */
export interface CustomerAddress {
  id: string;
  merchantId: string;
  label: string;
  customerName: string;
  customerPhone: string;
  address: string;
  city: string | null;
  zoneId: string | null;
  location: GeoPoint | null;
  notes: string | null;
  active: boolean;
  createdAt: string;
  updatedAt: string;
}

export type RecurrenceCadence = "daily" | "weekly" | "monthly";

/** Order payload frozen on a recurring template (Wave 5). */
export interface RecurringOrderPayload {
  customerName: string;
  customerPhone: string;
  pickupAddress: string;
  dropoffAddress: string;
  pickupLocation: GeoPoint | null;
  dropoffLocation: GeoPoint | null;
  items: OrderItem[];
  weightGrams: number | null;
  codAmountMinor: number;
  priority: OrderPriority;
  zoneId: string | null;
  branchId: string | null;
  customerAddressId: string | null;
}

/**
 * Recurring/scheduled order template (Wave 5). Generation is
 * idempotent per occurrence: the generated order carries
 * externalRef `recurring:<templateId>:<occurrenceISO>`, unique per
 * merchant, so a repeated sweep never double-creates. Cadence math
 * is UTC (proposal; merchant-local scheduling is an owner policy).
 */
export interface RecurringOrderTemplate {
  id: string;
  merchantId: string;
  name: string;
  active: boolean;
  cadence: RecurrenceCadence;
  intervalCount: number;
  nextRunAt: string;
  endsAt: string | null;
  lastGeneratedAt: string | null;
  lastGeneratedOrderId: string | null;
  generationCount: number;
  order: RecurringOrderPayload;
  createdBy: string;
  createdAt: string;
  updatedAt: string;
}

export type DriverShiftStatus = "scheduled" | "off" | "cancelled";

/**
 * Driver availability window (Wave 5). Assignment guard proposal:
 * when a driver HAS scheduled shifts covering a window around now,
 * assignment outside any scheduled shift is refused; drivers with
 * no shifts at all stay assignable (opt-in scheduling, so existing
 * merchants are never locked out by an empty calendar).
 */
export interface DriverShift {
  id: string;
  merchantId: string;
  driverId: string;
  vehicleId: string | null;
  startsAt: string;
  endsAt: string;
  status: DriverShiftStatus;
  note: string | null;
  createdAt: string;
  updatedAt: string;
}

/**
 * Vehicle registry (Wave 5). Maintenance/insurance dates feed the
 * inbox escalation engine; an inactive or maintenance-overdue
 * vehicle cannot be attached to a new shift (proposal guard).
 */
export interface Vehicle {
  id: string;
  merchantId: string;
  plate: string;
  label: string;
  type: string | null;
  capacityKg: number | null;
  capacityOrders: number | null;
  maintenanceDueAt: string | null;
  insuranceDueAt: string | null;
  active: boolean;
  assignedDriverId: string | null;
  createdAt: string;
  updatedAt: string;
}

export type InboxAlertKind =
  | "sla_breach"
  | "sla_at_risk"
  | "stuck_order"
  | "vehicle_maintenance_due"
  | "vehicle_insurance_due"
  | "driver_cash_high"
  | "data_quality";
export type InboxAlertSeverity = "info" | "warning" | "critical";
export type InboxAlertStatus =
  | "open"
  | "acknowledged"
  | "snoozed"
  | "resolved";

/**
 * In-app notification-center alert (Wave 5). Internal only: no
 * external channel is contacted. dedupeKey makes rule sweeps
 * idempotent — one live alert per (merchant, dedupeKey); a resolved
 * alert may re-fire as a new row if the condition returns.
 */
export interface InboxAlert {
  id: string;
  merchantId: string;
  kind: InboxAlertKind;
  severity: InboxAlertSeverity;
  title: string;
  body: string;
  orderId: string | null;
  driverId: string | null;
  dedupeKey: string;
  status: InboxAlertStatus;
  acknowledgedBy: string | null;
  acknowledgedAt: string | null;
  snoozedUntil: string | null;
  resolvedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

/** Per-user saved search/filter (Wave 5); private to its owner. */
export interface SavedFilter {
  id: string;
  merchantId: string;
  userId: string;
  name: string;
  query: string;
  filters: Record<string, string>;
  createdAt: string;
  updatedAt: string;
}

// ---- Wave 8: money source keys, usage events, sync conflicts --------
// Learning patterns 11/9 (idempotency key inside the money model,
// derived balances), 5 (plan limits as recomputable usage events),
// 12 (offline conflicts surfaced to a human). Learning only.

export type MoneyMovementType =
  | "cod_collection"
  | "cod_handover"
  | "cash_adjustment"
  | "debt_collection"
  | "debt_write_off"
  | "driver_earning";

/** Deterministic source key for a money movement: `<type>:<entityId>`. */
export function moneySourceKey(
  type: MoneyMovementType,
  entityId: string,
): string {
  return `${type}:${entityId}`;
}

/**
 * The source key a movement carries: its stored key, or the derived
 * `<type>:<id>` for legacy rows written before Wave 8 (backfill by
 * derivation — the key is a pure function of type + id, so legacy
 * rows need no rewrite to participate in uniqueness/verification).
 */
export function effectiveMoneySourceKey(
  type: MoneyMovementType,
  movement: { id: string; sourceKey?: string | null },
): string {
  const stored = movement.sourceKey?.trim();
  return stored ? stored : moneySourceKey(type, movement.id);
}

export type UsageResource = "orders" | "drivers" | "staffSeats";

export type UsageEventType =
  | "order_created"
  | "driver_activated"
  | "driver_deactivated"
  | "staff_seat_created"
  | "staff_seat_reactivated"
  | "staff_seat_deactivated";

/**
 * Append-only usage event (pattern 5): plan-limit consumption as
 * dated, signed deltas that can be recomputed for any period and
 * audited in a billing dispute, instead of only counting whatever
 * entities happen to exist now. `quantity` is the signed delta
 * (+1 creation/activation, -1 deactivation). `sourceKey` is unique
 * per merchant, which is what makes backfill idempotent.
 */
export interface UsageEvent {
  id: string;
  merchantId: string;
  type: UsageEventType;
  resource: UsageResource;
  /** Order / driver / user the event is about. */
  entityId: string;
  quantity: number;
  sourceKey: string;
  /** "live" = recorded as it happened; "backfill" = reconstructed. */
  origin: "live" | "backfill";
  /** When the usage happened (entity creation/activation time). */
  at: string;
  /** When this row was written (backfill rows are written later). */
  recordedAt: string;
}

export interface UsageFromEvents {
  ordersThisPeriod: number;
  activeDrivers: number;
  staffSeats: number;
}

/**
 * Recomputes usage for [periodStart, periodEnd) from events alone:
 * orders are the order_created deltas inside the window; drivers
 * and seats are the net signed deltas before periodEnd (the active
 * count as of period end). Pure and total: a tampered/partial ledger
 * yields its raw sums, never a clamped guess.
 */
export function usageFromEvents(
  events: readonly UsageEvent[],
  periodStart: string,
  periodEnd: string,
): UsageFromEvents {
  const startMs = Date.parse(periodStart);
  const endMs = Date.parse(periodEnd);
  let ordersThisPeriod = 0;
  let activeDrivers = 0;
  let staffSeats = 0;
  for (const event of events) {
    const atMs = Date.parse(event.at);
    if (!Number.isFinite(atMs) || atMs >= endMs) continue;
    if (event.resource === "orders") {
      if (atMs >= startMs) ordersThisPeriod += event.quantity;
    } else if (event.resource === "drivers") {
      activeDrivers += event.quantity;
    } else if (event.resource === "staffSeats") {
      staffSeats += event.quantity;
    }
  }
  return { ordersThisPeriod, activeDrivers, staffSeats };
}

export type SyncConflictAction =
  | "advance_status"
  | "deliver_order"
  | "offline_action";

export type SyncConflictStatus = "open" | "resolved";

export type SyncConflictResolution =
  | "accept_server"
  | "retry_action"
  | "dismiss";

/**
 * An offline driver action that conflicted with newer server state
 * (pattern 12). The action was REJECTED (server state wins by
 * default) and this row is how a human sees and closes it — never
 * a silent last-write-wins, especially around cash/delivery.
 * Resolution records the human decision; `retry_action` is guidance
 * for the driver to redo the action against current state, it does
 * not replay anything by itself.
 */
export interface SyncConflict {
  id: string;
  merchantId: string;
  /** Driver profile behind the action, when known. */
  driverId: string | null;
  /** Login user who attempted the action. */
  actorId: string;
  orderId: string | null;
  action: SyncConflictAction;
  /** Status the driver tried to move the order to, when applicable. */
  attemptedStatus: OrderStatus | null;
  /** Status the driver's device believed current, when supplied. */
  expectedStatus: OrderStatus | null;
  /** Authoritative server status at rejection time. */
  serverStatus: OrderStatus | null;
  /** Client-generated offline action id (idempotency key), when supplied. */
  clientActionId: string | null;
  /** When the driver performed the action offline, when supplied. */
  clientActionAt: string | null;
  /** Human-readable rejection detail. */
  detail: string;
  status: SyncConflictStatus;
  resolution: SyncConflictResolution | null;
  resolutionNote: string | null;
  resolvedBy: string | null;
  resolvedAt: string | null;
  createdAt: string;
  updatedAt: string;
}
