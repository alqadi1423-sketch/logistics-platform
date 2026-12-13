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
  failed: ["in_transit", "returned"],
  delivered: [],
  returned: [],
  cancelled: [],
};

export function canTransition(from: OrderStatus, to: OrderStatus): boolean {
  return TRANSITIONS[from].includes(to);
}

export function assertTransition(from: OrderStatus, to: OrderStatus): void {
  if (!canTransition(from, to)) {
    throw new Error(`Invalid order transition: ${from} -> ${to}`);
  }
}

export function isTerminal(status: OrderStatus): boolean {
  return TRANSITIONS[status].length === 0;
}
