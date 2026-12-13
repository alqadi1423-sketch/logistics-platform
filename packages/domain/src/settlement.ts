/**
 * Cash-on-delivery settlement.
 * All amounts are integer minor units (e.g. halalas) to avoid float errors.
 */
export interface CodMovement {
  orderId: string;
  collectedMinor: number;
  handedOverMinor: number;
}

export interface SettlementSummary {
  totalCollectedMinor: number;
  totalHandedOverMinor: number;
  outstandingMinor: number;
  ordersWithOutstanding: string[];
}

export function summarizeSettlement(
  movements: readonly CodMovement[],
): SettlementSummary {
  let totalCollectedMinor = 0;
  let totalHandedOverMinor = 0;
  const ordersWithOutstanding: string[] = [];

  for (const movement of movements) {
    if (
      !Number.isInteger(movement.collectedMinor) ||
      !Number.isInteger(movement.handedOverMinor) ||
      movement.collectedMinor < 0 ||
      movement.handedOverMinor < 0
    ) {
      throw new Error(
        `Invalid COD amounts for order ${movement.orderId}: amounts must be non-negative integers`,
      );
    }
    if (movement.handedOverMinor > movement.collectedMinor) {
      throw new Error(
        `Handed over more than collected for order ${movement.orderId}`,
      );
    }
    totalCollectedMinor += movement.collectedMinor;
    totalHandedOverMinor += movement.handedOverMinor;
    if (movement.collectedMinor > movement.handedOverMinor) {
      ordersWithOutstanding.push(movement.orderId);
    }
  }

  return {
    totalCollectedMinor,
    totalHandedOverMinor,
    outstandingMinor: totalCollectedMinor - totalHandedOverMinor,
    ordersWithOutstanding,
  };
}

/**
 * Allocates a driver's total handed-over cash across their collections,
 * oldest first, producing per-order movements for summarizeSettlement.
 * Handovers are recorded per driver, not per order, so this FIFO
 * allocation is what makes ordersWithOutstanding meaningful.
 */
export function allocateHandovers(
  collections: readonly { orderId: string; collectedMinor: number }[],
  totalHandedOverMinor: number,
): CodMovement[] {
  if (!Number.isInteger(totalHandedOverMinor) || totalHandedOverMinor < 0) {
    throw new Error("totalHandedOverMinor must be a non-negative integer");
  }
  let remaining = totalHandedOverMinor;
  return collections.map((collection) => {
    const handedOverMinor = Math.min(remaining, collection.collectedMinor);
    remaining -= handedOverMinor;
    return {
      orderId: collection.orderId,
      collectedMinor: collection.collectedMinor,
      handedOverMinor,
    };
  });
}
