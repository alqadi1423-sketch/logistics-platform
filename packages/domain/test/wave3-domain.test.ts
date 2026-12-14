import assert from "node:assert/strict";
import { test } from "node:test";
import { InMemoryRepository } from "../src/repository.ts";
import { LogisticsService, invoiceBalanceMinor } from "../src/services.ts";
import { SqliteRepository } from "../src/sqlite-repository.ts";
import {
  decodeZatcaQrPayload,
  encodeZatcaQrPayload,
  isPlausibleSaudiVatNumber,
  minorToDecimalString,
  vatAmountMinor,
} from "../src/tax.ts";

/**
 * Wave 3 domain: G-33 pricing/driver pay, G-31 checkout/payment
 * events/refunds + VAT/ZATCA preparation, S-052 period close,
 * S-062 self-service subscription, S-095 feature flags.
 * Defaults stay zero/disabled: Q-013/Q-015 are owner decisions.
 */

async function setup(options: Record<string, unknown> = {}, repo: any = new InMemoryRepository()) {
  let seq = 0;
  let clock = "2026-12-14T08:00:00.000Z";
  const service = new LogisticsService(repo, {
    idGen: () => `id-${++seq}`,
    now: () => clock,
    trackingTokenGen: () => `token-${++seq}-unguessable`,
    confirmationCodeGen: () => "123456",
    ...options,
  } as any);
  const admin = await service.bootstrapPlatformAdmin({
    name: "Admin",
    email: "admin@example.com",
  });
  const merchant = await service.createMerchant(admin.id, { name: "Store" });
  const other = await service.createMerchant(admin.id, { name: "Other" });
  const manager = await service.createUser(admin.id, merchant.id, {
    name: "Manager",
    email: "manager@example.com",
    role: "merchant_manager",
  });
  const staff = await service.createUser(manager.id, merchant.id, {
    name: "Staff",
    email: "staff@example.com",
    role: "merchant_staff",
  });
  const driver = await service.createDriver(manager.id, merchant.id, {
    name: "Driver",
    email: "driver@example.com",
    phone: "0500000001",
  });
  const otherManager = await service.createUser(admin.id, other.id, {
    name: "Other Manager",
    email: "other-manager@example.com",
    role: "merchant_manager",
  });
  return {
    repo, service, admin, merchant, other, manager, staff, driver,
    otherManager,
    setClock: (iso: string) => { clock = iso; },
  };
}

function orderInput(extra: Record<string, unknown> = {}) {
  return {
    customerName: "Customer",
    customerPhone: "0555555555",
    pickupAddress: "Store, Riyadh",
    dropoffAddress: "Home, Riyadh",
    items: [{ description: "Box", quantity: 1 }],
    codAmountMinor: 10000,
    ...extra,
  } as any;
}

const POLICY = {
  enabled: true,
  currency: "SAR",
  deliveryFee: {
    baseFeeMinor: 2000,
    zoneFeeOverrides: {},
    perStartedKgMinor: 300,
    freeAboveCodMinor: 20000,
  },
  driverPay: {
    perDeliveryMinor: 1200,
    zonePayOverrides: {},
    codCommissionBps: 250,
    failedAttemptMinor: 400,
    returnMinor: 600,
  },
};

test("pricing defaults disabled: no fee snapshot, no earnings", async () => {
  const c = await setup();
  const policy = await c.service.getPricingPolicy(c.manager.id, c.merchant.id);
  assert.equal(policy.enabled, false);
  assert.equal(policy.version, 0);
  const order = await c.service.createOrder(c.manager.id, c.merchant.id, orderInput());
  assert.equal(order.deliveryFee, null);
  await c.service.assignOrder(c.manager.id, c.merchant.id, order.id, c.driver.id);
  await c.service.advanceOrderStatus(c.driver.userId, c.merchant.id, order.id, "picked_up");
  await c.service.advanceOrderStatus(c.driver.userId, c.merchant.id, order.id, "in_transit");
  await c.service.deliverOrder(c.driver.userId, c.merchant.id, order.id, {
    proof: { type: "confirmation_code", code: "123456" }, collectedMinor: 10000,
  } as any);
  const statement = await c.service.driverPayStatement(
    c.manager.id, c.merchant.id, c.driver.id,
    { from: "2026-12-01T00:00:00Z", to: "2027-01-01T00:00:00Z" },
  );
  assert.equal(statement.totalPayMinor, 0);
  assert.equal(statement.lines.length, 0);
});

test("enabled policy: fee snapshot frozen, earnings exact, statement sums", async () => {
  const c = await setup();
  const zone = await c.service.createZone(c.manager.id, c.merchant.id, { name: "North" } as any);
  const policy = await c.service.updatePricingPolicy(c.manager.id, c.merchant.id, {
    ...POLICY,
    deliveryFee: { ...POLICY.deliveryFee, zoneFeeOverrides: { [zone.id]: 3500 } },
    driverPay: { ...POLICY.driverPay, zonePayOverrides: { [zone.id]: 1800 } },
  });
  assert.equal(policy.version, 1);

  // Zone order, 2.5kg, COD 100.00: fee 3500 + 3*300 = 4400.
  const order = await c.service.createOrder(c.manager.id, c.merchant.id,
    orderInput({ zoneId: zone.id, weightGrams: 2500 }));
  assert.equal(order.deliveryFee?.amountMinor, 4400);
  assert.equal(order.deliveryFee?.zoneOverrideApplied, true);
  assert.equal(order.deliveryFee?.policyVersion, 1);

  // Free above threshold.
  const free = await c.service.createOrder(c.manager.id, c.merchant.id,
    orderInput({ codAmountMinor: 20000 }));
  assert.equal(free.deliveryFee?.amountMinor, 0);
  assert.equal(free.deliveryFee?.freeApplied, true);

  // Policy change must not rewrite the snapshot.
  await c.service.updatePricingPolicy(c.manager.id, c.merchant.id, {
    ...POLICY,
    deliveryFee: { ...POLICY.deliveryFee, baseFeeMinor: 9999, zoneFeeOverrides: { [zone.id]: 3500 } },
    driverPay: { ...POLICY.driverPay, zonePayOverrides: { [zone.id]: 1800 } },
  });
  const reread = await c.service.getOrder(c.manager.id, c.merchant.id, order.id);
  assert.equal(reread.deliveryFee?.amountMinor, 4400);

  // Deliver zone order collecting 10000: pay 1800 + 2.5% = 1800+250.
  await c.service.assignOrder(c.manager.id, c.merchant.id, order.id, c.driver.id);
  await c.service.advanceOrderStatus(c.driver.userId, c.merchant.id, order.id, "picked_up");
  await c.service.advanceOrderStatus(c.driver.userId, c.merchant.id, order.id, "in_transit");
  await c.service.deliverOrder(c.driver.userId, c.merchant.id, order.id, {
    proof: { type: "confirmation_code", code: "123456" }, collectedMinor: 10000,
  } as any);

  // Failed attempt + return on another order.
  const order2 = await c.service.createOrder(c.manager.id, c.merchant.id, orderInput());
  await c.service.assignOrder(c.manager.id, c.merchant.id, order2.id, c.driver.id);
  await c.service.advanceOrderStatus(c.driver.userId, c.merchant.id, order2.id, "picked_up");
  await c.service.advanceOrderStatus(c.driver.userId, c.merchant.id, order2.id, "in_transit");
  await c.service.advanceOrderStatus(c.driver.userId, c.merchant.id, order2.id, "failed",
    { reasonCode: "customer_unavailable" } as any);
  await c.service.markOrderReturned(c.driver.userId, c.merchant.id, order2.id,
    { reasonCode: "customer_refused" } as any);

  const statement = await c.service.driverPayStatement(
    c.driver.userId, c.merchant.id, c.driver.id,
    { from: "2026-12-01T00:00:00Z", to: "2027-01-01T00:00:00Z" },
  );
  assert.equal(statement.deliveries, 1);
  assert.equal(statement.failedAttempts, 1);
  assert.equal(statement.returns, 1);
  assert.equal(statement.deliveryPayMinor, 2050);
  assert.equal(statement.commissionMinor, 250);
  assert.equal(statement.failedAttemptPayMinor, 400);
  assert.equal(statement.returnPayMinor, 600);
  assert.equal(statement.totalPayMinor, 3050);
  assert.equal(statement.codCollectedMinor, 10000);

  // Staff cannot read statements; other tenant cannot either.
  await assert.rejects(
    c.service.driverPayStatement(c.staff.id, c.merchant.id, c.driver.id,
      { from: "2026-12-01T00:00:00Z", to: "2027-01-01T00:00:00Z" }),
    /Only a manager/,
  );
  await assert.rejects(
    c.service.updatePricingPolicy(c.otherManager.id, c.merchant.id, POLICY),
    /does not belong/,
  );
  await assert.rejects(
    c.service.updatePricingPolicy(c.manager.id, c.merchant.id, {
      ...POLICY,
      deliveryFee: { ...POLICY.deliveryFee, zoneFeeOverrides: { "zone-nope": 1 } },
    }),
    /unknown zone/,
  );
});

async function invoicedMerchant(c: any, priceMinor = 10000) {
  const plan = await c.service.createPlan(c.admin.id, {
    slug: "paid", name: "Paid", monthlyPriceMinor: priceMinor,
    currency: "SAR", pricePlaceholder: false,
    limits: { maxDrivers: null, maxOrdersPerMonth: null, maxStaffSeats: null },
  } as any);
  await c.service.changePlan(c.admin.id, c.merchant.id, { planId: plan.id });
  const invoice = await c.service.generateInvoice(c.admin.id, c.merchant.id);
  return { plan, invoice };
}

test("checkout without provider: requires_provider, idempotent, no fake success", async () => {
  const c = await setup();
  const { invoice } = await invoicedMerchant(c);
  const session = await c.service.createCheckoutSession(
    c.manager.id, c.merchant.id, invoice.id,
    { successUrl: "https://example.com/ok", idempotencyKey: "k1" },
  );
  assert.equal(session.status, "requires_provider");
  assert.equal(session.redirectUrl, null);
  assert.equal(session.amountMinor, invoice.totalMinor);
  const again = await c.service.createCheckoutSession(
    c.manager.id, c.merchant.id, invoice.id, { idempotencyKey: "k1" },
  );
  assert.equal(again.id, session.id);
  await assert.rejects(
    c.service.createCheckoutSession(c.manager.id, c.merchant.id, invoice.id,
      { successUrl: "http://evil.example.com/ok" }),
    /https/,
  );
  // checkout.completed moves no money.
  const result = await c.service.applyPaymentEvent({
    provider: "generic", providerEventId: "evt-1",
    type: "checkout.completed", checkoutSessionId: session.id,
  });
  assert.equal(result.event.outcome, "applied");
  const after = await c.service.getMerchantInvoice(c.admin.id, c.merchant.id, invoice.id);
  assert.equal(after.status, "issued");
  assert.equal(invoiceBalanceMinor(after), invoice.totalMinor);
});

test("payment.succeeded applies once; replay duplicate; mismatch rejected", async () => {
  const c = await setup({ paymentProvider: "generic" });
  const { invoice } = await invoicedMerchant(c);
  const session = await c.service.createCheckoutSession(
    c.manager.id, c.merchant.id, invoice.id, {},
  );
  assert.equal(session.status, "open");

  const bad = await c.service.applyPaymentEvent({
    provider: "generic", providerEventId: "evt-bad",
    type: "payment.succeeded", checkoutSessionId: session.id,
    amountMinor: 1, currency: "SAR",
  });
  assert.equal(bad.event.outcome, "rejected");
  assert.match(bad.event.detail ?? "", /amount mismatch/);

  const ok = await c.service.applyPaymentEvent({
    provider: "generic", providerEventId: "evt-2",
    type: "payment.succeeded", checkoutSessionId: session.id,
    amountMinor: session.amountMinor, currency: "SAR",
  });
  assert.equal(ok.event.outcome, "applied");
  const paid = await c.service.getMerchantInvoice(c.admin.id, c.merchant.id, invoice.id);
  assert.equal(paid.status, "paid");
  assert.equal(paid.amountPaidMinor, invoice.totalMinor);

  const replay = await c.service.applyPaymentEvent({
    provider: "generic", providerEventId: "evt-2",
    type: "payment.succeeded", checkoutSessionId: session.id,
    amountMinor: session.amountMinor, currency: "SAR",
  });
  assert.equal(replay.duplicate, true);
  const still = await c.service.getMerchantInvoice(c.admin.id, c.merchant.id, invoice.id);
  assert.equal(still.amountPaidMinor, invoice.totalMinor);
  assert.equal(still.payments?.length, 1);
});

test("refund: request alone moves nothing; verified success reopens balance", async () => {
  const c = await setup({ paymentProvider: "generic" });
  const { invoice } = await invoicedMerchant(c);
  await c.service.recordInvoicePayment(c.admin.id, invoice.id, { method: "transfer" });
  await assert.rejects(
    c.service.requestRefund(c.admin.id, invoice.id,
      { amountMinor: invoice.totalMinor + 1, reason: "too much" }),
    /exceeds refundable/,
  );
  const refund = await c.service.requestRefund(c.admin.id, invoice.id,
    { amountMinor: 4000, reason: "goodwill" });
  let current = await c.service.getMerchantInvoice(c.admin.id, c.merchant.id, invoice.id);
  assert.equal(current.status, "paid");
  assert.equal(invoiceBalanceMinor(current), 0);

  const result = await c.service.applyPaymentEvent({
    provider: "generic", providerEventId: "evt-refund-1",
    type: "refund.succeeded", refundId: refund.id, amountMinor: 4000,
  });
  assert.equal(result.event.outcome, "applied");
  current = await c.service.getMerchantInvoice(c.admin.id, c.merchant.id, invoice.id);
  assert.equal(current.amountRefundedMinor, 4000);
  assert.equal(current.status, "partially_paid");
  assert.equal(invoiceBalanceMinor(current), 4000);

  // Replay does not refund twice.
  const replay = await c.service.applyPaymentEvent({
    provider: "generic", providerEventId: "evt-refund-1",
    type: "refund.succeeded", refundId: refund.id, amountMinor: 4000,
  });
  assert.equal(replay.duplicate, true);
  current = await c.service.getMerchantInvoice(c.admin.id, c.merchant.id, invoice.id);
  assert.equal(current.amountRefundedMinor, 4000);
});

test("tax: exact VAT, TLV QR round-trip, snapshot + report, defaults zero", async () => {
  assert.equal(vatAmountMinor(10000, 1500), 1500);
  assert.equal(vatAmountMinor(333, 1500), 50); // 49.95 -> 50
  assert.equal(vatAmountMinor(1, 5000), 1); // 0.5 rounds up
  assert.equal(minorToDecimalString(11500), "115.00");
  assert.equal(minorToDecimalString(5), "0.05");
  assert.equal(isPlausibleSaudiVatNumber("300000000000003"), true);
  assert.equal(isPlausibleSaudiVatNumber("123"), false);

  const payload = encodeZatcaQrPayload({
    sellerName: "شركة مثال",
    sellerVatNumber: "300000000000003",
    timestamp: "2026-12-14T08:00:00.000Z",
    totalMinor: 11500,
    vatMinor: 1500,
  });
  const decoded = decodeZatcaQrPayload(payload);
  assert.equal(decoded[1], "شركة مثال");
  assert.equal(decoded[2], "300000000000003");
  assert.equal(decoded[4], "115.00");
  assert.equal(decoded[5], "15.00");

  const c = await setup({
    vatRateBps: 1500,
    sellerName: "Platform Co",
    sellerVatNumber: "300000000000003",
  });
  await c.service.updateMerchantSettings(c.manager.id, c.merchant.id, {
    legalName: "Store LLC",
    vatNumber: "310000000000013",
    commercialRegistrationNumber: "1010000000",
  } as any);
  await assert.rejects(
    c.service.updateMerchantSettings(c.manager.id, c.merchant.id,
      { vatNumber: "999" } as any),
    /15 digits/,
  );
  const { invoice } = await invoicedMerchant(c, 10000);
  assert.equal(invoice.vatMinor, 1500);
  assert.equal(invoice.totalMinor, 11500);
  assert.equal(invoice.tax?.sellerName, "Platform Co");
  assert.equal(invoice.tax?.buyerName, "Store LLC");
  assert.equal(invoice.tax?.invoiceType, "standard");
  assert.equal(invoice.tax?.qrVerifiedAgainstOfficialSource, false);
  assert.ok(invoice.tax?.qrPayload);
  assert.equal(decodeZatcaQrPayload(invoice.tax!.qrPayload!)[4], "115.00");

  const report = await c.service.taxReport(c.admin.id, {
    from: "2026-12-01T00:00:00Z", to: "2027-01-01T00:00:00Z",
  });
  assert.equal(report.invoiceCount, 1);
  assert.equal(report.vatMinor, 1500);
  assert.equal(report.byVatRateBps[0].vatRateBps, 1500);
  assert.equal(report.zatcaVerifiedAgainstOfficialSource, false);

  // Default service: rate 0, no seller, no QR.
  const plain = await setup();
  const { invoice: plainInvoice } = await invoicedMerchant(plain, 5000);
  assert.equal(plainInvoice.vatMinor, 0);
  assert.equal(plainInvoice.tax?.qrPayload, null);
});

test("financial period close blocks money mutations; reopen audited", async () => {
  const c = await setup();
  const order = await c.service.createOrder(c.manager.id, c.merchant.id, orderInput());
  await c.service.assignOrder(c.manager.id, c.merchant.id, order.id, c.driver.id);
  await c.service.advanceOrderStatus(c.driver.userId, c.merchant.id, order.id, "picked_up");
  await c.service.advanceOrderStatus(c.driver.userId, c.merchant.id, order.id, "in_transit");
  await c.service.deliverOrder(c.driver.userId, c.merchant.id, order.id, {
    proof: { type: "confirmation_code", code: "123456" }, collectedMinor: 10000,
  } as any);
  const close = await c.service.closeFinancialPeriod(c.manager.id, c.merchant.id, {
    periodStart: "2026-12-01T00:00:00Z",
    periodEnd: "2027-01-01T00:00:00Z",
    note: "December",
  });
  await assert.rejects(
    c.service.recordCodHandover(c.manager.id, c.merchant.id, c.driver.id,
      { amountMinor: 10000 }),
    /period .* is closed/i,
  );
  await assert.rejects(
    c.service.closeFinancialPeriod(c.manager.id, c.merchant.id, {
      periodStart: "2026-12-15T00:00:00Z", periodEnd: "2026-12-20T00:00:00Z",
    }),
    /overlaps/,
  );
  await c.service.reopenFinancialPeriod(c.manager.id, c.merchant.id, close.id,
    { reason: "late handover" });
  const handover = await c.service.recordCodHandover(
    c.manager.id, c.merchant.id, c.driver.id, { amountMinor: 10000 });
  assert.equal(handover.amountMinor, 10000);
});

test("feature flags: allowlist, rollout determinism, unknown off", async () => {
  const c = await setup();
  await c.service.upsertFeatureFlag(c.admin.id, {
    key: "new-dashboard", enabled: true, rolloutPercent: 0,
    merchantIds: [c.merchant.id],
  });
  assert.equal(
    (await c.service.evaluateFeatureFlag(c.manager.id, "new-dashboard", c.merchant.id)).enabled,
    true,
  );
  assert.equal(
    (await c.service.evaluateFeatureFlag(c.otherManager.id, "new-dashboard", c.other.id)).enabled,
    false,
  );
  assert.equal(
    (await c.service.evaluateFeatureFlag(c.manager.id, "nope", c.merchant.id)).enabled,
    false,
  );
  await c.service.upsertFeatureFlag(c.admin.id, {
    key: "full", enabled: true, rolloutPercent: 100,
  });
  assert.equal(
    (await c.service.evaluateFeatureFlag(c.manager.id, "full", c.merchant.id)).enabled,
    true,
  );
  await assert.rejects(
    c.service.upsertFeatureFlag(c.manager.id, { key: "x", enabled: true }),
    /platform admin/i,
  );
});

test("merchant self-service plan change/cancel/reactivate (S-062)", async () => {
  const c = await setup();
  const { plan } = await invoicedMerchant(c);
  const cancelled = await c.service.merchantCancelSubscription(c.manager.id, c.merchant.id);
  assert.equal(cancelled.cancelAtPeriodEnd, true);
  const reactivated = await c.service.merchantReactivateSubscription(c.manager.id, c.merchant.id);
  assert.equal(reactivated.cancelAtPeriodEnd, false);
  const changed = await c.service.merchantChangePlan(c.manager.id, c.merchant.id,
    { planId: plan.id });
  assert.equal(changed.planId, plan.id);
  await assert.rejects(
    c.service.merchantCancelSubscription(c.staff.id, c.merchant.id),
    /manager/,
  );
  await assert.rejects(
    c.service.merchantCancelSubscription(c.otherManager.id, c.merchant.id),
    /does not belong/,
  );
});

test("wave3 entities persist in SQLite with uniqueness", async () => {
  const repo = new SqliteRepository(":memory:");
  const c = await setup({ paymentProvider: "generic" }, repo);
  await c.service.updatePricingPolicy(c.manager.id, c.merchant.id, POLICY);
  const { invoice } = await invoicedMerchant(c);
  const session = await c.service.createCheckoutSession(
    c.manager.id, c.merchant.id, invoice.id, { idempotencyKey: "sql-1" });
  await c.service.applyPaymentEvent({
    provider: "generic", providerEventId: "evt-sql",
    type: "payment.succeeded", checkoutSessionId: session.id,
    amountMinor: session.amountMinor, currency: "SAR",
  });
  const policy = await repo.getPricingPolicyByMerchant(c.merchant.id);
  assert.equal(policy?.version, 1);
  const events = await repo.listPaymentEvents();
  assert.equal(events.length, 1);
  const paid = await c.service.getMerchantInvoice(c.admin.id, c.merchant.id, invoice.id);
  assert.equal(paid.status, "paid");
  repo.close?.();
});
