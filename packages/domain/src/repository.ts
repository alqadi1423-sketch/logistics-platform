import type {
  Driver,
  Merchant,
  Order,
  OrderStatusEvent,
  Role,
  User,
} from "./entities.ts";

/**
 * Persistence boundary for the domain core. All methods are async so a
 * PostgreSQL implementation can replace the in-memory one without
 * changing service code. Tenant scoping is enforced by the service
 * layer; list methods are merchant-scoped by construction.
 */
export interface Repository {
  insertMerchant(merchant: Merchant): Promise<void>;
  getMerchant(id: string): Promise<Merchant | null>;

  insertUser(user: User): Promise<void>;
  getUser(id: string): Promise<User | null>;
  listUsersByMerchant(merchantId: string): Promise<User[]>;
  countUsersByRole(role: Role): Promise<number>;

  insertDriver(driver: Driver): Promise<void>;
  getDriver(id: string): Promise<Driver | null>;
  getDriverByUserId(userId: string): Promise<Driver | null>;
  listDriversByMerchant(merchantId: string): Promise<Driver[]>;

  insertOrder(order: Order): Promise<void>;
  getOrder(id: string): Promise<Order | null>;
  updateOrder(order: Order): Promise<void>;
  listOrdersByMerchant(merchantId: string): Promise<Order[]>;

  insertOrderEvent(event: OrderStatusEvent): Promise<void>;
  listOrderEvents(merchantId: string, orderId: string): Promise<OrderStatusEvent[]>;
}

function clone<T>(value: T): T {
  return structuredClone(value);
}

export class InMemoryRepository implements Repository {
  merchants: Map<string, Merchant>;
  users: Map<string, User>;
  drivers: Map<string, Driver>;
  orders: Map<string, Order>;
  orderEvents: OrderStatusEvent[];

  constructor() {
    this.merchants = new Map();
    this.users = new Map();
    this.drivers = new Map();
    this.orders = new Map();
    this.orderEvents = [];
  }

  async insertMerchant(merchant: Merchant): Promise<void> {
    this.merchants.set(merchant.id, clone(merchant));
  }

  async getMerchant(id: string): Promise<Merchant | null> {
    const merchant = this.merchants.get(id);
    return merchant ? clone(merchant) : null;
  }

  async insertUser(user: User): Promise<void> {
    this.users.set(user.id, clone(user));
  }

  async getUser(id: string): Promise<User | null> {
    const user = this.users.get(id);
    return user ? clone(user) : null;
  }

  async listUsersByMerchant(merchantId: string): Promise<User[]> {
    return [...this.users.values()]
      .filter((user) => user.merchantId === merchantId)
      .map(clone);
  }

  async countUsersByRole(role: Role): Promise<number> {
    return [...this.users.values()].filter((user) => user.role === role)
      .length;
  }

  async insertDriver(driver: Driver): Promise<void> {
    this.drivers.set(driver.id, clone(driver));
  }

  async getDriver(id: string): Promise<Driver | null> {
    const driver = this.drivers.get(id);
    return driver ? clone(driver) : null;
  }

  async getDriverByUserId(userId: string): Promise<Driver | null> {
    const driver = [...this.drivers.values()].find(
      (candidate) => candidate.userId === userId,
    );
    return driver ? clone(driver) : null;
  }

  async listDriversByMerchant(merchantId: string): Promise<Driver[]> {
    return [...this.drivers.values()]
      .filter((driver) => driver.merchantId === merchantId)
      .map(clone);
  }

  async insertOrder(order: Order): Promise<void> {
    this.orders.set(order.id, clone(order));
  }

  async getOrder(id: string): Promise<Order | null> {
    const order = this.orders.get(id);
    return order ? clone(order) : null;
  }

  async updateOrder(order: Order): Promise<void> {
    this.orders.set(order.id, clone(order));
  }

  async listOrdersByMerchant(merchantId: string): Promise<Order[]> {
    return [...this.orders.values()]
      .filter((order) => order.merchantId === merchantId)
      .map(clone);
  }

  async insertOrderEvent(event: OrderStatusEvent): Promise<void> {
    this.orderEvents.push(clone(event));
  }

  async listOrderEvents(
    merchantId: string,
    orderId: string,
  ): Promise<OrderStatusEvent[]> {
    return this.orderEvents
      .filter(
        (event) => event.merchantId === merchantId && event.orderId === orderId,
      )
      .map(clone);
  }
}
