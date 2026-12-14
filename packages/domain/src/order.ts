import { ValidationError } from "./errors.ts";

export type OrderStatus =
  | "new"
  | "assigned"
  | "picked_up"
  | "in_transit"
  | "delivered"
  | "failed"
  | "returned"
  | "cancelled";

const TRANSITIONS: Record<OrderStatus, readonly OrderStatus[]> = {
  new: ["assigned", "cancelled"],
  assigned: ["picked_up", "new", "cancelled"],
  picked_up: ["in_transit", "returned"],
  in_transit: ["delivered", "failed", "returned"],
  // failed -> cancelled exists for the manager decision after the
  // delivery-attempt cap is exhausted (G-10); the service layer
  // rejects it before the cap, so the table alone is not the rule.
  failed: ["in_transit", "returned", "cancelled"],
  delivered: [],
  returned: [],
  cancelled: [],
};

export function canTransition(from: OrderStatus, to: OrderStatus): boolean {
  return TRANSITIONS[from].includes(to);
}

export function assertTransition(from: OrderStatus, to: OrderStatus): void {
  if (!canTransition(from, to)) {
    // ValidationError (not a plain Error) so the API maps an
    // impossible transition to 400, never 500 — e.g. an offline
    // replay that arrives after the order already moved on.
    throw new ValidationError(`Invalid order transition: ${from} -> ${to}`);
  }
}

export function isTerminal(status: OrderStatus): boolean {
  return TRANSITIONS[status].length === 0;
}
