import type { OrderStatus } from "./order.ts";

export type Role =
  | "platform_admin"
  | "merchant_manager"
  | "merchant_staff"
  | "driver";

/** A tenant. Every operational record belongs to exactly one merchant. */
export interface Merchant {
  id: string;
  name: string;
  createdAt: string;
}

export interface User {
  id: string;
  /** Null only for platform_admin, who belongs to no merchant. */
  merchantId: string | null;
  name: string;
  email: string;
  role: Role;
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
  items: OrderItem[];
  weightGrams: number | null;
  /** Cash to collect on delivery, integer minor units (halalas). */
  codAmountMinor: number;
  status: OrderStatus;
  driverId: string | null;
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
