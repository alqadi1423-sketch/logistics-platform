import assert from "node:assert/strict";
import { test } from "node:test";
import { ValidationError } from "../src/errors.ts";
import {
  DEFAULT_DELIVERY_FEE_POLICY,
  DEFAULT_DRIVER_PAY_POLICY,
  driverDeliveryPay,
  driverOutcomePay,
  quoteDeliveryFee,
  validateDeliveryFeePolicy,
  validateDriverPayPolicy,
  type DeliveryFeePolicy,
  type DriverPayPolicy,
} from "../src/pricing.ts";

/**
 * Wave 3 pricing: pure integer money math for delivery fees and driver
 * pay. Every expected amount below is an exact hand-computed integer.
 */

const feePolicy: DeliveryFeePolicy = {
  baseFeeMinor: 2_500, // 25.00
  zoneFeeOverrides: { north: 4_000, south: 1_500 },
  perStartedKgMinor: 300, // 3.00 per started kg
  freeAboveCodMinor: 20_000, // free at COD >= 200.00
};

const payPolicy: DriverPayPolicy = {
  perDeliveryMinor: 1_200, // 12.00 flat
  zonePayOverrides: { north: 1_800 },
  codCommissionBps: 250, // 2.5% of collected COD
  failedAttemptMinor: 500,
  returnMinor: 800,
};

// --- Delivery fee quotes ---------------------------------------------------

test("quote: base fee only, no zone, no weight, below free threshold", () => {
  assert.deepEqual(
    quoteDeliveryFee(feePolicy, {
      zoneId: null,
      weightGrams: null,
      codAmountMinor: 10_000,
    }),
    {
      amountMinor: 2_500,
      baseMinor: 2_500,
      weightMinor: 0,
      freeApplied: false,
      zoneOverrideApplied: false,
      billableWeightGrams: null,
      volumetricWeightGrams: null,
      volumetricApplied: false,
    },
  );
});

test("quote: unknown zone falls back to base fee", () => {
  const quote = quoteDeliveryFee(feePolicy, {
    zoneId: "east",
    weightGrams: 0,
    codAmountMinor: 0,
  });
  assert.equal(quote.amountMinor, 2_500);
  assert.equal(quote.zoneOverrideApplied, false);
});

test("quote: zone override replaces base, weight charge still added", () => {
  // north override 4000 + 2 started kg * 300 = 4600 (base 2500 unused).
  assert.deepEqual(
    quoteDeliveryFee(feePolicy, {
      zoneId: "north",
      weightGrams: 1_500,
      codAmountMinor: 5_000,
    }),
    {
      amountMinor: 4_600,
      baseMinor: 4_000,
      weightMinor: 600,
      freeApplied: false,
      zoneOverrideApplied: true,
      billableWeightGrams: 1_500,
      volumetricWeightGrams: null,
      volumetricApplied: false,
    },
  );
  // Cheaper override zone: 1500 + 1 * 300 = 1800.
  assert.equal(
    quoteDeliveryFee(feePolicy, {
      zoneId: "south",
      weightGrams: 1_000,
      codAmountMinor: 5_000,
    }).amountMinor,
    1_800,
  );
});

test("quote: weight charged per started kilogram (ceil)", () => {
  const weightOf = (weightGrams: number | null) =>
    quoteDeliveryFee(feePolicy, { zoneId: null, weightGrams, codAmountMinor: 0 })
      .weightMinor;
  assert.equal(weightOf(null), 0);
  assert.equal(weightOf(0), 0);
  assert.equal(weightOf(1), 300); // first gram starts kg #1
  assert.equal(weightOf(999), 300);
  assert.equal(weightOf(1_000), 300); // exactly 1 kg
  assert.equal(weightOf(1_001), 600); // kg #2 started
  assert.equal(weightOf(2_000), 600);
  assert.equal(weightOf(2_001), 900);
  assert.equal(weightOf(10_500), 3_300); // 11 started kg * 300
});

test("quote: free above COD threshold, boundary inclusive", () => {
  const at = (codAmountMinor: number) =>
    quoteDeliveryFee(feePolicy, {
      zoneId: "north",
      weightGrams: 1_500,
      codAmountMinor,
    });
  // One halala below the threshold: full fee 4000 + 600.
  assert.deepEqual(at(19_999), {
    amountMinor: 4_600,
    baseMinor: 4_000,
    weightMinor: 600,
    freeApplied: false,
    zoneOverrideApplied: true,
    billableWeightGrams: 1_500,
    volumetricWeightGrams: null,
    volumetricApplied: false,
  });
  // Exactly at the threshold: free, breakdown still shows components.
  assert.deepEqual(at(20_000), {
    amountMinor: 0,
    baseMinor: 4_000,
    weightMinor: 600,
    freeApplied: true,
    zoneOverrideApplied: true,
    billableWeightGrams: 1_500,
    volumetricWeightGrams: null,
    volumetricApplied: false,
  });
  assert.equal(at(20_001).amountMinor, 0);
  assert.equal(at(20_001).freeApplied, true);
});

test("quote: freeAboveCodMinor null disables the free rule", () => {
  const quote = quoteDeliveryFee(
    { ...feePolicy, freeAboveCodMinor: null },
    { zoneId: null, weightGrams: null, codAmountMinor: 100_000_000 },
  );
  assert.equal(quote.amountMinor, 2_500);
  assert.equal(quote.freeApplied, false);
});

test("quote: freeAboveCodMinor 0 makes every order free", () => {
  const quote = quoteDeliveryFee(
    { ...feePolicy, freeAboveCodMinor: 0 },
    { zoneId: null, weightGrams: 500, codAmountMinor: 0 },
  );
  assert.deepEqual(quote, {
    amountMinor: 0,
    baseMinor: 2_500,
    weightMinor: 300,
    freeApplied: true,
    zoneOverrideApplied: false,
    billableWeightGrams: 500,
    volumetricWeightGrams: null,
    volumetricApplied: false,
  });
});

// --- Driver pay --------------------------------------------------------------

test("driver pay: flat + commission, exact numbers", () => {
  // 1200 flat + 2.5% of 10000 = 1200 + 250.
  assert.deepEqual(
    driverDeliveryPay(payPolicy, { zoneId: null, collectedMinor: 10_000 }),
    {
      amountMinor: 1_450,
      baseMinor: 1_200,
      commissionMinor: 250,
      zoneOverrideApplied: false,
    },
  );
  // Nothing collected (prepaid): flat only.
  assert.deepEqual(
    driverDeliveryPay(payPolicy, { zoneId: null, collectedMinor: 0 }),
    {
      amountMinor: 1_200,
      baseMinor: 1_200,
      commissionMinor: 0,
      zoneOverrideApplied: false,
    },
  );
});

test("driver pay: zone override replaces flat pay, commission still added", () => {
  // 1800 override + 2.5% of 10000 = 1800 + 250 (flat 1200 unused).
  assert.deepEqual(
    driverDeliveryPay(payPolicy, { zoneId: "north", collectedMinor: 10_000 }),
    {
      amountMinor: 2_050,
      baseMinor: 1_800,
      commissionMinor: 250,
      zoneOverrideApplied: true,
    },
  );
  // Unknown zone: flat pay.
  assert.equal(
    driverDeliveryPay(payPolicy, { zoneId: "west", collectedMinor: 10_000 })
      .amountMinor,
    1_450,
  );
});

test("driver pay: commission rounds half up", () => {
  const commissionOf = (collectedMinor: number, codCommissionBps: number) =>
    driverDeliveryPay(
      { ...payPolicy, perDeliveryMinor: 0, zonePayOverrides: {}, codCommissionBps },
      { zoneId: null, collectedMinor },
    ).commissionMinor;
  // 1% of 150 = 1.5 -> 2 (half up, not banker's rounding).
  assert.equal(commissionOf(150, 100), 2);
  // 1% of 50 = 0.5 -> 1.
  assert.equal(commissionOf(50, 100), 1);
  // 1% of 250 = 2.5 -> 3.
  assert.equal(commissionOf(250, 100), 3);
  // Just below / above the half.
  assert.equal(commissionOf(149, 100), 1); // 1.49 -> 1
  assert.equal(commissionOf(151, 100), 2); // 1.51 -> 2
  assert.equal(commissionOf(49, 100), 0); // 0.49 -> 0
  // 2.5% of 9999 = 249.975 -> 250.
  assert.equal(commissionOf(9_999, 250), 250);
  // 0 bps and 10000 bps (100%) extremes.
  assert.equal(commissionOf(123_456, 0), 0);
  assert.equal(commissionOf(123_456, 10_000), 123_456);
});

test("driver pay: failed attempt and return flat amounts", () => {
  assert.equal(driverOutcomePay(payPolicy, "failed"), 500);
  assert.equal(driverOutcomePay(payPolicy, "returned"), 800);
  assert.throws(
    () => driverOutcomePay(payPolicy, "lost" as never),
    ValidationError,
  );
});

// --- Large values: no float error ---------------------------------------------

test("large values stay exact (BigInt commission)", () => {
  // 9999 bps of the policy cap: 100_000_000 * 9999 / 10000 = 99_990_000.
  assert.equal(
    driverDeliveryPay(
      { ...payPolicy, perDeliveryMinor: 0, zonePayOverrides: {}, codCommissionBps: 9_999 },
      { zoneId: null, collectedMinor: 100_000_000 },
    ).commissionMinor,
    99_990_000,
  );
  // 3333 bps of 99_999_999 = 33_329_999.6667 -> 33_330_000.
  assert.equal(
    driverDeliveryPay(
      { ...payPolicy, perDeliveryMinor: 0, zonePayOverrides: {}, codCommissionBps: 3_333 },
      { zoneId: null, collectedMinor: 99_999_999 },
    ).commissionMinor,
    33_330_000,
  );
  // Product 123_456_789_012_345 * 3333 overflows float precision;
  // exact commission is 41_148_147_777_815.
  assert.deepEqual(
    driverDeliveryPay(
      { ...payPolicy, perDeliveryMinor: 0, zonePayOverrides: {}, codCommissionBps: 3_333 },
      { zoneId: null, collectedMinor: 123_456_789_012_345 },
    ),
    {
      amountMinor: 41_148_147_777_815,
      baseMinor: 0,
      commissionMinor: 41_148_147_777_815,
      zoneOverrideApplied: false,
    },
  );
  // Max safe collected at 1 bp: 9_007_199_254_740_991 / 10000
  // = 900_719_925_474.0991 -> 900_719_925_474.
  assert.equal(
    driverDeliveryPay(
      { ...payPolicy, perDeliveryMinor: 0, zonePayOverrides: {}, codCommissionBps: 1 },
      { zoneId: null, collectedMinor: Number.MAX_SAFE_INTEGER },
    ).commissionMinor,
    900_719_925_474,
  );
});

test("large weight charge stays exact", () => {
  // ceil(123_456_789 / 1000) = 123_457 started kg * 99_999 = 12_345_576_543.
  const quote = quoteDeliveryFee(
    {
      baseFeeMinor: 0,
      zoneFeeOverrides: {},
      perStartedKgMinor: 99_999,
      freeAboveCodMinor: null,
    },
    { zoneId: null, weightGrams: 123_456_789, codAmountMinor: 0 },
  );
  assert.equal(quote.weightMinor, 12_345_576_543);
  assert.equal(quote.amountMinor, 12_345_576_543);
});

// --- Defaults ------------------------------------------------------------------

test("default policies are disabled/zero", () => {
  assert.deepEqual(
    quoteDeliveryFee(DEFAULT_DELIVERY_FEE_POLICY, {
      zoneId: "anywhere",
      weightGrams: 5_000,
      codAmountMinor: 50_000,
    }),
    {
      amountMinor: 0,
      baseMinor: 0,
      weightMinor: 0,
      freeApplied: false,
      zoneOverrideApplied: false,
      billableWeightGrams: 5_000,
      volumetricWeightGrams: null,
      volumetricApplied: false,
    },
  );
  assert.deepEqual(
    driverDeliveryPay(DEFAULT_DRIVER_PAY_POLICY, {
      zoneId: "anywhere",
      collectedMinor: 50_000,
    }),
    { amountMinor: 0, baseMinor: 0, commissionMinor: 0, zoneOverrideApplied: false },
  );
  assert.equal(driverOutcomePay(DEFAULT_DRIVER_PAY_POLICY, "failed"), 0);
  assert.equal(driverOutcomePay(DEFAULT_DRIVER_PAY_POLICY, "returned"), 0);
  // Defaults validate cleanly and are frozen against accidental mutation.
  assert.deepEqual(
    validateDeliveryFeePolicy(DEFAULT_DELIVERY_FEE_POLICY),
    DEFAULT_DELIVERY_FEE_POLICY,
  );
  assert.deepEqual(
    validateDriverPayPolicy(DEFAULT_DRIVER_PAY_POLICY),
    DEFAULT_DRIVER_PAY_POLICY,
  );
  assert.equal(Object.isFrozen(DEFAULT_DELIVERY_FEE_POLICY), true);
  assert.equal(Object.isFrozen(DEFAULT_DRIVER_PAY_POLICY), true);
});

// --- Validation ------------------------------------------------------------------

test("validate: accepts boundary values and returns a copy", () => {
  const policy: DeliveryFeePolicy = {
    baseFeeMinor: 100_000_000,
    zoneFeeOverrides: { ["z".repeat(128)]: 0 },
    perStartedKgMinor: 0,
    freeAboveCodMinor: 100_000_000,
  };
  const validated = validateDeliveryFeePolicy(policy);
  // Wave 7: validation normalizes volumetric defaults explicitly.
  assert.deepEqual(validated, {
    ...policy,
    useVolumetricWeight: false,
    volumetricDivisorCm3PerKg: null,
  });
  assert.notEqual(validated, policy);
  assert.notEqual(validated.zoneFeeOverrides, policy.zoneFeeOverrides);

  assert.equal(
    validateDriverPayPolicy({ ...payPolicy, codCommissionBps: 10_000 })
      .codCommissionBps,
    10_000,
  );
  assert.equal(
    validateDriverPayPolicy({ ...payPolicy, codCommissionBps: 0 })
      .codCommissionBps,
    0,
  );
});

test("validate: rejects floats, negatives, over-cap, non-numbers", () => {
  const badFeePolicies: unknown[] = [
    null,
    "policy",
    [],
    { ...feePolicy, baseFeeMinor: 2_500.5 },
    { ...feePolicy, baseFeeMinor: -1 },
    { ...feePolicy, baseFeeMinor: 100_000_001 },
    { ...feePolicy, baseFeeMinor: "2500" },
    { ...feePolicy, baseFeeMinor: Number.NaN },
    { ...feePolicy, perStartedKgMinor: -300 },
    { ...feePolicy, perStartedKgMinor: 1.5 },
    { ...feePolicy, freeAboveCodMinor: -1 },
    { ...feePolicy, freeAboveCodMinor: 20_000.5 },
    { ...feePolicy, freeAboveCodMinor: 100_000_001 },
    { ...feePolicy, freeAboveCodMinor: undefined },
    { baseFeeMinor: 1 }, // missing fields
  ];
  for (const bad of badFeePolicies) {
    assert.throws(() => validateDeliveryFeePolicy(bad), ValidationError);
  }

  const badPayPolicies: unknown[] = [
    null,
    { ...payPolicy, perDeliveryMinor: 1_200.5 },
    { ...payPolicy, perDeliveryMinor: -1 },
    { ...payPolicy, perDeliveryMinor: 100_000_001 },
    { ...payPolicy, failedAttemptMinor: -500 },
    { ...payPolicy, returnMinor: 800.5 },
    { ...payPolicy, codCommissionBps: 10_001 },
    { ...payPolicy, codCommissionBps: -1 },
    { ...payPolicy, codCommissionBps: 2.5 },
    { ...payPolicy, codCommissionBps: "250" },
  ];
  for (const bad of badPayPolicies) {
    assert.throws(() => validateDriverPayPolicy(bad), ValidationError);
  }
});

test("validate: rejects bad zone overrides", () => {
  const badOverrides: unknown[] = [
    null,
    [],
    "north",
    { "": 100 }, // empty zone id
    { "   ": 100 }, // whitespace-only zone id
    { ["z".repeat(129)]: 100 }, // zone id too long
    { north: -1 },
    { north: 100.5 },
    { north: 100_000_001 },
    { north: "4000" },
  ];
  for (const zoneFeeOverrides of badOverrides) {
    assert.throws(
      () => validateDeliveryFeePolicy({ ...feePolicy, zoneFeeOverrides }),
      ValidationError,
    );
    assert.throws(
      () =>
        validateDriverPayPolicy({
          ...payPolicy,
          zonePayOverrides: zoneFeeOverrides,
        }),
      ValidationError,
    );
  }
});

test("quote/pay inputs are validated too", () => {
  assert.throws(
    () =>
      quoteDeliveryFee(feePolicy, {
        zoneId: null,
        weightGrams: -1,
        codAmountMinor: 0,
      }),
    ValidationError,
  );
  assert.throws(
    () =>
      quoteDeliveryFee(feePolicy, {
        zoneId: null,
        weightGrams: 1.5,
        codAmountMinor: 0,
      }),
    ValidationError,
  );
  assert.throws(
    () =>
      quoteDeliveryFee(feePolicy, {
        zoneId: null,
        weightGrams: null,
        codAmountMinor: -100,
      }),
    ValidationError,
  );
  assert.throws(
    () =>
      quoteDeliveryFee(feePolicy, {
        zoneId: "",
        weightGrams: null,
        codAmountMinor: 0,
      }),
    ValidationError,
  );
  assert.throws(
    () =>
      driverDeliveryPay(payPolicy, { zoneId: null, collectedMinor: -1 }),
    ValidationError,
  );
  assert.throws(
    () =>
      driverDeliveryPay(payPolicy, { zoneId: null, collectedMinor: 99.9 }),
    ValidationError,
  );
  // An invalid policy is rejected even through the quote/pay entry points.
  assert.throws(
    () =>
      quoteDeliveryFee(
        { ...feePolicy, baseFeeMinor: -1 },
        { zoneId: null, weightGrams: null, codAmountMinor: 0 },
      ),
    ValidationError,
  );
  assert.throws(
    () =>
      driverDeliveryPay(
        { ...payPolicy, codCommissionBps: 10_001 },
        { zoneId: null, collectedMinor: 0 },
      ),
    ValidationError,
  );
});

test("zone ids colliding with Object.prototype members are safe", () => {
  // No override defined: inherited members must not count as overrides.
  for (const zoneId of ["__proto__", "constructor", "toString"]) {
    const quote = quoteDeliveryFee(feePolicy, {
      zoneId,
      weightGrams: null,
      codAmountMinor: 0,
    });
    assert.equal(quote.zoneOverrideApplied, false);
    assert.equal(quote.baseMinor, 2_500);
  }
  // An explicitly defined "__proto__" override (as JSON.parse produces)
  // is honored as a plain zone.
  const policy = validateDeliveryFeePolicy(
    JSON.parse(
      '{"baseFeeMinor":2500,"zoneFeeOverrides":{"__proto__":700},' +
        '"perStartedKgMinor":0,"freeAboveCodMinor":null}',
    ),
  );
  const quote = quoteDeliveryFee(policy, {
    zoneId: "__proto__",
    weightGrams: null,
    codAmountMinor: 0,
  });
  assert.equal(quote.zoneOverrideApplied, true);
  assert.equal(quote.amountMinor, 700);
});
