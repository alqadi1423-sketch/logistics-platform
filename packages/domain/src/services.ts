import {
  createHash,
  randomBytes,
  randomInt,
  scrypt,
  timingSafeEqual,
} from "node:crypto";
import { promisify } from "node:util";
import type {
  ApiKey,
  ApiKeyScope,
  ApiKeyView,
  AuditAction,
  AuditEntry,
  CashAdjustment,
  CashAdjustmentKind,
  CheckoutSession,
  DriverEarning,
  DriverEarningKind,
  FeatureFlag,
  FinancialPeriodClose,
  MerchantPricingPolicy,
  PaymentEventRecord,
  PaymentEventType,
  PaymentRefund,
  CodCollection,
  CodHandover,
  CreditNote,
  DataRequest,
  DataRequestStatus,
  DataRequestType,
  DebtCollection,
  DebtWriteOff,
  Driver,
  DriverLocation,
  Invoice,
  Merchant,
  MerchantBranch,
  MerchantNotificationPreferences,
  MerchantOnboarding,
  MerchantProfile,
  Notification,
  OnboardingStep,
  OnboardingStepStatus,
  Order,
  OrderChange,
  OrderReasonCode,
  OrderReturn,
  OrderItem,
  OrderPriority,
  OrderStatusEvent,
  ReturnDisposition,
  ReturnInspectionOutcome,
  Plan,
  PlanLimits,
  ProofOfDelivery,
  Role,
  Subscription,
  User,
  WebhookDelivery,
  WebhookEndpoint,
  WebhookEndpointView,
  WebhookEventType,
  Zone,
  CustomerAddress,
  CustomerRequest,
  CustomerRequestType,
  ParcelDetails,
  RecurringOrderTemplate,
  RecurringOrderPayload,
  RecurrenceCadence,
  DriverShift,
  DriverShiftStatus,
  Vehicle,
  InboxAlert,
  SavedFilter,
  SyncConflict,
  SyncConflictAction,
  SyncConflictResolution,
  UsageEvent,
  ConsumerInboxEntry,
  DriverLocationPing,
  GeofenceArrival,
  UsageEventType,
  UsageResource,
} from "./entities.ts";
import {
  API_KEY_SCOPES,
  apiKeyView,
  DEFAULT_MERCHANT_TIMEZONE,
  handoverAckStatus,
  isOrderReasonCode,
  isStoredProofPhotoRef,
  isValidIanaTimezone,
  merchantGeofenceRadiusMeters,
  MAX_GEOFENCE_RADIUS_METERS,
  merchantNotificationPreferences,
  merchantOnboarding,
  merchantProfile,
  ONBOARDING_STEPS,
  merchantStatus,
  merchantTimezone,
  ORDER_PRIORITIES,
  REASON_CODES_BY_STATUS,
  RETURN_DISPOSITIONS,
  RETURN_INSPECTION_OUTCOMES,
  effectiveMoneySourceKey,
  moneySourceKey,
  usageFromEvents,
  userActive,
  WEBHOOK_EVENT_TYPES,
  webhookEndpointView,
} from "./entities.ts";
import {
  HaversineDistanceProvider,
  HttpMatrixDistanceProvider,
  type DistanceProvider,
} from "./distance.ts";
import {
  DomainError,
  ForbiddenError,
  NotFoundError,
  TenantIsolationError,
  ValidationError,
} from "./errors.ts";
import { CsvParseError, parseCsv } from "./csv.ts";
import { haversineMeters, isValidGeoPoint, type GeoPoint } from "./geo.ts";
import { assertTransition, canTransition, type OrderStatus } from "./order.ts";
import type { Repository } from "./repository.ts";
import {
  paginateByCursor,
  type Page,
  type PageOptions,
} from "./pagination.ts";
import {
  DEFAULT_DELIVERY_FEE_POLICY,
  DEFAULT_DRIVER_PAY_POLICY,
  driverDeliveryPay,
  driverOutcomePay,
  quoteDeliveryFee,
  volumetricWeightGrams,
  validateDeliveryFeePolicy,
  validateDriverPayPolicy,
} from "./pricing.ts";
import {
  encodeZatcaQrPayload,
  isPlausibleSaudiVatNumber,
  vatAmountMinor,
} from "./tax.ts";
import {
  allocateHandovers,
  type SettlementSummary,
} from "./settlement.ts";
import { code128Svg } from "./barcode.ts";
import {
  buildJournal,
  resolveCashAnomalyThresholds,
  sequenceRouteWithProvider,
  type CashAnomalyThresholds,
  type JournalEntry,
  type JournalEntryInput,
} from "./operations.ts";
import { toCsv } from "./csv.ts";

/** Input bounds (Phase A hardening). Money caps are minor units. */
export const LIMITS = {
  name: 120,
  merchantName: 160,
  email: 254,
  phone: 20,
  vehicle: 80,
  address: 500,
  itemDescription: 300,
  itemsPerOrder: 100,
  itemQuantity: 10_000,
  weightGrams: 1_000_000,
  codAmountMinor: 100_000_000,
  note: 1_000,
  reason: 500,
  conditionNote: 1_000,
  photoRef: 512,
  confirmationCode: 32,
  trackingToken: 256,
  planName: 80,
  planSlug: 40,
  city: 80,
  logoUrl: 500,
  suspensionReason: 500,
  paymentMethod: 40,
  paymentReference: 120,
  invoiceNote: 500,
  monthlyPriceMinor: 100_000_000,
  externalRef: 120,
  apiKeyName: 80,
  webhookUrl: 500,
  zoneName: 80,
  zoneDescription: 300,
  branchName: 80,
  branchCode: 40,
  maxActiveOrders: 1000,
  zonesPerDriver: 100,
  subjectRef: 254,
} as const;

const ROLES: readonly Role[] = [
  "platform_admin",
  "merchant_manager",
  "merchant_staff",
  "driver",
];
const ORDER_STATUSES: readonly OrderStatus[] = [
  "new",
  "assigned",
  "picked_up",
  "in_transit",
  "delivered",
  "failed",
  "returned",
  "cancelled",
];

export interface ServiceOptions {
  idGen?: () => string;
  now?: () => string;
  /** Generates the unguessable public tracking token for an order. */
  trackingTokenGen?: () => string;
  /** Generates the customer confirmation code for an order. */
  confirmationCodeGen?: () => string;
  /** Self-service trial length in days (Phase F; default 14). */
  trialDays?: number;
  /**
   * VAT rate for invoices in basis points (1500 = 15%). Default 0:
   * VAT treatment is an owner/legal decision not yet made.
   */
  vatRateBps?: number;
  /**
   * Require a verified manager/staff email before order creation for
   * self-service merchants (Phase F; default true). Admin-onboarded
   * pilot merchants are never gated by this.
   */
  requireVerifiedEmailForOrders?: boolean;
  /**
   * Failed delivery attempts before a manager decision is required
   * (G-10). Default 3 — an owner-policy default (SPEC Q-008), not a
   * measured optimum.
   */
  maxDeliveryAttempts?: number;
  /**
   * Platform seller identity for invoice tax snapshots (Wave 3,
   * G-31 preparation). Null until the legal entity is decided
   * (Q-002/Q-013); invoices then snapshot nulls and no QR payload.
   */
  sellerName?: string | null;
  sellerVatNumber?: string | null;
  /**
   * Configured payment provider key (Wave 3, G-31). Null = no
   * gateway chosen (Q-013): checkout sessions are recorded as
   * requires_provider and no money moves.
   */
  paymentProvider?: string | null;
  /** Wave 12 proposal: analytics result cache TTL ms (default 60s; 0=off). */
  analyticsCacheTtlMs?: number;
  /**
   * Wave 4 retention hook: expired password-reset / email-
   * verification tokens live in the API auth store, not this
   * repository. The API layer injects the real purger; without it
   * runRetentionPurge honestly reports authTokensPurged = 0 with
   * authTokenPurgeConfigured = false instead of faking a purge.
   * `userIds` scopes a merchant purge (null = platform-wide).
   */
  authTokenRetention?: AuthTokenRetentionPurger;
  /**
   * Wave 8 (pattern 6): distance-matrix source for route
   * suggestions. Default haversine (straight-line). Inject a
   * configured HttpMatrixDistanceProvider to sequence over road
   * distances; provider choice is an owner decision, so nothing
   * here enables a network provider by itself.
   */
  distanceProvider?: DistanceProvider;
}

/** Injected by the API layer (auth store) for retention purges. */
export type AuthTokenRetentionPurger = (input: {
  dryRun: boolean;
  nowMs: number;
  userIds: string[] | null;
}) =>
  | { passwordReset: number; emailVerification: number }
  | Promise<{ passwordReset: number; emailVerification: number }>;

export interface DriverPayStatement {
  merchantId: string;
  driverId: string;
  driverName: string;
  from: string;
  to: string;
  currency: string;
  lines: DriverEarning[];
  deliveries: number;
  failedAttempts: number;
  returns: number;
  codCollectedMinor: number;
  deliveryPayMinor: number;
  failedAttemptPayMinor: number;
  returnPayMinor: number;
  commissionMinor: number;
  totalPayMinor: number;
}

export interface PaymentEventInput {
  provider: string;
  providerEventId: string;
  type: PaymentEventType;
  checkoutSessionId?: string | null;
  providerSessionId?: string | null;
  refundId?: string | null;
  providerRefundId?: string | null;
  amountMinor?: number;
  currency?: string;
  failureReason?: string | null;
  payload?: Record<string, unknown>;
}

export interface PaymentEventResult {
  event: PaymentEventRecord;
  duplicate: boolean;
}

export interface TaxReport {
  from: string;
  to: string;
  invoiceCount: number;
  subtotalMinor: number;
  vatMinor: number;
  totalMinor: number;
  paidMinor: number;
  creditedMinor: number;
  refundedMinor: number;
  byVatRateBps: {
    vatRateBps: number;
    invoices: number;
    subtotalMinor: number;
    vatMinor: number;
  }[];
  creditNoteVatSplitKnown: false;
  zatcaVerifiedAgainstOfficialSource: false;
}

export const DEFAULT_MAX_DELIVERY_ATTEMPTS = 3;
/**
 * Failed confirmation-code attempts before code proof locks for an
 * order (Wave 1, G-08 / BR-027). Photo proof stays allowed; a
 * manager reset/reissue unlocks with a fresh code. Owner-policy
 * default, like the delivery-attempt cap.
 */
export const MAX_CONFIRMATION_CODE_ATTEMPTS = 5;
/**
 * scrypt parameters for the 6-digit confirmation code (G-08):
 * per-order 16-byte salt, encoded in the stored hash so the cost
 * can be raised later. N=8192 (~30ms) is deliberately below the
 * password profile: the code is short-lived, online guessing is
 * capped by the attempt lockout above plus API rate limits, and
 * order creation must stay fast; the salt + slow hash defeat
 * rainbow tables and cross-order precomputation if hashes leak.
 */
export const CONFIRMATION_CODE_SCRYPT_PARAMS = {
  N: 8192,
  r: 8,
  p: 1,
  keylen: 32,
} as const;
/** Default stuck-order threshold for listStuckOrders (G-10). */
export const DEFAULT_STUCK_THRESHOLD_HOURS = 24;

export type DeliveryProofInput =
  | { type: "confirmation_code"; code: string }
  | { type: "photo"; photoRef: string };

export interface DeliverOrderInput {
  proof: DeliveryProofInput;
  /**
   * Wave 7 partial item delivery: per-line delivered quantities.
   * Omitted = every line delivered in full. When given, every
   * line must be listed exactly once, at least one unit must be
   * delivered, and lines must be priced (unitAmountMinor) so the
   * expected COD adjusts exactly to the delivered lines; the
   * undelivered remainder is NOT customer debt. Collected cash is
   * then judged against the adjusted expectation.
   */
  itemOutcomes?: { itemId: string; deliveredQuantity: number }[];
  /**
   * Cash collected from the customer, integer minor units.
   * Defaults to the full COD amount.
   */
  collectedMinor?: number;
  /** Must be true to accept collecting less than the COD amount. */
  allowPartial?: boolean;
  note?: string | null;
  /**
   * Wave 8 (pattern 12): offline-sync guard. When the driver's
   * device believed the order was in `expectedStatus` and the
   * server has since moved on, the delivery is rejected AND a
   * merchant-visible SyncConflict is recorded (never silent).
   * clientActionId/clientActionAt identify the queued offline
   * action for that conflict record.
   */
  expectedStatus?: OrderStatus;
  clientActionId?: string | null;
  clientActionAt?: string | null;
  /** Wave 8: caller-supplied money source key for the COD collection. */
  sourceKey?: string;
}

export interface DeliveryResult {
  order: Order;
  proof: ProofOfDelivery;
  cod: CodCollection;
}

/** What the public tracking page may show. Nothing else leaks. */
export interface PublicTrackingView {
  merchantName: string;
  status: OrderStatus;
  /** Amount the customer should have ready, integer minor units. */
  codAmountMinor: number;
  timeline: { status: OrderStatus; at: string }[];
  /** Wave 7: scheduled window + own request states. No names,
   *  phones, addresses, notes, or driver data ever leave here. */
  deliveryWindowStart: string | null;
  deliveryWindowEnd: string | null;
  customerRequests: {
    id: string;
    type: CustomerRequestType;
    status: CustomerRequest["status"];
    createdAt: string;
    decidedAt: string | null;
  }[];
}

/** Injected by the API layer; throws to signal a failed send. */
export type NotificationSender = (notification: Notification) => Promise<void>;

/**
 * Injected by the API layer; returns the receiver's HTTP status
 * code (2xx = delivered) or throws on network/SSRF failure.
 */
export type WebhookSender = (
  delivery: WebhookDelivery,
  endpoint: WebhookEndpoint,
) => Promise<number>;

export interface DispatchResult {
  attempted: number;
  sent: number;
  failed: number;
  /** Still pending after this run, awaiting a later retry. */
  retrying: number;
}

export interface CreateOrderInput {
  /** Merchant store reference; unique per merchant when present. */
  externalRef?: string | null;
  customerName: string;
  customerPhone: string;
  pickupAddress: string;
  dropoffAddress: string;
  /** Optional WGS84 coordinates; both lat and lng, in range. */
  pickupLocation?: GeoPoint | null;
  dropoffLocation?: GeoPoint | null;
  items: OrderItem[];
  weightGrams?: number | null;
  /** Wave 7 parcel measurements (dimensions/declared/fragile). */
  parcel?: {
    lengthCm?: number | null;
    widthCm?: number | null;
    heightCm?: number | null;
    declaredValueMinor?: number | null;
    fragile?: boolean;
  } | null;
  addressNote?: string | null;
  deliveryInstructions?: string | null;
  codAmountMinor?: number;
  /** Wave 2 scheduling (G-28); ISO-8601, normalized to UTC. */
  deliveryWindowStart?: string | null;
  deliveryWindowEnd?: string | null;
  priority?: OrderPriority;
  slaDueAt?: string | null;
  zoneId?: string | null;
  /** Wave 4: optional merchant branch; validated tenant-scoped. */
  branchId?: string | null;
  /** Wave 5 provenance (address book / recurring template). */
  customerAddressId?: string | null;
  recurringTemplateId?: string | null;
}

// ---- Wave 5 input/result types ---------------------------------------
export interface CustomerAddressInput {
  label: string; customerName: string; customerPhone: string;
  address: string; city?: string | null; zoneId?: string | null;
  location?: GeoPoint | null; notes?: string | null; active?: boolean;
}
export interface RecurringTemplateInput {
  name: string; active?: boolean; cadence: RecurrenceCadence;
  intervalCount?: number; nextRunAt: string; endsAt?: string | null;
  order: CreateOrderInput;
}
export interface RecurringGenerationResult {
  generated: { templateId: string; orderId: string; occurrence: string }[];
  skippedExisting: number; templatesDue: number;
}
export interface VehicleInput {
  plate: string; label: string; type?: string | null;
  capacityKg?: number | null; capacityOrders?: number | null;
  maintenanceDueAt?: string | null; insuranceDueAt?: string | null;
  active?: boolean; assignedDriverId?: string | null;
}
export interface DriverShiftInput {
  driverId: string; vehicleId?: string | null;
  startsAt: string; endsAt: string;
  status?: DriverShiftStatus; note?: string | null;
}
export interface DriverAvailability {
  driverId: string; driverName: string; active: boolean;
  onShiftNow: boolean; currentShift: DriverShift | null;
  nextShift: DriverShift | null; hasCalendar: boolean;
}
export interface InboxSweepResult {
  created: number; resolved: number; alerts: InboxAlert[]; unread: number;
}
export interface SearchResult {
  type: "order" | "customer" | "driver"; id: string; score: number;
  title: string; subtitle: string; status: string;
}
export interface MerchantConfigBundle {
  format: "logistics-config/v1"; exportedAt: string;
  zonesCsv: string; branchesCsv: string;
  pricing: {
    enabled: boolean; currency: string;
    deliveryFee: unknown; driverPay: unknown; zoneOverridesByName: true;
  } | null;
}
export interface ConfigImportResult {
  zonesCreated: number; zonesUpdated: number;
  branchesCreated: number; branchesUpdated: number;
  pricingImported: boolean;
}
export interface DataQualityReport {
  generatedAt: string;
  ordersMissingDropoffCoords: number; ordersMissingZone: number;
  ordersMissingBranch: number; addressesMissingCoords: number;
  addressesMissingZone: number;
  duplicateCustomerPhones: { phoneSuffix: string; addressIds: string[]; labels: string[] }[];
  driversWithoutPhone: number; driversWithoutZones: number;
  inactiveZonesReferenced: string[]; vehiclesMaintenanceOverdue: string[];
  openOrders: number; totalOrders: number;
}


// ---- Wave 10: generic inbox, analytics, mapped import -----------------
// Proposal defaults only; no owner decision is invented. Analytics
// weights/windows and import aliases are proposals (D-053).

/** Non-payment inbound event recorded through the consumer inbox. */
export interface ConsumerInboxEventInput {
  provider: string;
  eventId: string;
  eventType: string;
  /** Hashed (SHA-256) and discarded; never stored. */
  payload?: unknown;
}
export interface ConsumerInboxEventResult {
  entry: ConsumerInboxEntry;
  duplicate: boolean;
}

export interface AnalyticsCohort {
  /** Merchant-local month of the customer's first order, YYYY-MM. */
  cohortMonth: string;
  customers: number;
  /** retention[offset] = share ordering again that many months on. */
  retention: { monthOffset: number; activeCustomers: number; rate: number }[];
}
export interface DeliveryDurationStats {
  count: number;
  meanMinutes: number | null;
  p50Minutes: number | null;
  p90Minutes: number | null;
  p95Minutes: number | null;
  p99Minutes: number | null;
  /** Nearest-rank percentiles over created->delivered minutes. */
  method: "nearest-rank";
}
export interface ZoneHeatRow {
  zoneId: string | null;
  zoneName: string;
  orders: number;
  delivered: number;
  failed: number;
  returned: number;
  share: number;
}
export interface DriverScorecardRow {
  driverId: string;
  driverName: string;
  delivered: number;
  failed: number;
  returned: number;
  outcomes: number;
  deliveryRate: number | null;
  onTimeDelivered: number;
  onTimeEligible: number;
  onTimeRate: number | null;
  collections: number;
  partialCollections: number;
  partialRate: number | null;
  codCollectedMinor: number;
  meanDeliveryMinutes: number | null;
  /** 0..100, null with no outcomes; see formula on the report. */
  score: number | null;
}
export interface MerchantAnalytics {
  merchantId: string;
  from: string;
  to: string;
  timezone: string;
  generatedAt: string;
  cohorts: AnalyticsCohort[];
  deliveryDurations: DeliveryDurationStats;
  zoneHeat: ZoneHeatRow[];
  driverScorecards: DriverScorecardRow[];
  /** Transparent proposal formula; weights renormalize over present parts. */
  scoreFormula: {
    weights: { deliveryRate: number; onTimeRate: number; nonPartialRate: number };
    weightsAreProposal: true;
    description: string;
  };
}

/** Canonical order-import field -> source CSV header name. */
export type OrderImportMapping = Partial<Record<string, string>>;
export interface MappedOrderImportInput {
  csvText: string;
  mapping?: OrderImportMapping;
  /** Fallbacks for unmapped/empty canonical fields. */
  defaults?: Partial<Record<string, string>>;
  /** How a mapped codAmountMinor column is denominated. */
  codAmountUnit?: "minor" | "major";
  /** How a mapped weightGrams column is denominated. */
  weightUnit?: "grams" | "kilograms";
  /** Wave 12: caller batch key; default derives from content hash. */
  batchKey?: string;
  /** Wave 12: optional preview binding token from preview. */
  previewToken?: string;
}
export interface MappedOrderImportPreview {
  headers: string[];
  rowCount: number;
  suggestedMapping: OrderImportMapping;
  mapping: OrderImportMapping;
  /** First mapped rows in canonical field shape (manager's own data). */
  sample: Record<string, string>[];
  /** Dry-run validation errors; empty means commit would validate. */
  errors: ImportRowError[];
  valid: boolean;
  /** Wave 12: SHA-256 of the canonical transformed CSV. */
  contentHash: string;
  /** Wave 12: binding token; commit may present it to prove same file. */
  previewToken: string;
  /** True when this content was already committed for the merchant. */
  alreadyImported: boolean;
}

export interface MappedOrderImportResult {
  imported: number;
  orderIds: string[];
  duplicate: boolean;
  batchId: string;
  batchKey: string;
  contentHash: string;
}

// ---- Wave 4: operations intelligence ----------------------------------
// Read-only, manager-only. A route suggestion never assigns or
// mutates; anomaly flags are prompts to review under proposal
// thresholds; reconciliation/journal amounts are exact integer
// minor units recomputed from the append-only money records.

export interface RouteSuggestionStop {
  sequence: number;
  orderId: string;
  orderNumber: number | null;
  location: GeoPoint;
  zoneId: string | null;
  branchId: string | null;
  legDistanceMeters: number;
  cumulativeDistanceMeters: number;
  /** Leg travel time when the distance provider supplies it. */
  legDurationSeconds: number | null;
}

export interface RouteSuggestion {
  merchantId: string;
  driverId: string | null;
  source: "driver" | "unassigned" | "explicit";
  /** Suggestion only: nothing was assigned or mutated. */
  suggestionOnly: true;
  startLocation: GeoPoint | null;
  stops: RouteSuggestionStop[];
  /** Distance provider that produced the matrix (pattern 6). */
  distanceProvider: string;
  totalDistanceMeters: number;
  /** Sum of leg durations; null when any leg duration is unknown. */
  totalDurationSeconds: number | null;
  nearestNeighborDistanceMeters: number;
  improvementMeters: number;
  /** Eligible orders with no dropoff coordinates, never guessed. */
  withoutCoordinates: { orderId: string; orderNumber: number | null }[];
  excluded: {
    orderId: string;
    orderNumber: number | null;
    reason: "terminal_status" | "zone_incompatible" | "assigned_to_other_driver";
  }[];
  /** Sequenced stops beyond the capacity limit, in route order. */
  deferredOverCapacity: { orderId: string; orderNumber: number | null }[];
  capacity: {
    maxActiveOrders: number | null;
    activeOrders: number;
    /** Stop limit applied to this suggestion; null = no limit. */
    limitApplied: number | null;
  };
  generatedAt: string;
}

export interface CashAnomalyDriver {
  driverId: string;
  driverName: string;
  collections: number;
  collectedMinor: number;
  expectedMinor: number;
  partialCollections: number;
  partialRate: number;
  partialOutstandingMinor: number;
  shortageAdjustments: number;
  shortageMinor: number;
  adjustmentsMinor: number;
  handovers: number;
  handedOverMinor: number;
  disputedHandovers: number;
  /** Cumulative driver cash outstanding at period end. */
  outstandingMinor: number;
  flags: {
    type:
      | "frequent_partial_collection"
      | "repeated_shortage"
      | "large_shortage_total"
      | "high_outstanding";
    detail: string;
  }[];
}

export interface CashAnomalyReport {
  merchantId: string;
  from: string;
  to: string;
  /** Proposal thresholds (owner review pending), echoed exactly. */
  thresholds: CashAnomalyThresholds;
  thresholdsAreProposal: true;
  drivers: CashAnomalyDriver[];
  flaggedDrivers: number;
}

export interface ReconciliationCheck {
  key: string;
  expectedMinor: number;
  actualMinor: number;
  differenceMinor: number;
  ok: boolean;
}

export interface DailyReconciliation {
  merchantId: string;
  date: string;
  timezone: string;
  openingDriverCashMinor: number;
  collectionsMinor: number;
  expectedCollectionsMinor: number;
  partialOutstandingCreatedMinor: number;
  debtCollectedByDriverMinor: number;
  debtCollectedDirectMinor: number;
  debtWrittenOffMinor: number;
  handoversMinor: number;
  adjustmentsMinor: number;
  closingDriverCashMinor: number;
  openingCustomerDebtMinor: number;
  closingCustomerDebtMinor: number;
  deliveryFeesMinor: number;
  driverEarningsMinor: number;
  /**
   * Explicit zero-difference equation:
   * opening + collections + debtByDriver - handovers
   *   + adjustments - closing = differenceMinor (0 when balanced).
   */
  equation: {
    openingMinor: number;
    inflowsMinor: number;
    handoversMinor: number;
    adjustmentsMinor: number;
    closingMinor: number;
    differenceMinor: number;
  };
  checks: ReconciliationCheck[];
  balanced: boolean;
  drivers: {
    driverId: string;
    driverName: string;
    openingMinor: number;
    collectedMinor: number;
    handedOverMinor: number;
    adjustmentsMinor: number;
    closingMinor: number;
  }[];
}

export interface AccountingJournal {
  merchantId: string;
  from: string;
  to: string;
  currency: string;
  /** Proposal chart of accounts; see operations.ts. */
  accountsAreProposal: true;
  entries: JournalEntry[];
  totals: {
    debitMinor: number;
    creditMinor: number;
    differenceMinor: number;
  };
  csv: string;
}

/** Printable order label (Wave 4): minimal customer/address data. */
export interface OrderLabel {
  merchantId: string;
  orderId: string;
  orderNumber: number;
  /** Exact Code 128 payload: the order number as decimal text. */
  barcodeText: string;
  barcodeFormat: "code128-b";
  barcodeSvg: string;
  customerName: string;
  dropoffAddress: string;
  branchId: string | null;
  branchName: string | null;
  codAmountMinor: number;
  status: OrderStatus;
}

export interface DriverDailyStats {
  driverId: string;
  driverName: string;
  /** Delivered events ACTED by this driver that day (G-14), not
   *  orders currently assigned to them. */
  deliveredCount: number;
  /** Delivery collections + debt collected by this driver (G-03). */
  collectedMinor: number;
  /** Signed cash adjustments for this driver that day (G-01). */
  adjustmentsMinor: number;
  /** Handovers of this driver currently disputed (G-04). */
  disputedHandovers: number;
}

/**
 * One merchant's closing numbers for one calendar date IN THE
 * MERCHANT'S TIMEZONE (G-14; default Asia/Riyadh). Timestamps stay
 * UTC; the date window is [local midnight, next local midnight).
 * Outcome counts are distinct orders reaching that status in the
 * window. codCollectedMinor is delivery collections plus customer
 * debt collected BY DRIVERS (cash into driver hands); debt paid
 * directly to the merchant is debtCollectedDirectMinor and never
 * enters driver cash. codOutstandingMinor is the cumulative driver
 * cash position at window end: collected - handed over + signed
 * cash adjustments (G-01). customerDebtOutstandingMinor is the
 * cumulative partial-COD debt still owed by customers at window
 * end (G-03). pendingReturns is as of window end: returns created
 * before it and not yet received back by then. Per-driver outcome
 * counts attribute by the status event's actor, not the order's
 * current assignee.
 */
export interface DailyReport {
  merchantId: string;
  date: string;
  timezone: string;
  /**
   * Wave 4 branch scope; null = whole merchant. Branch reports
   * attribute order-linked money (collections, debt) through the
   * order's branch; driver-level handovers/adjustments carry no
   * branch and are excluded rather than guessed.
   */
  branchId: string | null;
  ordersCreated: number;
  delivered: number;
  failed: number;
  returned: number;
  cancelled: number;
  /** delivered / (delivered + failed + returned); 0 when no outcomes. */
  deliverySuccessRate: number;
  codCollectedMinor: number;
  codHandedOverMinor: number;
  /** Signed cash adjustments recorded in the window (G-01). */
  codAdjustmentsMinor: number;
  codOutstandingMinor: number;
  /** Customer debt collected in the window, both routes (G-03). */
  debtCollectedMinor: number;
  debtCollectedByDriverMinor: number;
  debtCollectedDirectMinor: number;
  /** Customer debt written off in the window (G-03). */
  debtWrittenOffMinor: number;
  /** Cumulative customer debt outstanding at window end (G-03). */
  customerDebtOutstandingMinor: number;
  /** Handovers recorded up to window end, currently disputed (G-04). */
  disputedHandovers: number;
  disputedHandoverMinor: number;
  pendingReturns: number;
  drivers: DriverDailyStats[];
}


export interface DriverWeeklyStats {
  driverId: string;
  driverName: string;
  /** Outcome events acted by this driver in the window (G-14). */
  delivered: number;
  failed: number;
  returned: number;
  codCollectedMinor: number;
  codHandedOverMinor: number;
  /** Signed cash adjustments for this driver in the window (G-01). */
  adjustmentsMinor: number;
  disputedHandovers: number;
  /** Cumulative collected - handed over + adjustments at week end. */
  codOutstandingMinor: number;
}

/**
 * Pilot weekly metrics (Phase E) for the 7-day window starting at
 * weekStart (inclusive) in the MERCHANT'S TIMEZONE (G-14) —
 * weekEnd is the last local day, inclusive. Outcome counts are
 * distinct orders reaching that status inside the window; medians
 * are over orders delivered inside the window (null when none).
 * Money semantics match DailyReport. Failure reasons come from each
 * failed order's last failed event in the window: the free-text
 * note when given, else the canonical reason code, else
 * "unspecified" for pre-Wave-1 events.
 */
export interface WeeklyReport {
  merchantId: string;
  weekStart: string;
  weekEnd: string;
  timezone: string;
  ordersCreated: number;
  delivered: number;
  failed: number;
  returned: number;
  cancelled: number;
  /** delivered / (delivered + failed + returned); 0 when no outcomes. */
  deliverySuccessRate: number;
  medianAssignedToDeliveredMinutes: number | null;
  medianCreatedToDeliveredMinutes: number | null;
  codCollectedMinor: number;
  codHandedOverMinor: number;
  codAdjustmentsMinor: number;
  codOutstandingMinor: number;
  debtCollectedMinor: number;
  debtCollectedByDriverMinor: number;
  debtCollectedDirectMinor: number;
  debtWrittenOffMinor: number;
  customerDebtOutstandingMinor: number;
  disputedHandovers: number;
  disputedHandoverMinor: number;
  pendingReturns: number;
  failureReasons: { reason: string; count: number }[];
  drivers: DriverWeeklyStats[];
}

/** One export row; deliberately contains no tokens or hashes. */
export interface OrderExportRow {
  id: string;
  createdAt: string;
  updatedAt: string;
  status: OrderStatus;
  customerName: string;
  customerPhone: string;
  pickupAddress: string;
  dropoffAddress: string;
  pickupLat: number | null;
  pickupLng: number | null;
  dropoffLat: number | null;
  dropoffLng: number | null;
  items: string;
  externalRef: string | null;
  weightGrams: number | null;
  codAmountMinor: number;
  driverId: string | null;
  driverName: string | null;
}

/**
 * Unified COD settlement export row. Wave 1 adds adjustment (signed
 * amountMinor), debt_collection, and debt_write_off rows so the
 * export reconciles with the reports (G-01/G-03). driverId is null
 * for manager-direct debt collections and write-offs.
 */
export interface SettlementExportRow {
  recordType:
    | "collection"
    | "handover"
    | "adjustment"
    | "debt_collection"
    | "debt_write_off";
  id: string;
  at: string;
  driverId: string | null;
  driverName: string | null;
  orderId: string | null;
  expectedMinor: number | null;
  collectedMinor: number | null;
  outstandingMinor: number | null;
  partial: boolean | null;
  amountMinor: number | null;
  note: string | null;
}

/** Driver cash position including Wave 1 ledger movements. */
export interface DriverCodSummary extends SettlementSummary {
  /** Signed sum of cash adjustments (G-01). */
  totalAdjustmentsMinor: number;
  /** Customer debt this driver collected later (G-03), included in
   *  totalCollectedMinor. */
  totalDebtCollectedMinor: number;
  /** This driver's handovers currently disputed (G-04). */
  disputedHandovers: number;
}

/** One order's customer-debt position (G-03). */
export interface CustomerDebt {
  orderId: string;
  customerName: string;
  customerPhone: string;
  /** Driver who delivered (original partial collection). */
  driverId: string;
  collectionId: string;
  expectedMinor: number;
  collectedAtDeliveryMinor: number;
  /** Original partial remainder before later collection/write-off. */
  originalDebtMinor: number;
  debtCollectedMinor: number;
  writtenOffMinor: number;
  /** Still owed by the customer. */
  outstandingMinor: number;
  at: string;
}

/** Editable order fields (G-10); all optional, at least the given
 *  ones are validated and change-logged. */
export interface EditOrderInput {
  customerName?: string;
  customerPhone?: string;
  pickupAddress?: string;
  dropoffAddress?: string;
  pickupLocation?: GeoPoint | null;
  dropoffLocation?: GeoPoint | null;
  items?: OrderItem[];
  parcel?: CreateOrderInput["parcel"];
  addressNote?: string | null;
  deliveryInstructions?: string | null;
  codAmountMinor?: number;
  deliveryWindowStart?: string | null;
  deliveryWindowEnd?: string | null;
  priority?: OrderPriority;
  slaDueAt?: string | null;
  zoneId?: string | null;
  branchId?: string | null;
  note?: string | null;
}

/** Per-order outcome of a bulk assign/reassign (G-28). */
export interface BulkAssignResult {
  orderId: string;
  driverId: string;
  ok: boolean;
  order?: Order;
  errorCode?: string;
  error?: string;
}

export interface OrderEventChainVerification {
  merchantId: string;
  valid: boolean;
  totalEntries: number;
  hashedEntries: number;
  /** Pre-Wave-12 events without a hash, tolerated as legacy. */
  legacyEntries: number;
  brokenEntryId: string | null;
  headHash: string | null;
}

export interface AuditChainVerification {
  valid: boolean;
  totalEntries: number;
  hashedEntries: number;
  /** Pre-Wave-2 entries without a hash, tolerated as legacy. */
  legacyEntries: number;
  /** First entry whose hash/prevHash does not verify, else null. */
  brokenEntryId: string | null;
  headHash: string | null;
}

export interface RetentionPurgeResult {
  dryRun: boolean;
  merchantId: string | null;
  at: string;
  notificationsDeleted: number;
  notificationSecretsScrubbed: number;
  driverLocationsDeleted: number;
  /** Wave 9: retained location-history pings purged (same cutoff). */
  driverLocationHistoryDeleted: number;
  webhookDeliveriesDeleted: number;
  /**
   * Expired reset/verification tokens purged via the injected auth
   * store hook (Wave 4). 0 with authTokenPurgeConfigured=false when
   * no hook is wired — never a faked count.
   */
  authTokensPurged: number;
  authTokensByPurpose: {
    passwordReset: number;
    emailVerification: number;
  };
  authTokenPurgeConfigured: boolean;
  /** Money, audit, and order records are never purged. */
  protectedRecordsPurged: 0;
}

/** Retention defaults (G-30) — owner policy placeholders, Q-010. */
export const RETENTION_DEFAULTS = {
  notificationDays: 90,
  driverLocationDays: 7,
  webhookDeliveryDays: 90,
} as const;

/**
 * Wave 9 location-history caps (pattern 13, proposal values, owner
 * policy pending): at most one retained ping per driver per 15s
 * (the last-point update itself is never throttled, and geofence
 * evaluation runs on every ping), at most 10080 retained pings per
 * driver (7 days at one per minute; oldest trimmed first), and
 * history reads return at most 500 points.
 */
export const LOCATION_HISTORY_MIN_INTERVAL_MS = 15_000;
export const LOCATION_HISTORY_MAX_PINGS_PER_DRIVER = 10_080;
export const LOCATION_HISTORY_MAX_READ_LIMIT = 500;

/** One discrepancy found by verifyOrderTimeline (pattern 3). */
export interface TimelineDiscrepancy {
  code:
    | "missing_events"
    | "invalid_creation_event"
    | "chain_break"
    | "illegal_transition"
    | "missing_actor"
    | "invalid_timestamp"
    | "timestamp_regression"
    | "missing_reason"
    | "invalid_reason"
    | "unexpected_reason"
    | "status_mismatch";
  eventId: string | null;
  message: string;
}

export interface TimelineVerification {
  merchantId: string;
  orderId: string;
  storedStatus: OrderStatus;
  /** Status rebuilt purely from order_events; null if no events. */
  rebuiltStatus: OrderStatus | null;
  eventCount: number;
  consistent: boolean;
  discrepancies: TimelineDiscrepancy[];
  checkedAt: string;
}

/** Safe distance-provider view: never a URL, credential, or key. */
export interface DistanceProviderStatus {
  provider: "haversine" | "http-matrix";
  configured: boolean;
  style: string | null;
}

/** Manager-safe consumer-inbox view: no payload, secrets, or PII. */
export type ConsumerInboxView = ConsumerInboxEntry;

/** Statuses counting against a driver's maxActiveOrders (G-28). */
export const ACTIVE_ORDER_STATUSES: readonly OrderStatus[] = [
  "assigned",
  "picked_up",
  "in_transit",
  "failed",
];

/** One stuck (non-terminal, stale) order for escalation (G-10). */
export interface StuckOrder {
  order: Order;
  /** When the order entered its current status (last event). */
  statusSince: string;
  ageHours: number;
  deliveryAttempts: number;
  /** True when the attempt cap is hit and a manager must decide. */
  awaitingManagerDecision: boolean;
}

export interface ImportRowError {
  /** 1-based CSV line number (the header is line 1). */
  row: number;
  message: string;
}

/** CSV import failed validation; nothing was imported. */
export class OrderImportError extends ValidationError {
  errors: ImportRowError[];
  constructor(errors: ImportRowError[]) {
    super(`Order import failed with ${errors.length} error(s); nothing imported`);
    this.name = "OrderImportError";
    this.errors = errors;
  }
}

export const MAX_IMPORT_ROWS = 500;

/** Documented CSV import columns (Phase E). Required first. */
export const ORDER_IMPORT_COLUMNS = {
  required: [
    "customerName",
    "customerPhone",
    "pickupAddress",
    "dropoffAddress",
    "itemDescription",
  ],
  optional: [
    "externalRef",
    "itemQuantity",
    "weightGrams",
    "codAmountMinor",
    "pickupLat",
    "pickupLng",
    "dropoffLat",
    "dropoffLng",
    "deliveryWindowStart",
    "deliveryWindowEnd",
    "priority",
    "slaDueAt",
    "zoneId",
  ],
} as const;

// ---- Commercial (Phase F) -------------------------------------------

export interface PlanInput {
  slug: string;
  name: string;
  monthlyPriceMinor?: number;
  limits?: Partial<PlanLimits>;
  isDefault?: boolean;
  active?: boolean;
}

export interface UsageSummary {
  /** Counting window for ordersThisPeriod (subscription period). */
  periodStart: string;
  periodEnd: string;
  /** Orders created in the window, any status (anti-abuse). */
  ordersThisPeriod: number;
  activeDrivers: number;
  /** merchant_manager + merchant_staff users. */
  staffSeats: number;
}

/** Wave 8 (pattern 5): outcome of an idempotent usage backfill. */
export interface UsageBackfillResult {
  merchantId: string;
  /** Events inserted by this call (0 when already backfilled). */
  inserted: number;
  /** Total usage events for the merchant after the call. */
  totalEvents: number;
}

/** Wave 8: usage recomputed from the event ledger for a period. */
export interface RecomputedUsage extends UsageSummary {
  source: "usage_events" | "entity_fallback";
  eventCount: number;
}

/** Wave 8 (patterns 11/9): derived-balance verification result. */
export interface MoneyLedgerVerification {
  merchantId: string;
  checkedAt: string;
  /** No outstanding discrepancies and no duplicate source keys. */
  healthy: boolean;
  drivers: {
    driverId: string;
    /** Outstanding recomputed counting each source key once. */
    derivedOutstandingMinor: number;
    /** Outstanding as summaries/reports compute it (raw row sums). */
    reportedOutstandingMinor: number;
    differenceMinor: number;
  }[];
  /** Drivers whose derived and reported outstanding disagree. */
  discrepancies: {
    driverId: string;
    derivedOutstandingMinor: number;
    reportedOutstandingMinor: number;
    differenceMinor: number;
  }[];
  duplicateSourceKeys: {
    sourceKey: string;
    count: number;
    movements: { type: string; id: string }[];
  }[];
  /**
   * Movement totals vs audit-entry totals per type. A mismatch
   * means a movement row was altered/added outside the service
   * (or predates audit coverage); informational next to the
   * outstanding discrepancies, never silently ignored.
   */
  auditChecks: {
    type: string;
    movementsMinor: number;
    auditMinor: number;
    differenceMinor: number;
    ok: boolean;
  }[];
  movementCounts: Record<string, number>;
  /** Legacy rows whose source key is derived, not stored. */
  legacyDerivedSourceKeys: number;
}

export interface MerchantSubscriptionView {
  merchantId: string;
  /** Null for admin-onboarded merchants with no plan assigned yet. */
  subscription: Subscription | null;
  plan: Plan | null;
  usage: UsageSummary;
}

export interface AdminMerchantView {
  merchant: Merchant;
  subscription: Subscription | null;
  plan: Plan | null;
  usage: UsageSummary;
  usersCount: number;
  driversCount: number;
  ordersTotal: number;
}

export interface PlatformTotals {
  merchantsTotal: number;
  merchantsActive: number;
  merchantsSuspended: number;
  subscriptionsByStatus: Record<string, number>;
  usersTotal: number;
  driversTotal: number;
  ordersTotal: number;
  invoicesByStatus: Record<string, number>;
  /** Cash actually received on invoices (partial payments count; credits do not). */
  paidInvoicesMinor: number;
  /**
   * Sum of monthly prices of active subscriptions. Meaningless
   * while prices are 0 placeholders; kept for when pricing lands.
   */
  monthlyRecurringMinor: number;
}

export interface SignupResult {
  merchant: Merchant;
  manager: User;
  subscription: Subscription;
}

/**
 * Seeded plan catalogue: editable data, NOT pricing. Every price is
 * 0 with pricePlaceholder=true until the owner decides pricing
 * (docs/BILLING.md). Limits are starting points, also editable.
 */
export const DEFAULT_PLANS: readonly Omit<
  Plan,
  "createdAt" | "updatedAt"
>[] = [
  {
    id: "plan-starter",
    slug: "starter",
    name: "الأساسية",
    monthlyPriceMinor: 0,
    currency: "SAR",
    pricePlaceholder: true,
    limits: { maxDrivers: 5, maxOrdersPerMonth: 500, maxStaffSeats: 3 },
    isDefault: true,
    active: true,
  },
  {
    id: "plan-growth",
    slug: "growth",
    name: "النمو",
    monthlyPriceMinor: 0,
    currency: "SAR",
    pricePlaceholder: true,
    limits: { maxDrivers: 20, maxOrdersPerMonth: 3000, maxStaffSeats: 10 },
    isDefault: false,
    active: true,
  },
  {
    id: "plan-pro",
    slug: "pro",
    name: "الاحترافية",
    monthlyPriceMinor: 0,
    currency: "SAR",
    pricePlaceholder: true,
    limits: { maxDrivers: null, maxOrdersPerMonth: null, maxStaffSeats: null },
    isDefault: false,
    active: true,
  },
];

/**
 * Phase 1 core: merchants (tenants), users/roles, drivers, and the
 * order lifecycle.
 *
 * Tenant isolation rule: every merchant-scoped operation takes an
 * explicit merchantId, the actor must belong to that merchant, and any
 * entity touched must belong to that merchant. Platform admins manage
 * merchants but cannot operate inside one.
 *
 * Role rules:
 * - platform_admin: create merchants; no access to merchant operations.
 * - merchant_manager: manage users/drivers, create orders, assign and
 *   unassign drivers, cancel orders, mark returns.
 * - merchant_staff: create orders and read merchant data.
 * - driver: read own assigned orders and advance their delivery status.
 */
export class LogisticsService {
  repo: Repository;
  idGen: () => string;
  now: () => string;
  trackingTokenGen: () => string;
  confirmationCodeGen: () => string;
  trialDays: number;
  vatRateBps: number;
  requireVerifiedEmailForOrders: boolean;
  maxDeliveryAttempts: number;
  sellerName: string | null;
  sellerVatNumber: string | null;
  paymentProvider: string | null;
  authTokenRetention: AuthTokenRetentionPurger | null;
  distanceProvider: DistanceProvider;
  private mutationQueue: Promise<unknown> = Promise.resolve();
  analyticsCacheTtlMs: number;
  private analyticsCache = new Map<
    string,
    { expiresAtMs: number; result: MerchantAnalytics }
  >();

  /** Wave 12: order events invalidate that merchant's analytics. */
  private invalidateAnalyticsCache(merchantId: string): void {
    for (const key of this.analyticsCache.keys()) {
      if (key.startsWith(`${merchantId}|`)) this.analyticsCache.delete(key);
    }
  }

  constructor(repo: Repository, options: ServiceOptions = {}) {
    this.repo = repo;
    this.idGen = options.idGen ?? (() => crypto.randomUUID());
    this.now = options.now ?? (() => new Date().toISOString());
    this.trackingTokenGen =
      options.trackingTokenGen ?? (() => randomBytes(24).toString("base64url"));
    this.confirmationCodeGen =
      options.confirmationCodeGen ??
      (() => String(randomInt(0, 1_000_000)).padStart(6, "0"));
    this.trialDays =
      options.trialDays !== undefined &&
      Number.isInteger(options.trialDays) &&
      options.trialDays >= 1 &&
      options.trialDays <= 90
        ? options.trialDays
        : 14;
    this.vatRateBps =
      options.vatRateBps !== undefined &&
      Number.isInteger(options.vatRateBps) &&
      options.vatRateBps >= 0 &&
      options.vatRateBps <= 10_000
        ? options.vatRateBps
        : 0;
    this.requireVerifiedEmailForOrders =
      options.requireVerifiedEmailForOrders !== false;
    this.maxDeliveryAttempts =
      options.maxDeliveryAttempts !== undefined &&
      Number.isInteger(options.maxDeliveryAttempts) &&
      options.maxDeliveryAttempts >= 1 &&
      options.maxDeliveryAttempts <= 10
        ? options.maxDeliveryAttempts
        : DEFAULT_MAX_DELIVERY_ATTEMPTS;
    this.sellerName = options.sellerName?.trim() || null;
    this.sellerVatNumber = options.sellerVatNumber?.trim() || null;
    this.paymentProvider = options.paymentProvider?.trim() || null;
    this.analyticsCacheTtlMs =
      options.analyticsCacheTtlMs !== undefined &&
      Number.isInteger(options.analyticsCacheTtlMs) &&
      options.analyticsCacheTtlMs >= 0 &&
      options.analyticsCacheTtlMs <= 3_600_000
        ? options.analyticsCacheTtlMs
        : 60_000;
    this.authTokenRetention = options.authTokenRetention ?? null;
    this.distanceProvider =
      options.distanceProvider ?? new HaversineDistanceProvider();
    // Serialize mutating operations within this process so concurrent
    // calls cannot interleave check-then-write sequences (bootstrap
    // twice, double delivery, parallel handovers exceeding cash).
    // A notification sender must not call back into a mutating method.
    //
    // Wave 1 (G-02): most mutations additionally run inside a
    // repository transaction, so a failure mid-flow rolls every
    // write back. The queue-only list below manages its own
    // transaction boundaries because part of the flow must commit
    // independently of the outcome — the lazy subscription refresh
    // (trial expiry -> past_due + invoice) is a system transition
    // that persists even when the caller's action is then rejected
    // for plan limits — or because it calls an external sender
    // (dispatchNotifications), whose side effects cannot roll back.
    const transactional = [
      "bootstrapPlatformAdmin",
      "createMerchant",
      "assignOrder",
      "unassignOrder",
      "rotateOrderTrackingToken",
      "resetOrderConfirmationCode",
      "editOrder",
      "approveDeliveryRetry",
      "recordDriverLocation",
      "setDriverLocationSharing",
      "recordCodHandover",
      "acknowledgeCodHandover",
      "disputeCodHandover",
      "resolveCodHandoverDispute",
      "recordCashAdjustment",
      "reverseCodHandover",
      "recordDebtCollection",
      "writeOffCustomerDebt",
      "markOrderReturned",
      "confirmReturnReceipt",
      "markEmailVerified",
      "disableUser",
      "enableUser",
      "changeUserRole",
      "setDriverActive",
      // Phase F commercial mutations.
      "createPlan",
      "updatePlan",
      "suspendMerchant",
      "reactivateMerchant",
      "extendTrial",
      "changePlan",
      "cancelSubscription",
      "reactivateSubscription",
      // issueInvoice/recordInvoicePayment/voidInvoice/
      // createCreditNote are queueOnly below: their period-lock
      // check must audit a blocked attempt OUTSIDE the mutation
      // transaction, or the rollback would erase the audit.
      "updateMerchantSettings",
      "updateOnboardingProgress",
      // Integrations mutations.
      "createApiKey",
      "revokeApiKey",
      "createWebhookEndpoint",
      "updateWebhookEndpoint",
      "deleteWebhookEndpoint",
      "sendWebhookTestPing",
      // Wave 2 mutations.
      "createZone",
      "updateZone",
      "deleteZone",
      "updateDriverCapacity",
      "reassignOrder",
      "respondToAssignment",
      "sweepInvoiceDunning",
      "createDataRequest",
      "updateDataRequestStatus",
      "exportMerchantData",
      "exportAuditLog",
      "runRetentionPurge",
      // Wave 3 mutations.
      "updatePricingPolicy",
      "createCheckoutSession",
      "cancelCheckoutSession",
      "requestRefund",
      "cancelRefund",
      "upsertFeatureFlag",
      "closeFinancialPeriod",
      "reopenFinancialPeriod",
      "merchantChangePlan",
      "merchantCancelSubscription",
      "merchantReactivateSubscription",
      // Wave 4 branch mutations.
      "createBranch",
      "updateBranch",
      "deleteBranch",
      // Wave 5 mutations.
      "createCustomerAddress",
      "updateCustomerAddress",
      "deleteCustomerAddress",
      "createRecurringTemplate",
      "updateRecurringTemplate",
      "deleteRecurringTemplate",
      "createVehicle",
      "updateVehicle",
      "deleteVehicle",
      "createDriverShift",
      "updateDriverShift",
      "deleteDriverShift",
      "sweepInboxAlerts",
      "acknowledgeInboxAlert",
      "snoozeInboxAlert",
      "resolveInboxAlert",
      "createSavedFilter",
      "deleteSavedFilter",
      "importMerchantConfig",
      // Wave 8 mutations.
      "resolveSyncConflict",
      "recordSyncConflict",
      "backfillUsageEvents",
    ] as const;
    const queueOnly = [
      // deliverOrder manages its own transactions (G-08): a failed
      // confirmation-code attempt must COMMIT its counter increment
      // even though delivery is rejected, while a successful
      // delivery commits proof + COD + status atomically.
      "deliverOrder",
      // advanceOrderStatus manages its own transaction (Wave 8): a
      // sync-conflict record must COMMIT even though the stale
      // driver action is then rejected; the successful path still
      // runs in one transaction inside the method.
      "advanceOrderStatus",
      "createUser",
      "createDriver",
      "createOrder",
      "apiCreateOrder",
      "dispatchNotifications",
      // Serialized with mutations so a dispatcher can never send
      // an outbox row from a transaction that later rolls back.
      "dispatchWebhooks",
      "importOrders",
      "signupMerchant",
      "sweepSubscriptions",
      "generateInvoice",
      // Bulk assign commits per order so one failure cannot roll
      // back the orders that succeeded (per-order results, G-28).
      "bulkAssignOrders",
      // Wave 4: invoice ops manage their own transaction so a
      // period-lock block can be audited before throwing.
      "issueInvoice",
      "recordInvoicePayment",
      "voidInvoice",
      "createCreditNote",
      // Wave 5: plan enforcement commits separately, generation
      // itself is one transaction (see generateRecurringOrders).
      "generateRecurringOrders",
      "createOrderFromAddress",
      // Wave 9: applyPaymentEvent manages its own transactions so
      // the consumer-inbox `received` row commits before processing
      // (a crash leaves a resumable received entry, not a lost one),
      // while application + inbox finalization commit together.
      "applyPaymentEvent",
    ] as const;
    for (const name of transactional) {
      const original = (this[name] as (...args: any[]) => Promise<any>).bind(
        this,
      );
      (this as any)[name] = (...args: any[]) =>
        this.enqueueMutation(() =>
          this.repo.transaction(() => original(...args)),
        );
    }
    for (const name of queueOnly) {
      const original = (this[name] as (...args: any[]) => Promise<any>).bind(
        this,
      );
      (this as any)[name] = (...args: any[]) =>
        this.enqueueMutation(() => original(...args));
    }
  }

  private enqueueMutation<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.mutationQueue.then(fn, fn);
    this.mutationQueue = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  // ---- platform level -------------------------------------------------

  /** Creates the first platform admin; refuses once one exists. */
  async bootstrapPlatformAdmin(input: {
    name: string;
    email: string;
  }): Promise<User> {
    if ((await this.repo.countUsersByRole("platform_admin")) > 0) {
      throw new ForbiddenError("Platform admin already exists");
    }
    await this.requireEmailAvailable(input.email);
    const user: User = {
      id: this.idGen(),
      merchantId: null,
      name: requireText(input.name, "name", LIMITS.name),
      email: requireEmail(input.email),
      role: "platform_admin",
      emailVerified: false,
      createdAt: this.now(),
    };
    await this.repo.insertUser(user);
    return user;
  }

  async createMerchant(
    actorId: string,
    input: { name: string; timezone?: string },
  ): Promise<Merchant> {
    const actor = await this.requireActor(actorId);
    if (actor.role !== "platform_admin") {
      throw new ForbiddenError("Only a platform admin can create merchants");
    }
    const merchant: Merchant = {
      id: this.idGen(),
      name: requireText(input.name, "name", LIMITS.merchantName),
      createdAt: this.now(),
      timezone: requireTimezone(input.timezone),
      status: "active",
      suspendedAt: null,
      suspensionReason: null,
      origin: "admin",
      profile: { phone: null, city: null, logoUrl: null },
      notificationPreferences: {
        customerOrderUpdates: true,
        merchantOutcomeAlerts: true,
      },
    };
    await this.repo.insertMerchant(merchant);
    return merchant;
  }

  // ---- users and drivers ----------------------------------------------

  async createUser(
    actorId: string,
    merchantId: string,
    input: { name: string; email: string; role: Role },
  ): Promise<User> {
    const actor = await this.requireMerchantManagerOrAdmin(actorId, merchantId);
    if (!ROLES.includes(input.role)) {
      throw new ValidationError(`Unknown role: ${String(input.role)}`);
    }
    if (input.role === "platform_admin" || input.role === "driver") {
      throw new ValidationError(
        `Role ${input.role} cannot be created here; use createDriver for drivers`,
      );
    }
    // Validate everything before any write (G-06 pattern).
    const name = requireText(input.name, "name", LIMITS.name);
    const email = requireEmail(input.email);
    await this.requireEmailAvailable(email);
    // Plan staff-seat limit (Phase F); platform admin is exempt so a
    // first manager can always be created for a merchant.
    if (actor.role !== "platform_admin") {
      await this.enforcePlanLimit(merchantId, "staffSeats", 1);
    }
    const user: User = {
      id: this.idGen(),
      merchantId,
      name,
      email,
      role: input.role,
      emailVerified: false,
      active: true,
      disabledAt: null,
      disabledReason: null,
      createdAt: this.now(),
    };
    await this.repo.transaction(async () => {
      await this.repo.insertUser(user);
      await this.recordUsageEvent({
        merchantId,
        type: "staff_seat_created",
        resource: "staffSeats",
        entityId: user.id,
        quantity: 1,
        at: user.createdAt,
        sourceKey: `staff_seat_created:${user.id}`,
      });
    });
    return user;
  }

  /** Creates the driver's login user and driver profile together. */
  async createDriver(
    actorId: string,
    merchantId: string,
    input: {
      name: string;
      email: string;
      phone: string;
      vehicle?: string | null;
      /** Wave 2 (G-28); null/absent = unlimited / all zones. */
      maxActiveOrders?: number | null;
      zoneIds?: string[];
    },
  ): Promise<Driver> {
    const actor = await this.requireMerchantManagerOrAdmin(actorId, merchantId);
    // G-06: validate EVERY field before the first write, so a bad
    // phone/vehicle can never leave an orphan login user behind;
    // the two inserts then run in one transaction (G-02), so a
    // storage failure on the driver row rolls the user back too.
    const name = requireText(input.name, "name", LIMITS.name);
    const email = requireEmail(input.email);
    const phone = requirePhone(input.phone);
    const vehicle = optionalText(input.vehicle, "vehicle", LIMITS.vehicle);
    const maxActiveOrders = requireMaxActiveOrders(input.maxActiveOrders);
    const zoneIds = await this.requireZoneIds(merchantId, input.zoneIds);
    await this.requireEmailAvailable(email);
    if (actor.role !== "platform_admin") {
      await this.enforcePlanLimit(merchantId, "drivers", 1);
    }
    const at = this.now();
    const user: User = {
      id: this.idGen(),
      merchantId,
      name,
      email,
      role: "driver",
      emailVerified: false,
      active: true,
      disabledAt: null,
      disabledReason: null,
      createdAt: at,
    };
    const driver: Driver = {
      id: this.idGen(),
      merchantId,
      userId: user.id,
      name: user.name,
      phone,
      vehicle,
      active: true,
      disabledAt: null,
      disabledReason: null,
      locationSharing: false,
      maxActiveOrders,
      zoneIds,
      createdAt: at,
    };
    await this.repo.transaction(async () => {
      await this.repo.insertUser(user);
      await this.repo.insertDriver(driver);
      await this.recordUsageEvent({
        merchantId,
        type: "driver_activated",
        resource: "drivers",
        entityId: driver.id,
        quantity: 1,
        at,
        sourceKey: `driver_activated:${driver.id}:initial`,
      });
    });
    return driver;
  }

  /** Emails are the login identity, so they are unique platform-wide. */
  private async requireEmailAvailable(email: unknown): Promise<void> {
    const normalized = requireEmail(email);
    if (await this.repo.getUserByEmail(normalized)) {
      throw new ValidationError("Email is already in use");
    }
  }

  /** Marks a user's email verified (called after token confirmation). */
  async markEmailVerified(userId: string): Promise<User> {
    const user = await this.repo.getUser(userId);
    if (!user) {
      throw new NotFoundError("User not found");
    }
    const updated = { ...user, emailVerified: true };
    await this.repo.updateUser(updated);
    return updated;
  }

  /**
   * Driver roster (G-15 least privilege): manager/staff only. A
   * driver sees only their own profile/today view, never the
   * merchant's driver list (names, phones, vehicles).
   */
  async listDrivers(actorId: string, merchantId: string): Promise<Driver[]> {
    const actor = await this.requireMerchantMember(actorId, merchantId, { allowSuspended: true });
    if (actor.role === "driver") {
      throw new ForbiddenError("Drivers cannot list merchant drivers");
    }
    return this.repo.listDriversByMerchant(merchantId);
  }

  /**
   * Merchant user list (G-15): manager only — it carries every
   * member's email and role. Staff and drivers have no need for it.
   */
  async listUsers(actorId: string, merchantId: string): Promise<User[]> {
    await this.requireMerchantManager(actorId, merchantId, { allowSuspended: true });
    return this.repo.listUsersByMerchant(merchantId);
  }

  /**
   * Authorizes administering one merchant member (manager of the
   * merchant, or platform admin) and returns the target user.
   * The API layer uses this before touching auth-store state the
   * domain does not own (access-key revocation/reissue, G-12).
   */
  async authorizeMerchantUserAdministration(
    actorId: string,
    merchantId: string,
    userId: string,
  ): Promise<User> {
    await this.requireMerchantManagerOrAdmin(actorId, merchantId);
    return this.requireUserInMerchant(merchantId, userId);
  }

  // ---- disable / enable / roles (Wave 1, G-11) ------------------------
  //
  // Semantics: a disabled user cannot act in the domain at all
  // (requireActor rejects them; the API layer must also refuse
  // login/session use). Disabling a driver's user also deactivates
  // the driver profile; enabling the user does NOT reactivate the
  // profile — setDriverActive(true) does both. Deactivating a
  // driver profile alone keeps the login usable for read/ack
  // purposes but blocks assignment and all field progress.
  // The last active merchant manager can never be disabled or
  // demoted, so a merchant cannot lock itself out.

  private async requireUserInMerchant(
    merchantId: string,
    userId: string,
  ): Promise<User> {
    const user = await this.repo.getUser(userId);
    if (!user) {
      throw new NotFoundError(`User ${userId} not found`);
    }
    if (user.merchantId !== merchantId) {
      throw new TenantIsolationError(
        "User belongs to a different merchant",
      );
    }
    return user;
  }

  private async assertNotLastActiveManager(
    merchantId: string,
    target: User,
    action: string,
  ): Promise<void> {
    if (target.role !== "merchant_manager" || !userActive(target)) {
      return;
    }
    const users = await this.repo.listUsersByMerchant(merchantId);
    const activeManagers = users.filter(
      (user) => user.role === "merchant_manager" && userActive(user),
    );
    if (activeManagers.length <= 1) {
      throw new ValidationError(
        `Cannot ${action} the last active merchant manager`,
      );
    }
  }

  /** Manager (or platform admin) disables a merchant user login. */
  async disableUser(
    actorId: string,
    merchantId: string,
    userId: string,
    input: { reason?: string | null } = {},
  ): Promise<User> {
    const actor = await this.requireMerchantManagerOrAdmin(
      actorId,
      merchantId,
    );
    const target = await this.requireUserInMerchant(merchantId, userId);
    if (!userActive(target)) {
      throw new ValidationError("User is already disabled");
    }
    await this.assertNotLastActiveManager(merchantId, target, "disable");
    const at = this.now();
    const reason = optionalText(input.reason, "reason", LIMITS.reason);
    const updated: User = {
      ...target,
      active: false,
      disabledAt: at,
      disabledReason: reason,
    };
    await this.repo.updateUser(updated);
    if (target.role === "driver") {
      const driver = await this.repo.getDriverByUserId(target.id);
      if (driver) {
        const wasActive = driver.active;
        await this.repo.updateDriver({
          ...driver,
          active: false,
          disabledAt: at,
          disabledReason: reason,
          // Consent does not survive disablement (G-13): sharing
          // turns off and the stored point is deleted; the driver
          // re-enables it themself if reactivated.
          locationSharing: false,
        });
        await this.repo.deleteDriverLocation(driver.id);
        if (wasActive) {
          await this.recordUsageEvent({
            merchantId,
            type: "driver_deactivated",
            resource: "drivers",
            entityId: driver.id,
            quantity: -1,
            at,
            sourceKey: this.usageOccurrenceKey(
              "driver_deactivated",
              driver.id,
            ),
          });
        }
      }
    }
    if (
      target.role === "merchant_manager" ||
      target.role === "merchant_staff"
    ) {
      await this.recordUsageEvent({
        merchantId,
        type: "staff_seat_deactivated",
        resource: "staffSeats",
        entityId: target.id,
        quantity: -1,
        at,
        sourceKey: this.usageOccurrenceKey(
          "staff_seat_deactivated",
          target.id,
        ),
      });
    }
    await this.recordAudit({
      merchantId,
      actorId: actor.id,
      action: "user_disabled",
      orderId: null,
      driverId: null,
      amountMinor: null,
      note: reason ?? target.email,
      at,
    });
    return updated;
  }

  /** Re-enables a disabled user login (driver profile stays off). */
  async enableUser(
    actorId: string,
    merchantId: string,
    userId: string,
  ): Promise<User> {
    const actor = await this.requireMerchantManagerOrAdmin(
      actorId,
      merchantId,
    );
    const target = await this.requireUserInMerchant(merchantId, userId);
    if (userActive(target)) {
      throw new ValidationError("User is already active");
    }
    const at = this.now();
    const updated: User = {
      ...target,
      active: true,
      disabledAt: null,
      disabledReason: null,
    };
    await this.repo.updateUser(updated);
    if (
      target.role === "merchant_manager" ||
      target.role === "merchant_staff"
    ) {
      await this.recordUsageEvent({
        merchantId,
        type: "staff_seat_reactivated",
        resource: "staffSeats",
        entityId: target.id,
        quantity: 1,
        at,
        sourceKey: this.usageOccurrenceKey(
          "staff_seat_reactivated",
          target.id,
        ),
      });
    }
    await this.recordAudit({
      merchantId,
      actorId: actor.id,
      action: "user_enabled",
      orderId: null,
      driverId: null,
      amountMinor: null,
      note: target.email,
      at,
    });
    return updated;
  }

  /**
   * Changes a user between merchant_manager and merchant_staff.
   * Driver/platform-admin roles are never changed here; demoting
   * the last active manager is rejected (G-11).
   */
  async changeUserRole(
    actorId: string,
    merchantId: string,
    userId: string,
    role: Role,
  ): Promise<User> {
    const actor = await this.requireMerchantManagerOrAdmin(
      actorId,
      merchantId,
    );
    if (role !== "merchant_manager" && role !== "merchant_staff") {
      throw new ValidationError(
        `Role cannot be changed to ${String(role)} here`,
      );
    }
    const target = await this.requireUserInMerchant(merchantId, userId);
    if (
      target.role !== "merchant_manager" &&
      target.role !== "merchant_staff"
    ) {
      throw new ValidationError(
        `Role of a ${target.role} cannot be changed here`,
      );
    }
    if (target.role === role) {
      return target;
    }
    if (role === "merchant_staff") {
      await this.assertNotLastActiveManager(merchantId, target, "demote");
    }
    const at = this.now();
    const updated: User = { ...target, role };
    await this.repo.updateUser(updated);
    await this.recordAudit({
      merchantId,
      actorId: actor.id,
      action: "user_role_changed",
      orderId: null,
      driverId: null,
      amountMinor: null,
      note: `${target.email}: ${target.role} -> ${role}`,
      at,
    });
    return updated;
  }

  /**
   * Activates/deactivates a driver profile (G-11). Deactivation
   * blocks assignment and field progress immediately, including
   * for orders already assigned. Activation also re-enables the
   * driver's login user if it was disabled.
   */
  async setDriverActive(
    actorId: string,
    merchantId: string,
    driverId: string,
    active: boolean,
    input: { reason?: string | null } = {},
  ): Promise<Driver> {
    const actor = await this.requireMerchantManagerOrAdmin(
      actorId,
      merchantId,
    );
    if (typeof active !== "boolean") {
      throw new ValidationError("active must be a boolean");
    }
    const driver = await this.requireDriverInMerchant(merchantId, driverId);
    if (driver.active === active) {
      throw new ValidationError(
        active ? "Driver is already active" : "Driver is already inactive",
      );
    }
    const at = this.now();
    const reason = optionalText(input.reason, "reason", LIMITS.reason);
    const updated: Driver = {
      ...driver,
      active,
      disabledAt: active ? null : at,
      disabledReason: active ? null : reason,
      // Deactivation ends location consent (G-13), like disabling
      // sharing: point deleted, driver re-enables after return.
      locationSharing: active ? driver.locationSharing : false,
    };
    await this.repo.updateDriver(updated);
    if (!active) {
      await this.repo.deleteDriverLocation(driver.id);
    }
    if (active) {
      const user = await this.repo.getUser(driver.userId);
      if (user && !userActive(user)) {
        await this.repo.updateUser({
          ...user,
          active: true,
          disabledAt: null,
          disabledReason: null,
        });
      }
    }
    await this.recordUsageEvent({
      merchantId,
      type: active ? "driver_activated" : "driver_deactivated",
      resource: "drivers",
      entityId: driver.id,
      quantity: active ? 1 : -1,
      at,
      sourceKey: this.usageOccurrenceKey(
        active ? "driver_activated" : "driver_deactivated",
        driver.id,
      ),
    });
    await this.recordAudit({
      merchantId,
      actorId: actor.id,
      action: active ? "driver_enabled" : "driver_disabled",
      orderId: null,
      driverId: driver.id,
      amountMinor: null,
      note: reason,
      at,
    });
    return updated;
  }

  // ---- orders ----------------------------------------------------------

  async createOrder(
    actorId: string,
    merchantId: string,
    input: CreateOrderInput,
  ): Promise<Order> {
    const actor = await this.requireMerchantMember(actorId, merchantId);
    if (actor.role !== "merchant_manager" && actor.role !== "merchant_staff") {
      throw new ForbiddenError(
        `Role ${actor.role} cannot create orders`,
      );
    }
    await this.enforceOrderCreationAllowed(actor, merchantId, 1);
    // Order + event + notifications + webhooks commit together
    // (G-02); enforcement above commits separately on purpose.
    return this.repo.transaction(() =>
      this.createOrderInternal(actor, merchantId, input),
    );
  }

  /**
   * Validates a create-order input and returns the normalized fields.
   * Shared by createOrder and the CSV import (Phase E) so an imported
   * row is held to exactly the same rules as an API-created order.
   */
  private validateCreateOrderInput(input: CreateOrderInput) {
    const codProvided = input.codAmountMinor !== undefined;
    let codAmountMinor = input.codAmountMinor ?? 0;
    if (
      !Number.isInteger(codAmountMinor) ||
      codAmountMinor < 0 ||
      codAmountMinor > LIMITS.codAmountMinor
    ) {
      throw new ValidationError(
        `codAmountMinor must be a non-negative integer no greater than ${LIMITS.codAmountMinor} (minor units)`,
      );
    }
    if (
      input.weightGrams != null &&
      (!Number.isInteger(input.weightGrams) ||
        input.weightGrams <= 0 ||
        input.weightGrams > LIMITS.weightGrams)
    ) {
      throw new ValidationError(
        `weightGrams must be an integer between 1 and ${LIMITS.weightGrams}`,
      );
    }
    if (!Array.isArray(input.items) || input.items.length === 0) {
      throw new ValidationError("Order must contain at least one item");
    }
    if (input.items.length > LIMITS.itemsPerOrder) {
      throw new ValidationError(
        `Order may contain at most ${LIMITS.itemsPerOrder} items`,
      );
    }
    const items = input.items.map((item, index) => {
      if (item === null || typeof item !== "object" || Array.isArray(item)) {
        throw new ValidationError("Each item must be an object");
      }
      const description = requireText(
        item.description,
        "item description",
        LIMITS.itemDescription,
      );
      if (
        !Number.isInteger(item.quantity) ||
        item.quantity <= 0 ||
        item.quantity > LIMITS.itemQuantity
      ) {
        throw new ValidationError(
          `Item quantity must be an integer between 1 and ${LIMITS.itemQuantity}`,
        );
      }
      const unitAmountMinor = item.unitAmountMinor ?? null;
      if (
        unitAmountMinor !== null &&
        (!Number.isInteger(unitAmountMinor) ||
          unitAmountMinor < 0 ||
          unitAmountMinor > LIMITS.codAmountMinor)
      ) {
        throw new ValidationError(
          "item unitAmountMinor must be a non-negative integer (minor units)",
        );
      }
      return {
        id: `item-${index + 1}`,
        description,
        quantity: item.quantity,
        unitAmountMinor,
        status: "pending" as const,
        deliveredQuantity: 0,
      };
    });
    // Wave 7 priced lines: all-or-none, and the priced total is
    // the COD (defines it when omitted, must match when given) so
    // partial item delivery can adjust expected COD exactly.
    const priced = items.filter((item) => item.unitAmountMinor !== null);
    if (priced.length > 0 && priced.length < items.length) {
      throw new ValidationError(
        "Either every item carries unitAmountMinor or none does",
      );
    }
    if (priced.length === items.length) {
      const pricedTotal = items.reduce(
        (total, item) =>
          total + item.quantity * (item.unitAmountMinor ?? 0),
        0,
      );
      if (!Number.isSafeInteger(pricedTotal) ||
          pricedTotal > LIMITS.codAmountMinor) {
        throw new ValidationError(
          "Priced items total exceeds the COD amount limit",
        );
      }
      if (codProvided && codAmountMinor !== pricedTotal) {
        throw new ValidationError(
          `codAmountMinor (${codAmountMinor}) must equal the priced ` +
            `items total (${pricedTotal})`,
        );
      }
      codAmountMinor = pricedTotal;
    }
    const parcel = validateParcelInput(input.parcel);
    return {
      externalRef: optionalText(
        input.externalRef,
        "externalRef",
        LIMITS.externalRef,
      ),
      customerName: requireText(input.customerName, "customerName", LIMITS.name),
      customerPhone: requirePhone(input.customerPhone, "customerPhone"),
      pickupAddress: requireText(
        input.pickupAddress,
        "pickupAddress",
        LIMITS.address,
      ),
      dropoffAddress: requireText(
        input.dropoffAddress,
        "dropoffAddress",
        LIMITS.address,
      ),
      pickupLocation: optionalGeoPoint(input.pickupLocation, "pickupLocation"),
      dropoffLocation: optionalGeoPoint(
        input.dropoffLocation,
        "dropoffLocation",
      ),
      items,
      parcel,
      addressNote: optionalText(input.addressNote, "addressNote", LIMITS.note),
      deliveryInstructions: optionalText(
        input.deliveryInstructions,
        "deliveryInstructions",
        LIMITS.note,
      ),
      weightGrams: input.weightGrams ?? null,
      codAmountMinor,
      ...validateScheduling(input),
      customerAddressId: optionalText(input.customerAddressId, "customerAddressId", 128),
      recurringTemplateId: optionalText(input.recurringTemplateId, "recurringTemplateId", 128),
    };
  }

  /** Zone ids must exist, be active, and belong to the merchant. */
  private async requireZoneInMerchant(
    merchantId: string,
    zoneId: string,
  ): Promise<Zone> {
    const zone = await this.repo.getZone(zoneId);
    if (!zone) {
      throw new NotFoundError(`Zone ${zoneId} not found`);
    }
    if (zone.merchantId !== merchantId) {
      throw new TenantIsolationError("Zone belongs to a different merchant");
    }
    return zone;
  }

  /** Branch ids must exist and belong to the merchant (Wave 4). */
  private async requireBranchInMerchant(
    merchantId: string,
    branchId: string,
  ): Promise<MerchantBranch> {
    const branch = await this.repo.getBranch(branchId);
    if (!branch) {
      throw new NotFoundError(`Branch ${branchId} not found`);
    }
    if (branch.merchantId !== merchantId) {
      throw new TenantIsolationError(
        "Branch belongs to a different merchant",
      );
    }
    return branch;
  }

  private async requireZoneIds(
    merchantId: string,
    zoneIds: string[] | undefined,
  ): Promise<string[]> {
    if (zoneIds === undefined) return [];
    if (!Array.isArray(zoneIds) || zoneIds.length > LIMITS.zonesPerDriver) {
      throw new ValidationError(
        `zoneIds must be an array of at most ${LIMITS.zonesPerDriver} zone ids`,
      );
    }
    const unique = [...new Set(zoneIds)];
    for (const zoneId of unique) {
      if (typeof zoneId !== "string" || zoneId.length === 0) {
        throw new ValidationError("zoneIds must contain zone id strings");
      }
      await this.requireZoneInMerchant(merchantId, zoneId);
    }
    return unique;
  }

  private async createOrderInternal(
    actor: { id: string },
    merchantId: string,
    input: CreateOrderInput,
  ): Promise<Order> {
    const fields = this.validateCreateOrderInput(input);
    if (fields.externalRef !== null) {
      const existing = await this.repo.getOrderByExternalRef(
        merchantId,
        fields.externalRef,
      );
      if (existing) {
        throw new ValidationError(
          `externalRef already exists for this merchant: ${fields.externalRef}`,
        );
      }
    }
    if (fields.zoneId !== null) {
      const zone = await this.requireZoneInMerchant(merchantId, fields.zoneId);
      if (!zone.active) {
        throw new ValidationError(`Zone ${zone.name} is inactive`);
      }
    }
    if (fields.branchId !== null) {
      const branch = await this.requireBranchInMerchant(
        merchantId,
        fields.branchId,
      );
      if (!branch.active) {
        throw new ValidationError(`Branch ${branch.name} is inactive`);
      }
    }
    const at = this.now();
    const confirmationCode = this.confirmationCodeGen();
    // Human order number (G-28): computed inside the creation
    // transaction (every path — dashboard/import/API — runs
    // createOrderInternal transactionally under the mutation queue),
    // so concurrent creates cannot take the same number; SQLite
    // also enforces a unique (merchant_id, order_number) index.
    // Legacy unnumbered orders count toward the sequence so the
    // first numbered order never collides with their position.
    const siblings = await this.repo.listOrdersByMerchant(merchantId);
    const orderNumber =
      Math.max(
        siblings.length,
        ...siblings.map((sibling) => sibling.orderNumber ?? 0),
      ) + 1;
    const deliveryFee = await this.quoteOrderDeliveryFee(
      merchantId,
      fields,
      at,
    );
    const order: Order = {
      id: this.idGen(),
      merchantId,
      ...fields,
      deliveryFee,
      orderNumber,
      assignmentResponse: null,
      assignmentRespondedAt: null,
      status: "new",
      driverId: null,
      trackingToken: this.trackingTokenGen(),
      confirmationCodeHash: await hashConfirmationCode(confirmationCode),
      confirmationCodeAttempts: 0,
      confirmationCodeLockedAt: null,
      deliveryAttempts: 0,
      retryOverrideApprovedBy: null,
      retryOverrideApprovedAt: null,
      createdBy: actor.id,
      createdAt: at,
      updatedAt: at,
    };
    await this.repo.insertOrder(order);
    await this.recordUsageEvent({
      merchantId,
      type: "order_created",
      resource: "orders",
      entityId: order.id,
      quantity: 1,
      at,
      sourceKey: `order_created:${order.id}`,
    });
    // The customer notification carries the tracking token and the
    // confirmation code: that message is how the customer receives
    // both. The dispatcher scrubs them from the stored payload after
    // a successful send.
    await this.recordEvent(order, null, "new", actor.id, null, at, {
      trackingToken: order.trackingToken,
      confirmationCode,
    });
    return order;
  }

  async assignOrder(
    actorId: string,
    merchantId: string,
    orderId: string,
    driverId: string,
  ): Promise<Order> {
    const actor = await this.requireMerchantMember(actorId, merchantId, { allowSuspended: true });
    if (actor.role !== "merchant_manager") {
      throw new ForbiddenError("Only a merchant manager can assign orders");
    }
    return this.assignOrderInternal(actor, merchantId, orderId, driverId, false);
  }

  /**
   * Reassigns an assigned (not yet picked up) order directly to
   * another driver (G-28), with the same capacity/zone checks and
   * an audit entry; the status stays "assigned".
   */
  async reassignOrder(
    actorId: string,
    merchantId: string,
    orderId: string,
    driverId: string,
  ): Promise<Order> {
    const actor = await this.requireMerchantManager(actorId, merchantId, { allowSuspended: true });
    return this.assignOrderInternal(actor, merchantId, orderId, driverId, true);
  }

  private async assignOrderInternal(
    actor: User,
    merchantId: string,
    orderId: string,
    driverId: string,
    reassign: boolean,
  ): Promise<Order> {
    const order = await this.requireOrderInMerchant(merchantId, orderId);
    const driver = await this.repo.getDriver(driverId);
    if (!driver) {
      throw new NotFoundError(`Driver ${driverId} not found`);
    }
    if (driver.merchantId !== merchantId) {
      throw new TenantIsolationError(
        "Driver belongs to a different merchant",
      );
    }
    if (!driver.active) {
      throw new ValidationError("Driver is not active");
    }
    const driverUser = await this.repo.getUser(driver.userId);
    if (!driverUser || !userActive(driverUser)) {
      throw new ValidationError("Driver login is disabled");
    }
    if (reassign) {
      if (order.status !== "assigned") {
        throw new ValidationError(
          `Only an assigned order can be reassigned (status: ${order.status}); use assignOrder for new orders`,
        );
      }
      if (order.driverId === driver.id) {
        throw new ValidationError("Order is already assigned to this driver");
      }
    } else {
      assertTransition(order.status, "assigned");
    }
    await this.assertDriverCanTake(merchantId, order, driver);
    const from = order.status;
    const previousDriverId = order.driverId;
    order.status = "assigned";
    order.driverId = driver.id;
    order.assignmentResponse = "pending";
    order.assignmentRespondedAt = null;
    order.updatedAt = this.now();
    await this.repo.updateOrder(order);
    await this.recordEvent(
      order,
      from,
      "assigned",
      actor.id,
      reassign ? `Reassigned from driver ${previousDriverId}` : null,
      order.updatedAt,
    );
    if (reassign) {
      await this.recordAudit({
        merchantId,
        actorId: actor.id,
        action: "order_reassigned",
        orderId: order.id,
        driverId: driver.id,
        amountMinor: null,
        note: null,
        beforeSummary: `driver=${previousDriverId}`,
        afterSummary: `driver=${driver.id}`,
        at: order.updatedAt,
      });
    }
    return order;
  }

  /**
   * Capacity + zone enforcement (G-28). Capacity counts the
   * driver's active orders excluding this one; zone match applies
   * only when the order is zoned AND the driver declares zones
   * (empty zoneIds = serves all zones).
   */
  private async assertDriverCanTake(
    merchantId: string,
    order: Order,
    driver: Driver,
  ): Promise<void> {
    if (
      order.zoneId &&
      driver.zoneIds &&
      driver.zoneIds.length > 0 &&
      !driver.zoneIds.includes(order.zoneId)
    ) {
      throw new DomainError(
        "DRIVER_ZONE_MISMATCH",
        "Driver does not serve this order's zone",
        {
          messageAr: "المندوب لا يغطي منطقة هذا الطلب.",
          details: { zoneId: order.zoneId, driverId: driver.id },
        },
      );
    }
    // Wave 7 cash limit: do not assign COD the driver may not hold.
    await this.assertDriverCashLimit(merchantId, driver, order.codAmountMinor);
    // Wave 5 shift/vehicle guards (proposal, opt-in calendar):
    // a driver with a live calendar must be on a scheduled shift
    // now; no calendar (or only stale shifts) stays assignable so
    // existing merchants are never locked out.
    const nowMs = Date.parse(this.now());
    const shifts = (
      await this.repo.listDriverShiftsByMerchant(merchantId)
    ).filter((s) => s.driverId === driver.id && s.status === "scheduled");
    const liveCalendar = shifts.some(
      (s) => Date.parse(s.endsAt) > nowMs - 24 * 3600_000,
    );
    if (liveCalendar) {
      const current = shifts.find(
        (s) => Date.parse(s.startsAt) <= nowMs && nowMs < Date.parse(s.endsAt),
      );
      if (!current) {
        throw new DomainError(
          "DRIVER_OFF_SHIFT",
          "Driver is not on a scheduled shift now",
          {
            messageAr: "المندوب ليس في وردية مجدولة الآن.",
            details: { driverId: driver.id },
          },
        );
      }
      if (current.vehicleId) {
        const vehicle = await this.repo.getVehicle(current.vehicleId);
        if (vehicle && vehicle.merchantId === merchantId) {
          if (!vehicle.active) {
            throw new DomainError("VEHICLE_INACTIVE", "Shift vehicle is inactive", {
              messageAr: "مركبة الوردية غير مفعلة.",
              details: { vehicleId: vehicle.id },
            });
          }
          if (
            vehicle.maintenanceDueAt !== null &&
            Date.parse(vehicle.maintenanceDueAt) < nowMs
          ) {
            throw new DomainError(
              "VEHICLE_MAINTENANCE_OVERDUE",
              "Shift vehicle maintenance is overdue",
              {
                messageAr: "صيانة مركبة الوردية متأخرة.",
                details: { vehicleId: vehicle.id },
              },
            );
          }
          if (
            vehicle.capacityKg !== null &&
            order.weightGrams !== null &&
            order.weightGrams > vehicle.capacityKg * 1000
          ) {
            throw new DomainError(
              "VEHICLE_OVERWEIGHT",
              "Order weight exceeds vehicle capacity",
              {
                messageAr: "وزن الطلب يتجاوز سعة المركبة.",
                details: { vehicleId: vehicle.id, capacityKg: vehicle.capacityKg },
              },
            );
          }
          if (vehicle.capacityOrders !== null) {
            const orders = await this.repo.listOrdersByMerchant(merchantId);
            const active = orders.filter(
              (c) => c.id !== order.id && c.driverId === driver.id &&
                ACTIVE_ORDER_STATUSES.includes(c.status),
            ).length;
            if (active >= vehicle.capacityOrders) {
              throw new DomainError(
                "VEHICLE_AT_CAPACITY",
                "Vehicle order capacity reached",
                {
                  messageAr: "وصلت المركبة إلى حد طلباتها.",
                  details: { vehicleId: vehicle.id, capacityOrders: vehicle.capacityOrders },
                },
              );
            }
          }
        }
      }
    }
    const max = driver.maxActiveOrders ?? null;
    if (max !== null) {
      const orders = await this.repo.listOrdersByMerchant(merchantId);
      const active = orders.filter(
        (candidate) =>
          candidate.id !== order.id &&
          candidate.driverId === driver.id &&
          ACTIVE_ORDER_STATUSES.includes(candidate.status),
      ).length;
      if (active >= max) {
        throw new DomainError(
          "DRIVER_AT_CAPACITY",
          `Driver is at capacity (${active}/${max} active orders)`,
          {
            messageAr: "المندوب وصل إلى حد الطلبات النشطة.",
            details: { activeOrders: active, maxActiveOrders: max },
          },
        );
      }
    }
  }

  /** Current cash-in-hand for a driver (collections + driver debt
   *  collections - handovers + adjustments). */
  private async driverOutstandingMinor(
    merchantId: string,
    driverId: string,
  ): Promise<number> {
    const collections = await this.repo.listCodCollectionsByDriver(
      merchantId,
      driverId,
    );
    const handovers = await this.repo.listCodHandoversByDriver(
      merchantId,
      driverId,
    );
    const adjustments = await this.repo.listCashAdjustmentsByDriver(
      merchantId,
      driverId,
    );
    const debt = (
      await this.repo.listDebtCollectionsByMerchant(merchantId)
    ).filter(
      (entry) =>
        entry.collectedBy === "driver" && entry.driverId === driverId,
    );
    const sum = <T,>(rows: T[], pick: (row: T) => number) =>
      rows.reduce((total, row) => total + pick(row), 0);
    return (
      sum(collections, (c) => c.collectedMinor) +
      sum(debt, (c) => c.amountMinor) -
      sum(handovers, (h) => h.amountMinor) +
      sum(adjustments, (a) => a.amountMinor)
    );
  }

  /**
   * Wave 7 driver COD cash limit (proposal, default OFF): when a
   * manager set codCashLimitMinor, a collection/assignment that
   * would push cash-in-hand over it is refused with a clear code
   * so the driver hands cash over first. No limit = no guard.
   */
  private async assertDriverCashLimit(
    merchantId: string,
    driver: Driver,
    additionalMinor: number,
  ): Promise<void> {
    const limit = driver.codCashLimitMinor ?? null;
    if (limit === null || additionalMinor <= 0) return;
    const outstanding = await this.driverOutstandingMinor(
      merchantId,
      driver.id,
    );
    if (outstanding + additionalMinor > limit) {
      throw new DomainError(
        "DRIVER_CASH_LIMIT",
        `Driver cash limit would be exceeded: outstanding ` +
          `${outstanding} + ${additionalMinor} > limit ${limit} ` +
          `(minor units); hand cash over to the merchant first`,
        {
          messageAr:
            "تجاوز حد النقد بيد المندوب؛ سلّم النقد للمتجر أولًا.",
          details: {
            outstandingMinor: outstanding,
            additionalMinor,
            codCashLimitMinor: limit,
          },
        },
      );
    }
  }

  /**
   * Bulk assign (or, with reassign, bulk reassign): every order is
   * attempted in its own transaction and reported individually —
   * one failure never rolls back the successes (G-28).
   */
  async bulkAssignOrders(
    actorId: string,
    merchantId: string,
    assignments: { orderId: string; driverId: string }[],
    options: { reassign?: boolean } = {},
  ): Promise<BulkAssignResult[]> {
    const actor = await this.requireMerchantManager(actorId, merchantId, { allowSuspended: true });
    if (!Array.isArray(assignments) || assignments.length === 0) {
      throw new ValidationError("assignments must be a non-empty array");
    }
    if (assignments.length > 500) {
      throw new ValidationError("assignments may contain at most 500 entries");
    }
    const results: BulkAssignResult[] = [];
    for (const assignment of assignments) {
      const orderId = assignment?.orderId;
      const driverId = assignment?.driverId;
      try {
        if (typeof orderId !== "string" || typeof driverId !== "string") {
          throw new ValidationError("Each assignment needs orderId and driverId");
        }
        const order = await this.repo.transaction(() =>
          this.assignOrderInternal(
            actor,
            merchantId,
            orderId,
            driverId,
            options.reassign === true,
          ),
        );
        results.push({ orderId, driverId, ok: true, order });
      } catch (error) {
        results.push({
          orderId: String(orderId),
          driverId: String(driverId),
          ok: false,
          errorCode:
            error instanceof DomainError ? error.code : "ERROR",
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
    return results;
  }

  async bulkReassignOrders(
    actorId: string,
    merchantId: string,
    assignments: { orderId: string; driverId: string }[],
  ): Promise<BulkAssignResult[]> {
    return this.bulkAssignOrders(actorId, merchantId, assignments, {
      reassign: true,
    });
  }

  /**
   * Driver accepts or rejects an assigned task (G-28 / BR-019).
   * Rejecting returns the order to "new" unassigned so a manager
   * can reassign; only the assigned driver, only while "assigned".
   */
  async respondToAssignment(
    actorId: string,
    merchantId: string,
    orderId: string,
    input: { response: "accepted" | "rejected"; note?: string | null },
  ): Promise<Order> {
    if (input.response !== "accepted" && input.response !== "rejected") {
      throw new ValidationError('response must be "accepted" or "rejected"');
    }
    const actor = await this.requireMerchantMember(actorId, merchantId, { allowSuspended: true });
    const order = await this.requireOrderInMerchant(merchantId, orderId);
    const driver =
      actor.role === "driver"
        ? await this.repo.getDriverByUserId(actor.id)
        : null;
    if (!driver || order.driverId !== driver.id) {
      throw new ForbiddenError(
        "Only the assigned driver can respond to the assignment",
      );
    }
    if (order.status !== "assigned") {
      throw new ValidationError(
        `Assignment can only be answered while assigned (status: ${order.status})`,
      );
    }
    const at = this.now();
    const note = optionalText(input.note, "note", LIMITS.note);
    if (input.response === "accepted") {
      order.assignmentResponse = "accepted";
      order.assignmentRespondedAt = at;
      order.updatedAt = at;
      await this.repo.updateOrder(order);
    } else {
      order.status = "new";
      order.driverId = null;
      order.assignmentResponse = "rejected";
      order.assignmentRespondedAt = at;
      order.updatedAt = at;
      await this.repo.updateOrder(order);
      await this.recordEvent(order, "assigned", "new", actor.id, note, at);
    }
    await this.recordAudit({
      merchantId,
      actorId: actor.id,
      action:
        input.response === "accepted"
          ? "assignment_accepted"
          : "assignment_rejected",
      orderId: order.id,
      driverId: driver.id,
      amountMinor: null,
      note,
      at,
    });
    return order;
  }

  // ---- zones & driver capacity (Wave 2, G-28) -------------------------

  async createZone(
    actorId: string,
    merchantId: string,
    input: { name: string; description?: string | null },
  ): Promise<Zone> {
    const actor = await this.requireMerchantManager(actorId, merchantId);
    const name = requireText(input.name, "name", LIMITS.zoneName);
    const existing = await this.repo.listZonesByMerchant(merchantId);
    if (
      existing.some(
        (zone) => zone.name.toLowerCase() === name.toLowerCase(),
      )
    ) {
      throw new ValidationError(`Zone already exists: ${name}`);
    }
    const at = this.now();
    const zone: Zone = {
      id: this.idGen(),
      merchantId,
      name,
      description: optionalText(
        input.description,
        "description",
        LIMITS.zoneDescription,
      ),
      active: true,
      createdAt: at,
      updatedAt: at,
    };
    await this.repo.insertZone(zone);
    await this.recordAudit({
      merchantId,
      actorId: actor.id,
      action: "zone_created",
      orderId: null,
      driverId: null,
      amountMinor: null,
      note: zone.name,
      afterSummary: `zone=${zone.id} name=${zone.name}`,
      at,
    });
    await this.enqueueWebhookEvent(
      merchantId, "zone.created", this.webhookZoneData(zone), at,
    );
    return zone;
  }

  /** Zones are operational reference data: manager/staff may read. */
  async listZones(actorId: string, merchantId: string): Promise<Zone[]> {
    const actor = await this.requireMerchantMember(actorId, merchantId, { allowSuspended: true });
    if (actor.role === "driver") {
      throw new ForbiddenError("Drivers cannot list merchant zones");
    }
    return this.repo.listZonesByMerchant(merchantId);
  }

  async updateZone(
    actorId: string,
    merchantId: string,
    zoneId: string,
    input: {
      name?: string;
      description?: string | null;
      active?: boolean;
    },
  ): Promise<Zone> {
    const actor = await this.requireMerchantManager(actorId, merchantId);
    const zone = await this.requireZoneInMerchant(merchantId, zoneId);
    const name =
      input.name === undefined
        ? zone.name
        : requireText(input.name, "name", LIMITS.zoneName);
    if (name.toLowerCase() !== zone.name.toLowerCase()) {
      const existing = await this.repo.listZonesByMerchant(merchantId);
      if (
        existing.some(
          (candidate) =>
            candidate.id !== zone.id &&
            candidate.name.toLowerCase() === name.toLowerCase(),
        )
      ) {
        throw new ValidationError(`Zone already exists: ${name}`);
      }
    }
    if (input.active !== undefined && typeof input.active !== "boolean") {
      throw new ValidationError("active must be a boolean");
    }
    const at = this.now();
    const updated: Zone = {
      ...zone,
      name,
      description:
        input.description === undefined
          ? zone.description
          : optionalText(
              input.description,
              "description",
              LIMITS.zoneDescription,
            ),
      active: input.active ?? zone.active,
      updatedAt: at,
    };
    await this.repo.updateZone(updated);
    await this.recordAudit({
      merchantId,
      actorId: actor.id,
      action: "zone_updated",
      orderId: null,
      driverId: null,
      amountMinor: null,
      note: updated.name,
      beforeSummary: `name=${zone.name} active=${zone.active}`,
      afterSummary: `name=${updated.name} active=${updated.active}`,
      at,
    });
    await this.enqueueWebhookEvent(
      merchantId, "zone.updated", this.webhookZoneData(updated), at,
    );
    return updated;
  }

  /** Deleting a referenced zone is refused; deactivate it instead. */
  async deleteZone(
    actorId: string,
    merchantId: string,
    zoneId: string,
  ): Promise<void> {
    const actor = await this.requireMerchantManager(actorId, merchantId);
    const zone = await this.requireZoneInMerchant(merchantId, zoneId);
    const orders = await this.repo.listOrdersByMerchant(merchantId);
    const drivers = await this.repo.listDriversByMerchant(merchantId);
    if (
      orders.some((order) => order.zoneId === zoneId) ||
      drivers.some((driver) => (driver.zoneIds ?? []).includes(zoneId))
    ) {
      throw new ValidationError(
        "Zone is referenced by orders or drivers; deactivate it instead of deleting",
      );
    }
    await this.repo.deleteZone(zoneId);
    await this.recordAudit({
      merchantId,
      actorId: actor.id,
      action: "zone_deleted",
      orderId: null,
      driverId: null,
      amountMinor: null,
      note: zone.name,
      beforeSummary: `zone=${zone.id} name=${zone.name}`,
      at: this.now(),
    });
    await this.enqueueWebhookEvent(
      merchantId, "zone.deleted", this.webhookZoneData(zone), this.now(),
    );
  }

  // ---- Wave 4: merchant branches -------------------------------------
  // Manager-only CRUD. Orders optionally reference a branch; a
  // referenced branch is deactivated, never deleted, so historical
  // orders and branch reports keep resolving.

  async createBranch(
    actorId: string,
    merchantId: string,
    input: {
      name: string;
      code?: string | null;
      address?: string | null;
      city?: string | null;
      phone?: string | null;
      location?: GeoPoint | null;
    },
  ): Promise<MerchantBranch> {
    const actor = await this.requireMerchantManager(actorId, merchantId);
    const fields = this.validateBranchInput(input);
    await this.assertBranchUnique(merchantId, fields, null);
    const at = this.now();
    const branch: MerchantBranch = {
      id: this.idGen(),
      merchantId,
      ...fields,
      active: true,
      createdAt: at,
      updatedAt: at,
    };
    await this.repo.insertBranch(branch);
    await this.recordAudit({
      merchantId,
      actorId: actor.id,
      action: "branch_created",
      orderId: null,
      driverId: null,
      amountMinor: null,
      note: branch.name,
      afterSummary: `branch=${branch.id} name=${branch.name}`,
      at,
    });
    await this.enqueueWebhookEvent(
      merchantId, "branch.created", this.webhookBranchData(branch), at,
    );
    return branch;
  }

  async listBranches(
    actorId: string,
    merchantId: string,
  ): Promise<MerchantBranch[]> {
    await this.requireMerchantManager(actorId, merchantId, { allowSuspended: true });
    return this.repo.listBranchesByMerchant(merchantId);
  }

  async getBranch(
    actorId: string,
    merchantId: string,
    branchId: string,
  ): Promise<MerchantBranch> {
    await this.requireMerchantManager(actorId, merchantId, { allowSuspended: true });
    return this.requireBranchInMerchant(merchantId, branchId);
  }

  async updateBranch(
    actorId: string,
    merchantId: string,
    branchId: string,
    input: {
      name?: string;
      code?: string | null;
      address?: string | null;
      city?: string | null;
      phone?: string | null;
      location?: GeoPoint | null;
      active?: boolean;
    },
  ): Promise<MerchantBranch> {
    const actor = await this.requireMerchantManager(actorId, merchantId);
    const branch = await this.requireBranchInMerchant(merchantId, branchId);
    if (input.active !== undefined && typeof input.active !== "boolean") {
      throw new ValidationError("active must be a boolean");
    }
    const fields = this.validateBranchInput({
      name: input.name ?? branch.name,
      code: input.code !== undefined ? input.code : branch.code,
      address: input.address !== undefined ? input.address : branch.address,
      city: input.city !== undefined ? input.city : branch.city,
      phone: input.phone !== undefined ? input.phone : branch.phone,
      location:
        input.location !== undefined
          ? input.location
          : (branch.location ?? null),
    });
    await this.assertBranchUnique(merchantId, fields, branch.id);
    const at = this.now();
    const updated: MerchantBranch = {
      ...branch,
      ...fields,
      active: input.active ?? branch.active,
      updatedAt: at,
    };
    await this.repo.updateBranch(updated);
    await this.recordAudit({
      merchantId,
      actorId: actor.id,
      action: "branch_updated",
      orderId: null,
      driverId: null,
      amountMinor: null,
      note: updated.name,
      beforeSummary: `name=${branch.name} active=${branch.active}`,
      afterSummary: `name=${updated.name} active=${updated.active}`,
      at,
    });
    await this.enqueueWebhookEvent(
      merchantId, "branch.updated", this.webhookBranchData(updated), at,
    );
    return updated;
  }

  /** Deleting a referenced branch is refused; deactivate instead. */
  async deleteBranch(
    actorId: string,
    merchantId: string,
    branchId: string,
  ): Promise<void> {
    const actor = await this.requireMerchantManager(actorId, merchantId);
    const branch = await this.requireBranchInMerchant(merchantId, branchId);
    const orders = await this.repo.listOrdersByMerchant(merchantId);
    if (orders.some((order) => (order.branchId ?? null) === branchId)) {
      throw new ValidationError(
        "Branch is referenced by orders; deactivate it instead of deleting",
      );
    }
    await this.repo.deleteBranch(branchId);
    await this.recordAudit({
      merchantId,
      actorId: actor.id,
      action: "branch_deleted",
      orderId: null,
      driverId: null,
      amountMinor: null,
      note: branch.name,
      beforeSummary: `branch=${branch.id} name=${branch.name}`,
      at: this.now(),
    });
    await this.enqueueWebhookEvent(
      merchantId, "branch.deleted", this.webhookBranchData(branch), this.now(),
    );
  }

  private validateBranchInput(input: {
    name: string;
    code?: string | null;
    address?: string | null;
    city?: string | null;
    phone?: string | null;
    location?: GeoPoint | null;
  }) {
    return {
      name: requireText(input.name, "name", LIMITS.branchName),
      code: optionalText(input.code, "code", LIMITS.branchCode),
      address: optionalText(input.address, "address", LIMITS.address),
      city: optionalText(input.city, "city", LIMITS.city),
      phone:
        input.phone === null || input.phone === undefined ||
        (typeof input.phone === "string" && input.phone.trim() === "")
          ? null
          : requirePhone(input.phone, "phone"),
      location: optionalGeoPoint(input.location, "location"),
    };
  }

  private async assertBranchUnique(
    merchantId: string,
    fields: { name: string; code: string | null },
    exceptBranchId: string | null,
  ): Promise<void> {
    const existing = await this.repo.listBranchesByMerchant(merchantId);
    if (
      existing.some(
        (branch) =>
          branch.id !== exceptBranchId &&
          branch.name.toLowerCase() === fields.name.toLowerCase(),
      )
    ) {
      throw new ValidationError(`Branch already exists: ${fields.name}`);
    }
    if (
      fields.code !== null &&
      existing.some(
        (branch) =>
          branch.id !== exceptBranchId &&
          branch.code !== null &&
          branch.code.toLowerCase() === fields.code!.toLowerCase(),
      )
    ) {
      throw new ValidationError(`Branch code already exists: ${fields.code}`);
    }
  }

  // ---- Wave 4: order label + barcode scan lookup ----------------------
  // The barcode payload is the human order number alone; lookup is
  // tenant-scoped, so the same number under another merchant is a
  // different order and never resolves here.

  /**
   * Printable label data for one order (manager/staff only: labels
   * carry customer name/address). Legacy orders without an order
   * number cannot be labelled — no number is fabricated for them.
   */
  async getOrderLabel(
    actorId: string,
    merchantId: string,
    orderId: string,
  ): Promise<OrderLabel> {
    const actor = await this.requireMerchantMember(actorId, merchantId, { allowSuspended: true });
    if (actor.role !== "merchant_manager" && actor.role !== "merchant_staff") {
      throw new ForbiddenError("Only merchant manager/staff can print labels");
    }
    const order = await this.requireOrderInMerchant(merchantId, orderId);
    if (order.orderNumber === undefined || order.orderNumber === null) {
      throw new DomainError(
        "ORDER_NUMBER_MISSING",
        "Order has no order number to encode on a label",
        { messageAr: "الطلب بلا رقم طلب لطباعة الملصق." },
      );
    }
    const barcodeText = String(order.orderNumber);
    const branch = order.branchId
      ? await this.repo.getBranch(order.branchId)
      : null;
    return {
      merchantId,
      orderId: order.id,
      orderNumber: order.orderNumber,
      barcodeText,
      barcodeFormat: "code128-b",
      barcodeSvg: code128Svg(barcodeText),
      customerName: order.customerName,
      dropoffAddress: order.dropoffAddress,
      branchId: order.branchId ?? null,
      branchName:
        branch && branch.merchantId === merchantId ? branch.name : null,
      codAmountMinor: order.codAmountMinor,
      status: order.status,
    };
  }

  /**
   * Scan lookup by the order number encoded on the label. Same
   * visibility as getOrder: manager/staff see the merchant's
   * orders, a driver only orders assigned to them.
   */
  async getOrderByOrderNumber(
    actorId: string,
    merchantId: string,
    orderNumber: number,
  ): Promise<Order> {
    const actor = await this.requireMerchantMember(actorId, merchantId, { allowSuspended: true });
    if (!Number.isInteger(orderNumber) || orderNumber < 1) {
      throw new ValidationError("orderNumber must be a positive integer");
    }
    const orders = await this.repo.listOrdersByMerchant(merchantId);
    const order = orders.find(
      (candidate) => candidate.orderNumber === orderNumber,
    );
    if (!order) {
      throw new NotFoundError(
        `Order number ${orderNumber} not found for this merchant`,
      );
    }
    await this.requireOrderVisibility(actor, order);
    return order;
  }

  /** Sets a driver's capacity and/or served zones (manager only). */
  async updateDriverCapacity(
    actorId: string,
    merchantId: string,
    driverId: string,
    input: {
      maxActiveOrders?: number | null;
      zoneIds?: string[];
      /** Wave 7 cash-in-hand cap; null = no cap (default off). */
      codCashLimitMinor?: number | null;
    },
  ): Promise<Driver> {
    const actor = await this.requireMerchantManager(actorId, merchantId);
    const driver = await this.requireDriverInMerchant(merchantId, driverId);
    const maxActiveOrders =
      input.maxActiveOrders === undefined
        ? (driver.maxActiveOrders ?? null)
        : requireMaxActiveOrders(input.maxActiveOrders);
    const zoneIds =
      input.zoneIds === undefined
        ? (driver.zoneIds ?? [])
        : await this.requireZoneIds(merchantId, input.zoneIds);
    let codCashLimitMinor = driver.codCashLimitMinor ?? null;
    if (input.codCashLimitMinor !== undefined) {
      if (
        input.codCashLimitMinor !== null &&
        (!Number.isInteger(input.codCashLimitMinor) ||
          input.codCashLimitMinor < 0 ||
          input.codCashLimitMinor > LIMITS.codAmountMinor)
      ) {
        throw new ValidationError(
          "codCashLimitMinor must be null or a non-negative integer (minor units)",
        );
      }
      codCashLimitMinor = input.codCashLimitMinor;
    }
    const updated: Driver = {
      ...driver,
      maxActiveOrders,
      zoneIds,
      codCashLimitMinor,
    };
    await this.repo.updateDriver(updated);
    await this.recordAudit({
      merchantId,
      actorId: actor.id,
      action: "driver_capacity_updated",
      orderId: null,
      driverId: driver.id,
      amountMinor: null,
      note: null,
      beforeSummary:
        `maxActiveOrders=${driver.maxActiveOrders ?? "unlimited"} ` +
        `zones=${(driver.zoneIds ?? []).join(",") || "all"}`,
      afterSummary:
        `maxActiveOrders=${maxActiveOrders ?? "unlimited"} ` +
        `zones=${zoneIds.join(",") || "all"} ` +
        `codCashLimit=${codCashLimitMinor ?? "none"}`,
      at: this.now(),
    });
    return updated;
  }

  /**
   * Non-terminal orders past their SLA deadline or delivery-window
   * end (G-28), most overdue first. Manager/staff only.
   */
  async listSlaBreaches(
    actorId: string,
    merchantId: string,
    options: { now?: string } = {},
  ): Promise<
    { order: Order; dueAt: string; overdueMinutes: number }[]
  > {
    const actor = await this.requireMerchantMember(actorId, merchantId, { allowSuspended: true });
    if (actor.role !== "merchant_manager" && actor.role !== "merchant_staff") {
      throw new ForbiddenError("Only merchant manager/staff can list SLA breaches");
    }
    const nowMs = Date.parse(options.now ?? this.now());
    if (!Number.isFinite(nowMs)) {
      throw new ValidationError("now must be a valid ISO-8601 timestamp");
    }
    const orders = await this.repo.listOrdersByMerchant(merchantId);
    const breaches: { order: Order; dueAt: string; overdueMinutes: number }[] = [];
    for (const order of orders) {
      if (
        order.status === "delivered" ||
        order.status === "returned" ||
        order.status === "cancelled"
      ) {
        continue;
      }
      const dueAt = order.slaDueAt ?? order.deliveryWindowEnd ?? null;
      if (!dueAt || Date.parse(dueAt) >= nowMs) continue;
      breaches.push({
        order,
        dueAt,
        overdueMinutes: Math.floor((nowMs - Date.parse(dueAt)) / 60_000),
      });
    }
    return breaches.sort((a, b) => a.dueAt.localeCompare(b.dueAt));
  }

  async unassignOrder(
    actorId: string,
    merchantId: string,
    orderId: string,
  ): Promise<Order> {
    const actor = await this.requireMerchantMember(actorId, merchantId, { allowSuspended: true });
    if (actor.role !== "merchant_manager") {
      throw new ForbiddenError("Only a merchant manager can unassign orders");
    }
    const order = await this.requireOrderInMerchant(merchantId, orderId);
    assertTransition(order.status, "new");
    const from = order.status;
    order.status = "new";
    order.driverId = null;
    order.assignmentResponse = null;
    order.assignmentRespondedAt = null;
    order.updatedAt = this.now();
    await this.repo.updateOrder(order);
    await this.recordEvent(order, from, "new", actor.id, null, order.updatedAt);
    return order;
  }

  /**
   * Resolves the canonical reason code + note for an outcome
   * transition (G-10). Structured callers pass
   * { reasonCode, note? } (as the note argument or via options) and
   * the code is REQUIRED and validated against the codes allowed
   * for that outcome. Legacy callers passing a plain string note
   * keep working for compatibility: a string that is itself a
   * valid code for the outcome is taken as the code, any other
   * string (or no note) is recorded as code "other" with the
   * string as the note. The HTTP layer should require an explicit
   * reasonCode from real clients; the legacy shim exists so
   * existing callers/tests do not break silently.
   */
  private resolveOutcomeReason(
    to: OrderStatus,
    note:
      | string
      | null
      | undefined
      | { reasonCode?: OrderReasonCode; note?: string | null },
    options?: { reasonCode?: OrderReasonCode },
  ): { reasonCode: OrderReasonCode | null; note: string | null } {
    const structured =
      note !== null && typeof note === "object" ? note : undefined;
    const explicitCode = options?.reasonCode ?? structured?.reasonCode;
    const rawNote = structured ? structured.note : note;
    const cleanNote = optionalText(rawNote, "note", LIMITS.note);
    if (to !== "failed" && to !== "returned" && to !== "cancelled") {
      if (explicitCode !== undefined) {
        throw new ValidationError(
          `reasonCode only applies to failed/returned/cancelled, not ${to}`,
        );
      }
      return { reasonCode: null, note: cleanNote };
    }
    const allowed = REASON_CODES_BY_STATUS[to];
    if (explicitCode !== undefined) {
      if (!isOrderReasonCode(explicitCode) || !allowed.includes(explicitCode)) {
        throw new ValidationError(
          `reasonCode ${String(explicitCode)} is not valid for ${to}; ` +
            `allowed: ${allowed.join(", ")}`,
        );
      }
      return { reasonCode: explicitCode, note: cleanNote };
    }
    if (structured) {
      throw new ValidationError(
        `reasonCode is required for ${to}; allowed: ${allowed.join(", ")}`,
      );
    }
    if (cleanNote !== null && isOrderReasonCode(cleanNote)) {
      if (!allowed.includes(cleanNote)) {
        throw new ValidationError(
          `reasonCode ${cleanNote} is not valid for ${to}; ` +
            `allowed: ${allowed.join(", ")}`,
        );
      }
      return { reasonCode: cleanNote, note: null };
    }
    return { reasonCode: "other", note: cleanNote };
  }

  /** Failed-attempt count: stored counter vs event history, max wins. */
  private async deliveryAttemptsOf(order: Order): Promise<number> {
    const events = await this.repo.listOrderEvents(
      order.merchantId,
      order.id,
    );
    const fromEvents = events.filter(
      (event) => event.toStatus === "failed",
    ).length;
    return Math.max(order.deliveryAttempts ?? 0, fromEvents);
  }

  /**
   * Advances an order through its lifecycle. Assignment changes go
   * through assignOrder/unassignOrder, not this method.
   *
   * Wave 1 (G-10): failed/returned/cancelled record a canonical
   * reasonCode (see resolveOutcomeReason); retrying from failed
   * past maxDeliveryAttempts requires a manager-approved override
   * (approveDeliveryRetry), and cancelling from failed is only
   * possible as that manager decision once the cap is exhausted.
   */
  /**
   * Wave 8 (pattern 12) wrapper: a driver action that conflicts
   * with newer server state is rejected AND recorded as a
   * merchant-visible SyncConflict — never silently dropped or
   * last-write-wins. Two signals count as a conflict:
   * - the caller supplied expectedStatus (the status the offline
   *   device believed current) and the server has moved on;
   * - the assigned driver attempts a transition that is invalid
   *   from the current server status (classic offline replay
   *   arriving after delivery/cancellation/return).
   * The conflict row commits in its own transaction before the
   * rejection is thrown; the successful path runs in one
   * transaction exactly as before.
   */
  async advanceOrderStatus(
    actorId: string,
    merchantId: string,
    orderId: string,
    to: OrderStatus,
    note?:
      | string
      | null
      | { reasonCode?: OrderReasonCode; note?: string | null },
    options?: {
      reasonCode?: OrderReasonCode;
      expectedStatus?: OrderStatus;
      clientActionId?: string | null;
      clientActionAt?: string | null;
    },
  ): Promise<Order> {
    if (!ORDER_STATUSES.includes(to)) {
      throw new ValidationError(`Unknown order status: ${String(to)}`);
    }
    if (
      options?.expectedStatus !== undefined &&
      !ORDER_STATUSES.includes(options.expectedStatus)
    ) {
      throw new ValidationError(
        `Unknown expectedStatus: ${String(options.expectedStatus)}`,
      );
    }
    const actor = await this.requireMerchantMember(actorId, merchantId, { allowSuspended: true });
    const order = await this.requireOrderInMerchant(merchantId, orderId);
    if (
      options?.expectedStatus !== undefined &&
      options.expectedStatus !== order.status
    ) {
      const conflict = await this.recordSyncConflictInternal({
        merchantId,
        actor,
        order,
        action: "advance_status",
        attemptedStatus: to,
        expectedStatus: options.expectedStatus,
        clientActionId: options.clientActionId ?? null,
        clientActionAt: options.clientActionAt ?? null,
        detail:
          `Offline action expected order status ${options.expectedStatus} ` +
          `but server status is ${order.status}; attempted ${to} rejected`,
      });
      throw new DomainError(
        "SYNC_CONFLICT",
        `Stale offline action: expected order status ` +
          `${options.expectedStatus} but server status is ` +
          `${order.status}; conflict ${conflict.id} recorded for ` +
          "merchant review",
        {
          messageAr:
            "تعارض مزامنة: تغيّرت حالة الطلب على الخادم؛ سُجّل التعارض لمراجعة المتجر.",
          details: {
            conflictId: conflict.id,
            expectedStatus: options.expectedStatus,
            serverStatus: order.status,
            attemptedStatus: to,
          },
        },
      );
    }
    if (to !== "assigned" && to !== "new") {
      try {
        assertTransition(order.status, to);
      } catch (error) {
        if (actor.role === "driver") {
          const driver = await this.repo.getDriverByUserId(actor.id);
          if (driver && order.driverId === driver.id) {
            const conflict = await this.recordSyncConflictInternal({
              merchantId,
              actor,
              order,
              action: "advance_status",
              attemptedStatus: to,
              expectedStatus: options?.expectedStatus ?? null,
              clientActionId: options?.clientActionId ?? null,
              clientActionAt: options?.clientActionAt ?? null,
              detail:
                `Driver action ${to} is invalid from server status ` +
                `${order.status} (offline replay against newer state)`,
            });
            const rejection = new ValidationError(
              `Invalid order transition: ${order.status} -> ${to}`,
            );
            rejection.details = {
              conflictId: conflict.id,
              serverStatus: order.status,
              attemptedStatus: to,
            };
            throw rejection;
          }
        }
        throw error;
      }
    }
    return this.repo.transaction(() =>
      this.advanceOrderStatusInternal(
        actorId,
        merchantId,
        orderId,
        to,
        note,
        options,
      ),
    );
  }

  private async advanceOrderStatusInternal(
    actorId: string,
    merchantId: string,
    orderId: string,
    to: OrderStatus,
    note?:
      | string
      | null
      | { reasonCode?: OrderReasonCode; note?: string | null },
    options?: { reasonCode?: OrderReasonCode },
  ): Promise<Order> {
    if (!ORDER_STATUSES.includes(to)) {
      throw new ValidationError(`Unknown order status: ${String(to)}`);
    }
    const { reasonCode, note: cleanNote } = this.resolveOutcomeReason(
      to,
      note,
      options,
    );
    const actor = await this.requireMerchantMember(actorId, merchantId, { allowSuspended: true });
    const order = await this.requireOrderInMerchant(merchantId, orderId);
    if (to === "assigned" || to === "new") {
      throw new ValidationError(
        "Use assignOrder/unassignOrder to change assignment",
      );
    }
    assertTransition(order.status, to);
    if (to === "delivered") {
      throw new ValidationError(
        "Delivery requires proof; use deliverOrder",
      );
    }
    await this.requireStatusActor(actor, order, to);
    const from = order.status;
    if (from === "failed" && to === "in_transit") {
      const attempts = await this.deliveryAttemptsOf(order);
      if (attempts >= this.maxDeliveryAttempts) {
        if (!order.retryOverrideApprovedAt) {
          throw new DomainError(
            "MAX_DELIVERY_ATTEMPTS",
            `Delivery attempts exhausted (${attempts}/${this.maxDeliveryAttempts}); ` +
              "a manager must approve a retry, return, or cancel",
            {
              messageAr:
                "استُنفدت محاولات التوصيل؛ يلزم قرار المدير: إعادة محاولة أو إرجاع أو إلغاء.",
              details: {
                attempts,
                maxDeliveryAttempts: this.maxDeliveryAttempts,
              },
            },
          );
        }
        // Consume the one approved retry.
        order.retryOverrideApprovedBy = null;
        order.retryOverrideApprovedAt = null;
      }
    }
    if (from === "failed" && to === "cancelled") {
      const attempts = await this.deliveryAttemptsOf(order);
      if (attempts < this.maxDeliveryAttempts) {
        throw new ValidationError(
          "A failed order can only be cancelled after delivery " +
            "attempts are exhausted; retry or return it instead",
        );
      }
    }
    if (to === "failed") {
      order.deliveryAttempts = (await this.deliveryAttemptsOf(order)) + 1;
    }
    order.status = to;
    order.updatedAt = this.now();
    await this.repo.updateOrder(order);
    await this.recordEvent(
      order,
      from,
      to,
      actor.id,
      cleanNote,
      order.updatedAt,
      {},
      reasonCode,
    );
    if (to === "returned") {
      await this.createReturnRecord(
        order,
        actor.id,
        cleanNote ?? reasonCode ?? "unspecified",
        null,
        order.updatedAt,
        reasonCode,
      );
      await this.recordDriverEarning(order, "return", 0, order.updatedAt);
    }
    if (to === "failed") {
      await this.recordDriverEarning(
        order,
        "failed_attempt",
        0,
        order.updatedAt,
      );
    }
    return order;
  }

  /**
   * Manager approves one more delivery attempt for a failed order
   * at/past the attempt cap (G-10). The alternative manager
   * decisions are return (markOrderReturned / advance to returned)
   * and cancel (advance to cancelled, allowed only at the cap).
   */
  async approveDeliveryRetry(
    actorId: string,
    merchantId: string,
    orderId: string,
    input: { note?: string | null } = {},
  ): Promise<Order> {
    const actor = await this.requireMerchantManager(actorId, merchantId, { allowSuspended: true });
    const order = await this.requireOrderInMerchant(merchantId, orderId);
    if (order.status !== "failed") {
      throw new ValidationError(
        `Only a failed order can be approved for retry (status: ${order.status})`,
      );
    }
    const at = this.now();
    order.retryOverrideApprovedBy = actor.id;
    order.retryOverrideApprovedAt = at;
    order.updatedAt = at;
    await this.repo.updateOrder(order);
    await this.recordAudit({
      merchantId,
      actorId: actor.id,
      action: "delivery_retry_approved",
      orderId: order.id,
      driverId: order.driverId,
      amountMinor: null,
      note: optionalText(input.note, "note", LIMITS.note),
      at,
    });
    return order;
  }

  /**
   * Edits an order before pickup (G-10 / BR-018): customer, address,
   * items, and COD are editable only in new/assigned. Once the
   * driver has picked the goods up, none of these fields may change
   * (the parcel and the cash expectation are already in the field);
   * after a COD collection exists the COD amount is immutable
   * forever. Manager/staff only. Every actual change is appended
   * to the order change log with from/to values; a no-op edit
   * writes nothing and returns the order unchanged.
   */
  async editOrder(
    actorId: string,
    merchantId: string,
    orderId: string,
    input: EditOrderInput,
  ): Promise<Order> {
    const actor = await this.requireMerchantMember(actorId, merchantId);
    if (actor.role !== "merchant_manager" && actor.role !== "merchant_staff") {
      throw new ForbiddenError(`Role ${actor.role} cannot edit orders`);
    }
    const order = await this.requireOrderInMerchant(merchantId, orderId);
    if (order.status !== "new" && order.status !== "assigned") {
      throw new ValidationError(
        `Order fields are editable only before pickup ` +
          `(status: ${order.status})`,
      );
    }
    if (
      input.codAmountMinor !== undefined &&
      input.codAmountMinor !== order.codAmountMinor
    ) {
      const collections =
        await this.repo.listCodCollectionsByMerchant(merchantId);
      if (collections.some((collection) => collection.orderId === order.id)) {
        throw new ValidationError(
          "COD amount cannot change after a collection was recorded",
        );
      }
    }
    const merged: CreateOrderInput = {
      externalRef: order.externalRef ?? null,
      customerName: input.customerName ?? order.customerName,
      customerPhone: input.customerPhone ?? order.customerPhone,
      pickupAddress: input.pickupAddress ?? order.pickupAddress,
      dropoffAddress: input.dropoffAddress ?? order.dropoffAddress,
      pickupLocation:
        input.pickupLocation !== undefined
          ? input.pickupLocation
          : (order.pickupLocation ?? null),
      dropoffLocation:
        input.dropoffLocation !== undefined
          ? input.dropoffLocation
          : (order.dropoffLocation ?? null),
      items: input.items ?? order.items,
      parcel:
        input.parcel !== undefined ? input.parcel : (order.parcel ?? null),
      addressNote:
        input.addressNote !== undefined
          ? input.addressNote
          : (order.addressNote ?? null),
      deliveryInstructions:
        input.deliveryInstructions !== undefined
          ? input.deliveryInstructions
          : (order.deliveryInstructions ?? null),
      weightGrams: order.weightGrams,
      codAmountMinor: input.codAmountMinor ?? order.codAmountMinor,
      deliveryWindowStart:
        input.deliveryWindowStart !== undefined
          ? input.deliveryWindowStart
          : (order.deliveryWindowStart ?? null),
      deliveryWindowEnd:
        input.deliveryWindowEnd !== undefined
          ? input.deliveryWindowEnd
          : (order.deliveryWindowEnd ?? null),
      priority: input.priority ?? order.priority ?? "normal",
      slaDueAt:
        input.slaDueAt !== undefined ? input.slaDueAt : (order.slaDueAt ?? null),
      zoneId:
        input.zoneId !== undefined ? input.zoneId : (order.zoneId ?? null),
      branchId:
        input.branchId !== undefined
          ? input.branchId
          : (order.branchId ?? null),
    };
    const fields = this.validateCreateOrderInput(merged);
    if (fields.zoneId !== null && fields.zoneId !== (order.zoneId ?? null)) {
      const zone = await this.requireZoneInMerchant(merchantId, fields.zoneId);
      if (!zone.active) {
        throw new ValidationError(`Zone ${zone.name} is inactive`);
      }
    }
    if (
      fields.branchId !== null &&
      fields.branchId !== (order.branchId ?? null)
    ) {
      const branch = await this.requireBranchInMerchant(
        merchantId,
        fields.branchId,
      );
      if (!branch.active) {
        throw new ValidationError(`Branch ${branch.name} is inactive`);
      }
    }
    const editable = [
      "customerName",
      "customerPhone",
      "pickupAddress",
      "dropoffAddress",
      "pickupLocation",
      "dropoffLocation",
      "items",
      "parcel",
      "addressNote",
      "deliveryInstructions",
      "codAmountMinor",
      "deliveryWindowStart",
      "deliveryWindowEnd",
      "priority",
      "slaDueAt",
      "zoneId",
      "branchId",
    ] as const;
    const currentValue = (field: (typeof editable)[number]) =>
      field === "priority"
        ? (order.priority ?? "normal")
        : (order[field] ?? null);
    const changes = editable
      .filter(
        (field) =>
          JSON.stringify(currentValue(field)) !==
          JSON.stringify(fields[field] ?? null),
      )
      .map((field) => ({
        field,
        from: structuredClone(currentValue(field)),
        to: structuredClone(fields[field] ?? null),
      }));
    if (changes.length === 0) {
      return order;
    }
    const at = this.now();
    const updated: Order = { ...order, ...fields, updatedAt: at };
    await this.repo.updateOrder(updated);
    await this.repo.insertOrderChange({
      id: this.idGen(),
      merchantId,
      orderId: order.id,
      actorId: actor.id,
      changes,
      note: optionalText(input.note, "note", LIMITS.note),
      at,
    });
    await this.recordAudit({
      merchantId,
      actorId: actor.id,
      action: "order_edited",
      orderId: order.id,
      driverId: order.driverId,
      amountMinor: null,
      note: changes.map((change) => change.field).join(", "),
      at,
    });
    return updated;
  }

  /** Append-only edit log of one order (G-10). */
  async listOrderChanges(
    actorId: string,
    merchantId: string,
    orderId: string,
  ): Promise<OrderChange[]> {
    const actor = await this.requireMerchantMember(actorId, merchantId, { allowSuspended: true });
    const order = await this.requireOrderInMerchant(merchantId, orderId);
    await this.requireOrderVisibility(actor, order);
    return this.repo.listOrderChanges(merchantId, orderId);
  }

  /**
   * Stuck-order escalation query (G-10): non-terminal orders whose
   * current status is older than thresholdHours (default 24),
   * oldest first. Manager/staff only.
   */
  async listStuckOrders(
    actorId: string,
    merchantId: string,
    options: { thresholdHours?: number } = {},
  ): Promise<StuckOrder[]> {
    const actor = await this.requireMerchantMember(actorId, merchantId, { allowSuspended: true });
    if (actor.role !== "merchant_manager" && actor.role !== "merchant_staff") {
      throw new ForbiddenError("Only merchant manager/staff can list stuck orders");
    }
    const thresholdHours =
      options.thresholdHours ?? DEFAULT_STUCK_THRESHOLD_HOURS;
    if (
      typeof thresholdHours !== "number" ||
      !Number.isFinite(thresholdHours) ||
      thresholdHours <= 0 ||
      thresholdHours > 24 * 365
    ) {
      throw new ValidationError(
        "thresholdHours must be a number between 0 and 8760",
      );
    }
    const nowMs = Date.parse(this.now());
    const orders = await this.repo.listOrdersByMerchant(merchantId);
    const events = await this.repo.listOrderEventsByMerchant(merchantId);
    const lastEventAt = new Map<string, string>();
    for (const event of events) {
      const previous = lastEventAt.get(event.orderId);
      if (!previous || event.at > previous) {
        lastEventAt.set(event.orderId, event.at);
      }
    }
    const stuck: StuckOrder[] = [];
    for (const order of orders) {
      if (
        order.status === "delivered" ||
        order.status === "returned" ||
        order.status === "cancelled"
      ) {
        continue;
      }
      const statusSince = lastEventAt.get(order.id) ?? order.updatedAt;
      const ageHours = (nowMs - Date.parse(statusSince)) / 3_600_000;
      if (ageHours < thresholdHours) {
        continue;
      }
      const attempts = Math.max(
        order.deliveryAttempts ?? 0,
        events.filter(
          (event) => event.orderId === order.id && event.toStatus === "failed",
        ).length,
      );
      stuck.push({
        order,
        statusSince,
        ageHours,
        deliveryAttempts: attempts,
        awaitingManagerDecision:
          order.status === "failed" &&
          attempts >= this.maxDeliveryAttempts &&
          !order.retryOverrideApprovedAt,
      });
    }
    return stuck.sort((a, b) => a.statusSince.localeCompare(b.statusSince));
  }

  async getOrder(
    actorId: string,
    merchantId: string,
    orderId: string,
  ): Promise<Order> {
    const actor = await this.requireMerchantMember(actorId, merchantId, { allowSuspended: true });
    const order = await this.requireOrderInMerchant(merchantId, orderId);
    await this.requireOrderVisibility(actor, order);
    return order;
  }

  async listOrders(
    actorId: string,
    merchantId: string,
    options: { branchId?: string } = {},
  ): Promise<Order[]> {
    const actor = await this.requireMerchantMember(actorId, merchantId, { allowSuspended: true });
    let orders = await this.repo.listOrdersByMerchant(merchantId);
    if (actor.role === "driver") {
      const driver = await this.repo.getDriverByUserId(actor.id);
      orders = orders.filter((order) => order.driverId === driver?.id);
    }
    if (options.branchId !== undefined) {
      await this.requireBranchInMerchant(merchantId, options.branchId);
      orders = orders.filter(
        (order) => (order.branchId ?? null) === options.branchId,
      );
    }
    return orders;
  }

  async listOrderEvents(
    actorId: string,
    merchantId: string,
    orderId: string,
  ): Promise<OrderStatusEvent[]> {
    const actor = await this.requireMerchantMember(actorId, merchantId, { allowSuspended: true });
    const order = await this.requireOrderInMerchant(merchantId, orderId);
    await this.requireOrderVisibility(actor, order);
    return this.repo.listOrderEvents(merchantId, orderId);
  }


  // ---- delivery journey (phase 2) --------------------------------------

  /**
   * Delivers an order. Only the assigned driver, only from in_transit,
   * and only with proof: the customer's confirmation code or a stored
   * proof photo (G-09 pattern). Records the proof and the COD
   * collection; collecting less than the COD amount requires
   * allowPartial and leaves the remainder tracked as outstanding.
   *
   * Confirmation-code guessing is capped in the domain (G-08): each
   * wrong code commits an attempt increment (its own transaction,
   * so the rejection does not roll it back), and at
   * MAX_CONFIRMATION_CODE_ATTEMPTS code proof locks for the order.
   * Photo proof remains allowed while locked; a manager reset
   * (resetOrderConfirmationCode) reissues and unlocks. A successful
   * delivery commits proof + COD + status in one transaction.
   */
  async deliverOrder(
    actorId: string,
    merchantId: string,
    orderId: string,
    input: DeliverOrderInput,
  ): Promise<DeliveryResult> {
    const actor = await this.requireMerchantMember(actorId, merchantId, { allowSuspended: true });
    const order = await this.requireOrderInMerchant(merchantId, orderId);
    const driver =
      actor.role === "driver"
        ? await this.repo.getDriverByUserId(actor.id)
        : null;
    if (!driver || order.driverId !== driver.id) {
      throw new ForbiddenError(
        "Only the assigned driver can deliver this order",
      );
    }
    if (!driver.active) {
      throw new ForbiddenError("Driver is not active");
    }
    // Wave 8 (pattern 12): stale offline delivery vs newer server
    // state is surfaced as a merchant-visible conflict, and the
    // cash/proof in the queued action is never applied silently.
    if (
      input.expectedStatus !== undefined &&
      !ORDER_STATUSES.includes(input.expectedStatus)
    ) {
      throw new ValidationError(
        `Unknown expectedStatus: ${String(input.expectedStatus)}`,
      );
    }
    if (
      input.expectedStatus !== undefined &&
      input.expectedStatus !== order.status
    ) {
      const conflict = await this.recordSyncConflictInternal({
        merchantId,
        actor,
        order,
        action: "deliver_order",
        attemptedStatus: "delivered",
        expectedStatus: input.expectedStatus,
        clientActionId: input.clientActionId ?? null,
        clientActionAt: input.clientActionAt ?? null,
        detail:
          `Offline delivery expected order status ` +
          `${input.expectedStatus} but server status is ` +
          `${order.status}; delivery and COD collection rejected`,
      });
      throw new DomainError(
        "SYNC_CONFLICT",
        `Stale offline delivery: expected order status ` +
          `${input.expectedStatus} but server status is ` +
          `${order.status}; conflict ${conflict.id} recorded for ` +
          "merchant review",
        {
          messageAr:
            "تعارض مزامنة: تغيّرت حالة الطلب على الخادم؛ سُجّل التعارض لمراجعة المتجر.",
          details: {
            conflictId: conflict.id,
            expectedStatus: input.expectedStatus,
            serverStatus: order.status,
            attemptedStatus: "delivered",
          },
        },
      );
    }
    try {
      assertTransition(order.status, "delivered");
    } catch (error) {
      const conflict = await this.recordSyncConflictInternal({
        merchantId,
        actor,
        order,
        action: "deliver_order",
        attemptedStatus: "delivered",
        expectedStatus: input.expectedStatus ?? null,
        clientActionId: input.clientActionId ?? null,
        clientActionAt: input.clientActionAt ?? null,
        detail:
          `Driver delivery is invalid from server status ` +
          `${order.status} (offline replay against newer state)`,
      });
      const rejection = new ValidationError(
        `Invalid order transition: ${order.status} -> delivered`,
      );
      rejection.details = {
        conflictId: conflict.id,
        serverStatus: order.status,
        attemptedStatus: "delivered",
      };
      throw rejection;
    }
    if (order.status !== "in_transit") {
      throw new ValidationError(
        `Order must be in_transit to deliver, currently ${order.status}`,
      );
    }

    const cleanNote = optionalText(input.note, "note", LIMITS.note);
    // Validate everything else BEFORE checking the code, so a wrong
    // code is only counted when the delivery was otherwise valid,
    // and a correct code is never burned by a money error.
    let photoRef: string | null = null;
    let confirmationCode: string | null = null;
    if (input.proof?.type === "confirmation_code") {
      confirmationCode = requireText(
        input.proof.code,
        "confirmation code",
        LIMITS.confirmationCode,
      );
    } else if (input.proof?.type === "photo") {
      photoRef = requireText(input.proof.photoRef, "photoRef", LIMITS.photoRef);
      if (!isStoredProofPhotoRef(photoRef)) {
        throw new ValidationError(
          "photoRef must be a stored proof photo reference " +
            "(proofs/<sha256>.jpg|png|webp); upload the photo through " +
            "the API so it is validated and stripped of metadata",
        );
      }
    } else {
      throw new ValidationError("Delivery proof is required");
    }

    // Wave 7 partial item delivery: expected COD adjusts to the
    // delivered priced lines only; undelivered lines are returned
    // goods, never customer debt.
    let expectedMinor = order.codAmountMinor;
    let deliveredItems: { itemId: string; deliveredQuantity: number }[] | null =
      null;
    if (input.itemOutcomes !== undefined) {
      if (!Array.isArray(input.itemOutcomes)) {
        throw new ValidationError("itemOutcomes must be an array");
      }
      const byId = new Map<string, number>();
      for (const outcome of input.itemOutcomes) {
        if (
          outcome === null ||
          typeof outcome !== "object" ||
          typeof outcome.itemId !== "string" ||
          !Number.isInteger(outcome.deliveredQuantity) ||
          outcome.deliveredQuantity < 0
        ) {
          throw new ValidationError(
            "Each item outcome needs itemId and a non-negative integer deliveredQuantity",
          );
        }
        if (byId.has(outcome.itemId)) {
          throw new ValidationError(
            `Duplicate item outcome for ${outcome.itemId}`,
          );
        }
        byId.set(outcome.itemId, outcome.deliveredQuantity);
      }
      deliveredItems = [];
      expectedMinor = 0;
      let deliveredUnits = 0;
      order.items.forEach((item, index) => {
        const itemId = item.id ?? `item-${index + 1}`;
        if (!byId.has(itemId)) {
          throw new ValidationError(
            `itemOutcomes must list every item exactly once (missing ${itemId})`,
          );
        }
        const deliveredQuantity = byId.get(itemId)!;
        if (deliveredQuantity > item.quantity) {
          throw new ValidationError(
            `deliveredQuantity for ${itemId} exceeds ordered quantity`,
          );
        }
        if (item.unitAmountMinor === null || item.unitAmountMinor === undefined) {
          throw new ValidationError(
            "Partial item delivery requires priced items (unitAmountMinor on every line)",
          );
        }
        deliveredUnits += deliveredQuantity;
        expectedMinor += deliveredQuantity * item.unitAmountMinor;
        deliveredItems!.push({ itemId, deliveredQuantity });
      });
      if (byId.size !== order.items.length) {
        throw new ValidationError(
          "itemOutcomes must list every item exactly once",
        );
      }
      if (deliveredUnits === 0) {
        throw new ValidationError(
          "Nothing delivered: mark the order failed or returned instead",
        );
      }
    }
    const collectedMinor = input.collectedMinor ?? expectedMinor;
    if (
      !Number.isInteger(collectedMinor) ||
      collectedMinor < 0 ||
      collectedMinor > LIMITS.codAmountMinor
    ) {
      throw new ValidationError(
        "collectedMinor must be a non-negative integer (minor units)",
      );
    }
    if (collectedMinor > expectedMinor) {
      throw new ValidationError(
        "Collected amount exceeds the expected COD amount for the delivered items",
      );
    }
    const outstandingMinor = expectedMinor - collectedMinor;
    // Wave 7 driver cash limit (proposal, default off): refuse a
    // collection that would push cash-in-hand over the cap, before
    // the confirmation code is checked so it is never burned.
    await this.assertDriverCashLimit(
      merchantId,
      driver,
      collectedMinor,
    );
    if (outstandingMinor > 0 && !input.allowPartial) {
      throw new ValidationError(
        "Partial COD collection requires allowPartial; " +
          `${outstandingMinor} minor units would remain outstanding`,
      );
    }

    let upgradedCodeHash: string | null = null;
    if (confirmationCode !== null) {
      const attempts = order.confirmationCodeAttempts ?? 0;
      if (
        order.confirmationCodeLockedAt ||
        attempts >= MAX_CONFIRMATION_CODE_ATTEMPTS
      ) {
        throw new DomainError(
          "CONFIRMATION_CODE_LOCKED",
          "Confirmation code proof is locked for this order after " +
            "too many failed attempts; use photo proof or ask the " +
            "manager to reset the code",
          {
            messageAr:
              "قُفل إثبات رمز التأكيد لهذا الطلب بعد محاولات فاشلة كثيرة؛ استخدم صورة الإثبات أو اطلب من المدير إعادة إصدار الرمز.",
            details: { attempts, maxAttempts: MAX_CONFIRMATION_CODE_ATTEMPTS },
          },
        );
      }
      const verdict = await verifyConfirmationCode(
        confirmationCode,
        order.confirmationCodeHash,
      );
      if (!verdict.matches) {
        // Commit the increment even though delivery is rejected:
        // this is the one write that must survive the failure.
        const nextAttempts = attempts + 1;
        const locked = nextAttempts >= MAX_CONFIRMATION_CODE_ATTEMPTS;
        await this.repo.transaction(async () => {
          const fresh = await this.requireOrderInMerchant(
            merchantId,
            orderId,
          );
          fresh.confirmationCodeAttempts = Math.max(
            fresh.confirmationCodeAttempts ?? 0,
            nextAttempts,
          );
          if (locked && !fresh.confirmationCodeLockedAt) {
            fresh.confirmationCodeLockedAt = this.now();
          }
          await this.repo.updateOrder(fresh);
        });
        throw new DomainError(
          locked ? "CONFIRMATION_CODE_LOCKED" : "VALIDATION",
          locked
            ? "Confirmation code does not match; code proof is now " +
              "locked for this order — use photo proof or ask the " +
              "manager to reset the code"
            : "Confirmation code does not match",
          {
            details: {
              attempts: nextAttempts,
              maxAttempts: MAX_CONFIRMATION_CODE_ATTEMPTS,
              attemptsRemaining: Math.max(
                0,
                MAX_CONFIRMATION_CODE_ATTEMPTS - nextAttempts,
              ),
            },
          },
        );
      }
      if (verdict.legacy) {
        // Legacy unsalted hash verified: upgrade to salted scrypt
        // as part of the delivery commit below.
        upgradedCodeHash = await hashConfirmationCode(confirmationCode);
      }
    }

    return this.repo.transaction(async () => {
      const at = this.now();
      const proof: ProofOfDelivery = {
        id: this.idGen(),
        merchantId,
        orderId: order.id,
        driverId: driver.id,
        type: input.proof.type,
        photoRef,
        at,
      };
      await this.repo.insertProofOfDelivery(proof);
      const cod: CodCollection = {
        id: this.idGen(),
        merchantId,
        orderId: order.id,
        driverId: driver.id,
        expectedMinor,
        collectedMinor,
        outstandingMinor,
        partial: outstandingMinor > 0,
        at,
        originalExpectedMinor:
          deliveredItems !== null && expectedMinor !== order.codAmountMinor
            ? order.codAmountMinor
            : null,
        itemAdjustmentMinor:
          deliveredItems !== null
            ? order.codAmountMinor - expectedMinor
            : 0,
        deliveredItems: deliveredItems ?? undefined,
      };
      cod.sourceKey = this.requireMoneySourceKey(
        input.sourceKey,
        "cod_collection",
        cod.id,
      );
      await this.repo.insertCodCollection(cod);
      await this.recordAudit({
        merchantId,
        actorId: actor.id,
        action: "cod_collected",
        orderId: order.id,
        driverId: driver.id,
        amountMinor: collectedMinor,
        note: cod.partial
          ? `Partial collection; ${outstandingMinor} minor units outstanding`
          : null,
        at,
      });

      await this.assertFinancialPeriodOpen(merchantId, at);
      await this.recordDriverEarning(
        order,
        "delivery",
        cod.collectedMinor,
        at,
      );
      const from = order.status;
      order.status = "delivered";
      order.updatedAt = at;
      // Per-item outcome status (Wave 7).
      order.items = order.items.map((item, index) => {
        const itemId = item.id ?? `item-${index + 1}`;
        const deliveredQuantity =
          deliveredItems === null
            ? item.quantity
            : (deliveredItems.find((d) => d.itemId === itemId)
                ?.deliveredQuantity ?? 0);
        return {
          ...item,
          id: itemId,
          deliveredQuantity,
          status:
            deliveredQuantity === item.quantity
              ? ("delivered" as const)
              : deliveredQuantity === 0
                ? ("returned" as const)
                : ("partially_delivered" as const),
        };
      });
      if (upgradedCodeHash !== null) {
        order.confirmationCodeHash = upgradedCodeHash;
      }
      await this.repo.updateOrder(order);
      await this.recordEvent(
        order,
        from,
        "delivered",
        actor.id,
        cleanNote,
        at,
      );
      return { order, proof, cod };
    });
  }

  /**
   * Removes customer secrets from still-pending notifications of
   * an order, so a reset/rotation is not undone by the dispatcher
   * later sending the stale code/link from an older outbox row.
   * The newest notification (enqueued by reset/rotate) carries
   * the fresh secret.
   */
  private async scrubPendingNotificationSecrets(
    merchantId: string,
    orderId: string,
  ): Promise<void> {
    const pending = await this.repo.listNotificationsByMerchant(
      merchantId,
      "pending",
    );
    for (const notification of pending) {
      if (notification.orderId !== orderId) continue;
      if (
        notification.payload.confirmationCode !== undefined ||
        notification.payload.trackingToken !== undefined
      ) {
        delete notification.payload.confirmationCode;
        delete notification.payload.trackingToken;
        await this.repo.updateNotification(notification);
      }
    }
  }

  /**
   * Manager resets/reissues the customer confirmation code (G-08):
   * a fresh code replaces the old one (the old code stops working
   * immediately, including a legacy hash), the attempt counter and
   * lock clear, and the customer is notified through the outbox.
   * The plaintext is never returned to the manager — it travels
   * only in the customer notification, like at creation.
   */
  async resetOrderConfirmationCode(
    actorId: string,
    merchantId: string,
    orderId: string,
  ): Promise<Order> {
    const actor = await this.requireMerchantManager(actorId, merchantId, { allowSuspended: true });
    const order = await this.requireOrderInMerchant(merchantId, orderId);
    if (
      order.status === "delivered" ||
      order.status === "returned" ||
      order.status === "cancelled"
    ) {
      throw new ValidationError(
        `Confirmation code cannot be reset for a ${order.status} order`,
      );
    }
    const at = this.now();
    const confirmationCode = this.confirmationCodeGen();
    order.confirmationCodeHash =
      await hashConfirmationCode(confirmationCode);
    order.confirmationCodeAttempts = 0;
    order.confirmationCodeLockedAt = null;
    order.updatedAt = at;
    await this.repo.updateOrder(order);
    await this.scrubPendingNotificationSecrets(merchantId, order.id);
    await this.enqueueNotification(
      order,
      "customer",
      `order_${order.status}`,
      {
        orderId: order.id,
        status: order.status,
        trackingToken: order.trackingToken,
        confirmationCode,
      },
      at,
    );
    await this.recordAudit({
      merchantId,
      actorId: actor.id,
      action: "confirmation_code_reset",
      orderId: order.id,
      driverId: order.driverId,
      amountMinor: null,
      note: null,
      at,
    });
    return order;
  }

  /**
   * Manager rotates the public tracking token (G-08 / BR-027): the
   * old link stops resolving immediately (404), a fresh token is
   * returned once to the manager and sent to the customer through
   * the outbox. Use when a tracking link leaks.
   */
  async rotateOrderTrackingToken(
    actorId: string,
    merchantId: string,
    orderId: string,
  ): Promise<{ order: Order; trackingToken: string }> {
    const actor = await this.requireMerchantManager(actorId, merchantId);
    const order = await this.requireOrderInMerchant(merchantId, orderId);
    let trackingToken = this.trackingTokenGen();
    for (let attempt = 0; attempt < 5; attempt += 1) {
      if (trackingToken !== order.trackingToken) {
        const clash =
          await this.repo.getOrderByTrackingToken(trackingToken);
        if (!clash || clash.id === order.id) break;
      }
      trackingToken = this.trackingTokenGen();
    }
    if (trackingToken === order.trackingToken) {
      throw new ValidationError("Could not generate a new tracking token");
    }
    const at = this.now();
    order.trackingToken = trackingToken;
    order.updatedAt = at;
    await this.repo.updateOrder(order);
    await this.scrubPendingNotificationSecrets(merchantId, order.id);
    await this.enqueueNotification(
      order,
      "customer",
      `order_${order.status}`,
      { orderId: order.id, status: order.status, trackingToken },
      at,
    );
    await this.recordAudit({
      merchantId,
      actorId: actor.id,
      action: "tracking_token_rotated",
      orderId: order.id,
      driverId: order.driverId,
      amountMinor: null,
      note: null,
      at,
    });
    return { order, trackingToken };
  }

  /**
   * Public tracking by token, no login. Returns merchant name, status
   * timeline, and the COD amount only — never the customer's name,
   * phone, addresses, driver, or any other order.
   */
  async getPublicTracking(token: string): Promise<PublicTrackingView> {
    const order =
      typeof token === "string" &&
        token.length > 0 &&
        token.length <= LIMITS.trackingToken
        ? await this.repo.getOrderByTrackingToken(token)
        : null;
    if (!order) {
      throw new NotFoundError("Tracking token not found");
    }
    const merchant = await this.repo.getMerchant(order.merchantId);
    const events = await this.repo.listOrderEvents(
      order.merchantId,
      order.id,
    );
    return {
      merchantName: merchant?.name ?? "",
      status: order.status,
      codAmountMinor: order.codAmountMinor,
      timeline: events.map((event) => ({
        status: event.toStatus,
        at: event.at,
      })),
      deliveryWindowStart: order.deliveryWindowStart ?? null,
      deliveryWindowEnd: order.deliveryWindowEnd ?? null,
      customerRequests: (order.customerRequests ?? []).map((request) => ({
        id: request.id,
        type: request.type,
        status: request.status,
        createdAt: request.createdAt,
        decidedAt: request.decidedAt,
      })),
    };
  }

  /**
   * Outbox records for a merchant, optionally filtered by status.
   * Manager only (G-15): pending payloads carry customer secrets
   * (confirmation code, tracking token), so staff/drivers never
   * read the outbox — and even the manager's view is redacted;
   * the stored payload is untouched for the dispatcher.
   */
  async listNotifications(
    actorId: string,
    merchantId: string,
    status?: Notification["status"],
  ): Promise<Notification[]> {
    if (
      status !== undefined &&
      !["pending", "sent", "failed"].includes(status)
    ) {
      throw new ValidationError(`Unknown notification status: ${String(status)}`);
    }
    await this.requireMerchantManager(actorId, merchantId, { allowSuspended: true });
    const notifications = await this.repo.listNotificationsByMerchant(
      merchantId,
      status,
    );
    return notifications.map((notification) => ({
      ...notification,
      payload: redactNotificationPayload(notification.payload),
    }));
  }

  /**
   * Delivers pending outbox notifications through the injected sender.
   * A failure increments the retry count; the record stays pending
   * until maxAttempts is reached, then it is marked failed. With
   * retryBaseMs > 0 a failed record is deferred with exponential
   * backoff (base, 2*base, 4*base, ... capped at 1h) and skipped by
   * dispatches until its nextAttemptAt is due. Sensitive payload
   * values are scrubbed after a successful send.
   */
  async dispatchNotifications(
    sender: NotificationSender,
    options: {
      limit?: number;
      maxAttempts?: number;
      retryBaseMs?: number;
    } = {},
  ): Promise<DispatchResult> {
    const limit = options.limit ?? 50;
    const maxAttempts = options.maxAttempts ?? 3;
    const retryBaseMs = options.retryBaseMs ?? 0;
    if (!Number.isInteger(limit) || limit < 1 || limit > 500) {
      throw new ValidationError("limit must be an integer between 1 and 500");
    }
    if (
      !Number.isInteger(maxAttempts) ||
      maxAttempts < 1 ||
      maxAttempts > 10
    ) {
      throw new ValidationError(
        "maxAttempts must be an integer between 1 and 10",
      );
    }
    if (
      !Number.isInteger(retryBaseMs) ||
      retryBaseMs < 0 ||
      retryBaseMs > 3_600_000
    ) {
      throw new ValidationError(
        "retryBaseMs must be an integer between 0 and 3600000",
      );
    }
    const nowMs = Date.parse(this.now());
    const pending = await this.repo.listPendingNotifications(limit, this.now());
    const result: DispatchResult = {
      attempted: 0,
      sent: 0,
      failed: 0,
      retrying: 0,
    };
    for (const notification of pending) {
      const dueAt = notification.nextAttemptAt
        ? Date.parse(notification.nextAttemptAt)
        : NaN;
      if (Number.isFinite(dueAt) && dueAt > nowMs) {
        continue; // Still backing off; not an attempt.
      }
      result.attempted += 1;
      notification.attempts += 1;
      try {
        await sender(structuredClone(notification));
        notification.status = "sent";
        notification.sentAt = this.now();
        notification.lastError = null;
        notification.nextAttemptAt = null;
        delete notification.payload.confirmationCode;
        delete notification.payload.trackingToken;
        result.sent += 1;
      } catch (error) {
        notification.lastError = (
          error instanceof Error ? error.message : String(error)
        ).slice(0, 500);
        // Cost-cap deferral (WhatsApp daily cap): a sender error
        // carrying a future deferUntilMs means "not sent, try
        // after this instant" — the record stays pending with
        // its secrets intact and the attempt is NOT consumed, so
        // a capped day cannot burn the retry budget and lose the
        // customer's confirmation code.
        const deferUntilMs = (error as any)?.deferUntilMs;
        if (
          typeof deferUntilMs === "number" &&
          Number.isFinite(deferUntilMs) &&
          deferUntilMs > nowMs
        ) {
          notification.attempts -= 1;
          notification.status = "pending";
          notification.nextAttemptAt = new Date(deferUntilMs).toISOString();
          result.retrying += 1;
        } else if (notification.attempts >= maxAttempts) {
          notification.status = "failed";
          notification.nextAttemptAt = null;
          // A permanently failed record will never be sent, so its
          // customer secrets have no reason to stay stored (G-15).
          delete notification.payload.confirmationCode;
          delete notification.payload.trackingToken;
          result.failed += 1;
        } else {
          notification.status = "pending";
          notification.nextAttemptAt =
            retryBaseMs > 0
              ? new Date(
                  nowMs +
                    Math.min(
                      retryBaseMs * 2 ** (notification.attempts - 1),
                      3_600_000,
                    ),
                ).toISOString()
              : null;
          result.retrying += 1;
        }
      }
      await this.repo.updateNotification(notification);
    }
    return result;
  }

  /**
   * COD position of one driver (Wave 1 semantics):
   *   outstanding = collected - handed over + signed adjustments
   * where collected is delivery collections plus customer debt
   * this driver collected later (G-03), and adjustments are the
   * discrepancy/reversal/correction ledger (G-01). Manager-direct
   * debt payments never enter driver cash. ordersWithOutstanding
   * allocates the effectively settled amount (handed over minus
   * adjustments) oldest-collection-first.
   */
  async driverCodSummary(
    actorId: string,
    merchantId: string,
    driverId: string,
  ): Promise<DriverCodSummary> {
    const actor = await this.requireMerchantMember(actorId, merchantId, { allowSuspended: true });
    const driver = await this.repo.getDriver(driverId);
    if (!driver) {
      throw new NotFoundError(`Driver ${driverId} not found`);
    }
    if (driver.merchantId !== merchantId) {
      throw new TenantIsolationError(
        "Driver belongs to a different merchant",
      );
    }
    if (actor.role === "driver" && actor.id !== driver.userId) {
      throw new ForbiddenError("Drivers can only read their own COD summary");
    }
    if (actor.role === "merchant_staff") {
      // Per-driver cash position is manager/driver-own only (G-15);
      // staff keep the aggregate daily report.
      throw new ForbiddenError(
        "Only a merchant manager or the driver themself can read a COD summary",
      );
    }
    const collections = await this.repo.listCodCollectionsByDriver(
      merchantId,
      driverId,
    );
    const handovers = await this.repo.listCodHandoversByDriver(
      merchantId,
      driverId,
    );
    const adjustments = await this.repo.listCashAdjustmentsByDriver(
      merchantId,
      driverId,
    );
    const debtCollections = (
      await this.repo.listDebtCollectionsByMerchant(merchantId)
    ).filter(
      (collection) =>
        collection.collectedBy === "driver" &&
        collection.driverId === driverId,
    );
    const totalDebtCollectedMinor = debtCollections.reduce(
      (sum, collection) => sum + collection.amountMinor,
      0,
    );
    const totalCollectedMinor =
      collections.reduce(
        (sum, collection) => sum + collection.collectedMinor,
        0,
      ) + totalDebtCollectedMinor;
    const totalHandedOverMinor = handovers.reduce(
      (sum, handover) => sum + handover.amountMinor,
      0,
    );
    const totalAdjustmentsMinor = adjustments.reduce(
      (sum, adjustment) => sum + adjustment.amountMinor,
      0,
    );
    // Per-order cash-in-hand movements, oldest first, for the FIFO
    // outstanding allocation.
    const movements = [
      ...collections.map((collection) => ({
        orderId: collection.orderId,
        collectedMinor: collection.collectedMinor,
        at: collection.at,
      })),
      ...debtCollections.map((collection) => ({
        orderId: collection.orderId,
        collectedMinor: collection.amountMinor,
        at: collection.at,
      })),
    ].sort((a, b) => a.at.localeCompare(b.at));
    const effectivelySettled = Math.max(
      0,
      Math.min(
        totalCollectedMinor,
        totalHandedOverMinor - totalAdjustmentsMinor,
      ),
    );
    const allocated = allocateHandovers(movements, effectivelySettled);
    const outstandingByOrder = new Map<string, number>();
    for (const movement of allocated) {
      outstandingByOrder.set(
        movement.orderId,
        (outstandingByOrder.get(movement.orderId) ?? 0) +
          movement.collectedMinor -
          movement.handedOverMinor,
      );
    }
    return {
      totalCollectedMinor,
      totalHandedOverMinor,
      outstandingMinor:
        totalCollectedMinor - totalHandedOverMinor + totalAdjustmentsMinor,
      ordersWithOutstanding: [...outstandingByOrder.entries()]
        .filter(([, outstanding]) => outstanding > 0)
        .map(([orderId]) => orderId),
      totalAdjustmentsMinor,
      totalDebtCollectedMinor,
      disputedHandovers: handovers.filter(
        (handover) => handoverAckStatus(handover) === "disputed",
      ).length,
    };
  }

  /**
   * Wave 8 (patterns 11/9): every money movement carries a source
   * key unique per merchant. Callers may supply one (their own
   * idempotency key for the cash event, so a retry through any
   * path is rejected as DUPLICATE_SOURCE_KEY by the repository);
   * otherwise it derives deterministically from type + entity id.
   */
  private requireMoneySourceKey(
    supplied: string | undefined,
    type: Parameters<typeof moneySourceKey>[0],
    entityId: string,
  ): string {
    if (supplied === undefined) {
      return moneySourceKey(type, entityId);
    }
    const key = requireText(supplied, "sourceKey", 128);
    if (!/^[A-Za-z0-9][A-Za-z0-9:_.-]*$/.test(key)) {
      throw new ValidationError(
        "sourceKey must match [A-Za-z0-9][A-Za-z0-9:_.-]*",
      );
    }
    return key;
  }

  /**
   * Derived-balance verification (patterns 11/9): recomputes each
   * driver's cash outstanding from the money movements counting
   * every source key ONCE, and compares it with the reported
   * outstanding (raw row sums, as summaries compute them). A
   * duplicated movement therefore shows up as a discrepancy plus
   * its duplicate source key; altered amounts show up in the
   * audit-total checks. Empty discrepancies + no duplicates =
   * healthy. Read-only; manager or platform admin.
   */
  async verifyMoneyLedger(
    actorId: string,
    merchantId: string,
  ): Promise<MoneyLedgerVerification> {
    await this.requireManagerOrPlatformAdmin(actorId, merchantId, { allowSuspended: true });
    const [
      collections,
      handovers,
      adjustments,
      debtCollections,
      writeOffs,
      earnings,
      drivers,
      audit,
    ] = await Promise.all([
      this.repo.listCodCollectionsByMerchant(merchantId),
      this.repo.listCodHandoversByMerchant(merchantId),
      this.repo.listCashAdjustmentsByMerchant(merchantId),
      this.repo.listDebtCollectionsByMerchant(merchantId),
      this.repo.listDebtWriteOffsByMerchant(merchantId),
      this.repo.listDriverEarningsByMerchant(merchantId),
      this.repo.listDriversByMerchant(merchantId),
      this.repo.listAuditEntriesByMerchant(merchantId),
    ]);

    interface Movement {
      type: string;
      id: string;
      sourceKey: string;
      storedSourceKey: boolean;
      driverId: string | null;
      /** Signed effect on driver cash outstanding; null = none. */
      outstandingEffectMinor: number | null;
      /** Amount compared against the audit total for its type. */
      auditAmountMinor: number;
    }
    const movements: Movement[] = [
      ...collections.map((row) => ({
        type: "cod_collection",
        id: row.id,
        sourceKey: effectiveMoneySourceKey("cod_collection", row),
        storedSourceKey: Boolean(row.sourceKey?.trim()),
        driverId: row.driverId,
        outstandingEffectMinor: row.collectedMinor,
        auditAmountMinor: row.collectedMinor,
      })),
      ...handovers.map((row) => ({
        type: "cod_handover",
        id: row.id,
        sourceKey: effectiveMoneySourceKey("cod_handover", row),
        storedSourceKey: Boolean(row.sourceKey?.trim()),
        driverId: row.driverId,
        outstandingEffectMinor: -row.amountMinor,
        auditAmountMinor: row.amountMinor,
      })),
      ...adjustments.map((row) => ({
        type: "cash_adjustment",
        id: row.id,
        sourceKey: effectiveMoneySourceKey("cash_adjustment", row),
        storedSourceKey: Boolean(row.sourceKey?.trim()),
        driverId: row.driverId,
        outstandingEffectMinor: row.amountMinor,
        auditAmountMinor: row.amountMinor,
      })),
      ...debtCollections.map((row) => ({
        type: "debt_collection",
        id: row.id,
        sourceKey: effectiveMoneySourceKey("debt_collection", row),
        storedSourceKey: Boolean(row.sourceKey?.trim()),
        driverId: row.collectedBy === "driver" ? row.driverId : null,
        outstandingEffectMinor:
          row.collectedBy === "driver" ? row.amountMinor : null,
        auditAmountMinor: row.amountMinor,
      })),
      ...writeOffs.map((row) => ({
        type: "debt_write_off",
        id: row.id,
        sourceKey: effectiveMoneySourceKey("debt_write_off", row),
        storedSourceKey: Boolean(row.sourceKey?.trim()),
        driverId: null,
        outstandingEffectMinor: null,
        auditAmountMinor: row.amountMinor,
      })),
      ...earnings.map((row) => ({
        type: "driver_earning",
        id: row.id,
        sourceKey: effectiveMoneySourceKey("driver_earning", row),
        storedSourceKey: Boolean(row.sourceKey?.trim()),
        driverId: row.driverId,
        // Earnings are pay payable, not cash in hand.
        outstandingEffectMinor: null,
        auditAmountMinor: row.amountMinor,
      })),
    ];

    const bySourceKey = new Map<string, Movement[]>();
    for (const movement of movements) {
      const group = bySourceKey.get(movement.sourceKey) ?? [];
      group.push(movement);
      bySourceKey.set(movement.sourceKey, group);
    }
    const duplicateSourceKeys = [...bySourceKey.entries()]
      .filter(([, group]) => group.length > 1)
      .map(([sourceKey, group]) => ({
        sourceKey,
        count: group.length,
        movements: group.map((movement) => ({
          type: movement.type,
          id: movement.id,
        })),
      }))
      .sort((a, b) => a.sourceKey.localeCompare(b.sourceKey));

    const driverIds = new Set<string>(drivers.map((driver) => driver.id));
    for (const movement of movements) {
      if (movement.driverId !== null) driverIds.add(movement.driverId);
    }
    const seenSourceKeys = new Set<string>();
    const derived = new Map<string, number>();
    const reported = new Map<string, number>();
    for (const movement of movements) {
      if (
        movement.driverId === null ||
        movement.outstandingEffectMinor === null
      ) {
        continue;
      }
      reported.set(
        movement.driverId,
        (reported.get(movement.driverId) ?? 0) +
          movement.outstandingEffectMinor,
      );
      if (!seenSourceKeys.has(movement.sourceKey)) {
        seenSourceKeys.add(movement.sourceKey);
        derived.set(
          movement.driverId,
          (derived.get(movement.driverId) ?? 0) +
            movement.outstandingEffectMinor,
        );
      }
    }
    const driverRows = [...driverIds].sort().map((driverId) => {
      const derivedOutstandingMinor = derived.get(driverId) ?? 0;
      const reportedOutstandingMinor = reported.get(driverId) ?? 0;
      return {
        driverId,
        derivedOutstandingMinor,
        reportedOutstandingMinor,
        differenceMinor:
          derivedOutstandingMinor - reportedOutstandingMinor,
      };
    });
    const discrepancies = driverRows.filter(
      (row) => row.differenceMinor !== 0,
    );

    const auditActionByType: Record<string, string> = {
      cod_collection: "cod_collected",
      cod_handover: "cod_handed_over",
      cash_adjustment: "cash_adjustment_recorded",
      debt_collection: "debt_collected",
      debt_write_off: "debt_written_off",
      driver_earning: "driver_pay_recorded",
    };
    const auditChecks = Object.entries(auditActionByType).map(
      ([type, action]) => {
        const movementsMinor = movements
          .filter((movement) => movement.type === type)
          .reduce((sum, movement) => sum + movement.auditAmountMinor, 0);
        const auditMinor = audit
          .filter((entry) => entry.action === action)
          .reduce((sum, entry) => sum + (entry.amountMinor ?? 0), 0);
        return {
          type,
          movementsMinor,
          auditMinor,
          differenceMinor: movementsMinor - auditMinor,
          ok: movementsMinor === auditMinor,
        };
      },
    );

    const movementCounts: Record<string, number> = {};
    for (const movement of movements) {
      movementCounts[movement.type] =
        (movementCounts[movement.type] ?? 0) + 1;
    }
    return {
      merchantId,
      checkedAt: this.now(),
      healthy:
        discrepancies.length === 0 && duplicateSourceKeys.length === 0,
      drivers: driverRows,
      discrepancies,
      duplicateSourceKeys,
      auditChecks,
      movementCounts,
      legacyDerivedSourceKeys: movements.filter(
        (movement) => !movement.storedSourceKey,
      ).length,
    };
  }

  /**
   * Records the driver's own last known location (Wave 9,
   * pattern 13). While sharing is on this also appends a throttled,
   * capped history ping and evaluates the dropoff geofence of the
   * driver's active assigned orders: entering the merchant radius
   * (proposal default 150m, 0 = off) records ONE arrival per order
   * (no re-arm) and audits it; order status never changes.
   */
  async recordDriverLocation(
    actorId: string,
    merchantId: string,
    input: { lat: number; lng: number },
  ): Promise<DriverLocation & { geofenceArrivals: GeofenceArrival[] }> {
    const actor = await this.requireMerchantMember(actorId, merchantId, { allowSuspended: true });
    if (actor.role !== "driver") {
      throw new ForbiddenError("Only a driver can record their location");
    }
    const driver = await this.repo.getDriverByUserId(actor.id);
    if (!driver) {
      throw new NotFoundError("Driver profile not found");
    }
    if (!driver.active) {
      throw new ForbiddenError("Driver is not active");
    }
    // Opt-in (Phase D): no location is recorded until the driver
    // explicitly enables sharing, and none after they disable it.
    if (driver.locationSharing !== true) {
      throw new ForbiddenError(
        "Location sharing is off; enable it before sending location",
      );
    }
    if (
      input === null ||
      typeof input !== "object" ||
      typeof input.lat !== "number" ||
      !Number.isFinite(input.lat) ||
      input.lat < -90 ||
      input.lat > 90 ||
      typeof input.lng !== "number" ||
      !Number.isFinite(input.lng) ||
      input.lng < -180 ||
      input.lng > 180
    ) {
      throw new ValidationError("lat must be -90..90 and lng -180..180");
    }
    const at = this.now();
    const location: DriverLocation = {
      driverId: driver.id,
      merchantId,
      lat: input.lat,
      lng: input.lng,
      at,
    };
    await this.repo.upsertDriverLocation(location);
    // Retained history: throttled append + hard per-driver cap.
    const lastPing = (
      await this.repo.listDriverLocationPings(merchantId, driver.id, 1)
    )[0];
    if (
      !lastPing ||
      Date.parse(at) - Date.parse(lastPing.at) >=
        LOCATION_HISTORY_MIN_INTERVAL_MS
    ) {
      await this.repo.insertDriverLocationPing({
        id: this.idGen(),
        merchantId,
        driverId: driver.id,
        lat: input.lat,
        lng: input.lng,
        at,
      });
      await this.repo.trimDriverLocationHistory(
        driver.id,
        LOCATION_HISTORY_MAX_PINGS_PER_DRIVER,
      );
    }
    // Geofence arrival: once per order, informational only.
    const geofenceArrivals: GeofenceArrival[] = [];
    const merchant = await this.repo.getMerchant(merchantId);
    const radius = merchant ? merchantGeofenceRadiusMeters(merchant) : 0;
    if (radius > 0) {
      const active = (await this.repo.listOrdersByMerchant(merchantId)).filter(
        (order) =>
          order.driverId === driver.id &&
          ACTIVE_ORDER_STATUSES.includes(order.status) &&
          order.dropoffLocation &&
          isValidGeoPoint(order.dropoffLocation),
      );
      for (const order of active) {
        const distanceMeters = haversineMeters(
          location,
          order.dropoffLocation as GeoPoint,
        );
        if (distanceMeters > radius) continue;
        const existing = await this.repo.listGeofenceArrivals(
          merchantId,
          order.id,
        );
        if (existing.length > 0) continue;
        const arrival: GeofenceArrival = {
          id: this.idGen(),
          merchantId,
          orderId: order.id,
          driverId: driver.id,
          distanceMeters,
          radiusMeters: radius,
          at,
        };
        await this.repo.insertGeofenceArrival(arrival);
        await this.recordAudit({
          merchantId,
          actorId: actor.id,
          action: "geofence_arrival_recorded",
          orderId: order.id,
          driverId: driver.id,
          amountMinor: null,
          note: `distanceMeters=${distanceMeters} radiusMeters=${radius}`,
          at,
        });
        geofenceArrivals.push(arrival);
      }
    }
    return { ...location, geofenceArrivals };
  }

  /**
   * Retained location history of one driver (Wave 9). Least
   * privilege: the driver themself or the merchant manager only —
   * staff cannot read location history. History recorded while
   * sharing was on stays readable by those two until the retention
   * purge (proposal default 7 days); stopping sharing deletes the
   * last point immediately and stops new pings.
   */
  async getDriverLocationHistory(
    actorId: string,
    merchantId: string,
    driverId: string,
    options: { limit?: number } = {},
  ): Promise<DriverLocationPing[]> {
    const actor = await this.requireMerchantMember(actorId, merchantId, { allowSuspended: true });
    const driver = await this.repo.getDriver(driverId);
    if (!driver) {
      throw new NotFoundError(`Driver ${driverId} not found`);
    }
    if (driver.merchantId !== merchantId) {
      throw new TenantIsolationError(
        "Driver belongs to a different merchant",
      );
    }
    const isSelf = actor.role === "driver" && actor.id === driver.userId;
    if (!isSelf && actor.role !== "merchant_manager") {
      throw new ForbiddenError(
        "Only the driver themself or the merchant manager can read location history",
      );
    }
    const limit = options.limit ?? 200;
    if (
      !Number.isInteger(limit) ||
      limit < 1 ||
      limit > LOCATION_HISTORY_MAX_READ_LIMIT
    ) {
      throw new ValidationError(
        `limit must be an integer between 1 and ${LOCATION_HISTORY_MAX_READ_LIMIT}`,
      );
    }
    return this.repo.listDriverLocationPings(merchantId, driverId, limit);
  }

  /** Geofence arrivals of one order (same visibility as the order). */
  async listGeofenceArrivals(
    actorId: string,
    merchantId: string,
    orderId: string,
  ): Promise<GeofenceArrival[]> {
    const actor = await this.requireMerchantMember(actorId, merchantId, { allowSuspended: true });
    const order = await this.requireOrderInMerchant(merchantId, orderId);
    await this.requireOrderVisibility(actor, order);
    return this.repo.listGeofenceArrivals(merchantId, orderId);
  }

  /**
   * Event-sourced timeline verification (Wave 9, pattern 3):
   * rebuilds the order status purely from order_events and checks
   * chain continuity, transition legality, actor presence,
   * timestamp order, and canonical reason codes on outcome
   * transitions. Manager only; never mutates anything.
   */
  async verifyOrderTimeline(
    actorId: string,
    merchantId: string,
    orderId: string,
  ): Promise<TimelineVerification> {
    await this.requireMerchantManager(actorId, merchantId, { allowSuspended: true });
    const order = await this.requireOrderInMerchant(merchantId, orderId);
    const events = await this.repo.listOrderEvents(merchantId, orderId);
    const discrepancies: TimelineDiscrepancy[] = [];
    const add = (
      code: TimelineDiscrepancy["code"],
      eventId: string | null,
      message: string,
    ) => discrepancies.push({ code, eventId, message });
    if (events.length === 0) {
      add("missing_events", null, "Order has no status events");
    }
    let previous: OrderStatusEvent | null = null;
    for (const [index, event] of events.entries()) {
      if (!event.actorId || typeof event.actorId !== "string") {
        add("missing_actor", event.id, "Event has no actorId");
      }
      const atMs = Date.parse(event.at);
      if (!Number.isFinite(atMs)) {
        add("invalid_timestamp", event.id, `Event at is not a timestamp: ${event.at}`);
      } else if (previous && Number.isFinite(Date.parse(previous.at)) && atMs < Date.parse(previous.at)) {
        add("timestamp_regression", event.id, "Event timestamp is earlier than the previous event");
      }
      if (index === 0) {
        if (event.fromStatus !== null || event.toStatus !== "new") {
          add(
            "invalid_creation_event",
            event.id,
            `First event must be null -> new, got ${event.fromStatus} -> ${event.toStatus}`,
          );
        }
      } else if (previous) {
        if (event.fromStatus !== previous.toStatus) {
          add(
            "chain_break",
            event.id,
            `Event fromStatus ${event.fromStatus} does not continue previous toStatus ${previous.toStatus}`,
          );
        } else if (
          event.fromStatus !== null &&
          !canTransition(event.fromStatus, event.toStatus)
        ) {
          add(
            "illegal_transition",
            event.id,
            `Illegal transition ${event.fromStatus} -> ${event.toStatus}`,
          );
        }
      }
      const outcome = (["failed", "returned", "cancelled"] as const).find(
        (status) => status === event.toStatus,
      );
      if (outcome) {
        if (!event.reasonCode) {
          add("missing_reason", event.id, `${outcome} event has no reasonCode`);
        } else if (!REASON_CODES_BY_STATUS[outcome].includes(event.reasonCode)) {
          add(
            "invalid_reason",
            event.id,
            `reasonCode ${event.reasonCode} is not valid for ${outcome}`,
          );
        }
      } else if (event.reasonCode) {
        add(
          "unexpected_reason",
          event.id,
          `reasonCode present on non-outcome transition to ${event.toStatus}`,
        );
      }
      previous = event;
    }
    const rebuiltStatus = events.length
      ? events[events.length - 1].toStatus
      : null;
    if (rebuiltStatus !== null && rebuiltStatus !== order.status) {
      add(
        "status_mismatch",
        null,
        `Rebuilt status ${rebuiltStatus} != stored status ${order.status}`,
      );
    }
    return {
      merchantId,
      orderId,
      storedStatus: order.status,
      rebuiltStatus,
      eventCount: events.length,
      consistent: discrepancies.length === 0,
      discrepancies,
      checkedAt: this.now(),
    };
  }

  /**
   * Consumer-inbox entries of one merchant (Wave 9). Manager only.
   * The view carries ids, type, status, timestamps, detail, and the
   * payload hash — never a payload, secret, or PII.
   */
  async listConsumerInbox(
    actorId: string,
    merchantId: string,
    options: { limit?: number; status?: string } = {},
  ): Promise<ConsumerInboxView[]> {
    await this.requireMerchantManager(actorId, merchantId, { allowSuspended: true });
    const limit = options.limit ?? 200;
    if (!Number.isInteger(limit) || limit < 1 || limit > 500) {
      throw new ValidationError("limit must be an integer between 1 and 500");
    }
    if (
      options.status !== undefined &&
      !["received", "processed", "duplicate", "rejected"].includes(options.status)
    ) {
      throw new ValidationError(`Unknown inbox status: ${options.status}`);
    }
    const entries = await this.repo.listConsumerInboxEntriesByMerchant(merchantId);
    return entries
      .filter((entry) => options.status === undefined || entry.status === options.status)
      .slice(-limit);
  }

  /**
   * Record a NON-payment inbound event through the same idempotent
   * consumer inbox as payment events (Wave 10; Wave 9 wired only
   * the payment webhook). Manager only. The canonical entry is
   * committed `received` first, then finalized `processed` in the
   * same call: processing means "recorded for downstream handling"
   * — no automatic side effect is claimed or applied. A redelivery
   * of a final event records a `duplicate` row and returns it
   * without re-processing; a `received` leftover (crash) resumes.
   * Only the payload SHA-256 is stored. Payment-family types are
   * refused here: they must arrive via the signature-verified
   * payment webhook, never this authenticated recording path.
   */
  async recordConsumerInboxEvent(
    actorId: string,
    merchantId: string,
    input: ConsumerInboxEventInput,
  ): Promise<ConsumerInboxEventResult> {
    await this.requireMerchantManager(actorId, merchantId);
    const provider = requireText(input?.provider, "provider", 40);
    const eventId = requireText(input?.eventId, "eventId", 160);
    const eventType = requireText(input?.eventType, "eventType", 80);
    if (!/^[a-z][a-z0-9_-]*(\.[a-z][a-z0-9_-]*)+$/.test(eventType)) {
      throw new ValidationError(
        "eventType must be dotted lowercase, e.g. store.order_updated",
      );
    }
    if (/^(payment|refund|checkout)\./.test(eventType)) {
      throw new ValidationError(
        "payment events must use the signed payment webhook, not the generic inbox",
      );
    }
    const payloadHash = createHash("sha256")
      .update(canonicalJson(input.payload ?? { provider, eventId, eventType }))
      .digest("hex");
    const at = this.now();
    const canonical = await this.repo.getConsumerInboxEntryByProviderEvent(
      provider,
      eventId,
      merchantId,
    );
    if (canonical && canonical.status !== "received") {
      // Final already. Record this redelivery under the CALLING
      // merchant (never return another merchant's entry).
      const duplicate: ConsumerInboxEntry = {
        id: this.idGen(),
        merchantId,
        provider,
        eventId,
        eventType,
        payloadHash,
        status: "duplicate",
        detail: "redelivery of an already-final event; not re-processed",
        receivedAt: at,
        processedAt: at,
      };
      await this.repo.transaction(async () => {
        await this.repo.insertConsumerInboxEntry(duplicate);
      });
      return { entry: duplicate, duplicate: true };
    }
    const entry: ConsumerInboxEntry = canonical ?? {
      id: this.idGen(),
      merchantId,
      provider,
      eventId,
      eventType,
      payloadHash,
      status: "received",
      detail: null,
      receivedAt: at,
      processedAt: null,
    };
    if (!canonical) {
      await this.repo.transaction(async () => {
        await this.repo.insertConsumerInboxEntry(entry);
      });
    }
    const processed: ConsumerInboxEntry = {
      ...entry,
      status: "processed",
      detail: "recorded; no automatic side effect applied",
      processedAt: this.now(),
    };
    await this.repo.transaction(async () => {
      await this.repo.updateConsumerInboxEntry(processed);
    });
    return { entry: processed, duplicate: false };
  }

  /**
   * Distance-provider status (Wave 9): manager/staff read of which
   * matrix source route suggestions use. Never returns the provider
   * URL, credentials, or API key.
   */
  async getDistanceProviderStatus(
    actorId: string,
    merchantId: string,
  ): Promise<DistanceProviderStatus> {
    const actor = await this.requireMerchantMember(actorId, merchantId, { allowSuspended: true });
    if (actor.role !== "merchant_manager" && actor.role !== "merchant_staff") {
      throw new ForbiddenError(
        "Only merchant manager/staff can read distance provider status",
      );
    }
    const provider = this.distanceProvider;
    if (provider instanceof HttpMatrixDistanceProvider) {
      return {
        provider: "http-matrix",
        configured: provider.configured,
        style: provider.matrixStyle,
      };
    }
    if (provider.provider === "haversine") {
      return { provider: "haversine", configured: true, style: null };
    }
    // Custom injected provider: report the matrix contract it fills,
    // with its style name only when it is a known wire style.
    return {
      provider: "http-matrix",
      configured: true,
      style: ["osrm", "graphhopper"].includes(provider.provider)
        ? provider.provider
        : null,
    };
  }

  /**
   * Reads a driver's last known location. Only the driver themself or
   * their merchant's manager may read it.
   */
  async getDriverLocation(
    actorId: string,
    merchantId: string,
    driverId: string,
  ): Promise<DriverLocation | null> {
    const actor = await this.requireMerchantMember(actorId, merchantId, { allowSuspended: true });
    const driver = await this.repo.getDriver(driverId);
    if (!driver) {
      throw new NotFoundError(`Driver ${driverId} not found`);
    }
    if (driver.merchantId !== merchantId) {
      throw new TenantIsolationError(
        "Driver belongs to a different merchant",
      );
    }
    const isSelf = actor.role === "driver" && actor.id === driver.userId;
    if (!isSelf && actor.role !== "merchant_manager") {
      throw new ForbiddenError(
        "Only the driver themself or the merchant manager can read driver location",
      );
    }
    // Sharing off means no location is visible, even if a legacy
    // row predates deletion-on-disable (G-13).
    if (driver.locationSharing !== true) {
      return null;
    }
    return this.repo.getDriverLocation(driverId);
  }

  /**
   * Driver toggles location sharing (opt-in, Phase D). Turning it
   * off stops future updates immediately AND deletes the stored
   * last location (G-13): consent withdrawn means the point is
   * gone, not merely stale. Only the driver themself can change
   * this — never the merchant.
   */
  async setDriverLocationSharing(
    actorId: string,
    merchantId: string,
    enabled: boolean,
  ): Promise<Driver> {
    const actor = await this.requireMerchantMember(actorId, merchantId, { allowSuspended: true });
    if (actor.role !== "driver") {
      throw new ForbiddenError(
        "Only a driver can change their location sharing",
      );
    }
    if (typeof enabled !== "boolean") {
      throw new ValidationError("enabled must be a boolean");
    }
    const driver = await this.repo.getDriverByUserId(actor.id);
    if (!driver) {
      throw new NotFoundError("Driver profile not found");
    }
    driver.locationSharing = enabled;
    await this.repo.updateDriver(driver);
    if (!enabled) {
      await this.repo.deleteDriverLocation(driver.id);
    }
    return driver;
  }

  /**
   * The driver's field view (Phase D): their own assigned orders
   * only, active work first (in_transit, picked_up, assigned,
   * failed), then today's delivered/returned for context. Older
   * completed orders are not the driver's business anymore.
   */
  async listDriverToday(
    actorId: string,
  ): Promise<{
    driver: Driver;
    orders: Order[];
    returnPickups: OrderReturn[];
  }> {
    const actor = await this.requireActor(actorId);
    if (actor.role !== "driver" || actor.merchantId === null) {
      throw new ForbiddenError("Only a driver has a field view");
    }
    const driver = await this.repo.getDriverByUserId(actor.id);
    if (!driver) {
      throw new NotFoundError("Driver profile not found");
    }
    if (!driver.active) {
      throw new ForbiddenError("Driver is not active");
    }
    const merchant = await this.requireMerchant(actor.merchantId);
    // D-066: a suspended merchant's driver still sees in-flight work
    // so it can be delivered/failed/returned safely; no new orders
    // can be created or assigned from here.
    // "Today" is the merchant's local day (G-14), not UTC.
    const timezone = merchantTimezone(merchant);
    const today = localDateOf(this.now(), timezone);
    const priority: Partial<Record<OrderStatus, number>> = {
      in_transit: 0,
      picked_up: 1,
      assigned: 2,
      failed: 3,
      delivered: 4,
      returned: 5,
    };
    const orders = (await this.repo.listOrdersByMerchant(actor.merchantId))
      .filter((order) => order.driverId === driver.id)
      .filter(
        (order) =>
          priority[order.status] !== undefined &&
          (priority[order.status]! <= 3 ||
            localDateOf(order.updatedAt, timezone) === today),
      )
      .sort((a, b) => {
        const byPriority =
          (priority[a.status] ?? 9) - (priority[b.status] ?? 9);
        if (byPriority !== 0) return byPriority;
        return a.createdAt < b.createdAt ? -1 : a.createdAt > b.createdAt ? 1 : 0;
      });
    const returnPickups = (
      await this.repo.listOrderReturnsByMerchant(actor.merchantId)
    ).filter(
      (entry) =>
        entry.kind === "pickup_return" &&
        entry.pickupDriverId === driver.id &&
        (entry.pickupStatus === "assigned" ||
          entry.pickupStatus === "picked_up"),
    );
    return { driver, orders, returnPickups };
  }

  /**
   * Delivery proofs of one order. Merchant members may read them;
   * a driver only for their own assigned order. The API layer uses
   * this to authorize serving the proof photo file.
   */
  async listOrderProofs(
    actorId: string,
    merchantId: string,
    orderId: string,
  ): Promise<ProofOfDelivery[]> {
    const actor = await this.requireMerchantMember(actorId, merchantId, { allowSuspended: true });
    const order = await this.requireOrderInMerchant(merchantId, orderId);
    await this.requireOrderVisibility(actor, order);
    return this.repo.listProofsByOrder(merchantId, orderId);
  }

  // ---- money, returns, reports (phase 3) -------------------------------

  /**
   * Records cash a driver hands back to the merchant. Only the manager
   * who received it records it; the amount can never exceed what the
   * driver collected minus what they already handed over.
   */
  async recordCodHandover(
    actorId: string,
    merchantId: string,
    driverId: string,
    input: {
      amountMinor: number;
      note?: string | null;
      /** Wave 8: caller-supplied money source key (idempotency). */
      sourceKey?: string;
    },
  ): Promise<CodHandover> {
    const actor = await this.requireMerchantMember(actorId, merchantId, { allowSuspended: true });
    if (actor.role !== "merchant_manager") {
      throw new ForbiddenError(
        "Only a merchant manager can record COD handovers",
      );
    }
    await this.assertFinancialPeriodOpen(merchantId, this.now());
    const driver = await this.requireDriverInMerchant(merchantId, driverId);
    if (
      !Number.isInteger(input.amountMinor) ||
      input.amountMinor <= 0 ||
      input.amountMinor > LIMITS.codAmountMinor
    ) {
      throw new ValidationError(
        `amountMinor must be a positive integer no greater than ${LIMITS.codAmountMinor} (minor units)`,
      );
    }
    const summary = await this.driverCodSummary(actorId, merchantId, driverId);
    if (input.amountMinor > summary.outstandingMinor) {
      throw new ValidationError(
        `Handover of ${input.amountMinor} exceeds the driver's ` +
          `outstanding cash of ${summary.outstandingMinor} minor units`,
      );
    }
    const handover: CodHandover = {
      id: this.idGen(),
      merchantId,
      driverId: driver.id,
      amountMinor: input.amountMinor,
      recordedBy: actor.id,
      note: optionalText(input.note, "note", LIMITS.note),
      at: this.now(),
      ackStatus: "pending",
      acknowledgedAt: null,
      acknowledgedBy: null,
      disputeReason: null,
      disputedAt: null,
      disputeResolutionNote: null,
      disputeResolvedAt: null,
      disputeResolvedBy: null,
    };
    handover.sourceKey = this.requireMoneySourceKey(
      input.sourceKey,
      "cod_handover",
      handover.id,
    );
    await this.repo.insertCodHandover(handover);
    await this.recordAudit({
      merchantId,
      actorId: actor.id,
      action: "cod_handed_over",
      orderId: null,
      driverId: driver.id,
      amountMinor: handover.amountMinor,
      note: handover.note,
      at: handover.at,
    });
    await this.enqueueWebhookEvent(
      merchantId,
      "cod.handed_over",
      {
        handover: {
          id: handover.id,
          driverId: handover.driverId,
          amountMinor: handover.amountMinor,
          at: handover.at,
        },
      },
      handover.at,
    );
    return handover;
  }

  async listCodHandovers(
    actorId: string,
    merchantId: string,
    driverId?: string,
  ): Promise<CodHandover[]> {
    const actor = await this.requireMerchantMember(actorId, merchantId, { allowSuspended: true });
    if (actor.role === "driver") {
      const driver = await this.repo.getDriverByUserId(actor.id);
      if (!driver || (driverId !== undefined && driverId !== driver.id)) {
        throw new ForbiddenError("Drivers can only read their own handovers");
      }
      return this.repo.listCodHandoversByDriver(merchantId, driver.id);
    }
    if (actor.role !== "merchant_manager") {
      // Cash handover history is manager/driver-own only (G-15),
      // like cash adjustments; staff keep the daily report totals.
      throw new ForbiddenError(
        "Only a merchant manager can read cash handovers",
      );
    }
    if (driverId !== undefined) {
      await this.requireDriverInMerchant(merchantId, driverId);
      return this.repo.listCodHandoversByDriver(merchantId, driverId);
    }
    return this.repo.listCodHandoversByMerchant(merchantId);
  }

  // ---- handover acknowledgement / dispute (Wave 1, G-04) -------------

  private async requireHandoverInMerchant(
    merchantId: string,
    handoverId: string,
  ): Promise<CodHandover> {
    const handover = await this.repo.getCodHandover(handoverId);
    if (!handover) {
      throw new NotFoundError(`Handover ${handoverId} not found`);
    }
    if (handover.merchantId !== merchantId) {
      throw new TenantIsolationError(
        "Handover belongs to a different merchant",
      );
    }
    return handover;
  }

  /** The handover's own driver, resolved from the actor. */
  private async requireOwnHandover(
    actorId: string,
    merchantId: string,
    handoverId: string,
  ): Promise<{ actor: User; handover: CodHandover }> {
    const actor = await this.requireMerchantMember(actorId, merchantId, { allowSuspended: true });
    const handover = await this.requireHandoverInMerchant(
      merchantId,
      handoverId,
    );
    const driver =
      actor.role === "driver"
        ? await this.repo.getDriverByUserId(actor.id)
        : null;
    if (!driver || driver.id !== handover.driverId) {
      throw new ForbiddenError(
        "Only the driver who handed over the cash can acknowledge or dispute it",
      );
    }
    return { actor, handover };
  }

  /**
   * Driver acknowledges a recorded handover (G-04). Acknowledging
   * a disputed handover withdraws the dispute; the dispute reason
   * stays on record. Acknowledging twice is rejected.
   */
  async acknowledgeCodHandover(
    actorId: string,
    merchantId: string,
    handoverId: string,
  ): Promise<CodHandover> {
    const { actor, handover } = await this.requireOwnHandover(
      actorId,
      merchantId,
      handoverId,
    );
    if (handoverAckStatus(handover) === "acknowledged") {
      throw new ValidationError("Handover was already acknowledged");
    }
    const at = this.now();
    const updated: CodHandover = {
      ...handover,
      ackStatus: "acknowledged",
      acknowledgedAt: at,
      acknowledgedBy: actor.id,
    };
    await this.repo.updateCodHandover(updated);
    await this.recordAudit({
      merchantId,
      actorId: actor.id,
      action: "handover_acknowledged",
      orderId: null,
      driverId: handover.driverId,
      amountMinor: handover.amountMinor,
      note: handover.id,
      at,
    });
    await this.enqueueWebhookEvent(
      merchantId, "cod.handover_acknowledged",
      this.webhookHandoverData(updated), at,
    );
    return updated;
  }

  /**
   * Driver disputes a recorded handover with a required reason
   * (G-04). Allowed from pending or acknowledged (a mistake may
   * surface later); disputing an already-disputed handover is
   * rejected. The amount itself never changes — correction, if
   * the driver is right, is a cash adjustment (G-01).
   */
  async disputeCodHandover(
    actorId: string,
    merchantId: string,
    handoverId: string,
    input: { reason: string },
  ): Promise<CodHandover> {
    const { actor, handover } = await this.requireOwnHandover(
      actorId,
      merchantId,
      handoverId,
    );
    if (handoverAckStatus(handover) === "disputed") {
      throw new ValidationError("Handover is already disputed");
    }
    const reason = requireText(input.reason, "reason", LIMITS.reason);
    const at = this.now();
    const updated: CodHandover = {
      ...handover,
      ackStatus: "disputed",
      disputeReason: reason,
      disputedAt: at,
      disputeResolutionNote: null,
      disputeResolvedAt: null,
      disputeResolvedBy: null,
    };
    await this.repo.updateCodHandover(updated);
    await this.recordAudit({
      merchantId,
      actorId: actor.id,
      action: "handover_disputed",
      orderId: null,
      driverId: handover.driverId,
      amountMinor: handover.amountMinor,
      note: reason,
      at,
    });
    await this.enqueueWebhookEvent(
      merchantId, "cod.handover_disputed",
      this.webhookHandoverData(updated), at,
    );
    return updated;
  }

  /**
   * Manager resolves a handover dispute with a required resolution
   * note (G-04); the handover becomes acknowledged and the dispute
   * history stays visible. Any cash correction is recorded
   * separately as a cash adjustment referencing the handover.
   */
  async resolveCodHandoverDispute(
    actorId: string,
    merchantId: string,
    handoverId: string,
    input: { resolutionNote: string },
  ): Promise<CodHandover> {
    const actor = await this.requireMerchantManager(actorId, merchantId, { allowSuspended: true });
    const handover = await this.requireHandoverInMerchant(
      merchantId,
      handoverId,
    );
    if (handoverAckStatus(handover) !== "disputed") {
      throw new ValidationError("Handover is not disputed");
    }
    const resolutionNote = requireText(
      input.resolutionNote,
      "resolutionNote",
      LIMITS.note,
    );
    const at = this.now();
    const updated: CodHandover = {
      ...handover,
      ackStatus: "acknowledged",
      acknowledgedAt: handover.acknowledgedAt ?? at,
      disputeResolutionNote: resolutionNote,
      disputeResolvedAt: at,
      disputeResolvedBy: actor.id,
    };
    await this.repo.updateCodHandover(updated);
    await this.recordAudit({
      merchantId,
      actorId: actor.id,
      action: "handover_dispute_resolved",
      orderId: null,
      driverId: handover.driverId,
      amountMinor: handover.amountMinor,
      note: resolutionNote,
      at,
    });
    await this.enqueueWebhookEvent(
      merchantId, "cod.handover_dispute_resolved",
      this.webhookHandoverData(updated), at,
    );
    return updated;
  }

  // ---- cash adjustments (Wave 1, G-01) --------------------------------

  /**
   * Records an append-only cash adjustment (G-01). Manager only;
   * recording is the approval. amountMinor is a positive magnitude
   * for discrepancy_shortage / discrepancy_overage / reversal, and
   * a signed non-zero amount for correction. The stored amount is
   * the signed effect on driver outstanding (see CashAdjustment).
   * A shortage/correction can never drive outstanding negative; a
   * reversal requires handoverId and can never exceed the
   * not-yet-reversed remainder of that handover (no double-reverse).
   */
  async recordCashAdjustment(
    actorId: string,
    merchantId: string,
    driverId: string,
    input: {
      kind: CashAdjustmentKind;
      amountMinor: number;
      reason: string;
      note?: string | null;
      handoverId?: string | null;
      collectionId?: string | null;
      /** Wave 8: caller-supplied money source key (idempotency). */
      sourceKey?: string;
    },
  ): Promise<CashAdjustment> {
    const actor = await this.requireMerchantManager(actorId, merchantId, { allowSuspended: true });
    const driver = await this.requireDriverInMerchant(merchantId, driverId);
    await this.assertFinancialPeriodOpen(merchantId, this.now());
    return this.recordCashAdjustmentInternal(actor, merchantId, driver, input);
  }

  private async recordCashAdjustmentInternal(
    actor: User,
    merchantId: string,
    driver: Driver,
    input: {
      kind: CashAdjustmentKind;
      amountMinor: number;
      reason: string;
      note?: string | null;
      handoverId?: string | null;
      collectionId?: string | null;
      /** Wave 8: caller-supplied money source key (idempotency). */
      sourceKey?: string;
    },
  ): Promise<CashAdjustment> {
    const kinds: readonly CashAdjustmentKind[] = [
      "discrepancy_shortage",
      "discrepancy_overage",
      "reversal",
      "correction",
    ];
    if (!kinds.includes(input.kind)) {
      throw new ValidationError(
        `Unknown cash adjustment kind: ${String(input.kind)}`,
      );
    }
    const reason = requireText(input.reason, "reason", LIMITS.reason);
    const note = optionalText(input.note, "note", LIMITS.note);
    if (
      !Number.isInteger(input.amountMinor) ||
      input.amountMinor === 0 ||
      Math.abs(input.amountMinor) > LIMITS.codAmountMinor
    ) {
      throw new ValidationError(
        `amountMinor must be a non-zero integer with magnitude no greater than ${LIMITS.codAmountMinor} (minor units)`,
      );
    }
    if (input.kind !== "correction" && input.amountMinor < 0) {
      throw new ValidationError(
        `amountMinor must be a positive magnitude for ${input.kind}`,
      );
    }
    const magnitudeMinor = Math.abs(input.amountMinor);
    const signedMinor =
      input.kind === "discrepancy_shortage"
        ? -magnitudeMinor
        : input.kind === "correction"
          ? input.amountMinor
          : magnitudeMinor;

    let handoverId: string | null = null;
    if (input.handoverId != null) {
      const handover = await this.requireHandoverInMerchant(
        merchantId,
        input.handoverId,
      );
      if (handover.driverId !== driver.id) {
        throw new ValidationError(
          "Referenced handover belongs to a different driver",
        );
      }
      handoverId = handover.id;
      if (input.kind === "reversal") {
        const prior = (
          await this.repo.listCashAdjustmentsByDriver(merchantId, driver.id)
        )
          .filter(
            (adjustment) =>
              adjustment.kind === "reversal" &&
              adjustment.handoverId === handover.id,
          )
          .reduce((sum, adjustment) => sum + adjustment.magnitudeMinor, 0);
        if (prior + magnitudeMinor > handover.amountMinor) {
          throw new ValidationError(
            `Reversal of ${magnitudeMinor} exceeds the unreversed ` +
              `remainder of handover ${handover.id} ` +
              `(${handover.amountMinor - prior} minor units)`,
          );
        }
      }
    } else if (input.kind === "reversal") {
      throw new ValidationError("A reversal must reference a handoverId");
    }

    let collectionId: string | null = null;
    if (input.collectionId != null) {
      const collections =
        await this.repo.listCodCollectionsByMerchant(merchantId);
      const collection = collections.find(
        (candidate) => candidate.id === input.collectionId,
      );
      if (!collection) {
        throw new NotFoundError(
          `COD collection ${input.collectionId} not found`,
        );
      }
      if (collection.driverId !== driver.id) {
        throw new ValidationError(
          "Referenced collection belongs to a different driver",
        );
      }
      collectionId = collection.id;
    }

    if (signedMinor < 0) {
      const summary = await this.driverCodSummary(
        actor.id,
        merchantId,
        driver.id,
      );
      if (summary.outstandingMinor + signedMinor < 0) {
        throw new ValidationError(
          `Adjustment of ${signedMinor} would drive the driver's ` +
            `outstanding cash negative (currently ${summary.outstandingMinor})`,
        );
      }
    }

    const at = this.now();
    const adjustment: CashAdjustment = {
      id: this.idGen(),
      merchantId,
      driverId: driver.id,
      kind: input.kind,
      amountMinor: signedMinor,
      magnitudeMinor,
      reason,
      note,
      handoverId,
      collectionId,
      recordedBy: actor.id,
      status: "approved",
      at,
    };
    adjustment.sourceKey = this.requireMoneySourceKey(
      input.sourceKey,
      "cash_adjustment",
      adjustment.id,
    );
    await this.repo.insertCashAdjustment(adjustment);
    await this.recordAudit({
      merchantId,
      actorId: actor.id,
      action: "cash_adjustment_recorded",
      orderId: null,
      driverId: driver.id,
      amountMinor: signedMinor,
      note: `${input.kind}: ${reason}`,
      at,
    });
    await this.enqueueWebhookEvent(
      merchantId,
      "cash_adjustment.recorded",
      {
        cashAdjustment: {
          id: adjustment.id,
          driverId: adjustment.driverId,
          kind: adjustment.kind,
          amountMinor: adjustment.amountMinor,
          magnitudeMinor: adjustment.magnitudeMinor,
          handoverId: adjustment.handoverId,
          collectionId: adjustment.collectionId,
          status: adjustment.status,
          at: adjustment.at,
        },
      },
      at,
    );
    return adjustment;
  }

  /**
   * Reverses (part of) a recorded handover via a reversal cash
   * adjustment (G-01). Omitting amountMinor reverses the full
   * unreversed remainder. The original handover is never edited.
   */
  async reverseCodHandover(
    actorId: string,
    merchantId: string,
    handoverId: string,
    input: {
      amountMinor?: number;
      reason: string;
      note?: string | null;
      sourceKey?: string;
    },
  ): Promise<CashAdjustment> {
    const actor = await this.requireMerchantManager(actorId, merchantId, { allowSuspended: true });
    const handover = await this.requireHandoverInMerchant(
      merchantId,
      handoverId,
    );
    const driver = await this.requireDriverInMerchant(
      merchantId,
      handover.driverId,
    );
    let amountMinor = input.amountMinor;
    if (amountMinor === undefined) {
      const prior = (
        await this.repo.listCashAdjustmentsByDriver(merchantId, driver.id)
      )
        .filter(
          (adjustment) =>
            adjustment.kind === "reversal" &&
            adjustment.handoverId === handover.id,
        )
        .reduce((sum, adjustment) => sum + adjustment.magnitudeMinor, 0);
      amountMinor = handover.amountMinor - prior;
      if (amountMinor <= 0) {
        throw new ValidationError(
          "Handover was already fully reversed",
        );
      }
    }
    return this.recordCashAdjustmentInternal(actor, merchantId, driver, {
      kind: "reversal",
      amountMinor,
      reason: input.reason,
      note: input.note,
      handoverId: handover.id,
      sourceKey: input.sourceKey,
    });
  }

  /** Cash adjustments; manager sees all, a driver only their own. */
  async listCashAdjustments(
    actorId: string,
    merchantId: string,
    driverId?: string,
  ): Promise<CashAdjustment[]> {
    const actor = await this.requireMerchantMember(actorId, merchantId, { allowSuspended: true });
    if (actor.role === "driver") {
      const driver = await this.repo.getDriverByUserId(actor.id);
      if (!driver || (driverId !== undefined && driverId !== driver.id)) {
        throw new ForbiddenError(
          "Drivers can only read their own cash adjustments",
        );
      }
      return this.repo.listCashAdjustmentsByDriver(merchantId, driver.id);
    }
    if (actor.role !== "merchant_manager") {
      throw new ForbiddenError(
        "Only a merchant manager can read cash adjustments",
      );
    }
    if (driverId !== undefined) {
      await this.requireDriverInMerchant(merchantId, driverId);
      return this.repo.listCashAdjustmentsByDriver(merchantId, driverId);
    }
    return this.repo.listCashAdjustmentsByMerchant(merchantId);
  }

  // ---- customer debt (Wave 1, G-03) -----------------------------------

  /** Debt position per partial collection of the merchant. */
  private async customerDebtsInternal(
    merchantId: string,
  ): Promise<CustomerDebt[]> {
    const collections =
      await this.repo.listCodCollectionsByMerchant(merchantId);
    const debtCollections =
      await this.repo.listDebtCollectionsByMerchant(merchantId);
    const writeOffs = await this.repo.listDebtWriteOffsByMerchant(merchantId);
    const orders = await this.repo.listOrdersByMerchant(merchantId);
    const orderById = new Map(orders.map((order) => [order.id, order]));
    return collections
      .filter((collection) => collection.outstandingMinor > 0)
      .map((collection) => {
        const collected = debtCollections
          .filter((entry) => entry.collectionId === collection.id)
          .reduce((sum, entry) => sum + entry.amountMinor, 0);
        const writtenOff = writeOffs
          .filter((entry) => entry.collectionId === collection.id)
          .reduce((sum, entry) => sum + entry.amountMinor, 0);
        const order = orderById.get(collection.orderId);
        return {
          orderId: collection.orderId,
          customerName: order?.customerName ?? "",
          customerPhone: order?.customerPhone ?? "",
          driverId: collection.driverId,
          collectionId: collection.id,
          expectedMinor: collection.expectedMinor,
          collectedAtDeliveryMinor: collection.collectedMinor,
          originalDebtMinor: collection.outstandingMinor,
          debtCollectedMinor: collected,
          writtenOffMinor: writtenOff,
          outstandingMinor:
            collection.outstandingMinor - collected - writtenOff,
          at: collection.at,
        };
      });
  }

  /**
   * Customer debts of the merchant (G-03). Manager/staff see all;
   * a driver sees only debts from their own deliveries.
   * onlyOutstanding (default true) hides settled/written-off debts.
   */
  async listCustomerDebts(
    actorId: string,
    merchantId: string,
    options: { onlyOutstanding?: boolean } = {},
  ): Promise<CustomerDebt[]> {
    const actor = await this.requireMerchantMember(actorId, merchantId, { allowSuspended: true });
    let debts = await this.customerDebtsInternal(merchantId);
    if (actor.role === "driver") {
      const driver = await this.repo.getDriverByUserId(actor.id);
      debts = debts.filter((debt) => debt.driverId === driver?.id);
    }
    if (options.onlyOutstanding !== false) {
      debts = debts.filter((debt) => debt.outstandingMinor > 0);
    }
    return debts;
  }

  /** One order's debt position, or null when it never had a debt. */
  async getCustomerDebt(
    actorId: string,
    merchantId: string,
    orderId: string,
  ): Promise<CustomerDebt | null> {
    const actor = await this.requireMerchantMember(actorId, merchantId, { allowSuspended: true });
    const order = await this.requireOrderInMerchant(merchantId, orderId);
    await this.requireOrderVisibility(actor, order);
    const debts = await this.customerDebtsInternal(merchantId);
    return debts.find((debt) => debt.orderId === orderId) ?? null;
  }

  private async requireOutstandingDebt(
    merchantId: string,
    orderId: string,
    amountMinor: number,
  ): Promise<CustomerDebt> {
    if (
      !Number.isInteger(amountMinor) ||
      amountMinor <= 0 ||
      amountMinor > LIMITS.codAmountMinor
    ) {
      throw new ValidationError(
        `amountMinor must be a positive integer no greater than ${LIMITS.codAmountMinor} (minor units)`,
      );
    }
    const debts = await this.customerDebtsInternal(merchantId);
    const debt = debts.find(
      (candidate) =>
        candidate.orderId === orderId && candidate.outstandingMinor > 0,
    );
    if (!debt) {
      throw new ValidationError(
        "Order has no outstanding customer debt",
      );
    }
    if (amountMinor > debt.outstandingMinor) {
      throw new ValidationError(
        `Amount ${amountMinor} exceeds the outstanding customer debt ` +
          `of ${debt.outstandingMinor} minor units`,
      );
    }
    return debt;
  }

  /**
   * Records later collection of a partial-COD customer debt (G-03).
   * A manager records both routes: collectedBy "driver" (driverId
   * defaults to the delivering driver; must be active) puts the
   * cash in that driver's hands, collectedBy "manager" settles
   * directly to the merchant. Over-collection is rejected.
   */
  async recordDebtCollection(
    actorId: string,
    merchantId: string,
    orderId: string,
    input: {
      amountMinor: number;
      collectedBy: "driver" | "manager";
      driverId?: string | null;
      note?: string | null;
      /** Wave 8: caller-supplied money source key (idempotency). */
      sourceKey?: string;
    },
  ): Promise<DebtCollection> {
    const actor = await this.requireMerchantManager(actorId, merchantId, { allowSuspended: true });
    await this.assertFinancialPeriodOpen(merchantId, this.now());
    await this.requireOrderInMerchant(merchantId, orderId);
    if (input.collectedBy !== "driver" && input.collectedBy !== "manager") {
      throw new ValidationError(
        `collectedBy must be "driver" or "manager"`,
      );
    }
    const debt = await this.requireOutstandingDebt(
      merchantId,
      orderId,
      input.amountMinor,
    );
    let driverId: string | null = null;
    if (input.collectedBy === "driver") {
      const driver = await this.requireDriverInMerchant(
        merchantId,
        input.driverId ?? debt.driverId,
      );
      if (!driver.active) {
        throw new ValidationError("Driver is not active");
      }
      const driverUser = await this.repo.getUser(driver.userId);
      if (!driverUser || !userActive(driverUser)) {
        throw new ValidationError("Driver login is disabled");
      }
      driverId = driver.id;
    } else if (input.driverId != null) {
      throw new ValidationError(
        "driverId only applies when collectedBy is \"driver\"",
      );
    }
    const at = this.now();
    const collection: DebtCollection = {
      id: this.idGen(),
      merchantId,
      orderId,
      collectionId: debt.collectionId,
      collectedBy: input.collectedBy,
      driverId,
      recordedBy: actor.id,
      amountMinor: input.amountMinor,
      note: optionalText(input.note, "note", LIMITS.note),
      at,
    };
    collection.sourceKey = this.requireMoneySourceKey(
      input.sourceKey,
      "debt_collection",
      collection.id,
    );
    await this.repo.insertDebtCollection(collection);
    await this.recordAudit({
      merchantId,
      actorId: actor.id,
      action: "debt_collected",
      orderId,
      driverId: driverId ?? debt.driverId,
      amountMinor: input.amountMinor,
      note:
        input.collectedBy === "driver"
          ? "Customer debt collected by driver"
          : "Customer debt paid directly to merchant",
      at,
    });
    await this.enqueueWebhookEvent(
      merchantId,
      "debt.collected",
      {
        debtCollection: {
          id: collection.id,
          orderId: collection.orderId,
          collectionId: collection.collectionId,
          collectedBy: collection.collectedBy,
          driverId: collection.driverId,
          amountMinor: collection.amountMinor,
          outstandingMinor: debt.outstandingMinor - collection.amountMinor,
          at: collection.at,
        },
      },
      at,
    );
    return collection;
  }

  /**
   * Writes off (part of) a customer debt with a required reason
   * (G-03). Manager only; append-only; never beyond the debt.
   */
  async writeOffCustomerDebt(
    actorId: string,
    merchantId: string,
    orderId: string,
    input: { amountMinor: number; reason: string; sourceKey?: string },
  ): Promise<DebtWriteOff> {
    const actor = await this.requireMerchantManager(actorId, merchantId);
    await this.assertFinancialPeriodOpen(merchantId, this.now());
    await this.requireOrderInMerchant(merchantId, orderId);
    const reason = requireText(input.reason, "reason", LIMITS.reason);
    const debt = await this.requireOutstandingDebt(
      merchantId,
      orderId,
      input.amountMinor,
    );
    const at = this.now();
    const writeOff: DebtWriteOff = {
      id: this.idGen(),
      merchantId,
      orderId,
      collectionId: debt.collectionId,
      amountMinor: input.amountMinor,
      reason,
      recordedBy: actor.id,
      at,
    };
    writeOff.sourceKey = this.requireMoneySourceKey(
      input.sourceKey,
      "debt_write_off",
      writeOff.id,
    );
    await this.repo.insertDebtWriteOff(writeOff);
    await this.recordAudit({
      merchantId,
      actorId: actor.id,
      action: "debt_written_off",
      orderId,
      driverId: debt.driverId,
      amountMinor: input.amountMinor,
      note: reason,
      at,
    });
    await this.enqueueWebhookEvent(
      merchantId,
      "debt.written_off",
      {
        debtWriteOff: {
          id: writeOff.id,
          orderId: writeOff.orderId,
          collectionId: writeOff.collectionId,
          amountMinor: writeOff.amountMinor,
          outstandingMinor: debt.outstandingMinor - writeOff.amountMinor,
          at: writeOff.at,
        },
      },
      at,
    );
    return writeOff;
  }

  /**
   * Marks an order returned with an explicit reason and condition
   * note, creating its pending return record. The assigned driver or
   * the merchant manager may report a return.
   */
  async markOrderReturned(
    actorId: string,
    merchantId: string,
    orderId: string,
    input: {
      /** Legacy free-text reason; still accepted (see G-10 shim). */
      reason?: string;
      /** Canonical reason code (G-10); preferred for new callers. */
      reasonCode?: OrderReasonCode;
      note?: string | null;
      conditionNote?: string | null;
    },
  ): Promise<OrderReturn> {
    const actor = await this.requireMerchantMember(actorId, merchantId, { allowSuspended: true });
    const order = await this.requireOrderInMerchant(merchantId, orderId);
    // Structured callers (reasonCode/note given, or no legacy
    // reason) must supply a valid code; a legacy free-text reason
    // alone records code "other" with the text preserved.
    const structured =
      input.reasonCode !== undefined ||
      input.note !== undefined ||
      input.reason === undefined;
    const { reasonCode, note } = this.resolveOutcomeReason(
      "returned",
      structured
        ? { reasonCode: input.reasonCode, note: input.note ?? input.reason }
        : requireText(input.reason, "reason", LIMITS.reason),
    );
    const reason = note ?? reasonCode ?? "unspecified";
    assertTransition(order.status, "returned");
    await this.requireStatusActor(actor, order, "returned");
    const from = order.status;
    const at = this.now();
    order.status = "returned";
    order.updatedAt = at;
    await this.repo.updateOrder(order);
    await this.recordEvent(
      order,
      from,
      "returned",
      actor.id,
      note,
      at,
      {},
      reasonCode,
    );
    const orderReturn = await this.createReturnRecord(
      order,
      actor.id,
      reason,
      optionalText(input.conditionNote, "conditionNote", LIMITS.conditionNote),
      at,
      reasonCode,
    );
    await this.recordDriverEarning(order, "return", 0, at);
    return orderReturn;
  }

  /** Returns of the merchant; pendingOnly lists unconfirmed receipts. */
  async listReturns(
    actorId: string,
    merchantId: string,
    options: { pendingOnly?: boolean } = {},
  ): Promise<OrderReturn[]> {
    const actor = await this.requireMerchantMember(actorId, merchantId, { allowSuspended: true });
    const returns = await this.repo.listOrderReturnsByMerchant(merchantId);
    let visible = returns;
    if (actor.role === "driver") {
      const driver = await this.repo.getDriverByUserId(actor.id);
      visible = returns.filter(
        (orderReturn) => orderReturn.driverId === driver?.id,
      );
    }
    return options.pendingOnly
      ? visible.filter((orderReturn) => orderReturn.status === "pending")
      : visible;
  }

  async listPendingReturns(
    actorId: string,
    merchantId: string,
  ): Promise<OrderReturn[]> {
    return this.listReturns(actorId, merchantId, { pendingOnly: true });
  }

  /**
   * Manager confirms the returned goods were physically received back.
   * Confirming twice is rejected; the confirmation is audit-logged.
   */
  async confirmReturnReceipt(
    actorId: string,
    merchantId: string,
    returnId: string,
    input: {
      conditionNote?: string | null;
      /** Wave 2 disposition of the returned goods. */
      disposition?: ReturnDisposition;
      dispositionNote?: string | null;
    } = {},
  ): Promise<OrderReturn> {
    const actor = await this.requireMerchantMember(actorId, merchantId, { allowSuspended: true });
    if (actor.role !== "merchant_manager") {
      throw new ForbiddenError(
        "Only a merchant manager can confirm return receipt",
      );
    }
    const orderReturn = await this.repo.getOrderReturn(returnId);
    if (!orderReturn) {
      throw new NotFoundError(`Return ${returnId} not found`);
    }
    if (orderReturn.merchantId !== merchantId) {
      throw new TenantIsolationError(
        "Return belongs to a different merchant",
      );
    }
    if (orderReturn.status !== "pending") {
      throw new ValidationError("Return receipt was already confirmed");
    }
    if (
      orderReturn.kind === "pickup_return" &&
      orderReturn.pickupStatus !== "picked_up"
    ) {
      throw new ValidationError(
        `Return pickup is ${orderReturn.pickupStatus}; the driver must collect it before receipt confirmation`,
      );
    }
    if (
      input.disposition !== undefined &&
      !RETURN_DISPOSITIONS.includes(input.disposition)
    ) {
      throw new ValidationError(
        `disposition must be one of: ${RETURN_DISPOSITIONS.join(", ")}`,
      );
    }
    const at = this.now();
    // Preserve the originally reported condition (G-28): legacy
    // records get it backfilled from conditionNote before the
    // receipt note replaces conditionNote (legacy read behaviour).
    if (orderReturn.originalConditionNote === undefined) {
      orderReturn.originalConditionNote = orderReturn.conditionNote;
    }
    const beforeSummary =
      `status=pending condition=${orderReturn.originalConditionNote ?? ""}`;
    orderReturn.status = "confirmed";
    if (orderReturn.kind === "pickup_return") {
      orderReturn.pickupStatus = "received";
    }
    orderReturn.receivedBackAt = at;
    orderReturn.confirmedBy = actor.id;
    const cleanConditionNote = optionalText(
      input.conditionNote,
      "conditionNote",
      LIMITS.conditionNote,
    );
    orderReturn.confirmationConditionNote = cleanConditionNote;
    if (cleanConditionNote !== null) {
      orderReturn.conditionNote = cleanConditionNote;
    }
    orderReturn.disposition = input.disposition ?? null;
    orderReturn.dispositionNote = optionalText(
      input.dispositionNote,
      "dispositionNote",
      LIMITS.conditionNote,
    );
    await this.repo.updateOrderReturn(orderReturn);
    await this.recordAudit({
      merchantId,
      actorId: actor.id,
      action: "return_confirmed",
      orderId: orderReturn.orderId,
      driverId: orderReturn.driverId,
      amountMinor: null,
      note: orderReturn.conditionNote,
      beforeSummary,
      afterSummary:
        `status=confirmed disposition=${orderReturn.disposition ?? "unspecified"}`,
      at,
    });
    await this.enqueueWebhookEvent(
      merchantId, "return.confirmed", this.webhookReturnData(orderReturn), at,
    );
    return orderReturn;
  }

  /** Append-only audit log of money movements; manager only. */
  async listAuditLog(
    actorId: string,
    merchantId: string,
  ): Promise<AuditEntry[]> {
    const actor = await this.requireMerchantMember(actorId, merchantId, { allowSuspended: true });
    if (actor.role !== "merchant_manager") {
      throw new ForbiddenError("Only a merchant manager can read the audit log");
    }
    return this.repo.listAuditEntriesByMerchant(merchantId);
  }

  // ---- Wave 8: offline sync conflicts (pattern 12) -------------------

  /**
   * Records a conflict row + audit entry atomically. Idempotent on
   * (merchant, actor, clientActionId): replaying the same queued
   * offline action returns the existing conflict instead of
   * flooding the merchant with duplicates.
   */
  private async recordSyncConflictInternal(input: {
    merchantId: string;
    actor: User;
    order: Order | null;
    driverId?: string | null;
    action: SyncConflictAction;
    attemptedStatus: OrderStatus | null;
    expectedStatus: OrderStatus | null;
    clientActionId: string | null;
    clientActionAt: string | null;
    detail: string;
  }): Promise<SyncConflict> {
    const clientActionId = optionalText(
      input.clientActionId,
      "clientActionId",
      128,
    );
    const clientActionAt = optionalTimestamp(
      input.clientActionAt,
      "clientActionAt",
    );
    if (clientActionId !== null) {
      const existing = (
        await this.repo.listSyncConflictsByMerchant(input.merchantId)
      ).find(
        (candidate) =>
          candidate.actorId === input.actor.id &&
          candidate.clientActionId === clientActionId,
      );
      if (existing) return existing;
    }
    const driverId =
      input.driverId ??
      (input.actor.role === "driver"
        ? ((await this.repo.getDriverByUserId(input.actor.id))?.id ?? null)
        : (input.order?.driverId ?? null));
    const at = this.now();
    const conflict: SyncConflict = {
      id: this.idGen(),
      merchantId: input.merchantId,
      driverId,
      actorId: input.actor.id,
      orderId: input.order?.id ?? null,
      action: input.action,
      attemptedStatus: input.attemptedStatus,
      expectedStatus: input.expectedStatus,
      serverStatus: input.order?.status ?? null,
      clientActionId,
      clientActionAt,
      detail: requireText(input.detail, "detail", LIMITS.reason),
      status: "open",
      resolution: null,
      resolutionNote: null,
      resolvedBy: null,
      resolvedAt: null,
      createdAt: at,
      updatedAt: at,
    };
    await this.repo.transaction(async () => {
      await this.repo.insertSyncConflict(conflict);
      await this.recordAudit({
        merchantId: input.merchantId,
        actorId: input.actor.id,
        action: "sync_conflict_recorded",
        orderId: conflict.orderId,
        driverId: conflict.driverId,
        amountMinor: null,
        note: conflict.detail,
        at,
      });
    });
    return conflict;
  }

  /**
   * Explicit conflict report for conflicts detected outside the
   * domain transitions (e.g. the API idempotency layer seeing a
   * replayed key with a different request). The reporting actor
   * must belong to the merchant; a driver can only report their
   * own actions/orders.
   */
  async recordSyncConflict(
    actorId: string,
    merchantId: string,
    input: {
      orderId?: string | null;
      action?: SyncConflictAction;
      attemptedStatus?: OrderStatus | null;
      expectedStatus?: OrderStatus | null;
      clientActionId?: string | null;
      clientActionAt?: string | null;
      detail: string;
    },
  ): Promise<SyncConflict> {
    const actor = await this.requireMerchantMember(actorId, merchantId, { allowSuspended: true });
    const action = input.action ?? "offline_action";
    if (
      action !== "advance_status" &&
      action !== "deliver_order" &&
      action !== "offline_action"
    ) {
      throw new ValidationError(`Unknown sync conflict action: ${String(action)}`);
    }
    for (const [field, value] of [
      ["attemptedStatus", input.attemptedStatus],
      ["expectedStatus", input.expectedStatus],
    ] as const) {
      if (value != null && !ORDER_STATUSES.includes(value)) {
        throw new ValidationError(`Unknown ${field}: ${String(value)}`);
      }
    }
    let order: Order | null = null;
    if (input.orderId != null) {
      order = await this.requireOrderInMerchant(merchantId, input.orderId);
      await this.requireOrderVisibility(actor, order);
    }
    return this.recordSyncConflictInternal({
      merchantId,
      actor,
      order,
      action,
      attemptedStatus: input.attemptedStatus ?? null,
      expectedStatus: input.expectedStatus ?? null,
      clientActionId: input.clientActionId ?? null,
      clientActionAt: input.clientActionAt ?? null,
      detail: input.detail,
    });
  }

  /** Merchant-visible conflict queue (manager or platform admin). */
  async listSyncConflicts(
    actorId: string,
    merchantId: string,
    options: { status?: SyncConflict["status"] } = {},
  ): Promise<SyncConflict[]> {
    await this.requireManagerOrPlatformAdmin(actorId, merchantId, { allowSuspended: true });
    if (
      options.status !== undefined &&
      options.status !== "open" &&
      options.status !== "resolved"
    ) {
      throw new ValidationError('status must be "open" or "resolved"');
    }
    const conflicts =
      await this.repo.listSyncConflictsByMerchant(merchantId);
    return conflicts
      .filter(
        (conflict) =>
          options.status === undefined ||
          conflict.status === options.status,
      )
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  }

  /**
   * Human resolution of a sync conflict (manager or platform
   * admin), audited. Resolutions:
   * - accept_server: server state stands; the offline action is
   *   abandoned (cash/proof in it must be handled out of band if
   *   the driver physically collected — the note should say how).
   * - retry_action: guidance for the driver to redo the action
   *   against current server state; nothing is replayed here.
   * - dismiss: not a real conflict; a note is required.
   */
  async resolveSyncConflict(
    actorId: string,
    merchantId: string,
    conflictId: string,
    input: { resolution: SyncConflictResolution; note?: string | null },
  ): Promise<SyncConflict> {
    const actor = await this.requireManagerOrPlatformAdmin(
      actorId,
      merchantId, { allowSuspended: true },
    );
    const resolutions: readonly SyncConflictResolution[] = [
      "accept_server",
      "retry_action",
      "dismiss",
    ];
    if (!resolutions.includes(input.resolution)) {
      throw new ValidationError(
        `resolution must be one of ${resolutions.join(", ")}`,
      );
    }
    const note = optionalText(input.note, "note", LIMITS.note);
    if (input.resolution === "dismiss" && note === null) {
      throw new ValidationError("Dismissing a sync conflict requires a note");
    }
    const conflict = await this.repo.getSyncConflict(conflictId);
    if (!conflict) {
      throw new NotFoundError(`Sync conflict ${conflictId} not found`);
    }
    if (conflict.merchantId !== merchantId) {
      throw new TenantIsolationError(
        "Sync conflict belongs to a different merchant",
      );
    }
    if (conflict.status === "resolved") {
      throw new ValidationError("Sync conflict is already resolved");
    }
    const at = this.now();
    const updated: SyncConflict = {
      ...conflict,
      status: "resolved",
      resolution: input.resolution,
      resolutionNote: note,
      resolvedBy: actor.id,
      resolvedAt: at,
      updatedAt: at,
    };
    await this.repo.updateSyncConflict(updated);
    await this.recordAudit({
      merchantId,
      actorId: actor.id,
      action: "sync_conflict_resolved",
      orderId: conflict.orderId,
      driverId: conflict.driverId,
      amountMinor: null,
      note: `${input.resolution}${note ? `: ${note}` : ""}`,
      at,
    });
    return updated;
  }

  /**
   * Verifies the platform-wide audit hash chain (G-22). With a
   * merchantId, that merchant's manager (or the admin) may verify;
   * without one, admin only. Legacy unhashed entries are tolerated
   * and counted, never silently treated as verified.
   */
  async verifyAuditChain(
    actorId: string,
    merchantId?: string,
  ): Promise<AuditChainVerification> {
    if (merchantId !== undefined) {
      await this.requireManagerOrPlatformAdmin(actorId, merchantId, { allowSuspended: true });
    } else {
      await this.requirePlatformAdmin(actorId);
    }
    return this.verifyAuditEntries(await this.repo.listAuditEntries());
  }

  /**
   * Verifies one merchant's order-event hash chain (Wave 12).
   * Manager of that merchant or platform admin. Legacy unhashed
   * events are tolerated and counted; the first hashed event must
   * anchor to the legacy digest, exactly like the audit chain.
   */
  async verifyOrderEventChain(
    actorId: string,
    merchantId: string,
  ): Promise<OrderEventChainVerification> {
    await this.requireManagerOrPlatformAdmin(actorId, merchantId, { allowSuspended: true });
    const events = await this.repo.listOrderEventsByMerchant(merchantId);
    let expectedPrev: string | null = null;
    let hashed = 0;
    let legacy = 0;
    let brokenEntryId: string | null = null;
    for (const event of events) {
      if (!event.hash) {
        legacy += 1;
        expectedPrev = `legacy:${orderEventDigest(event)}`;
        continue;
      }
      hashed += 1;
      if (
        brokenEntryId === null &&
        ((event.prevHash ?? null) !== expectedPrev ||
          event.hash !== orderEventDigest(event))
      ) {
        brokenEntryId = event.id;
      }
      expectedPrev = event.hash;
    }
    const last = events[events.length - 1];
    return {
      merchantId,
      valid: brokenEntryId === null,
      totalEntries: events.length,
      hashedEntries: hashed,
      legacyEntries: legacy,
      brokenEntryId,
      headHash: last?.hash ?? null,
    };
  }

  /**
   * Exports audit entries with the chain verification result
   * (G-22). Manager exports own merchant; admin may export one
   * merchant or the whole platform log. The export itself is
   * audit-logged (after the snapshot, so it is not in itself).
   */
  async exportAuditLog(
    actorId: string,
    merchantId?: string,
  ): Promise<{
    exportedAt: string;
    merchantId: string | null;
    entries: AuditEntry[];
    verification: AuditChainVerification;
  }> {
    const actor =
      merchantId !== undefined
        ? await this.requireManagerOrPlatformAdmin(actorId, merchantId, { allowSuspended: true })
        : await this.requirePlatformAdmin(actorId);
    const all = await this.repo.listAuditEntries();
    const entries =
      merchantId === undefined
        ? all
        : all.filter((entry) => entry.merchantId === merchantId);
    const result = {
      exportedAt: this.now(),
      merchantId: merchantId ?? null,
      entries,
      verification: this.verifyAuditEntries(all),
    };
    await this.recordAudit({
      merchantId: merchantId ?? null,
      actorId: actor.id,
      action: "audit_exported",
      orderId: null,
      driverId: null,
      amountMinor: null,
      note: `${entries.length} entries`,
      at: result.exportedAt,
    });
    return result;
  }

  // ---- cursor pagination (Wave 2, G-23) -------------------------------
  // Ordered by (createdAt, id); limit clamped to [1, 100].

  async listOrdersPage(
    actorId: string,
    merchantId: string,
    options: PageOptions & {
      status?: OrderStatus;
      driverId?: string;
      zoneId?: string;
      branchId?: string;
      priority?: OrderPriority;
    } = {},
  ): Promise<Page<Order>> {
    const actor = await this.requireMerchantMember(actorId, merchantId, { allowSuspended: true });
    let orders = await this.repo.listOrdersByMerchant(merchantId);
    if (actor.role === "driver") {
      const driver = await this.repo.getDriverByUserId(actor.id);
      orders = orders.filter((order) => order.driverId === driver?.id);
    }
    if (options.status !== undefined) {
      if (!ORDER_STATUSES.includes(options.status)) {
        throw new ValidationError(
          `Unknown order status: ${String(options.status)}`,
        );
      }
      orders = orders.filter((order) => order.status === options.status);
    }
    if (options.driverId !== undefined) {
      orders = orders.filter((order) => order.driverId === options.driverId);
    }
    if (options.zoneId !== undefined) {
      orders = orders.filter((order) => (order.zoneId ?? null) === options.zoneId);
    }
    if (options.branchId !== undefined) {
      await this.requireBranchInMerchant(merchantId, options.branchId);
      orders = orders.filter(
        (order) => (order.branchId ?? null) === options.branchId,
      );
    }
    if (options.priority !== undefined) {
      orders = orders.filter(
        (order) => (order.priority ?? "normal") === options.priority,
      );
    }
    return paginateByCursor(orders, options);
  }

  async listDriversPage(
    actorId: string,
    merchantId: string,
    options: PageOptions = {},
  ): Promise<Page<Driver>> {
    const actor = await this.requireMerchantMember(actorId, merchantId, { allowSuspended: true });
    if (actor.role === "driver") {
      throw new ForbiddenError("Drivers cannot list merchant drivers");
    }
    return paginateByCursor(
      await this.repo.listDriversByMerchant(merchantId),
      options,
    );
  }

  async listZonesPage(
    actorId: string,
    merchantId: string,
    options: PageOptions = {},
  ): Promise<Page<Zone>> {
    return paginateByCursor(await this.listZones(actorId, merchantId), options);
  }

  async listReturnsPage(
    actorId: string,
    merchantId: string,
    options: PageOptions & { pendingOnly?: boolean } = {},
  ): Promise<Page<OrderReturn>> {
    const returns = await this.listReturns(actorId, merchantId, {
      pendingOnly: options.pendingOnly,
    });
    return paginateByCursor(returns, options);
  }

  async listAuditPage(
    actorId: string,
    merchantId: string,
    options: PageOptions = {},
  ): Promise<Page<AuditEntry>> {
    const entries = await this.listAuditLog(actorId, merchantId);
    return paginateByCursor(entries, options, (entry) => entry.at);
  }

  async listInvoicesPage(
    actorId: string,
    merchantId: string,
    options: PageOptions = {},
  ): Promise<Page<Invoice>> {
    const invoices = await this.listMerchantInvoices(actorId, merchantId);
    return paginateByCursor(invoices, options);
  }

  async listNotificationsPage(
    actorId: string,
    merchantId: string,
    options: PageOptions & { status?: Notification["status"] } = {},
  ): Promise<Page<Notification>> {
    const notifications = await this.listNotifications(
      actorId,
      merchantId,
      options.status,
    );
    return paginateByCursor(notifications, options);
  }

  /**
   * Daily closing report for one merchant and date (YYYY-MM-DD in the
   * merchant's timezone, G-14).
   * Manager/staff only; drivers never see merchant-wide numbers.
   */
  /** Today's calendar date in the merchant's timezone (G-14). */
  async merchantLocalToday(merchantId: string): Promise<string> {
    const merchant = await this.requireMerchant(merchantId);
    return localDateOf(this.now(), merchantTimezone(merchant));
  }

  async dailyReport(
    actorId: string,
    merchantId: string,
    date?: string,
    options: { branchId?: string } = {},
  ): Promise<DailyReport> {
    const actor = await this.requireMerchantMember(actorId, merchantId, { allowSuspended: true });
    if (actor.role !== "merchant_manager" && actor.role !== "merchant_staff") {
      throw new ForbiddenError("Only merchant manager/staff can read reports");
    }
    return this.dailyReportInternal(merchantId, date, options.branchId);
  }

  /**
   * Shared report aggregates for a [startMs, endMs) UTC window that
   * represents whole local days in the merchant's timezone (G-14).
   * Money semantics are documented on DailyReport.
   */
  private async reportAggregates(
    merchantId: string,
    startMs: number,
    endMs: number,
    branchId?: string,
  ) {
    const inWindow = (iso: string) => {
      const ms = Date.parse(iso);
      return ms >= startMs && ms < endMs;
    };
    // Wave 7: indexed report window (repository range scans + SQL
    // aggregates) instead of loading the merchant's whole history
    // and filtering in JS — the Wave 6 documented limitation.
    // Semantics identical to the old computation; equivalence with
    // the reference buildReportWindowData is tested.
    const data = await this.repo.getReportWindowData(
      merchantId,
      new Date(startMs).toISOString(),
      new Date(endMs).toISOString(),
      branchId,
    );
    const drivers = await this.repo.listDriversByMerchant(merchantId);
    const outcomeIds = (status: OrderStatus) =>
      new Set(
        data.events
          .filter((event) => event.toStatus === status && inWindow(event.at))
          .map((event) => event.orderId),
      );
    // Per-driver attribution by event actor (G-14): the driver whose
    // user performed the transition, never the current assignee.
    const driverIdByUserId = new Map(
      drivers.map((driver) => [driver.userId, driver.id]),
    );
    const actorOutcomeIds = (status: OrderStatus, driverId: string) =>
      new Set(
        data.events
          .filter(
            (event) =>
              event.toStatus === status &&
              inWindow(event.at) &&
              driverIdByUserId.get(event.actorId) === driverId,
          )
          .map((event) => event.orderId),
      );
    const moneyByDriver = new Map(
      data.perDriver.map((row) => [row.driverId, row]),
    );
    const driverMoney = (driverId: string) => {
      const row = moneyByDriver.get(driverId);
      return {
        collectedMinor: row?.collectedInMinor ?? 0,
        handedOverMinor: row?.handedOverInMinor ?? 0,
        adjustmentsMinor: row?.adjustmentsInMinor ?? 0,
        disputedHandovers: row?.disputedCount ?? 0,
        outstandingMinor: row?.outstandingThroughMinor ?? 0,
      };
    };
    return {
      orders: data.orders,
      events: data.events,
      drivers,
      inWindow,
      deliveredIds: outcomeIds("delivered"),
      failedIds: outcomeIds("failed"),
      returnedIds: outcomeIds("returned"),
      cancelledIds: outcomeIds("cancelled"),
      actorOutcomeIds,
      codCollectedMinor:
        data.collectionsInMinor + data.debtByDriverInMinor,
      codHandedOverMinor: data.handoversInMinor,
      codAdjustmentsMinor: data.adjustmentsInMinor,
      codOutstandingMinor:
        data.collectionsThroughMinor +
        data.debtByDriverThroughMinor -
        data.handoversThroughMinor +
        data.adjustmentsThroughMinor,
      debtCollectedMinor: data.debtInMinor,
      debtCollectedByDriverMinor: data.debtByDriverInMinor,
      debtCollectedDirectMinor: data.debtDirectInMinor,
      debtWrittenOffMinor: data.writeOffInMinor,
      customerDebtOutstandingMinor:
        data.collectionsOutstandingThroughMinor -
        data.debtThroughMinor -
        data.writeOffThroughMinor,
      disputedHandovers: data.disputedCount,
      disputedHandoverMinor: data.disputedMinor,
      pendingReturns: data.pendingReturns,
      driverMoney,
    };
  }

  private async dailyReportInternal(
    merchantId: string,
    dateInput?: string,
    branchId?: string,
  ): Promise<DailyReport> {
    const merchant = await this.requireMerchant(merchantId);
    if (branchId !== undefined) {
      await this.requireBranchInMerchant(merchantId, branchId);
    }
    const timezone = merchantTimezone(merchant);
    // Default: merchant-local today, never UTC today (G-14).
    const date = dateInput ?? localDateOf(this.now(), timezone);
    if (!isRealCalendarDate(date)) {
      throw new ValidationError("date must be a real YYYY-MM-DD date");
    }
    const startMs = zonedMidnightUtcMs(date, timezone);
    const endMs = zonedMidnightUtcMs(addDaysToDateString(date, 1), timezone);
    const agg = await this.reportAggregates(merchantId, startMs, endMs, branchId);
    const delivered = agg.deliveredIds.size;
    const failed = agg.failedIds.size;
    const returned = agg.returnedIds.size;
    const outcomes = delivered + failed + returned;
    return {
      merchantId,
      date,
      timezone,
      branchId: branchId ?? null,
      ordersCreated: agg.orders.filter((order) =>
        agg.inWindow(order.createdAt),
      ).length,
      delivered,
      failed,
      returned,
      cancelled: agg.cancelledIds.size,
      deliverySuccessRate: outcomes === 0 ? 0 : delivered / outcomes,
      codCollectedMinor: agg.codCollectedMinor,
      codHandedOverMinor: agg.codHandedOverMinor,
      codAdjustmentsMinor: agg.codAdjustmentsMinor,
      codOutstandingMinor: agg.codOutstandingMinor,
      debtCollectedMinor: agg.debtCollectedMinor,
      debtCollectedByDriverMinor: agg.debtCollectedByDriverMinor,
      debtCollectedDirectMinor: agg.debtCollectedDirectMinor,
      debtWrittenOffMinor: agg.debtWrittenOffMinor,
      customerDebtOutstandingMinor: agg.customerDebtOutstandingMinor,
      disputedHandovers: agg.disputedHandovers,
      disputedHandoverMinor: agg.disputedHandoverMinor,
      pendingReturns: agg.pendingReturns,
      drivers: agg.drivers.map((driver) => {
        const money = agg.driverMoney(driver.id);
        return {
          driverId: driver.id,
          driverName: driver.name,
          deliveredCount: agg.actorOutcomeIds("delivered", driver.id).size,
          collectedMinor: money.collectedMinor,
          adjustmentsMinor: money.adjustmentsMinor,
          disputedHandovers: money.disputedHandovers,
        };
      }),
    };
  }


  // ---- pilot metrics, export, import (phase E) -------------------------

  /**
   * Weekly pilot metrics for the 7 local days starting weekStart in
   * the merchant's timezone (G-14). Merchant manager or platform
   * admin only (staff/drivers excluded: this is the owner-level
   * review number set).
   */
  async weeklyReport(
    actorId: string,
    merchantId: string,
    weekStart: string,
  ): Promise<WeeklyReport> {
    await this.requireManagerOrPlatformAdmin(actorId, merchantId, { allowSuspended: true });
    if (!isRealCalendarDate(weekStart)) {
      throw new ValidationError("weekStart must be a real YYYY-MM-DD date");
    }
    const merchant = await this.requireMerchant(merchantId);
    const timezone = merchantTimezone(merchant);
    const weekEnd = addDaysToDateString(weekStart, 6);
    const startMs = zonedMidnightUtcMs(weekStart, timezone);
    const endMs = zonedMidnightUtcMs(
      addDaysToDateString(weekStart, 7),
      timezone,
    );
    const agg = await this.reportAggregates(merchantId, startMs, endMs);
    const { events, inWindow } = agg;
    const orderById = new Map(agg.orders.map((order) => [order.id, order]));
    const outcomes =
      agg.deliveredIds.size + agg.failedIds.size + agg.returnedIds.size;

    // Delivery durations for orders delivered in the window. The
    // assigned leg starts at the last assignment before delivery
    // (reassignment restarts the leg the delivering driver owned).
    const assignedMinutes: number[] = [];
    const createdMinutes: number[] = [];
    for (const orderId of agg.deliveredIds) {
      const order = orderById.get(orderId);
      const deliveredEvent = events
        .filter(
          (event) =>
            event.orderId === orderId &&
            event.toStatus === "delivered" &&
            inWindow(event.at),
        )
        .sort((a, b) => a.at.localeCompare(b.at))[0];
      if (!order || !deliveredEvent) continue;
      const deliveredMs = Date.parse(deliveredEvent.at);
      createdMinutes.push((deliveredMs - Date.parse(order.createdAt)) / 60000);
      const assignedEvent = events
        .filter(
          (event) =>
            event.orderId === orderId &&
            event.toStatus === "assigned" &&
            Date.parse(event.at) <= deliveredMs,
        )
        .sort((a, b) => b.at.localeCompare(a.at))[0];
      if (assignedEvent) {
        assignedMinutes.push(
          (deliveredMs - Date.parse(assignedEvent.at)) / 60000,
        );
      }
    }

    // Failure reasons: last failed event per failed order in window;
    // note wins, then canonical code, then "unspecified" (legacy).
    const reasonCounts = new Map<string, number>();
    for (const orderId of agg.failedIds) {
      const lastFailed = events
        .filter(
          (event) =>
            event.orderId === orderId &&
            event.toStatus === "failed" &&
            inWindow(event.at),
        )
        .sort((a, b) => b.at.localeCompare(a.at))[0];
      const reason =
        lastFailed?.note?.trim() || lastFailed?.reasonCode || "unspecified";
      reasonCounts.set(reason, (reasonCounts.get(reason) ?? 0) + 1);
    }
    const failureReasons = [...reasonCounts.entries()]
      .map(([reason, count]) => ({ reason, count }))
      .sort((a, b) => b.count - a.count || a.reason.localeCompare(b.reason));

    return {
      merchantId,
      weekStart,
      weekEnd,
      timezone,
      ordersCreated: agg.orders.filter((order) =>
        inWindow(order.createdAt),
      ).length,
      delivered: agg.deliveredIds.size,
      failed: agg.failedIds.size,
      returned: agg.returnedIds.size,
      cancelled: agg.cancelledIds.size,
      deliverySuccessRate:
        outcomes === 0 ? 0 : agg.deliveredIds.size / outcomes,
      medianAssignedToDeliveredMinutes: median(assignedMinutes),
      medianCreatedToDeliveredMinutes: median(createdMinutes),
      codCollectedMinor: agg.codCollectedMinor,
      codHandedOverMinor: agg.codHandedOverMinor,
      codAdjustmentsMinor: agg.codAdjustmentsMinor,
      codOutstandingMinor: agg.codOutstandingMinor,
      debtCollectedMinor: agg.debtCollectedMinor,
      debtCollectedByDriverMinor: agg.debtCollectedByDriverMinor,
      debtCollectedDirectMinor: agg.debtCollectedDirectMinor,
      debtWrittenOffMinor: agg.debtWrittenOffMinor,
      customerDebtOutstandingMinor: agg.customerDebtOutstandingMinor,
      disputedHandovers: agg.disputedHandovers,
      disputedHandoverMinor: agg.disputedHandoverMinor,
      pendingReturns: agg.pendingReturns,
      failureReasons,
      drivers: agg.drivers.map((driver) => {
        const money = agg.driverMoney(driver.id);
        return {
          driverId: driver.id,
          driverName: driver.name,
          delivered: agg.actorOutcomeIds("delivered", driver.id).size,
          failed: agg.actorOutcomeIds("failed", driver.id).size,
          returned: agg.actorOutcomeIds("returned", driver.id).size,
          codCollectedMinor: money.collectedMinor,
          codHandedOverMinor: money.handedOverMinor,
          adjustmentsMinor: money.adjustmentsMinor,
          disputedHandovers: money.disputedHandovers,
          codOutstandingMinor: money.outstandingMinor,
        };
      }),
    };
  }

  /**
   * Merchant analytics (Wave 10, manager only, read-only):
   * customer cohorts/retention by first-order month (merchant
   * timezone; customer identity = normalized phone, never output),
   * created->delivered duration percentiles (nearest-rank), zone
   * heat as counts only (no map), and a driver scorecard whose
   * formula and proposal weights are returned with the data.
   * Window [from, to), default last 90 days, max 366 days.
   * Cohort first orders are searched in full history before `to`;
   * retention is observed only up to `to` (right-censored months
   * simply have no row beyond the observable offset).
   */
  async merchantAnalytics(
    actorId: string,
    merchantId: string,
    input: { from?: string; to?: string } = {},
  ): Promise<MerchantAnalytics> {
    await this.requireMerchantManager(actorId, merchantId, { allowSuspended: true });
    const merchant = await this.requireMerchant(merchantId);
    const timezone = merchantTimezone(merchant);
    const to = input.to ? requireTimestamp(input.to, "to") : this.now();
    const from = input.from
      ? requireTimestamp(input.from, "from")
      : new Date(Date.parse(to) - 90 * 24 * 3600 * 1000).toISOString();
    const fromMs = Date.parse(from);
    const toMs = Date.parse(to);
    if (fromMs >= toMs) {
      throw new ValidationError("from must be before to");
    }
    if (toMs - fromMs > 366 * 24 * 3600 * 1000) {
      throw new ValidationError("analytics window must be at most 366 days");
    }
    const cacheKey =
      `${merchantId}|${input.from ?? "default-from"}|` +
      `${input.to ?? "default-to"}`;
    if (this.analyticsCacheTtlMs > 0) {
      const hit = this.analyticsCache.get(cacheKey);
      if (hit && hit.expiresAtMs > Date.parse(this.now())) {
        return structuredClone(hit.result);
      }
      if (hit) this.analyticsCache.delete(cacheKey);
    }
    const inWindow = (iso: string) => {
      const ms = Date.parse(iso);
      return ms >= fromMs && ms < toMs;
    };
    const orders = await this.repo.listOrdersByMerchant(merchantId);
    const events = await this.repo.listOrderEventsByMerchant(merchantId);
    const drivers = await this.repo.listDriversByMerchant(merchantId);
    const zones = await this.repo.listZonesByMerchant(merchantId);
    const collections =
      await this.repo.listCodCollectionsByMerchant(merchantId);
    const orderById = new Map(orders.map((o) => [o.id, o]));

    // ---- cohorts -------------------------------------------------
    const customerKey = (phone: string) => {
      const digits = phone.replace(/\D/g, "");
      return digits.length > 9 ? digits.slice(-9) : digits;
    };
    const monthOf = (iso: string) => localDateOf(iso, timezone).slice(0, 7);
    const monthIndex = (month: string) =>
      Number(month.slice(0, 4)) * 12 + Number(month.slice(5, 7)) - 1;
    const firstMonth = new Map<string, string>();
    const activeMonths = new Map<string, Set<string>>();
    for (const order of orders) {
      if (Date.parse(order.createdAt) >= toMs) continue;
      const key = customerKey(order.customerPhone);
      if (!key) continue;
      const month = monthOf(order.createdAt);
      if (!firstMonth.has(key) || month < firstMonth.get(key)!) {
        firstMonth.set(key, month);
      }
      if (!activeMonths.has(key)) activeMonths.set(key, new Set());
      activeMonths.get(key)!.add(month);
    }
    const cohortMembers = new Map<string, string[]>();
    for (const [key, month] of firstMonth) {
      // Cohort month must overlap the window (a window starting
      // mid-month still includes that month's cohort).
      const monthStartMs = zonedMidnightUtcMs(`${month}-01`, timezone);
      const nextMonth = monthIndex(month) + 1;
      const nextMonthLabel =
        `${Math.floor(nextMonth / 12)}-${String((nextMonth % 12) + 1).padStart(2, "0")}-01`;
      const monthEndMs = zonedMidnightUtcMs(nextMonthLabel, timezone);
      if (monthEndMs <= fromMs || monthStartMs >= toMs) continue;
      if (!cohortMembers.has(month)) cohortMembers.set(month, []);
      cohortMembers.get(month)!.push(key);
    }
    const lastObservableMonth = monthOf(new Date(toMs - 1).toISOString());
    const cohorts: AnalyticsCohort[] = [...cohortMembers.entries()]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([cohortMonth, members]) => {
        const maxOffset = Math.min(
          11,
          monthIndex(lastObservableMonth) - monthIndex(cohortMonth),
        );
        const retention = [];
        for (let offset = 0; offset <= maxOffset; offset += 1) {
          const target = monthIndex(cohortMonth) + offset;
          const active = members.filter((key) =>
            [...(activeMonths.get(key) ?? [])].some(
              (m) => monthIndex(m) === target,
            ),
          ).length;
          retention.push({
            monthOffset: offset,
            activeCustomers: active,
            rate: members.length === 0 ? 0 : active / members.length,
          });
        }
        return { cohortMonth, customers: members.length, retention };
      });

    // ---- delivery durations --------------------------------------
    const deliveredAt = new Map<string, string>();
    for (const event of events) {
      if (event.toStatus !== "delivered" || !inWindow(event.at)) continue;
      const prev = deliveredAt.get(event.orderId);
      if (!prev || event.at < prev) deliveredAt.set(event.orderId, event.at);
    }
    const durations: number[] = [];
    for (const [orderId, at] of deliveredAt) {
      const order = orderById.get(orderId);
      if (!order) continue;
      const minutes = (Date.parse(at) - Date.parse(order.createdAt)) / 60000;
      if (minutes >= 0) durations.push(minutes);
    }
    durations.sort((a, b) => a - b);
    const percentile = (p: number): number | null => {
      if (durations.length === 0) return null;
      const rank = Math.max(1, Math.ceil((p / 100) * durations.length));
      return durations[rank - 1];
    };
    const deliveryDurations: DeliveryDurationStats = {
      count: durations.length,
      meanMinutes:
        durations.length === 0
          ? null
          : durations.reduce((s, v) => s + v, 0) / durations.length,
      p50Minutes: percentile(50),
      p90Minutes: percentile(90),
      p95Minutes: percentile(95),
      p99Minutes: percentile(99),
      method: "nearest-rank",
    };

    // ---- zone heat (counts only) ---------------------------------
    const zoneName = new Map(zones.map((z) => [z.id, z.name]));
    const heat = new Map<string | null, ZoneHeatRow>();
    const windowOrders = orders.filter((o) => inWindow(o.createdAt));
    for (const order of windowOrders) {
      const zoneId = order.zoneId ?? null;
      if (!heat.has(zoneId)) {
        heat.set(zoneId, {
          zoneId,
          zoneName: zoneId ? (zoneName.get(zoneId) ?? zoneId) : "(unzoned)",
          orders: 0, delivered: 0, failed: 0, returned: 0, share: 0,
        });
      }
      const row = heat.get(zoneId)!;
      row.orders += 1;
      if (order.status === "delivered") row.delivered += 1;
      if (order.status === "failed") row.failed += 1;
      if (order.status === "returned") row.returned += 1;
    }
    const zoneHeat = [...heat.values()]
      .map((row) => ({
        ...row,
        share: windowOrders.length === 0 ? 0 : row.orders / windowOrders.length,
      }))
      .sort((a, b) => b.orders - a.orders);

    // ---- driver scorecard ----------------------------------------
    // Group window events/collections once (Wave 11): the previous
    // per-driver filters were O(drivers x events). Semantics are
    // unchanged; see docs/PERFORMANCE.md for the remaining bounds.
    const eventsByActor = new Map<string, typeof events>();
    for (const event of events) {
      if (!inWindow(event.at)) continue;
      const bucket = eventsByActor.get(event.actorId);
      if (bucket) bucket.push(event);
      else eventsByActor.set(event.actorId, [event]);
    }
    const collectionsByDriver = new Map<string, typeof collections>();
    for (const collection of collections) {
      if (!inWindow(collection.at)) continue;
      const bucket = collectionsByDriver.get(collection.driverId);
      if (bucket) bucket.push(collection);
      else collectionsByDriver.set(collection.driverId, [collection]);
    }
    const weights = { deliveryRate: 0.5, onTimeRate: 0.3, nonPartialRate: 0.2 };
    const driverScorecards: DriverScorecardRow[] = drivers.map((driver) => {
      const mine = eventsByActor.get(driver.userId) ?? [];
      const deliveredEvents = mine.filter((e) => e.toStatus === "delivered");
      const delivered = new Set(deliveredEvents.map((e) => e.orderId)).size;
      const failed = new Set(
        mine.filter((e) => e.toStatus === "failed").map((e) => e.orderId),
      ).size;
      const returned = new Set(
        mine.filter((e) => e.toStatus === "returned").map((e) => e.orderId),
      ).size;
      const outcomes = delivered + failed + returned;
      let onTimeEligible = 0;
      let onTimeDelivered = 0;
      const myDurations: number[] = [];
      for (const event of deliveredEvents) {
        const order = orderById.get(event.orderId);
        if (!order) continue;
        if (order.slaDueAt) {
          onTimeEligible += 1;
          if (Date.parse(event.at) <= Date.parse(order.slaDueAt)) {
            onTimeDelivered += 1;
          }
        }
        const minutes =
          (Date.parse(event.at) - Date.parse(order.createdAt)) / 60000;
        if (minutes >= 0) myDurations.push(minutes);
      }
      const myCollections = collectionsByDriver.get(driver.id) ?? [];
      const partialCollections = myCollections.filter((c) => c.partial).length;
      const deliveryRate = outcomes === 0 ? null : delivered / outcomes;
      const onTimeRate =
        onTimeEligible === 0 ? null : onTimeDelivered / onTimeEligible;
      const partialRate =
        myCollections.length === 0
          ? null
          : partialCollections / myCollections.length;
      const parts: { value: number; weight: number }[] = [];
      if (deliveryRate !== null) {
        parts.push({ value: deliveryRate, weight: weights.deliveryRate });
      }
      if (onTimeRate !== null) {
        parts.push({ value: onTimeRate, weight: weights.onTimeRate });
      }
      if (partialRate !== null) {
        parts.push({ value: 1 - partialRate, weight: weights.nonPartialRate });
      }
      const weightSum = parts.reduce((s, p) => s + p.weight, 0);
      return {
        driverId: driver.id,
        driverName: driver.name,
        delivered, failed, returned, outcomes,
        deliveryRate,
        onTimeDelivered, onTimeEligible, onTimeRate,
        collections: myCollections.length,
        partialCollections, partialRate,
        codCollectedMinor: myCollections.reduce(
          (s, c) => s + c.collectedMinor, 0,
        ),
        meanDeliveryMinutes:
          myDurations.length === 0
            ? null
            : myDurations.reduce((s, v) => s + v, 0) / myDurations.length,
        score:
          outcomes === 0 || weightSum === 0
            ? null
            : Math.round(
                (100 * parts.reduce((s, p) => s + p.value * p.weight, 0)) /
                  weightSum,
              ),
      };
    }).sort((a, b) => (b.score ?? -1) - (a.score ?? -1));

    const result: MerchantAnalytics = {
      merchantId,
      from,
      to,
      timezone,
      generatedAt: this.now(),
      cohorts,
      deliveryDurations,
      zoneHeat,
      driverScorecards,
      scoreFormula: {
        weights,
        weightsAreProposal: true,
        description:
          "score = round(100 * (0.5*deliveryRate + 0.3*onTimeRate + " +
          "0.2*(1-partialRate)) / sum of weights of present parts); " +
          "null when the driver has no outcomes in the window",
      },
    };
    if (this.analyticsCacheTtlMs > 0) {
      this.analyticsCache.set(cacheKey, {
        expiresAtMs: Date.parse(this.now()) + this.analyticsCacheTtlMs,
        result: structuredClone(result),
      });
    }
    return result;
  }

  /** Manager-only order export rows, oldest first, no secrets. */
  async exportOrders(
    actorId: string,
    merchantId: string,
  ): Promise<OrderExportRow[]> {
    await this.requireMerchantManager(actorId, merchantId, { allowSuspended: true });
    const orders = await this.repo.listOrdersByMerchant(merchantId);
    const drivers = await this.repo.listDriversByMerchant(merchantId);
    const driverName = new Map(drivers.map((d) => [d.id, d.name]));
    return orders
      .slice()
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt))
      .map((order) => ({
        id: order.id,
        createdAt: order.createdAt,
        updatedAt: order.updatedAt,
        status: order.status,
        customerName: order.customerName,
        customerPhone: order.customerPhone,
        pickupAddress: order.pickupAddress,
        dropoffAddress: order.dropoffAddress,
        pickupLat: order.pickupLocation?.lat ?? null,
        pickupLng: order.pickupLocation?.lng ?? null,
        dropoffLat: order.dropoffLocation?.lat ?? null,
        dropoffLng: order.dropoffLocation?.lng ?? null,
        items: order.items
          .map((item) => `${item.description} x${item.quantity}`)
          .join("; "),
        externalRef: order.externalRef ?? null,
        weightGrams: order.weightGrams,
        codAmountMinor: order.codAmountMinor,
        driverId: order.driverId,
        driverName: order.driverId
          ? (driverName.get(order.driverId) ?? null)
          : null,
      }));
  }

  /** Manager-only COD settlement export rows, oldest first. */
  async exportSettlements(
    actorId: string,
    merchantId: string,
  ): Promise<SettlementExportRow[]> {
    await this.requireMerchantManager(actorId, merchantId, { allowSuspended: true });
    const collections =
      await this.repo.listCodCollectionsByMerchant(merchantId);
    const handovers = await this.repo.listCodHandoversByMerchant(merchantId);
    const adjustments =
      await this.repo.listCashAdjustmentsByMerchant(merchantId);
    const debtCollections =
      await this.repo.listDebtCollectionsByMerchant(merchantId);
    const writeOffs = await this.repo.listDebtWriteOffsByMerchant(merchantId);
    const drivers = await this.repo.listDriversByMerchant(merchantId);
    const driverName = new Map(drivers.map((d) => [d.id, d.name]));
    const rows: SettlementExportRow[] = [
      ...collections.map((c) => ({
        recordType: "collection" as const,
        id: c.id,
        at: c.at,
        driverId: c.driverId,
        driverName: driverName.get(c.driverId) ?? null,
        orderId: c.orderId,
        expectedMinor: c.expectedMinor,
        collectedMinor: c.collectedMinor,
        outstandingMinor: c.outstandingMinor,
        partial: c.partial,
        amountMinor: null,
        note: null,
      })),
      ...handovers.map((h) => ({
        recordType: "handover" as const,
        id: h.id,
        at: h.at,
        driverId: h.driverId,
        driverName: driverName.get(h.driverId) ?? null,
        orderId: null,
        expectedMinor: null,
        collectedMinor: null,
        outstandingMinor: null,
        partial: null,
        amountMinor: h.amountMinor,
        note: h.note,
      })),
      ...adjustments.map((a) => ({
        recordType: "adjustment" as const,
        id: a.id,
        at: a.at,
        driverId: a.driverId,
        driverName: driverName.get(a.driverId) ?? null,
        orderId: null,
        expectedMinor: null,
        collectedMinor: null,
        outstandingMinor: null,
        partial: null,
        amountMinor: a.amountMinor,
        note: `${a.kind}: ${a.reason}`,
      })),
      ...debtCollections.map((c) => ({
        recordType: "debt_collection" as const,
        id: c.id,
        at: c.at,
        driverId: c.driverId,
        driverName: c.driverId
          ? (driverName.get(c.driverId) ?? null)
          : null,
        orderId: c.orderId,
        expectedMinor: null,
        collectedMinor: c.amountMinor,
        outstandingMinor: null,
        partial: null,
        amountMinor: c.amountMinor,
        note: c.note,
      })),
      ...writeOffs.map((w) => ({
        recordType: "debt_write_off" as const,
        id: w.id,
        at: w.at,
        driverId: null,
        driverName: null,
        orderId: w.orderId,
        expectedMinor: null,
        collectedMinor: null,
        outstandingMinor: null,
        partial: null,
        amountMinor: w.amountMinor,
        note: w.reason,
      })),
    ];
    return rows.sort((a, b) => a.at.localeCompare(b.at));
  }

  /**
   * Bulk order import from CSV text (Phase E). Manager only.
   * All-or-nothing: every row is validated first and any error
   * (reported with its CSV line number) imports nothing. Columns:
   * required customerName, customerPhone, pickupAddress,
   * dropoffAddress, itemDescription; optional itemQuantity (1),
   * weightGrams, codAmountMinor (0, halalas), pickupLat/Lng,
   * dropoffLat/Lng (each pair together or neither). One item per
   * row. At most MAX_IMPORT_ROWS data rows.
   */
  private async validateOrderImport(
    merchantId: string,
    csvText: string,
  ): Promise<CreateOrderInput[]> {
    let records;
    try {
      records = parseCsv(csvText);
    } catch (error) {
      if (error instanceof CsvParseError) {
        throw new OrderImportError([{ row: error.row, message: error.message }]);
      }
      throw error;
    }
    if (records.length === 0) {
      throw new OrderImportError([
        { row: 1, message: "CSV is empty; a header row is required" },
      ]);
    }
    const header = records[0].cells.map((cell) => cell.trim());
    const allowed = new Set<string>([
      ...ORDER_IMPORT_COLUMNS.required,
      ...ORDER_IMPORT_COLUMNS.optional,
    ]);
    const headerErrors: ImportRowError[] = [];
    const seen = new Set<string>();
    for (const column of header) {
      if (!allowed.has(column)) {
        headerErrors.push({
          row: 1,
          message: `Unknown column: ${column || "(empty)"}`,
        });
      } else if (seen.has(column)) {
        headerErrors.push({ row: 1, message: `Duplicate column: ${column}` });
      }
      seen.add(column);
    }
    for (const column of ORDER_IMPORT_COLUMNS.required) {
      if (!seen.has(column)) {
        headerErrors.push({
          row: 1,
          message: `Missing required column: ${column}`,
        });
      }
    }
    if (headerErrors.length > 0) {
      throw new OrderImportError(headerErrors);
    }
    const dataRecords = records.slice(1);
    if (dataRecords.length === 0) {
      throw new OrderImportError([
        { row: 1, message: "CSV has a header but no order rows" },
      ]);
    }
    if (dataRecords.length > MAX_IMPORT_ROWS) {
      throw new OrderImportError([
        {
          row: 1,
          message: `Too many rows: ${dataRecords.length} (max ${MAX_IMPORT_ROWS})`,
        },
      ]);
    }

    const errors: ImportRowError[] = [];
    const inputs: CreateOrderInput[] = [];
    const inputRows: number[] = [];
    for (const record of dataRecords) {
      if (record.cells.length !== header.length) {
        errors.push({
          row: record.row,
          message: `Expected ${header.length} fields, got ${record.cells.length}`,
        });
        continue;
      }
      const value = (column: string) => {
        const index = header.indexOf(column);
        return index === -1 ? "" : record.cells[index].trim();
      };
      try {
        const input: CreateOrderInput = {
          externalRef: value("externalRef") === "" ? null : value("externalRef"),
          customerName: value("customerName"),
          customerPhone: value("customerPhone"),
          pickupAddress: value("pickupAddress"),
          dropoffAddress: value("dropoffAddress"),
          items: [
            {
              description: value("itemDescription"),
              quantity: parseOptionalInteger(
                value("itemQuantity"),
                "itemQuantity",
                1,
              ),
            },
          ],
          weightGrams:
            value("weightGrams") === ""
              ? null
              : parseOptionalInteger(value("weightGrams"), "weightGrams", 0),
          codAmountMinor: parseOptionalInteger(
            value("codAmountMinor"),
            "codAmountMinor",
            0,
          ),
          pickupLocation: parseOptionalPoint(
            value("pickupLat"),
            value("pickupLng"),
            "pickup",
          ),
          dropoffLocation: parseOptionalPoint(
            value("dropoffLat"),
            value("dropoffLng"),
            "dropoff",
          ),
          deliveryWindowStart: value("deliveryWindowStart") || null,
          deliveryWindowEnd: value("deliveryWindowEnd") || null,
          priority: (value("priority") || undefined) as
            | OrderPriority
            | undefined,
          slaDueAt: value("slaDueAt") || null,
          zoneId: value("zoneId") || null,
        };
        // Same validation as a single API-created order.
        this.validateCreateOrderInput(input);
        inputs.push(input);
        inputRows.push(record.row);
      } catch (error) {
        errors.push({
          row: record.row,
          message:
            error instanceof Error ? error.message : "Invalid row",
        });
      }
    }
    // externalRef must be unique within the file and against the
    // merchant's existing orders, or the all-or-nothing import
    // would fail halfway through creation.
    const seenRefs = new Map<string, number>();
    for (let i = 0; i < inputs.length; i += 1) {
      const ref = inputs[i].externalRef;
      if (!ref) continue;
      const row = inputRows[i];
      if (seenRefs.has(ref)) {
        errors.push({
          row,
          message: `externalRef duplicates row ${seenRefs.get(ref)}: ${ref}`,
        });
      } else if (await this.repo.getOrderByExternalRef(merchantId, ref)) {
        errors.push({
          row,
          message: `externalRef already exists for this merchant: ${ref}`,
        });
      }
      seenRefs.set(ref, row);
    }
    // Scheduling zone references must resolve before execution so a
    // bad zone is a row error, not a mid-import rollback.
    for (let i = 0; i < inputs.length; i += 1) {
      const zoneId = inputs[i].zoneId;
      if (!zoneId) continue;
      try {
        const zone = await this.requireZoneInMerchant(merchantId, zoneId);
        if (!zone.active) {
          throw new ValidationError(`Zone ${zone.name} is inactive`);
        }
      } catch (error) {
        errors.push({
          row: inputRows[i],
          message: error instanceof Error ? error.message : "Invalid zoneId",
        });
      }
    }
    if (errors.length > 0) {
      throw new OrderImportError(errors);
    }
    return inputs;
  }

  async importOrders(
    actorId: string,
    merchantId: string,
    csvText: string,
  ): Promise<{ imported: number; orderIds: string[] }> {
    const actor = await this.requireMerchantManager(actorId, merchantId);
    const inputs = await this.validateOrderImport(merchantId, csvText);
    // Whole import must fit the plan's remaining monthly orders.
    await this.enforceOrderCreationAllowed(actor, merchantId, inputs.length);
    // G-05: execution is one transaction. Validation above cannot
    // see storage failures or races (e.g. an externalRef inserted
    // after validation); if any row fails while creating, every
    // order/event/notification of this import rolls back.
    const orderIds = await this.repo.transaction(async () => {
      const ids: string[] = [];
      for (const input of inputs) {
        const order = await this.createOrderInternal(actor, merchantId, input);
        ids.push(order.id);
      }
      return ids;
    });
    return { imported: orderIds.length, orderIds };
  }

  /**
   * Column-mapping import wizard (Wave 10): preview + dry-run for
   * order CSVs exported from other store systems, whose headers do
   * not match the canonical import columns. Generic aliases only
   * (English/Arabic header names common in store exports) — no
   * claim of compatibility with any named platform. Manager only.
   * Preview never writes: it transforms rows to canonical shape,
   * then runs the exact validateOrderImport rules plus the plan
   * limit, reporting row-numbered errors.
   */
  async previewMappedOrderImport(
    actorId: string,
    merchantId: string,
    input: MappedOrderImportInput,
  ): Promise<MappedOrderImportPreview> {
    const actor = await this.requireMerchantManager(actorId, merchantId);
    const prepared = prepareMappedOrderImport(input);
    const errors: ImportRowError[] = [...prepared.errors];
    if (errors.length === 0) {
      try {
        const inputs = await this.validateOrderImport(
          merchantId,
          prepared.canonicalCsv,
        );
        await this.enforceOrderCreationAllowed(
          actor, merchantId, inputs.length,
        );
      } catch (error) {
        if (error instanceof OrderImportError) {
          errors.push(...error.errors);
        } else if (error instanceof DomainError) {
          errors.push({ row: 1, message: error.message });
        } else {
          throw error;
        }
      }
    }
    const contentHash = mappedImportContentHash(prepared.canonicalCsv);
    const existing = await this.repo.getOrderImportBatchByContentHash(
      merchantId, contentHash,
    );
    return {
      headers: prepared.headers,
      rowCount: prepared.rows.length,
      suggestedMapping: prepared.suggestedMapping,
      mapping: prepared.mapping,
      sample: prepared.rows.slice(0, 5),
      errors,
      valid: errors.length === 0,
      contentHash,
      previewToken: mappedImportPreviewToken(merchantId, contentHash),
      alreadyImported: existing !== null,
    };
  }

  /**
   * Commit a mapped import (Wave 10): transform, then the same
   * all-or-nothing importOrders path (validation, plan limit, one
   * transaction). Transform errors abort before anything is read
   * as an order.
   */
  async commitMappedOrderImport(
    actorId: string,
    merchantId: string,
    input: MappedOrderImportInput,
  ): Promise<MappedOrderImportResult> {
    const actor = await this.requireMerchantManager(actorId, merchantId);
    const prepared = prepareMappedOrderImport(input);
    if (prepared.errors.length > 0) {
      throw new OrderImportError(prepared.errors);
    }
    const contentHash = mappedImportContentHash(prepared.canonicalCsv);
    if (
      input.previewToken !== undefined &&
      input.previewToken !== mappedImportPreviewToken(merchantId, contentHash)
    ) {
      throw new ValidationError(
        "previewToken does not match this import content; preview again",
      );
    }
    const batchKey = input.batchKey
      ? requireText(input.batchKey, "batchKey", 160)
      : `sha256:${contentHash}`;
    const existing =
      (await this.repo.getOrderImportBatchByKey(merchantId, batchKey)) ??
      (await this.repo.getOrderImportBatchByContentHash(
        merchantId, contentHash,
      ));
    if (existing) {
      return {
        imported: 0,
        orderIds: existing.orderIds,
        duplicate: true,
        batchId: existing.id,
        batchKey: existing.batchKey,
        contentHash: existing.contentHash,
      };
    }
    const inputs = await this.validateOrderImport(
      merchantId, prepared.canonicalCsv,
    );
    await this.enforceOrderCreationAllowed(actor, merchantId, inputs.length);
    const batchId = this.idGen();
    const orderIds = await this.repo.transaction(async () => {
      const ids: string[] = [];
      for (const orderInput of inputs) {
        const order = await this.createOrderInternal(
          actor, merchantId, orderInput,
        );
        ids.push(order.id);
      }
      await this.repo.insertOrderImportBatch({
        id: batchId,
        merchantId,
        batchKey,
        contentHash,
        rowCount: inputs.length,
        imported: ids.length,
        orderIds: ids,
        createdBy: actorId,
        createdAt: this.now(),
      });
      return ids;
    });
    return {
      imported: orderIds.length,
      orderIds,
      duplicate: false,
      batchId,
      batchKey,
      contentHash,
    };
  }

  /** Merchant's own manager only (export/import). */
  private async requireMerchantManager(
    actorId: string,
    merchantId: string,
    options?: { allowSuspended?: boolean },
  ): Promise<User> {
    const actor = await this.requireMerchantMember(
      actorId,
      merchantId,
      options,
    );
    if (actor.role !== "merchant_manager") {
      throw new ForbiddenError("Only a merchant manager can do this");
    }
    return actor;
  }

  /**
   * Merchant's own manager, or the platform admin (weekly metrics).
   * D-066: a suspended merchant's manager is blocked unless the
   * caller is read/export grace (`allowSuspended`); admin unaffected.
   */
  private async requireManagerOrPlatformAdmin(
    actorId: string,
    merchantId: string,
    options?: { allowSuspended?: boolean },
  ): Promise<User> {
    const merchant = await this.requireMerchant(merchantId);
    const actor = await this.requireActor(actorId);
    if (actor.role === "platform_admin") {
      return actor;
    }
    if (actor.merchantId !== merchantId) {
      throw new TenantIsolationError(
        "Actor does not belong to this merchant",
      );
    }
    if (
      merchantStatus(merchant) === "suspended" &&
      options?.allowSuspended !== true
    ) {
      throw suspendedError();
    }
    if (actor.role !== "merchant_manager") {
      throw new ForbiddenError(
        "Only a merchant manager or platform admin can read weekly metrics",
      );
    }
    return actor;
  }

  private async createReturnRecord(
    order: Order,
    reportedBy: string,
    reason: string,
    conditionNote: string | null,
    at: string,
    reasonCode: OrderReasonCode | null = null,
  ): Promise<OrderReturn> {
    const orderReturn: OrderReturn = {
      id: this.idGen(),
      merchantId: order.merchantId,
      orderId: order.id,
      driverId: order.driverId,
      reportedBy,
      reason,
      reasonCode,
      conditionNote,
      originalConditionNote: conditionNote,
      confirmationConditionNote: null,
      disposition: null,
      dispositionNote: null,
      status: "pending",
      createdAt: at,
      receivedBackAt: null,
      confirmedBy: null,
    };
    await this.repo.insertOrderReturn(orderReturn);
    await this.enqueueWebhookEvent(
      order.merchantId, "return.reported",
      this.webhookReturnData(orderReturn), at,
    );
    return orderReturn;
  }

  /**
   * Central audit append (G-22): every entry is hash-chained to
   * the previous entry in insertion order (platform-wide chain, so
   * merchant and platform actions interleave in one proof). A
   * legacy tail entry without a hash contributes its canonical
   * digest as prevHash, anchoring the chain to pre-Wave-2 history.
   */
  private async recordAudit(input: {
    merchantId: string | null;
    actorId: string;
    action: AuditAction;
    orderId: string | null;
    driverId: string | null;
    amountMinor: number | null;
    note: string | null;
    beforeSummary?: string | null;
    afterSummary?: string | null;
    at: string;
  }): Promise<void> {
    const entries = await this.repo.listAuditEntries();
    const last = entries[entries.length - 1];
    const prevHash = !last
      ? null
      : (last.hash ?? `legacy:${auditEntryDigest(last)}`);
    const entry: AuditEntry = {
      id: this.idGen(),
      merchantId: input.merchantId,
      actorId: input.actorId,
      action: input.action,
      orderId: input.orderId,
      driverId: input.driverId,
      amountMinor: input.amountMinor,
      note: input.note,
      beforeSummary: input.beforeSummary ?? null,
      afterSummary: input.afterSummary ?? null,
      prevHash,
      at: input.at,
    };
    entry.hash = auditEntryDigest(entry);
    await this.repo.insertAuditEntry(entry);
  }

  private verifyAuditEntries(
    entries: AuditEntry[],
  ): AuditChainVerification {
    let expectedPrev: string | null = null;
    let hashed = 0;
    let legacy = 0;
    let brokenEntryId: string | null = null;
    for (const entry of entries) {
      if (!entry.hash) {
        legacy += 1;
        expectedPrev = `legacy:${auditEntryDigest(entry)}`;
        continue;
      }
      hashed += 1;
      if (
        brokenEntryId === null &&
        ((entry.prevHash ?? null) !== expectedPrev ||
          entry.hash !== auditEntryDigest(entry))
      ) {
        brokenEntryId = entry.id;
      }
      expectedPrev = entry.hash;
    }
    const last = entries[entries.length - 1];
    return {
      valid: brokenEntryId === null,
      totalEntries: entries.length,
      hashedEntries: hashed,
      legacyEntries: legacy,
      brokenEntryId,
      headHash: last?.hash ?? null,
    };
  }

  private async requireDriverInMerchant(
    merchantId: string,
    driverId: string,
  ): Promise<Driver> {
    const driver = await this.repo.getDriver(driverId);
    if (!driver) {
      throw new NotFoundError(`Driver ${driverId} not found`);
    }
    if (driver.merchantId !== merchantId) {
      throw new TenantIsolationError(
        "Driver belongs to a different merchant",
      );
    }
    return driver;
  }

  // ---- commercial: plans & subscriptions (Phase F) -------------------

  /** Seeds the default plan catalogue once (editable data). */
  private async ensureDefaultPlans(): Promise<Plan[]> {
    const existing = await this.repo.listPlans();
    if (existing.length > 0) {
      return existing;
    }
    const at = this.now();
    const plans: Plan[] = DEFAULT_PLANS.map((plan) => ({
      ...plan,
      limits: { ...plan.limits },
      createdAt: at,
      updatedAt: at,
    }));
    // Seeding is all-or-nothing: a partial catalogue would be
    // mistaken for a complete one on the next call (G-02).
    await this.repo.transaction(async () => {
      for (const plan of plans) {
        await this.repo.insertPlan(plan);
      }
    });
    return plans;
  }

  /** Public plan catalogue for the signup page (active plans only). */
  async listPlans(): Promise<Plan[]> {
    const plans = await this.ensureDefaultPlans();
    return plans.filter((plan) => plan.active);
  }

  async adminListPlans(actorId: string): Promise<Plan[]> {
    await this.requirePlatformAdmin(actorId);
    return this.ensureDefaultPlans();
  }

  async createPlan(actorId: string, input: PlanInput): Promise<Plan> {
    const actor = await this.requirePlatformAdmin(actorId);
    await this.ensureDefaultPlans();
    const slug = requirePlanSlug(input.slug);
    const plans = await this.repo.listPlans();
    if (plans.some((plan) => plan.slug === slug)) {
      throw new ValidationError(`Plan slug already exists: ${slug}`);
    }
    const price = requireMonthlyPrice(input.monthlyPriceMinor ?? 0);
    const at = this.now();
    const plan: Plan = {
      id: this.idGen(),
      slug,
      name: requireText(input.name, "name", LIMITS.planName),
      monthlyPriceMinor: price,
      currency: "SAR",
      // A 0 price is a placeholder until the owner sets real pricing.
      pricePlaceholder: price === 0,
      limits: requirePlanLimits(input.limits ?? {}),
      isDefault: input.isDefault === true,
      active: input.active !== false,
      createdAt: at,
      updatedAt: at,
    };
    if (plan.isDefault) {
      await this.clearDefaultPlan(plan.id);
    }
    await this.repo.insertPlan(plan);
    await this.recordAudit({
      merchantId: null,
      actorId: actor.id,
      action: "plan_created",
      orderId: null,
      driverId: null,
      amountMinor: price,
      note: `plan ${slug}`,
      at,
    });
    return plan;
  }

  async updatePlan(
    actorId: string,
    planId: string,
    input: Partial<PlanInput>,
  ): Promise<Plan> {
    const actor = await this.requirePlatformAdmin(actorId);
    await this.ensureDefaultPlans();
    const plan = await this.repo.getPlan(planId);
    if (!plan) {
      throw new NotFoundError(`Plan ${planId} not found`);
    }
    const updated: Plan = { ...plan, limits: { ...plan.limits } };
    if (input.name !== undefined) {
      updated.name = requireText(input.name, "name", LIMITS.planName);
    }
    if (input.monthlyPriceMinor !== undefined) {
      updated.monthlyPriceMinor = requireMonthlyPrice(input.monthlyPriceMinor);
      updated.pricePlaceholder = updated.monthlyPriceMinor === 0;
    }
    if (input.limits !== undefined) {
      updated.limits = requirePlanLimits({
        ...plan.limits,
        ...input.limits,
      });
    }
    if (input.active !== undefined) {
      if (typeof input.active !== "boolean") {
        throw new ValidationError("active must be a boolean");
      }
      updated.active = input.active;
    }
    if (input.isDefault !== undefined) {
      if (typeof input.isDefault !== "boolean") {
        throw new ValidationError("isDefault must be a boolean");
      }
      updated.isDefault = input.isDefault;
    }
    updated.updatedAt = this.now();
    if (updated.isDefault) {
      await this.clearDefaultPlan(updated.id);
    }
    await this.repo.updatePlan(updated);
    await this.recordAudit({
      merchantId: null,
      actorId: actor.id,
      action: "plan_updated",
      orderId: null,
      driverId: null,
      amountMinor: updated.monthlyPriceMinor,
      note: `plan ${updated.slug}`,
      at: updated.updatedAt,
    });
    return updated;
  }

  private async clearDefaultPlan(exceptPlanId: string): Promise<void> {
    for (const plan of await this.repo.listPlans()) {
      if (plan.isDefault && plan.id !== exceptPlanId) {
        await this.repo.updatePlan({
          ...plan,
          isDefault: false,
          updatedAt: this.now(),
        });
      }
    }
  }

  private async defaultPlan(): Promise<Plan> {
    const plans = await this.ensureDefaultPlans();
    const plan =
      plans.find((candidate) => candidate.isDefault && candidate.active) ??
      plans.find((candidate) => candidate.active) ??
      plans[0];
    if (!plan) {
      throw new ValidationError("No subscription plan is configured");
    }
    return plan;
  }

  /**
   * Self-service signup (Phase F): merchant + manager + trial
   * subscription on the default plan. Password hashing/session live
   * in the API layer. Duplicate email throws ValidationError; the
   * API layer turns that into a generic response so signup does not
   * reveal whether an email is registered.
   */
  async signupMerchant(input: {
    merchantName: string;
    managerName: string;
    email: string;
    timezone?: string;
  }): Promise<SignupResult> {
    const merchantName = requireText(
      input.merchantName,
      "merchantName",
      LIMITS.merchantName,
    );
    const managerName = requireText(
      input.managerName,
      "managerName",
      LIMITS.name,
    );
    const email = requireEmail(input.email);
    const timezone = requireTimezone(input.timezone);
    await this.requireEmailAvailable(email);
    const plan = await this.defaultPlan();
    const at = this.now();
    const merchant: Merchant = {
      id: this.idGen(),
      name: merchantName,
      createdAt: at,
      timezone,
      status: "active",
      suspendedAt: null,
      suspensionReason: null,
      origin: "self_service",
      profile: { phone: null, city: null, logoUrl: null },
      notificationPreferences: {
        customerOrderUpdates: true,
        merchantOutcomeAlerts: true,
      },
    };
    const manager: User = {
      id: this.idGen(),
      merchantId: merchant.id,
      name: managerName,
      email,
      role: "merchant_manager",
      emailVerified: false,
      active: true,
      disabledAt: null,
      disabledReason: null,
      createdAt: at,
    };
    const trialEndsAt = addDays(at, this.trialDays);
    const subscription: Subscription = {
      id: this.idGen(),
      merchantId: merchant.id,
      planId: plan.id,
      status: "trial",
      trialEndsAt,
      currentPeriodStart: at,
      currentPeriodEnd: trialEndsAt,
      cancelledAt: null,
      cancelAtPeriodEnd: false,
      createdAt: at,
      updatedAt: at,
    };
    // Merchant + manager + trial subscription commit together
    // (G-02): no merchant without a manager, no manager without a
    // subscription, on any mid-flow failure.
    await this.repo.transaction(async () => {
      await this.repo.insertMerchant(merchant);
      await this.repo.insertUser(manager);
      await this.repo.insertSubscription(subscription);
      await this.recordUsageEvent({
        merchantId: merchant.id,
        type: "staff_seat_created",
        resource: "staffSeats",
        entityId: manager.id,
        quantity: 1,
        at,
        sourceKey: `staff_seat_created:${manager.id}`,
      });
    });
    return { merchant, manager, subscription };
  }

  /**
   * Effective subscription state at `now` without persisting: an
   * expired trial / unpaid period reads as past_due with the period
   * rolled forward; a cancel-at-period-end subscription past its
   * period reads as cancelled. Mutating paths persist the same
   * transition (and generate the invoice) via refreshSubscription.
   */
  private effectiveSubscription(
    subscription: Subscription,
    now: string,
  ): Subscription {
    const effective = { ...subscription };
    let guard = 0;
    while (
      effective.status !== "cancelled" &&
      Date.parse(now) >= Date.parse(effective.currentPeriodEnd) &&
      guard++ < 120
    ) {
      if (effective.cancelAtPeriodEnd && effective.status !== "past_due") {
        effective.status = "cancelled";
        effective.cancelledAt = effective.currentPeriodEnd;
        break;
      }
      const start = effective.currentPeriodEnd;
      effective.status = "past_due";
      effective.currentPeriodStart = start;
      effective.currentPeriodEnd = addMonths(start, 1);
      // Once past_due, further elapsed periods keep rolling so the
      // current period is always the one containing `now` — but the
      // merchant owes for every rolled period (sweep invoices them).
      if (Date.parse(now) < Date.parse(effective.currentPeriodEnd)) {
        break;
      }
      effective.status = "active";
    }
    return effective;
  }

  /**
   * Persists lazy transitions for one merchant and generates the
   * invoice for each newly-started unpaid period. Called from
   * serialized mutating paths and the admin sweep only. Runs in
   * its own transaction (G-02) — joining an outer one when the
   * caller already opened it — so period roll + invoices commit
   * together per merchant, including during the sweep.
   */
  private async refreshSubscription(
    merchantId: string,
  ): Promise<Subscription | null> {
    return this.repo.transaction(() =>
      this.refreshSubscriptionInternal(merchantId),
    );
  }

  private async refreshSubscriptionInternal(
    merchantId: string,
  ): Promise<Subscription | null> {
    const stored = await this.repo.getSubscriptionByMerchant(merchantId);
    if (!stored) {
      return null;
    }
    const now = this.now();
    let subscription = { ...stored };
    const statusBeforeRefresh = stored.status;
    let changed = false;
    let guard = 0;
    while (
      (subscription.status === "trial" ||
        subscription.status === "active" ||
        subscription.status === "past_due") &&
      Date.parse(now) >= Date.parse(subscription.currentPeriodEnd) &&
      guard++ < 120
    ) {
      if (
        subscription.cancelAtPeriodEnd &&
        subscription.status !== "past_due"
      ) {
        subscription = {
          ...subscription,
          status: "cancelled",
          cancelledAt: subscription.currentPeriodEnd,
          updatedAt: now,
        };
        changed = true;
        break;
      }
      const start = subscription.currentPeriodEnd;
      subscription = {
        ...subscription,
        status: "past_due",
        currentPeriodStart: start,
        currentPeriodEnd: addMonths(start, 1),
        updatedAt: now,
      };
      changed = true;
      await this.repo.updateSubscription(subscription);
      await this.createInvoiceInternal(subscription, {
        periodStart: subscription.currentPeriodStart,
        periodEnd: subscription.currentPeriodEnd,
        status: "issued",
      });
    }
    if (changed) {
      await this.repo.updateSubscription(subscription);
      if (subscription.status !== statusBeforeRefresh) {
        await this.enqueueWebhookEvent(
          merchantId, "subscription.status_changed",
          this.webhookSubscriptionData(subscription, {
            previousStatus: statusBeforeRefresh,
          }),
          now,
        );
      }
    }
    return subscription;
  }

  /** Admin sweep: refresh every subscription (trial/period expiry). */
  async sweepSubscriptions(
    actorId: string,
  ): Promise<{ checked: number; changed: number }> {
    await this.requirePlatformAdmin(actorId);
    const subscriptions = await this.repo.listSubscriptions();
    let changed = 0;
    for (const subscription of subscriptions) {
      const before = JSON.stringify(subscription);
      const after = await this.refreshSubscription(subscription.merchantId);
      if (after && JSON.stringify(after) !== before) {
        changed += 1;
      }
    }
    return { checked: subscriptions.length, changed };
  }

  /**
   * Wave 8 (pattern 5): appends one usage event. Live events are
   * recorded in the same transaction as the entity change they
   * measure, so the ledger can never count an order/driver/seat
   * that rolled back (or miss one that committed).
   */
  private async recordUsageEvent(input: {
    merchantId: string;
    type: UsageEventType;
    resource: UsageResource;
    entityId: string;
    quantity: number;
    at: string;
    sourceKey: string;
    origin?: "live" | "backfill";
  }): Promise<void> {
    await this.repo.insertUsageEvent({
      id: this.idGen(),
      merchantId: input.merchantId,
      type: input.type,
      resource: input.resource,
      entityId: input.entityId,
      quantity: input.quantity,
      sourceKey: input.sourceKey,
      origin: input.origin ?? "live",
      at: input.at,
      recordedAt: this.now(),
    });
  }

  /** Unique source key for a repeatable toggle (activate/deactivate). */
  private usageOccurrenceKey(type: UsageEventType, entityId: string): string {
    return `${type}:${entityId}:${this.idGen()}`;
  }

  /**
   * Idempotent backfill of the usage ledger from existing entities
   * (pattern 5). Orders get one order_created event each; drivers
   * and staff seats get creation (+1) and, when currently inactive,
   * deactivation (-1) so the net equals today's active count.
   * Entities that already have events are reconciled by net delta
   * instead (a legacy driver deactivated after Wave 8 has a -1 with
   * no +1; backfill adds the missing +1 at creation time). Running
   * it again inserts nothing: deterministic source keys plus the
   * repository uniqueness check make repeats no-ops.
   * Historical toggle sequences before Wave 8 are not recoverable;
   * backfill preserves current counts and order history exactly,
   * and driver/seat history as creation + current state.
   */
  private async backfillUsageEventsInternal(
    merchantId: string,
  ): Promise<UsageBackfillResult> {
    const [orders, drivers, users, existing] = await Promise.all([
      this.repo.listOrdersByMerchant(merchantId),
      this.repo.listDriversByMerchant(merchantId),
      this.repo.listUsersByMerchant(merchantId),
      this.repo.listUsageEventsByMerchant(merchantId),
    ]);
    const knownKeys = new Set(existing.map((event) => event.sourceKey));
    let inserted = 0;
    const insert = async (input: {
      type: UsageEventType;
      resource: UsageResource;
      entityId: string;
      quantity: number;
      at: string;
      sourceKey: string;
    }): Promise<void> => {
      if (knownKeys.has(input.sourceKey)) return;
      try {
        await this.recordUsageEvent({
          merchantId,
          ...input,
          origin: "backfill",
        });
        knownKeys.add(input.sourceKey);
        inserted += 1;
      } catch (error) {
        // A concurrent backfill inserted it first; that is the
        // idempotency working, not a failure.
        if (
          error instanceof DomainError &&
          error.code === "DUPLICATE_SOURCE_KEY"
        ) {
          knownKeys.add(input.sourceKey);
          return;
        }
        throw error;
      }
    };

    for (const order of orders) {
      await insert({
        type: "order_created",
        resource: "orders",
        entityId: order.id,
        quantity: 1,
        at: order.createdAt,
        sourceKey: `order_created:${order.id}`,
      });
    }

    const reconcile = async (input: {
      resource: "drivers" | "staffSeats";
      entityId: string;
      createdAt: string;
      active: boolean;
      disabledAt: string | null;
      createdType: UsageEventType;
      createdKey: string;
      deactivatedType: UsageEventType;
      reactivatedType: UsageEventType;
    }): Promise<void> => {
      const entityEvents = existing.filter(
        (event) =>
          event.resource === input.resource &&
          event.entityId === input.entityId,
      );
      const desired = input.active ? 1 : 0;
      if (entityEvents.length === 0) {
        await insert({
          type: input.createdType,
          resource: input.resource,
          entityId: input.entityId,
          quantity: 1,
          at: input.createdAt,
          sourceKey: input.createdKey,
        });
        if (!input.active) {
          await insert({
            type: input.deactivatedType,
            resource: input.resource,
            entityId: input.entityId,
            quantity: -1,
            at: input.disabledAt ?? input.createdAt,
            sourceKey: `${input.deactivatedType}:${input.entityId}:backfill`,
          });
        }
        return;
      }
      const net = entityEvents.reduce(
        (sum, event) => sum + event.quantity,
        0,
      );
      const diff = desired - net;
      if (diff === 0) return;
      await insert({
        type: diff > 0 ? input.reactivatedType : input.deactivatedType,
        resource: input.resource,
        entityId: input.entityId,
        quantity: diff,
        at:
          diff > 0
            ? input.createdAt
            : (input.disabledAt ?? this.now()),
        sourceKey:
          `backfill:${input.resource}:${input.entityId}:` +
          `net${net}-to-${desired}`,
      });
    };

    for (const driver of drivers) {
      await reconcile({
        resource: "drivers",
        entityId: driver.id,
        createdAt: driver.createdAt,
        active: driver.active,
        disabledAt: driver.disabledAt ?? null,
        createdType: "driver_activated",
        createdKey: `driver_activated:${driver.id}:initial`,
        deactivatedType: "driver_deactivated",
        reactivatedType: "driver_activated",
      });
    }
    for (const user of users) {
      if (user.role !== "merchant_manager" && user.role !== "merchant_staff") {
        continue;
      }
      await reconcile({
        resource: "staffSeats",
        entityId: user.id,
        createdAt: user.createdAt,
        active: userActive(user),
        disabledAt: user.disabledAt ?? null,
        createdType: "staff_seat_created",
        createdKey: `staff_seat_created:${user.id}`,
        deactivatedType: "staff_seat_deactivated",
        reactivatedType: "staff_seat_reactivated",
      });
    }

    const totalEvents = (
      await this.repo.listUsageEventsByMerchant(merchantId)
    ).length;
    return { merchantId, inserted, totalEvents };
  }

  /**
   * Explicit usage backfill (manager or platform admin), audited
   * when it inserts. Also runs on demand inside plan-limit checks
   * and usage reads, so pre-Wave-8 merchants are covered without a
   * migration step; this method exists so operators can run and
   * see it deliberately.
   */
  async backfillUsageEvents(
    actorId: string,
    merchantId: string,
  ): Promise<UsageBackfillResult> {
    const actor = await this.requireManagerOrPlatformAdmin(
      actorId,
      merchantId,
    );
    const result = await this.backfillUsageEventsInternal(merchantId);
    if (result.inserted > 0) {
      await this.recordAudit({
        merchantId,
        actorId: actor.id,
        action: "usage_events_backfilled",
        orderId: null,
        driverId: null,
        amountMinor: null,
        note: `${result.inserted} usage events backfilled`,
        at: this.now(),
      });
    }
    return result;
  }

  /** Usage ledger rows for a merchant (manager or platform admin). */
  async getUsageEvents(
    actorId: string,
    merchantId: string,
    options: {
      from?: string;
      to?: string;
      resource?: UsageResource;
      type?: UsageEventType;
    } = {},
  ): Promise<UsageEvent[]> {
    await this.requireManagerOrPlatformAdmin(actorId, merchantId, { allowSuspended: true });
    const fromMs =
      options.from !== undefined ? Date.parse(options.from) : null;
    const toMs = options.to !== undefined ? Date.parse(options.to) : null;
    if (fromMs !== null && !Number.isFinite(fromMs)) {
      throw new ValidationError("from must be an ISO-8601 timestamp");
    }
    if (toMs !== null && !Number.isFinite(toMs)) {
      throw new ValidationError("to must be an ISO-8601 timestamp");
    }
    const events = await this.repo.listUsageEventsByMerchant(merchantId);
    return events.filter((event) => {
      const atMs = Date.parse(event.at);
      return (
        (fromMs === null || atMs >= fromMs) &&
        (toMs === null || atMs < toMs) &&
        (options.resource === undefined ||
          event.resource === options.resource) &&
        (options.type === undefined || event.type === options.type)
      );
    });
  }

  /**
   * Recomputes usage from the event ledger for a period (default:
   * the current subscription period, or calendar month without a
   * subscription — the same window plan limits use). Backfills on
   * demand first, so the answer is event-derived whenever the
   * merchant has any countable entity.
   */
  async recomputeUsage(
    actorId: string,
    merchantId: string,
    input: { periodStart?: string; periodEnd?: string } = {},
  ): Promise<RecomputedUsage> {
    await this.requireManagerOrPlatformAdmin(actorId, merchantId, { allowSuspended: true });
    await this.backfillUsageEventsInternal(merchantId);
    const events = await this.repo.listUsageEventsByMerchant(merchantId);
    let periodStart = input.periodStart;
    let periodEnd = input.periodEnd;
    if (periodStart === undefined || periodEnd === undefined) {
      const stored = await this.repo.getSubscriptionByMerchant(merchantId);
      const subscription = stored
        ? this.effectiveSubscription(stored, this.now())
        : null;
      const window = this.usagePeriodWindow(subscription);
      periodStart = periodStart ?? window.periodStart;
      periodEnd = periodEnd ?? window.periodEnd;
    }
    if (
      !Number.isFinite(Date.parse(periodStart)) ||
      !Number.isFinite(Date.parse(periodEnd)) ||
      Date.parse(periodStart) >= Date.parse(periodEnd)
    ) {
      throw new ValidationError(
        "periodStart must be before periodEnd (ISO-8601 timestamps)",
      );
    }
    if (events.length === 0) {
      const usage = await this.usageFromEntities(
        merchantId,
        periodStart,
        periodEnd,
      );
      return { ...usage, source: "entity_fallback", eventCount: 0 };
    }
    return {
      periodStart,
      periodEnd,
      ...usageFromEvents(events, periodStart, periodEnd),
      source: "usage_events",
      eventCount: events.length,
    };
  }

  private usagePeriodWindow(subscription: Subscription | null): {
    periodStart: string;
    periodEnd: string;
  } {
    if (subscription) {
      return {
        periodStart: subscription.currentPeriodStart,
        periodEnd: subscription.currentPeriodEnd,
      };
    }
    const date = new Date(this.now());
    const periodStart = new Date(
      Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), 1),
    ).toISOString();
    return { periodStart, periodEnd: addMonths(periodStart, 1) };
  }

  /** Pre-Wave-8 entity counting; fallback + equivalence oracle. */
  private async usageFromEntities(
    merchantId: string,
    periodStart: string,
    periodEnd: string,
  ): Promise<UsageSummary> {
    const orders = await this.repo.listOrdersByMerchant(merchantId);
    const drivers = await this.repo.listDriversByMerchant(merchantId);
    const users = await this.repo.listUsersByMerchant(merchantId);
    return {
      periodStart,
      periodEnd,
      ordersThisPeriod: orders.filter(
        (order) =>
          Date.parse(order.createdAt) >= Date.parse(periodStart) &&
          Date.parse(order.createdAt) < Date.parse(periodEnd),
      ).length,
      activeDrivers: drivers.filter((driver) => driver.active).length,
      // Disabled users do not consume a seat (G-11).
      staffSeats: users.filter(
        (user) =>
          (user.role === "merchant_manager" ||
            user.role === "merchant_staff") &&
          userActive(user),
      ).length,
    };
  }

  /**
   * Plan-limit usage (pattern 5): backfills the ledger on demand,
   * then reads usage FROM EVENTS. Merchants with no countable
   * entities (hence no events) fall back to entity counting, which
   * is the identical zero. Equivalence with entity counting is
   * covered by tests, including legacy merchants with no events.
   */
  private async usageInternal(
    merchantId: string,
    subscription: Subscription | null,
  ): Promise<UsageSummary> {
    const { periodStart, periodEnd } =
      this.usagePeriodWindow(subscription);
    await this.backfillUsageEventsInternal(merchantId);
    const events = await this.repo.listUsageEventsByMerchant(merchantId);
    if (events.length === 0) {
      return this.usageFromEntities(merchantId, periodStart, periodEnd);
    }
    return {
      periodStart,
      periodEnd,
      ...usageFromEvents(events, periodStart, periodEnd),
    };
  }

  private async subscriptionViewInternal(
    merchantId: string,
  ): Promise<MerchantSubscriptionView> {
    const stored = await this.repo.getSubscriptionByMerchant(merchantId);
    const subscription = stored
      ? this.effectiveSubscription(stored, this.now())
      : null;
    const plan = subscription
      ? await this.repo.getPlan(subscription.planId)
      : null;
    return {
      merchantId,
      subscription,
      plan,
      usage: await this.usageInternal(merchantId, subscription),
    };
  }

  /** Merchant's own subscription/usage (manager) or platform admin. */
  async getMerchantSubscription(
    actorId: string,
    merchantId: string,
  ): Promise<MerchantSubscriptionView> {
    await this.requireManagerOrPlatformAdmin(actorId, merchantId, { allowSuspended: true });
    return this.subscriptionViewInternal(merchantId);
  }

  /**
   * Plan-limit enforcement. Merchants without a subscription
   * (admin-onboarded pilot) are unrestricted. A past_due/cancelled
   * subscription blocks growth actions with SUBSCRIPTION_INACTIVE;
   * exceeding a limit blocks with PLAN_LIMIT_EXCEEDED. Both carry
   * Arabic messages and machine-readable details.
   */
  private async enforcePlanLimit(
    merchantId: string,
    resource: "orders" | "drivers" | "staffSeats",
    additional: number,
  ): Promise<void> {
    const subscription = await this.refreshSubscription(merchantId);
    if (!subscription) {
      return;
    }
    if (
      subscription.status === "past_due" ||
      subscription.status === "cancelled"
    ) {
      throw new DomainError(
        "SUBSCRIPTION_INACTIVE",
        `Subscription is ${subscription.status}; renew to continue`,
        {
          messageAr:
            subscription.status === "cancelled"
              ? "اشتراكك ملغي؛ جدّد الاشتراك للمتابعة."
              : "انتهت فترتك التجريبية أو فترة اشتراكك؛ سدّد الفاتورة للمتابعة.",
          details: { status: subscription.status },
        },
      );
    }
    const plan = await this.repo.getPlan(subscription.planId);
    if (!plan) {
      return;
    }
    const limit =
      resource === "orders"
        ? plan.limits.maxOrdersPerMonth
        : resource === "drivers"
          ? plan.limits.maxDrivers
          : plan.limits.maxStaffSeats;
    if (limit === null) {
      return;
    }
    const usage = await this.usageInternal(merchantId, subscription);
    const current =
      resource === "orders"
        ? usage.ordersThisPeriod
        : resource === "drivers"
          ? usage.activeDrivers
          : usage.staffSeats;
    if (current + additional > limit) {
      const resourceAr =
        resource === "orders"
          ? "طلبات هذا الشهر"
          : resource === "drivers"
            ? "المناديب النشطين"
            : "مقاعد الموظفين";
      throw new DomainError(
        "PLAN_LIMIT_EXCEEDED",
        `Plan limit exceeded for ${resource}: ${current}/${limit}`,
        {
          messageAr: `وصلت إلى حد باقتك في ${resourceAr} (${current} من ${limit}). رقِّ الباقة للمتابعة.`,
          details: { resource, limit, usage: current },
        },
      );
    }
  }

  /** Email-verification gate + order plan limit for order creation. */
  private async enforceOrderCreationAllowed(
    actor: User,
    merchantId: string,
    additional: number,
  ): Promise<void> {
    if (this.requireVerifiedEmailForOrders && !actor.emailVerified) {
      const merchant = await this.requireMerchant(merchantId);
      if (merchant.origin === "self_service") {
        throw new DomainError(
          "EMAIL_NOT_VERIFIED",
          "Verify your email before creating orders",
          {
            messageAr:
              "أكّد بريدك الإلكتروني أولًا قبل إنشاء الطلبات.",
            details: { email: actor.email },
          },
        );
      }
    }
    await this.enforcePlanLimit(merchantId, "orders", additional);
  }

  // ---- platform admin console (Phase F) ------------------------------

  private async requirePlatformAdmin(actorId: string): Promise<User> {
    const actor = await this.requireActor(actorId);
    if (actor.role !== "platform_admin") {
      throw new ForbiddenError("Only a platform admin can do this");
    }
    return actor;
  }

  private async adminMerchantViewInternal(
    merchant: Merchant,
  ): Promise<AdminMerchantView> {
    const view = await this.subscriptionViewInternal(merchant.id);
    const users = await this.repo.listUsersByMerchant(merchant.id);
    const drivers = await this.repo.listDriversByMerchant(merchant.id);
    const orders = await this.repo.listOrdersByMerchant(merchant.id);
    return {
      merchant,
      subscription: view.subscription,
      plan: view.plan,
      usage: view.usage,
      usersCount: users.length,
      driversCount: drivers.length,
      ordersTotal: orders.length,
    };
  }

  async adminListMerchants(actorId: string): Promise<AdminMerchantView[]> {
    await this.requirePlatformAdmin(actorId);
    const merchants = await this.repo.listMerchants();
    const views: AdminMerchantView[] = [];
    for (const merchant of merchants) {
      views.push(await this.adminMerchantViewInternal(merchant));
    }
    return views;
  }

  async adminGetMerchant(
    actorId: string,
    merchantId: string,
  ): Promise<AdminMerchantView> {
    await this.requirePlatformAdmin(actorId);
    const merchant = await this.requireMerchant(merchantId);
    return this.adminMerchantViewInternal(merchant);
  }

  async suspendMerchant(
    actorId: string,
    merchantId: string,
    input: { reason?: string | null } = {},
  ): Promise<Merchant> {
    const actor = await this.requirePlatformAdmin(actorId);
    const merchant = await this.requireMerchant(merchantId);
    if (merchantStatus(merchant) === "suspended") {
      throw new ValidationError("Merchant is already suspended");
    }
    const at = this.now();
    const updated: Merchant = {
      ...merchant,
      status: "suspended",
      suspendedAt: at,
      suspensionReason: optionalText(
        input.reason,
        "reason",
        LIMITS.suspensionReason,
      ),
    };
    await this.repo.updateMerchant(updated);
    await this.recordAudit({
      merchantId,
      actorId: actor.id,
      action: "merchant_suspended",
      orderId: null,
      driverId: null,
      amountMinor: null,
      note: updated.suspensionReason,
      at,
    });
    await this.enqueueWebhookEvent(
      merchantId, "merchant.suspended",
      { merchant: { id: updated.id, status: "suspended", suspendedAt: at } },
      at,
    );
    return updated;
  }

  async reactivateMerchant(
    actorId: string,
    merchantId: string,
  ): Promise<Merchant> {
    const actor = await this.requirePlatformAdmin(actorId);
    const merchant = await this.requireMerchant(merchantId);
    if (merchantStatus(merchant) !== "suspended") {
      throw new ValidationError("Merchant is not suspended");
    }
    const at = this.now();
    const updated: Merchant = {
      ...merchant,
      status: "active",
      suspendedAt: null,
      suspensionReason: null,
    };
    await this.repo.updateMerchant(updated);
    await this.recordAudit({
      merchantId,
      actorId: actor.id,
      action: "merchant_reactivated",
      orderId: null,
      driverId: null,
      amountMinor: null,
      note: null,
      at,
    });
    await this.enqueueWebhookEvent(
      merchantId, "merchant.reactivated",
      { merchant: { id: updated.id, status: "active", suspendedAt: null } },
      at,
    );
    return updated;
  }

  /**
   * Extends (or starts/revives) a trial by whole days. Active paid
   * subscriptions cannot be extended this way; cancelled ones must
   * be reactivated first.
   */
  async extendTrial(
    actorId: string,
    merchantId: string,
    input: { days: number },
  ): Promise<Subscription> {
    const actor = await this.requirePlatformAdmin(actorId);
    await this.requireMerchant(merchantId);
    if (
      !Number.isInteger(input.days) ||
      input.days < 1 ||
      input.days > 90
    ) {
      throw new ValidationError("days must be an integer between 1 and 90");
    }
    const at = this.now();
    let subscription = await this.refreshSubscription(merchantId);
    if (!subscription) {
      const plan = await this.defaultPlan();
      const trialEndsAt = addDays(at, input.days);
      subscription = {
        id: this.idGen(),
        merchantId,
        planId: plan.id,
        status: "trial",
        trialEndsAt,
        currentPeriodStart: at,
        currentPeriodEnd: trialEndsAt,
        cancelledAt: null,
        cancelAtPeriodEnd: false,
        createdAt: at,
        updatedAt: at,
      };
      await this.repo.insertSubscription(subscription);
    } else if (subscription.status === "trial") {
      const trialEndsAt = addDays(
        subscription.trialEndsAt ?? subscription.currentPeriodEnd,
        input.days,
      );
      subscription = {
        ...subscription,
        trialEndsAt,
        currentPeriodEnd: trialEndsAt,
        cancelAtPeriodEnd: false,
        updatedAt: at,
      };
      await this.repo.updateSubscription(subscription);
    } else if (
      subscription.status === "past_due" &&
      subscription.trialEndsAt !== null
    ) {
      // Revive an expired trial: fresh trial window from now.
      const trialEndsAt = addDays(at, input.days);
      subscription = {
        ...subscription,
        status: "trial",
        trialEndsAt,
        currentPeriodStart: at,
        currentPeriodEnd: trialEndsAt,
        cancelAtPeriodEnd: false,
        updatedAt: at,
      };
      await this.repo.updateSubscription(subscription);
    } else {
      throw new ValidationError(
        `Cannot extend trial for a ${subscription.status} subscription`,
      );
    }
    await this.recordAudit({
      merchantId,
      actorId: actor.id,
      action: "trial_extended",
      orderId: null,
      driverId: null,
      amountMinor: null,
      note: `+${input.days} days`,
      at,
    });
    await this.enqueueWebhookEvent(
      merchantId, "subscription.trial_extended",
      this.webhookSubscriptionData(subscription, { extendedDays: input.days }),
      at,
    );
    return subscription;
  }

  /**
   * Assigns/changes a merchant's plan. Proration-free rule: the
   * change is immediate, period dates do not move, and there is no
   * credit or extra charge for the current period; the next invoice
   * uses the new plan's price. A merchant with no subscription gets
   * an active one starting now; a cancelled one is reactivated.
   */
  async changePlan(
    actorId: string,
    merchantId: string,
    input: { planId: string },
  ): Promise<Subscription> {
    const actor = await this.requirePlatformAdmin(actorId);
    return this.changePlanInternal(actor, merchantId, input);
  }

  private async changePlanInternal(
    actor: User,
    merchantId: string,
    input: { planId: string },
  ): Promise<Subscription> {
    await this.requireMerchant(merchantId);
    await this.ensureDefaultPlans();
    const plan = await this.repo.getPlan(input.planId);
    if (!plan) {
      throw new NotFoundError(`Plan ${input.planId} not found`);
    }
    if (!plan.active) {
      throw new ValidationError(`Plan ${plan.slug} is not active`);
    }
    const at = this.now();
    let subscription = await this.refreshSubscription(merchantId);
    const previousPlanId = subscription?.planId ?? null;
    if (!subscription) {
      subscription = {
        id: this.idGen(),
        merchantId,
        planId: plan.id,
        status: "active",
        trialEndsAt: null,
        currentPeriodStart: at,
        currentPeriodEnd: addMonths(at, 1),
        cancelledAt: null,
        cancelAtPeriodEnd: false,
        createdAt: at,
        updatedAt: at,
      };
      await this.repo.insertSubscription(subscription);
    } else if (subscription.status === "cancelled") {
      subscription = {
        ...subscription,
        planId: plan.id,
        status: "active",
        currentPeriodStart: at,
        currentPeriodEnd: addMonths(at, 1),
        cancelledAt: null,
        cancelAtPeriodEnd: false,
        updatedAt: at,
      };
      await this.repo.updateSubscription(subscription);
    } else {
      subscription = {
        ...subscription,
        planId: plan.id,
        updatedAt: at,
      };
      await this.repo.updateSubscription(subscription);
    }
    await this.recordAudit({
      merchantId,
      actorId: actor.id,
      action: "plan_changed",
      orderId: null,
      driverId: null,
      amountMinor: plan.monthlyPriceMinor,
      note: `${previousPlanId ?? "none"} -> ${plan.slug} (no proration)`,
      at,
    });
    await this.enqueueWebhookEvent(
      merchantId, "subscription.plan_changed",
      this.webhookSubscriptionData(subscription, {
        previousPlanId,
        planSlug: plan.slug,
      }),
      at,
    );
    return subscription;
  }

  /**
   * Cancels at period end for trial/active (access continues until
   * then, no further invoice); past_due cancels immediately.
   */
  async cancelSubscription(
    actorId: string,
    merchantId: string,
  ): Promise<Subscription> {
    const actor = await this.requirePlatformAdmin(actorId);
    return this.cancelSubscriptionInternal(actor, merchantId);
  }

  private async cancelSubscriptionInternal(
    actor: User,
    merchantId: string,
  ): Promise<Subscription> {
    await this.requireMerchant(merchantId);
    let subscription = await this.refreshSubscription(merchantId);
    if (!subscription) {
      throw new NotFoundError("Merchant has no subscription");
    }
    if (subscription.status === "cancelled") {
      throw new ValidationError("Subscription is already cancelled");
    }
    const at = this.now();
    subscription =
      subscription.status === "past_due"
        ? {
            ...subscription,
            status: "cancelled",
            cancelledAt: at,
            cancelAtPeriodEnd: false,
            updatedAt: at,
          }
        : { ...subscription, cancelAtPeriodEnd: true, updatedAt: at };
    await this.repo.updateSubscription(subscription);
    await this.recordAudit({
      merchantId,
      actorId: actor.id,
      action: "subscription_cancelled",
      orderId: null,
      driverId: null,
      amountMinor: null,
      note: subscription.cancelAtPeriodEnd
        ? `at period end ${subscription.currentPeriodEnd}`
        : "immediate",
      at,
    });
    await this.enqueueWebhookEvent(
      merchantId, "subscription.cancelled",
      this.webhookSubscriptionData(subscription),
      at,
    );
    return subscription;
  }

  async reactivateSubscription(
    actorId: string,
    merchantId: string,
  ): Promise<Subscription> {
    const actor = await this.requirePlatformAdmin(actorId);
    return this.reactivateSubscriptionInternal(actor, merchantId);
  }

  private async reactivateSubscriptionInternal(
    actor: User,
    merchantId: string,
  ): Promise<Subscription> {
    await this.requireMerchant(merchantId);
    let subscription = await this.refreshSubscription(merchantId);
    if (!subscription) {
      throw new NotFoundError("Merchant has no subscription");
    }
    const at = this.now();
    if (subscription.cancelAtPeriodEnd && subscription.status !== "cancelled") {
      subscription = {
        ...subscription,
        cancelAtPeriodEnd: false,
        updatedAt: at,
      };
    } else if (subscription.status === "cancelled") {
      subscription = {
        ...subscription,
        status: "active",
        currentPeriodStart: at,
        currentPeriodEnd: addMonths(at, 1),
        cancelledAt: null,
        cancelAtPeriodEnd: false,
        updatedAt: at,
      };
    } else {
      throw new ValidationError(
        `Subscription is ${subscription.status}; nothing to reactivate`,
      );
    }
    await this.repo.updateSubscription(subscription);
    await this.recordAudit({
      merchantId,
      actorId: actor.id,
      action: "subscription_reactivated",
      orderId: null,
      driverId: null,
      amountMinor: null,
      note: null,
      at,
    });
    await this.enqueueWebhookEvent(
      merchantId, "subscription.reactivated",
      this.webhookSubscriptionData(subscription),
      at,
    );
    return subscription;
  }

  async platformTotals(actorId: string): Promise<PlatformTotals> {
    await this.requirePlatformAdmin(actorId);
    const merchants = await this.repo.listMerchants();
    const subscriptions = await this.repo.listSubscriptions();
    const invoices = await this.repo.listInvoices();
    const plans = await this.ensureDefaultPlans();
    const priceByPlan = new Map(
      plans.map((plan) => [plan.id, plan.monthlyPriceMinor]),
    );
    let usersTotal = 0;
    let driversTotal = 0;
    let ordersTotal = 0;
    for (const merchant of merchants) {
      usersTotal += (await this.repo.listUsersByMerchant(merchant.id)).length;
      driversTotal += (
        await this.repo.listDriversByMerchant(merchant.id)
      ).length;
      ordersTotal += (await this.repo.listOrdersByMerchant(merchant.id)).length;
    }
    const subscriptionsByStatus: Record<string, number> = {};
    let monthlyRecurringMinor = 0;
    for (const stored of subscriptions) {
      const effective = this.effectiveSubscription(stored, this.now());
      subscriptionsByStatus[effective.status] =
        (subscriptionsByStatus[effective.status] ?? 0) + 1;
      if (effective.status === "active") {
        monthlyRecurringMinor += priceByPlan.get(effective.planId) ?? 0;
      }
    }
    const invoicesByStatus: Record<string, number> = {};
    let paidInvoicesMinor = 0;
    for (const invoice of invoices) {
      invoicesByStatus[invoice.status] =
        (invoicesByStatus[invoice.status] ?? 0) + 1;
      paidInvoicesMinor +=
        invoice.amountPaidMinor ??
        (invoice.payments ?? []).reduce(
          (sum, payment) => sum + payment.amountMinor,
          invoice.status === "paid" && !invoice.payments
            ? invoice.totalMinor
            : 0,
        );
    }
    return {
      merchantsTotal: merchants.length,
      merchantsActive: merchants.filter(
        (merchant) => merchantStatus(merchant) === "active",
      ).length,
      merchantsSuspended: merchants.filter(
        (merchant) => merchantStatus(merchant) === "suspended",
      ).length,
      subscriptionsByStatus,
      usersTotal,
      driversTotal,
      ordersTotal,
      invoicesByStatus,
      paidInvoicesMinor,
      monthlyRecurringMinor,
    };
  }

  /** Recent audit entries for the admin console (newest last). */
  async adminListAudit(
    actorId: string,
    merchantId?: string,
  ): Promise<AuditEntry[]> {
    await this.requirePlatformAdmin(actorId);
    if (merchantId !== undefined) {
      await this.requireMerchant(merchantId);
      return this.repo.listAuditEntriesByMerchant(merchantId);
    }
    return this.repo.listAuditEntries();
  }

  // ---- invoices (Phase F) --------------------------------------------

  /**
   * Tax identity snapshot (Wave 3, G-31 preparation). QR payload
   * only when seller name + plausible VAT number are configured;
   * structure unverified against the official ZATCA source (Q-013).
   */
  private async invoiceTaxSnapshot(
    merchantId: string,
    at: string,
    totalMinor: number,
    vatMinor: number,
  ): Promise<Invoice["tax"]> {
    const merchant = await this.repo.getMerchant(merchantId);
    const profile = merchant ? merchantProfile(merchant) : null;
    const sellerName = this.sellerName;
    const sellerVatNumber = this.sellerVatNumber;
    let qrPayload: string | null = null;
    if (
      sellerName &&
      sellerVatNumber &&
      isPlausibleSaudiVatNumber(sellerVatNumber)
    ) {
      try {
        qrPayload = encodeZatcaQrPayload({
          sellerName,
          sellerVatNumber,
          timestamp: at,
          totalMinor,
          vatMinor,
        });
      } catch {
        qrPayload = null;
      }
    }
    return {
      sellerName,
      sellerVatNumber,
      buyerName: profile?.legalName ?? merchant?.name ?? null,
      buyerVatNumber: profile?.vatNumber ?? null,
      buyerCommercialRegistrationNumber:
        profile?.commercialRegistrationNumber ?? null,
      supplyAt: at,
      invoiceType: profile?.vatNumber ? "standard" : "simplified",
      qrPayload,
      qrVerifiedAgainstOfficialSource: false,
    };
  }

  private async createInvoiceInternal(
    subscription: Subscription,
    input: {
      periodStart: string;
      periodEnd: string;
      status: "draft" | "issued";
    },
  ): Promise<Invoice> {
    const merchantInvoices = await this.repo.listInvoicesByMerchant(
      subscription.merchantId,
    );
    const existing = merchantInvoices.find(
      (invoice) =>
        invoice.periodStart === input.periodStart &&
        invoice.periodEnd === input.periodEnd &&
        invoice.status !== "void",
    );
    if (existing) {
      return existing;
    }
    // Wave 4 period lock: system auto-creation (subscription
    // refresh) also refuses a new invoice intersecting a closed
    // period. No actor exists on that path, so the refusal itself
    // is the record; explicit admin creates are audited in
    // generateInvoice before reaching here.
    const closedIntersecting = await this.closedPeriodIntersecting(
      subscription.merchantId,
      input.periodStart,
      input.periodEnd,
    );
    if (closedIntersecting) {
      throw new DomainError(
        "FINANCIAL_PERIOD_CLOSED",
        `Invoice period ${input.periodStart} to ${input.periodEnd} ` +
          `intersects closed financial period ` +
          `${closedIntersecting.periodStart} to ` +
          `${closedIntersecting.periodEnd}`,
        {
          messageAr: "فترة الفاتورة تتقاطع مع فترة مالية مغلقة.",
        },
      );
    }
    // No overlapping billing periods per merchant (G-29): a
    // non-void invoice whose [periodStart, periodEnd) intersects
    // the requested period blocks creation. Adjacent periods
    // (end == start) are fine; void invoices do not block.
    const overlapping = merchantInvoices.find(
      (invoice) =>
        invoice.status !== "void" &&
        Date.parse(invoice.periodStart) < Date.parse(input.periodEnd) &&
        Date.parse(input.periodStart) < Date.parse(invoice.periodEnd),
    );
    if (overlapping) {
      throw new DomainError(
        "INVOICE_PERIOD_OVERLAP",
        `Invoice period overlaps existing invoice ${overlapping.number} ` +
          `(${overlapping.periodStart} to ${overlapping.periodEnd})`,
        {
          messageAr: "فترة الفاتورة تتداخل مع فاتورة قائمة.",
          details: { invoiceNumber: overlapping.number },
        },
      );
    }
    const plan = await this.repo.getPlan(subscription.planId);
    if (!plan) {
      throw new NotFoundError(`Plan ${subscription.planId} not found`);
    }
    const at = this.now();
    const subtotalMinor = plan.monthlyPriceMinor;
    const vatMinor = vatAmountMinor(subtotalMinor, this.vatRateBps);
    const all = await this.repo.listInvoices();
    const prefix = `INV-${at.slice(0, 4)}${at.slice(5, 7)}-`;
    let sequence =
      all.filter((invoice) => invoice.number.startsWith(prefix)).length + 1;
    let number = `${prefix}${String(sequence).padStart(4, "0")}`;
    while (all.some((invoice) => invoice.number === number)) {
      sequence += 1;
      number = `${prefix}${String(sequence).padStart(4, "0")}`;
    }
    const invoice: Invoice = {
      id: this.idGen(),
      number,
      merchantId: subscription.merchantId,
      subscriptionId: subscription.id,
      planId: plan.id,
      periodStart: input.periodStart,
      periodEnd: input.periodEnd,
      lines: [
        {
          description:
            `اشتراك باقة ${plan.name} — ` +
            `${input.periodStart.slice(0, 10)} إلى ${input.periodEnd.slice(0, 10)}`,
          quantity: 1,
          unitAmountMinor: subtotalMinor,
          amountMinor: subtotalMinor,
        },
      ],
      subtotalMinor,
      vatRateBps: this.vatRateBps,
      vatMinor,
      totalMinor: subtotalMinor + vatMinor,
      currency: plan.currency,
      status: input.status,
      issuedAt: input.status === "issued" ? at : null,
      dueAt: input.status === "issued" ? addDays(input.periodStart, 7) : null,
      paidAt: null,
      paymentMethod: null,
      paymentReference: null,
      note: plan.pricePlaceholder
        ? "سعر الباقة مؤقت (صفر) بانتظار قرار التسعير."
        : null,
      payments: [],
      amountPaidMinor: 0,
      amountCreditedMinor: 0,
      amountRefundedMinor: 0,
      tax: await this.invoiceTaxSnapshot(
        subscription.merchantId,
        at,
        subtotalMinor + vatMinor,
        vatMinor,
      ),
      overdueAt: null,
      lastDunningReminderAt: null,
      dunningReminderCount: 0,
      createdAt: at,
      updatedAt: at,
    };
    await this.repo.insertInvoice(invoice);
    await this.enqueueWebhookEvent(
      invoice.merchantId, "invoice.generated",
      this.webhookInvoiceData(invoice), at,
    );
    return invoice;
  }

  // ---- Wave 4: invoice locking under financial period close --------
  // An invoice whose [periodStart, periodEnd) intersects a closed
  // financial period (S-052) cannot be created, issued, paid,
  // voided, or credit-noted. The check runs outside the mutation
  // transaction so a blocked attempt is itself audit-logged and the
  // audit survives the refusal; reopening the period (audited, with
  // reason) is the only way through. Adjacent periods (invoice end
  // == close start, or vice versa) do not intersect.

  private async closedPeriodIntersecting(
    merchantId: string,
    periodStart: string,
    periodEnd: string,
  ): Promise<FinancialPeriodClose | null> {
    const closes =
      await this.repo.listFinancialPeriodClosesByMerchant(merchantId);
    return (
      closes.find(
        (close) =>
          close.status === "closed" &&
          Date.parse(periodStart) < Date.parse(close.periodEnd) &&
          Date.parse(close.periodStart) < Date.parse(periodEnd),
      ) ?? null
    );
  }

  private async assertInvoicePeriodOpen(
    actorId: string,
    merchantId: string,
    periodStart: string,
    periodEnd: string,
    operation: string,
    invoiceNumber: string | null,
  ): Promise<void> {
    const closed = await this.closedPeriodIntersecting(
      merchantId,
      periodStart,
      periodEnd,
    );
    if (!closed) return;
    await this.recordAudit({
      merchantId,
      actorId,
      action: "invoice_period_lock_blocked",
      orderId: null,
      driverId: null,
      amountMinor: null,
      note:
        `${operation} blocked: invoice period ${periodStart} to ` +
        `${periodEnd} intersects closed period ${closed.periodStart} ` +
        `to ${closed.periodEnd}` +
        (invoiceNumber ? ` (${invoiceNumber})` : ""),
      at: this.now(),
    });
    throw new DomainError(
      "FINANCIAL_PERIOD_CLOSED",
      `Invoice period ${periodStart} to ${periodEnd} intersects ` +
        `closed financial period ${closed.periodStart} to ` +
        `${closed.periodEnd}; reopen it with a reason first`,
      {
        messageAr: "فترة الفاتورة تتقاطع مع فترة مالية مغلقة.",
        details: {
          closedPeriodStart: closed.periodStart,
          closedPeriodEnd: closed.periodEnd,
        },
      },
    );
  }

  /** Period-lock gate shared by the invoice mutation wrappers. */
  private async assertInvoiceUnlocked(
    actorId: string,
    invoiceId: string,
    operation: string,
  ): Promise<void> {
    await this.requirePlatformAdmin(actorId);
    const invoice = await this.requireInvoice(invoiceId);
    await this.assertInvoicePeriodOpen(
      actorId,
      invoice.merchantId,
      invoice.periodStart,
      invoice.periodEnd,
      operation,
      invoice.number,
    );
  }

  async issueInvoice(actorId: string, invoiceId: string): Promise<Invoice> {
    await this.assertInvoiceUnlocked(actorId, invoiceId, "issue");
    return this.repo.transaction(() =>
      this.issueInvoiceInternal(actorId, invoiceId),
    );
  }

  async recordInvoicePayment(
    actorId: string,
    invoiceId: string,
    input: {
      method?: string;
      reference?: string | null;
      note?: string | null;
      amountMinor?: number;
    } = {},
  ): Promise<Invoice> {
    await this.assertInvoiceUnlocked(actorId, invoiceId, "pay");
    return this.repo.transaction(() =>
      this.recordInvoicePaymentInternal(actorId, invoiceId, input),
    );
  }

  async voidInvoice(actorId: string, invoiceId: string): Promise<Invoice> {
    await this.assertInvoiceUnlocked(actorId, invoiceId, "void");
    return this.repo.transaction(() =>
      this.voidInvoiceInternal(actorId, invoiceId),
    );
  }

  async createCreditNote(
    actorId: string,
    invoiceId: string,
    input: { amountMinor: number; reason: string },
  ): Promise<{ creditNote: CreditNote; invoice: Invoice }> {
    await this.assertInvoiceUnlocked(actorId, invoiceId, "credit-note");
    return this.repo.transaction(() =>
      this.createCreditNoteInternal(actorId, invoiceId, input),
    );
  }

  /**
   * Admin: generate the invoice for the merchant's current period
   * (or an explicit period). Idempotent per period: a second call
   * returns the existing non-void invoice.
   */
  async generateInvoice(
    actorId: string,
    merchantId: string,
    input: {
      periodStart?: string;
      periodEnd?: string;
      draft?: boolean;
    } = {},
  ): Promise<Invoice> {
    const actor = await this.requirePlatformAdmin(actorId);
    await this.requireMerchant(merchantId);
    const subscription = await this.refreshSubscription(merchantId);
    if (!subscription) {
      throw new NotFoundError("Merchant has no subscription to invoice");
    }
    const periodStart = input.periodStart ?? subscription.currentPeriodStart;
    const periodEnd = input.periodEnd ?? subscription.currentPeriodEnd;
    if (
      Number.isNaN(Date.parse(periodStart)) ||
      Number.isNaN(Date.parse(periodEnd)) ||
      Date.parse(periodEnd) <= Date.parse(periodStart)
    ) {
      throw new ValidationError("Invoice period end must be after start");
    }
    // Wave 4 period lock (audited on block, before any write).
    await this.assertInvoicePeriodOpen(
      actor.id,
      merchantId,
      periodStart,
      periodEnd,
      "create",
      null,
    );
    // Invoice + audit commit together (G-02); the refresh above
    // already committed as its own system transition.
    return this.repo.transaction(async () => {
      const invoice = await this.createInvoiceInternal(subscription, {
        periodStart,
        periodEnd,
        status: input.draft ? "draft" : "issued",
      });
      await this.recordAudit({
        merchantId,
        actorId: actor.id,
        action: "invoice_generated",
        orderId: null,
        driverId: null,
        amountMinor: invoice.totalMinor,
        note: invoice.number,
        at: this.now(),
      });
      return invoice;
    });
  }

  private async issueInvoiceInternal(actorId: string, invoiceId: string): Promise<Invoice> {
    const actor = await this.requirePlatformAdmin(actorId);
    const invoice = await this.requireInvoice(invoiceId);
    if (invoice.status !== "draft") {
      throw new ValidationError(
        `Only a draft invoice can be issued (status: ${invoice.status})`,
      );
    }
    const at = this.now();
    const updated: Invoice = {
      ...invoice,
      status: "issued",
      issuedAt: at,
      dueAt: addDays(invoice.periodStart, 7),
      updatedAt: at,
    };
    await this.repo.updateInvoice(updated);
    await this.recordAudit({
      merchantId: invoice.merchantId,
      actorId: actor.id,
      action: "invoice_issued",
      orderId: null,
      driverId: null,
      amountMinor: invoice.totalMinor,
      note: invoice.number,
      at,
    });
    await this.enqueueWebhookEvent(
      invoice.merchantId, "invoice.issued",
      this.webhookInvoiceData(updated), at,
    );
    return updated;
  }

  /**
   * Records a manual payment (bank transfer etc.) until a payment
   * gateway is chosen. Wave 2 (G-29): `amountMinor` may be a
   * partial payment — the invoice becomes partially_paid (or stays
   * overdue past dueAt) until payments + credits cover the total;
   * omitted amount pays the full remaining balance (legacy).
   * Overpayment is rejected. Fully paying the current period's
   * invoice moves a past_due subscription back to active.
   */
  private async recordInvoicePaymentInternal(
    actorId: string,
    invoiceId: string,
    input: {
      method?: string;
      reference?: string | null;
      note?: string | null;
      amountMinor?: number;
    } = {},
  ): Promise<Invoice> {
    const actor = await this.requirePlatformAdmin(actorId);
    const invoice = await this.requireInvoice(invoiceId);
    if (invoice.status === "paid") {
      throw new ValidationError("Invoice is already paid");
    }
    if (invoice.status === "void") {
      throw new ValidationError("A void invoice cannot be paid");
    }
    if (invoice.status === "draft") {
      throw new ValidationError("Issue the invoice before recording payment");
    }
    const balance = invoiceBalanceMinor(invoice);
    const amountMinor = input.amountMinor ?? balance;
    if (
      !Number.isInteger(amountMinor) ||
      amountMinor < 0 ||
      (amountMinor === 0 && balance > 0)
    ) {
      throw new ValidationError(
        "amountMinor must be a positive integer (minor units)",
      );
    }
    if (amountMinor > balance) {
      throw new DomainError(
        "INVOICE_OVERPAYMENT",
        `Payment ${amountMinor} exceeds invoice balance ${balance}`,
        {
          messageAr: "المبلغ يتجاوز المتبقي على الفاتورة.",
          details: { balanceMinor: balance },
        },
      );
    }
    const at = this.now();
    const method =
      optionalText(input.method, "method", LIMITS.paymentMethod) ??
      "manual_transfer";
    const reference = optionalText(
      input.reference,
      "reference",
      LIMITS.paymentReference,
    );
    const note = optionalText(input.note, "note", LIMITS.invoiceNote);
    const payments = [
      ...(invoice.payments ?? []),
      {
        id: this.idGen(),
        amountMinor,
        method,
        reference,
        note,
        recordedBy: actor.id,
        at,
      },
    ];
    const amountPaidMinor =
      (invoice.amountPaidMinor ??
        (invoice.payments ?? []).reduce(
          (sum, payment) => sum + payment.amountMinor,
          0,
        )) + amountMinor;
    const settled =
      amountPaidMinor +
        (invoice.amountCreditedMinor ?? 0) -
        (invoice.amountRefundedMinor ?? 0) >=
      invoice.totalMinor;
    const overdue =
      !settled &&
      invoice.dueAt !== null &&
      Date.parse(invoice.dueAt) < Date.parse(at);
    const updated: Invoice = {
      ...invoice,
      status: settled ? "paid" : overdue ? "overdue" : "partially_paid",
      payments,
      amountPaidMinor,
      amountCreditedMinor: invoice.amountCreditedMinor ?? 0,
      paidAt: settled ? at : invoice.paidAt,
      paymentMethod: method,
      paymentReference: reference,
      note: note ?? invoice.note,
      updatedAt: at,
    };
    await this.repo.updateInvoice(updated);
    if (settled) {
      const subscription = await this.repo.getSubscriptionByMerchant(
        invoice.merchantId,
      );
      if (
        subscription &&
        subscription.status === "past_due" &&
        invoice.periodStart === subscription.currentPeriodStart
      ) {
        const revived = {
          ...subscription,
          status: "active" as const,
          updatedAt: at,
        };
        await this.repo.updateSubscription(revived);
        await this.enqueueWebhookEvent(
          invoice.merchantId, "subscription.status_changed",
          this.webhookSubscriptionData(revived, {
            previousStatus: "past_due",
          }),
          at,
        );
      }
    }
    await this.recordAudit({
      merchantId: invoice.merchantId,
      actorId: actor.id,
      action: "invoice_paid",
      orderId: null,
      driverId: null,
      amountMinor,
      note: `${invoice.number} via ${method}`,
      beforeSummary: `status=${invoice.status} balance=${balance}`,
      afterSummary:
        `status=${updated.status} balance=${invoiceBalanceMinor(updated)}`,
      at,
    });
    await this.enqueueWebhookEvent(
      invoice.merchantId, "invoice.payment_recorded",
      this.webhookInvoiceData(updated, {
        payment: { amountMinor, method, at },
      }),
      at,
    );
    if (settled) {
      await this.enqueueWebhookEvent(
        invoice.merchantId, "invoice.paid",
        this.webhookInvoiceData(updated), at,
      );
    }
    return updated;
  }

  private async voidInvoiceInternal(actorId: string, invoiceId: string): Promise<Invoice> {
    const actor = await this.requirePlatformAdmin(actorId);
    const invoice = await this.requireInvoice(invoiceId);
    if (invoice.status === "paid") {
      throw new ValidationError("A paid invoice cannot be voided");
    }
    if (invoice.status === "void") {
      throw new ValidationError("Invoice is already void");
    }
    if (invoiceSettledMinor(invoice) > 0) {
      throw new ValidationError(
        "An invoice with payments or credit notes cannot be voided",
      );
    }
    const at = this.now();
    const updated: Invoice = { ...invoice, status: "void", updatedAt: at };
    await this.repo.updateInvoice(updated);
    await this.recordAudit({
      merchantId: invoice.merchantId,
      actorId: actor.id,
      action: "invoice_voided",
      orderId: null,
      driverId: null,
      amountMinor: invoice.totalMinor,
      note: invoice.number,
      beforeSummary: `status=${invoice.status}`,
      afterSummary: "status=void",
      at,
    });
    await this.enqueueWebhookEvent(
      invoice.merchantId, "invoice.voided",
      this.webhookInvoiceData(updated, { previousStatus: invoice.status }),
      at,
    );
    return updated;
  }

  /**
   * Dunning sweep (G-29): issued/partially_paid invoices past
   * dueAt with a balance become overdue; a reminder is recorded
   * (audit + invoice dunning fields — the notification outbox is
   * order-scoped, so billing reminders are not faked into it) at
   * most once per reminderIntervalDays per invoice.
   */
  async sweepInvoiceDunning(
    actorId: string,
    options: { now?: string; reminderIntervalDays?: number } = {},
  ): Promise<{
    checked: number;
    markedOverdue: string[];
    reminders: string[];
  }> {
    const actor = await this.requirePlatformAdmin(actorId);
    const at = options.now ?? this.now();
    const nowMs = Date.parse(at);
    if (!Number.isFinite(nowMs)) {
      throw new ValidationError("now must be a valid ISO-8601 timestamp");
    }
    const intervalDays = options.reminderIntervalDays ?? 3;
    if (
      !Number.isInteger(intervalDays) ||
      intervalDays < 0 ||
      intervalDays > 365
    ) {
      throw new ValidationError(
        "reminderIntervalDays must be an integer between 0 and 365",
      );
    }
    const invoices = await this.repo.listInvoices();
    const markedOverdue: string[] = [];
    const reminders: string[] = [];
    for (const invoice of invoices) {
      if (
        invoice.status !== "issued" &&
        invoice.status !== "partially_paid" &&
        invoice.status !== "overdue"
      ) {
        continue;
      }
      if (
        invoice.dueAt === null ||
        Date.parse(invoice.dueAt) >= nowMs ||
        invoiceBalanceMinor(invoice) <= 0
      ) {
        continue;
      }
      const wasOverdue = invoice.status === "overdue";
      const lastReminder = invoice.lastDunningReminderAt
        ? Date.parse(invoice.lastDunningReminderAt)
        : null;
      const reminderDue =
        lastReminder === null ||
        nowMs - lastReminder >= intervalDays * 24 * 60 * 60 * 1000;
      if (wasOverdue && !reminderDue) continue;
      const updated: Invoice = {
        ...invoice,
        status: "overdue",
        overdueAt: invoice.overdueAt ?? at,
        lastDunningReminderAt: reminderDue
          ? at
          : (invoice.lastDunningReminderAt ?? null),
        dunningReminderCount:
          (invoice.dunningReminderCount ?? 0) + (reminderDue ? 1 : 0),
        updatedAt: at,
      };
      await this.repo.updateInvoice(updated);
      if (!wasOverdue) {
        markedOverdue.push(invoice.id);
        await this.recordAudit({
          merchantId: invoice.merchantId,
          actorId: actor.id,
          action: "invoice_overdue",
          orderId: null,
          driverId: null,
          amountMinor: invoiceBalanceMinor(invoice),
          note: invoice.number,
          beforeSummary: `status=${invoice.status}`,
          afterSummary: "status=overdue",
          at,
        });
        await this.enqueueWebhookEvent(
          invoice.merchantId, "invoice.overdue",
          this.webhookInvoiceData(updated, {
            previousStatus: invoice.status,
          }),
          at,
        );
      }
      if (reminderDue) {
        reminders.push(invoice.id);
        await this.recordAudit({
          merchantId: invoice.merchantId,
          actorId: actor.id,
          action: "invoice_dunning_reminder",
          orderId: null,
          driverId: null,
          amountMinor: invoiceBalanceMinor(invoice),
          note: `${invoice.number} reminder #${updated.dunningReminderCount}`,
          at,
        });
      }
    }
    return { checked: invoices.length, markedOverdue, reminders };
  }

  /**
   * Issues a credit note against an invoice and applies it to the
   * balance immediately (G-29). Append-only; never exceeds the
   * balance; covering the balance settles the invoice as paid.
   */
  private async createCreditNoteInternal(
    actorId: string,
    invoiceId: string,
    input: { amountMinor: number; reason: string },
  ): Promise<{ creditNote: CreditNote; invoice: Invoice }> {
    const actor = await this.requirePlatformAdmin(actorId);
    const invoice = await this.requireInvoice(invoiceId);
    if (
      invoice.status === "draft" ||
      invoice.status === "void" ||
      invoice.status === "paid"
    ) {
      throw new ValidationError(
        `Credit notes apply to issued invoices (status: ${invoice.status})`,
      );
    }
    const reason = requireText(input.reason, "reason", LIMITS.reason);
    const balance = invoiceBalanceMinor(invoice);
    if (
      !Number.isInteger(input.amountMinor) ||
      input.amountMinor <= 0 ||
      input.amountMinor > balance
    ) {
      throw new ValidationError(
        `amountMinor must be a positive integer no greater than the invoice balance (${balance})`,
      );
    }
    const at = this.now();
    const all = await this.repo.listCreditNotes();
    const prefix = `CN-${at.slice(0, 4)}${at.slice(5, 7)}-`;
    let sequence =
      all.filter((note) => note.number.startsWith(prefix)).length + 1;
    let number = `${prefix}${String(sequence).padStart(4, "0")}`;
    while (all.some((note) => note.number === number)) {
      sequence += 1;
      number = `${prefix}${String(sequence).padStart(4, "0")}`;
    }
    const creditNote: CreditNote = {
      id: this.idGen(),
      number,
      merchantId: invoice.merchantId,
      invoiceId: invoice.id,
      amountMinor: input.amountMinor,
      reason,
      status: "applied",
      createdBy: actor.id,
      createdAt: at,
      appliedAt: at,
    };
    await this.repo.insertCreditNote(creditNote);
    const amountCreditedMinor =
      (invoice.amountCreditedMinor ?? 0) + input.amountMinor;
    const settled =
      (invoice.amountPaidMinor ?? 0) + amountCreditedMinor >=
      invoice.totalMinor;
    const updated: Invoice = {
      ...invoice,
      amountCreditedMinor,
      status: settled ? "paid" : invoice.status,
      paidAt: settled ? at : invoice.paidAt,
      updatedAt: at,
    };
    await this.repo.updateInvoice(updated);
    await this.recordAudit({
      merchantId: invoice.merchantId,
      actorId: actor.id,
      action: "credit_note_issued",
      orderId: null,
      driverId: null,
      amountMinor: input.amountMinor,
      note: `${number} on ${invoice.number}: ${reason}`,
      beforeSummary: `balance=${balance}`,
      afterSummary: `balance=${invoiceBalanceMinor(updated)} status=${updated.status}`,
      at,
    });
    await this.enqueueWebhookEvent(
      invoice.merchantId, "invoice.credit_note_issued",
      this.webhookInvoiceData(updated, {
        creditNote: {
          id: creditNote.id,
          number: creditNote.number,
          amountMinor: creditNote.amountMinor,
          status: creditNote.status,
          createdAt: creditNote.createdAt,
          appliedAt: creditNote.appliedAt,
        },
      }),
      at,
    );
    if (settled) {
      await this.enqueueWebhookEvent(
        invoice.merchantId, "invoice.paid",
        this.webhookInvoiceData(updated), at,
      );
    }
    return { creditNote, invoice: updated };
  }

  /** Alias: creating a credit note applies it (see createCreditNote). */
  async applyCreditNote(
    actorId: string,
    invoiceId: string,
    input: { amountMinor: number; reason: string },
  ): Promise<{ creditNote: CreditNote; invoice: Invoice }> {
    return this.createCreditNote(actorId, invoiceId, input);
  }

  async listCreditNotes(
    actorId: string,
    merchantId: string,
  ): Promise<CreditNote[]> {
    await this.requireManagerOrPlatformAdmin(actorId, merchantId, { allowSuspended: true });
    return this.repo.listCreditNotesByMerchant(merchantId);
  }

  private async requireInvoice(invoiceId: string): Promise<Invoice> {
    const invoice = await this.repo.getInvoice(invoiceId);
    if (!invoice) {
      throw new NotFoundError(`Invoice ${invoiceId} not found`);
    }
    return invoice;
  }

  /** Merchant's own invoices (manager) or platform admin. */
  async listMerchantInvoices(
    actorId: string,
    merchantId: string,
  ): Promise<Invoice[]> {
    await this.requireManagerOrPlatformAdmin(actorId, merchantId, { allowSuspended: true });
    return this.repo.listInvoicesByMerchant(merchantId);
  }

  async getMerchantInvoice(
    actorId: string,
    merchantId: string,
    invoiceId: string,
  ): Promise<Invoice> {
    await this.requireManagerOrPlatformAdmin(actorId, merchantId, { allowSuspended: true });
    const invoice = await this.requireInvoice(invoiceId);
    if (invoice.merchantId !== merchantId) {
      throw new TenantIsolationError(
        "Invoice belongs to a different merchant",
      );
    }
    return invoice;
  }

  async adminListInvoices(actorId: string): Promise<Invoice[]> {
    await this.requirePlatformAdmin(actorId);
    return this.repo.listInvoices();
  }

  // ---- data rights & retention (Wave 2, G-30) ------------------------

  async createDataRequest(
    actorId: string,
    merchantId: string,
    input: {
      type: DataRequestType;
      subjectRef: string;
      description?: string | null;
    },
  ): Promise<DataRequest> {
    const actor = await this.requireMerchantManager(actorId, merchantId, { allowSuspended: true });
    if (!["export", "delete", "correct"].includes(input.type)) {
      throw new ValidationError(
        'type must be one of: export, delete, correct',
      );
    }
    const at = this.now();
    const request: DataRequest = {
      id: this.idGen(),
      merchantId,
      type: input.type,
      subjectRef: requireText(input.subjectRef, "subjectRef", LIMITS.subjectRef),
      description: optionalText(
        input.description,
        "description",
        LIMITS.note,
      ),
      status: "pending",
      requestedBy: actor.id,
      requestedAt: at,
      decidedBy: null,
      decidedAt: null,
      decisionNote: null,
      completedAt: null,
      anonymizedOrders: 0,
    };
    await this.repo.insertDataRequest(request);
    await this.recordAudit({
      merchantId,
      actorId: actor.id,
      action: "data_request_created",
      orderId: null,
      driverId: null,
      amountMinor: null,
      note: `${request.type} for ${request.subjectRef}`,
      afterSummary: "status=pending",
      at,
    });
    await this.enqueueWebhookEvent(
      merchantId, "data_request.created",
      this.webhookDataRequestData(request), at,
    );
    return request;
  }

  async listDataRequests(
    actorId: string,
    merchantId: string,
  ): Promise<DataRequest[]> {
    await this.requireMerchantManager(actorId, merchantId, { allowSuspended: true });
    return this.repo.listDataRequestsByMerchant(merchantId);
  }

  /**
   * Data-request workflow: pending -> in_review -> completed /
   * rejected (pending may also complete/reject directly). Terminal
   * states are final. Completing an export returns the merchant
   * data bundle; completing a delete anonymizes customer PII
   * (name/phone/addresses) on TERMINAL orders matching subjectRef
   * as customer phone — money, audit, and order records themselves
   * are never deleted. Correct requests complete with a decision
   * note describing the correction made through normal edit paths.
   */
  async updateDataRequestStatus(
    actorId: string,
    merchantId: string,
    requestId: string,
    input: { status: DataRequestStatus; note?: string | null },
  ): Promise<{ request: DataRequest; exportBundle?: unknown }> {
    const actor = await this.requireMerchantManager(actorId, merchantId, { allowSuspended: true });
    const request = await this.repo.getDataRequest(requestId);
    if (!request) {
      throw new NotFoundError(`Data request ${requestId} not found`);
    }
    if (request.merchantId !== merchantId) {
      throw new TenantIsolationError(
        "Data request belongs to a different merchant",
      );
    }
    const allowed: Record<DataRequestStatus, DataRequestStatus[]> = {
      pending: ["in_review", "completed", "rejected"],
      in_review: ["completed", "rejected"],
      completed: [],
      rejected: [],
    };
    if (!allowed[request.status].includes(input.status)) {
      throw new ValidationError(
        `Data request cannot move from ${request.status} to ${input.status}`,
      );
    }
    const at = this.now();
    const note = optionalText(input.note, "note", LIMITS.note);
    let exportBundle: unknown;
    let anonymizedOrders = request.anonymizedOrders ?? 0;
    if (input.status === "completed" && request.type === "export") {
      exportBundle = await this.merchantDataBundle(merchantId, at);
    }
    if (input.status === "completed" && request.type === "delete") {
      const orders = await this.repo.listOrdersByMerchant(merchantId);
      for (const order of orders) {
        const terminal =
          order.status === "delivered" ||
          order.status === "returned" ||
          order.status === "cancelled";
        if (!terminal || order.customerPhone !== request.subjectRef) {
          continue;
        }
        await this.repo.updateOrder({
          ...order,
          customerName: "[deleted]",
          customerPhone: "[deleted]",
          pickupAddress: "[deleted]",
          dropoffAddress: "[deleted]",
          pickupLocation: null,
          dropoffLocation: null,
          updatedAt: at,
        });
        anonymizedOrders += 1;
      }
    }
    const updated: DataRequest = {
      ...request,
      status: input.status,
      decidedBy: actor.id,
      decidedAt: at,
      decisionNote: note ?? request.decisionNote,
      completedAt: input.status === "completed" ? at : request.completedAt,
      anonymizedOrders,
    };
    await this.repo.updateDataRequest(updated);
    await this.recordAudit({
      merchantId,
      actorId: actor.id,
      action: "data_request_updated",
      orderId: null,
      driverId: null,
      amountMinor: null,
      note: `${request.type} for ${request.subjectRef}`,
      beforeSummary: `status=${request.status}`,
      afterSummary:
        `status=${updated.status}` +
        (request.type === "delete"
          ? ` anonymizedOrders=${anonymizedOrders}`
          : ""),
      at,
    });
    await this.enqueueWebhookEvent(
      merchantId, "data_request.status_changed",
      this.webhookDataRequestData(updated, request.status), at,
    );
    return exportBundle === undefined
      ? { request: updated }
      : { request: updated, exportBundle };
  }

  /** Secret-free merchant data bundle (G-30). */
  private async merchantDataBundle(merchantId: string, at: string) {
    const merchant = await this.requireMerchant(merchantId);
    const orders = await this.repo.listOrdersByMerchant(merchantId);
    const notifications =
      await this.repo.listNotificationsByMerchant(merchantId);
    const apiKeys = await this.repo.listApiKeysByMerchant(merchantId);
    const webhooks =
      await this.repo.listWebhookEndpointsByMerchant(merchantId);
    const deliveries = (
      await this.repo.listWebhookDeliveries()
    ).filter((delivery) => delivery.merchantId === merchantId);
    return {
      exportedAt: at,
      merchant,
      users: await this.repo.listUsersByMerchant(merchantId),
      drivers: await this.repo.listDriversByMerchant(merchantId),
      zones: await this.repo.listZonesByMerchant(merchantId),
      branches: await this.repo.listBranchesByMerchant(merchantId),
      // Tracking tokens and confirmation-code hashes are secrets
      // and never leave in an export.
      orders: orders.map(
        ({ trackingToken: _t, confirmationCodeHash: _h, ...order }) => order,
      ),
      orderEvents: await this.repo.listOrderEventsByMerchant(merchantId),
      returns: await this.repo.listOrderReturnsByMerchant(merchantId),
      codCollections:
        await this.repo.listCodCollectionsByMerchant(merchantId),
      codHandovers: await this.repo.listCodHandoversByMerchant(merchantId),
      cashAdjustments:
        await this.repo.listCashAdjustmentsByMerchant(merchantId),
      debtCollections:
        await this.repo.listDebtCollectionsByMerchant(merchantId),
      debtWriteOffs: await this.repo.listDebtWriteOffsByMerchant(merchantId),
      notifications: notifications.map((notification) => ({
        ...notification,
        payload: redactNotificationPayload(notification.payload),
      })),
      subscription: await this.repo.getSubscriptionByMerchant(merchantId),
      invoices: await this.repo.listInvoicesByMerchant(merchantId),
      creditNotes: await this.repo.listCreditNotesByMerchant(merchantId),
      apiKeys: apiKeys.map(apiKeyView),
      webhookEndpoints: webhooks.map(webhookEndpointView),
      webhookDeliveries: deliveries,
      auditEntries: await this.repo.listAuditEntriesByMerchant(merchantId),
      dataRequests: await this.repo.listDataRequestsByMerchant(merchantId),
      driverLocations: await this.repo.listDriverLocations(merchantId),
      driverLocationHistory:
        await this.repo.listDriverLocationPingsByMerchant(merchantId),
      consumerInbox:
        await this.repo.listConsumerInboxEntriesByMerchant(merchantId),
      geofenceArrivals: (
        await Promise.all(
          orders.map((order) =>
            this.repo.listGeofenceArrivals(merchantId, order.id),
          ),
        )
      ).flat(),
    };
  }

  /**
   * Merchant data export (manager own merchant, or platform
   * admin). Contains no secrets: no tracking tokens, confirmation
   * hashes, API-key hashes, webhook secrets, or notification
   * secret payload values.
   */
  async exportMerchantData(actorId: string, merchantId: string) {
    const actor = await this.requireManagerOrPlatformAdmin(
      actorId,
      merchantId, { allowSuspended: true },
    );
    const at = this.now();
    const bundle = await this.merchantDataBundle(merchantId, at);
    await this.recordAudit({
      merchantId,
      actorId: actor.id,
      action: "merchant_data_exported",
      orderId: null,
      driverId: null,
      amountMinor: null,
      note: `${bundle.orders.length} orders`,
      at,
    });
    return bundle;
  }

  /**
   * Retention purge (G-30), dry-run by default. Manager purges own
   * merchant; admin may purge one merchant or all (merchantId
   * omitted). Eligible: terminal notifications and webhook
   * deliveries older than their retention, secrets scrubbed from
   * any remaining notification payloads past retention, and stale
   * driver locations. Pending outbox rows are never deleted (only
   * secret-scrubbed once past retention). Money, audit, and order
   * records are never purged. Wave 4: expired password-reset /
   * email-verification tokens are purged through the injected auth
   * store hook (merchant-scoped by that merchant's user ids);
   * without a hook the count stays an honest 0 and
   * authTokenPurgeConfigured is false.
   */
  async runRetentionPurge(
    actorId: string,
    merchantId?: string,
    options: {
      dryRun?: boolean;
      now?: string;
      notificationDays?: number;
      driverLocationDays?: number;
      webhookDeliveryDays?: number;
    } = {},
  ): Promise<RetentionPurgeResult> {
    const actor =
      merchantId !== undefined
        ? await this.requireManagerOrPlatformAdmin(actorId, merchantId)
        : await this.requirePlatformAdmin(actorId);
    const dryRun = options.dryRun !== false;
    const at = options.now ?? this.now();
    const nowMs = Date.parse(at);
    if (!Number.isFinite(nowMs)) {
      throw new ValidationError("now must be a valid ISO-8601 timestamp");
    }
    const days = (
      value: number | undefined,
      fallback: number,
      field: string,
    ) => {
      const resolved = value ?? fallback;
      if (!Number.isInteger(resolved) || resolved < 0 || resolved > 3650) {
        throw new ValidationError(
          `${field} must be an integer between 0 and 3650`,
        );
      }
      return resolved;
    };
    const notificationCutoff =
      nowMs -
      days(
        options.notificationDays,
        RETENTION_DEFAULTS.notificationDays,
        "notificationDays",
      ) *
        86_400_000;
    const locationCutoff =
      nowMs -
      days(
        options.driverLocationDays,
        RETENTION_DEFAULTS.driverLocationDays,
        "driverLocationDays",
      ) *
        86_400_000;
    const webhookCutoff =
      nowMs -
      days(
        options.webhookDeliveryDays,
        RETENTION_DEFAULTS.webhookDeliveryDays,
        "webhookDeliveryDays",
      ) *
        86_400_000;
    const inScope = (rowMerchantId: string) =>
      merchantId === undefined || rowMerchantId === merchantId;

    let notificationsDeleted = 0;
    let notificationSecretsScrubbed = 0;
    for (const notification of await this.repo.listNotifications()) {
      if (!inScope(notification.merchantId)) continue;
      const hasSecret = Object.keys(notification.payload).some((key) =>
        /code|token|secret|password/i.test(key),
      );
      const expired = Date.parse(notification.createdAt) < notificationCutoff;
      if (expired && notification.status !== "pending") {
        notificationsDeleted += 1;
        if (!dryRun) await this.repo.deleteNotification(notification.id);
      } else if (expired && hasSecret) {
        notificationSecretsScrubbed += 1;
        if (!dryRun) {
          const payload = { ...notification.payload };
          for (const key of Object.keys(payload)) {
            if (/code|token|secret|password/i.test(key)) delete payload[key];
          }
          await this.repo.updateNotification({ ...notification, payload });
        }
      }
    }
    let driverLocationsDeleted = 0;
    for (const location of await this.repo.listDriverLocations(merchantId)) {
      if (Date.parse(location.at) < locationCutoff) {
        driverLocationsDeleted += 1;
        if (!dryRun) await this.repo.deleteDriverLocation(location.driverId);
      }
    }
    // Wave 9: retained ping history shares the driver-location
    // retention knob (proposal default 7 days) and dry-run rule.
    let driverLocationHistoryDeleted = 0;
    for (const ping of await this.repo.listDriverLocationPingsByMerchant(merchantId)) {
      if (Date.parse(ping.at) < locationCutoff) {
        driverLocationHistoryDeleted += 1;
        if (!dryRun) await this.repo.deleteDriverLocationPing(ping.id);
      }
    }
    let webhookDeliveriesDeleted = 0;
    for (const delivery of await this.repo.listWebhookDeliveries()) {
      if (!inScope(delivery.merchantId)) continue;
      if (
        delivery.status !== "pending" &&
        Date.parse(delivery.createdAt) < webhookCutoff
      ) {
        webhookDeliveriesDeleted += 1;
        if (!dryRun) await this.repo.deleteWebhookDelivery(delivery.id);
      }
    }
    let authTokensByPurpose = { passwordReset: 0, emailVerification: 0 };
    const authTokenPurgeConfigured = this.authTokenRetention !== null;
    if (this.authTokenRetention) {
      const userIds =
        merchantId === undefined
          ? null
          : (await this.repo.listUsersByMerchant(merchantId)).map(
              (user) => user.id,
            );
      authTokensByPurpose = await this.authTokenRetention({
        dryRun,
        nowMs,
        userIds,
      });
    }
    const authTokensPurged =
      authTokensByPurpose.passwordReset +
      authTokensByPurpose.emailVerification;
    const result: RetentionPurgeResult = {
      dryRun,
      merchantId: merchantId ?? null,
      at,
      notificationsDeleted,
      notificationSecretsScrubbed,
      driverLocationsDeleted,
      driverLocationHistoryDeleted,
      webhookDeliveriesDeleted,
      authTokensPurged,
      authTokensByPurpose,
      authTokenPurgeConfigured,
      protectedRecordsPurged: 0,
    };
    if (!dryRun) {
      await this.recordAudit({
        merchantId: merchantId ?? null,
        actorId: actor.id,
        action: "retention_purge_run",
        orderId: null,
        driverId: null,
        amountMinor: null,
        note:
          `notifications=${notificationsDeleted} ` +
          `secretsScrubbed=${notificationSecretsScrubbed} ` +
          `locations=${driverLocationsDeleted} ` +
          `locationHistory=${driverLocationHistoryDeleted} ` +
          `webhookDeliveries=${webhookDeliveriesDeleted} ` +
          `authTokens=${authTokensPurged}`,
        at,
      });
    }
    return result;
  }

  // ---- merchant settings (Phase F) -----------------------------------

  async getMerchantSettings(
    actorId: string,
    merchantId: string,
  ): Promise<{
    merchant: Merchant;
    profile: MerchantProfile;
    notificationPreferences: MerchantNotificationPreferences;
    timezone: string;
    /** Wave 9: proposal default 150, 0 = geofence off. */
    geofenceRadiusMeters: number;
  }> {
    const actor = await this.requireActor(actorId);
    const merchant = await this.requireMerchant(merchantId);
    if (actor.role !== "platform_admin") {
      await this.requireMerchantMember(actorId, merchantId, { allowSuspended: true });
      if (actor.role === "driver") {
        throw new ForbiddenError("Drivers cannot read merchant settings");
      }
    }
    return {
      merchant,
      profile: merchantProfile(merchant),
      notificationPreferences: merchantNotificationPreferences(merchant),
      timezone: merchantTimezone(merchant),
      geofenceRadiusMeters: merchantGeofenceRadiusMeters(merchant),
    };
  }

  /** Manager-only settings update; unknown preference keys rejected. */
  async updateMerchantSettings(
    actorId: string,
    merchantId: string,
    input: {
      name?: string;
      phone?: string | null;
      city?: string | null;
      logoUrl?: string | null;
      /** Tax identity (Wave 3, G-31 preparation). */
      legalName?: string | null;
      vatNumber?: string | null;
      commercialRegistrationNumber?: string | null;
      notificationPreferences?: Partial<MerchantNotificationPreferences>;
      /** IANA timezone for report days (G-14). */
      timezone?: string;
      /** Wave 9 geofence radius meters; 0 = off, max 10000. */
      geofenceRadiusMeters?: number;
    },
  ): Promise<Merchant> {
    const actor = await this.requireMerchantManager(actorId, merchantId);
    const merchant = await this.requireMerchant(merchantId);
    const profile = merchantProfile(merchant);
    if (input.phone !== undefined) {
      profile.phone =
        input.phone === null ? null : requirePhone(input.phone);
    }
    if (input.city !== undefined) {
      profile.city = optionalText(input.city, "city", LIMITS.city);
    }
    if (input.logoUrl !== undefined) {
      profile.logoUrl = requireLogoUrl(input.logoUrl);
    }
    if (input.legalName !== undefined) {
      profile.legalName = optionalText(input.legalName, "legalName", 200);
    }
    if (input.vatNumber !== undefined) {
      const vatNumber = optionalText(input.vatNumber, "vatNumber", 20);
      if (vatNumber !== null && !isPlausibleSaudiVatNumber(vatNumber)) {
        throw new ValidationError(
          "vatNumber must be 15 digits starting and ending with 3",
        );
      }
      profile.vatNumber = vatNumber;
    }
    if (input.commercialRegistrationNumber !== undefined) {
      const cr = optionalText(
        input.commercialRegistrationNumber,
        "commercialRegistrationNumber",
        20,
      );
      if (cr !== null && !/^\d{10}$/.test(cr)) {
        throw new ValidationError(
          "commercialRegistrationNumber must be 10 digits",
        );
      }
      profile.commercialRegistrationNumber = cr;
    }
    const prefs = merchantNotificationPreferences(merchant);
    if (input.notificationPreferences !== undefined) {
      const given = input.notificationPreferences;
      if (given === null || typeof given !== "object" || Array.isArray(given)) {
        throw new ValidationError("notificationPreferences must be an object");
      }
      for (const key of Object.keys(given)) {
        if (key !== "customerOrderUpdates" && key !== "merchantOutcomeAlerts") {
          throw new ValidationError(
            `Unknown notification preference: ${key}`,
          );
        }
        const value = (given as Record<string, unknown>)[key];
        if (typeof value !== "boolean") {
          throw new ValidationError(`${key} must be a boolean`);
        }
        prefs[key as keyof MerchantNotificationPreferences] = value;
      }
    }
    if (
      input.geofenceRadiusMeters !== undefined &&
      (!Number.isInteger(input.geofenceRadiusMeters) ||
        input.geofenceRadiusMeters < 0 ||
        input.geofenceRadiusMeters > MAX_GEOFENCE_RADIUS_METERS)
    ) {
      throw new ValidationError(
        `geofenceRadiusMeters must be an integer between 0 and ${MAX_GEOFENCE_RADIUS_METERS}`,
      );
    }
    const updated: Merchant = {
      ...merchant,
      geofenceRadiusMeters:
        input.geofenceRadiusMeters ?? merchant.geofenceRadiusMeters,
      name:
        input.name === undefined
          ? merchant.name
          : requireText(input.name, "name", LIMITS.merchantName),
      timezone:
        input.timezone === undefined
          ? merchantTimezone(merchant)
          : requireTimezone(input.timezone),
      profile,
      notificationPreferences: prefs,
    };
    await this.repo.updateMerchant(updated);
    if (
      input.geofenceRadiusMeters !== undefined &&
      input.geofenceRadiusMeters !== merchantGeofenceRadiusMeters(merchant)
    ) {
      await this.recordAudit({
        merchantId,
        actorId: actor.id,
        action: "merchant_settings_updated",
        orderId: null,
        driverId: null,
        amountMinor: null,
        note: `geofenceRadiusMeters=${input.geofenceRadiusMeters}`,
        beforeSummary: `geofenceRadiusMeters=${merchantGeofenceRadiusMeters(merchant)}`,
        afterSummary: `geofenceRadiusMeters=${input.geofenceRadiusMeters}`,
        at: this.now(),
      });
    }
    return updated;
  }

  // ---- onboarding wizard progress (Wave 6) ---------------------------
  // Progress lives on the merchant record (settings has no free-form
  // store), so the wizard resumes on any device. Manager-only: the
  // steps create branches/zones/drivers/pricing, all manager actions.

  async getOnboardingProgress(
    actorId: string,
    merchantId: string,
  ): Promise<MerchantOnboarding> {
    await this.requireMerchantManager(actorId, merchantId, { allowSuspended: true });
    const merchant = await this.requireMerchant(merchantId);
    return merchantOnboarding(merchant);
  }

  /**
   * Partial progress update. Unknown steps/statuses are rejected.
   * Completion is derived: once no step is pending, completedAt is
   * stamped (unless already stamped); reopening a step clears it.
   * `completed: true` finishes early (remaining steps stay pending
   * in the record but the wizard counts as completed); `reset: true`
   * returns every step to pending. `dismissed` toggles the reminder
   * banner only.
   */
  async updateOnboardingProgress(
    actorId: string,
    merchantId: string,
    input: {
      steps?: Partial<Record<OnboardingStep, OnboardingStepStatus>>;
      currentStep?: OnboardingStep | null;
      completed?: boolean;
      dismissed?: boolean;
      reset?: boolean;
    },
  ): Promise<MerchantOnboarding> {
    const actor = await this.requireMerchantManager(actorId, merchantId);
    const merchant = await this.requireMerchant(merchantId);
    const progress = merchantOnboarding(merchant);
    if (input.reset !== undefined && typeof input.reset !== "boolean") {
      throw new ValidationError("reset must be a boolean");
    }
    if (input.completed !== undefined && typeof input.completed !== "boolean") {
      throw new ValidationError("completed must be a boolean");
    }
    if (input.dismissed !== undefined && typeof input.dismissed !== "boolean") {
      throw new ValidationError("dismissed must be a boolean");
    }
    if (input.reset) {
      for (const step of ONBOARDING_STEPS) progress.steps[step] = "pending";
      progress.completedAt = null;
      progress.dismissedAt = null;
      progress.currentStep = ONBOARDING_STEPS[0];
    }
    if (input.steps !== undefined) {
      if (
        input.steps === null ||
        typeof input.steps !== "object" ||
        Array.isArray(input.steps)
      ) {
        throw new ValidationError("steps must be an object");
      }
      for (const [step, status] of Object.entries(input.steps)) {
        if (!(ONBOARDING_STEPS as readonly string[]).includes(step)) {
          throw new ValidationError(`Unknown onboarding step: ${step}`);
        }
        if (status !== "pending" && status !== "done" && status !== "skipped") {
          throw new ValidationError(
            `Onboarding step ${step} status must be pending, done or skipped`,
          );
        }
        progress.steps[step as OnboardingStep] = status;
      }
    }
    if (input.currentStep !== undefined) {
      if (
        input.currentStep !== null &&
        !(ONBOARDING_STEPS as readonly string[]).includes(input.currentStep)
      ) {
        throw new ValidationError(
          `currentStep must be one of ${ONBOARDING_STEPS.join(", ")} or null`,
        );
      }
      progress.currentStep = input.currentStep;
    } else if (input.steps !== undefined || input.reset) {
      progress.currentStep =
        ONBOARDING_STEPS.find((step) => progress.steps[step] === "pending") ??
        null;
    }
    const at = this.now();
    if (input.dismissed !== undefined) {
      progress.dismissedAt = input.dismissed ? at : null;
    }
    const allSettled = ONBOARDING_STEPS.every(
      (step) => progress.steps[step] !== "pending",
    );
    if (input.completed === false) {
      progress.completedAt = null;
    } else if (input.completed === true || allSettled) {
      progress.completedAt = progress.completedAt ?? at;
      if (allSettled) progress.currentStep = null;
    } else if (!allSettled) {
      // Reopening (explicit or by setting a step back to pending)
      // clears completion so the wizard resumes honestly.
      if (input.completed === false || input.steps !== undefined || input.reset) {
        progress.completedAt = null;
      }
    }
    progress.updatedAt = at;
    await this.repo.updateMerchant({ ...merchant, onboarding: progress });
    await this.recordAudit({
      merchantId,
      actorId: actor.id,
      action: "onboarding_progress_updated",
      orderId: null,
      driverId: null,
      amountMinor: null,
      note: null,
      afterSummary:
        ONBOARDING_STEPS.map((s) => `${s}=${progress.steps[s]}`).join(" ") +
        ` completed=${progress.completedAt !== null}`,
      at,
    });
    return progress;
  }

  // ---- integrations: API keys, webhooks, externalRef ------------------

  /**
   * Creates a merchant API key (manager only). The plaintext secret
   * is returned exactly once; only its SHA-256 hash is stored.
   */
  async createApiKey(
    actorId: string,
    merchantId: string,
    input: { name: string; scopes: ApiKeyScope[]; expiresInDays?: number | null },
  ): Promise<{ apiKey: ApiKeyView; secret: string }> {
    const actor = await this.requireMerchantManager(actorId, merchantId);
    const name = requireText(input.name, "name", LIMITS.apiKeyName);
    const scopes = requireApiKeyScopes(input.scopes);
    if (input.expiresInDays !== undefined && input.expiresInDays !== null && (!Number.isInteger(input.expiresInDays) || input.expiresInDays < 1 || input.expiresInDays > 3650)) throw new ValidationError("expiresInDays must be 1-3650 or null");
    const secret = `lk_${randomBytes(32).toString("base64url")}`;
    const at = this.now();
    const apiKey: ApiKey = {
      id: this.idGen(),
      merchantId,
      name,
      prefix: secret.slice(0, 11),
      keyHash: hashSecretValue(secret),
      scopes,
      createdBy: actor.id,
      createdAt: at,
      lastUsedAt: null,
      revokedAt: null,
      expiresAt: input.expiresInDays ? new Date(Date.parse(at) + input.expiresInDays * 86400000).toISOString() : null,
    };
    await this.repo.insertApiKey(apiKey);
    await this.recordAudit({
      merchantId,
      actorId: actor.id,
      action: "api_key_created",
      orderId: null,
      driverId: null,
      amountMinor: null,
      note: `API key "${name}" (${apiKey.prefix}…) scopes: ${scopes.join(", ")}`,
      at,
    });
    return { apiKey: apiKeyView(apiKey), secret };
  }

  async listApiKeys(
    actorId: string,
    merchantId: string,
  ): Promise<ApiKeyView[]> {
    await this.requireMerchantManager(actorId, merchantId, { allowSuspended: true });
    const keys = await this.repo.listApiKeysByMerchant(merchantId);
    return keys.map(apiKeyView);
  }

  /** Revokes a key immediately; revoking twice is a clear error. */
  async revokeApiKey(
    actorId: string,
    merchantId: string,
    keyId: string,
  ): Promise<ApiKeyView> {
    const actor = await this.requireMerchantManager(actorId, merchantId, { allowSuspended: true });
    const apiKey = await this.requireApiKeyInMerchant(merchantId, keyId);
    if (apiKey.revokedAt !== null) {
      throw new ValidationError("API key was already revoked");
    }
    const at = this.now();
    apiKey.revokedAt = at;
    await this.repo.updateApiKey(apiKey);
    await this.recordAudit({
      merchantId,
      actorId: actor.id,
      action: "api_key_revoked",
      orderId: null,
      driverId: null,
      amountMinor: null,
      note: `API key "${apiKey.name}" (${apiKey.prefix}…) revoked`,
      at,
    });
    return apiKeyView(apiKey);
  }

  async rotateApiKey(actorId: string, merchantId: string, keyId: string): Promise<{ apiKey: ApiKeyView; secret: string }> {
    const actor = await this.requireMerchantManager(actorId, merchantId);
    const apiKey = await this.requireApiKeyInMerchant(merchantId, keyId);
    if (apiKey.revokedAt !== null) throw new ValidationError("Cannot rotate a revoked API key");
    const secret = `lk_${randomBytes(32).toString("base64url")}`;
    const at = this.now();
    const updated: ApiKey = { ...apiKey, prefix: secret.slice(0, 11), keyHash: hashSecretValue(secret) };
    await this.repo.updateApiKey(updated);
    await this.recordAudit({ merchantId, actorId: actor.id, action: "api_key_created", orderId: null, driverId: null, amountMinor: null, note: `API key "${apiKey.name}" rotated`, at });
    return { apiKey: apiKeyView(updated), secret };
  }

  /** Stores a replacement webhook secret (already encrypted by API layer when configured). */
  async replaceWebhookSecret(actorId: string, merchantId: string, webhookId: string, storedSecret: string): Promise<WebhookEndpointView> {
    const actor = await this.requireMerchantManager(actorId, merchantId);
    const endpoint = await this.repo.getWebhookEndpoint(webhookId);
    if (!endpoint) throw new NotFoundError(`Webhook endpoint ${webhookId} not found`);
    if (endpoint.merchantId !== merchantId) throw new TenantIsolationError("Webhook belongs to a different merchant");
    if (typeof storedSecret !== "string" || storedSecret.length < 16 || storedSecret.length > 1024) throw new ValidationError("Invalid webhook secret");
    const at = this.now();
    const updated = { ...endpoint, secret: storedSecret, updatedAt: at };
    await this.repo.updateWebhookEndpoint(updated);
    await this.recordAudit({ merchantId, actorId: actor.id, action: "webhook_updated", orderId: null, driverId: null, amountMinor: null, note: "Webhook secret rotated", at });
    return webhookEndpointView(updated);
  }

  private async requireApiKeyInMerchant(
    merchantId: string,
    keyId: string,
  ): Promise<ApiKey> {
    const apiKey = await this.repo.getApiKey(keyId);
    if (!apiKey) {
      throw new NotFoundError(`API key ${keyId} not found`);
    }
    if (apiKey.merchantId !== merchantId) {
      throw new TenantIsolationError(
        "API key belongs to a different merchant",
      );
    }
    return apiKey;
  }

  /**
   * Authenticates a presented `lk_...` secret. Returns the key
   * record (merchant + scopes) or null; revoked keys never
   * authenticate. Updates lastUsedAt on success. The caller (HTTP
   * layer) still enforces scope, merchant match, suspension, and
   * per-key rate limiting.
   */
  async authenticateApiKey(secret: unknown): Promise<ApiKey | null> {
    if (
      typeof secret !== "string" ||
      !secret.startsWith("lk_") ||
      secret.length > 256
    ) {
      return null;
    }
    const hash = hashSecretValue(secret);
    const apiKey = await this.repo.getApiKeyByHash(hash);
    const matches = hashesEqual(apiKey?.keyHash ?? DUMMY_SECRET_HASH, hash);
    if (!apiKey || !matches || apiKey.revokedAt !== null || (apiKey.expiresAt && Date.parse(apiKey.expiresAt) <= Date.parse(this.now()))) {
      return null;
    }
    apiKey.lastUsedAt = this.now();
    await this.repo.updateApiKey(apiKey);
    return apiKey;
  }

  // API-key-scoped operations. The HTTP layer has already verified
  // the key, its scope, and that the path merchant is the key's
  // merchant; these methods re-check merchant existence/suspension
  // and plan limits so a key can never outlive its merchant's state.

  private async requireMerchantForApiKey(
    merchantId: string,
    options?: { allowSuspended?: boolean },
  ): Promise<Merchant> {
    const merchant = await this.requireMerchant(merchantId);
    // D-066: an integration key may read/report during suspension
    // grace, but creating new orders stays blocked.
    if (
      merchantStatus(merchant) === "suspended" &&
      options?.allowSuspended !== true
    ) {
      throw suspendedError();
    }
    return merchant;
  }

  async apiCreateOrder(
    apiKey: ApiKey,
    input: CreateOrderInput,
  ): Promise<Order> {
    await this.requireMerchantForApiKey(apiKey.merchantId);
    // Plan limits apply; the email-verification gate does not (the
    // key was issued by the merchant's manager from the dashboard).
    await this.enforcePlanLimit(apiKey.merchantId, "orders", 1);
    return this.repo.transaction(() =>
      this.createOrderInternal(
        { id: `api-key:${apiKey.id}` },
        apiKey.merchantId,
        input,
      ),
    );
  }

  async apiListOrders(apiKey: ApiKey): Promise<Order[]> {
    await this.requireMerchantForApiKey(apiKey.merchantId, { allowSuspended: true });
    return this.repo.listOrdersByMerchant(apiKey.merchantId);
  }

  async apiGetOrder(apiKey: ApiKey, orderId: string): Promise<Order> {
    await this.requireMerchantForApiKey(apiKey.merchantId, { allowSuspended: true });
    return this.requireOrderInMerchant(apiKey.merchantId, orderId);
  }

  async apiGetOrderByExternalRef(
    apiKey: ApiKey,
    externalRef: string,
  ): Promise<Order> {
    await this.requireMerchantForApiKey(apiKey.merchantId, { allowSuspended: true });
    return this.requireOrderByExternalRef(apiKey.merchantId, externalRef);
  }

  async apiDailyReport(
    apiKey: ApiKey,
    date?: string,
    branchId?: string,
  ): Promise<DailyReport> {
    await this.requireMerchantForApiKey(apiKey.merchantId, { allowSuspended: true });
    return this.dailyReportInternal(apiKey.merchantId, date, branchId);
  }

  /** Dashboard lookup by the merchant's own store reference. */
  async getOrderByExternalRef(
    actorId: string,
    merchantId: string,
    externalRef: string,
  ): Promise<Order> {
    const actor = await this.requireMerchantMember(actorId, merchantId, { allowSuspended: true });
    const order = await this.requireOrderByExternalRef(
      merchantId,
      externalRef,
    );
    await this.requireOrderVisibility(actor, order);
    return order;
  }

  private async requireOrderByExternalRef(
    merchantId: string,
    externalRef: string,
  ): Promise<Order> {
    const ref = requireText(externalRef, "externalRef", LIMITS.externalRef);
    const order = await this.repo.getOrderByExternalRef(merchantId, ref);
    if (!order) {
      throw new NotFoundError(`Order with externalRef ${ref} not found`);
    }
    return order;
  }

  /**
   * Registers a webhook endpoint (manager only). The signing secret
   * is returned exactly once and never again. URL shape is checked
   * here; SSRF/DNS checks live in the HTTP layer (webhooks.ts),
   * which also re-checks at delivery time.
   */
  async createWebhookEndpoint(
    actorId: string,
    merchantId: string,
    input: { url: string; events: WebhookEventType[] },
    options: { allowHttp?: boolean } = {},
  ): Promise<{ webhook: WebhookEndpointView; secret: string }> {
    const actor = await this.requireMerchantManager(actorId, merchantId);
    const url = requireWebhookUrl(input.url, options.allowHttp === true);
    const events = requireWebhookEvents(input.events);
    const at = this.now();
    const endpoint: WebhookEndpoint = {
      id: this.idGen(),
      merchantId,
      url,
      events,
      secret: `whsec_${randomBytes(32).toString("base64url")}`,
      enabled: true,
      disabledReason: null,
      consecutiveFailures: 0,
      createdBy: actor.id,
      createdAt: at,
      updatedAt: at,
    };
    await this.repo.insertWebhookEndpoint(endpoint);
    await this.recordAudit({
      merchantId,
      actorId: actor.id,
      action: "webhook_created",
      orderId: null,
      driverId: null,
      amountMinor: null,
      note: `Webhook ${url} events: ${events.join(", ")}`,
      at,
    });
    return { webhook: webhookEndpointView(endpoint), secret: endpoint.secret };
  }

  async listWebhookEndpoints(
    actorId: string,
    merchantId: string,
  ): Promise<WebhookEndpointView[]> {
    await this.requireMerchantManager(actorId, merchantId, { allowSuspended: true });
    const endpoints =
      await this.repo.listWebhookEndpointsByMerchant(merchantId);
    return endpoints.map(webhookEndpointView);
  }

  /**
   * Updates url/events/enabled. Re-enabling clears the failure
   * counter and disabled reason (the manager's explicit retry).
   */
  async updateWebhookEndpoint(
    actorId: string,
    merchantId: string,
    endpointId: string,
    input: {
      url?: string;
      events?: WebhookEventType[];
      enabled?: boolean;
    },
    options: { allowHttp?: boolean } = {},
  ): Promise<WebhookEndpointView> {
    const actor = await this.requireMerchantManager(actorId, merchantId);
    const endpoint = await this.requireWebhookInMerchant(
      merchantId,
      endpointId,
    );
    if (input.url !== undefined) {
      endpoint.url = requireWebhookUrl(input.url, options.allowHttp === true);
    }
    if (input.events !== undefined) {
      endpoint.events = requireWebhookEvents(input.events);
    }
    if (input.enabled !== undefined) {
      if (typeof input.enabled !== "boolean") {
        throw new ValidationError("enabled must be a boolean");
      }
      endpoint.enabled = input.enabled;
      if (input.enabled) {
        endpoint.disabledReason = null;
        endpoint.consecutiveFailures = 0;
      }
    }
    const at = this.now();
    endpoint.updatedAt = at;
    await this.repo.updateWebhookEndpoint(endpoint);
    await this.recordAudit({
      merchantId,
      actorId: actor.id,
      action: "webhook_updated",
      orderId: null,
      driverId: null,
      amountMinor: null,
      note:
        `Webhook ${endpoint.url} enabled=${endpoint.enabled} ` +
        `events: ${endpoint.events.join(", ")}`,
      at,
    });
    return webhookEndpointView(endpoint);
  }

  /** Deletes an endpoint and its still-pending deliveries. */
  async deleteWebhookEndpoint(
    actorId: string,
    merchantId: string,
    endpointId: string,
  ): Promise<void> {
    const actor = await this.requireMerchantManager(actorId, merchantId);
    const endpoint = await this.requireWebhookInMerchant(
      merchantId,
      endpointId,
    );
    await this.repo.deletePendingWebhookDeliveries(endpoint.id);
    await this.repo.deleteWebhookEndpoint(endpoint.id);
    await this.recordAudit({
      merchantId,
      actorId: actor.id,
      action: "webhook_deleted",
      orderId: null,
      driverId: null,
      amountMinor: null,
      note: `Webhook ${endpoint.url} deleted`,
      at: this.now(),
    });
  }

  private async requireWebhookInMerchant(
    merchantId: string,
    endpointId: string,
  ): Promise<WebhookEndpoint> {
    const endpoint = await this.repo.getWebhookEndpoint(endpointId);
    if (!endpoint) {
      throw new NotFoundError(`Webhook ${endpointId} not found`);
    }
    if (endpoint.merchantId !== merchantId) {
      throw new TenantIsolationError(
        "Webhook belongs to a different merchant",
      );
    }
    return endpoint;
  }

  /** Recent deliveries for the manager's delivery log (newest first). */
  async listWebhookDeliveries(
    actorId: string,
    merchantId: string,
    limit: number = 50,
  ): Promise<WebhookDelivery[]> {
    await this.requireMerchantManager(actorId, merchantId, { allowSuspended: true });
    if (!Number.isInteger(limit) || limit < 1 || limit > 200) {
      throw new ValidationError("limit must be an integer between 1 and 200");
    }
    return this.repo.listWebhookDeliveriesByMerchant(merchantId, limit);
  }

  /**
   * Enqueues a signed test ping to one endpoint (manager only) so
   * the merchant can verify their receiver + signature handling.
   * Works even while the endpoint is disabled.
   */
  async sendWebhookTestPing(
    actorId: string,
    merchantId: string,
    endpointId: string,
  ): Promise<WebhookDelivery> {
    await this.requireMerchantManager(actorId, merchantId);
    const endpoint = await this.requireWebhookInMerchant(
      merchantId,
      endpointId,
    );
    const at = this.now();
    const delivery: WebhookDelivery = {
      id: this.idGen(),
      merchantId,
      endpointId: endpoint.id,
      event: "webhook.test",
      payload: {
        event: "webhook.test",
        createdAt: at,
        merchantId,
        data: { message: "Test ping from the logistics platform" },
      },
      status: "pending",
      attempts: 0,
      lastError: null,
      lastStatusCode: null,
      nextAttemptAt: null,
      createdAt: at,
      deliveredAt: null,
    };
    delivery.payload.id = delivery.id;
    await this.repo.insertWebhookDelivery(delivery);
    return delivery;
  }

  // ---- Wave 6: webhook payload allowlists ---------------------------
  // Every payload below is an explicit field allowlist: ids, statuses,
  // amounts (minor units), and timestamps only. Free-text reasons and
  // notes, customer PII, payment references, redirect URLs, tax
  // identities/QR payloads, and every secret-shaped field are excluded
  // by construction, and sanitizeWebhookData() strips secret-shaped
  // keys again at enqueue time as defense in depth.

  private webhookInvoiceData(
    invoice: Invoice,
    extra: Record<string, unknown> = {},
  ): Record<string, unknown> {
    return {
      invoice: {
        id: invoice.id,
        number: invoice.number,
        subscriptionId: invoice.subscriptionId,
        planId: invoice.planId,
        status: invoice.status,
        periodStart: invoice.periodStart,
        periodEnd: invoice.periodEnd,
        subtotalMinor: invoice.subtotalMinor,
        vatRateBps: invoice.vatRateBps,
        vatMinor: invoice.vatMinor,
        totalMinor: invoice.totalMinor,
        currency: invoice.currency,
        amountPaidMinor: invoice.amountPaidMinor ?? 0,
        amountCreditedMinor: invoice.amountCreditedMinor ?? 0,
        amountRefundedMinor: invoice.amountRefundedMinor ?? 0,
        balanceMinor: invoiceBalanceMinor(invoice),
        issuedAt: invoice.issuedAt,
        dueAt: invoice.dueAt,
        paidAt: invoice.paidAt,
        createdAt: invoice.createdAt,
        updatedAt: invoice.updatedAt,
      },
      ...extra,
    };
  }

  private webhookSubscriptionData(
    subscription: Subscription,
    extra: Record<string, unknown> = {},
  ): Record<string, unknown> {
    return {
      subscription: {
        id: subscription.id,
        planId: subscription.planId,
        status: subscription.status,
        trialEndsAt: subscription.trialEndsAt,
        currentPeriodStart: subscription.currentPeriodStart,
        currentPeriodEnd: subscription.currentPeriodEnd,
        cancelAtPeriodEnd: subscription.cancelAtPeriodEnd === true,
        cancelledAt: subscription.cancelledAt,
        createdAt: subscription.createdAt,
        updatedAt: subscription.updatedAt,
      },
      ...extra,
    };
  }

  private webhookReturnData(
    orderReturn: OrderReturn,
  ): Record<string, unknown> {
    return {
      return: {
        id: orderReturn.id,
        orderId: orderReturn.orderId,
        driverId: orderReturn.driverId,
        status: orderReturn.status,
        reasonCode: orderReturn.reasonCode ?? null,
        disposition: orderReturn.disposition ?? null,
        createdAt: orderReturn.createdAt,
        receivedBackAt: orderReturn.receivedBackAt,
      },
    };
  }

  private webhookHandoverData(
    handover: CodHandover,
  ): Record<string, unknown> {
    return {
      handover: {
        id: handover.id,
        driverId: handover.driverId,
        amountMinor: handover.amountMinor,
        ackStatus: handoverAckStatus(handover),
        at: handover.at,
        acknowledgedAt: handover.acknowledgedAt ?? null,
        disputedAt: handover.disputedAt ?? null,
        disputeResolvedAt: handover.disputeResolvedAt ?? null,
      },
    };
  }

  private webhookZoneData(zone: Zone): Record<string, unknown> {
    return {
      zone: {
        id: zone.id,
        name: zone.name,
        description: zone.description,
        active: zone.active,
        createdAt: zone.createdAt,
        updatedAt: zone.updatedAt,
      },
    };
  }

  private webhookBranchData(branch: MerchantBranch): Record<string, unknown> {
    // Address/phone/location stay out: id + code + city identify the
    // branch for sync purposes without shipping contact details.
    return {
      branch: {
        id: branch.id,
        name: branch.name,
        code: branch.code,
        city: branch.city,
        active: branch.active,
        createdAt: branch.createdAt,
        updatedAt: branch.updatedAt,
      },
    };
  }

  private webhookCheckoutData(
    session: CheckoutSession,
  ): Record<string, unknown> {
    // No success/cancel/redirect URLs (they may carry tokens) and no
    // idempotency key / provider session id.
    return {
      checkoutSession: {
        id: session.id,
        invoiceId: session.invoiceId,
        provider: session.provider,
        status: session.status,
        amountMinor: session.amountMinor,
        currency: session.currency,
        createdAt: session.createdAt,
        expiresAt: session.expiresAt,
        completedAt: session.completedAt,
      },
    };
  }

  private webhookRefundData(
    refund: PaymentRefund,
    extra: Record<string, unknown> = {},
  ): Record<string, unknown> {
    return {
      refund: {
        id: refund.id,
        invoiceId: refund.invoiceId,
        amountMinor: refund.amountMinor,
        currency: refund.currency,
        status: refund.status,
        provider: refund.provider,
        requestedAt: refund.requestedAt,
        resolvedAt: refund.resolvedAt,
      },
      ...extra,
    };
  }

  private webhookDataRequestData(
    request: DataRequest,
    previousStatus?: DataRequestStatus,
  ): Record<string, unknown> {
    // subjectRef / description / decisionNote are the sensitive core
    // of a data request and never leave in a webhook.
    return {
      dataRequest: {
        id: request.id,
        type: request.type,
        status: request.status,
        previousStatus: previousStatus ?? null,
        requestedAt: request.requestedAt,
        decidedAt: request.decidedAt,
        completedAt: request.completedAt,
        anonymizedOrders: request.anonymizedOrders ?? 0,
      },
    };
  }

  private webhookPeriodData(
    close: FinancialPeriodClose,
  ): Record<string, unknown> {
    return {
      financialPeriod: {
        id: close.id,
        periodStart: close.periodStart,
        periodEnd: close.periodEnd,
        status: close.status,
        closedAt: close.closedAt,
        reopenedAt: close.reopenedAt,
      },
    };
  }

  private webhookInboxAlertData(
    alert: InboxAlert,
    previousStatus?: InboxAlert["status"],
  ): Record<string, unknown> {
    // Title/body embed driver names and cash amounts; kind + ids are
    // enough for a receiver to fetch the alert through the API.
    return {
      inboxAlert: {
        id: alert.id,
        kind: alert.kind,
        severity: alert.severity,
        status: alert.status,
        previousStatus: previousStatus ?? null,
        orderId: alert.orderId,
        driverId: alert.driverId,
        snoozedUntil: alert.snoozedUntil,
        resolvedAt: alert.resolvedAt,
        createdAt: alert.createdAt,
        updatedAt: alert.updatedAt,
      },
    };
  }

  /** Fans an event out to the merchant's enabled, subscribed endpoints. */
  private async enqueueWebhookEvent(
    merchantId: string,
    event: WebhookEventType,
    data: Record<string, unknown>,
    at: string,
  ): Promise<void> {
    const safeData = sanitizeWebhookData(data) as Record<string, unknown>;
    const endpoints =
      await this.repo.listWebhookEndpointsByMerchant(merchantId);
    for (const endpoint of endpoints) {
      if (!endpoint.enabled || !endpoint.events.includes(event)) {
        continue;
      }
      const delivery: WebhookDelivery = {
        id: this.idGen(),
        merchantId,
        endpointId: endpoint.id,
        event,
        payload: { event, createdAt: at, merchantId, data: safeData },
        status: "pending",
        attempts: 0,
        lastError: null,
        lastStatusCode: null,
        nextAttemptAt: null,
        createdAt: at,
        deliveredAt: null,
      };
      delivery.payload.id = delivery.id;
      await this.repo.insertWebhookDelivery(delivery);
    }
  }

  /**
   * Delivers pending webhook deliveries through the injected sender
   * (HTTP + SSRF checks live in apps/api/src/webhooks.ts). The
   * sender returns the HTTP status code; 2xx is success, anything
   * else (or a throw) is a failure with exponential backoff.
   * Exhausted deliveries increment the endpoint's consecutive
   * failures; reaching autoDisableAfter disables the endpoint and
   * audit-logs it. Any success resets the counter.
   */
  async dispatchWebhooks(
    sender: WebhookSender,
    options: {
      limit?: number;
      maxAttempts?: number;
      retryBaseMs?: number;
      autoDisableAfter?: number;
    } = {},
  ): Promise<DispatchResult> {
    const limit = options.limit ?? 50;
    const maxAttempts = options.maxAttempts ?? 5;
    const retryBaseMs = options.retryBaseMs ?? 30_000;
    const autoDisableAfter = options.autoDisableAfter ?? 5;
    if (!Number.isInteger(limit) || limit < 1 || limit > 500) {
      throw new ValidationError("limit must be an integer between 1 and 500");
    }
    if (
      !Number.isInteger(maxAttempts) ||
      maxAttempts < 1 ||
      maxAttempts > 10
    ) {
      throw new ValidationError(
        "maxAttempts must be an integer between 1 and 10",
      );
    }
    if (
      !Number.isInteger(retryBaseMs) ||
      retryBaseMs < 0 ||
      retryBaseMs > 3_600_000
    ) {
      throw new ValidationError(
        "retryBaseMs must be an integer between 0 and 3600000",
      );
    }
    const nowMs = Date.parse(this.now());
    const pending = await this.repo.listPendingWebhookDeliveries(limit, this.now());
    let attempted = 0;
    let sent = 0;
    let failed = 0;
    let retrying = 0;
    for (const delivery of pending) {
      if (
        delivery.nextAttemptAt !== null &&
        Date.parse(delivery.nextAttemptAt) > nowMs
      ) {
        retrying += 1;
        continue;
      }
      const endpoint = await this.repo.getWebhookEndpoint(delivery.endpointId);
      if (!endpoint) {
        delivery.status = "failed";
        delivery.lastError = "Endpoint deleted";
        await this.repo.updateWebhookDelivery(delivery);
        failed += 1;
        continue;
      }
      attempted += 1;
      delivery.attempts += 1;
      let statusCode: number | null = null;
      let errorMessage: string | null = null;
      try {
        statusCode = await sender(delivery, endpoint);
        if (statusCode < 200 || statusCode >= 300) {
          errorMessage = `Receiver responded HTTP ${statusCode}`;
        }
      } catch (error) {
        errorMessage =
          error instanceof Error ? error.message : "Delivery failed";
      }
      delivery.lastStatusCode = statusCode;
      if (errorMessage === null) {
        delivery.status = "delivered";
        delivery.deliveredAt = this.now();
        delivery.lastError = null;
        delivery.nextAttemptAt = null;
        await this.repo.updateWebhookDelivery(delivery);
        if (endpoint.consecutiveFailures !== 0) {
          endpoint.consecutiveFailures = 0;
          endpoint.updatedAt = this.now();
          await this.repo.updateWebhookEndpoint(endpoint);
        }
        sent += 1;
        continue;
      }
      delivery.lastError = errorMessage.slice(0, 500);
      if (delivery.attempts >= maxAttempts) {
        delivery.status = "failed";
        delivery.nextAttemptAt = null;
        await this.repo.updateWebhookDelivery(delivery);
        failed += 1;
        endpoint.consecutiveFailures += 1;
        endpoint.updatedAt = this.now();
        if (
          endpoint.enabled &&
          endpoint.consecutiveFailures >= autoDisableAfter
        ) {
          endpoint.enabled = false;
          endpoint.disabledReason =
            `Auto-disabled after ${endpoint.consecutiveFailures} ` +
            "consecutive failed deliveries";
          await this.repo.updateWebhookEndpoint(endpoint);
          await this.recordAudit({
            merchantId: endpoint.merchantId,
            actorId: "system",
            action: "webhook_auto_disabled",
            orderId: null,
            driverId: null,
            amountMinor: null,
            note: `Webhook ${endpoint.url}: ${endpoint.disabledReason}`,
            at: this.now(),
          });
        } else {
          await this.repo.updateWebhookEndpoint(endpoint);
        }
      } else {
        const backoffMs = Math.min(
          retryBaseMs * 2 ** (delivery.attempts - 1),
          3_600_000,
        );
        delivery.nextAttemptAt = new Date(nowMs + backoffMs).toISOString();
        await this.repo.updateWebhookDelivery(delivery);
        retrying += 1;
      }
    }
    return { attempted, sent, failed, retrying };
  }

  // ---- Wave 3: pricing & driver pay (G-33) ----------------------------

  /**
   * Merchant pricing policy; a disabled zero default when none was
   * saved (Q-015 undecided — nothing charges or earns by default).
   */
  async getPricingPolicy(
    actorId: string,
    merchantId: string,
  ): Promise<MerchantPricingPolicy> {
    await this.requireMerchantManagerOrAdmin(actorId, merchantId, { allowSuspended: true });
    return (
      (await this.repo.getPricingPolicyByMerchant(merchantId)) ??
      this.defaultPricingPolicy(merchantId)
    );
  }

  private defaultPricingPolicy(merchantId: string): MerchantPricingPolicy {
    const at = this.now();
    return {
      id: `pricing-default-${merchantId}`,
      merchantId,
      enabled: false,
      currency: "SAR",
      deliveryFee: { ...DEFAULT_DELIVERY_FEE_POLICY, zoneFeeOverrides: {} },
      driverPay: { ...DEFAULT_DRIVER_PAY_POLICY, zonePayOverrides: {} },
      version: 0,
      updatedBy: "system:default",
      createdAt: at,
      updatedAt: at,
    };
  }

  /**
   * Manager saves the pricing policy. Zone overrides must reference
   * real zones of this merchant (a typo must not silently price at
   * base). Version increments; existing order snapshots and driver
   * earnings keep the version they were computed under.
   */
  async updatePricingPolicy(
    actorId: string,
    merchantId: string,
    input: {
      enabled: boolean;
      currency?: string;
      deliveryFee: unknown;
      driverPay: unknown;
    },
  ): Promise<MerchantPricingPolicy> {
    const actor = await this.requireMerchantManager(actorId, merchantId);
    if (typeof input.enabled !== "boolean") {
      throw new ValidationError("enabled must be a boolean");
    }
    const currency = requireText(input.currency ?? "SAR", "currency", 3);
    if (!/^[A-Z]{3}$/.test(currency)) {
      throw new ValidationError("currency must be a 3-letter ISO code");
    }
    const deliveryFee = validateDeliveryFeePolicy(input.deliveryFee);
    const driverPay = validateDriverPayPolicy(input.driverPay);
    const zoneIds = new Set(
      (await this.repo.listZonesByMerchant(merchantId)).map(
        (zone) => zone.id,
      ),
    );
    for (const zoneId of [
      ...Object.keys(deliveryFee.zoneFeeOverrides),
      ...Object.keys(driverPay.zonePayOverrides),
    ]) {
      if (!zoneIds.has(zoneId)) {
        throw new ValidationError(
          `Pricing override references unknown zone: ${zoneId}`,
        );
      }
    }
    const existing = await this.repo.getPricingPolicyByMerchant(merchantId);
    const at = this.now();
    const policy: MerchantPricingPolicy = {
      id: existing?.id ?? this.idGen(),
      merchantId,
      enabled: input.enabled,
      currency,
      deliveryFee,
      driverPay,
      version: (existing?.version ?? 0) + 1,
      updatedBy: actor.id,
      createdAt: existing?.createdAt ?? at,
      updatedAt: at,
    };
    await this.repo.upsertPricingPolicy(policy);
    await this.recordAudit({
      merchantId,
      actorId: actor.id,
      action: "pricing_policy_updated",
      orderId: null,
      driverId: null,
      amountMinor: null,
      note: `enabled=${policy.enabled} version=${policy.version}`,
      beforeSummary: existing
        ? `enabled=${existing.enabled} version=${existing.version}`
        : "none",
      afterSummary: `enabled=${policy.enabled} version=${policy.version}`,
      at,
    });
    await this.enqueueWebhookEvent(
      merchantId,
      "pricing_policy.updated",
      {
        pricingPolicy: {
          id: policy.id,
          enabled: policy.enabled,
          currency: policy.currency,
          deliveryFee: policy.deliveryFee,
          driverPay: policy.driverPay,
          version: policy.version,
          previousVersion: existing?.version ?? null,
          createdAt: policy.createdAt,
          updatedAt: policy.updatedAt,
        },
      },
      at,
    );
    return policy;
  }

  /** Delivery-fee snapshot for a new order; null when disabled. */
  private async quoteOrderDeliveryFee(
    merchantId: string,
    fields: {
      zoneId: string | null;
      weightGrams: number | null;
      codAmountMinor: number;
      parcel?: ParcelDetails | null;
    },
    at: string,
  ): Promise<Order["deliveryFee"]> {
    const policy = await this.repo.getPricingPolicyByMerchant(merchantId);
    if (!policy || !policy.enabled) {
      return null;
    }
    const quote = quoteDeliveryFee(policy.deliveryFee, {
      zoneId: fields.zoneId,
      weightGrams: fields.weightGrams,
      codAmountMinor: fields.codAmountMinor,
      dimensions: fields.parcel ?? null,
    });
    return {
      ...quote,
      currency: policy.currency,
      policyVersion: policy.version,
      quotedAt: at,
    };
  }

  /**
   * Append-only driver earning for an outcome, inside the outcome's
   * transaction. No-op when pricing is disabled or the amount is 0,
   * so statements only ever contain real money lines.
   */
  private async recordDriverEarning(
    order: Order,
    kind: DriverEarningKind,
    collectedMinor: number,
    at: string,
  ): Promise<void> {
    if (!order.driverId) {
      return;
    }
    const policy = await this.repo.getPricingPolicyByMerchant(order.merchantId);
    if (!policy || !policy.enabled) {
      return;
    }
    let amountMinor: number;
    let baseMinor: number;
    let commissionMinor = 0;
    if (kind === "delivery") {
      const pay = driverDeliveryPay(policy.driverPay, {
        zoneId: order.zoneId ?? null,
        collectedMinor,
      });
      amountMinor = pay.amountMinor;
      baseMinor = pay.baseMinor;
      commissionMinor = pay.commissionMinor;
    } else {
      amountMinor = driverOutcomePay(
        policy.driverPay,
        kind === "failed_attempt" ? "failed" : "returned",
      );
      baseMinor = amountMinor;
    }
    if (amountMinor <= 0) {
      return;
    }
    const earning: DriverEarning = {
      id: this.idGen(),
      merchantId: order.merchantId,
      driverId: order.driverId,
      orderId: order.id,
      kind,
      amountMinor,
      baseMinor,
      commissionMinor,
      collectedMinor: kind === "delivery" ? collectedMinor : 0,
      currency: policy.currency,
      policyVersion: policy.version,
      at,
    };
    earning.sourceKey = moneySourceKey("driver_earning", earning.id);
    await this.repo.insertDriverEarning(earning);
    await this.recordAudit({
      merchantId: order.merchantId,
      actorId: "system:driver-pay",
      action: "driver_pay_recorded",
      orderId: order.id,
      driverId: order.driverId,
      amountMinor,
      note: kind,
      at,
    });
    await this.enqueueWebhookEvent(
      order.merchantId,
      "driver_earning.recorded",
      {
        driverEarning: {
          id: earning.id,
          driverId: earning.driverId,
          orderId: earning.orderId,
          kind: earning.kind,
          amountMinor: earning.amountMinor,
          baseMinor: earning.baseMinor,
          commissionMinor: earning.commissionMinor,
          collectedMinor: earning.collectedMinor,
          currency: earning.currency,
          policyVersion: earning.policyVersion,
          at: earning.at,
        },
      },
      at,
    );
  }

  /**
   * Driver pay statement for [from, to): manager/admin for any
   * driver of the merchant, a driver only for themselves. Totals
   * are exact sums over append-only earning rows.
   */
  async driverPayStatement(
    actorId: string,
    merchantId: string,
    driverId: string,
    input: { from: string; to: string },
  ): Promise<DriverPayStatement> {
    const actor = await this.requireMerchantMemberOrAdmin(actorId, merchantId, { allowSuspended: true });
    const driver = await this.requireDriverInMerchant(merchantId, driverId);
    if (actor.role === "driver" && driver.userId !== actor.id) {
      throw new ForbiddenError("A driver can only read their own statement");
    }
    if (actor.role === "merchant_staff") {
      throw new ForbiddenError(
        "Only a manager, the driver, or platform admin can read pay statements",
      );
    }
    const from = requireTimestamp(input.from, "from");
    const to = requireTimestamp(input.to, "to");
    if (Date.parse(to) <= Date.parse(from)) {
      throw new ValidationError("Statement period end must be after start");
    }
    const lines = (await this.repo.listDriverEarningsByMerchant(merchantId))
      .filter(
        (earning) =>
          earning.driverId === driverId &&
          Date.parse(earning.at) >= Date.parse(from) &&
          Date.parse(earning.at) < Date.parse(to),
      )
      .sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
    const sum = (kind?: DriverEarningKind) =>
      lines
        .filter((line) => kind === undefined || line.kind === kind)
        .reduce((total, line) => total + line.amountMinor, 0);
    return {
      merchantId,
      driverId,
      driverName: driver.name,
      from,
      to,
      currency: lines[0]?.currency ?? "SAR",
      lines,
      deliveries: lines.filter((line) => line.kind === "delivery").length,
      failedAttempts: lines.filter((line) => line.kind === "failed_attempt")
        .length,
      returns: lines.filter((line) => line.kind === "return").length,
      codCollectedMinor: lines.reduce(
        (total, line) => total + line.collectedMinor,
        0,
      ),
      deliveryPayMinor: sum("delivery"),
      failedAttemptPayMinor: sum("failed_attempt"),
      returnPayMinor: sum("return"),
      commissionMinor: lines.reduce(
        (total, line) => total + line.commissionMinor,
        0,
      ),
      totalPayMinor: sum(),
    };
  }

  // ---- Wave 3: checkout, payment events, refunds (G-31) ---------------

  /**
   * Creates a checkout session for the invoice's current balance.
   * With no gateway configured (Q-013) the session is
   * `requires_provider` with no redirect URL — recorded and
   * idempotent, but no money moves and no success is faked. The
   * same (merchant, idempotencyKey) returns the original session.
   */
  async createCheckoutSession(
    actorId: string,
    merchantId: string,
    invoiceId: string,
    input: {
      successUrl?: string | null;
      cancelUrl?: string | null;
      idempotencyKey?: string | null;
    } = {},
  ): Promise<CheckoutSession> {
    const actor = await this.requireMerchantManagerOrAdmin(actorId, merchantId);
    const invoice = await this.requireInvoice(invoiceId);
    if (invoice.merchantId !== merchantId) {
      throw new TenantIsolationError("Invoice belongs to a different merchant");
    }
    const idempotencyKey = optionalText(
      input.idempotencyKey,
      "idempotencyKey",
      120,
    );
    if (idempotencyKey !== null) {
      const existing = await this.repo.getCheckoutSessionByIdempotencyKey(
        merchantId,
        idempotencyKey,
      );
      if (existing) {
        if (existing.invoiceId !== invoiceId) {
          throw new ValidationError(
            "idempotencyKey was already used for a different invoice",
          );
        }
        return existing;
      }
    }
    if (!["issued", "partially_paid", "overdue"].includes(invoice.status)) {
      throw new ValidationError(
        `Invoice ${invoice.number} is ${invoice.status}; checkout needs an issued, unpaid invoice`,
      );
    }
    const balance = invoiceBalanceMinor(invoice);
    if (balance <= 0) {
      throw new ValidationError(`Invoice ${invoice.number} has no balance due`);
    }
    const at = this.now();
    const session: CheckoutSession = {
      id: this.idGen(),
      merchantId,
      invoiceId,
      provider: this.paymentProvider ?? "generic",
      providerSessionId: null,
      status: this.paymentProvider ? "open" : "requires_provider",
      amountMinor: balance,
      currency: invoice.currency,
      successUrl: requireRedirectUrl(input.successUrl, "successUrl"),
      cancelUrl: requireRedirectUrl(input.cancelUrl, "cancelUrl"),
      redirectUrl: null,
      idempotencyKey,
      createdBy: actor.id,
      createdAt: at,
      expiresAt: addMinutes(at, 30),
      completedAt: null,
    };
    await this.repo.insertCheckoutSession(session);
    await this.recordAudit({
      merchantId,
      actorId: actor.id,
      action: "checkout_session_created",
      orderId: null,
      driverId: null,
      amountMinor: balance,
      note: `${invoice.number} status=${session.status}`,
      at,
    });
    await this.enqueueWebhookEvent(
      merchantId, "checkout_session.created",
      this.webhookCheckoutData(session), at,
    );
    return session;
  }

  async listCheckoutSessions(
    actorId: string,
    merchantId: string,
  ): Promise<CheckoutSession[]> {
    await this.requireMerchantManagerOrAdmin(actorId, merchantId, { allowSuspended: true });
    return this.repo.listCheckoutSessionsByMerchant(merchantId);
  }

  async cancelCheckoutSession(
    actorId: string,
    merchantId: string,
    sessionId: string,
  ): Promise<CheckoutSession> {
    await this.requireMerchantManagerOrAdmin(actorId, merchantId);
    const session = await this.repo.getCheckoutSession(sessionId);
    if (!session) {
      throw new NotFoundError(`Checkout session ${sessionId} not found`);
    }
    if (session.merchantId !== merchantId) {
      throw new TenantIsolationError(
        "Checkout session belongs to a different merchant",
      );
    }
    if (session.status !== "open" && session.status !== "requires_provider") {
      throw new ValidationError(
        `Checkout session is ${session.status}; it cannot be cancelled`,
      );
    }
    const updated = { ...session, status: "cancelled" as const };
    await this.repo.updateCheckoutSession(updated);
    await this.enqueueWebhookEvent(
      merchantId, "checkout_session.cancelled",
      this.webhookCheckoutData(updated), this.now(),
    );
    return updated;
  }

  /**
   * Requests a refund against money actually paid. Only a verified
   * provider `refund.succeeded` event settles it; requesting alone
   * never changes the invoice balance.
   */
  async requestRefund(
    actorId: string,
    invoiceId: string,
    input: { amountMinor: number; reason: string },
  ): Promise<PaymentRefund> {
    const actor = await this.requirePlatformAdmin(actorId);
    const invoice = await this.requireInvoice(invoiceId);
    const reason = requireText(input.reason, "reason", LIMITS.reason);
    if (
      !Number.isInteger(input.amountMinor) ||
      input.amountMinor <= 0 ||
      input.amountMinor > LIMITS.monthlyPriceMinor
    ) {
      throw new ValidationError("amountMinor must be a positive integer");
    }
    const refunds = (await this.repo.listPaymentRefunds()).filter(
      (refund) => refund.invoiceId === invoiceId,
    );
    const committed = refunds
      .filter(
        (refund) =>
          refund.status === "requested" || refund.status === "succeeded",
      )
      .reduce((total, refund) => total + refund.amountMinor, 0);
    const paid = invoice.amountPaidMinor ?? 0;
    if (input.amountMinor > paid - committed) {
      throw new ValidationError(
        `Refund exceeds refundable paid amount (${paid - committed} minor units)`,
      );
    }
    const at = this.now();
    const refund: PaymentRefund = {
      id: this.idGen(),
      merchantId: invoice.merchantId,
      invoiceId,
      amountMinor: input.amountMinor,
      currency: invoice.currency,
      reason,
      status: "requested",
      provider: this.paymentProvider ?? "generic",
      providerRefundId: null,
      requestedBy: actor.id,
      requestedAt: at,
      resolvedAt: null,
      failureReason: null,
    };
    await this.repo.insertPaymentRefund(refund);
    await this.recordAudit({
      merchantId: invoice.merchantId,
      actorId: actor.id,
      action: "refund_requested",
      orderId: null,
      driverId: null,
      amountMinor: input.amountMinor,
      note: `${invoice.number}: ${reason}`,
      at,
    });
    await this.enqueueWebhookEvent(
      invoice.merchantId, "refund.requested",
      this.webhookRefundData(refund), at,
    );
    return refund;
  }

  async cancelRefund(
    actorId: string,
    refundId: string,
  ): Promise<PaymentRefund> {
    await this.requirePlatformAdmin(actorId);
    const refund = await this.repo.getPaymentRefund(refundId);
    if (!refund) {
      throw new NotFoundError(`Refund ${refundId} not found`);
    }
    if (refund.status !== "requested") {
      throw new ValidationError(
        `Refund is ${refund.status}; only a requested refund can be cancelled`,
      );
    }
    const updated: PaymentRefund = {
      ...refund,
      status: "cancelled",
      resolvedAt: this.now(),
    };
    await this.repo.updatePaymentRefund(updated);
    await this.enqueueWebhookEvent(
      refund.merchantId, "refund.cancelled",
      this.webhookRefundData(updated), updated.resolvedAt ?? this.now(),
    );
    return updated;
  }

  async listRefunds(
    actorId: string,
    merchantId?: string,
  ): Promise<PaymentRefund[]> {
    const actor = await this.requireActor(actorId);
    if (actor.role === "platform_admin") {
      return merchantId
        ? this.repo.listPaymentRefundsByMerchant(merchantId)
        : this.repo.listPaymentRefunds();
    }
    if (!merchantId) {
      throw new ValidationError("merchantId is required");
    }
    await this.requireMerchantManager(actorId, merchantId, { allowSuspended: true });
    return this.repo.listPaymentRefundsByMerchant(merchantId);
  }

  /**
   * Idempotent consumer inbox around applyPaymentEventInner
   * (Wave 9). The canonical inbox entry (unique per merchant)
   * is committed as `received` BEFORE processing, so a crash leaves
   * a resumable entry: redelivery of a `received` entry resumes
   * processing instead of being dropped as a duplicate. Once final
   * (processed/rejected), redelivery records a `duplicate` row and
   * returns the stored outcome without re-applying. Only the
   * payload hash is stored. Events that cannot be attributed to a
   * merchant get merchantId null and are visible to no manager.
   */
  async applyPaymentEvent(
    input: PaymentEventInput,
  ): Promise<PaymentEventResult> {
    const provider = requireText(input.provider, "provider", 40);
    const providerEventId = requireText(
      input.providerEventId,
      "providerEventId",
      160,
    );
    const types: PaymentEventType[] = [
      "checkout.completed",
      "payment.succeeded",
      "payment.failed",
      "refund.succeeded",
      "refund.failed",
    ];
    if (!types.includes(input.type)) {
      throw new ValidationError(`Unknown payment event type: ${input.type}`);
    }
    const at = this.now();
    const payloadHash = createHash("sha256")
      .update(canonicalJson(input.payload ?? {
        provider,
        providerEventId,
        type: input.type,
        checkoutSessionId: input.checkoutSessionId ?? null,
        refundId: input.refundId ?? null,
        amountMinor: input.amountMinor ?? null,
        currency: input.currency ?? null,
      }))
      .digest("hex");
    // Attribute to a merchant up front when possible, so even a
    // rejected entry is visible to that merchant's manager.
    let merchantId: string | null = null;
    if (input.checkoutSessionId) {
      merchantId =
        (await this.repo.getCheckoutSession(input.checkoutSessionId))
          ?.merchantId ?? null;
    }
    if (merchantId === null && input.refundId) {
      merchantId =
        (await this.repo.getPaymentRefund(input.refundId))?.merchantId ??
        null;
    }
    const canonical = await this.repo.getConsumerInboxEntryByProviderEvent(
      provider,
      providerEventId,
      merchantId,
    );
    let existingEvent = await this.repo.getPaymentEventByProviderId(
      provider,
      providerEventId,
      merchantId,
    );
    if (!existingEvent && merchantId !== null) {
      // Legacy (pre-Wave-12) unattributed row: only treat as this
      // merchant's duplicate when it references the same session /
      // refund, so another merchant's event is never disclosed or
      // used to block this one.
      const legacy = await this.repo.getPaymentEventByProviderId(
        provider, providerEventId, null,
      );
      if (
        legacy &&
        (input.checkoutSessionId &&
          legacy.checkoutSessionId === input.checkoutSessionId)
      ) existingEvent = legacy;
    }
    if ((canonical && canonical.status !== "received") || existingEvent) {
      // Final already (or a pre-inbox legacy event): record the
      // redelivery as duplicate, never re-apply.
      await this.repo.transaction(async () => {
        if (canonical && canonical.status === "received" && existingEvent) {
          await this.repo.updateConsumerInboxEntry({
            ...canonical,
            merchantId: existingEvent.merchantId ?? canonical.merchantId,
            status:
              existingEvent.outcome === "applied" ? "processed" : "rejected",
            detail: existingEvent.detail,
            processedAt: at,
          });
        }
        await this.repo.insertConsumerInboxEntry({
          id: this.idGen(),
          merchantId: canonical?.merchantId ?? existingEvent?.merchantId ?? merchantId,
          provider,
          eventId: providerEventId,
          eventType: input.type,
          payloadHash,
          status: "duplicate",
          detail: "redelivery of an already-final event; not re-applied",
          receivedAt: at,
          processedAt: at,
        });
      });
      if (existingEvent) return { event: existingEvent, duplicate: true };
      // Canonical final but no payment record (should not happen:
      // finalization commits with application). Report duplicate
      // honestly rather than applying a second time.
      throw new DomainError(
        "DUPLICATE_INBOX_EVENT",
        `Event ${provider}/${providerEventId} already ${canonical?.status}`,
      );
    }
    const entry: ConsumerInboxEntry = canonical ?? {
      id: this.idGen(),
      merchantId,
      provider,
      eventId: providerEventId,
      eventType: input.type,
      payloadHash,
      status: "received",
      detail: null,
      receivedAt: at,
      processedAt: null,
    };
    if (!canonical) {
      await this.repo.transaction(async () => {
        await this.repo.insertConsumerInboxEntry(entry);
      });
    }
    try {
      return await this.repo.transaction(async () => {
        const result = await this.applyPaymentEventInner(input, merchantId);
        await this.repo.updateConsumerInboxEntry({
          ...entry,
          merchantId: result.event.merchantId ?? entry.merchantId,
          status: result.event.outcome === "applied" ? "processed" : "rejected",
          detail: result.event.detail,
          processedAt: this.now(),
        });
        return result;
      });
    } catch (error) {
      await this.repo.transaction(async () => {
        await this.repo.updateConsumerInboxEntry({
          ...entry,
          status: "rejected",
          detail:
            error instanceof Error ? error.message.slice(0, 500) : "rejected",
          processedAt: this.now(),
        });
      });
      throw error;
    }
  }

  /**
   * Applies one signature-verified provider event (the API layer
   * verifies the signature; this method trusts that boundary and
   * enforces everything else). Idempotent per merchant on
   * (merchantId, provider, providerEventId): replays return the stored outcome
   * and never apply twice. `checkout.completed` alone never pays an
   * invoice — only `payment.succeeded` with the exact session
   * amount/currency does. Business mismatches are recorded as
   * rejected events and returned, not thrown, so the provider gets
   * an acknowledgement and stops retrying a poison event.
   */
  private async applyPaymentEventInner(
    input: PaymentEventInput,
    merchantScope: string | null = null,
  ): Promise<PaymentEventResult> {
    const provider = requireText(input.provider, "provider", 40);
    const providerEventId = requireText(
      input.providerEventId,
      "providerEventId",
      160,
    );
    const types: PaymentEventType[] = [
      "checkout.completed",
      "payment.succeeded",
      "payment.failed",
      "refund.succeeded",
      "refund.failed",
    ];
    if (!types.includes(input.type)) {
      throw new ValidationError(`Unknown payment event type: ${input.type}`);
    }
    const existing = await this.repo.getPaymentEventByProviderId(
      provider,
      providerEventId,
      merchantScope,
    );
    if (existing) {
      return { event: existing, duplicate: true };
    }
    const at = this.now();
    const record: PaymentEventRecord = {
      id: this.idGen(),
      provider,
      providerEventId,
      type: input.type,
      merchantId: null,
      invoiceId: null,
      checkoutSessionId: input.checkoutSessionId ?? null,
      amountMinor: input.amountMinor ?? null,
      currency: input.currency ?? null,
      outcome: "rejected",
      detail: null,
      payload: input.payload ?? {},
      receivedAt: at,
      appliedAt: null,
    };
    const reject = async (detail: string): Promise<PaymentEventResult> => {
      record.outcome = "rejected";
      record.detail = detail;
      await this.repo.insertPaymentEvent(record);
      return { event: record, duplicate: false };
    };

    if (input.type === "refund.succeeded" || input.type === "refund.failed") {
      const refund = input.refundId
        ? await this.repo.getPaymentRefund(input.refundId)
        : null;
      if (!refund) {
        return reject("refund not found");
      }
      record.merchantId = refund.merchantId;
      record.invoiceId = refund.invoiceId;
      if (refund.status !== "requested") {
        return reject(`refund is ${refund.status}`);
      }
      if (
        input.amountMinor !== undefined &&
        input.amountMinor !== refund.amountMinor
      ) {
        return reject("refund amount mismatch");
      }
      if (input.type === "refund.failed") {
        await this.repo.updatePaymentRefund({
          ...refund,
          status: "failed",
          resolvedAt: at,
          failureReason: optionalText(input.failureReason, "failureReason", 500),
        });
        record.outcome = "applied";
        record.appliedAt = at;
        await this.repo.insertPaymentEvent(record);
        await this.recordAudit({
          merchantId: refund.merchantId,
          actorId: "system:payment-provider",
          action: "refund_failed",
          orderId: null,
          driverId: null,
          amountMinor: refund.amountMinor,
          note: providerEventId,
          at,
        });
        await this.enqueueWebhookEvent(
          refund.merchantId, "refund.failed",
          this.webhookRefundData({
            ...refund, status: "failed", resolvedAt: at,
          }),
          at,
        );
        return { event: record, duplicate: false };
      }
      const invoice = await this.requireInvoice(refund.invoiceId);
      await this.repo.updatePaymentRefund({
        ...refund,
        status: "succeeded",
        resolvedAt: at,
        providerRefundId: input.providerRefundId ?? refund.providerRefundId,
      });
      const refunded = (invoice.amountRefundedMinor ?? 0) + refund.amountMinor;
      const updated: Invoice = {
        ...invoice,
        amountRefundedMinor: refunded,
        updatedAt: at,
      };
      const balance = invoiceBalanceMinor(updated);
      if (balance > 0 && updated.status === "paid") {
        updated.status =
          invoiceSettledMinor(updated) > 0
            ? "partially_paid"
            : updated.dueAt && Date.parse(updated.dueAt) < Date.parse(at)
              ? "overdue"
              : "issued";
        updated.paidAt = null;
      }
      await this.repo.updateInvoice(updated);
      record.outcome = "applied";
      record.appliedAt = at;
      await this.repo.insertPaymentEvent(record);
      await this.recordAudit({
        merchantId: refund.merchantId,
        actorId: "system:payment-provider",
        action: "refund_succeeded",
        orderId: null,
        driverId: null,
        amountMinor: refund.amountMinor,
        note: `${invoice.number} balance=${invoiceBalanceMinor(updated)}`,
        at,
      });
      await this.enqueueWebhookEvent(
        refund.merchantId, "refund.succeeded",
        this.webhookRefundData(
          { ...refund, status: "succeeded", resolvedAt: at },
          {
            invoice: {
              id: updated.id,
              number: updated.number,
              status: updated.status,
              balanceMinor: invoiceBalanceMinor(updated),
            },
          },
        ),
        at,
      );
      return { event: record, duplicate: false };
    }

    const session = input.checkoutSessionId
      ? await this.repo.getCheckoutSession(input.checkoutSessionId)
      : null;
    if (!session) {
      return reject("checkout session not found");
    }
    record.merchantId = session.merchantId;
    record.invoiceId = session.invoiceId;
    if (session.status === "cancelled" || session.status === "expired") {
      return reject(`checkout session is ${session.status}`);
    }
    if (Date.parse(session.expiresAt) < Date.parse(at) && session.status !== "completed") {
      const expired = { ...session, status: "expired" as const };
      await this.repo.updateCheckoutSession(expired);
      await this.enqueueWebhookEvent(
        session.merchantId, "checkout_session.expired",
        this.webhookCheckoutData(expired), at,
      );
      return reject("checkout session expired");
    }

    if (input.type === "checkout.completed") {
      // Completion is not payment: mark the session, move no money.
      if (session.status !== "completed") {
        await this.repo.updateCheckoutSession({
          ...session,
          status: "completed",
          completedAt: at,
          providerSessionId:
            input.providerSessionId ?? session.providerSessionId,
        });
      }
      record.outcome = "applied";
      record.detail = "session completed; no money applied";
      record.appliedAt = at;
      await this.repo.insertPaymentEvent(record);
      if (session.status !== "completed") {
        await this.enqueueWebhookEvent(
          session.merchantId, "checkout_session.completed",
          this.webhookCheckoutData({
            ...session, status: "completed", completedAt: at,
          }),
          at,
        );
      }
      return { event: record, duplicate: false };
    }

    if (input.type === "payment.failed") {
      record.outcome = "applied";
      record.detail = optionalText(input.failureReason, "failureReason", 500);
      record.appliedAt = at;
      await this.repo.insertPaymentEvent(record);
      await this.recordAudit({
        merchantId: session.merchantId,
        actorId: "system:payment-provider",
        action: "payment_failed",
        orderId: null,
        driverId: null,
        amountMinor: session.amountMinor,
        note: providerEventId,
        at,
      });
      await this.enqueueWebhookEvent(
        session.merchantId,
        "payment.failed",
        {
          payment: {
            checkoutSessionId: session.id,
            invoiceId: session.invoiceId,
            provider,
            amountMinor: session.amountMinor,
            currency: session.currency,
            at,
          },
        },
        at,
      );
      return { event: record, duplicate: false };
    }

    // payment.succeeded: exact amount + currency, payable invoice.
    if (input.amountMinor !== session.amountMinor) {
      return reject(
        `amount mismatch: event ${input.amountMinor} vs session ${session.amountMinor}`,
      );
    }
    if (input.currency !== session.currency) {
      return reject(
        `currency mismatch: event ${input.currency} vs session ${session.currency}`,
      );
    }
    const invoice = await this.requireInvoice(session.invoiceId);
    if (!["issued", "partially_paid", "overdue"].includes(invoice.status)) {
      return reject(`invoice is ${invoice.status}`);
    }
    if (session.amountMinor > invoiceBalanceMinor(invoice)) {
      return reject("session amount exceeds current invoice balance");
    }
    const payments = [
      ...(invoice.payments ?? []),
      {
        id: this.idGen(),
        amountMinor: session.amountMinor,
        method: provider,
        reference: providerEventId,
        note: "payment provider webhook",
        recordedBy: "system:payment-provider",
        at,
      },
    ];
    const amountPaidMinor = (invoice.amountPaidMinor ?? 0) + session.amountMinor;
    const updated: Invoice = {
      ...invoice,
      payments,
      amountPaidMinor,
      paymentMethod: provider,
      paymentReference: providerEventId,
      updatedAt: at,
    };
    if (invoiceBalanceMinor(updated) <= 0) {
      updated.status = "paid";
      updated.paidAt = at;
    } else {
      updated.status = "partially_paid";
    }
    await this.repo.updateInvoice(updated);
    if (updated.status === "paid") {
      await this.reactivatePastDueOnPayment(updated, at);
    }
    await this.repo.updateCheckoutSession({
      ...session,
      status: "completed",
      completedAt: at,
      providerSessionId: input.providerSessionId ?? session.providerSessionId,
    });
    record.outcome = "applied";
    record.appliedAt = at;
    await this.repo.insertPaymentEvent(record);
    await this.recordAudit({
      merchantId: session.merchantId,
      actorId: "system:payment-provider",
      action: "payment_succeeded",
      orderId: null,
      driverId: null,
      amountMinor: session.amountMinor,
      note: `${invoice.number} balance=${invoiceBalanceMinor(updated)}`,
      at,
    });
    await this.enqueueWebhookEvent(
      session.merchantId,
      "payment.succeeded",
      {
        payment: {
          checkoutSessionId: session.id,
          invoiceId: session.invoiceId,
          provider,
          amountMinor: session.amountMinor,
          currency: session.currency,
          at,
        },
      },
      at,
    );
    await this.enqueueWebhookEvent(
      session.merchantId, "invoice.payment_recorded",
      this.webhookInvoiceData(updated, {
        payment: { amountMinor: session.amountMinor, method: provider, at },
      }),
      at,
    );
    if (updated.status === "paid") {
      await this.enqueueWebhookEvent(
        session.merchantId, "invoice.paid",
        this.webhookInvoiceData(updated), at,
      );
    }
    if (session.status !== "completed") {
      await this.enqueueWebhookEvent(
        session.merchantId, "checkout_session.completed",
        this.webhookCheckoutData({
          ...session, status: "completed", completedAt: at,
        }),
        at,
      );
    }
    return { event: record, duplicate: false };
  }

  async listPaymentEvents(actorId: string): Promise<PaymentEventRecord[]> {
    await this.requirePlatformAdmin(actorId);
    return this.repo.listPaymentEvents();
  }

  // ---- Wave 3: tax report (G-31 preparation) --------------------------

  /**
   * VAT preparation report over issued invoices in [from, to).
   * Rate defaults to 0 and ZATCA treatment is undecided (Q-013):
   * this reconciles what invoices recorded, nothing more. Credit
   * notes carry no VAT split yet, so creditedMinor is reported
   * separately with that caveat instead of netting VAT silently.
   */
  async taxReport(
    actorId: string,
    input: { from: string; to: string },
  ): Promise<TaxReport> {
    await this.requirePlatformAdmin(actorId);
    const from = requireTimestamp(input.from, "from");
    const to = requireTimestamp(input.to, "to");
    if (Date.parse(to) <= Date.parse(from)) {
      throw new ValidationError("Tax report period end must be after start");
    }
    const invoices = (await this.repo.listInvoices()).filter(
      (invoice) =>
        invoice.status !== "draft" &&
        invoice.status !== "void" &&
        invoice.issuedAt !== null &&
        Date.parse(invoice.issuedAt) >= Date.parse(from) &&
        Date.parse(invoice.issuedAt) < Date.parse(to),
    );
    const creditNotes = (await this.repo.listCreditNotes()).filter(
      (note) =>
        Date.parse(note.createdAt) >= Date.parse(from) &&
        Date.parse(note.createdAt) < Date.parse(to),
    );
    const byRate = new Map<number, { invoices: number; subtotalMinor: number; vatMinor: number }>();
    for (const invoice of invoices) {
      const row = byRate.get(invoice.vatRateBps) ?? {
        invoices: 0,
        subtotalMinor: 0,
        vatMinor: 0,
      };
      row.invoices += 1;
      row.subtotalMinor += invoice.subtotalMinor;
      row.vatMinor += invoice.vatMinor;
      byRate.set(invoice.vatRateBps, row);
    }
    const sum = (pick: (invoice: Invoice) => number) =>
      invoices.reduce((total, invoice) => total + pick(invoice), 0);
    return {
      from,
      to,
      invoiceCount: invoices.length,
      subtotalMinor: sum((invoice) => invoice.subtotalMinor),
      vatMinor: sum((invoice) => invoice.vatMinor),
      totalMinor: sum((invoice) => invoice.totalMinor),
      paidMinor: sum((invoice) => invoice.amountPaidMinor ?? 0),
      creditedMinor: creditNotes.reduce(
        (total, note) => total + note.amountMinor,
        0,
      ),
      refundedMinor: sum((invoice) => invoice.amountRefundedMinor ?? 0),
      byVatRateBps: [...byRate.entries()]
        .sort(([a], [b]) => a - b)
        .map(([vatRateBps, row]) => ({ vatRateBps, ...row })),
      creditNoteVatSplitKnown: false,
      zatcaVerifiedAgainstOfficialSource: false,
    };
  }

  // ---- Wave 3: feature flags (S-095) ----------------------------------

  async upsertFeatureFlag(
    actorId: string,
    input: {
      key: string;
      description?: string;
      enabled: boolean;
      rolloutPercent?: number;
      merchantIds?: string[];
    },
  ): Promise<FeatureFlag> {
    const actor = await this.requirePlatformAdmin(actorId);
    const key = requireText(input.key, "key", 80);
    if (!/^[a-z0-9][a-z0-9._-]*$/.test(key)) {
      throw new ValidationError(
        "key must be lowercase letters, digits, dot, dash, or underscore",
      );
    }
    if (typeof input.enabled !== "boolean") {
      throw new ValidationError("enabled must be a boolean");
    }
    const rolloutPercent = input.rolloutPercent ?? 0;
    if (
      !Number.isInteger(rolloutPercent) ||
      rolloutPercent < 0 ||
      rolloutPercent > 100
    ) {
      throw new ValidationError("rolloutPercent must be an integer 0-100");
    }
    const merchantIds = [...new Set(input.merchantIds ?? [])];
    for (const merchantId of merchantIds) {
      await this.requireMerchant(merchantId);
    }
    const existing = await this.repo.getFeatureFlagByKey(key);
    const at = this.now();
    const flag: FeatureFlag = {
      id: existing?.id ?? this.idGen(),
      key,
      description: optionalText(input.description, "description", 500) ?? "",
      enabled: input.enabled,
      rolloutPercent,
      merchantIds,
      updatedBy: actor.id,
      createdAt: existing?.createdAt ?? at,
      updatedAt: at,
    };
    await this.repo.upsertFeatureFlag(flag);
    await this.recordAudit({
      merchantId: null,
      actorId: actor.id,
      action: "feature_flag_updated",
      orderId: null,
      driverId: null,
      amountMinor: null,
      note: `${key} enabled=${flag.enabled} rollout=${rolloutPercent}`,
      beforeSummary: existing
        ? `enabled=${existing.enabled} rollout=${existing.rolloutPercent}`
        : "none",
      afterSummary: `enabled=${flag.enabled} rollout=${rolloutPercent}`,
      at,
    });
    return flag;
  }

  async listFeatureFlags(actorId: string): Promise<FeatureFlag[]> {
    await this.requirePlatformAdmin(actorId);
    return this.repo.listFeatureFlags();
  }

  /**
   * Deterministic evaluation: explicit merchant allowlist wins,
   * then stable-hash percentage rollout. Unknown flag = false.
   * Flags never gate money or tenant-safety rules.
   */
  async evaluateFeatureFlag(
    actorId: string,
    key: string,
    merchantId: string,
  ): Promise<{ key: string; merchantId: string; enabled: boolean }> {
    await this.requireMerchantMemberOrAdmin(actorId, merchantId, { allowSuspended: true });
    const flag = await this.repo.getFeatureFlagByKey(key);
    if (!flag || !flag.enabled) {
      return { key, merchantId, enabled: false };
    }
    if (flag.merchantIds.includes(merchantId)) {
      return { key, merchantId, enabled: true };
    }
    const bucket =
      createHash("sha256")
        .update(`${key}:${merchantId}`)
        .digest()
        .readUInt32BE(0) % 100;
    return { key, merchantId, enabled: bucket < flag.rolloutPercent };
  }

  // ---- Wave 3: financial period close (S-052) -------------------------

  async closeFinancialPeriod(
    actorId: string,
    merchantId: string,
    input: { periodStart: string; periodEnd: string; note?: string | null },
  ): Promise<FinancialPeriodClose> {
    const actor = await this.requireMerchantManager(actorId, merchantId);
    const periodStart = requireTimestamp(input.periodStart, "periodStart");
    const periodEnd = requireTimestamp(input.periodEnd, "periodEnd");
    if (Date.parse(periodEnd) <= Date.parse(periodStart)) {
      throw new ValidationError("Period end must be after period start");
    }
    const overlapping = (
      await this.repo.listFinancialPeriodClosesByMerchant(merchantId)
    ).find(
      (close) =>
        close.status === "closed" &&
        Date.parse(close.periodStart) < Date.parse(periodEnd) &&
        Date.parse(periodStart) < Date.parse(close.periodEnd),
    );
    if (overlapping) {
      throw new ValidationError(
        `Period overlaps an existing close (${overlapping.periodStart} to ${overlapping.periodEnd})`,
      );
    }
    const at = this.now();
    const close: FinancialPeriodClose = {
      id: this.idGen(),
      merchantId,
      periodStart,
      periodEnd,
      status: "closed",
      note: optionalText(input.note, "note", LIMITS.note),
      closedBy: actor.id,
      closedAt: at,
      reopenedBy: null,
      reopenedAt: null,
      reopenReason: null,
    };
    await this.repo.insertFinancialPeriodClose(close);
    await this.recordAudit({
      merchantId,
      actorId: actor.id,
      action: "financial_period_closed",
      orderId: null,
      driverId: null,
      amountMinor: null,
      note: `${periodStart} to ${periodEnd}`,
      at,
    });
    await this.enqueueWebhookEvent(
      merchantId, "financial_period.closed",
      this.webhookPeriodData(close), at,
    );
    return close;
  }

  async reopenFinancialPeriod(
    actorId: string,
    merchantId: string,
    closeId: string,
    input: { reason: string },
  ): Promise<FinancialPeriodClose> {
    const actor = await this.requireMerchantManagerOrAdmin(actorId, merchantId);
    const reason = requireText(input.reason, "reason", LIMITS.reason);
    const close = await this.repo.getFinancialPeriodClose(closeId);
    if (!close) {
      throw new NotFoundError(`Financial period close ${closeId} not found`);
    }
    if (close.merchantId !== merchantId) {
      throw new TenantIsolationError(
        "Financial period close belongs to a different merchant",
      );
    }
    if (close.status !== "closed") {
      throw new ValidationError("Financial period is not closed");
    }
    const at = this.now();
    const updated: FinancialPeriodClose = {
      ...close,
      status: "reopened",
      reopenedBy: actor.id,
      reopenedAt: at,
      reopenReason: reason,
    };
    await this.repo.updateFinancialPeriodClose(updated);
    await this.recordAudit({
      merchantId,
      actorId: actor.id,
      action: "financial_period_reopened",
      orderId: null,
      driverId: null,
      amountMinor: null,
      note: reason,
      at,
    });
    await this.enqueueWebhookEvent(
      merchantId, "financial_period.reopened",
      this.webhookPeriodData(updated), at,
    );
    return updated;
  }

  async listFinancialPeriodCloses(
    actorId: string,
    merchantId: string,
  ): Promise<FinancialPeriodClose[]> {
    await this.requireMerchantManagerOrAdmin(actorId, merchantId, { allowSuspended: true });
    return this.repo.listFinancialPeriodClosesByMerchant(merchantId);
  }

  /**
   * Money mutations dated inside a closed period are refused
   * (S-052). Corrections belong in an open period as adjustments,
   * or the period is explicitly reopened with a reason.
   */
  private async assertFinancialPeriodOpen(
    merchantId: string,
    at: string,
  ): Promise<void> {
    const closed = (
      await this.repo.listFinancialPeriodClosesByMerchant(merchantId)
    ).find(
      (close) =>
        close.status === "closed" &&
        Date.parse(at) >= Date.parse(close.periodStart) &&
        Date.parse(at) < Date.parse(close.periodEnd),
    );
    if (closed) {
      throw new DomainError(
        "FINANCIAL_PERIOD_CLOSED",
        `Financial period ${closed.periodStart} to ${closed.periodEnd} is closed`,
        {
          messageAr: "الفترة المالية مغلقة؛ سجّل التصحيح في فترة مفتوحة.",
        },
      );
    }
  }

  // ---- Wave 4: operations intelligence (manager-only, read-only) ----

  /**
   * Route sequencing suggestion: nearest-neighbor + 2-opt over
   * dropoff coordinates. NEVER assigns or mutates an order — the
   * manager applies (or ignores) the suggestion through the normal
   * assignment flow, which re-checks capacity and zones.
   *
   * Candidate set: explicit orderIds, else a driver's assigned
   * non-terminal orders (source "driver"), else unassigned orders.
   * With source "unassigned" plus a driverId, that driver is the
   * prospective assignee for capacity/zone checks. Orders without
   * dropoff coordinates are listed separately, never placed by
   * guesswork. Distances are haversine estimates, not road routes.
   */
  async suggestRouteSequence(
    actorId: string,
    merchantId: string,
    input: {
      driverId?: string | null;
      source?: "driver" | "unassigned";
      orderIds?: string[];
      startLocation?: GeoPoint | null;
      maxStops?: number;
      /**
       * Wave 8 (pattern 6): per-call distance provider override.
       * Default is the service-level provider (haversine unless a
       * routing table service was configured at construction).
       */
      distanceProvider?: DistanceProvider;
    } = {},
  ): Promise<RouteSuggestion> {
    await this.requireMerchantManager(actorId, merchantId, { allowSuspended: true });
    if (
      input.source !== undefined &&
      input.source !== "driver" &&
      input.source !== "unassigned"
    ) {
      throw new ValidationError('source must be "driver" or "unassigned"');
    }
    if (
      input.maxStops !== undefined &&
      (!Number.isInteger(input.maxStops) ||
        input.maxStops < 1 ||
        input.maxStops > 500)
    ) {
      throw new ValidationError("maxStops must be an integer 1-500");
    }
    const driver = input.driverId
      ? await this.requireDriverInMerchant(merchantId, input.driverId)
      : null;
    const allOrders = await this.repo.listOrdersByMerchant(merchantId);
    const source: RouteSuggestion["source"] =
      input.orderIds !== undefined
        ? "explicit"
        : (input.source ?? (driver ? "driver" : "unassigned"));
    if (source === "driver" && !driver) {
      throw new ValidationError(
        'driverId is required when source is "driver"',
      );
    }
    let candidates: Order[];
    if (source === "explicit") {
      const orderIds = input.orderIds ?? [];
      if (
        !Array.isArray(orderIds) ||
        orderIds.length === 0 ||
        orderIds.length > 500 ||
        new Set(orderIds).size !== orderIds.length
      ) {
        throw new ValidationError(
          "orderIds must be 1-500 unique order ids",
        );
      }
      candidates = [];
      for (const orderId of orderIds) {
        candidates.push(await this.requireOrderInMerchant(merchantId, orderId));
      }
    } else if (source === "driver") {
      candidates = allOrders.filter(
        (order) => order.driverId === driver!.id,
      );
    } else {
      candidates = allOrders.filter((order) => order.driverId === null);
    }

    const terminal = new Set(["delivered", "returned", "cancelled"]);
    const excluded: RouteSuggestion["excluded"] = [];
    const withoutCoordinates: RouteSuggestion["withoutCoordinates"] = [];
    const routable: Order[] = [];
    const driverZones = driver?.zoneIds ?? [];
    for (const order of candidates) {
      const ref = {
        orderId: order.id,
        orderNumber: order.orderNumber ?? null,
      };
      if (terminal.has(order.status)) {
        excluded.push({ ...ref, reason: "terminal_status" });
        continue;
      }
      if (
        source === "explicit" &&
        driver &&
        order.driverId !== null &&
        order.driverId !== driver.id
      ) {
        excluded.push({ ...ref, reason: "assigned_to_other_driver" });
        continue;
      }
      if (
        driver &&
        driverZones.length > 0 &&
        order.zoneId != null &&
        !driverZones.includes(order.zoneId)
      ) {
        excluded.push({ ...ref, reason: "zone_incompatible" });
        continue;
      }
      if (!order.dropoffLocation || !isValidGeoPoint(order.dropoffLocation)) {
        withoutCoordinates.push(ref);
        continue;
      }
      routable.push(order);
    }

    const activeOrders = driver
      ? allOrders.filter(
          (order) =>
            order.driverId === driver.id &&
            ACTIVE_ORDER_STATUSES.includes(order.status),
        ).length
      : 0;
    let limitApplied: number | null = input.maxStops ?? null;
    if (driver && driver.maxActiveOrders != null) {
      // Own assigned stops already occupy capacity; prospective
      // (unassigned/explicit-unassigned) stops fit in what remains.
      const ownStopsOnly =
        source === "driver" ||
        (source === "explicit" &&
          candidates.length > 0 &&
          candidates.every((order) => order.driverId === driver.id));
      const capacityLimit = ownStopsOnly
        ? driver.maxActiveOrders
        : Math.max(0, driver.maxActiveOrders - activeOrders);
      limitApplied =
        limitApplied === null
          ? capacityLimit
          : Math.min(limitApplied, capacityLimit);
    }

    const startLocation =
      input.startLocation !== undefined && input.startLocation !== null
        ? optionalGeoPoint(input.startLocation, "startLocation")
        : driver
          ? await this.repo
              .getDriverLocation(driver.id)
              .then((location) =>
                location && location.merchantId === merchantId
                  ? { lat: location.lat, lng: location.lng }
                  : null,
              )
          : null;
    const sequenced = await sequenceRouteWithProvider(
      routable.map((order) => ({
        orderId: order.id,
        orderNumber: order.orderNumber ?? null,
        location: order.dropoffLocation as GeoPoint,
      })),
      startLocation,
      {
        distanceProvider: input.distanceProvider ?? this.distanceProvider,
      },
    );
    const orderById = new Map(routable.map((order) => [order.id, order]));
    const kept =
      limitApplied === null
        ? sequenced.stops
        : sequenced.stops.slice(0, limitApplied);
    const deferred =
      limitApplied === null ? [] : sequenced.stops.slice(limitApplied);
    // Recompute legs for the kept prefix (truncation only drops the
    // tail, so kept legs/cumulative are already exact).
    const totalDistanceMeters =
      kept.length === 0
        ? 0
        : kept[kept.length - 1].cumulativeDistanceMeters;
    const totalDurationSeconds =
      kept.length === 0
        ? 0
        : kept[kept.length - 1].cumulativeDurationSeconds;
    return {
      merchantId,
      driverId: driver?.id ?? null,
      source,
      suggestionOnly: true,
      distanceProvider: sequenced.provider,
      startLocation,
      stops: kept.map((stop) => ({
        sequence: stop.sequence,
        orderId: stop.orderId,
        orderNumber: stop.orderNumber,
        location: stop.location,
        zoneId: orderById.get(stop.orderId)?.zoneId ?? null,
        branchId: orderById.get(stop.orderId)?.branchId ?? null,
        legDistanceMeters: stop.legDistanceMeters,
        cumulativeDistanceMeters: stop.cumulativeDistanceMeters,
        legDurationSeconds: stop.legDurationSeconds,
      })),
      totalDistanceMeters,
      totalDurationSeconds,
      nearestNeighborDistanceMeters:
        sequenced.nearestNeighborDistanceMeters,
      improvementMeters: sequenced.improvementMeters,
      withoutCoordinates,
      excluded,
      deferredOverCapacity: deferred.map((stop) => ({
        orderId: stop.orderId,
        orderNumber: stop.orderNumber,
      })),
      capacity: {
        maxActiveOrders: driver?.maxActiveOrders ?? null,
        activeOrders,
        limitApplied,
      },
      generatedAt: this.now(),
    };
  }

  /**
   * Cash anomaly flags per driver over [from, to): frequent partial
   * collections, repeated/large shortage adjustments, and high
   * cumulative cash outstanding. Thresholds are configurable
   * proposal defaults; a flag prompts review, nothing is sanctioned
   * or mutated. Defaults to the last 30 days.
   */
  async cashAnomalyReport(
    actorId: string,
    merchantId: string,
    input: {
      from?: string;
      to?: string;
      thresholds?: Partial<CashAnomalyThresholds>;
    } = {},
  ): Promise<CashAnomalyReport> {
    await this.requireMerchantManager(actorId, merchantId, { allowSuspended: true });
    const to = input.to
      ? requireTimestamp(input.to, "to")
      : this.now();
    const from = input.from
      ? requireTimestamp(input.from, "from")
      : new Date(Date.parse(to) - 30 * 86_400_000).toISOString();
    if (Date.parse(from) >= Date.parse(to)) {
      throw new ValidationError("from must be before to");
    }
    const thresholds = resolveCashAnomalyThresholds(input.thresholds);
    const inPeriod = (iso: string) =>
      Date.parse(iso) >= Date.parse(from) && Date.parse(iso) < Date.parse(to);
    const throughEnd = (iso: string) => Date.parse(iso) < Date.parse(to);
    const drivers = await this.repo.listDriversByMerchant(merchantId);
    const collections =
      await this.repo.listCodCollectionsByMerchant(merchantId);
    const handovers = await this.repo.listCodHandoversByMerchant(merchantId);
    const adjustments =
      await this.repo.listCashAdjustmentsByMerchant(merchantId);
    const debtByDriver = (
      await this.repo.listDebtCollectionsByMerchant(merchantId)
    ).filter((entry) => entry.collectedBy === "driver");
    const sum = <T,>(rows: T[], pick: (row: T) => number) =>
      rows.reduce((total, row) => total + pick(row), 0);

    const rows: CashAnomalyDriver[] = drivers.map((driver) => {
      const ownCollections = collections.filter(
        (c) => c.driverId === driver.id && inPeriod(c.at),
      );
      const ownAdjustments = adjustments.filter(
        (a) => a.driverId === driver.id && inPeriod(a.at),
      );
      const shortages = ownAdjustments.filter(
        (a) => a.kind === "discrepancy_shortage",
      );
      const ownHandovers = handovers.filter(
        (h) => h.driverId === driver.id && inPeriod(h.at),
      );
      const partialCollections = ownCollections.filter(
        (c) => c.partial,
      ).length;
      const partialRate =
        ownCollections.length === 0
          ? 0
          : partialCollections / ownCollections.length;
      const shortageMinor = sum(shortages, (a) => a.magnitudeMinor);
      const outstandingMinor =
        sum(
          collections.filter(
            (c) => c.driverId === driver.id && throughEnd(c.at),
          ),
          (c) => c.collectedMinor,
        ) +
        sum(
          debtByDriver.filter(
            (c) => c.driverId === driver.id && throughEnd(c.at),
          ),
          (c) => c.amountMinor,
        ) -
        sum(
          handovers.filter(
            (h) => h.driverId === driver.id && throughEnd(h.at),
          ),
          (h) => h.amountMinor,
        ) +
        sum(
          adjustments.filter(
            (a) => a.driverId === driver.id && throughEnd(a.at),
          ),
          (a) => a.amountMinor,
        );
      const flags: CashAnomalyDriver["flags"] = [];
      if (
        ownCollections.length >= thresholds.minCollections &&
        partialRate >= thresholds.partialRateThreshold &&
        partialCollections > 0
      ) {
        flags.push({
          type: "frequent_partial_collection",
          detail:
            `${partialCollections}/${ownCollections.length} partial ` +
            `collections (rate ${partialRate.toFixed(2)} >= ` +
            `${thresholds.partialRateThreshold})`,
        });
      }
      if (
        shortages.length >= thresholds.shortageCountThreshold &&
        shortages.length > 0
      ) {
        flags.push({
          type: "repeated_shortage",
          detail:
            `${shortages.length} shortage adjustments >= ` +
            `${thresholds.shortageCountThreshold}`,
        });
      }
      if (
        shortageMinor >= thresholds.shortageMinorThreshold &&
        shortageMinor > 0
      ) {
        flags.push({
          type: "large_shortage_total",
          detail:
            `shortage total ${shortageMinor} minor >= ` +
            `${thresholds.shortageMinorThreshold}`,
        });
      }
      if (outstandingMinor > thresholds.outstandingMinorThreshold) {
        flags.push({
          type: "high_outstanding",
          detail:
            `cash outstanding ${outstandingMinor} minor > ` +
            `${thresholds.outstandingMinorThreshold}`,
        });
      }
      return {
        driverId: driver.id,
        driverName: driver.name,
        collections: ownCollections.length,
        collectedMinor: sum(ownCollections, (c) => c.collectedMinor),
        expectedMinor: sum(ownCollections, (c) => c.expectedMinor),
        partialCollections,
        partialRate,
        partialOutstandingMinor: sum(
          ownCollections,
          (c) => c.outstandingMinor,
        ),
        shortageAdjustments: shortages.length,
        shortageMinor,
        adjustmentsMinor: sum(ownAdjustments, (a) => a.amountMinor),
        handovers: ownHandovers.length,
        handedOverMinor: sum(ownHandovers, (h) => h.amountMinor),
        disputedHandovers: ownHandovers.filter(
          (h) => handoverAckStatus(h) === "disputed",
        ).length,
        outstandingMinor,
        flags,
      };
    });
    return {
      merchantId,
      from,
      to,
      thresholds,
      thresholdsAreProposal: true,
      drivers: rows,
      flaggedDrivers: rows.filter((row) => row.flags.length > 0).length,
    };
  }

  /**
   * Daily reconciliation for one merchant-local day (manager only):
   * collections, handovers, adjustments, debt movements, delivery
   * fees, and driver earnings, with the zero-difference equation
   * computed explicitly plus integrity checks that catch
   * inconsistent records (collection expected != collected +
   * outstanding, adjustment sign contradicting its kind, negative
   * closing cash/debt) instead of assuming balance.
   */
  async dailyReconciliation(
    actorId: string,
    merchantId: string,
    dateInput?: string,
  ): Promise<DailyReconciliation> {
    await this.requireMerchantManager(actorId, merchantId, { allowSuspended: true });
    const merchant = await this.requireMerchant(merchantId);
    const timezone = merchantTimezone(merchant);
    const date = dateInput ?? localDateOf(this.now(), timezone);
    if (!isRealCalendarDate(date)) {
      throw new ValidationError("date must be a real YYYY-MM-DD date");
    }
    const startMs = zonedMidnightUtcMs(date, timezone);
    const endMs = zonedMidnightUtcMs(addDaysToDateString(date, 1), timezone);
    const before = (iso: string) => Date.parse(iso) < startMs;
    const inDay = (iso: string) => {
      const ms = Date.parse(iso);
      return ms >= startMs && ms < endMs;
    };
    const throughDay = (iso: string) => Date.parse(iso) < endMs;
    const sum = <T,>(rows: T[], pick: (row: T) => number) =>
      rows.reduce((total, row) => total + pick(row), 0);

    const collections =
      await this.repo.listCodCollectionsByMerchant(merchantId);
    const handovers = await this.repo.listCodHandoversByMerchant(merchantId);
    const adjustments =
      await this.repo.listCashAdjustmentsByMerchant(merchantId);
    const debtCollections =
      await this.repo.listDebtCollectionsByMerchant(merchantId);
    const writeOffs = await this.repo.listDebtWriteOffsByMerchant(merchantId);
    const earnings =
      await this.repo.listDriverEarningsByMerchant(merchantId);
    const orders = await this.repo.listOrdersByMerchant(merchantId);
    const events = await this.repo.listOrderEventsByMerchant(merchantId);
    const drivers = await this.repo.listDriversByMerchant(merchantId);
    const debtByDriver = debtCollections.filter(
      (entry) => entry.collectedBy === "driver",
    );
    const debtDirect = debtCollections.filter(
      (entry) => entry.collectedBy === "manager",
    );

    const driverCash = (when: (iso: string) => boolean, driverId?: string) =>
      sum(
        collections.filter(
          (c) => when(c.at) && (driverId === undefined || c.driverId === driverId),
        ),
        (c) => c.collectedMinor,
      ) +
      sum(
        debtByDriver.filter(
          (c) => when(c.at) && (driverId === undefined || c.driverId === driverId),
        ),
        (c) => c.amountMinor,
      ) -
      sum(
        handovers.filter(
          (h) => when(h.at) && (driverId === undefined || h.driverId === driverId),
        ),
        (h) => h.amountMinor,
      ) +
      sum(
        adjustments.filter(
          (a) => when(a.at) && (driverId === undefined || a.driverId === driverId),
        ),
        (a) => a.amountMinor,
      );

    const openingDriverCashMinor = driverCash(before);
    const closingDriverCashMinor = driverCash(throughDay);
    const collectionsMinor = sum(
      collections.filter((c) => inDay(c.at)),
      (c) => c.collectedMinor,
    );
    const expectedCollectionsMinor = sum(
      collections.filter((c) => inDay(c.at)),
      (c) => c.expectedMinor,
    );
    const partialOutstandingCreatedMinor = sum(
      collections.filter((c) => inDay(c.at)),
      (c) => c.outstandingMinor,
    );
    const debtCollectedByDriverMinor = sum(
      debtByDriver.filter((c) => inDay(c.at)),
      (c) => c.amountMinor,
    );
    const debtCollectedDirectMinor = sum(
      debtDirect.filter((c) => inDay(c.at)),
      (c) => c.amountMinor,
    );
    const debtWrittenOffMinor = sum(
      writeOffs.filter((w) => inDay(w.at)),
      (w) => w.amountMinor,
    );
    const handoversMinor = sum(
      handovers.filter((h) => inDay(h.at)),
      (h) => h.amountMinor,
    );
    const adjustmentsMinor = sum(
      adjustments.filter((a) => inDay(a.at)),
      (a) => a.amountMinor,
    );
    const customerDebt = (when: (iso: string) => boolean) =>
      sum(collections.filter((c) => when(c.at)), (c) => c.outstandingMinor) -
      sum(debtCollections.filter((c) => when(c.at)), (c) => c.amountMinor) -
      sum(writeOffs.filter((w) => when(w.at)), (w) => w.amountMinor);
    const openingCustomerDebtMinor = customerDebt(before);
    const closingCustomerDebtMinor = customerDebt(throughDay);

    const deliveredOrderIds = new Set(
      events
        .filter((event) => event.toStatus === "delivered" && inDay(event.at))
        .map((event) => event.orderId),
    );
    const deliveryFeesMinor = sum(
      orders.filter((order) => deliveredOrderIds.has(order.id)),
      (order) => order.deliveryFee?.amountMinor ?? 0,
    );
    const driverEarningsMinor = sum(
      earnings.filter((earning) => inDay(earning.at)),
      (earning) => earning.amountMinor,
    );

    const inflowsMinor = collectionsMinor + debtCollectedByDriverMinor;
    const differenceMinor =
      openingDriverCashMinor +
      inflowsMinor -
      handoversMinor +
      adjustmentsMinor -
      closingDriverCashMinor;

    // Integrity checks against independently stated expectations.
    const expectedSignedAdjustment = (a: CashAdjustment) =>
      a.kind === "discrepancy_shortage"
        ? -a.magnitudeMinor
        : a.kind === "correction"
          ? a.amountMinor
          : a.magnitudeMinor;
    const dayAdjustments = adjustments.filter((a) => inDay(a.at));
    const driverRows = drivers.map((driver) => ({
      driverId: driver.id,
      driverName: driver.name,
      openingMinor: driverCash(before, driver.id),
      collectedMinor:
        sum(
          collections.filter((c) => c.driverId === driver.id && inDay(c.at)),
          (c) => c.collectedMinor,
        ) +
        sum(
          debtByDriver.filter((c) => c.driverId === driver.id && inDay(c.at)),
          (c) => c.amountMinor,
        ),
      handedOverMinor: sum(
        handovers.filter((h) => h.driverId === driver.id && inDay(h.at)),
        (h) => h.amountMinor,
      ),
      adjustmentsMinor: sum(
        adjustments.filter((a) => a.driverId === driver.id && inDay(a.at)),
        (a) => a.amountMinor,
      ),
      closingMinor: driverCash(throughDay, driver.id),
    }));
    const checks: ReconciliationCheck[] = [
      {
        key: "driver_cash_equation",
        expectedMinor: closingDriverCashMinor,
        actualMinor:
          openingDriverCashMinor +
          inflowsMinor -
          handoversMinor +
          adjustmentsMinor,
        differenceMinor,
        ok: differenceMinor === 0,
      },
      {
        key: "collection_expected_identity",
        expectedMinor: expectedCollectionsMinor,
        actualMinor: collectionsMinor + partialOutstandingCreatedMinor,
        differenceMinor:
          expectedCollectionsMinor -
          (collectionsMinor + partialOutstandingCreatedMinor),
        ok:
          expectedCollectionsMinor ===
          collectionsMinor + partialOutstandingCreatedMinor,
      },
      {
        key: "customer_debt_equation",
        expectedMinor: closingCustomerDebtMinor,
        actualMinor:
          openingCustomerDebtMinor +
          partialOutstandingCreatedMinor -
          debtCollectedByDriverMinor -
          debtCollectedDirectMinor -
          debtWrittenOffMinor,
        differenceMinor:
          openingCustomerDebtMinor +
          partialOutstandingCreatedMinor -
          debtCollectedByDriverMinor -
          debtCollectedDirectMinor -
          debtWrittenOffMinor -
          closingCustomerDebtMinor,
        ok:
          openingCustomerDebtMinor +
            partialOutstandingCreatedMinor -
            debtCollectedByDriverMinor -
            debtCollectedDirectMinor -
            debtWrittenOffMinor ===
          closingCustomerDebtMinor,
      },
      {
        key: "adjustment_sign_consistency",
        expectedMinor: sum(dayAdjustments, expectedSignedAdjustment),
        actualMinor: adjustmentsMinor,
        differenceMinor:
          adjustmentsMinor - sum(dayAdjustments, expectedSignedAdjustment),
        ok:
          adjustmentsMinor ===
          sum(dayAdjustments, expectedSignedAdjustment),
      },
      {
        key: "closing_cash_non_negative",
        expectedMinor: 0,
        actualMinor: Math.min(
          closingDriverCashMinor,
          ...driverRows.map((row) => row.closingMinor),
        ),
        differenceMinor: Math.min(
          0,
          closingDriverCashMinor,
          ...driverRows.map((row) => row.closingMinor),
        ),
        ok:
          closingDriverCashMinor >= 0 &&
          driverRows.every((row) => row.closingMinor >= 0),
      },
      {
        key: "closing_debt_non_negative",
        expectedMinor: 0,
        actualMinor: closingCustomerDebtMinor,
        differenceMinor: Math.min(0, closingCustomerDebtMinor),
        ok: closingCustomerDebtMinor >= 0,
      },
    ];
    return {
      merchantId,
      date,
      timezone,
      openingDriverCashMinor,
      collectionsMinor,
      expectedCollectionsMinor,
      partialOutstandingCreatedMinor,
      debtCollectedByDriverMinor,
      debtCollectedDirectMinor,
      debtWrittenOffMinor,
      handoversMinor,
      adjustmentsMinor,
      closingDriverCashMinor,
      openingCustomerDebtMinor,
      closingCustomerDebtMinor,
      deliveryFeesMinor,
      driverEarningsMinor,
      equation: {
        openingMinor: openingDriverCashMinor,
        inflowsMinor,
        handoversMinor,
        adjustmentsMinor,
        closingMinor: closingDriverCashMinor,
        differenceMinor,
      },
      checks,
      balanced: checks.every((check) => check.ok),
      drivers: driverRows,
    };
  }

  /**
   * Accounting journal export (manager only): balanced debit/credit
   * entries for collections (incl. partial receivable), debt
   * collections/write-offs, handovers, adjustments, driver
   * earnings, and delivery fees over [from, to) — or one
   * merchant-local `date`. Every entry balances by construction and
   * is re-proved in buildJournal; totals are exact minor units.
   */
  async accountingJournal(
    actorId: string,
    merchantId: string,
    input: { from?: string; to?: string; date?: string } = {},
  ): Promise<AccountingJournal> {
    await this.requireMerchantManager(actorId, merchantId, { allowSuspended: true });
    const merchant = await this.requireMerchant(merchantId);
    const timezone = merchantTimezone(merchant);
    let from: string;
    let to: string;
    if (input.date !== undefined) {
      if (!isRealCalendarDate(input.date)) {
        throw new ValidationError("date must be a real YYYY-MM-DD date");
      }
      from = new Date(
        zonedMidnightUtcMs(input.date, timezone),
      ).toISOString();
      to = new Date(
        zonedMidnightUtcMs(addDaysToDateString(input.date, 1), timezone),
      ).toISOString();
    } else {
      to = input.to ? requireTimestamp(input.to, "to") : this.now();
      from = input.from
        ? requireTimestamp(input.from, "from")
        : new Date(
            zonedMidnightUtcMs(
              localDateOf(to, timezone),
              timezone,
            ),
          ).toISOString();
    }
    if (Date.parse(from) >= Date.parse(to)) {
      throw new ValidationError("from must be before to");
    }
    const inPeriod = (iso: string) =>
      Date.parse(iso) >= Date.parse(from) && Date.parse(iso) < Date.parse(to);
    const policy = await this.repo.getPricingPolicyByMerchant(merchantId);
    const currency = policy?.currency ?? "SAR";

    const inputs: JournalEntryInput[] = [];
    const collections =
      await this.repo.listCodCollectionsByMerchant(merchantId);
    for (const collection of collections.filter((c) => inPeriod(c.at))) {
      const lines: JournalEntryInput["lines"] = [];
      if (collection.collectedMinor > 0) {
        lines.push({
          account: "driverCash",
          debitMinor: collection.collectedMinor,
          creditMinor: 0,
          driverId: collection.driverId,
          orderId: collection.orderId,
        });
      }
      if (collection.outstandingMinor > 0) {
        lines.push({
          account: "customerReceivable",
          debitMinor: collection.outstandingMinor,
          creditMinor: 0,
          driverId: collection.driverId,
          orderId: collection.orderId,
        });
      }
      const total = collection.collectedMinor + collection.outstandingMinor;
      if (total === 0) continue;
      lines.push({
        account: "merchantCodPayable",
        debitMinor: 0,
        creditMinor: total,
        driverId: collection.driverId,
        orderId: collection.orderId,
      });
      inputs.push({
        at: collection.at,
        sourceType: "cod_collection",
        sourceId: collection.id,
        memo: collection.partial
          ? "COD partial collection at delivery"
          : "COD collection at delivery",
        lines,
      });
    }
    const debtCollections =
      await this.repo.listDebtCollectionsByMerchant(merchantId);
    for (const entry of debtCollections.filter((c) => inPeriod(c.at))) {
      inputs.push({
        at: entry.at,
        sourceType: "debt_collection",
        sourceId: entry.id,
        memo:
          entry.collectedBy === "driver"
            ? "Customer debt collected by driver"
            : "Customer debt paid directly to merchant",
        lines: [
          {
            account:
              entry.collectedBy === "driver" ? "driverCash" : "merchantCash",
            debitMinor: entry.amountMinor,
            creditMinor: 0,
            driverId: entry.driverId,
            orderId: entry.orderId,
          },
          {
            account: "customerReceivable",
            debitMinor: 0,
            creditMinor: entry.amountMinor,
            driverId: entry.driverId,
            orderId: entry.orderId,
          },
        ],
      });
    }
    const writeOffs = await this.repo.listDebtWriteOffsByMerchant(merchantId);
    for (const entry of writeOffs.filter((w) => inPeriod(w.at))) {
      inputs.push({
        at: entry.at,
        sourceType: "debt_write_off",
        sourceId: entry.id,
        memo: `Customer debt written off: ${entry.reason}`,
        lines: [
          {
            account: "badDebtExpense",
            debitMinor: entry.amountMinor,
            creditMinor: 0,
            orderId: entry.orderId,
          },
          {
            account: "customerReceivable",
            debitMinor: 0,
            creditMinor: entry.amountMinor,
            orderId: entry.orderId,
          },
        ],
      });
    }
    const handovers = await this.repo.listCodHandoversByMerchant(merchantId);
    for (const handover of handovers.filter((h) => inPeriod(h.at))) {
      if (handover.amountMinor === 0) continue;
      inputs.push({
        at: handover.at,
        sourceType: "cod_handover",
        sourceId: handover.id,
        memo: "Driver cash handover to merchant",
        lines: [
          {
            account: "merchantCash",
            debitMinor: handover.amountMinor,
            creditMinor: 0,
            driverId: handover.driverId,
          },
          {
            account: "driverCash",
            debitMinor: 0,
            creditMinor: handover.amountMinor,
            driverId: handover.driverId,
          },
        ],
      });
    }
    const adjustments =
      await this.repo.listCashAdjustmentsByMerchant(merchantId);
    for (const adjustment of adjustments.filter((a) => inPeriod(a.at))) {
      const magnitude = Math.abs(adjustment.amountMinor);
      if (magnitude === 0) continue;
      const positive = adjustment.amountMinor > 0;
      inputs.push({
        at: adjustment.at,
        sourceType: "cash_adjustment",
        sourceId: adjustment.id,
        memo: `Cash adjustment (${adjustment.kind}): ${adjustment.reason}`,
        lines: [
          {
            account: positive ? "driverCash" : "cashAdjustmentClearing",
            debitMinor: magnitude,
            creditMinor: 0,
            driverId: adjustment.driverId,
          },
          {
            account: positive ? "cashAdjustmentClearing" : "driverCash",
            debitMinor: 0,
            creditMinor: magnitude,
            driverId: adjustment.driverId,
          },
        ],
      });
    }
    const earnings =
      await this.repo.listDriverEarningsByMerchant(merchantId);
    for (const earning of earnings.filter((e) => inPeriod(e.at))) {
      if (earning.amountMinor === 0) continue;
      inputs.push({
        at: earning.at,
        sourceType: "driver_earning",
        sourceId: earning.id,
        memo: `Driver earning (${earning.kind})`,
        lines: [
          {
            account: "driverPayExpense",
            debitMinor: earning.amountMinor,
            creditMinor: 0,
            driverId: earning.driverId,
            orderId: earning.orderId,
          },
          {
            account: "driverPayPayable",
            debitMinor: 0,
            creditMinor: earning.amountMinor,
            driverId: earning.driverId,
            orderId: earning.orderId,
          },
        ],
      });
    }
    const orders = await this.repo.listOrdersByMerchant(merchantId);
    const events = await this.repo.listOrderEventsByMerchant(merchantId);
    const deliveredAt = new Map<string, string>();
    for (const event of events) {
      if (event.toStatus === "delivered" && inPeriod(event.at)) {
        const previous = deliveredAt.get(event.orderId);
        if (!previous || event.at < previous) {
          deliveredAt.set(event.orderId, event.at);
        }
      }
    }
    for (const order of orders) {
      const at = deliveredAt.get(order.id);
      const fee = order.deliveryFee?.amountMinor ?? 0;
      if (!at || fee === 0) continue;
      inputs.push({
        at,
        sourceType: "delivery_fee",
        sourceId: order.id,
        memo: "Delivery fee on delivered order",
        lines: [
          {
            account: "deliveryFeeReceivable",
            debitMinor: fee,
            creditMinor: 0,
            driverId: order.driverId,
            orderId: order.id,
          },
          {
            account: "deliveryFeeRevenue",
            debitMinor: 0,
            creditMinor: fee,
            driverId: order.driverId,
            orderId: order.id,
          },
        ],
      });
    }

    const entries = buildJournal(inputs);
    const debitMinor = entries.reduce(
      (sum, entry) => sum + entry.debitMinor,
      0,
    );
    const creditMinor = entries.reduce(
      (sum, entry) => sum + entry.creditMinor,
      0,
    );
    const csv = toCsv(
      [
        "entryId", "date", "accountCode", "accountName", "debitMinor",
        "creditMinor", "currency", "memo", "sourceType", "sourceId",
        "driverId", "orderId",
      ],
      entries.flatMap((entry) =>
        entry.lines.map((line) => [
          entry.entryId,
          entry.at,
          line.accountCode,
          line.accountName,
          line.debitMinor,
          line.creditMinor,
          currency,
          entry.memo,
          entry.sourceType,
          entry.sourceId,
          line.driverId,
          line.orderId,
        ]),
      ),
    );
    return {
      merchantId,
      from,
      to,
      currency,
      accountsAreProposal: true,
      entries,
      totals: {
        debitMinor,
        creditMinor,
        differenceMinor: debitMinor - creditMinor,
      },
      csv,
    };
  }

  // ---- Wave 3: merchant self-service subscription (S-062) -------------

  /** Manager changes own plan (same no-proration rule as admin). */
  async merchantChangePlan(
    actorId: string,
    merchantId: string,
    input: { planId: string },
  ): Promise<Subscription> {
    const actor = await this.requireMerchantManager(actorId, merchantId);
    return this.changePlanInternal(actor, merchantId, input);
  }

  async merchantCancelSubscription(
    actorId: string,
    merchantId: string,
  ): Promise<Subscription> {
    const actor = await this.requireMerchantManager(actorId, merchantId);
    return this.cancelSubscriptionInternal(actor, merchantId);
  }

  async merchantReactivateSubscription(
    actorId: string,
    merchantId: string,
  ): Promise<Subscription> {
    const actor = await this.requireMerchantManager(actorId, merchantId);
    return this.reactivateSubscriptionInternal(actor, merchantId);
  }

  // ---- Wave 5: address book + recurring orders -----------------------


  // ---- Wave 7: batch labels, customer self-service, return pickups --

  /**
   * Batch order labels in ONE request (Wave 6 limit: one label per
   * request). Manager/staff only, max 100 ids, duplicates collapsed
   * preserving first-seen order; per-order failures are reported,
   * never silently dropped, and never fail the whole batch.
   */
  async getOrderLabels(
    actorId: string,
    merchantId: string,
    orderIds: string[],
  ): Promise<{
    labels: OrderLabel[];
    failures: { orderId: string; errorCode: string; error: string }[];
  }> {
    const actor = await this.requireMerchantMember(actorId, merchantId, { allowSuspended: true });
    if (actor.role !== "merchant_manager" && actor.role !== "merchant_staff") {
      throw new ForbiddenError("Only merchant manager/staff can print labels");
    }
    if (!Array.isArray(orderIds) || orderIds.length === 0) {
      throw new ValidationError("orderIds must be a non-empty array");
    }
    if (orderIds.length > 100) {
      throw new ValidationError("At most 100 labels per batch request");
    }
    const unique = [...new Set(orderIds)];
    const labels: OrderLabel[] = [];
    const failures: { orderId: string; errorCode: string; error: string }[] =
      [];
    for (const orderId of unique) {
      if (typeof orderId !== "string" || orderId.length === 0) {
        failures.push({
          orderId: String(orderId),
          errorCode: "VALIDATION",
          error: "orderId must be a non-empty string",
        });
        continue;
      }
      try {
        labels.push(await this.getOrderLabel(actorId, merchantId, orderId));
      } catch (error) {
        failures.push({
          orderId,
          errorCode:
            error instanceof DomainError ? error.code : "INTERNAL",
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
    return { labels, failures };
  }

  /**
   * Customer self-service via the tracking token (Wave 7): the
   * token holder may REQUEST a reschedule, an address note, or
   * delivery instructions. Nothing changes until a manager
   * approves. One pending request per type; terminal orders take
   * no requests. The response carries no order PII.
   */
  async createCustomerRequest(
    token: string,
    input: {
      type: CustomerRequestType;
      requestedWindowStart?: string | null;
      requestedWindowEnd?: string | null;
      note?: string | null;
    },
  ): Promise<{ request: CustomerRequest; status: OrderStatus }> {
    const order =
      typeof token === "string" &&
        token.length > 0 &&
        token.length <= LIMITS.trackingToken
        ? await this.repo.getOrderByTrackingToken(token)
        : null;
    if (!order) {
      throw new NotFoundError("Tracking token not found");
    }
    if (
      order.status === "delivered" ||
      order.status === "returned" ||
      order.status === "cancelled"
    ) {
      throw new ValidationError(
        `Customer requests are closed for a ${order.status} order`,
      );
    }
    const types: CustomerRequestType[] = [
      "reschedule",
      "address_note",
      "delivery_instructions",
    ];
    if (!types.includes(input.type)) {
      throw new ValidationError(
        `type must be one of: ${types.join(", ")}`,
      );
    }
    const note = optionalText(input.note, "note", LIMITS.note);
    let windowStart: string | null = null;
    let windowEnd: string | null = null;
    if (input.type === "reschedule") {
      windowStart = optionalTimestamp(
        input.requestedWindowStart,
        "requestedWindowStart",
      );
      windowEnd = optionalTimestamp(
        input.requestedWindowEnd,
        "requestedWindowEnd",
      );
      if (!windowStart || !windowEnd) {
        throw new ValidationError(
          "reschedule requires requestedWindowStart and requestedWindowEnd",
        );
      }
      const startMs = Date.parse(windowStart);
      const endMs = Date.parse(windowEnd);
      if (endMs <= startMs) {
        throw new ValidationError(
          "requestedWindowEnd must be after requestedWindowStart",
        );
      }
      if (endMs - startMs > 12 * 60 * 60 * 1000) {
        throw new ValidationError(
          "Requested window may span at most 12 hours (proposal)",
        );
      }
      if (endMs <= Date.parse(this.now())) {
        throw new ValidationError("Requested window is in the past");
      }
    } else if (note === null) {
      throw new ValidationError(`${input.type} requires a note`);
    }
    const existing = order.customerRequests ?? [];
    if (
      existing.some(
        (request) =>
          request.type === input.type && request.status === "pending",
      )
    ) {
      throw new ValidationError(
        `A pending ${input.type} request already exists for this order`,
      );
    }
    if (existing.length >= 20) {
      throw new ValidationError(
        "Too many customer requests for this order",
      );
    }
    const at = this.now();
    const request: CustomerRequest = {
      id: this.idGen(),
      type: input.type,
      status: "pending",
      requestedWindowStart: windowStart,
      requestedWindowEnd: windowEnd,
      note,
      createdAt: at,
      decidedBy: null,
      decidedAt: null,
      decisionNote: null,
    };
    order.customerRequests = [...existing, request];
    order.updatedAt = at;
    await this.repo.updateOrder(order);
    await this.recordAudit({
      merchantId: order.merchantId,
      actorId: "customer:tracking-token",
      action: "customer_request_created",
      orderId: order.id,
      driverId: order.driverId,
      amountMinor: null,
      note: input.type,
      at,
    });
    await this.enqueueNotification(order, "merchant", "customer_request", {
      orderId: order.id,
      requestType: input.type,
    }, at);
    return { request, status: order.status };
  }

  /** Merchant queue of customer requests (manager/staff). */
  async listCustomerRequests(
    actorId: string,
    merchantId: string,
    options: { status?: CustomerRequest["status"] } = {},
  ): Promise<
    { orderId: string; orderNumber: number | null; request: CustomerRequest }[]
  > {
    const actor = await this.requireMerchantMember(actorId, merchantId, { allowSuspended: true });
    if (actor.role !== "merchant_manager" && actor.role !== "merchant_staff") {
      throw new ForbiddenError(
        "Only merchant manager/staff can read customer requests",
      );
    }
    if (
      options.status !== undefined &&
      !["pending", "approved", "rejected"].includes(options.status)
    ) {
      throw new ValidationError(`Unknown request status: ${options.status}`);
    }
    const orders = await this.repo.listOrdersByMerchant(merchantId);
    const rows: {
      orderId: string;
      orderNumber: number | null;
      request: CustomerRequest;
    }[] = [];
    for (const order of orders) {
      for (const request of order.customerRequests ?? []) {
        if (options.status && request.status !== options.status) continue;
        rows.push({
          orderId: order.id,
          orderNumber: order.orderNumber ?? null,
          request,
        });
      }
    }
    return rows.sort((a, b) =>
      a.request.createdAt.localeCompare(b.request.createdAt),
    );
  }

  /**
   * Manager approves/rejects a customer request. Approval applies
   * exactly the requested effect, change-logged like a merchant
   * edit; rejection changes nothing but the request state. Both
   * are audited and the customer is notified via the outbox.
   */
  async decideCustomerRequest(
    actorId: string,
    merchantId: string,
    orderId: string,
    requestId: string,
    input: { decision: "approved" | "rejected"; note?: string | null },
  ): Promise<{ order: Order; request: CustomerRequest }> {
    const actor = await this.requireMerchantManager(actorId, merchantId, { allowSuspended: true });
    const order = await this.requireOrderInMerchant(merchantId, orderId);
    if (input.decision !== "approved" && input.decision !== "rejected") {
      throw new ValidationError("decision must be approved or rejected");
    }
    const requests = order.customerRequests ?? [];
    const request = requests.find((entry) => entry.id === requestId);
    if (!request) {
      throw new NotFoundError(`Customer request ${requestId} not found`);
    }
    if (request.status !== "pending") {
      throw new ValidationError(
        `Customer request was already ${request.status}`,
      );
    }
    const at = this.now();
    const changes: { field: string; from: unknown; to: unknown }[] = [];
    if (input.decision === "approved") {
      if (
        order.status === "delivered" ||
        order.status === "returned" ||
        order.status === "cancelled"
      ) {
        throw new ValidationError(
          `Cannot approve a customer request for a ${order.status} order`,
        );
      }
      if (request.type === "reschedule") {
        changes.push(
          {
            field: "deliveryWindowStart",
            from: order.deliveryWindowStart ?? null,
            to: request.requestedWindowStart,
          },
          {
            field: "deliveryWindowEnd",
            from: order.deliveryWindowEnd ?? null,
            to: request.requestedWindowEnd,
          },
        );
        order.deliveryWindowStart = request.requestedWindowStart;
        order.deliveryWindowEnd = request.requestedWindowEnd;
      } else if (request.type === "address_note") {
        changes.push({
          field: "addressNote",
          from: order.addressNote ?? null,
          to: request.note,
        });
        order.addressNote = request.note;
      } else {
        changes.push({
          field: "deliveryInstructions",
          from: order.deliveryInstructions ?? null,
          to: request.note,
        });
        order.deliveryInstructions = request.note;
      }
    }
    request.status = input.decision;
    request.decidedBy = actor.id;
    request.decidedAt = at;
    request.decisionNote = optionalText(input.note, "note", LIMITS.note);
    order.customerRequests = requests;
    order.updatedAt = at;
    await this.repo.updateOrder(order);
    if (changes.length > 0) {
      await this.repo.insertOrderChange({
        id: this.idGen(),
        merchantId,
        orderId: order.id,
        actorId: actor.id,
        changes,
        note: `customer request ${request.type} approved`,
        at,
      });
    }
    await this.recordAudit({
      merchantId,
      actorId: actor.id,
      action:
        input.decision === "approved"
          ? "customer_request_approved"
          : "customer_request_rejected",
      orderId: order.id,
      driverId: order.driverId,
      amountMinor: null,
      note: request.type,
      at,
    });
    await this.enqueueNotification(
      order,
      "customer",
      `customer_request_${input.decision}`,
      { orderId: order.id, requestType: request.type },
      at,
    );
    return { order, request };
  }

  /**
   * Schedules a return pickup (Wave 7): goods come back from the
   * customer after a completed delivery. Linked to the original
   * order, which keeps its delivered status. Manager/staff only;
   * one open pickup per order.
   */
  async createReturnPickup(
    actorId: string,
    merchantId: string,
    originalOrderId: string,
    input: {
      reasonCode?: OrderReasonCode;
      note?: string | null;
      pickupWindowStart?: string | null;
      pickupWindowEnd?: string | null;
      driverId?: string | null;
    } = {},
  ): Promise<OrderReturn> {
    const actor = await this.requireMerchantMember(actorId, merchantId, { allowSuspended: true });
    if (actor.role !== "merchant_manager" && actor.role !== "merchant_staff") {
      throw new ForbiddenError(
        "Only merchant manager/staff can schedule return pickups",
      );
    }
    const order = await this.requireOrderInMerchant(
      merchantId,
      originalOrderId,
    );
    if (order.status !== "delivered") {
      throw new ValidationError(
        `Return pickup requires a delivered order (status: ${order.status})`,
      );
    }
    const existing = await this.repo.listOrderReturnsByMerchant(merchantId);
    if (
      existing.some(
        (entry) =>
          entry.orderId === order.id &&
          entry.kind === "pickup_return" &&
          entry.pickupStatus !== "cancelled" &&
          entry.pickupStatus !== "inspected",
      )
    ) {
      throw new ValidationError(
        "An open return pickup already exists for this order",
      );
    }
    const windowStart = optionalTimestamp(
      input.pickupWindowStart,
      "pickupWindowStart",
    );
    const windowEnd = optionalTimestamp(
      input.pickupWindowEnd,
      "pickupWindowEnd",
    );
    if (
      windowStart !== null &&
      windowEnd !== null &&
      Date.parse(windowEnd) <= Date.parse(windowStart)
    ) {
      throw new ValidationError(
        "pickupWindowEnd must be after pickupWindowStart",
      );
    }
    let pickupDriverId: string | null = null;
    if (input.driverId) {
      const driver = await this.requireDriverInMerchant(
        merchantId,
        input.driverId,
      );
      if (!driver.active) {
        throw new ValidationError("Driver is not active");
      }
      pickupDriverId = driver.id;
    }
    const reasonCode = input.reasonCode ?? "customer_refused";
    if (!isOrderReasonCode(reasonCode)) {
      throw new ValidationError(`Unknown reasonCode: ${String(reasonCode)}`);
    }
    const at = this.now();
    const orderReturn: OrderReturn = {
      id: this.idGen(),
      merchantId,
      orderId: order.id,
      driverId: pickupDriverId,
      reportedBy: actor.id,
      reason: optionalText(input.note, "note", LIMITS.note) ?? reasonCode,
      reasonCode,
      conditionNote: null,
      originalConditionNote: null,
      confirmationConditionNote: null,
      disposition: null,
      dispositionNote: null,
      status: "pending",
      createdAt: at,
      receivedBackAt: null,
      confirmedBy: null,
      kind: "pickup_return",
      pickupStatus: pickupDriverId ? "assigned" : "scheduled",
      pickupWindowStart: windowStart,
      pickupWindowEnd: windowEnd,
      pickupDriverId,
      pickedUpAt: null,
      pickupNote: optionalText(input.note, "note", LIMITS.note),
      cancelledAt: null,
      cancelReason: null,
      inspection: null,
    };
    await this.repo.insertOrderReturn(orderReturn);
    await this.recordAudit({
      merchantId,
      actorId: actor.id,
      action: "return_pickup_created",
      orderId: order.id,
      driverId: pickupDriverId,
      amountMinor: null,
      note: reasonCode,
      at,
    });
    return orderReturn;
  }

  private async requireReturnInMerchant(
    merchantId: string,
    returnId: string,
  ): Promise<OrderReturn> {
    const orderReturn = await this.repo.getOrderReturn(returnId);
    if (!orderReturn) {
      throw new NotFoundError(`Return ${returnId} not found`);
    }
    if (orderReturn.merchantId !== merchantId) {
      throw new TenantIsolationError(
        "Return belongs to a different merchant",
      );
    }
    return orderReturn;
  }

  /** Assigns/reassigns the pickup driver (manager/staff). */
  async assignReturnPickup(
    actorId: string,
    merchantId: string,
    returnId: string,
    driverId: string,
  ): Promise<OrderReturn> {
    const actor = await this.requireMerchantMember(actorId, merchantId, { allowSuspended: true });
    if (actor.role !== "merchant_manager" && actor.role !== "merchant_staff") {
      throw new ForbiddenError(
        "Only merchant manager/staff can assign return pickups",
      );
    }
    const orderReturn = await this.requireReturnInMerchant(
      merchantId,
      returnId,
    );
    if (orderReturn.kind !== "pickup_return") {
      throw new ValidationError("Only pickup returns take a pickup driver");
    }
    if (
      orderReturn.pickupStatus !== "scheduled" &&
      orderReturn.pickupStatus !== "assigned"
    ) {
      throw new ValidationError(
        `Return pickup is ${orderReturn.pickupStatus}; cannot assign`,
      );
    }
    const driver = await this.requireDriverInMerchant(merchantId, driverId);
    if (!driver.active) {
      throw new ValidationError("Driver is not active");
    }
    const at = this.now();
    orderReturn.pickupDriverId = driver.id;
    orderReturn.driverId = driver.id;
    orderReturn.pickupStatus = "assigned";
    await this.repo.updateOrderReturn(orderReturn);
    await this.recordAudit({
      merchantId,
      actorId: actor.id,
      action: "return_pickup_assigned",
      orderId: orderReturn.orderId,
      driverId: driver.id,
      amountMinor: null,
      note: null,
      at,
    });
    return orderReturn;
  }

  /** Assigned driver confirms collecting the goods from customer. */
  async collectReturnPickup(
    actorId: string,
    merchantId: string,
    returnId: string,
    input: { conditionNote?: string | null } = {},
  ): Promise<OrderReturn> {
    const actor = await this.requireMerchantMember(actorId, merchantId, { allowSuspended: true });
    const orderReturn = await this.requireReturnInMerchant(
      merchantId,
      returnId,
    );
    if (orderReturn.kind !== "pickup_return") {
      throw new ValidationError("Only pickup returns are collected");
    }
    const driver =
      actor.role === "driver"
        ? await this.repo.getDriverByUserId(actor.id)
        : null;
    if (!driver || orderReturn.pickupDriverId !== driver.id) {
      throw new ForbiddenError(
        "Only the assigned driver can collect this return pickup",
      );
    }
    if (orderReturn.pickupStatus !== "assigned") {
      throw new ValidationError(
        `Return pickup is ${orderReturn.pickupStatus}; cannot collect`,
      );
    }
    const at = this.now();
    orderReturn.pickupStatus = "picked_up";
    orderReturn.pickedUpAt = at;
    const condition = optionalText(
      input.conditionNote,
      "conditionNote",
      LIMITS.conditionNote,
    );
    if (condition !== null) {
      orderReturn.conditionNote = condition;
      orderReturn.originalConditionNote = condition;
    }
    await this.repo.updateOrderReturn(orderReturn);
    await this.recordAudit({
      merchantId,
      actorId: actor.id,
      action: "return_pickup_collected",
      orderId: orderReturn.orderId,
      driverId: driver.id,
      amountMinor: null,
      note: condition,
      at,
    });
    return orderReturn;
  }

  /** Cancels a pickup before collection (manager, reason required). */
  async cancelReturnPickup(
    actorId: string,
    merchantId: string,
    returnId: string,
    input: { reason: string },
  ): Promise<OrderReturn> {
    const actor = await this.requireMerchantManager(actorId, merchantId, { allowSuspended: true });
    const orderReturn = await this.requireReturnInMerchant(
      merchantId,
      returnId,
    );
    if (orderReturn.kind !== "pickup_return") {
      throw new ValidationError("Only pickup returns can be cancelled here");
    }
    if (
      orderReturn.pickupStatus !== "scheduled" &&
      orderReturn.pickupStatus !== "assigned"
    ) {
      throw new ValidationError(
        `Return pickup is ${orderReturn.pickupStatus}; cannot cancel`,
      );
    }
    const at = this.now();
    orderReturn.pickupStatus = "cancelled";
    orderReturn.cancelledAt = at;
    orderReturn.cancelReason = requireText(
      input.reason,
      "reason",
      LIMITS.reason,
    );
    await this.repo.updateOrderReturn(orderReturn);
    await this.recordAudit({
      merchantId,
      actorId: actor.id,
      action: "return_pickup_cancelled",
      orderId: orderReturn.orderId,
      driverId: orderReturn.pickupDriverId ?? null,
      amountMinor: null,
      note: orderReturn.cancelReason,
      at,
    });
    return orderReturn;
  }

  /**
   * Warehouse inspection after receipt (Wave 7): outcome +
   * received item quantities, validated against the original
   * order lines. Sets disposition for restock/damaged/dispose;
   * missing/wrong outcomes keep disposition unset for a manager
   * decision. Inspection is recorded once, never edited.
   */
  async inspectReturn(
    actorId: string,
    merchantId: string,
    returnId: string,
    input: {
      outcome: ReturnInspectionOutcome;
      note?: string | null;
      itemsReceived?: { itemId: string; quantity: number }[];
    },
  ): Promise<OrderReturn> {
    const actor = await this.requireMerchantManager(actorId, merchantId, { allowSuspended: true });
    const orderReturn = await this.requireReturnInMerchant(
      merchantId,
      returnId,
    );
    if (orderReturn.status !== "confirmed") {
      throw new ValidationError(
        "Return must be received (confirmed) before inspection",
      );
    }
    if (orderReturn.inspection) {
      throw new ValidationError("Return was already inspected");
    }
    if (!RETURN_INSPECTION_OUTCOMES.includes(input.outcome)) {
      throw new ValidationError(
        `outcome must be one of: ${RETURN_INSPECTION_OUTCOMES.join(", ")}`,
      );
    }
    const order = await this.requireOrderInMerchant(
      merchantId,
      orderReturn.orderId,
    );
    const itemsReceived = input.itemsReceived ?? [];
    if (!Array.isArray(itemsReceived)) {
      throw new ValidationError("itemsReceived must be an array");
    }
    const seen = new Set<string>();
    for (const entry of itemsReceived) {
      const item = order.items.find(
        (candidate, index) =>
          (candidate.id ?? `item-${index + 1}`) === entry?.itemId,
      );
      if (
        !item ||
        !Number.isInteger(entry.quantity) ||
        entry.quantity < 0 ||
        entry.quantity > item.quantity ||
        seen.has(entry.itemId)
      ) {
        throw new ValidationError(
          "itemsReceived must reference order items with quantities within the ordered amount",
        );
      }
      seen.add(entry.itemId);
    }
    const at = this.now();
    orderReturn.inspection = {
      outcome: input.outcome,
      note: optionalText(input.note, "note", LIMITS.conditionNote),
      itemsReceived,
      inspectedBy: actor.id,
      at,
    };
    if (
      input.outcome === "restock" ||
      input.outcome === "damaged" ||
      input.outcome === "dispose"
    ) {
      orderReturn.disposition = input.outcome;
    }
    if (orderReturn.kind === "pickup_return") {
      orderReturn.pickupStatus = "inspected";
    }
    await this.repo.updateOrderReturn(orderReturn);
    await this.recordAudit({
      merchantId,
      actorId: actor.id,
      action: "return_inspected",
      orderId: orderReturn.orderId,
      driverId: orderReturn.driverId,
      amountMinor: null,
      note: input.outcome,
      at,
    });
    return orderReturn;
  }

  private async requireStaffOrManager(
    actorId: string,
    merchantId: string,
    options?: { allowSuspended?: boolean },
  ): Promise<User> {
    const actor = await this.requireMerchantMember(
      actorId,
      merchantId,
      options,
    );
    if (actor.role !== "merchant_manager" && actor.role !== "merchant_staff") {
      throw new ForbiddenError("Only merchant manager/staff can do this");
    }
    return actor;
  }

  private async requireWave5InMerchant<T extends { merchantId: string }>(
    entity: T | null,
    merchantId: string,
    label: string,
  ): Promise<T> {
    if (!entity) throw new NotFoundError(`${label} not found`);
    if (entity.merchantId !== merchantId) {
      throw new TenantIsolationError(`${label} belongs to a different merchant`);
    }
    return entity;
  }

  private async validateCustomerAddressInput(
    merchantId: string,
    input: CustomerAddressInput,
  ) {
    const zoneId = optionalText(input.zoneId, "zoneId", 128);
    if (zoneId !== null) await this.requireZoneInMerchant(merchantId, zoneId);
    return {
      label: requireText(input.label, "label", LIMITS.name),
      customerName: requireText(input.customerName, "customerName", LIMITS.name),
      customerPhone: requirePhone(input.customerPhone, "customerPhone"),
      address: requireText(input.address, "address", LIMITS.address),
      city: optionalText(input.city, "city", LIMITS.city),
      zoneId,
      location: optionalGeoPoint(input.location, "location"),
      notes: optionalText(input.notes, "notes", LIMITS.note),
      active: input.active !== false,
    };
  }

  async createCustomerAddress(
    actorId: string,
    merchantId: string,
    input: CustomerAddressInput,
  ): Promise<CustomerAddress> {
    const actor = await this.requireStaffOrManager(actorId, merchantId);
    const fields = await this.validateCustomerAddressInput(merchantId, input);
    const at = this.now();
    const entry: CustomerAddress = {
      id: this.idGen(), merchantId, ...fields, createdAt: at, updatedAt: at,
    };
    await this.repo.insertCustomerAddress(entry);
    await this.recordAudit({
      merchantId, actorId: actor.id, action: "customer_address_created",
      orderId: null, driverId: null, amountMinor: null,
      note: entry.label, at,
    });
    await this.enqueueWebhookEvent(
      merchantId, "customer_address.created", {
        customerAddress: {
          id: entry.id,
          label: entry.label,
          city: entry.city,
          zoneId: entry.zoneId,
          active: entry.active,
          createdAt: entry.createdAt,
          updatedAt: entry.updatedAt,
        },
      }, at,
    );
    return entry;
  }

  async listCustomerAddresses(
    actorId: string,
    merchantId: string,
    options: { includeInactive?: boolean } = {},
  ): Promise<CustomerAddress[]> {
    await this.requireStaffOrManager(actorId, merchantId, { allowSuspended: true });
    const all = await this.repo.listCustomerAddressesByMerchant(merchantId);
    return options.includeInactive ? all : all.filter((a) => a.active);
  }

  async updateCustomerAddress(
    actorId: string,
    merchantId: string,
    addressId: string,
    input: CustomerAddressInput,
  ): Promise<CustomerAddress> {
    const actor = await this.requireStaffOrManager(actorId, merchantId);
    const existing = await this.requireWave5InMerchant(
      await this.repo.getCustomerAddress(addressId), merchantId, "Customer address",
    );
    const fields = await this.validateCustomerAddressInput(merchantId, input);
    const updated: CustomerAddress = {
      ...existing, ...fields, updatedAt: this.now(),
    };
    await this.repo.updateCustomerAddress(updated);
    await this.recordAudit({
      merchantId, actorId: actor.id, action: "customer_address_updated",
      orderId: null, driverId: null, amountMinor: null,
      note: updated.label, at: updated.updatedAt,
    });
    await this.enqueueWebhookEvent(
      merchantId, "customer_address.updated", {
        customerAddress: {
          id: updated.id,
          label: updated.label,
          city: updated.city,
          zoneId: updated.zoneId,
          active: updated.active,
          createdAt: updated.createdAt,
          updatedAt: updated.updatedAt,
        },
      }, updated.updatedAt,
    );
    return updated;
  }

  /** Hard delete is safe: orders snapshot address fields at creation. */
  async deleteCustomerAddress(
    actorId: string,
    merchantId: string,
    addressId: string,
  ): Promise<void> {
    const actor = await this.requireMerchantManager(actorId, merchantId);
    const existing = await this.requireWave5InMerchant(
      await this.repo.getCustomerAddress(addressId), merchantId, "Customer address",
    );
    await this.repo.deleteCustomerAddress(addressId);
    await this.recordAudit({
      merchantId, actorId: actor.id, action: "customer_address_deleted",
      orderId: null, driverId: null, amountMinor: null,
      note: existing.label, at: this.now(),
    });
    await this.enqueueWebhookEvent(
      merchantId, "customer_address.deleted", {
        customerAddress: {
          id: existing.id,
          label: existing.label,
          city: existing.city,
          zoneId: existing.zoneId,
          active: existing.active,
          createdAt: existing.createdAt,
          updatedAt: existing.updatedAt,
        },
      }, this.now(),
    );
  }

  /** Creates an order from a saved address (dropoff snapshot). */
  async createOrderFromAddress(
    actorId: string,
    merchantId: string,
    addressId: string,
    input: Omit<CreateOrderInput, "customerName" | "customerPhone" | "dropoffAddress"> &
      Partial<Pick<CreateOrderInput, "customerName" | "customerPhone" | "dropoffAddress">>,
  ): Promise<Order> {
    const actor = await this.requireStaffOrManager(actorId, merchantId);
    const entry = await this.requireWave5InMerchant(
      await this.repo.getCustomerAddress(addressId), merchantId, "Customer address",
    );
    if (!entry.active) throw new ValidationError("Customer address is inactive");
    await this.enforceOrderCreationAllowed(actor, merchantId, 1);
    return this.repo.transaction(() =>
      this.createOrderInternal(actor, merchantId, {
        ...input,
        customerName: input.customerName ?? entry.customerName,
        customerPhone: input.customerPhone ?? entry.customerPhone,
        dropoffAddress: input.dropoffAddress ?? entry.address,
        dropoffLocation: input.dropoffLocation ?? entry.location,
        zoneId: input.zoneId ?? entry.zoneId,
        customerAddressId: entry.id,
      }),
    );
  }

  private async validateRecurringTemplateInput(
    merchantId: string,
    input: RecurringTemplateInput,
  ) {
    if (!["daily", "weekly", "monthly"].includes(input.cadence)) {
      throw new ValidationError("cadence must be daily, weekly, or monthly");
    }
    const intervalCount = input.intervalCount ?? 1;
    if (!Number.isInteger(intervalCount) || intervalCount < 1 || intervalCount > 365) {
      throw new ValidationError("intervalCount must be an integer between 1 and 365");
    }
    const nextRunAt = optionalTimestamp(input.nextRunAt, "nextRunAt");
    if (nextRunAt === null) throw new ValidationError("nextRunAt is required");
    const endsAt = optionalTimestamp(input.endsAt, "endsAt");
    if (endsAt !== null && Date.parse(endsAt) < Date.parse(nextRunAt)) {
      throw new ValidationError("endsAt must not be before nextRunAt");
    }
    // Reuse full order validation so a template can never hold an
    // order the create path would reject.
    const fields = this.validateCreateOrderInput(input.order);
    if (fields.zoneId !== null) {
      await this.requireZoneInMerchant(merchantId, fields.zoneId);
    }
    if (fields.branchId !== null) {
      await this.requireBranchInMerchant(merchantId, fields.branchId);
    }
    if (fields.customerAddressId !== null) {
      await this.requireWave5InMerchant(
        await this.repo.getCustomerAddress(fields.customerAddressId),
        merchantId, "Customer address",
      );
    }
    return {
      name: requireText(input.name, "name", LIMITS.name),
      active: input.active !== false,
      cadence: input.cadence,
      intervalCount,
      nextRunAt,
      endsAt,
      order: {
        customerName: fields.customerName,
        customerPhone: fields.customerPhone,
        pickupAddress: fields.pickupAddress,
        dropoffAddress: fields.dropoffAddress,
        pickupLocation: fields.pickupLocation,
        dropoffLocation: fields.dropoffLocation,
        items: fields.items,
        weightGrams: fields.weightGrams,
        codAmountMinor: fields.codAmountMinor,
        priority: fields.priority,
        zoneId: fields.zoneId,
        branchId: fields.branchId,
        customerAddressId: fields.customerAddressId,
      } satisfies RecurringOrderPayload,
    };
  }

  async createRecurringTemplate(
    actorId: string,
    merchantId: string,
    input: RecurringTemplateInput,
  ): Promise<RecurringOrderTemplate> {
    const actor = await this.requireMerchantManager(actorId, merchantId);
    const fields = await this.validateRecurringTemplateInput(merchantId, input);
    const at = this.now();
    const template: RecurringOrderTemplate = {
      id: this.idGen(), merchantId, ...fields,
      lastGeneratedAt: null, lastGeneratedOrderId: null, generationCount: 0,
      createdBy: actor.id, createdAt: at, updatedAt: at,
    };
    await this.repo.insertRecurringTemplate(template);
    await this.recordAudit({
      merchantId, actorId: actor.id, action: "recurring_template_created",
      orderId: null, driverId: null, amountMinor: null,
      note: template.name, at,
    });
    await this.enqueueWebhookEvent(
      merchantId, "recurring_template.created", {
        recurringTemplate: {
          id: template.id,
          name: template.name,
          active: template.active,
          cadence: template.cadence,
          intervalCount: template.intervalCount,
          nextRunAt: template.nextRunAt,
          endsAt: template.endsAt,
          generationCount: template.generationCount,
          createdAt: template.createdAt,
          updatedAt: template.updatedAt,
        },
      }, at,
    );
    return template;
  }

  async listRecurringTemplates(
    actorId: string,
    merchantId: string,
  ): Promise<RecurringOrderTemplate[]> {
    await this.requireStaffOrManager(actorId, merchantId, { allowSuspended: true });
    return this.repo.listRecurringTemplatesByMerchant(merchantId);
  }

  async updateRecurringTemplate(
    actorId: string,
    merchantId: string,
    templateId: string,
    input: RecurringTemplateInput,
  ): Promise<RecurringOrderTemplate> {
    const actor = await this.requireMerchantManager(actorId, merchantId);
    const existing = await this.requireWave5InMerchant(
      await this.repo.getRecurringTemplate(templateId), merchantId, "Recurring template",
    );
    const fields = await this.validateRecurringTemplateInput(merchantId, input);
    const updated: RecurringOrderTemplate = {
      ...existing, ...fields, updatedAt: this.now(),
    };
    await this.repo.updateRecurringTemplate(updated);
    await this.recordAudit({
      merchantId, actorId: actor.id, action: "recurring_template_updated",
      orderId: null, driverId: null, amountMinor: null,
      note: updated.name, at: updated.updatedAt,
    });
    await this.enqueueWebhookEvent(
      merchantId, "recurring_template.updated", {
        recurringTemplate: {
          id: updated.id,
          name: updated.name,
          active: updated.active,
          cadence: updated.cadence,
          intervalCount: updated.intervalCount,
          nextRunAt: updated.nextRunAt,
          endsAt: updated.endsAt,
          generationCount: updated.generationCount,
          createdAt: updated.createdAt,
          updatedAt: updated.updatedAt,
        },
      }, updated.updatedAt,
    );
    return updated;
  }

  async deleteRecurringTemplate(
    actorId: string,
    merchantId: string,
    templateId: string,
  ): Promise<void> {
    const actor = await this.requireMerchantManager(actorId, merchantId);
    const existing = await this.requireWave5InMerchant(
      await this.repo.getRecurringTemplate(templateId), merchantId, "Recurring template",
    );
    await this.repo.deleteRecurringTemplate(templateId);
    await this.recordAudit({
      merchantId, actorId: actor.id, action: "recurring_template_deleted",
      orderId: null, driverId: null, amountMinor: null,
      note: existing.name, at: this.now(),
    });
    await this.enqueueWebhookEvent(
      merchantId, "recurring_template.deleted", {
        recurringTemplate: {
          id: existing.id,
          name: existing.name,
          active: existing.active,
          cadence: existing.cadence,
          intervalCount: existing.intervalCount,
          nextRunAt: existing.nextRunAt,
          endsAt: existing.endsAt,
          generationCount: existing.generationCount,
          createdAt: existing.createdAt,
          updatedAt: existing.updatedAt,
        },
      }, this.now(),
    );
  }

  /**
   * Generates due recurring orders (Wave 5). Each occurrence is
   * idempotent via externalRef `recurring:<id>:<occurrenceISO>`
   * (unique per merchant): re-running the sweep, or crashing after
   * order creation but before template advance, never duplicates.
   * Catch-up is capped per template per run (proposal: 31) so a
   * long-paused template cannot flood the merchant; skipped
   * occurrences beyond the cap stay due for the next run. Plan
   * limits are enforced for the whole batch up front.
   */
  async generateRecurringOrders(
    actorId: string,
    merchantId: string,
    options: { asOf?: string; maxPerTemplate?: number } = {},
  ): Promise<RecurringGenerationResult> {
    const actor = await this.requireMerchantManager(actorId, merchantId);
    const asOf = optionalTimestamp(options.asOf, "asOf") ?? this.now();
    const cap = options.maxPerTemplate ?? 31;
    if (!Number.isInteger(cap) || cap < 1 || cap > 366) {
      throw new ValidationError("maxPerTemplate must be an integer between 1 and 366");
    }
    const templates = (
      await this.repo.listRecurringTemplatesByMerchant(merchantId)
    ).filter((t) => t.active && Date.parse(t.nextRunAt) <= Date.parse(asOf));
    // Count occurrences first so plan enforcement sees the batch.
    const plan: { template: RecurringOrderTemplate; occurrences: string[] }[] = [];
    let total = 0;
    for (const template of templates) {
      const occurrences: string[] = [];
      let cursor = template.nextRunAt;
      while (
        Date.parse(cursor) <= Date.parse(asOf) &&
        (template.endsAt === null || Date.parse(cursor) <= Date.parse(template.endsAt)) &&
        occurrences.length < cap
      ) {
        occurrences.push(cursor);
        cursor = advanceRecurrence(cursor, template.cadence, template.intervalCount);
      }
      if (occurrences.length > 0) {
        plan.push({ template, occurrences });
        total += occurrences.length;
      }
    }
    if (total === 0) return { generated: [], skippedExisting: 0, templatesDue: 0 };
    await this.enforceOrderCreationAllowed(actor, merchantId, total);
    return this.repo.transaction(async () => {
      const generated: { templateId: string; orderId: string; occurrence: string }[] = [];
      let skippedExisting = 0;
      for (const { template, occurrences } of plan) {
        let lastOrderId = template.lastGeneratedOrderId;
        let created = 0;
        for (const occurrence of occurrences) {
          const externalRef = `recurring:${template.id}:${occurrence}`;
          const existing = await this.repo.getOrderByExternalRef(merchantId, externalRef);
          if (existing) {
            skippedExisting += 1;
            lastOrderId = existing.id;
            continue;
          }
          const order = await this.createOrderInternal(actor, merchantId, {
            ...template.order,
            externalRef,
            recurringTemplateId: template.id,
          });
          generated.push({ templateId: template.id, orderId: order.id, occurrence });
          lastOrderId = order.id;
          created += 1;
        }
        const nextRunAt = advanceRecurrence(
          occurrences[occurrences.length - 1], template.cadence, template.intervalCount,
        );
        await this.repo.updateRecurringTemplate({
          ...template,
          nextRunAt,
          lastGeneratedAt: this.now(),
          lastGeneratedOrderId: lastOrderId,
          generationCount: template.generationCount + created,
          updatedAt: this.now(),
        });
      }
      await this.recordAudit({
        merchantId, actorId: actor.id, action: "recurring_orders_generated",
        orderId: null, driverId: null, amountMinor: null,
        note: `generated=${generated.length} skipped=${skippedExisting}`,
        at: this.now(),
      });
      await this.enqueueWebhookEvent(
        merchantId,
        "recurring_orders.generated",
        { generated, skippedExisting, templatesDue: plan.length },
        this.now(),
      );
      return { generated, skippedExisting, templatesDue: plan.length };
    });
  }

  // ---- Wave 5: vehicles + driver shifts ------------------------------

  private async validateVehicleInput(
    merchantId: string,
    input: VehicleInput,
    excludeId?: string,
  ) {
    const plate = requireText(input.plate, "plate", 40);
    const siblings = await this.repo.listVehiclesByMerchant(merchantId);
    if (siblings.some((v) => v.id !== excludeId && v.plate.toLowerCase() === plate.toLowerCase())) {
      throw new ValidationError(`Vehicle plate already exists for this merchant: ${plate}`);
    }
    const capacityKg = input.capacityKg ?? null;
    if (capacityKg !== null && (!Number.isFinite(capacityKg) || capacityKg <= 0 || capacityKg > 100_000)) {
      throw new ValidationError("capacityKg must be between 0 and 100000");
    }
    const capacityOrders = input.capacityOrders ?? null;
    if (capacityOrders !== null && (!Number.isInteger(capacityOrders) || capacityOrders < 1 || capacityOrders > 1000)) {
      throw new ValidationError("capacityOrders must be an integer between 1 and 1000");
    }
    const assignedDriverId = optionalText(input.assignedDriverId, "assignedDriverId", 128);
    if (assignedDriverId !== null) {
      const driver = await this.repo.getDriver(assignedDriverId);
      if (!driver) throw new NotFoundError(`Driver ${assignedDriverId} not found`);
      if (driver.merchantId !== merchantId) {
        throw new TenantIsolationError("Driver belongs to a different merchant");
      }
    }
    return {
      plate,
      label: requireText(input.label, "label", LIMITS.name),
      type: optionalText(input.type, "type", 80),
      capacityKg,
      capacityOrders,
      maintenanceDueAt: optionalTimestamp(input.maintenanceDueAt, "maintenanceDueAt"),
      insuranceDueAt: optionalTimestamp(input.insuranceDueAt, "insuranceDueAt"),
      active: input.active !== false,
      assignedDriverId,
    };
  }

  async createVehicle(
    actorId: string, merchantId: string, input: VehicleInput,
  ): Promise<Vehicle> {
    const actor = await this.requireMerchantManager(actorId, merchantId);
    const fields = await this.validateVehicleInput(merchantId, input);
    const at = this.now();
    const vehicle: Vehicle = {
      id: this.idGen(), merchantId, ...fields, createdAt: at, updatedAt: at,
    };
    await this.repo.insertVehicle(vehicle);
    await this.recordAudit({
      merchantId, actorId: actor.id, action: "vehicle_created",
      orderId: null, driverId: vehicle.assignedDriverId, amountMinor: null,
      note: vehicle.plate, at,
    });
    await this.enqueueWebhookEvent(
      merchantId, "vehicle.created", {
        vehicle: {
          id: vehicle.id,
          plate: vehicle.plate,
          label: vehicle.label,
          type: vehicle.type,
          capacityKg: vehicle.capacityKg,
          capacityOrders: vehicle.capacityOrders,
          maintenanceDueAt: vehicle.maintenanceDueAt,
          insuranceDueAt: vehicle.insuranceDueAt,
          active: vehicle.active,
          assignedDriverId: vehicle.assignedDriverId,
          createdAt: vehicle.createdAt,
          updatedAt: vehicle.updatedAt,
        },
      }, at,
    );
    return vehicle;
  }

  async listVehicles(actorId: string, merchantId: string): Promise<Vehicle[]> {
    await this.requireStaffOrManager(actorId, merchantId, { allowSuspended: true });
    return this.repo.listVehiclesByMerchant(merchantId);
  }

  async updateVehicle(
    actorId: string, merchantId: string, vehicleId: string, input: VehicleInput,
  ): Promise<Vehicle> {
    const actor = await this.requireMerchantManager(actorId, merchantId);
    const existing = await this.requireWave5InMerchant(
      await this.repo.getVehicle(vehicleId), merchantId, "Vehicle",
    );
    const fields = await this.validateVehicleInput(merchantId, input, vehicleId);
    const updated: Vehicle = { ...existing, ...fields, updatedAt: this.now() };
    await this.repo.updateVehicle(updated);
    await this.recordAudit({
      merchantId, actorId: actor.id, action: "vehicle_updated",
      orderId: null, driverId: updated.assignedDriverId, amountMinor: null,
      note: updated.plate, at: updated.updatedAt,
    });
    await this.enqueueWebhookEvent(
      merchantId, "vehicle.updated", {
        vehicle: {
          id: updated.id,
          plate: updated.plate,
          label: updated.label,
          type: updated.type,
          capacityKg: updated.capacityKg,
          capacityOrders: updated.capacityOrders,
          maintenanceDueAt: updated.maintenanceDueAt,
          insuranceDueAt: updated.insuranceDueAt,
          active: updated.active,
          assignedDriverId: updated.assignedDriverId,
          createdAt: updated.createdAt,
          updatedAt: updated.updatedAt,
        },
      }, updated.updatedAt,
    );
    return updated;
  }

  async deleteVehicle(
    actorId: string, merchantId: string, vehicleId: string,
  ): Promise<void> {
    const actor = await this.requireMerchantManager(actorId, merchantId);
    const existing = await this.requireWave5InMerchant(
      await this.repo.getVehicle(vehicleId), merchantId, "Vehicle",
    );
    const shifts = await this.repo.listDriverShiftsByMerchant(merchantId);
    if (shifts.some((s) => s.vehicleId === vehicleId && s.status === "scheduled")) {
      throw new ValidationError(
        "Vehicle is referenced by scheduled shifts; cancel them or deactivate the vehicle instead",
      );
    }
    await this.repo.deleteVehicle(vehicleId);
    await this.recordAudit({
      merchantId, actorId: actor.id, action: "vehicle_deleted",
      orderId: null, driverId: null, amountMinor: null,
      note: existing.plate, at: this.now(),
    });
    await this.enqueueWebhookEvent(
      merchantId, "vehicle.deleted", {
        vehicle: {
          id: existing.id,
          plate: existing.plate,
          label: existing.label,
          type: existing.type,
          capacityKg: existing.capacityKg,
          capacityOrders: existing.capacityOrders,
          maintenanceDueAt: existing.maintenanceDueAt,
          insuranceDueAt: existing.insuranceDueAt,
          active: existing.active,
          assignedDriverId: existing.assignedDriverId,
          createdAt: existing.createdAt,
          updatedAt: existing.updatedAt,
        },
      }, this.now(),
    );
  }

  private async validateShiftInput(
    merchantId: string,
    input: DriverShiftInput,
    excludeId?: string,
  ) {
    const driver = await this.repo.getDriver(input.driverId);
    if (!driver) throw new NotFoundError(`Driver ${input.driverId} not found`);
    if (driver.merchantId !== merchantId) {
      throw new TenantIsolationError("Driver belongs to a different merchant");
    }
    const startsAt = optionalTimestamp(input.startsAt, "startsAt");
    const endsAt = optionalTimestamp(input.endsAt, "endsAt");
    if (startsAt === null || endsAt === null) {
      throw new ValidationError("startsAt and endsAt are required");
    }
    if (Date.parse(endsAt) <= Date.parse(startsAt)) {
      throw new ValidationError("endsAt must be after startsAt");
    }
    if (Date.parse(endsAt) - Date.parse(startsAt) > 7 * 24 * 3600_000) {
      throw new ValidationError("A shift may not exceed 7 days");
    }
    const status = input.status ?? "scheduled";
    if (!["scheduled", "off", "cancelled"].includes(status)) {
      throw new ValidationError("status must be scheduled, off, or cancelled");
    }
    const vehicleId = optionalText(input.vehicleId, "vehicleId", 128);
    if (vehicleId !== null) {
      const vehicle = await this.requireWave5InMerchant(
        await this.repo.getVehicle(vehicleId), merchantId, "Vehicle",
      );
      if (status === "scheduled") {
        if (!vehicle.active) throw new ValidationError("Vehicle is inactive");
        if (
          vehicle.maintenanceDueAt !== null &&
          Date.parse(vehicle.maintenanceDueAt) < Date.parse(startsAt)
        ) {
          throw new ValidationError(
            "Vehicle maintenance is overdue before this shift starts",
          );
        }
      }
    }
    if (status === "scheduled") {
      const siblings = await this.repo.listDriverShiftsByMerchant(merchantId);
      const overlap = siblings.some(
        (s) =>
          s.id !== excludeId &&
          s.driverId === input.driverId &&
          s.status === "scheduled" &&
          Date.parse(s.startsAt) < Date.parse(endsAt) &&
          Date.parse(startsAt) < Date.parse(s.endsAt),
      );
      if (overlap) {
        throw new ValidationError("Driver already has a scheduled shift overlapping this window");
      }
      if (vehicleId !== null) {
        const vehicleBusy = siblings.some(
          (s) =>
            s.id !== excludeId &&
            s.vehicleId === vehicleId &&
            s.status === "scheduled" &&
            Date.parse(s.startsAt) < Date.parse(endsAt) &&
            Date.parse(startsAt) < Date.parse(s.endsAt),
        );
        if (vehicleBusy) {
          throw new ValidationError("Vehicle is already booked in an overlapping shift");
        }
      }
    }
    return {
      driverId: input.driverId, vehicleId, startsAt, endsAt, status,
      note: optionalText(input.note, "note", LIMITS.note),
    };
  }

  async createDriverShift(
    actorId: string, merchantId: string, input: DriverShiftInput,
  ): Promise<DriverShift> {
    const actor = await this.requireMerchantManager(actorId, merchantId);
    const fields = await this.validateShiftInput(merchantId, input);
    const at = this.now();
    const shift: DriverShift = {
      id: this.idGen(), merchantId, ...fields, createdAt: at, updatedAt: at,
    };
    await this.repo.insertDriverShift(shift);
    await this.recordAudit({
      merchantId, actorId: actor.id, action: "driver_shift_created",
      orderId: null, driverId: shift.driverId, amountMinor: null,
      note: `${shift.startsAt}..${shift.endsAt}`, at,
    });
    await this.enqueueWebhookEvent(
      merchantId, "driver_shift.created", {
        driverShift: {
          id: shift.id,
          driverId: shift.driverId,
          vehicleId: shift.vehicleId,
          startsAt: shift.startsAt,
          endsAt: shift.endsAt,
          status: shift.status,
          createdAt: shift.createdAt,
          updatedAt: shift.updatedAt,
        },
      }, at,
    );
    return shift;
  }

  async listDriverShifts(
    actorId: string,
    merchantId: string,
    options: { driverId?: string; from?: string; to?: string } = {},
  ): Promise<DriverShift[]> {
    const actor = await this.requireMerchantMember(actorId, merchantId, { allowSuspended: true });
    let shifts = await this.repo.listDriverShiftsByMerchant(merchantId);
    if (actor.role === "driver") {
      const driver = await this.repo.getDriverByUserId(actor.id);
      shifts = shifts.filter((s) => s.driverId === driver?.id);
    }
    if (options.driverId !== undefined) {
      shifts = shifts.filter((s) => s.driverId === options.driverId);
    }
    const from = optionalTimestamp(options.from, "from");
    const to = optionalTimestamp(options.to, "to");
    if (from !== null) shifts = shifts.filter((s) => Date.parse(s.endsAt) > Date.parse(from));
    if (to !== null) shifts = shifts.filter((s) => Date.parse(s.startsAt) < Date.parse(to));
    return shifts.sort((a, b) => a.startsAt.localeCompare(b.startsAt));
  }

  async updateDriverShift(
    actorId: string, merchantId: string, shiftId: string, input: DriverShiftInput,
  ): Promise<DriverShift> {
    const actor = await this.requireMerchantManager(actorId, merchantId);
    const existing = await this.requireWave5InMerchant(
      await this.repo.getDriverShift(shiftId), merchantId, "Driver shift",
    );
    const fields = await this.validateShiftInput(merchantId, input, shiftId);
    const updated: DriverShift = { ...existing, ...fields, updatedAt: this.now() };
    await this.repo.updateDriverShift(updated);
    await this.recordAudit({
      merchantId, actorId: actor.id, action: "driver_shift_updated",
      orderId: null, driverId: updated.driverId, amountMinor: null,
      note: updated.status, at: updated.updatedAt,
    });
    await this.enqueueWebhookEvent(
      merchantId, "driver_shift.updated", {
        driverShift: {
          id: updated.id,
          driverId: updated.driverId,
          vehicleId: updated.vehicleId,
          startsAt: updated.startsAt,
          endsAt: updated.endsAt,
          status: updated.status,
          createdAt: updated.createdAt,
          updatedAt: updated.updatedAt,
        },
      }, updated.updatedAt,
    );
    return updated;
  }

  async deleteDriverShift(
    actorId: string, merchantId: string, shiftId: string,
  ): Promise<void> {
    const actor = await this.requireMerchantManager(actorId, merchantId);
    const existing = await this.requireWave5InMerchant(
      await this.repo.getDriverShift(shiftId), merchantId, "Driver shift",
    );
    await this.repo.deleteDriverShift(shiftId);
    await this.recordAudit({
      merchantId, actorId: actor.id, action: "driver_shift_deleted",
      orderId: null, driverId: existing.driverId, amountMinor: null,
      note: null, at: this.now(),
    });
    await this.enqueueWebhookEvent(
      merchantId, "driver_shift.deleted", {
        driverShift: {
          id: existing.id,
          driverId: existing.driverId,
          vehicleId: existing.vehicleId,
          startsAt: existing.startsAt,
          endsAt: existing.endsAt,
          status: existing.status,
          createdAt: existing.createdAt,
          updatedAt: existing.updatedAt,
        },
      }, this.now(),
    );
  }

  /** Availability view: who is on shift now / next shift per driver. */
  async driverAvailability(
    actorId: string, merchantId: string,
  ): Promise<DriverAvailability[]> {
    await this.requireStaffOrManager(actorId, merchantId, { allowSuspended: true });
    const nowMs = Date.parse(this.now());
    const drivers = await this.repo.listDriversByMerchant(merchantId);
    const shifts = await this.repo.listDriverShiftsByMerchant(merchantId);
    return drivers.map((driver) => {
      const mine = shifts
        .filter((s) => s.driverId === driver.id && s.status === "scheduled")
        .sort((a, b) => a.startsAt.localeCompare(b.startsAt));
      const current = mine.find(
        (s) => Date.parse(s.startsAt) <= nowMs && nowMs < Date.parse(s.endsAt),
      ) ?? null;
      const next = mine.find((s) => Date.parse(s.startsAt) > nowMs) ?? null;
      return {
        driverId: driver.id, driverName: driver.name, active: driver.active,
        onShiftNow: current !== null,
        currentShift: current, nextShift: next,
        hasCalendar: mine.length > 0,
      };
    });
  }

  // ---- Wave 5: SLA escalation inbox ----------------------------------

  /**
   * Rule sweep into the in-app inbox (Wave 5). Internal only — no
   * external channel. Idempotent by dedupeKey among live alerts;
   * alerts whose condition cleared are auto-resolved. Thresholds
   * are proposals (owner policy), overridable per run.
   */
  async sweepInboxAlerts(
    actorId: string,
    merchantId: string,
    options: {
      slaAtRiskMinutes?: number;
      stuckHours?: number;
      vehicleDueDays?: number;
      driverCashThresholdMinor?: number;
    } = {},
  ): Promise<InboxSweepResult> {
    await this.requireMerchantManager(actorId, merchantId);
    const atRiskMs = (options.slaAtRiskMinutes ?? 60) * 60_000;
    const stuckMs = (options.stuckHours ?? DEFAULT_STUCK_THRESHOLD_HOURS) * 3600_000;
    const vehicleDueMs = (options.vehicleDueDays ?? 14) * 24 * 3600_000;
    const cashThreshold = options.driverCashThresholdMinor ?? 100_000;
    for (const [name, value] of Object.entries({
      slaAtRiskMinutes: options.slaAtRiskMinutes,
      stuckHours: options.stuckHours,
      vehicleDueDays: options.vehicleDueDays,
      driverCashThresholdMinor: options.driverCashThresholdMinor,
    })) {
      if (value !== undefined && (!Number.isFinite(value) || value < 0)) {
        throw new ValidationError(`${name} must be a non-negative number`);
      }
    }
    const now = this.now();
    const nowMs = Date.parse(now);
    const desired = new Map<string, Omit<InboxAlert,
      "id" | "merchantId" | "status" | "acknowledgedBy" | "acknowledgedAt" |
      "snoozedUntil" | "resolvedAt" | "createdAt" | "updatedAt">>();
    const orders = await this.repo.listOrdersByMerchant(merchantId);
    const terminal = ["delivered", "returned", "cancelled"];
    for (const order of orders) {
      if (terminal.includes(order.status)) continue;
      const label = order.orderNumber ? `#${order.orderNumber}` : order.id;
      if (order.slaDueAt) {
        const due = Date.parse(order.slaDueAt);
        if (due < nowMs) {
          desired.set(`sla_breach:${order.id}`, {
            kind: "sla_breach", severity: "critical",
            title: `تجاوز SLA للطلب ${label}`,
            body: `الموعد ${order.slaDueAt} والحالة ${order.status}`,
            orderId: order.id, driverId: order.driverId,
            dedupeKey: `sla_breach:${order.id}`,
          });
        } else if (due - nowMs <= atRiskMs) {
          desired.set(`sla_at_risk:${order.id}`, {
            kind: "sla_at_risk", severity: "warning",
            title: `طلب ${label} يقترب من موعد SLA`,
            body: `الموعد ${order.slaDueAt} والحالة ${order.status}`,
            orderId: order.id, driverId: order.driverId,
            dedupeKey: `sla_at_risk:${order.id}`,
          });
        }
      }
      if (nowMs - Date.parse(order.updatedAt) > stuckMs) {
        desired.set(`stuck_order:${order.id}`, {
          kind: "stuck_order", severity: "warning",
          title: `طلب ${label} عالق`,
          body: `آخر تحديث ${order.updatedAt} والحالة ${order.status}`,
          orderId: order.id, driverId: order.driverId,
          dedupeKey: `stuck_order:${order.id}`,
        });
      }
    }
    for (const vehicle of await this.repo.listVehiclesByMerchant(merchantId)) {
      if (!vehicle.active) continue;
      const checks = [
        ["vehicle_maintenance_due", vehicle.maintenanceDueAt, "صيانة"] as const,
        ["vehicle_insurance_due", vehicle.insuranceDueAt, "تأمين"] as const,
      ];
      for (const [kind, dueAt, labelAr] of checks) {
        if (dueAt && Date.parse(dueAt) - nowMs <= vehicleDueMs) {
          const overdue = Date.parse(dueAt) < nowMs;
          desired.set(`${kind}:${vehicle.id}`, {
            kind, severity: overdue ? "critical" : "warning",
            title: `${labelAr} المركبة ${vehicle.plate} ${overdue ? "متأخر" : "قريب"}`,
            body: `الاستحقاق ${dueAt}`,
            orderId: null, driverId: vehicle.assignedDriverId,
            dedupeKey: `${kind}:${vehicle.id}`,
          });
        }
      }
    }
    const drivers = await this.repo.listDriversByMerchant(merchantId);
    for (const driver of drivers) {
      const summary = await this.driverCodSummary(actorId, merchantId, driver.id);
      if (summary.outstandingMinor > cashThreshold) {
        desired.set(`driver_cash_high:${driver.id}`, {
          kind: "driver_cash_high", severity: "warning",
          title: `نقد مرتفع مع المندوب ${driver.name}`,
          body: `المستحق ${summary.outstandingMinor} هللة يتجاوز الحد ${cashThreshold}`,
          orderId: null, driverId: driver.id,
          dedupeKey: `driver_cash_high:${driver.id}`,
        });
      }
    }
    const existing = await this.repo.listInboxAlertsByMerchant(merchantId);
    const liveByKey = new Map(
      existing.filter((a) => a.status !== "resolved").map((a) => [a.dedupeKey, a]),
    );
    let created = 0;
    let resolved = 0;
    for (const [key, draft] of desired) {
      const live = liveByKey.get(key);
      if (!live) {
        const alert: InboxAlert = {
          ...draft, id: this.idGen(), merchantId, status: "open",
          acknowledgedBy: null, acknowledgedAt: null, snoozedUntil: null,
          resolvedAt: null, createdAt: now, updatedAt: now,
        };
        await this.repo.insertInboxAlert(alert);
        await this.enqueueWebhookEvent(
          merchantId, "inbox_alert.created",
          this.webhookInboxAlertData(alert), now,
        );
        created += 1;
      } else if (
        live.status === "snoozed" &&
        live.snoozedUntil !== null &&
        Date.parse(live.snoozedUntil) <= nowMs
      ) {
        const reopened: InboxAlert = {
          ...live, status: "open", snoozedUntil: null,
          severity: draft.severity, title: draft.title, body: draft.body,
          updatedAt: now,
        };
        await this.repo.updateInboxAlert(reopened);
        await this.enqueueWebhookEvent(
          merchantId, "inbox_alert.status_changed",
          this.webhookInboxAlertData(reopened, live.status), now,
        );
      } else if (live.severity !== draft.severity || live.title !== draft.title) {
        await this.repo.updateInboxAlert({
          ...live, severity: draft.severity, title: draft.title,
          body: draft.body, updatedAt: now,
        });
      }
    }
    for (const alert of existing) {
      if (alert.status !== "resolved" && !desired.has(alert.dedupeKey)) {
        const autoResolved: InboxAlert = {
          ...alert, status: "resolved", resolvedAt: now, updatedAt: now,
        };
        await this.repo.updateInboxAlert(autoResolved);
        await this.enqueueWebhookEvent(
          merchantId, "inbox_alert.status_changed",
          this.webhookInboxAlertData(autoResolved, alert.status), now,
        );
        resolved += 1;
      }
    }
    const alerts = await this.listInboxAlerts(actorId, merchantId);
    return { created, resolved, ...alerts };
  }

  async listInboxAlerts(
    actorId: string,
    merchantId: string,
    options: { includeResolved?: boolean } = {},
  ): Promise<{ alerts: InboxAlert[]; unread: number }> {
    await this.requireStaffOrManager(actorId, merchantId, { allowSuspended: true });
    const nowMs = Date.parse(this.now());
    let alerts = await this.repo.listInboxAlertsByMerchant(merchantId);
    if (!options.includeResolved) {
      alerts = alerts.filter((a) => a.status !== "resolved");
    }
    const severityRank = { critical: 0, warning: 1, info: 2 } as const;
    alerts.sort(
      (a, b) =>
        severityRank[a.severity] - severityRank[b.severity] ||
        b.createdAt.localeCompare(a.createdAt),
    );
    const unread = alerts.filter(
      (a) =>
        a.status === "open" ||
        (a.status === "snoozed" &&
          a.snoozedUntil !== null &&
          Date.parse(a.snoozedUntil) <= nowMs),
    ).length;
    return { alerts, unread };
  }

  private async mutateInboxAlert(
    actorId: string,
    merchantId: string,
    alertId: string,
    action: "acknowledge" | "snooze" | "resolve",
    snoozeMinutes?: number,
  ): Promise<InboxAlert> {
    const actor = await this.requireStaffOrManager(actorId, merchantId, { allowSuspended: true });
    const alert = await this.requireWave5InMerchant(
      await this.repo.getInboxAlert(alertId), merchantId, "Inbox alert",
    );
    if (alert.status === "resolved") {
      throw new ValidationError("Alert is already resolved");
    }
    const at = this.now();
    let updated: InboxAlert;
    if (action === "acknowledge") {
      updated = {
        ...alert, status: "acknowledged", acknowledgedBy: actor.id,
        acknowledgedAt: at, snoozedUntil: null, updatedAt: at,
      };
    } else if (action === "snooze") {
      const minutes = snoozeMinutes ?? 60;
      if (!Number.isFinite(minutes) || minutes <= 0 || minutes > 7 * 24 * 60) {
        throw new ValidationError("snooze minutes must be between 1 and 10080");
      }
      updated = {
        ...alert, status: "snoozed",
        snoozedUntil: new Date(Date.parse(at) + minutes * 60_000).toISOString(),
        updatedAt: at,
      };
    } else {
      updated = { ...alert, status: "resolved", resolvedAt: at, updatedAt: at };
    }
    await this.repo.updateInboxAlert(updated);
    await this.recordAudit({
      merchantId, actorId: actor.id,
      action: action === "acknowledge"
        ? "inbox_alert_acknowledged"
        : action === "snooze" ? "inbox_alert_snoozed" : "inbox_alert_resolved",
      orderId: alert.orderId, driverId: alert.driverId, amountMinor: null,
      note: alert.kind, at,
    });
    await this.enqueueWebhookEvent(
      merchantId, "inbox_alert.status_changed",
      this.webhookInboxAlertData(updated, alert.status), at,
    );
    return updated;
  }

  async acknowledgeInboxAlert(actorId: string, merchantId: string, alertId: string) {
    return this.mutateInboxAlert(actorId, merchantId, alertId, "acknowledge");
  }
  async snoozeInboxAlert(
    actorId: string, merchantId: string, alertId: string, minutes?: number,
  ) {
    return this.mutateInboxAlert(actorId, merchantId, alertId, "snooze", minutes);
  }
  async resolveInboxAlert(actorId: string, merchantId: string, alertId: string) {
    return this.mutateInboxAlert(actorId, merchantId, alertId, "resolve");
  }

  // ---- Wave 5: search + saved filters --------------------------------

  /**
   * Tenant-scoped search over orders/customers/drivers (Wave 5).
   * Arabic-aware normalization; drivers only ever see own orders
   * and no customer/driver directory. No tracking token or code
   * hash is ever included in results.
   */
  async searchMerchant(
    actorId: string,
    merchantId: string,
    query: string,
    options: { limit?: number } = {},
  ): Promise<SearchResult[]> {
    const actor = await this.requireMerchantMember(actorId, merchantId, { allowSuspended: true });
    const q = normalizeSearchText(requireText(query, "query", 200));
    if (q.length === 0) throw new ValidationError("query is required");
    const limit = Math.min(Math.max(options.limit ?? 50, 1), 200);
    const tokens = q.split(" ").filter(Boolean);
    const score = (fields: string[]): number => {
      const hay = fields.map(normalizeSearchText);
      if (hay.some((h) => h === q)) return 100;
      if (hay.some((h) => h.startsWith(q))) return 80;
      if (tokens.every((t) => hay.some((h) => h.includes(t)))) return 60;
      if (hay.some((h) => h.includes(q))) return 40;
      return 0;
    };
    const results: SearchResult[] = [];
    let orders = await this.repo.listOrdersByMerchant(merchantId);
    if (actor.role === "driver") {
      const driver = await this.repo.getDriverByUserId(actor.id);
      orders = orders.filter((o) => o.driverId === driver?.id);
    }
    for (const order of orders) {
      const s = score([
        order.customerName, order.customerPhone, order.dropoffAddress,
        order.pickupAddress, order.externalRef ?? "",
        order.orderNumber ? String(order.orderNumber) : "",
        order.orderNumber ? `#${order.orderNumber}` : "",
        ...order.items.map((i) => i.description),
      ]);
      if (s > 0) {
        results.push({
          type: "order", id: order.id, score: s,
          title: `${order.orderNumber ? `#${order.orderNumber} ` : ""}${order.customerName}`,
          subtitle: `${order.customerPhone} · ${order.status} · ${order.dropoffAddress}`,
          status: order.status,
        });
      }
    }
    if (actor.role !== "driver") {
      for (const entry of await this.repo.listCustomerAddressesByMerchant(merchantId)) {
        const s = score([entry.label, entry.customerName, entry.customerPhone, entry.address, entry.city ?? ""]);
        if (s > 0) {
          results.push({
            type: "customer", id: entry.id, score: s,
            title: entry.customerName,
            subtitle: `${entry.label} · ${entry.customerPhone} · ${entry.address}`,
            status: entry.active ? "active" : "inactive",
          });
        }
      }
      for (const driver of await this.repo.listDriversByMerchant(merchantId)) {
        const s = score([driver.name, driver.phone, driver.vehicle ?? ""]);
        if (s > 0) {
          results.push({
            type: "driver", id: driver.id, score: s,
            title: driver.name,
            subtitle: `${driver.phone}${driver.vehicle ? ` · ${driver.vehicle}` : ""}`,
            status: driver.active ? "active" : "inactive",
          });
        }
      }
    }
    return results
      .sort((a, b) => b.score - a.score || a.title.localeCompare(b.title))
      .slice(0, limit);
  }

  async createSavedFilter(
    actorId: string,
    merchantId: string,
    input: { name: string; query?: string; filters?: Record<string, string> },
  ): Promise<SavedFilter> {
    const actor = await this.requireStaffOrManager(actorId, merchantId);
    const filters: Record<string, string> = {};
    for (const [key, value] of Object.entries(input.filters ?? {})) {
      if (typeof value !== "string" || key.length > 64 || value.length > 200) {
        throw new ValidationError("filters must be short string pairs");
      }
      filters[key] = value;
    }
    if (Object.keys(filters).length > 20) {
      throw new ValidationError("At most 20 filter fields");
    }
    const at = this.now();
    const saved: SavedFilter = {
      id: this.idGen(), merchantId, userId: actor.id,
      name: requireText(input.name, "name", LIMITS.name),
      query: optionalText(input.query, "query", 200) ?? "",
      filters, createdAt: at, updatedAt: at,
    };
    await this.repo.insertSavedFilter(saved);
    return saved;
  }

  async listSavedFilters(actorId: string, merchantId: string): Promise<SavedFilter[]> {
    const actor = await this.requireStaffOrManager(actorId, merchantId, { allowSuspended: true });
    const all = await this.repo.listSavedFiltersByMerchant(merchantId);
    return all.filter((f) => f.userId === actor.id);
  }

  async deleteSavedFilter(
    actorId: string, merchantId: string, filterId: string,
  ): Promise<void> {
    const actor = await this.requireStaffOrManager(actorId, merchantId);
    const saved = await this.requireWave5InMerchant(
      await this.repo.getSavedFilter(filterId), merchantId, "Saved filter",
    );
    if (saved.userId !== actor.id) {
      throw new ForbiddenError("Saved filters are private to their owner");
    }
    await this.repo.deleteSavedFilter(filterId);
  }

  // ---- Wave 5: config import/export + data quality -------------------

  /**
   * Round-trip export of merchant configuration (Wave 5): zones and
   * branches as CSV, pricing policy as JSON. Import matches by
   * name/code (zones/branches) and re-validates pricing through the
   * same policy validators; zone overrides in pricing are remapped
   * by zone NAME so a bundle moves between merchants safely.
   */
  async exportMerchantConfig(
    actorId: string, merchantId: string,
  ): Promise<MerchantConfigBundle> {
    await this.requireMerchantManager(actorId, merchantId, { allowSuspended: true });
    const zones = await this.repo.listZonesByMerchant(merchantId);
    const branches = await this.repo.listBranchesByMerchant(merchantId);
    const policy = await this.repo.getPricingPolicyByMerchant(merchantId);
    const zoneName = new Map(zones.map((z) => [z.id, z.name]));
    const remap = (overrides: Record<string, number>) =>
      Object.fromEntries(
        Object.entries(overrides).map(([zoneId, value]) => [
          zoneName.get(zoneId) ?? zoneId, value,
        ]),
      );
    return {
      format: "logistics-config/v1",
      exportedAt: this.now(),
      zonesCsv: toCsv(
        ["name", "description", "active"],
        zones.map((z) => [z.name, z.description ?? "", z.active ? "true" : "false"]),
      ),
      branchesCsv: toCsv(
        ["name", "code", "address", "city", "phone", "lat", "lng", "active"],
        branches.map((b) => [
          b.name, b.code ?? "", b.address ?? "", b.city ?? "", b.phone ?? "",
          b.location?.lat ?? "", b.location?.lng ?? "", b.active ? "true" : "false",
        ]),
      ),
      pricing: policy
        ? {
            enabled: policy.enabled,
            currency: policy.currency,
            deliveryFee: {
              ...policy.deliveryFee,
              zoneFeeOverrides: remap(policy.deliveryFee.zoneFeeOverrides),
            },
            driverPay: {
              ...policy.driverPay,
              zonePayOverrides: remap(policy.driverPay.zonePayOverrides),
            },
            zoneOverridesByName: true,
          }
        : null,
    };
  }

  async importMerchantConfig(
    actorId: string,
    merchantId: string,
    bundle: Partial<MerchantConfigBundle>,
  ): Promise<ConfigImportResult> {
    const actor = await this.requireMerchantManager(actorId, merchantId);
    const result: ConfigImportResult = {
      zonesCreated: 0, zonesUpdated: 0,
      branchesCreated: 0, branchesUpdated: 0, pricingImported: false,
    };
    const at = this.now();
    if (bundle.zonesCsv !== undefined) {
      const rows = parseConfigCsv(bundle.zonesCsv, ["name", "description", "active"]);
      const existing = await this.repo.listZonesByMerchant(merchantId);
      const byName = new Map(existing.map((z) => [z.name.toLowerCase(), z]));
      for (const row of rows) {
        const name = requireText(row.name, "zone name", LIMITS.zoneName);
        const found = byName.get(name.toLowerCase());
        const zone: Zone = {
          id: found?.id ?? this.idGen(), merchantId, name,
          description: optionalText(row.description, "description", LIMITS.zoneDescription),
          active: row.active !== "false",
          createdAt: found?.createdAt ?? at, updatedAt: at,
        };
        if (found) { await this.repo.updateZone(zone); result.zonesUpdated += 1; }
        else { await this.repo.insertZone(zone); result.zonesCreated += 1; }
        byName.set(name.toLowerCase(), zone);
      }
    }
    if (bundle.branchesCsv !== undefined) {
      const rows = parseConfigCsv(
        bundle.branchesCsv,
        ["name", "code", "address", "city", "phone", "lat", "lng", "active"],
      );
      const existing = await this.repo.listBranchesByMerchant(merchantId);
      const byKey = new Map(
        existing.map((b) => [(b.code ?? b.name).toLowerCase(), b]),
      );
      for (const row of rows) {
        const name = requireText(row.name, "branch name", LIMITS.branchName);
        const code = optionalText(row.code, "code", LIMITS.branchCode);
        const found = byKey.get((code ?? name).toLowerCase());
        const location = parseOptionalPoint(row.lat ?? "", row.lng ?? "", "branch");
        if (location !== null && !isValidGeoPoint(location)) {
          throw new ValidationError("branch coordinates out of range");
        }
        const branch: MerchantBranch = {
          id: found?.id ?? this.idGen(), merchantId, name, code,
          address: optionalText(row.address, "address", LIMITS.address),
          city: optionalText(row.city, "city", LIMITS.city),
          phone: row.phone ? requirePhone(row.phone, "phone") : null,
          location, active: row.active !== "false",
          createdAt: found?.createdAt ?? at, updatedAt: at,
        };
        if (found) { await this.repo.updateBranch(branch); result.branchesUpdated += 1; }
        else { await this.repo.insertBranch(branch); result.branchesCreated += 1; }
        byKey.set((code ?? name).toLowerCase(), branch);
      }
    }
    if (bundle.pricing) {
      const zones = await this.repo.listZonesByMerchant(merchantId);
      const byName = new Map(zones.map((z) => [z.name, z.id]));
      const remapBack = (overrides: Record<string, number> | undefined) =>
        Object.fromEntries(
          Object.entries(overrides ?? {}).map(([key, value]) => {
            const zoneId = byName.get(key);
            if (!zoneId) {
              throw new ValidationError(
                `Pricing override references unknown zone name: ${key}`,
              );
            }
            return [zoneId, value];
          }),
        );
      const deliveryFee = {
        ...(bundle.pricing.deliveryFee as Record<string, unknown>),
        zoneFeeOverrides: remapBack(
          (bundle.pricing.deliveryFee as any)?.zoneFeeOverrides,
        ),
      };
      const driverPay = {
        ...(bundle.pricing.driverPay as Record<string, unknown>),
        zonePayOverrides: remapBack(
          (bundle.pricing.driverPay as any)?.zonePayOverrides,
        ),
      };
      // Inline policy save (not updatePricingPolicy: that method is
      // queue-wrapped and this import already holds the queue).
      const currency = requireText(bundle.pricing.currency ?? "SAR", "currency", 3);
      if (!/^[A-Z]{3}$/.test(currency)) {
        throw new ValidationError("currency must be a 3-letter ISO code");
      }
      const existingPolicy = await this.repo.getPricingPolicyByMerchant(merchantId);
      await this.repo.upsertPricingPolicy({
        id: existingPolicy?.id ?? this.idGen(),
        merchantId,
        enabled: bundle.pricing.enabled === true,
        currency,
        deliveryFee: validateDeliveryFeePolicy(deliveryFee),
        driverPay: validateDriverPayPolicy(driverPay),
        version: (existingPolicy?.version ?? 0) + 1,
        updatedBy: actor.id,
        createdAt: existingPolicy?.createdAt ?? at,
        updatedAt: this.now(),
      });
      result.pricingImported = true;
    }
    await this.recordAudit({
      merchantId, actorId: actor.id, action: "config_imported",
      orderId: null, driverId: null, amountMinor: null,
      note: JSON.stringify(result), at: this.now(),
    });
    await this.enqueueWebhookEvent(
      merchantId, "config.imported", { configImport: { ...result } },
      this.now(),
    );
    return result;
  }

  /** Read-only data-quality report (Wave 5); fixes nothing itself. */
  async dataQualityReport(
    actorId: string, merchantId: string,
  ): Promise<DataQualityReport> {
    await this.requireMerchantManager(actorId, merchantId, { allowSuspended: true });
    const orders = await this.repo.listOrdersByMerchant(merchantId);
    const addresses = await this.repo.listCustomerAddressesByMerchant(merchantId);
    const drivers = await this.repo.listDriversByMerchant(merchantId);
    const zones = await this.repo.listZonesByMerchant(merchantId);
    const vehicles = await this.repo.listVehiclesByMerchant(merchantId);
    const terminal = ["delivered", "returned", "cancelled"];
    const open = orders.filter((o) => !terminal.includes(o.status));
    const phoneKey = (phone: string) => phone.replace(/[^0-9]/g, "").slice(-9);
    const byPhone = new Map<string, CustomerAddress[]>();
    for (const entry of addresses.filter((a) => a.active)) {
      const key = phoneKey(entry.customerPhone);
      byPhone.set(key, [...(byPhone.get(key) ?? []), entry]);
    }
    const duplicatePhones = [...byPhone.entries()]
      .filter(([, group]) => group.length > 1)
      .map(([phone, group]) => ({
        phoneSuffix: phone,
        addressIds: group.map((g) => g.id),
        labels: group.map((g) => g.label),
      }));
    const nowMs = Date.parse(this.now());
    return {
      generatedAt: this.now(),
      ordersMissingDropoffCoords: open.filter((o) => !o.dropoffLocation).length,
      ordersMissingZone: open.filter((o) => !o.zoneId).length,
      ordersMissingBranch: open.filter((o) => !o.branchId).length,
      addressesMissingCoords: addresses.filter((a) => a.active && !a.location).length,
      addressesMissingZone: addresses.filter((a) => a.active && !a.zoneId).length,
      duplicateCustomerPhones: duplicatePhones,
      driversWithoutPhone: drivers.filter((d) => !d.phone).length,
      driversWithoutZones: drivers.filter((d) => !d.zoneIds || d.zoneIds.length === 0).length,
      inactiveZonesReferenced: zones.filter(
        (z) => !z.active && open.some((o) => o.zoneId === z.id),
      ).map((z) => z.id),
      vehiclesMaintenanceOverdue: vehicles.filter(
        (v) => v.active && v.maintenanceDueAt && Date.parse(v.maintenanceDueAt) < nowMs,
      ).map((v) => v.id),
      openOrders: open.length,
      totalOrders: orders.length,
    };
  }


  // ---- guards ----------------------------------------------------------

  /** Any merchant member (incl. driver), or the platform admin. */
  private async requireMerchantMemberOrAdmin(
    actorId: string,
    merchantId: string,
    options?: { allowSuspended?: boolean },
  ): Promise<User> {
    await this.requireMerchant(merchantId);
    const actor = await this.requireActor(actorId);
    if (actor.role === "platform_admin") {
      return actor;
    }
    return this.requireMerchantMember(actorId, merchantId, options);
  }

  /** Fully paying the current period revives a past_due subscription. */
  private async reactivatePastDueOnPayment(
    invoice: Invoice,
    at: string,
  ): Promise<void> {
    const subscription = await this.repo.getSubscriptionByMerchant(
      invoice.merchantId,
    );
    if (
      subscription &&
      subscription.status === "past_due" &&
      invoice.periodStart === subscription.currentPeriodStart
    ) {
      const revived = {
        ...subscription,
        status: "active" as const,
        updatedAt: at,
      };
      await this.repo.updateSubscription(revived);
      await this.enqueueWebhookEvent(
        invoice.merchantId, "subscription.status_changed",
        this.webhookSubscriptionData(revived, {
          previousStatus: "past_due",
        }),
        at,
      );
    }
  }

  private async requireActor(actorId: string): Promise<User> {
    const actor = await this.repo.getUser(actorId);
    if (!actor) {
      throw new NotFoundError(`User ${actorId} not found`);
    }
    // Disabled users cannot act at all (G-11). Login/session
    // refusal is the API layer's half of this rule.
    if (!userActive(actor)) {
      throw new ForbiddenError("User is disabled");
    }
    return actor;
  }

  private async requireMerchant(merchantId: string): Promise<Merchant> {
    const merchant = await this.repo.getMerchant(merchantId);
    if (!merchant) {
      throw new NotFoundError(`Merchant ${merchantId} not found`);
    }
    return merchant;
  }

  /**
   * Actor must belong to the merchant; platform admins are excluded.
   *
   * Suspended merchant (D-066, owner decision 2026-12-14): suspension
   * stops NEW business, it does not strand work already in flight.
   * The default here stays blocked; a method opts in with
   * `allowSuspended` only when it is read/export grace or completes
   * an existing order safely (advance/deliver/fail/return, COD
   * handover, debt collection). Creating orders (direct, import,
   * recurring, address, API key) and administering the merchant
   * (users, drivers, zones, settings, keys, pricing) never opt in.
   */
  private async requireMerchantMember(
    actorId: string,
    merchantId: string,
    options?: { allowSuspended?: boolean },
  ): Promise<User> {
    const merchant = await this.requireMerchant(merchantId);
    const actor = await this.requireActor(actorId);
    if (actor.merchantId !== merchantId) {
      throw new TenantIsolationError(
        "Actor does not belong to this merchant",
      );
    }
    if (
      merchantStatus(merchant) === "suspended" &&
      options?.allowSuspended !== true
    ) {
      throw suspendedError();
    }
    return actor;
  }

  /**
   * Bootstrapping a merchant's first manager needs the platform admin;
   * after that, only the merchant's own manager administers users.
   */
  private async requireMerchantManagerOrAdmin(
    actorId: string,
    merchantId: string,
    options?: { allowSuspended?: boolean },
  ): Promise<User> {
    await this.requireMerchant(merchantId);
    const actor = await this.requireActor(actorId);
    if (actor.role === "platform_admin") {
      return actor;
    }
    if (actor.merchantId !== merchantId) {
      throw new TenantIsolationError(
        "Actor does not belong to this merchant",
      );
    }
    const merchant = await this.requireMerchant(merchantId);
    if (
      merchantStatus(merchant) === "suspended" &&
      options?.allowSuspended !== true
    ) {
      throw suspendedError();
    }
    if (actor.role !== "merchant_manager") {
      throw new ForbiddenError(
        "Only a merchant manager can manage users and drivers",
      );
    }
    return actor;
  }

  private async requireOrderInMerchant(
    merchantId: string,
    orderId: string,
  ): Promise<Order> {
    const order = await this.repo.getOrder(orderId);
    if (!order) {
      throw new NotFoundError(`Order ${orderId} not found`);
    }
    if (order.merchantId !== merchantId) {
      throw new TenantIsolationError(
        "Order belongs to a different merchant",
      );
    }
    return order;
  }

  /** Drivers only see orders assigned to them. */
  private async requireOrderVisibility(
    actor: User,
    order: Order,
  ): Promise<void> {
    if (actor.role !== "driver") {
      return;
    }
    const driver = await this.repo.getDriverByUserId(actor.id);
    if (!driver || order.driverId !== driver.id) {
      throw new ForbiddenError("Driver can only access own assigned orders");
    }
  }

  private async requireStatusActor(
    actor: User,
    order: Order,
    to: OrderStatus,
  ): Promise<void> {
    if (to === "cancelled") {
      if (actor.role !== "merchant_manager") {
        throw new ForbiddenError("Only a merchant manager can cancel orders");
      }
      return;
    }
    if (to === "returned" && actor.role === "merchant_manager") {
      return;
    }
    // picked_up, in_transit, delivered, failed, returned:
    // only the assigned driver.
    const driver =
      actor.role === "driver"
        ? await this.repo.getDriverByUserId(actor.id)
        : null;
    if (!driver || order.driverId !== driver.id) {
      throw new ForbiddenError(
        "Only the assigned driver can advance delivery status",
      );
    }
    if (!driver.active) {
      throw new ForbiddenError("Driver is not active");
    }
  }

  /**
   * Records the status event and enqueues outbox notifications:
   * the customer is notified of every change; the merchant is also
   * notified of outcomes that need their attention.
   */
  private async recordEvent(
    order: Order,
    from: OrderStatus | null,
    to: OrderStatus,
    actorId: string,
    note: string | null,
    at: string,
    extraCustomerPayload: Record<string, string | number> = {},
    reasonCode: OrderReasonCode | null = null,
  ): Promise<void> {
    const lastEvent = await this.repo.getLastOrderEventByMerchant(
      order.merchantId,
    );
    const event: OrderStatusEvent = {
      id: this.idGen(),
      merchantId: order.merchantId,
      orderId: order.id,
      fromStatus: from,
      toStatus: to,
      actorId,
      note,
      reasonCode,
      prevHash: !lastEvent
        ? null
        : (lastEvent.hash ?? `legacy:${orderEventDigest(lastEvent)}`),
      at,
    };
    event.hash = orderEventDigest(event);
    await this.repo.insertOrderEvent(event);
    this.invalidateAnalyticsCache(order.merchantId);
    // Merchant notification toggles (Phase F settings).
    const merchant = await this.repo.getMerchant(order.merchantId);
    const prefs = merchant
      ? merchantNotificationPreferences(merchant)
      : { customerOrderUpdates: true, merchantOutcomeAlerts: true };
    if (prefs.customerOrderUpdates) {
      await this.enqueueNotification(order, "customer", `order_${to}`, {
        orderId: order.id,
        status: to,
        ...extraCustomerPayload,
      }, at);
    }
    if (
      prefs.merchantOutcomeAlerts &&
      (to === "delivered" ||
        to === "failed" ||
        to === "returned" ||
        to === "cancelled")
    ) {
      await this.enqueueNotification(order, "merchant", `order_${to}`, {
        orderId: order.id,
        status: to,
      }, at);
    }
    // Webhooks (integrations): creation fires order.created only;
    // every later transition fires order.status_changed, plus the
    // specific outcome event for delivered/failed.
    const orderData = {
      order: {
        id: order.id,
        externalRef: order.externalRef ?? null,
        status: to,
        previousStatus: from,
        driverId: order.driverId,
        codAmountMinor: order.codAmountMinor,
        createdAt: order.createdAt,
        updatedAt: order.updatedAt,
      },
    };
    if (from === null) {
      await this.enqueueWebhookEvent(order.merchantId, "order.created", orderData, at);
    } else {
      await this.enqueueWebhookEvent(order.merchantId, "order.status_changed", orderData, at);
      if (to === "delivered") {
        await this.enqueueWebhookEvent(order.merchantId, "order.delivered", orderData, at);
      }
      if (to === "failed") {
        await this.enqueueWebhookEvent(order.merchantId, "order.failed", orderData, at);
      }
    }
  }

  private async enqueueNotification(
    order: Order,
    recipientType: Notification["recipientType"],
    templateKey: string,
    payload: Record<string, string | number>,
    at: string,
  ): Promise<void> {
    await this.repo.insertNotification({
      id: this.idGen(),
      merchantId: order.merchantId,
      orderId: order.id,
      recipientType,
      templateKey,
      payload,
      status: "pending",
      attempts: 0,
      lastError: null,
      createdAt: at,
      sentAt: null,
      nextAttemptAt: null,
    });
  }
}

/**
 * Payload copy safe to show a manager (G-15): customer secrets are
 * replaced, operational fields (status, orderId) stay visible.
 */
/** Optional ISO-8601 timestamp, normalized to UTC; null stays null. */
function optionalTimestamp(
  value: string | null | undefined,
  field: string,
): string | null {
  if (value === null || value === undefined) return null;
  if (typeof value !== "string" || !Number.isFinite(Date.parse(value))) {
    throw new ValidationError(`${field} must be a valid ISO-8601 timestamp`);
  }
  return new Date(Date.parse(value)).toISOString();
}

/** Scheduling fields of a create/edit order input (G-28). */
function validateScheduling(input: CreateOrderInput) {
  const deliveryWindowStart = optionalTimestamp(
    input.deliveryWindowStart,
    "deliveryWindowStart",
  );
  const deliveryWindowEnd = optionalTimestamp(
    input.deliveryWindowEnd,
    "deliveryWindowEnd",
  );
  if (
    deliveryWindowStart !== null &&
    deliveryWindowEnd !== null &&
    Date.parse(deliveryWindowEnd) <= Date.parse(deliveryWindowStart)
  ) {
    throw new ValidationError(
      "deliveryWindowEnd must be after deliveryWindowStart",
    );
  }
  const priority = input.priority ?? "normal";
  if (!ORDER_PRIORITIES.includes(priority)) {
    throw new ValidationError(
      `priority must be one of: ${ORDER_PRIORITIES.join(", ")}`,
    );
  }
  return {
    deliveryWindowStart,
    deliveryWindowEnd,
    priority,
    slaDueAt: optionalTimestamp(input.slaDueAt, "slaDueAt"),
    zoneId: optionalText(input.zoneId, "zoneId", 128),
    branchId: optionalText(input.branchId, "branchId", 128),
  };
}

function requireMaxActiveOrders(
  value: number | null | undefined,
): number | null {
  if (value === null || value === undefined) return null;
  if (
    !Number.isInteger(value) ||
    value < 1 ||
    value > LIMITS.maxActiveOrders
  ) {
    throw new ValidationError(
      `maxActiveOrders must be null or an integer between 1 and ${LIMITS.maxActiveOrders}`,
    );
  }
  return value;
}

/** Stable JSON (sorted keys) for audit hashing. */
function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value) ?? "null";
  }
  if (Array.isArray(value)) {
    return `[${value.map(canonicalJson).join(",")}]`;
  }
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => a.localeCompare(b));
  return `{${entries
    .map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`)
    .join(",")}}`;
}

/** SHA-256 over the canonical audit entry, excluding its own hash. */
function mappedImportContentHash(canonicalCsv: string): string {
  return createHash("sha256").update(canonicalCsv).digest("hex");
}

function mappedImportPreviewToken(
  merchantId: string,
  contentHash: string,
): string {
  return createHash("sha256")
    .update(`mapped-import-preview:${merchantId}:${contentHash}`)
    .digest("hex");
}

function orderEventDigest(event: OrderStatusEvent): string {
  const { hash: _hash, ...rest } = event;
  return createHash("sha256").update(canonicalJson(rest)).digest("hex");
}

function auditEntryDigest(entry: AuditEntry): string {
  const { hash: _hash, ...rest } = entry;
  return createHash("sha256").update(canonicalJson(rest)).digest("hex");
}

/** Amount already settled on an invoice (payments + credits). */
export function invoiceSettledMinor(invoice: Invoice): number {
  const paid =
    invoice.amountPaidMinor ??
    (invoice.payments ?? []).reduce(
      (sum, payment) => sum + payment.amountMinor,
      invoice.status === "paid" && !invoice.payments ? invoice.totalMinor : 0,
    );
  return (
    paid +
    (invoice.amountCreditedMinor ?? 0) -
    (invoice.amountRefundedMinor ?? 0)
  );
}

export function invoiceBalanceMinor(invoice: Invoice): number {
  return Math.max(0, invoice.totalMinor - invoiceSettledMinor(invoice));
}

/**
 * Keys that must never appear in a webhook payload (Wave 6 defense
 * in depth). Payload builders already allowlist fields; this strips
 * secret-shaped keys recursively so a future builder mistake cannot
 * leak a token/code/secret/subject reference to a merchant endpoint.
 * Matching is by exact key (case-insensitive) or a secret/token
 * suffix, so legitimate fields like branch `code` or `reasonCode`
 * survive.
 */
const WEBHOOK_FORBIDDEN_KEYS: ReadonlySet<string> = new Set([
  "secret", "storedsecret", "token", "trackingtoken",
  "confirmationcode", "confirmationcodehash", "password",
  "currentpassword", "newpassword", "apikey", "keyhash",
  "recoverycodes", "recoverycode", "totpcode", "otpauthurl",
  "subjectref", "csrf", "csrftoken", "devtoken", "accesskey",
  "qrpayload", "sellervatnumber", "buyervatnumber",
  "buyercommercialregistrationnumber", "paymentreference",
  "idempotencykey", "successurl", "cancelurl", "redirecturl",
  "providersessionid", "providerrefundid", "suspensionreason",
]);

export function sanitizeWebhookData(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map((entry) => sanitizeWebhookData(entry));
  }
  if (value !== null && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(value)) {
      const lower = key.toLowerCase();
      if (
        WEBHOOK_FORBIDDEN_KEYS.has(lower) ||
        lower.endsWith("secret") ||
        lower.endsWith("token")
      ) {
        continue;
      }
      out[key] = sanitizeWebhookData(entry);
    }
    return out;
  }
  return value;
}

function redactNotificationPayload(
  payload: Record<string, string | number>,
): Record<string, string | number> {
  const redacted: Record<string, string | number> = {};
  for (const [key, value] of Object.entries(payload)) {
    redacted[key] = /code|token|secret|password/i.test(key)
      ? "[redacted]"
      : value;
  }
  return redacted;
}

/** Optional coordinates: absent/null is fine; present must be a valid point. */
/** Wave 7 parcel validation; dimensions are whole cm, 1..1000. */
function validateParcelInput(
  input: CreateOrderInput["parcel"],
): ParcelDetails | null {
  if (input === null || input === undefined) return null;
  if (typeof input !== "object" || Array.isArray(input)) {
    throw new ValidationError("parcel must be an object");
  }
  const dimension = (value: unknown, field: string): number | null => {
    if (value === null || value === undefined) return null;
    if (!Number.isInteger(value) || (value as number) < 1 || (value as number) > 1000) {
      throw new ValidationError(
        `${field} must be an integer between 1 and 1000 (cm)`,
      );
    }
    return value as number;
  };
  const lengthCm = dimension(input.lengthCm, "parcel.lengthCm");
  const widthCm = dimension(input.widthCm, "parcel.widthCm");
  const heightCm = dimension(input.heightCm, "parcel.heightCm");
  const declaredValueMinor = input.declaredValueMinor ?? null;
  if (
    declaredValueMinor !== null &&
    (!Number.isInteger(declaredValueMinor) ||
      declaredValueMinor < 0 ||
      declaredValueMinor > LIMITS.codAmountMinor)
  ) {
    throw new ValidationError(
      "parcel.declaredValueMinor must be a non-negative integer (minor units)",
    );
  }
  if (input.fragile !== undefined && typeof input.fragile !== "boolean") {
    throw new ValidationError("parcel.fragile must be a boolean");
  }
  return {
    lengthCm,
    widthCm,
    heightCm,
    declaredValueMinor,
    fragile: input.fragile === true,
    volumetricWeightGrams: volumetricWeightGrams({
      lengthCm,
      widthCm,
      heightCm,
    }),
  };
}

function optionalGeoPoint(
  value: GeoPoint | null | undefined,
  field: string,
): GeoPoint | null {
  if (value === null || value === undefined) {
    return null;
  }
  if (!isValidGeoPoint(value)) {
    throw new ValidationError(
      `${field} must be {lat: -90..90, lng: -180..180}`,
    );
  }
  // Copy only the two fields; never store caller-supplied extras.
  return { lat: value.lat, lng: value.lng };
}

function requireText(value: string, field: string, maxLength: number): string {
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new ValidationError(`${field} is required`);
  }
  const trimmed = value.trim();
  if (trimmed.length > maxLength) {
    throw new ValidationError(
      `${field} must be at most ${maxLength} characters`,
    );
  }
  // Control characters (except tab/newline in long text) have no place
  // in stored fields and complicate logs and downstream channels.
  if (/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(trimmed)) {
    throw new ValidationError(`${field} contains control characters`);
  }
  return trimmed;
}

function optionalText(
  value: string | null | undefined,
  field: string,
  maxLength: number,
): string | null {
  if (value === null || value === undefined) {
    return null;
  }
  if (typeof value !== "string") {
    throw new ValidationError(`${field} must be a string`);
  }
  return value.trim().length === 0
    ? null
    : requireText(value, field, maxLength);
}

function requireEmail(value: string): string {
  const email = requireText(value, "email", LIMITS.email).toLowerCase();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    throw new ValidationError("email must be a valid email address");
  }
  return email;
}

function requirePhone(value: string, field = "phone"): string {
  const phone = requireText(value, field, LIMITS.phone);
  if (!/^[+0-9][0-9\s-]{5,18}$/.test(phone)) {
    throw new ValidationError(`${field} must be a valid phone number`);
  }
  return phone;
}


function median(values: number[]): number | null {
  if (values.length === 0) return null;
  const sorted = values.slice().sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1
    ? sorted[mid]
    : (sorted[mid - 1] + sorted[mid]) / 2;
}


/** Normalized header for alias matching: case/space/punct-insensitive. */
function normalizeImportHeader(header: string): string {
  return header
    .trim()
    .toLowerCase()
    .replace(/^#+/, "")
    .replace(/[_-]+/g, " ")
    .replace(/\s+/g, " ");
}

/**
 * Generic store-export header aliases per canonical import field
 * (Wave 10, proposal). Deliberately platform-agnostic: these are
 * common English/Arabic column names, not a compatibility claim
 * for any named store system.
 */
const ORDER_IMPORT_ALIASES: Record<string, readonly string[]> = {
  customerName: ["customer name", "name", "buyer name", "shipping name",
    "billing name", "اسم العميل", "الاسم", "اسم المستلم"],
  customerPhone: ["customer phone", "phone", "mobile", "phone number",
    "shipping phone", "billing phone", "رقم الجوال", "الجوال", "الهاتف",
    "رقم الهاتف"],
  pickupAddress: ["pickup address", "warehouse", "warehouse address",
    "store address", "عنوان الاستلام", "المستودع", "عنوان المتجر"],
  dropoffAddress: ["dropoff address", "delivery address",
    "shipping address", "address", "customer address",
    "عنوان التوصيل", "العنوان", "عنوان العميل", "عنوان الشحن"],
  itemDescription: ["item description", "item", "product", "product name",
    "lineitem name", "description", "المنتج", "اسم المنتج", "الوصف",
    "وصف المنتج"],
  externalRef: ["external ref", "order number", "order id", "order no",
    "reference", "رقم الطلب", "مرجع الطلب"],
  itemQuantity: ["item quantity", "quantity", "qty", "الكمية"],
  weightGrams: ["weight grams", "weight", "الوزن"],
  codAmountMinor: ["cod amount minor", "cod amount", "cod", "total",
    "order total", "amount", "المبلغ", "الإجمالي", "الدفع عند الاستلام",
    "المبلغ عند الاستلام"],
  pickupLat: ["pickup lat", "pickup latitude"],
  pickupLng: ["pickup lng", "pickup longitude"],
  dropoffLat: ["dropoff lat", "dropoff latitude", "latitude", "lat"],
  dropoffLng: ["dropoff lng", "dropoff longitude", "longitude", "lng", "lon"],
  deliveryWindowStart: ["delivery window start", "window start"],
  deliveryWindowEnd: ["delivery window end", "window end"],
  priority: ["priority", "الأولوية"],
  slaDueAt: ["sla due at", "due at", "deadline"],
  zoneId: ["zone id", "zone", "المنطقة"],
};

/** Exact decimal -> integer scaled by 10^digits; null when malformed. */
function decimalToScaledInt(value: string, digits: number): number | null {
  const match = new RegExp(`^(-?)(\\d+)(?:\\.(\\d{1,${digits}}))?$`).exec(value);
  if (!match) return null;
  const scale = 10 ** digits;
  const whole = Number(match[2]) * scale;
  const frac = Number((match[3] ?? "").padEnd(digits, "0") || "0");
  const total = whole + frac;
  return match[1] === "-" ? -total : total;
}

interface PreparedMappedImport {
  headers: string[];
  suggestedMapping: OrderImportMapping;
  mapping: OrderImportMapping;
  rows: Record<string, string>[];
  canonicalCsv: string;
  errors: ImportRowError[];
}

/**
 * Transform a foreign-header CSV into canonical import shape
 * (Wave 10). Mapping/default/unit problems are row-numbered
 * errors, never silent guesses: an unmapped required field with
 * no default is an error, a mapped header that does not exist is
 * an error, and money/weight unit conversion is exact decimal
 * arithmetic (major->minor x100, kg->g x1000) or an error.
 */
function prepareMappedOrderImport(
  input: MappedOrderImportInput,
): PreparedMappedImport {
  const canonicalFields: string[] = [
    ...ORDER_IMPORT_COLUMNS.required,
    ...ORDER_IMPORT_COLUMNS.optional,
  ];
  const errors: ImportRowError[] = [];
  if (!input || typeof input.csvText !== "string") {
    throw new ValidationError("csvText is required");
  }
  if (input.csvText.length > 1_000_000) {
    throw new ValidationError("csvText must be at most 1MB");
  }
  const codUnit = input.codAmountUnit ?? "minor";
  const weightUnit = input.weightUnit ?? "grams";
  if (!["minor", "major"].includes(codUnit)) {
    throw new ValidationError("codAmountUnit must be minor or major");
  }
  if (!["grams", "kilograms"].includes(weightUnit)) {
    throw new ValidationError("weightUnit must be grams or kilograms");
  }
  let records;
  try {
    records = parseCsv(input.csvText);
  } catch (error) {
    if (error instanceof CsvParseError) {
      return {
        headers: [], suggestedMapping: {}, mapping: {}, rows: [],
        canonicalCsv: "",
        errors: [{ row: error.row, message: error.message }],
      };
    }
    throw error;
  }
  if (records.length === 0) {
    return {
      headers: [], suggestedMapping: {}, mapping: {}, rows: [],
      canonicalCsv: "",
      errors: [{ row: 1, message: "CSV is empty; a header row is required" }],
    };
  }
  const headers = records[0].cells.map((cell) => cell.trim());
  const seenHeaders = new Set<string>();
  for (const header of headers) {
    if (seenHeaders.has(header)) {
      errors.push({ row: 1, message: `Duplicate column: ${header}` });
    }
    seenHeaders.add(header);
  }
  // Suggested mapping: exact canonical name first, then aliases;
  // a source header is suggested for at most one field.
  const suggestedMapping: OrderImportMapping = {};
  const usedSources = new Set<string>();
  for (const field of canonicalFields) {
    const aliases = [normalizeImportHeader(field),
      ...(ORDER_IMPORT_ALIASES[field] ?? [])];
    const found = headers.find(
      (header) =>
        !usedSources.has(header) &&
        aliases.includes(normalizeImportHeader(header)),
    );
    if (found) {
      suggestedMapping[field] = found;
      usedSources.add(found);
    }
  }
  const mapping: OrderImportMapping = { ...suggestedMapping };
  for (const [field, source] of Object.entries(input.mapping ?? {})) {
    if (!canonicalFields.includes(field)) {
      errors.push({ row: 1, message: `Unknown import field: ${field}` });
      continue;
    }
    if (source === null || source === undefined || source === "") {
      delete mapping[field];
      continue;
    }
    if (typeof source !== "string" || !headers.includes(source)) {
      errors.push({
        row: 1,
        message: `Mapped column for ${field} not in CSV header: ${String(source)}`,
      });
      continue;
    }
    mapping[field] = source;
  }
  const defaults: Record<string, string> = {};
  for (const [field, value] of Object.entries(input.defaults ?? {})) {
    if (!canonicalFields.includes(field)) {
      errors.push({ row: 1, message: `Unknown default field: ${field}` });
      continue;
    }
    if (typeof value !== "string") {
      errors.push({ row: 1, message: `Default for ${field} must be text` });
      continue;
    }
    defaults[field] = value;
  }
  for (const field of ORDER_IMPORT_COLUMNS.required) {
    if (!mapping[field] && !(defaults[field] ?? "").trim()) {
      errors.push({
        row: 1,
        message: `Required field ${field} is not mapped and has no default`,
      });
    }
  }
  const rows: Record<string, string>[] = [];
  for (const record of records.slice(1)) {
    if (record.cells.length !== headers.length) {
      errors.push({
        row: record.row,
        message: `Expected ${headers.length} fields, got ${record.cells.length}`,
      });
      continue;
    }
    const row: Record<string, string> = {};
    for (const field of canonicalFields) {
      const source = mapping[field];
      const cell = source
        ? record.cells[headers.indexOf(source)].trim()
        : "";
      row[field] = cell !== "" ? cell : (defaults[field] ?? "");
    }
    if (codUnit === "major" && row.codAmountMinor !== "") {
      const minor = decimalToScaledInt(row.codAmountMinor, 2);
      if (minor === null) {
        errors.push({
          row: record.row,
          message: `codAmountMinor must be a decimal amount, got: ${row.codAmountMinor}`,
        });
      } else {
        row.codAmountMinor = String(minor);
      }
    }
    if (weightUnit === "kilograms" && row.weightGrams !== "") {
      const grams = decimalToScaledInt(row.weightGrams, 3);
      if (grams === null) {
        errors.push({
          row: record.row,
          message: `weightGrams must be a decimal weight, got: ${row.weightGrams}`,
        });
      } else {
        row.weightGrams = String(grams);
      }
    }
    rows.push(row);
  }
  // Internal canonical CSV: plain RFC4180 quoting only. toCsv's
  // spreadsheet formula guard must not rewrite legitimate values
  // (e.g. a name starting with "=") on this internal round-trip.
  const quoteCell = (value: string) =>
    /[",\r\n]/.test(value) ? `"${value.replaceAll('"', '""')}"` : value;
  const canonicalCsv =
    [canonicalFields.join(",")]
      .concat(rows.map((row) =>
        canonicalFields.map((field) => quoteCell(row[field] ?? "")).join(","),
      ))
      .join("\r\n") + "\r\n";
  return { headers, suggestedMapping, mapping, rows, canonicalCsv, errors };
}

/** Strict integer cell: empty yields the fallback, junk is an error. */
function parseOptionalInteger(
  value: string,
  field: string,
  fallback: number,
): number {
  if (value === "") return fallback;
  if (!/^-?\d+$/.test(value)) {
    throw new ValidationError(`${field} must be an integer`);
  }
  return Number(value);
}

function parseOptionalPoint(
  lat: string,
  lng: string,
  field: string,
): GeoPoint | null {
  if (lat === "" && lng === "") return null;
  if (lat === "" || lng === "") {
    throw new ValidationError(
      `${field}Lat and ${field}Lng must be given together`,
    );
  }
  const point = { lat: Number(lat), lng: Number(lng) };
  if (!Number.isFinite(point.lat) || !Number.isFinite(point.lng)) {
    throw new ValidationError(`${field} coordinates must be numbers`);
  }
  return point;
}

function isRealCalendarDate(date: string): boolean {
  if (typeof date !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(date)) {
    return false;
  }
  const parsed = new Date(`${date}T00:00:00.000Z`);
  return (
    !Number.isNaN(parsed.getTime()) &&
    parsed.toISOString().slice(0, 10) === date
  );
}


/** Validates an optional IANA timezone; default Asia/Riyadh (G-14). */
function requireTimezone(value: string | undefined): string {
  if (value === undefined) {
    return DEFAULT_MERCHANT_TIMEZONE;
  }
  if (!isValidIanaTimezone(value)) {
    throw new ValidationError(
      `timezone must be a valid IANA timezone name, got: ${String(value)}`,
    );
  }
  // Store the canonical name Intl resolves to (alias-safe).
  return new Intl.DateTimeFormat("en-US", { timeZone: value })
    .resolvedOptions().timeZone;
}

/**
 * Intl formatters are expensive to construct and analytics calls
 * localDateOf once per order (Wave 11): cache per timezone. Keys
 * are validated IANA names; the size guard keeps the cache bounded
 * even if a caller passes arbitrary strings.
 */
const dateFormatterCache = new Map<string, Intl.DateTimeFormat>();
function cachedFormatter(
  kind: "date" | "datetime",
  timezone: string,
): Intl.DateTimeFormat {
  const key = `${kind}:${timezone}`;
  let formatter = dateFormatterCache.get(key);
  if (!formatter) {
    if (dateFormatterCache.size >= 64) dateFormatterCache.clear();
    formatter = new Intl.DateTimeFormat("en-US", {
      timeZone: timezone,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      ...(kind === "datetime"
        ? {
            hour: "2-digit" as const,
            minute: "2-digit" as const,
            second: "2-digit" as const,
            hourCycle: "h23" as const,
          }
        : {}),
    });
    dateFormatterCache.set(key, formatter);
  }
  return formatter;
}

/** Calendar date (YYYY-MM-DD) of a UTC instant in a timezone. */
function localDateOf(iso: string, timezone: string): string {
  const parts = cachedFormatter("date", timezone)
    .formatToParts(new Date(iso));
  const part = (type: string) =>
    parts.find((candidate) => candidate.type === type)?.value ?? "";
  return `${part("year")}-${part("month")}-${part("day")}`;
}

/** Offset of a timezone at an instant: local wall time minus UTC. */
function timezoneOffsetMs(ms: number, timezone: string): number {
  const parts = cachedFormatter("datetime", timezone)
    .formatToParts(new Date(ms));
  const part = (type: string) =>
    Number(parts.find((candidate) => candidate.type === type)?.value ?? 0);
  const wallAsUtc = Date.UTC(
    part("year"),
    part("month") - 1,
    part("day"),
    part("hour"),
    part("minute"),
    part("second"),
  );
  return wallAsUtc - Math.floor(ms / 1000) * 1000;
}

/**
 * UTC instant of local midnight on a YYYY-MM-DD date in a timezone
 * (G-14 report windows). Iterates the offset twice so DST
 * transitions on that date resolve correctly.
 */
function zonedMidnightUtcMs(date: string, timezone: string): number {
  const guess = Date.parse(`${date}T00:00:00.000Z`);
  let candidate = guess - timezoneOffsetMs(guess, timezone);
  candidate = guess - timezoneOffsetMs(candidate, timezone);
  return candidate;
}

/** Adds whole days to a YYYY-MM-DD calendar date. */
function addDaysToDateString(date: string, days: number): string {
  const ms = Date.parse(`${date}T00:00:00.000Z`) + days * 24 * 60 * 60 * 1000;
  return new Date(ms).toISOString().slice(0, 10);
}

function suspendedError(): DomainError {
  return new DomainError(
    "MERCHANT_SUSPENDED",
    "Merchant account is suspended; contact platform support",
    {
      messageAr: "حساب المتجر موقوف مؤقتًا؛ تواصل مع دعم المنصة.",
      details: { status: "suspended" },
    },
  );
}

function addMinutes(iso: string, minutes: number): string {
  return new Date(Date.parse(iso) + minutes * 60 * 1000).toISOString();
}

function requireTimestamp(value: string, field: string): string {
  if (typeof value !== "string" || Number.isNaN(Date.parse(value))) {
    throw new ValidationError(`${field} must be a valid ISO-8601 timestamp`);
  }
  return new Date(value).toISOString();
}

/** Checkout redirect URLs: https only, except localhost for dev. */
function requireRedirectUrl(
  value: string | null | undefined,
  field: string,
): string | null {
  if (value === null || value === undefined) {
    return null;
  }
  const text = requireText(value, field, 500);
  let url: URL;
  try {
    url = new URL(text);
  } catch {
    throw new ValidationError(`${field} must be a valid URL`);
  }
  const local =
    url.hostname === "localhost" || url.hostname === "127.0.0.1";
  if (url.protocol !== "https:" && !(local && url.protocol === "http:")) {
    throw new ValidationError(`${field} must use https`);
  }
  if (url.username || url.password) {
    throw new ValidationError(`${field} must not contain credentials`);
  }
  return url.toString();
}

function addDays(iso: string, days: number): string {
  return new Date(Date.parse(iso) + days * 24 * 60 * 60 * 1000).toISOString();
}

/** Calendar-month addition in UTC, clamping the day (Jan 31 -> Feb 28). */
function addMonths(iso: string, months: number): string {
  const date = new Date(iso);
  const day = date.getUTCDate();
  const target = new Date(
    Date.UTC(
      date.getUTCFullYear(),
      date.getUTCMonth() + months,
      1,
      date.getUTCHours(),
      date.getUTCMinutes(),
      date.getUTCSeconds(),
      date.getUTCMilliseconds(),
    ),
  );
  const lastDay = new Date(
    Date.UTC(target.getUTCFullYear(), target.getUTCMonth() + 1, 0),
  ).getUTCDate();
  target.setUTCDate(Math.min(day, lastDay));
  return target.toISOString();
}

function requirePlanSlug(value: string): string {
  const slug = requireText(value, "slug", LIMITS.planSlug).toLowerCase();
  if (!/^[a-z0-9][a-z0-9-]*$/.test(slug)) {
    throw new ValidationError(
      "slug must be lowercase letters, digits, and hyphens",
    );
  }
  return slug;
}

function requireMonthlyPrice(value: number): number {
  if (
    !Number.isInteger(value) ||
    value < 0 ||
    value > LIMITS.monthlyPriceMinor
  ) {
    throw new ValidationError(
      `monthlyPriceMinor must be an integer 0-${LIMITS.monthlyPriceMinor} (minor units)`,
    );
  }
  return value;
}

function requirePlanLimits(input: Partial<PlanLimits>): PlanLimits {
  const limit = (value: number | null | undefined, field: string) => {
    if (value === undefined || value === null) return null;
    if (!Number.isInteger(value) || value < 0 || value > 1_000_000) {
      throw new ValidationError(
        `${field} must be null (unlimited) or an integer 0-1000000`,
      );
    }
    return value;
  };
  return {
    maxDrivers: limit(input.maxDrivers, "maxDrivers"),
    maxOrdersPerMonth: limit(input.maxOrdersPerMonth, "maxOrdersPerMonth"),
    maxStaffSeats: limit(input.maxStaffSeats, "maxStaffSeats"),
  };
}

function requireLogoUrl(value: string | null): string | null {
  if (value === null) return null;
  const url = requireText(value, "logoUrl", LIMITS.logoUrl);
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new ValidationError("logoUrl must be a valid https URL");
  }
  if (parsed.protocol !== "https:") {
    throw new ValidationError("logoUrl must be a valid https URL");
  }
  return url;
}

function hashesEqual(a: string, b: string): boolean {
  const bufA = Buffer.from(a);
  const bufB = Buffer.from(b);
  return bufA.length === bufB.length && timingSafeEqual(bufA, bufB);
}

const scryptAsync = promisify(scrypt) as (
  password: string,
  salt: Buffer,
  keylen: number,
  options: Record<string, number>,
) => Promise<Buffer>;

/**
 * Salted slow hash of a confirmation code (G-08), encoded
 * scrypt$N$r$p$saltB64url$hashB64url like password hashes, so the
 * cost parameters travel with the hash and can be raised later.
 */
async function hashConfirmationCode(code: string): Promise<string> {
  const { N, r, p: parallel, keylen } = CONFIRMATION_CODE_SCRYPT_PARAMS;
  const salt = randomBytes(16);
  const derived = await scryptAsync(code, salt, keylen, {
    N,
    r,
    p: parallel,
    maxmem: 64 * 1024 * 1024,
  });
  return [
    "scrypt",
    N,
    r,
    parallel,
    salt.toString("base64url"),
    derived.toString("base64url"),
  ].join("$");
}

/**
 * Verifies a confirmation code against a stored hash. Legacy
 * pre-Wave-1 hashes (unsalted SHA-256 hex) still verify and are
 * flagged so the caller can upgrade them on success; anything
 * unrecognized never matches. Parameter bounds stop a tampered
 * hash from turning verification into a denial of service.
 */
async function verifyConfirmationCode(
  code: string,
  stored: string,
): Promise<{ matches: boolean; legacy: boolean }> {
  if (/^[a-f0-9]{64}$/.test(stored)) {
    const legacyHash = createHash("sha256").update(code).digest("hex");
    return { matches: hashesEqual(legacyHash, stored), legacy: true };
  }
  const parts = stored.split("$");
  if (parts.length !== 6 || parts[0] !== "scrypt") {
    return { matches: false, legacy: false };
  }
  const [, nRaw, rRaw, pRaw, saltB64, hashB64] = parts;
  const N = Number(nRaw);
  const r = Number(rRaw);
  const parallel = Number(pRaw);
  const expected = Buffer.from(hashB64, "base64url");
  if (
    !Number.isInteger(N) || N < 1024 || N > 65_536 ||
    (N & (N - 1)) !== 0 ||
    !Number.isInteger(r) || r < 1 || r > 16 ||
    !Number.isInteger(parallel) || parallel < 1 || parallel > 4 ||
    expected.length < 16 || expected.length > 64
  ) {
    return { matches: false, legacy: false };
  }
  let derived: Buffer;
  try {
    derived = await scryptAsync(
      code,
      Buffer.from(saltB64, "base64url"),
      expected.length,
      { N, r, p: parallel, maxmem: 256 * 1024 * 1024 },
    );
  } catch {
    return { matches: false, legacy: false };
  }
  return {
    matches:
      derived.length === expected.length &&
      timingSafeEqual(derived, expected),
    legacy: false,
  };
}

const DUMMY_SECRET_HASH = hashSecretValue("dummy-secret-for-constant-time-compare");

function hashSecretValue(secret: string): string {
  return createHash("sha256").update(secret).digest("hex");
}

function requireApiKeyScopes(scopes: ApiKeyScope[]): ApiKeyScope[] {
  if (!Array.isArray(scopes) || scopes.length === 0) {
    throw new ValidationError(
      `scopes must be a non-empty array of: ${API_KEY_SCOPES.join(", ")}`,
    );
  }
  const unique = [...new Set(scopes)];
  for (const scope of unique) {
    if (!API_KEY_SCOPES.includes(scope)) {
      throw new ValidationError(`Unknown API key scope: ${String(scope)}`);
    }
  }
  return unique;
}

function requireWebhookEvents(events: WebhookEventType[]): WebhookEventType[] {
  if (!Array.isArray(events) || events.length === 0) {
    throw new ValidationError(
      `events must be a non-empty array of: ${WEBHOOK_EVENT_TYPES.join(", ")}`,
    );
  }
  const unique = [...new Set(events)];
  for (const event of unique) {
    if (!WEBHOOK_EVENT_TYPES.includes(event)) {
      throw new ValidationError(`Unknown webhook event: ${String(event)}`);
    }
  }
  return unique;
}

/**
 * Webhook URL shape: https (http only when the deployment explicitly
 * allows it for local development), no embedded credentials, a real
 * hostname. Private/loopback targets and DNS results are rejected
 * by the SSRF guard in the API layer at create and delivery time.
 */
function requireWebhookUrl(value: string, allowHttp: boolean): string {
  const url = requireText(value, "url", LIMITS.webhookUrl);
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new ValidationError("url must be a valid https URL");
  }
  if (parsed.protocol !== "https:" && !(allowHttp && parsed.protocol === "http:")) {
    throw new ValidationError(
      allowHttp
        ? "url must be an http(s) URL"
        : "url must be an https URL",
    );
  }
  if (parsed.username || parsed.password) {
    throw new ValidationError("url must not contain credentials");
  }
  if (!parsed.hostname) {
    throw new ValidationError("url must contain a hostname");
  }
  return url;
}

/** Next recurrence instant (UTC; monthly clamps to month end). */
export function advanceRecurrence(
  fromIso: string,
  cadence: RecurrenceCadence,
  intervalCount: number,
): string {
  const d = new Date(Date.parse(fromIso));
  if (cadence === "daily") d.setUTCDate(d.getUTCDate() + intervalCount);
  else if (cadence === "weekly") d.setUTCDate(d.getUTCDate() + 7 * intervalCount);
  else {
    const day = d.getUTCDate();
    d.setUTCDate(1);
    d.setUTCMonth(d.getUTCMonth() + intervalCount);
    const lastDay = new Date(
      Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 0),
    ).getUTCDate();
    d.setUTCDate(Math.min(day, lastDay));
  }
  return d.toISOString();
}

/**
 * Arabic-aware search normalization (Wave 5): strips diacritics
 * and tatweel, folds ة/ه, ى/ي, hamza forms, and Arabic-Indic
 * digits, lowercases Latin, collapses whitespace.
 */
export function normalizeSearchText(value: string): string {
  return value
    .replace(/[ً-ٰٟـ]/g, "")
    .replace(/[إأآ]/g, "ا")
    .replace(/ة/g, "ه")
    .replace(/ى/g, "ي")
    .replace(/ؤ/g, "و")
    .replace(/ئ/g, "ي")
    .replace(/[٠-٩]/g, (d) => String("٠١٢٣٤٥٦٧٨٩".indexOf(d)))
    .replace(/[۰-۹]/g, (d) => String("۰۱۲۳۴۵۶۷۸۹".indexOf(d)))
    .toLowerCase()
    .replace(/\s+/g, " ")
    .trim();
}

/** Header-checked CSV rows for config import (Wave 5). */
function parseConfigCsv(
  text: string,
  expectedHeader: string[],
): Record<string, string>[] {
  if (typeof text !== "string" || text.length > 1_000_000) {
    throw new ValidationError("config CSV must be text under 1MB");
  }
  const records = parseCsv(text);
  if (records.length === 0) return [];
  const header = records[0].cells.map((c) => c.trim());
  if (header.join(",") !== expectedHeader.join(",")) {
    throw new ValidationError(
      `config CSV header must be: ${expectedHeader.join(",")}`,
    );
  }
  if (records.length - 1 > 1000) {
    throw new ValidationError("config CSV may contain at most 1000 rows");
  }
  return records.slice(1).map((record) => {
    const row: Record<string, string> = {};
    expectedHeader.forEach((key, i) => {
      // Undo the writer's formula-injection quote prefix.
      const cell = record.cells[i] ?? "";
      row[key] = cell.startsWith("'") && /^[=+\-@\t\r]/.test(cell.slice(1))
        ? cell.slice(1)
        : cell;
    });
    return row;
  });
}
