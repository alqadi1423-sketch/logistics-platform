import type {
  Driver,
  Merchant,
  Order,
  OrderItem,
  OrderStatusEvent,
  Role,
  User,
} from "./entities.ts";
import {
  ForbiddenError,
  NotFoundError,
  TenantIsolationError,
  ValidationError,
} from "./errors.ts";
import { assertTransition, type OrderStatus } from "./order.ts";
import type { Repository } from "./repository.ts";

export interface ServiceOptions {
  idGen?: () => string;
  now?: () => string;
}

export interface CreateOrderInput {
  customerName: string;
  customerPhone: string;
  pickupAddress: string;
  dropoffAddress: string;
  items: OrderItem[];
  weightGrams?: number | null;
  codAmountMinor?: number;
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

  constructor(repo: Repository, options: ServiceOptions = {}) {
    this.repo = repo;
    this.idGen = options.idGen ?? (() => crypto.randomUUID());
    this.now = options.now ?? (() => new Date().toISOString());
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
    const user: User = {
      id: this.idGen(),
      merchantId: null,
      name: requireText(input.name, "name"),
      email: requireEmail(input.email),
      role: "platform_admin",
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
      name: requireText(input.name, "name"),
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
    if (input.role === "platform_admin" || input.role === "driver") {
      throw new ValidationError(
        `Role ${input.role} cannot be created here; use createDriver for drivers`,
      );
    }
    const user: User = {
      id: this.idGen(),
      merchantId,
      name: requireText(input.name, "name"),
      email: requireEmail(input.email),
      role: input.role,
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
    const user: User = {
      id: this.idGen(),
      merchantId,
      name: requireText(input.name, "name"),
      email: requireEmail(input.email),
      role: "driver",
      createdAt: this.now(),
    };
    await this.repo.insertUser(user);
    const driver: Driver = {
      id: this.idGen(),
      merchantId,
      userId: user.id,
      name: user.name,
      phone: requireText(input.phone, "phone"),
      vehicle: input.vehicle ?? null,
      active: true,
      createdAt: this.now(),
    };
    await this.repo.insertDriver(driver);
    return driver;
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
    if (!Number.isInteger(codAmountMinor) || codAmountMinor < 0) {
      throw new ValidationError(
        "codAmountMinor must be a non-negative integer (minor units)",
      );
    }
    if (
      input.weightGrams != null &&
      (!Number.isInteger(input.weightGrams) || input.weightGrams <= 0)
    ) {
      throw new ValidationError("weightGrams must be a positive integer");
    }
    if (!Array.isArray(input.items) || input.items.length === 0) {
      throw new ValidationError("Order must contain at least one item");
    }
    for (const item of input.items) {
      requireText(item.description, "item description");
      if (!Number.isInteger(item.quantity) || item.quantity <= 0) {
        throw new ValidationError("Item quantity must be a positive integer");
      }
    }
    const at = this.now();
    const order: Order = {
      id: this.idGen(),
      merchantId,
      customerName: requireText(input.customerName, "customerName"),
      customerPhone: requireText(input.customerPhone, "customerPhone"),
      pickupAddress: requireText(input.pickupAddress, "pickupAddress"),
      dropoffAddress: requireText(input.dropoffAddress, "dropoffAddress"),
      items: input.items.map((item) => ({ ...item })),
      weightGrams: input.weightGrams ?? null,
      codAmountMinor,
      status: "new",
      driverId: null,
      createdBy: actor.id,
      createdAt: at,
      updatedAt: at,
    };
    await this.repo.insertOrder(order);
    await this.recordEvent(order, null, "new", actor.id, null, at);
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
    const actor = await this.requireMerchantMember(actorId, merchantId);
    const order = await this.requireOrderInMerchant(merchantId, orderId);
    if (to === "assigned" || to === "new") {
      throw new ValidationError(
        "Use assignOrder/unassignOrder to change assignment",
      );
    }
    assertTransition(order.status, to);
    await this.requireStatusActor(actor, order, to);
    const from = order.status;
    order.status = to;
    order.updatedAt = this.now();
    await this.repo.updateOrder(order);
    await this.recordEvent(order, from, to, actor.id, note ?? null, order.updatedAt);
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

  private async recordEvent(
    order: Order,
    from: OrderStatus | null,
    to: OrderStatus,
    actorId: string,
    note: string | null,
    at: string,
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
  }
}

function requireText(value: string, field: string): string {
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new ValidationError(`${field} is required`);
  }
  return value.trim();
}

function requireEmail(value: string): string {
  const email = requireText(value, "email");
  if (!email.includes("@")) {
    throw new ValidationError("email must contain @");
  }
  return email;
}
