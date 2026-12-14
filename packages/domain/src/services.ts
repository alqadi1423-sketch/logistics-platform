import {
  createHash,
  randomBytes,
  randomInt,
  timingSafeEqual,
} from "node:crypto";
import type {
  AuditAction,
  AuditEntry,
  CodCollection,
  CodHandover,
  Driver,
  DriverLocation,
  Merchant,
  Notification,
  Order,
  OrderReturn,
  OrderItem,
  OrderStatusEvent,
  ProofOfDelivery,
  Role,
  User,
} from "./entities.ts";
import {
  ForbiddenError,
  NotFoundError,
  TenantIsolationError,
  ValidationError,
} from "./errors.ts";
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

export interface DispatchResult {
  attempted: number;
  sent: number;
  failed: number;
  /** Still pending after this run, awaiting a later retry. */
  retrying: number;
}

export interface CreateOrderInput {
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
    await this.requireMerchantManagerOrAdmin(actorId, merchantId);
    if (!ROLES.includes(input.role)) {
      throw new ValidationError(`Unknown role: ${String(input.role)}`);
    }
    if (input.role === "platform_admin" || input.role === "driver") {
      throw new ValidationError(
        `Role ${input.role} cannot be created here; use createDriver for drivers`,
      );
    }
    await this.requireEmailAvailable(input.email);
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
    await this.requireMerchantManagerOrAdmin(actorId, merchantId);
    await this.requireEmailAvailable(input.email);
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
    const pickupLocation = optionalGeoPoint(
      input.pickupLocation,
      "pickupLocation",
    );
    const dropoffLocation = optionalGeoPoint(
      input.dropoffLocation,
      "dropoffLocation",
    );
    const at = this.now();
    const confirmationCode = this.confirmationCodeGen();
    const order: Order = {
      id: this.idGen(),
      merchantId,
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
      pickupLocation,
      dropoffLocation,
      items,
      weightGrams: input.weightGrams ?? null,
      codAmountMinor,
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
    merchantId: string;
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
    await this.requireMerchant(merchantId);
    const actor = await this.requireActor(actorId);
    if (actor.merchantId !== merchantId) {
      throw new TenantIsolationError(
        "Actor does not belong to this merchant",
      );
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
    await this.enqueueNotification(order, "customer", `order_${to}`, {
      orderId: order.id,
      status: to,
      ...extraCustomerPayload,
    }, at);
    if (
      to === "delivered" ||
      to === "failed" ||
      to === "returned" ||
      to === "cancelled"
    ) {
      await this.enqueueNotification(order, "merchant", `order_${to}`, {
        orderId: order.id,
        status: to,
      }, at);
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

function hashesEqual(a: string, b: string): boolean {
  const bufA = Buffer.from(a);
  const bufB = Buffer.from(b);
  return bufA.length === bufB.length && timingSafeEqual(bufA, bufB);
}

function hashConfirmationCode(code: string): string {
  return createHash("sha256").update(code).digest("hex");
}
