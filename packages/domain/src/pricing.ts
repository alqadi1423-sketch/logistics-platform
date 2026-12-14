import { ValidationError } from "./errors.ts";

/**
 * Pure pricing math (Wave 3): delivery-fee quotes and driver pay.
 *
 * All money is integer minor units (halalas). No floats anywhere:
 * multiplications that could overflow float precision (COD commission,
 * per-started-kg weight charge) are computed with BigInt and converted
 * back only after a safe-integer check, so every returned amount is an
 * exact integer.
 *
 * Policy money fields are capped at {@link PRICING_MAX_MINOR}. Runtime
 * amounts (COD total, collected cash, weight) are only required to be
 * non-negative safe integers; a computed component/total that would
 * exceed Number.MAX_SAFE_INTEGER is rejected instead of being rounded.
 */

/** Cap for every money field inside a pricing policy, in minor units. */
export const PRICING_MAX_MINOR = 100_000_000;

/** Maximum length of a zone id. */
export const PRICING_MAX_ZONE_ID_LENGTH = 128;

export interface DeliveryFeePolicy {
  /** Base delivery fee charged to the customer, minor units. */
  baseFeeMinor: number;
  /** Per-zone base fee replacing `baseFeeMinor` (weight charge still added). */
  zoneFeeOverrides: Record<string, number>;
  /** Charge per started kilogram, minor units. */
  perStartedKgMinor: number;
  /**
   * When the order COD amount is >= this threshold the delivery fee is 0.
   * `null` disables the free-delivery rule.
   */
  freeAboveCodMinor: number | null;
  /**
   * Wave 7 volumetric weight (proposal, default OFF): when true,
   * the weight charge uses max(actual, volumetric) where
   * volumetric grams = ceil(L*W*H cm3 * 1000 / divisor).
   * Absent on pre-Wave-7 policies = false.
   */
  useVolumetricWeight?: boolean;
  /** cm3 per kg divisor; absent/null = proposal default 5000. */
  volumetricDivisorCm3PerKg?: number | null;
}

/** Proposal-default volumetric divisor (cm3/kg); owner decision. */
export const DEFAULT_VOLUMETRIC_DIVISOR_CM3_PER_KG = 5000;

/**
 * Volumetric weight in grams from dimensions in cm, exact integer
 * math: ceil(L*W*H*1000 / divisor). Dimensions are whole cm
 * (validated by callers). Null when any dimension is missing.
 */
export function volumetricWeightGrams(
  dimensions: {
    lengthCm: number | null;
    widthCm: number | null;
    heightCm: number | null;
  } | null | undefined,
  divisorCm3PerKg: number = DEFAULT_VOLUMETRIC_DIVISOR_CM3_PER_KG,
): number | null {
  if (!dimensions) return null;
  const { lengthCm, widthCm, heightCm } = dimensions;
  if (lengthCm === null || widthCm === null || heightCm === null) {
    return null;
  }
  if (
    ![lengthCm, widthCm, heightCm].every(
      (v) => Number.isSafeInteger(v) && v > 0,
    ) ||
    !Number.isSafeInteger(divisorCm3PerKg) ||
    divisorCm3PerKg <= 0
  ) {
    throw new ValidationError(
      "dimensions and volumetric divisor must be positive integers",
    );
  }
  const numerator =
    BigInt(lengthCm) * BigInt(widthCm) * BigInt(heightCm) * 1000n;
  const divisor = BigInt(divisorCm3PerKg);
  const grams = (numerator + divisor - 1n) / divisor;
  if (grams > BigInt(Number.MAX_SAFE_INTEGER)) {
    throw new ValidationError("volumetric weight exceeds the maximum exact amount");
  }
  return Number(grams);
}

export interface DriverPayPolicy {
  /** Flat pay per completed delivery, minor units. */
  perDeliveryMinor: number;
  /** Per-zone flat pay replacing `perDeliveryMinor`. */
  zonePayOverrides: Record<string, number>;
  /** Commission on collected COD, basis points (0..10000 = 0%..100%). */
  codCommissionBps: number;
  /** Pay for a failed delivery attempt, minor units. */
  failedAttemptMinor: number;
  /** Pay for returning an order to the merchant, minor units. */
  returnMinor: number;
}

export interface DeliveryFeeQuoteInput {
  /** Zone the delivery goes to; `null` means no zone (base fee applies). */
  zoneId: string | null;
  /** Parcel weight in grams; `null` means unknown (no weight charge). */
  weightGrams: number | null;
  /** Order COD amount, minor units; compared against the free threshold. */
  codAmountMinor: number;
  /** Parcel dimensions in whole cm (Wave 7); null = unknown. */
  dimensions?: {
    lengthCm: number | null;
    widthCm: number | null;
    heightCm: number | null;
  } | null;
}

export interface DeliveryFeeQuote {
  /** Total fee to charge (0 when the free-delivery rule applies). */
  amountMinor: number;
  /** Base component actually used (zone override when applied). */
  baseMinor: number;
  /** Weight component: ceil(weightGrams / 1000) * perStartedKgMinor. */
  weightMinor: number;
  /** True when freeAboveCodMinor was set and the COD reached it. */
  freeApplied: boolean;
  /** True when a zone override replaced the base fee. */
  zoneOverrideApplied: boolean;
  /** Weight the charge was computed on (Wave 7); null = unknown. */
  billableWeightGrams: number | null;
  /** Volumetric weight from dimensions; null = no dimensions. */
  volumetricWeightGrams: number | null;
  /** True when volumetric exceeded actual and policy enabled it. */
  volumetricApplied: boolean;
}

export interface DriverDeliveryPayInput {
  /** Zone the delivery went to; `null` means no zone (flat pay applies). */
  zoneId: string | null;
  /** Cash actually collected from the customer, minor units. */
  collectedMinor: number;
}

export interface DriverDeliveryPay {
  /** Total pay: baseMinor + commissionMinor. */
  amountMinor: number;
  /** Flat component actually used (zone override when applied). */
  baseMinor: number;
  /** COD commission, round-half-up(collectedMinor * bps / 10000). */
  commissionMinor: number;
  /** True when a zone override replaced the flat per-delivery pay. */
  zoneOverrideApplied: boolean;
}

export type DriverOutcomeKind = "failed" | "returned";

/** Disabled/zero delivery-fee policy: every quote is 0. */
export const DEFAULT_DELIVERY_FEE_POLICY: DeliveryFeePolicy = Object.freeze({
  baseFeeMinor: 0,
  zoneFeeOverrides: Object.freeze({}),
  perStartedKgMinor: 0,
  freeAboveCodMinor: null,
  useVolumetricWeight: false,
  volumetricDivisorCm3PerKg: null,
});

/** Disabled/zero driver-pay policy: every payout is 0. */
export const DEFAULT_DRIVER_PAY_POLICY: DriverPayPolicy = Object.freeze({
  perDeliveryMinor: 0,
  zonePayOverrides: Object.freeze({}),
  codCommissionBps: 0,
  failedAttemptMinor: 0,
  returnMinor: 0,
});

// ---------------------------------------------------------------------------
// Validation helpers
// ---------------------------------------------------------------------------

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Non-negative safe integer, optionally capped. Rejects floats/NaN/etc. */
function requireMinor(
  field: string,
  value: unknown,
  cap: number | null = PRICING_MAX_MINOR,
): number {
  if (
    typeof value !== "number" ||
    !Number.isSafeInteger(value) ||
    value < 0 ||
    (cap !== null && value > cap)
  ) {
    throw new ValidationError(
      cap === null
        ? `${field} must be a non-negative integer`
        : `${field} must be an integer between 0 and ${cap}`,
    );
  }
  return value;
}

function requireZoneId(field: string, value: unknown): string {
  if (
    typeof value !== "string" ||
    value.trim().length === 0 ||
    value.length > PRICING_MAX_ZONE_ID_LENGTH
  ) {
    throw new ValidationError(
      `${field} must be a non-empty string of at most ${PRICING_MAX_ZONE_ID_LENGTH} characters`,
    );
  }
  return value;
}

/** Optional zone id from a quote/pay input: null/undefined means "no zone". */
function optionalZoneId(field: string, value: unknown): string | null {
  if (value === null || value === undefined) return null;
  return requireZoneId(field, value);
}

function validateOverrides(
  field: string,
  value: unknown,
): Record<string, number> {
  if (!isRecord(value)) {
    throw new ValidationError(`${field} must be an object`);
  }
  const overrides: Record<string, number> = {};
  for (const [zoneId, amount] of Object.entries(value)) {
    requireZoneId(`${field} zone id`, zoneId);
    // defineProperty so a "__proto__" zone id becomes a plain own
    // property instead of mutating the object's prototype.
    Object.defineProperty(overrides, zoneId, {
      value: requireMinor(`${field}[${JSON.stringify(zoneId)}]`, amount),
      enumerable: true,
      writable: true,
      configurable: true,
    });
  }
  return overrides;
}

/** Exact BigInt -> number conversion; rejects results floats can't hold. */
function toSafeMinor(field: string, value: bigint): number {
  if (value > BigInt(Number.MAX_SAFE_INTEGER)) {
    throw new ValidationError(`${field} exceeds the maximum exact amount`);
  }
  return Number(value);
}

// ---------------------------------------------------------------------------
// Policy validation (returns a normalized copy; throws ValidationError)
// ---------------------------------------------------------------------------

export function validateDeliveryFeePolicy(policy: unknown): DeliveryFeePolicy {
  if (!isRecord(policy)) {
    throw new ValidationError("delivery fee policy must be an object");
  }
  const freeAboveCodMinor =
    policy.freeAboveCodMinor === null
      ? null
      : requireMinor("freeAboveCodMinor", policy.freeAboveCodMinor);
  const useVolumetricWeight = policy.useVolumetricWeight ?? false;
  if (typeof useVolumetricWeight !== "boolean") {
    throw new ValidationError("useVolumetricWeight must be a boolean");
  }
  const volumetricDivisorCm3PerKg =
    policy.volumetricDivisorCm3PerKg === null ||
    policy.volumetricDivisorCm3PerKg === undefined
      ? null
      : requireMinor(
          "volumetricDivisorCm3PerKg",
          policy.volumetricDivisorCm3PerKg,
          1_000_000,
        );
  if (volumetricDivisorCm3PerKg === 0) {
    throw new ValidationError(
      "volumetricDivisorCm3PerKg must be a positive integer or null",
    );
  }
  return {
    baseFeeMinor: requireMinor("baseFeeMinor", policy.baseFeeMinor),
    zoneFeeOverrides: validateOverrides(
      "zoneFeeOverrides",
      policy.zoneFeeOverrides,
    ),
    perStartedKgMinor: requireMinor(
      "perStartedKgMinor",
      policy.perStartedKgMinor,
    ),
    freeAboveCodMinor,
    useVolumetricWeight,
    volumetricDivisorCm3PerKg,
  };
}

export function validateDriverPayPolicy(policy: unknown): DriverPayPolicy {
  if (!isRecord(policy)) {
    throw new ValidationError("driver pay policy must be an object");
  }
  const codCommissionBps = policy.codCommissionBps;
  if (
    typeof codCommissionBps !== "number" ||
    !Number.isSafeInteger(codCommissionBps) ||
    codCommissionBps < 0 ||
    codCommissionBps > 10_000
  ) {
    throw new ValidationError(
      "codCommissionBps must be an integer between 0 and 10000",
    );
  }
  return {
    perDeliveryMinor: requireMinor("perDeliveryMinor", policy.perDeliveryMinor),
    zonePayOverrides: validateOverrides(
      "zonePayOverrides",
      policy.zonePayOverrides,
    ),
    codCommissionBps,
    failedAttemptMinor: requireMinor(
      "failedAttemptMinor",
      policy.failedAttemptMinor,
    ),
    returnMinor: requireMinor("returnMinor", policy.returnMinor),
  };
}

// ---------------------------------------------------------------------------
// Quotes / pay
// ---------------------------------------------------------------------------

/**
 * Quote the delivery fee for one order.
 *
 * A zone override replaces the base fee (the weight charge is still
 * added on top). Weight is charged per started kilogram:
 * ceil(weightGrams / 1000) * perStartedKgMinor, with null weight = 0.
 * When freeAboveCodMinor is set and codAmountMinor >= threshold the
 * total is 0, but the breakdown still shows the components that would
 * have been charged.
 */
export function quoteDeliveryFee(
  policy: DeliveryFeePolicy,
  input: DeliveryFeeQuoteInput,
): DeliveryFeeQuote {
  const valid = validateDeliveryFeePolicy(policy);
  if (!isRecord(input)) {
    throw new ValidationError("delivery fee quote input must be an object");
  }
  const zoneId = optionalZoneId("zoneId", input.zoneId);
  const codAmountMinor = requireMinor("codAmountMinor", input.codAmountMinor, null);
  const weightGrams =
    input.weightGrams === null || input.weightGrams === undefined
      ? null
      : requireMinor("weightGrams", input.weightGrams, null);

  const zoneOverrideApplied =
    zoneId !== null && Object.hasOwn(valid.zoneFeeOverrides, zoneId);
  const baseMinor = zoneOverrideApplied
    ? valid.zoneFeeOverrides[zoneId as string]
    : valid.baseFeeMinor;

  const volumetricGrams = volumetricWeightGrams(
    input.dimensions ?? null,
    valid.volumetricDivisorCm3PerKg ??
      DEFAULT_VOLUMETRIC_DIVISOR_CM3_PER_KG,
  );
  const volumetricApplied =
    valid.useVolumetricWeight === true &&
    volumetricGrams !== null &&
    (weightGrams === null || volumetricGrams > weightGrams);
  const billableWeightGrams = volumetricApplied
    ? volumetricGrams
    : weightGrams;
  let weightMinor = 0;
  if (billableWeightGrams !== null && billableWeightGrams > 0) {
    const startedKg = (BigInt(billableWeightGrams) + 999n) / 1000n;
    weightMinor = toSafeMinor(
      "weightMinor",
      startedKg * BigInt(valid.perStartedKgMinor),
    );
  }

  const freeApplied =
    valid.freeAboveCodMinor !== null &&
    codAmountMinor >= valid.freeAboveCodMinor;
  const amountMinor = freeApplied
    ? 0
    : toSafeMinor("amountMinor", BigInt(baseMinor) + BigInt(weightMinor));

  return {
    amountMinor,
    baseMinor,
    weightMinor,
    freeApplied,
    zoneOverrideApplied,
    billableWeightGrams,
    volumetricWeightGrams: volumetricGrams,
    volumetricApplied,
  };
}

/**
 * Pay for one completed delivery: flat per-delivery amount (zone
 * override replaces it) plus COD commission
 * round-half-up(collectedMinor * codCommissionBps / 10000), computed
 * with BigInt so large collections never hit float rounding.
 */
export function driverDeliveryPay(
  policy: DriverPayPolicy,
  input: DriverDeliveryPayInput,
): DriverDeliveryPay {
  const valid = validateDriverPayPolicy(policy);
  if (!isRecord(input)) {
    throw new ValidationError("driver delivery pay input must be an object");
  }
  const zoneId = optionalZoneId("zoneId", input.zoneId);
  const collectedMinor = requireMinor("collectedMinor", input.collectedMinor, null);

  const zoneOverrideApplied =
    zoneId !== null && Object.hasOwn(valid.zonePayOverrides, zoneId);
  const baseMinor = zoneOverrideApplied
    ? valid.zonePayOverrides[zoneId as string]
    : valid.perDeliveryMinor;

  // Non-negative operands: adding half the divisor before floor
  // division is exact round-half-up.
  const commissionMinor = toSafeMinor(
    "commissionMinor",
    (BigInt(collectedMinor) * BigInt(valid.codCommissionBps) + 5_000n) /
      10_000n,
  );
  const amountMinor = toSafeMinor(
    "amountMinor",
    BigInt(baseMinor) + BigInt(commissionMinor),
  );

  return { amountMinor, baseMinor, commissionMinor, zoneOverrideApplied };
}

/** Flat pay for a non-delivery outcome: failed attempt or return. */
export function driverOutcomePay(
  policy: DriverPayPolicy,
  kind: DriverOutcomeKind,
): number {
  const valid = validateDriverPayPolicy(policy);
  if (kind === "failed") return valid.failedAttemptMinor;
  if (kind === "returned") return valid.returnMinor;
  throw new ValidationError(
    `driver outcome kind must be "failed" or "returned"`,
  );
}
