/**
 * Operations intelligence (Wave 4): pure, read-only computations.
 * Nothing here mutates an order, assigns a driver, or moves money;
 * the service layer gathers tenant-scoped records and these helpers
 * sequence, flag, reconcile, and journal them deterministically.
 * Money is integer minor units everywhere; distances are integer
 * meters (haversine straight-line estimate, not road distance).
 */

import { ValidationError } from "./errors.ts";
import { haversineMeters, type GeoPoint } from "./geo.ts";

// ---- route sequencing: nearest neighbor + 2-opt ----------------------

export interface RouteStopInput {
  orderId: string;
  orderNumber: number | null;
  location: GeoPoint;
}

export interface SequencedStop extends RouteStopInput {
  sequence: number;
  legDistanceMeters: number;
  cumulativeDistanceMeters: number;
}

export interface RouteSequence {
  stops: SequencedStop[];
  totalDistanceMeters: number;
  /** Total before 2-opt, so the improvement is explicit. */
  nearestNeighborDistanceMeters: number;
  improvementMeters: number;
}

function stopKey(stop: RouteStopInput): [number, string] {
  return [stop.orderNumber ?? Number.MAX_SAFE_INTEGER, stop.orderId];
}

function compareStops(a: RouteStopInput, b: RouteStopInput): number {
  const [an, ai] = stopKey(a);
  const [bn, bi] = stopKey(b);
  return an !== bn ? an - bn : ai < bi ? -1 : ai > bi ? 1 : 0;
}

/** Open-path length: optional start leg + legs between stops. */
function pathDistance(
  stops: readonly RouteStopInput[],
  start: GeoPoint | null,
): number {
  let total = 0;
  let previous: GeoPoint | null = start;
  for (const stop of stops) {
    if (previous) total += haversineMeters(previous, stop.location);
    previous = stop.location;
  }
  return total;
}

/**
 * Nearest-neighbor construction then 2-opt improvement on the open
 * path (no return to start). Deterministic: distance ties break by
 * (orderNumber, orderId), 2-opt scans in index order and accepts
 * only strict improvements, so equal inputs give equal outputs and
 * the result is never worse than nearest neighbor alone.
 */
export function sequenceRoute(
  inputs: readonly RouteStopInput[],
  start: GeoPoint | null,
): RouteSequence {
  const remaining = [...inputs].sort(compareStops);
  const route: RouteStopInput[] = [];
  let current: GeoPoint | null = start;
  while (remaining.length > 0) {
    let bestIndex = 0;
    let bestDistance = Number.POSITIVE_INFINITY;
    for (let i = 0; i < remaining.length; i += 1) {
      const distance = current
        ? haversineMeters(current, remaining[i].location)
        : 0;
      // remaining is pre-sorted, so a strict "<" keeps the
      // (orderNumber, orderId) tie-break.
      if (distance < bestDistance) {
        bestDistance = distance;
        bestIndex = i;
      }
    }
    const [next] = remaining.splice(bestIndex, 1);
    route.push(next);
    current = next.location;
  }
  const nearestNeighborDistanceMeters = pathDistance(route, start);

  // 2-opt: reverse any segment that strictly shortens the path.
  // Bounded passes keep worst-case work predictable for large sets.
  let improved = true;
  let passes = 0;
  while (improved && passes < 100) {
    improved = false;
    passes += 1;
    for (let i = 0; i < route.length - 1; i += 1) {
      for (let j = i + 1; j < route.length; j += 1) {
        const candidate = [
          ...route.slice(0, i),
          ...route.slice(i, j + 1).reverse(),
          ...route.slice(j + 1),
        ];
        if (pathDistance(candidate, start) < pathDistance(route, start)) {
          route.splice(0, route.length, ...candidate);
          improved = true;
        }
      }
    }
  }

  const totalDistanceMeters = pathDistance(route, start);
  let cumulative = 0;
  let previous: GeoPoint | null = start;
  const stops = route.map((stop, index) => {
    const leg = previous ? haversineMeters(previous, stop.location) : 0;
    cumulative += leg;
    previous = stop.location;
    return {
      ...stop,
      sequence: index + 1,
      legDistanceMeters: leg,
      cumulativeDistanceMeters: cumulative,
    };
  });
  return {
    stops,
    totalDistanceMeters,
    nearestNeighborDistanceMeters,
    improvementMeters:
      nearestNeighborDistanceMeters - totalDistanceMeters,
  };
}

// ---- cash anomaly thresholds (proposal defaults) ---------------------

/**
 * Proposal thresholds for cash-anomaly flags. These are starting
 * points for owner review, not approved policy: a flag is a prompt
 * to look, never an accusation or an automatic sanction.
 */
export const CASH_ANOMALY_DEFAULTS = {
  /** Collections needed before rate flags apply (small-sample guard). */
  minCollections: 5,
  /** Partial collections / collections at or above this flag. */
  partialRateThreshold: 0.3,
  /** Discrepancy-shortage adjustments at or above this flag. */
  shortageCountThreshold: 2,
  /** Total shortage magnitude (minor units) at or above this flags. */
  shortageMinorThreshold: 5_000,
  /** Cumulative driver cash outstanding (minor) above this flags. */
  outstandingMinorThreshold: 20_000,
} as const;

export interface CashAnomalyThresholds {
  minCollections: number;
  partialRateThreshold: number;
  shortageCountThreshold: number;
  shortageMinorThreshold: number;
  outstandingMinorThreshold: number;
}

export function resolveCashAnomalyThresholds(
  input: Partial<CashAnomalyThresholds> = {},
): CashAnomalyThresholds {
  const resolved: CashAnomalyThresholds = {
    ...CASH_ANOMALY_DEFAULTS,
    ...Object.fromEntries(
      Object.entries(input).filter(([, value]) => value !== undefined),
    ),
  } as CashAnomalyThresholds;
  const integer = (field: keyof CashAnomalyThresholds, max: number) => {
    const value = resolved[field];
    if (!Number.isInteger(value) || value < 0 || value > max) {
      throw new ValidationError(
        `${field} must be an integer between 0 and ${max}`,
      );
    }
  };
  integer("minCollections", 100_000);
  integer("shortageCountThreshold", 100_000);
  integer("shortageMinorThreshold", 100_000_000);
  integer("outstandingMinorThreshold", 100_000_000);
  if (
    typeof resolved.partialRateThreshold !== "number" ||
    !Number.isFinite(resolved.partialRateThreshold) ||
    resolved.partialRateThreshold < 0 ||
    resolved.partialRateThreshold > 1
  ) {
    throw new ValidationError(
      "partialRateThreshold must be a number between 0 and 1",
    );
  }
  return resolved;
}

// ---- accounting journal ----------------------------------------------

/**
 * Proposal chart of accounts for the journal export. Codes/names are
 * a starting mapping for the merchant's accountant to approve or
 * remap; amounts and balance do not depend on the labels.
 */
export const JOURNAL_ACCOUNTS = {
  merchantCash: { code: "1010", name: "Merchant cash" },
  driverCash: { code: "1100", name: "Cash held by drivers" },
  customerReceivable: { code: "1200", name: "Customer COD receivable" },
  deliveryFeeReceivable: {
    code: "1210",
    name: "Delivery fee receivable",
  },
  merchantCodPayable: { code: "2100", name: "COD payable to merchant" },
  driverPayPayable: { code: "2110", name: "Driver pay payable" },
  deliveryFeeRevenue: { code: "4100", name: "Delivery fee revenue" },
  driverPayExpense: { code: "5100", name: "Driver pay expense" },
  badDebtExpense: { code: "5200", name: "Customer debt write-off" },
  cashAdjustmentClearing: {
    code: "5900",
    name: "Cash discrepancy clearing",
  },
} as const;

export type JournalAccountKey = keyof typeof JOURNAL_ACCOUNTS;

export interface JournalLineInput {
  account: JournalAccountKey;
  debitMinor: number;
  creditMinor: number;
  driverId?: string | null;
  orderId?: string | null;
}

export interface JournalEntryInput {
  at: string;
  sourceType: string;
  sourceId: string;
  memo: string;
  lines: JournalLineInput[];
}

export interface JournalLine extends JournalLineInput {
  accountCode: string;
  accountName: string;
  driverId: string | null;
  orderId: string | null;
}

export interface JournalEntry {
  entryId: string;
  at: string;
  sourceType: string;
  sourceId: string;
  memo: string;
  lines: JournalLine[];
  debitMinor: number;
  creditMinor: number;
}

/**
 * Numbers entries deterministically (at, sourceType, sourceId) and
 * proves every entry balances. An unbalanced input entry is a bug
 * or corrupt source data and is refused, never silently exported.
 */
export function buildJournal(
  inputs: readonly JournalEntryInput[],
): JournalEntry[] {
  const sorted = [...inputs].sort(
    (a, b) =>
      a.at.localeCompare(b.at) ||
      a.sourceType.localeCompare(b.sourceType) ||
      a.sourceId.localeCompare(b.sourceId),
  );
  return sorted.map((input, index) => {
    const lines: JournalLine[] = input.lines.map((line) => {
      if (
        !Number.isInteger(line.debitMinor) ||
        !Number.isInteger(line.creditMinor) ||
        line.debitMinor < 0 ||
        line.creditMinor < 0 ||
        (line.debitMinor === 0) === (line.creditMinor === 0)
      ) {
        throw new ValidationError(
          `Journal line for ${input.sourceType}/${input.sourceId} must ` +
            "carry exactly one positive integer side",
        );
      }
      const account = JOURNAL_ACCOUNTS[line.account];
      return {
        ...line,
        accountCode: account.code,
        accountName: account.name,
        driverId: line.driverId ?? null,
        orderId: line.orderId ?? null,
      };
    });
    const debitMinor = lines.reduce((sum, line) => sum + line.debitMinor, 0);
    const creditMinor = lines.reduce(
      (sum, line) => sum + line.creditMinor,
      0,
    );
    if (debitMinor !== creditMinor || debitMinor === 0) {
      throw new ValidationError(
        `Journal entry for ${input.sourceType}/${input.sourceId} does ` +
          `not balance (debit ${debitMinor} != credit ${creditMinor})`,
      );
    }
    return {
      entryId: `JE-${String(index + 1).padStart(4, "0")}`,
      at: input.at,
      sourceType: input.sourceType,
      sourceId: input.sourceId,
      memo: input.memo,
      lines,
      debitMinor,
      creditMinor,
    };
  });
}
