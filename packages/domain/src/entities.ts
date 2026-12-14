import type { GeoPoint } from "./geo.ts";
import type { OrderStatus } from "./order.ts";

export type { GeoPoint };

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
  | "return_confirmed";

/** Append-only audit entry for money movements and return confirmations. */
export interface AuditEntry {
  id: string;
  merchantId: string;
  actorId: string;
  action: AuditAction;
  orderId: string | null;
  driverId: string | null;
  amountMinor: number | null;
  note: string | null;
  at: string;
}
