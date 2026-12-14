import {
  createHash,
  randomBytes,
  randomInt,
  timingSafeEqual,
} from "node:crypto";
import type {
  ApiKey,
  ApiKeyScope,
  ApiKeyView,
  AuditAction,
  AuditEntry,
  CodCollection,
  CodHandover,
  Driver,
  DriverLocation,
  Invoice,
  Merchant,
  MerchantNotificationPreferences,
  MerchantProfile,
  Notification,
  Order,
  OrderReturn,
  OrderItem,
  OrderStatusEvent,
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
} from "./entities.ts";
import {
  API_KEY_SCOPES,
  apiKeyView,
  merchantNotificationPreferences,
  merchantProfile,
  merchantStatus,
  WEBHOOK_EVENT_TYPES,
  webhookEndpointView,
} from "./entities.ts";
import {
  DomainError,
  ForbiddenError,
  NotFoundError,
  TenantIsolationError,
  ValidationError,
} from "./errors.ts";
import { CsvParseError, parseCsv } from "./csv.ts";
import { isValidGeoPoint, type GeoPoint } from "./geo.ts";
import { assertTransition, type OrderStatus } from "./order.ts";
import type { Repository } from "./repository.ts";
import {
  allocateHandovers,
  summarizeSettlement,
  type SettlementSummary,
} from "./settlement.ts";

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
}

export type DeliveryProofInput =
  | { type: "confirmation_code"; code: string }
  | { type: "photo"; photoRef: string };

export interface DeliverOrderInput {
  proof: DeliveryProofInput;
  /**
   * Cash collected from the customer, integer minor units.
   * Defaults to the full COD amount.
   */
  collectedMinor?: number;
  /** Must be true to accept collecting less than the COD amount. */
  allowPartial?: boolean;
  note?: string | null;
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
  codAmountMinor?: number;
}

export interface DriverDailyStats {
  driverId: string;
  driverName: string;
  deliveredCount: number;
  collectedMinor: number;
}

/**
 * One merchant's closing numbers for one calendar date (UTC, matching
 * the ISO timestamps the service records). Outcome counts are distinct
 * orders reaching that status on the date; codOutstandingMinor is the
 * cumulative collected-minus-handed-over position at end of that date,
 * so the day closes without external spreadsheets.
 */
export interface DailyReport {
  merchantId: string;
  date: string;
  ordersCreated: number;
  delivered: number;
  failed: number;
  returned: number;
  cancelled: number;
  /** delivered / (delivered + failed + returned); 0 when no outcomes. */
  deliverySuccessRate: number;
  codCollectedMinor: number;
  codHandedOverMinor: number;
  codOutstandingMinor: number;
  pendingReturns: number;
  drivers: DriverDailyStats[];
}


export interface DriverWeeklyStats {
  driverId: string;
  driverName: string;
  delivered: number;
  failed: number;
  returned: number;
  codCollectedMinor: number;
  codHandedOverMinor: number;
  /** Cumulative collected-minus-handed-over through the week end. */
  codOutstandingMinor: number;
}

/**
 * Pilot weekly metrics (Phase E) for the 7-day UTC window starting at
 * weekStart (inclusive) — weekEnd is the last day, inclusive. Outcome
 * counts are distinct orders reaching that status inside the window;
 * medians are over orders delivered inside the window (null when
 * none). COD collected/handed-over are inside the window;
 * codOutstandingMinor is the cumulative position at week end.
 * Failure reasons come from each failed order's last failed event in
 * the window ("unspecified" when the driver gave no note).
 */
export interface WeeklyReport {
  merchantId: string;
  weekStart: string;
  weekEnd: string;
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
  codOutstandingMinor: number;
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

/** Unified COD settlement export row (collection or handover). */
export interface SettlementExportRow {
  recordType: "collection" | "handover";
  id: string;
  at: string;
  driverId: string;
  driverName: string | null;
  orderId: string | null;
  expectedMinor: number | null;
  collectedMinor: number | null;
  outstandingMinor: number | null;
  partial: boolean | null;
  amountMinor: number | null;
  note: string | null;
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
  /** Sum of paid invoice totals, minor units. */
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
  private mutationQueue: Promise<unknown> = Promise.resolve();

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
    // Serialize mutating operations within this process so concurrent
    // calls cannot interleave check-then-write sequences (bootstrap
    // twice, double delivery, parallel handovers exceeding cash).
    // A notification sender must not call back into a mutating method.
    const mutating = [
      "bootstrapPlatformAdmin",
      "createMerchant",
      "createUser",
      "createDriver",
      "createOrder",
      "assignOrder",
      "unassignOrder",
      "advanceOrderStatus",
      "deliverOrder",
      "dispatchNotifications",
      "recordDriverLocation",
      "setDriverLocationSharing",
      "recordCodHandover",
      "markOrderReturned",
      "confirmReturnReceipt",
      "markEmailVerified",
      "importOrders",
      // Phase F commercial mutations.
      "signupMerchant",
      "createPlan",
      "updatePlan",
      "suspendMerchant",
      "reactivateMerchant",
      "extendTrial",
      "changePlan",
      "cancelSubscription",
      "reactivateSubscription",
      "sweepSubscriptions",
      "generateInvoice",
      "issueInvoice",
      "recordInvoicePayment",
      "voidInvoice",
      "updateMerchantSettings",
    ] as const;
    for (const name of mutating) {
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
    input: { name: string },
  ): Promise<Merchant> {
    const actor = await this.requireActor(actorId);
    if (actor.role !== "platform_admin") {
      throw new ForbiddenError("Only a platform admin can create merchants");
    }
    const merchant: Merchant = {
      id: this.idGen(),
      name: requireText(input.name, "name", LIMITS.merchantName),
      createdAt: this.now(),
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
    await this.requireEmailAvailable(input.email);
    // Plan staff-seat limit (Phase F); platform admin is exempt so a
    // first manager can always be created for a merchant.
    if (actor.role !== "platform_admin") {
      await this.enforcePlanLimit(merchantId, "staffSeats", 1);
    }
    const user: User = {
      id: this.idGen(),
      merchantId,
      name: requireText(input.name, "name", LIMITS.name),
      email: requireEmail(input.email),
      role: input.role,
      emailVerified: false,
      createdAt: this.now(),
    };
    await this.repo.insertUser(user);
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
    },
  ): Promise<Driver> {
    const actor = await this.requireMerchantManagerOrAdmin(actorId, merchantId);
    await this.requireEmailAvailable(input.email);
    if (actor.role !== "platform_admin") {
      await this.enforcePlanLimit(merchantId, "drivers", 1);
    }
    const user: User = {
      id: this.idGen(),
      merchantId,
      name: requireText(input.name, "name", LIMITS.name),
      email: requireEmail(input.email),
      role: "driver",
      emailVerified: false,
      createdAt: this.now(),
    };
    await this.repo.insertUser(user);
    const driver: Driver = {
      id: this.idGen(),
      merchantId,
      userId: user.id,
      name: user.name,
      phone: requirePhone(input.phone),
      vehicle: optionalText(input.vehicle, "vehicle", LIMITS.vehicle),
      active: true,
      locationSharing: false,
      createdAt: this.now(),
    };
    await this.repo.insertDriver(driver);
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

  async listDrivers(actorId: string, merchantId: string): Promise<Driver[]> {
    await this.requireMerchantMember(actorId, merchantId);
    return this.repo.listDriversByMerchant(merchantId);
  }

  async listUsers(actorId: string, merchantId: string): Promise<User[]> {
    await this.requireMerchantMember(actorId, merchantId);
    return this.repo.listUsersByMerchant(merchantId);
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
    return this.createOrderInternal(actor, merchantId, input);
  }

  /**
   * Validates a create-order input and returns the normalized fields.
   * Shared by createOrder and the CSV import (Phase E) so an imported
   * row is held to exactly the same rules as an API-created order.
   */
  private validateCreateOrderInput(input: CreateOrderInput) {
    const codAmountMinor = input.codAmountMinor ?? 0;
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
    const items = input.items.map((item) => {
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
      return { description, quantity: item.quantity };
    });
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
      weightGrams: input.weightGrams ?? null,
      codAmountMinor,
    };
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
    const at = this.now();
    const confirmationCode = this.confirmationCodeGen();
    const order: Order = {
      id: this.idGen(),
      merchantId,
      ...fields,
      status: "new",
      driverId: null,
      trackingToken: this.trackingTokenGen(),
      confirmationCodeHash: hashConfirmationCode(confirmationCode),
      createdBy: actor.id,
      createdAt: at,
      updatedAt: at,
    };
    await this.repo.insertOrder(order);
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
    const actor = await this.requireMerchantMember(actorId, merchantId);
    if (actor.role !== "merchant_manager") {
      throw new ForbiddenError("Only a merchant manager can assign orders");
    }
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
    assertTransition(order.status, "assigned");
    const from = order.status;
    order.status = "assigned";
    order.driverId = driver.id;
    order.updatedAt = this.now();
    await this.repo.updateOrder(order);
    await this.recordEvent(order, from, "assigned", actor.id, null, order.updatedAt);
    return order;
  }

  async unassignOrder(
    actorId: string,
    merchantId: string,
    orderId: string,
  ): Promise<Order> {
    const actor = await this.requireMerchantMember(actorId, merchantId);
    if (actor.role !== "merchant_manager") {
      throw new ForbiddenError("Only a merchant manager can unassign orders");
    }
    const order = await this.requireOrderInMerchant(merchantId, orderId);
    assertTransition(order.status, "new");
    const from = order.status;
    order.status = "new";
    order.driverId = null;
    order.updatedAt = this.now();
    await this.repo.updateOrder(order);
    await this.recordEvent(order, from, "new", actor.id, null, order.updatedAt);
    return order;
  }

  /**
   * Advances an order through its lifecycle. Assignment changes go
   * through assignOrder/unassignOrder, not this method.
   */
  async advanceOrderStatus(
    actorId: string,
    merchantId: string,
    orderId: string,
    to: OrderStatus,
    note?: string | null,
  ): Promise<Order> {
    if (!ORDER_STATUSES.includes(to)) {
      throw new ValidationError(`Unknown order status: ${String(to)}`);
    }
    const cleanNote = optionalText(note, "note", LIMITS.note);
    const actor = await this.requireMerchantMember(actorId, merchantId);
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
    order.status = to;
    order.updatedAt = this.now();
    await this.repo.updateOrder(order);
    await this.recordEvent(order, from, to, actor.id, cleanNote, order.updatedAt);
    if (to === "returned") {
      await this.createReturnRecord(
        order,
        actor.id,
        cleanNote ?? "unspecified",
        null,
        order.updatedAt,
      );
    }
    return order;
  }

  async getOrder(
    actorId: string,
    merchantId: string,
    orderId: string,
  ): Promise<Order> {
    const actor = await this.requireMerchantMember(actorId, merchantId);
    const order = await this.requireOrderInMerchant(merchantId, orderId);
    await this.requireOrderVisibility(actor, order);
    return order;
  }

  async listOrders(actorId: string, merchantId: string): Promise<Order[]> {
    const actor = await this.requireMerchantMember(actorId, merchantId);
    const orders = await this.repo.listOrdersByMerchant(merchantId);
    if (actor.role === "driver") {
      const driver = await this.repo.getDriverByUserId(actor.id);
      return orders.filter((order) => order.driverId === driver?.id);
    }
    return orders;
  }

  async listOrderEvents(
    actorId: string,
    merchantId: string,
    orderId: string,
  ): Promise<OrderStatusEvent[]> {
    const actor = await this.requireMerchantMember(actorId, merchantId);
    const order = await this.requireOrderInMerchant(merchantId, orderId);
    await this.requireOrderVisibility(actor, order);
    return this.repo.listOrderEvents(merchantId, orderId);
  }


  // ---- delivery journey (phase 2) --------------------------------------

  /**
   * Delivers an order. Only the assigned driver, only from in_transit,
   * and only with proof: the customer's confirmation code or a photo
   * reference. Records the proof and the COD collection; collecting
   * less than the COD amount requires allowPartial and leaves the
   * remainder tracked as outstanding.
   */
  async deliverOrder(
    actorId: string,
    merchantId: string,
    orderId: string,
    input: DeliverOrderInput,
  ): Promise<DeliveryResult> {
    const actor = await this.requireMerchantMember(actorId, merchantId);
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
    assertTransition(order.status, "delivered");
    if (order.status !== "in_transit") {
      throw new ValidationError(
        `Order must be in_transit to deliver, currently ${order.status}`,
      );
    }

    const cleanNote = optionalText(input.note, "note", LIMITS.note);
    let photoRef: string | null = null;
    if (input.proof?.type === "confirmation_code") {
      const code = requireText(
        input.proof.code,
        "confirmation code",
        LIMITS.confirmationCode,
      );
      if (!hashesEqual(hashConfirmationCode(code), order.confirmationCodeHash)) {
        throw new ValidationError("Confirmation code does not match");
      }
    } else if (input.proof?.type === "photo") {
      photoRef = requireText(input.proof.photoRef, "photoRef", LIMITS.photoRef);
    } else {
      throw new ValidationError("Delivery proof is required");
    }

    const collectedMinor = input.collectedMinor ?? order.codAmountMinor;
    if (
      !Number.isInteger(collectedMinor) ||
      collectedMinor < 0 ||
      collectedMinor > LIMITS.codAmountMinor
    ) {
      throw new ValidationError(
        "collectedMinor must be a non-negative integer (minor units)",
      );
    }
    if (collectedMinor > order.codAmountMinor) {
      throw new ValidationError(
        "Collected amount exceeds the order COD amount",
      );
    }
    const outstandingMinor = order.codAmountMinor - collectedMinor;
    if (outstandingMinor > 0 && !input.allowPartial) {
      throw new ValidationError(
        "Partial COD collection requires allowPartial; " +
          `${outstandingMinor} minor units would remain outstanding`,
      );
    }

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
      expectedMinor: order.codAmountMinor,
      collectedMinor,
      outstandingMinor,
      partial: outstandingMinor > 0,
      at,
    };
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

    const from = order.status;
    order.status = "delivered";
    order.updatedAt = at;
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
    };
  }

  /** Outbox records for a merchant, optionally filtered by status. */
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
    const actor = await this.requireMerchantMember(actorId, merchantId);
    if (actor.role === "driver") {
      throw new ForbiddenError("Drivers cannot read the notification outbox");
    }
    return this.repo.listNotificationsByMerchant(merchantId, status);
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
    const pending = await this.repo.listPendingNotifications(limit);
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
        if (notification.attempts >= maxAttempts) {
          notification.status = "failed";
          notification.nextAttemptAt = null;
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
   * COD position of one driver: collected at delivery minus cash
   * handed back to the merchant (allocated oldest-collection-first),
   * outstanding tracked per order through the shared settlement logic.
   */
  async driverCodSummary(
    actorId: string,
    merchantId: string,
    driverId: string,
  ): Promise<SettlementSummary> {
    const actor = await this.requireMerchantMember(actorId, merchantId);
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
    const collections = await this.repo.listCodCollectionsByDriver(
      merchantId,
      driverId,
    );
    const handovers = await this.repo.listCodHandoversByDriver(
      merchantId,
      driverId,
    );
    const totalHandedOverMinor = handovers.reduce(
      (sum, handover) => sum + handover.amountMinor,
      0,
    );
    return summarizeSettlement(
      allocateHandovers(collections, totalHandedOverMinor),
    );
  }

  /** Records the driver's own last known location. */
  async recordDriverLocation(
    actorId: string,
    merchantId: string,
    input: { lat: number; lng: number },
  ): Promise<DriverLocation> {
    const actor = await this.requireMerchantMember(actorId, merchantId);
    if (actor.role !== "driver") {
      throw new ForbiddenError("Only a driver can record their location");
    }
    const driver = await this.repo.getDriverByUserId(actor.id);
    if (!driver) {
      throw new NotFoundError("Driver profile not found");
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
    const location: DriverLocation = {
      driverId: driver.id,
      merchantId,
      lat: input.lat,
      lng: input.lng,
      at: this.now(),
    };
    await this.repo.upsertDriverLocation(location);
    return location;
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
    const actor = await this.requireMerchantMember(actorId, merchantId);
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
    return this.repo.getDriverLocation(driverId);
  }

  /**
   * Driver toggles location sharing (opt-in, Phase D). Turning it
   * off stops future updates immediately; the last known point is
   * kept with its timestamp so the merchant can see it is stale.
   * Only the driver themself can change this — never the merchant.
   */
  async setDriverLocationSharing(
    actorId: string,
    merchantId: string,
    enabled: boolean,
  ): Promise<Driver> {
    const actor = await this.requireMerchantMember(actorId, merchantId);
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
  ): Promise<{ driver: Driver; orders: Order[] }> {
    const actor = await this.requireActor(actorId);
    if (actor.role !== "driver" || actor.merchantId === null) {
      throw new ForbiddenError("Only a driver has a field view");
    }
    const driver = await this.repo.getDriverByUserId(actor.id);
    if (!driver) {
      throw new NotFoundError("Driver profile not found");
    }
    const merchant = await this.requireMerchant(actor.merchantId);
    if (merchantStatus(merchant) === "suspended") {
      throw suspendedError();
    }
    const today = this.now().slice(0, 10);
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
            order.updatedAt.slice(0, 10) === today),
      )
      .sort((a, b) => {
        const byPriority =
          (priority[a.status] ?? 9) - (priority[b.status] ?? 9);
        if (byPriority !== 0) return byPriority;
        return a.createdAt < b.createdAt ? -1 : a.createdAt > b.createdAt ? 1 : 0;
      });
    return { driver, orders };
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
    const actor = await this.requireMerchantMember(actorId, merchantId);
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
    input: { amountMinor: number; note?: string | null },
  ): Promise<CodHandover> {
    const actor = await this.requireMerchantMember(actorId, merchantId);
    if (actor.role !== "merchant_manager") {
      throw new ForbiddenError(
        "Only a merchant manager can record COD handovers",
      );
    }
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
    };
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
    const actor = await this.requireMerchantMember(actorId, merchantId);
    if (actor.role === "driver") {
      const driver = await this.repo.getDriverByUserId(actor.id);
      if (!driver || (driverId !== undefined && driverId !== driver.id)) {
        throw new ForbiddenError("Drivers can only read their own handovers");
      }
      return this.repo.listCodHandoversByDriver(merchantId, driver.id);
    }
    if (driverId !== undefined) {
      await this.requireDriverInMerchant(merchantId, driverId);
      return this.repo.listCodHandoversByDriver(merchantId, driverId);
    }
    return this.repo.listCodHandoversByMerchant(merchantId);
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
    input: { reason: string; conditionNote?: string | null },
  ): Promise<OrderReturn> {
    const actor = await this.requireMerchantMember(actorId, merchantId);
    const order = await this.requireOrderInMerchant(merchantId, orderId);
    const reason = requireText(input.reason, "reason", LIMITS.reason);
    assertTransition(order.status, "returned");
    await this.requireStatusActor(actor, order, "returned");
    const from = order.status;
    const at = this.now();
    order.status = "returned";
    order.updatedAt = at;
    await this.repo.updateOrder(order);
    await this.recordEvent(order, from, "returned", actor.id, reason, at);
    return this.createReturnRecord(
      order,
      actor.id,
      reason,
      optionalText(input.conditionNote, "conditionNote", LIMITS.conditionNote),
      at,
    );
  }

  /** Returns of the merchant; pendingOnly lists unconfirmed receipts. */
  async listReturns(
    actorId: string,
    merchantId: string,
    options: { pendingOnly?: boolean } = {},
  ): Promise<OrderReturn[]> {
    const actor = await this.requireMerchantMember(actorId, merchantId);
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
    input: { conditionNote?: string | null } = {},
  ): Promise<OrderReturn> {
    const actor = await this.requireMerchantMember(actorId, merchantId);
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
    const at = this.now();
    orderReturn.status = "confirmed";
    orderReturn.receivedBackAt = at;
    orderReturn.confirmedBy = actor.id;
    const cleanConditionNote = optionalText(
      input.conditionNote,
      "conditionNote",
      LIMITS.conditionNote,
    );
    if (cleanConditionNote !== null) {
      orderReturn.conditionNote = cleanConditionNote;
    }
    await this.repo.updateOrderReturn(orderReturn);
    await this.recordAudit({
      merchantId,
      actorId: actor.id,
      action: "return_confirmed",
      orderId: orderReturn.orderId,
      driverId: orderReturn.driverId,
      amountMinor: null,
      note: orderReturn.conditionNote,
      at,
    });
    return orderReturn;
  }

  /** Append-only audit log of money movements; manager only. */
  async listAuditLog(
    actorId: string,
    merchantId: string,
  ): Promise<AuditEntry[]> {
    const actor = await this.requireMerchantMember(actorId, merchantId);
    if (actor.role !== "merchant_manager") {
      throw new ForbiddenError("Only a merchant manager can read the audit log");
    }
    return this.repo.listAuditEntriesByMerchant(merchantId);
  }

  /**
   * Daily closing report for one merchant and date (YYYY-MM-DD, UTC).
   * Manager/staff only; drivers never see merchant-wide numbers.
   */
  async dailyReport(
    actorId: string,
    merchantId: string,
    date: string,
  ): Promise<DailyReport> {
    const actor = await this.requireMerchantMember(actorId, merchantId);
    if (actor.role !== "merchant_manager" && actor.role !== "merchant_staff") {
      throw new ForbiddenError("Only merchant manager/staff can read reports");
    }
    return this.dailyReportInternal(merchantId, date);
  }

  private async dailyReportInternal(
    merchantId: string,
    date: string,
  ): Promise<DailyReport> {
    if (!isRealCalendarDate(date)) {
      throw new ValidationError("date must be a real YYYY-MM-DD date");
    }
    const onDate = (iso: string) => iso.slice(0, 10) === date;
    const throughDate = (iso: string) => iso.slice(0, 10) <= date;

    const orders = await this.repo.listOrdersByMerchant(merchantId);
    const events = await this.repo.listOrderEventsByMerchant(merchantId);
    const collections =
      await this.repo.listCodCollectionsByMerchant(merchantId);
    const handovers = await this.repo.listCodHandoversByMerchant(merchantId);
    const returns = await this.repo.listOrderReturnsByMerchant(merchantId);
    const drivers = await this.repo.listDriversByMerchant(merchantId);

    const distinctOrdersReaching = (status: OrderStatus) =>
      new Set(
        events
          .filter((event) => event.toStatus === status && onDate(event.at))
          .map((event) => event.orderId),
      );
    const deliveredIds = distinctOrdersReaching("delivered");
    const delivered = deliveredIds.size;
    const failed = distinctOrdersReaching("failed").size;
    const returned = distinctOrdersReaching("returned").size;
    const cancelled = distinctOrdersReaching("cancelled").size;
    const outcomes = delivered + failed + returned;

    const codCollectedMinor = collections
      .filter((collection) => onDate(collection.at))
      .reduce((sum, collection) => sum + collection.collectedMinor, 0);
    const codHandedOverMinor = handovers
      .filter((handover) => onDate(handover.at))
      .reduce((sum, handover) => sum + handover.amountMinor, 0);
    const codOutstandingMinor =
      collections
        .filter((collection) => throughDate(collection.at))
        .reduce((sum, collection) => sum + collection.collectedMinor, 0) -
      handovers
        .filter((handover) => throughDate(handover.at))
        .reduce((sum, handover) => sum + handover.amountMinor, 0);

    const orderById = new Map(orders.map((order) => [order.id, order]));
    const driverStats: DriverDailyStats[] = drivers.map((driver) => ({
      driverId: driver.id,
      driverName: driver.name,
      deliveredCount: [...deliveredIds].filter(
        (orderId) => orderById.get(orderId)?.driverId === driver.id,
      ).length,
      collectedMinor: collections
        .filter(
          (collection) =>
            collection.driverId === driver.id && onDate(collection.at),
        )
        .reduce((sum, collection) => sum + collection.collectedMinor, 0),
    }));

    return {
      merchantId,
      date,
      ordersCreated: orders.filter((order) => onDate(order.createdAt)).length,
      delivered,
      failed,
      returned,
      cancelled,
      deliverySuccessRate: outcomes === 0 ? 0 : delivered / outcomes,
      codCollectedMinor,
      codHandedOverMinor,
      codOutstandingMinor,
      pendingReturns: returns.filter(
        (orderReturn) => orderReturn.status === "pending",
      ).length,
      drivers: driverStats,
    };
  }


  // ---- pilot metrics, export, import (phase E) -------------------------

  /**
   * Weekly pilot metrics for the 7-day UTC window starting weekStart.
   * Merchant manager or platform admin only (staff/drivers excluded:
   * this is the owner-level review number set).
   */
  async weeklyReport(
    actorId: string,
    merchantId: string,
    weekStart: string,
  ): Promise<WeeklyReport> {
    await this.requireManagerOrPlatformAdmin(actorId, merchantId);
    if (!isRealCalendarDate(weekStart)) {
      throw new ValidationError("weekStart must be a real YYYY-MM-DD date");
    }
    const startMs = Date.parse(`${weekStart}T00:00:00.000Z`);
    const endMs = startMs + 7 * 24 * 60 * 60 * 1000;
    const weekEnd = new Date(endMs - 24 * 60 * 60 * 1000)
      .toISOString()
      .slice(0, 10);
    const inWindow = (iso: string) => {
      const ms = Date.parse(iso);
      return ms >= startMs && ms < endMs;
    };
    const throughWindow = (iso: string) => Date.parse(iso) < endMs;

    const orders = await this.repo.listOrdersByMerchant(merchantId);
    const events = await this.repo.listOrderEventsByMerchant(merchantId);
    const collections =
      await this.repo.listCodCollectionsByMerchant(merchantId);
    const handovers = await this.repo.listCodHandoversByMerchant(merchantId);
    const returns = await this.repo.listOrderReturnsByMerchant(merchantId);
    const drivers = await this.repo.listDriversByMerchant(merchantId);
    const orderById = new Map(orders.map((order) => [order.id, order]));

    const outcomeIds = (status: OrderStatus) =>
      new Set(
        events
          .filter((event) => event.toStatus === status && inWindow(event.at))
          .map((event) => event.orderId),
      );
    const deliveredIds = outcomeIds("delivered");
    const failedIds = outcomeIds("failed");
    const returnedIds = outcomeIds("returned");
    const cancelledIds = outcomeIds("cancelled");
    const outcomes = deliveredIds.size + failedIds.size + returnedIds.size;

    // Delivery durations for orders delivered in the window. The
    // assigned leg starts at the last assignment before delivery
    // (reassignment restarts the leg the delivering driver owned).
    const assignedMinutes: number[] = [];
    const createdMinutes: number[] = [];
    for (const orderId of deliveredIds) {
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

    const sumMinor = <T,>(
      rows: T[],
      pick: (row: T) => number,
      when: (row: T) => boolean,
    ) => rows.filter(when).reduce((sum, row) => sum + pick(row), 0);
    const codCollectedMinor = sumMinor(
      collections,
      (c) => c.collectedMinor,
      (c) => inWindow(c.at),
    );
    const codHandedOverMinor = sumMinor(
      handovers,
      (h) => h.amountMinor,
      (h) => inWindow(h.at),
    );
    const codOutstandingMinor =
      sumMinor(collections, (c) => c.collectedMinor, (c) =>
        throughWindow(c.at),
      ) -
      sumMinor(handovers, (h) => h.amountMinor, (h) => throughWindow(h.at));

    // Failure reasons: last failed event per failed order in window.
    const reasonCounts = new Map<string, number>();
    for (const orderId of failedIds) {
      const lastFailed = events
        .filter(
          (event) =>
            event.orderId === orderId &&
            event.toStatus === "failed" &&
            inWindow(event.at),
        )
        .sort((a, b) => b.at.localeCompare(a.at))[0];
      const reason = lastFailed?.note?.trim() || "unspecified";
      reasonCounts.set(reason, (reasonCounts.get(reason) ?? 0) + 1);
    }
    const failureReasons = [...reasonCounts.entries()]
      .map(([reason, count]) => ({ reason, count }))
      .sort((a, b) => b.count - a.count || a.reason.localeCompare(b.reason));

    const countForDriver = (ids: Set<string>, driverId: string) =>
      [...ids].filter((orderId) => orderById.get(orderId)?.driverId === driverId)
        .length;
    const driverStats: DriverWeeklyStats[] = drivers.map((driver) => {
      const collected = sumMinor(
        collections,
        (c) => c.collectedMinor,
        (c) => c.driverId === driver.id && inWindow(c.at),
      );
      const handed = sumMinor(
        handovers,
        (h) => h.amountMinor,
        (h) => h.driverId === driver.id && inWindow(h.at),
      );
      const outstanding =
        sumMinor(
          collections,
          (c) => c.collectedMinor,
          (c) => c.driverId === driver.id && throughWindow(c.at),
        ) -
        sumMinor(
          handovers,
          (h) => h.amountMinor,
          (h) => h.driverId === driver.id && throughWindow(h.at),
        );
      return {
        driverId: driver.id,
        driverName: driver.name,
        delivered: countForDriver(deliveredIds, driver.id),
        failed: countForDriver(failedIds, driver.id),
        returned: countForDriver(returnedIds, driver.id),
        codCollectedMinor: collected,
        codHandedOverMinor: handed,
        codOutstandingMinor: outstanding,
      };
    });

    return {
      merchantId,
      weekStart,
      weekEnd,
      ordersCreated: orders.filter((order) => inWindow(order.createdAt))
        .length,
      delivered: deliveredIds.size,
      failed: failedIds.size,
      returned: returnedIds.size,
      cancelled: cancelledIds.size,
      deliverySuccessRate: outcomes === 0 ? 0 : deliveredIds.size / outcomes,
      medianAssignedToDeliveredMinutes: median(assignedMinutes),
      medianCreatedToDeliveredMinutes: median(createdMinutes),
      codCollectedMinor,
      codHandedOverMinor,
      codOutstandingMinor,
      pendingReturns: returns.filter(
        (orderReturn) => orderReturn.status === "pending",
      ).length,
      failureReasons,
      drivers: driverStats,
    };
  }

  /** Manager-only order export rows, oldest first, no secrets. */
  async exportOrders(
    actorId: string,
    merchantId: string,
  ): Promise<OrderExportRow[]> {
    await this.requireMerchantManager(actorId, merchantId);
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
    await this.requireMerchantManager(actorId, merchantId);
    const collections =
      await this.repo.listCodCollectionsByMerchant(merchantId);
    const handovers = await this.repo.listCodHandoversByMerchant(merchantId);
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
  async importOrders(
    actorId: string,
    merchantId: string,
    csvText: string,
  ): Promise<{ imported: number; orderIds: string[] }> {
    const actor = await this.requireMerchantManager(actorId, merchantId);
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
    if (errors.length > 0) {
      throw new OrderImportError(errors);
    }
    // Whole import must fit the plan's remaining monthly orders.
    await this.enforceOrderCreationAllowed(actor, merchantId, inputs.length);
    const orderIds: string[] = [];
    for (const input of inputs) {
      const order = await this.createOrderInternal(actor, merchantId, input);
      orderIds.push(order.id);
    }
    return { imported: orderIds.length, orderIds };
  }

  /** Merchant's own manager only (export/import). */
  private async requireMerchantManager(
    actorId: string,
    merchantId: string,
  ): Promise<User> {
    const actor = await this.requireMerchantMember(actorId, merchantId);
    if (actor.role !== "merchant_manager") {
      throw new ForbiddenError("Only a merchant manager can do this");
    }
    return actor;
  }

  /** Merchant's own manager, or the platform admin (weekly metrics). */
  private async requireManagerOrPlatformAdmin(
    actorId: string,
    merchantId: string,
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
  ): Promise<OrderReturn> {
    const orderReturn: OrderReturn = {
      id: this.idGen(),
      merchantId: order.merchantId,
      orderId: order.id,
      driverId: order.driverId,
      reportedBy,
      reason,
      conditionNote,
      status: "pending",
      createdAt: at,
      receivedBackAt: null,
      confirmedBy: null,
    };
    await this.repo.insertOrderReturn(orderReturn);
    return orderReturn;
  }

  private async recordAudit(input: {
    merchantId: string | null;
    actorId: string;
    action: AuditAction;
    orderId: string | null;
    driverId: string | null;
    amountMinor: number | null;
    note: string | null;
    at: string;
  }): Promise<void> {
    await this.repo.insertAuditEntry({ id: this.idGen(), ...input });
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
    for (const plan of plans) {
      await this.repo.insertPlan(plan);
    }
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
    await this.requireEmailAvailable(email);
    const plan = await this.defaultPlan();
    const at = this.now();
    const merchant: Merchant = {
      id: this.idGen(),
      name: merchantName,
      createdAt: at,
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
    await this.repo.insertMerchant(merchant);
    const manager: User = {
      id: this.idGen(),
      merchantId: merchant.id,
      name: managerName,
      email,
      role: "merchant_manager",
      emailVerified: false,
      createdAt: at,
    };
    await this.repo.insertUser(manager);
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
    await this.repo.insertSubscription(subscription);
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
   * serialized mutating paths and the admin sweep only.
   */
  private async refreshSubscription(
    merchantId: string,
  ): Promise<Subscription | null> {
    const stored = await this.repo.getSubscriptionByMerchant(merchantId);
    if (!stored) {
      return null;
    }
    const now = this.now();
    let subscription = { ...stored };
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

  private async usageInternal(
    merchantId: string,
    subscription: Subscription | null,
  ): Promise<UsageSummary> {
    const now = this.now();
    let periodStart: string;
    let periodEnd: string;
    if (subscription) {
      periodStart = subscription.currentPeriodStart;
      periodEnd = subscription.currentPeriodEnd;
    } else {
      const date = new Date(now);
      periodStart = new Date(
        Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), 1),
      ).toISOString();
      periodEnd = addMonths(periodStart, 1);
    }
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
      staffSeats: users.filter(
        (user) =>
          user.role === "merchant_manager" || user.role === "merchant_staff",
      ).length,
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
    await this.requireManagerOrPlatformAdmin(actorId, merchantId);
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
    return subscription;
  }

  async reactivateSubscription(
    actorId: string,
    merchantId: string,
  ): Promise<Subscription> {
    const actor = await this.requirePlatformAdmin(actorId);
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
      if (invoice.status === "paid") {
        paidInvoicesMinor += invoice.totalMinor;
      }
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

  private async createInvoiceInternal(
    subscription: Subscription,
    input: {
      periodStart: string;
      periodEnd: string;
      status: "draft" | "issued";
    },
  ): Promise<Invoice> {
    const existing = (
      await this.repo.listInvoicesByMerchant(subscription.merchantId)
    ).find(
      (invoice) =>
        invoice.periodStart === input.periodStart &&
        invoice.periodEnd === input.periodEnd &&
        invoice.status !== "void",
    );
    if (existing) {
      return existing;
    }
    const plan = await this.repo.getPlan(subscription.planId);
    if (!plan) {
      throw new NotFoundError(`Plan ${subscription.planId} not found`);
    }
    const at = this.now();
    const subtotalMinor = plan.monthlyPriceMinor;
    const vatMinor = Math.round((subtotalMinor * this.vatRateBps) / 10_000);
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
      createdAt: at,
      updatedAt: at,
    };
    await this.repo.insertInvoice(invoice);
    return invoice;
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
  }

  async issueInvoice(actorId: string, invoiceId: string): Promise<Invoice> {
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
    return updated;
  }

  /**
   * Records a manual payment (bank transfer etc.) until a payment
   * gateway is chosen. Paying the current period's invoice moves a
   * past_due subscription back to active.
   */
  async recordInvoicePayment(
    actorId: string,
    invoiceId: string,
    input: { method?: string; reference?: string | null; note?: string | null } = {},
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
    const at = this.now();
    const updated: Invoice = {
      ...invoice,
      status: "paid",
      paidAt: at,
      paymentMethod:
        optionalText(input.method, "method", LIMITS.paymentMethod) ??
        "manual_transfer",
      paymentReference: optionalText(
        input.reference,
        "reference",
        LIMITS.paymentReference,
      ),
      note:
        optionalText(input.note, "note", LIMITS.invoiceNote) ?? invoice.note,
      updatedAt: at,
    };
    await this.repo.updateInvoice(updated);
    const subscription = await this.repo.getSubscriptionByMerchant(
      invoice.merchantId,
    );
    if (
      subscription &&
      subscription.status === "past_due" &&
      invoice.periodStart === subscription.currentPeriodStart
    ) {
      await this.repo.updateSubscription({
        ...subscription,
        status: "active",
        updatedAt: at,
      });
    }
    await this.recordAudit({
      merchantId: invoice.merchantId,
      actorId: actor.id,
      action: "invoice_paid",
      orderId: null,
      driverId: null,
      amountMinor: invoice.totalMinor,
      note: `${invoice.number} via ${updated.paymentMethod}`,
      at,
    });
    return updated;
  }

  async voidInvoice(actorId: string, invoiceId: string): Promise<Invoice> {
    const actor = await this.requirePlatformAdmin(actorId);
    const invoice = await this.requireInvoice(invoiceId);
    if (invoice.status === "paid") {
      throw new ValidationError("A paid invoice cannot be voided");
    }
    if (invoice.status === "void") {
      throw new ValidationError("Invoice is already void");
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
      at,
    });
    return updated;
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
    await this.requireManagerOrPlatformAdmin(actorId, merchantId);
    return this.repo.listInvoicesByMerchant(merchantId);
  }

  async getMerchantInvoice(
    actorId: string,
    merchantId: string,
    invoiceId: string,
  ): Promise<Invoice> {
    await this.requireManagerOrPlatformAdmin(actorId, merchantId);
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

  // ---- merchant settings (Phase F) -----------------------------------

  async getMerchantSettings(
    actorId: string,
    merchantId: string,
  ): Promise<{
    merchant: Merchant;
    profile: MerchantProfile;
    notificationPreferences: MerchantNotificationPreferences;
  }> {
    const actor = await this.requireActor(actorId);
    const merchant = await this.requireMerchant(merchantId);
    if (actor.role !== "platform_admin") {
      await this.requireMerchantMember(actorId, merchantId);
      if (actor.role === "driver") {
        throw new ForbiddenError("Drivers cannot read merchant settings");
      }
    }
    return {
      merchant,
      profile: merchantProfile(merchant),
      notificationPreferences: merchantNotificationPreferences(merchant),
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
      notificationPreferences?: Partial<MerchantNotificationPreferences>;
    },
  ): Promise<Merchant> {
    await this.requireMerchantManager(actorId, merchantId);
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
    const updated: Merchant = {
      ...merchant,
      name:
        input.name === undefined
          ? merchant.name
          : requireText(input.name, "name", LIMITS.merchantName),
      profile,
      notificationPreferences: prefs,
    };
    await this.repo.updateMerchant(updated);
    return updated;
  }

  // ---- integrations: API keys, webhooks, externalRef ------------------

  /**
   * Creates a merchant API key (manager only). The plaintext secret
   * is returned exactly once; only its SHA-256 hash is stored.
   */
  async createApiKey(
    actorId: string,
    merchantId: string,
    input: { name: string; scopes: ApiKeyScope[] },
  ): Promise<{ apiKey: ApiKeyView; secret: string }> {
    const actor = await this.requireMerchantManager(actorId, merchantId);
    const name = requireText(input.name, "name", LIMITS.apiKeyName);
    const scopes = requireApiKeyScopes(input.scopes);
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
    await this.requireMerchantManager(actorId, merchantId);
    const keys = await this.repo.listApiKeysByMerchant(merchantId);
    return keys.map(apiKeyView);
  }

  /** Revokes a key immediately; revoking twice is a clear error. */
  async revokeApiKey(
    actorId: string,
    merchantId: string,
    keyId: string,
  ): Promise<ApiKeyView> {
    const actor = await this.requireMerchantManager(actorId, merchantId);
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
    if (!apiKey || !matches || apiKey.revokedAt !== null) {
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
  ): Promise<Merchant> {
    const merchant = await this.requireMerchant(merchantId);
    if (merchantStatus(merchant) === "suspended") {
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
    return this.createOrderInternal(
      { id: `api-key:${apiKey.id}` },
      apiKey.merchantId,
      input,
    );
  }

  async apiListOrders(apiKey: ApiKey): Promise<Order[]> {
    await this.requireMerchantForApiKey(apiKey.merchantId);
    return this.repo.listOrdersByMerchant(apiKey.merchantId);
  }

  async apiGetOrder(apiKey: ApiKey, orderId: string): Promise<Order> {
    await this.requireMerchantForApiKey(apiKey.merchantId);
    return this.requireOrderInMerchant(apiKey.merchantId, orderId);
  }

  async apiGetOrderByExternalRef(
    apiKey: ApiKey,
    externalRef: string,
  ): Promise<Order> {
    await this.requireMerchantForApiKey(apiKey.merchantId);
    return this.requireOrderByExternalRef(apiKey.merchantId, externalRef);
  }

  async apiDailyReport(apiKey: ApiKey, date: string): Promise<DailyReport> {
    await this.requireMerchantForApiKey(apiKey.merchantId);
    return this.dailyReportInternal(apiKey.merchantId, date);
  }

  /** Dashboard lookup by the merchant's own store reference. */
  async getOrderByExternalRef(
    actorId: string,
    merchantId: string,
    externalRef: string,
  ): Promise<Order> {
    const actor = await this.requireMerchantMember(actorId, merchantId);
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
    await this.requireMerchantManager(actorId, merchantId);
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
    await this.requireMerchantManager(actorId, merchantId);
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

  /** Fans an event out to the merchant's enabled, subscribed endpoints. */
  private async enqueueWebhookEvent(
    merchantId: string,
    event: WebhookEventType,
    data: Record<string, unknown>,
    at: string,
  ): Promise<void> {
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
        payload: { event, createdAt: at, merchantId, data },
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
    const pending = await this.repo.listPendingWebhookDeliveries(limit);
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

  // ---- guards ----------------------------------------------------------

  private async requireActor(actorId: string): Promise<User> {
    const actor = await this.repo.getUser(actorId);
    if (!actor) {
      throw new NotFoundError(`User ${actorId} not found`);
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

  /** Actor must belong to the merchant; platform admins are excluded. */
  private async requireMerchantMember(
    actorId: string,
    merchantId: string,
  ): Promise<User> {
    const merchant = await this.requireMerchant(merchantId);
    const actor = await this.requireActor(actorId);
    if (actor.merchantId !== merchantId) {
      throw new TenantIsolationError(
        "Actor does not belong to this merchant",
      );
    }
    // Suspended merchant (Phase F): members are locked out of every
    // merchant operation; data is preserved and the platform admin
    // keeps full access through the admin methods.
    if (merchantStatus(merchant) === "suspended") {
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
    if (merchantStatus(merchant) === "suspended") {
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
  ): Promise<void> {
    await this.repo.insertOrderEvent({
      id: this.idGen(),
      merchantId: order.merchantId,
      orderId: order.id,
      fromStatus: from,
      toStatus: to,
      actorId,
      note,
      at,
    });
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

/** Optional coordinates: absent/null is fine; present must be a valid point. */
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

function hashConfirmationCode(code: string): string {
  return createHash("sha256").update(code).digest("hex");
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
