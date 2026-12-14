import assert from "node:assert/strict";
import { test } from "node:test";
import { WEBHOOK_EVENT_TYPES } from "../src/entities.ts";
import { InMemoryRepository } from "../src/repository.ts";
import { LogisticsService, sanitizeWebhookData } from "../src/services.ts";

/**
 * Wave 6 part B: webhook events for Wave 4-5 (and commercial/money)
 * entities. Every event in the catalogue is emitted through the
 * existing signed-delivery outbox, subscribed per endpoint, and its
 * payload is secret-free: no tokens/codes/secrets, no subject
 * references, no free-text reasons/notes, no customer PII.
 */

async function setup(options: Record<string, unknown> = {}) {
  let seq = 0;
  let clock = "2026-12-14T08:00:00.000Z";
  const repo = new InMemoryRepository();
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
  const manager = await service.createUser(admin.id, merchant.id, {
    name: "Manager",
    email: "manager@example.com",
    role: "merchant_manager",
  });
  const driver = await service.createDriver(manager.id, merchant.id, {
    name: "Driver",
    email: "driver@example.com",
    phone: "0500000001",
  });
  // Subscribe one endpoint to the whole catalogue.
  const { secret } = await service.createWebhookEndpoint(
    manager.id,
    merchant.id,
    {
      url: "https://store.example.com/hook",
      events: [...WEBHOOK_EVENT_TYPES],
    },
  );
  const deliveries = async () =>
    (await repo.listWebhookDeliveries()).filter(
      (d) => d.merchantId === merchant.id,
    );
  const eventNames = async () => (await deliveries()).map((d) => d.event);
  const payloadOf = async (event: string) => {
    const found = (await deliveries()).filter((d) => d.event === event);
    assert.ok(found.length > 0, `expected a ${event} delivery`);
    return found[found.length - 1].payload as any;
  };
  return {
    repo,
    service,
    admin,
    merchant,
    manager,
    driver,
    secret,
    deliveries,
    eventNames,
    payloadOf,
    setClock: (iso: string) => {
      clock = iso;
    },
  };
}

type Ctx = Awaited<ReturnType<typeof setup>>;

function orderInput(extra: Record<string, unknown> = {}) {
  return {
    customerName: "Secret Customer",
    customerPhone: "0555555555",
    pickupAddress: "Store, Riyadh",
    dropoffAddress: "Home, Riyadh",
    items: [{ description: "Box", quantity: 1 }],
    codAmountMinor: 10000,
    ...extra,
  } as any;
}

async function orderInTransit(ctx: Ctx, extra: Record<string, unknown> = {}) {
  const order = await ctx.service.createOrder(
    ctx.manager.id,
    ctx.merchant.id,
    orderInput(extra),
  );
  await ctx.service.assignOrder(
    ctx.manager.id,
    ctx.merchant.id,
    order.id,
    ctx.driver.id,
  );
  await ctx.service.advanceOrderStatus(
    ctx.driver.userId,
    ctx.merchant.id,
    order.id,
    "picked_up",
  );
  await ctx.service.advanceOrderStatus(
    ctx.driver.userId,
    ctx.merchant.id,
    order.id,
    "in_transit",
  );
  return order;
}

/** No payload may contain any of these markers, in keys or values. */
async function assertNoLeakage(ctx: Ctx, markers: string[]) {
  const json = JSON.stringify((await ctx.deliveries()).map((d) => d.payload));
  for (const marker of markers) {
    assert.equal(json.includes(marker), false, `payload leaked: ${marker}`);
  }
  for (const key of [
    "trackingToken",
    "confirmationCode",
    "subjectRef",
    "secret",
    "password",
    "qrPayload",
    "paymentReference",
    "successUrl",
    "idempotencyKey",
  ]) {
    assert.equal(json.includes(`"${key}"`), false, `payload has key ${key}`);
  }
}

test("catalogue: 65 subscribable events, sanitizer strips secret-shaped keys", () => {
  assert.equal(WEBHOOK_EVENT_TYPES.length, 65);
  assert.equal(new Set(WEBHOOK_EVENT_TYPES).size, 65);
  const cleaned = sanitizeWebhookData({
    branch: { code: "RUH-1", trackingToken: "x", nested: [{ apiKey: "y", ok: 1 }] },
    reasonCode: "customer_refused",
    webhookSecret: "z",
    subjectRef: "0555",
  }) as any;
  assert.equal(cleaned.branch.code, "RUH-1"); // legitimate code survives
  assert.equal(cleaned.branch.trackingToken, undefined);
  assert.equal(cleaned.branch.nested[0].apiKey, undefined);
  assert.equal(cleaned.branch.nested[0].ok, 1);
  assert.equal(cleaned.reasonCode, "customer_refused");
  assert.equal(cleaned.webhookSecret, undefined);
  assert.equal(cleaned.subjectRef, undefined);
});

test("zones, branches, pricing, driver earning, period, data request events", async () => {
  const ctx = await setup();
  const { service, manager, merchant } = ctx;

  const zone = await service.createZone(manager.id, merchant.id, {
    name: "North",
  } as any);
  await service.updateZone(manager.id, merchant.id, zone.id, {
    name: "North Riyadh",
  } as any);
  const branch = await service.createBranch(manager.id, merchant.id, {
    name: "Main",
    code: "RUH-1",
    city: "Riyadh",
    address: "Secret Branch Address",
    phone: "0500000099",
  } as any);
  await service.updateBranch(manager.id, merchant.id, branch.id, {
    active: false,
  } as any);
  await service.deleteBranch(manager.id, merchant.id, branch.id);
  await service.deleteZone(manager.id, merchant.id, zone.id);

  await service.updatePricingPolicy(manager.id, merchant.id, {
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
  } as any);
  const order = await orderInTransit(ctx);
  await service.deliverOrder(ctx.driver.userId, merchant.id, order.id, {
    proof: { type: "confirmation_code", code: "123456" },
    collectedMinor: 10000,
  } as any);

  const period = await service.closeFinancialPeriod(manager.id, merchant.id, {
    periodStart: "2026-11-01T00:00:00.000Z",
    periodEnd: "2026-12-01T00:00:00.000Z",
    note: "secret period note",
  } as any);
  await service.reopenFinancialPeriod(manager.id, merchant.id, period.id, {
    reason: "secret reopen reason",
  } as any);

  const request = await service.createDataRequest(manager.id, merchant.id, {
    type: "delete",
    subjectRef: "0555555555",
    description: "secret description",
  } as any);
  await service.updateDataRequestStatus(manager.id, merchant.id, request.id, {
    status: "in_review",
    note: "secret decision note",
  } as any);

  const names = await ctx.eventNames();
  for (const expected of [
    "zone.created",
    "zone.updated",
    "zone.deleted",
    "branch.created",
    "branch.updated",
    "branch.deleted",
    "pricing_policy.updated",
    "driver_earning.recorded",
    "financial_period.closed",
    "financial_period.reopened",
    "data_request.created",
    "data_request.status_changed",
  ]) {
    assert.ok(names.includes(expected as any), `missing ${expected}`);
  }
  const earning = await ctx.payloadOf("driver_earning.recorded");
  assert.equal(earning.data.driverEarning.kind, "delivery");
  assert.equal(earning.data.driverEarning.amountMinor, 1200 + 250);
  const dataRequest = await ctx.payloadOf("data_request.status_changed");
  assert.equal(dataRequest.data.dataRequest.status, "in_review");
  assert.equal(dataRequest.data.dataRequest.previousStatus, "pending");
  await assertNoLeakage(ctx, [
    ctx.secret,
    order.trackingToken,
    "123456",
    "0555555555",
    "Secret Customer",
    "Secret Branch Address",
    "0500000099",
    "secret period note",
    "secret reopen reason",
    "secret description",
    "secret decision note",
  ]);
});

test("money events: handover ack/dispute, adjustment, debt, return disposition", async () => {
  const ctx = await setup();
  const { service, manager, merchant, driver } = ctx;

  // Partial COD delivery leaves a 4000 customer debt.
  const order = await orderInTransit(ctx);
  await service.deliverOrder(driver.userId, merchant.id, order.id, {
    proof: { type: "confirmation_code", code: "123456" },
    collectedMinor: 6000,
    allowPartial: true,
  } as any);
  const handover = await service.recordCodHandover(
    manager.id,
    merchant.id,
    driver.id,
    { amountMinor: 6000 },
  );
  await service.disputeCodHandover(driver.userId, merchant.id, handover.id, {
    reason: "secret dispute reason",
  } as any);
  await service.resolveCodHandoverDispute(manager.id, merchant.id, handover.id, {
    resolutionNote: "secret resolution",
  } as any);
  const handover2 = await service.recordCodHandover(
    manager.id,
    merchant.id,
    driver.id,
    { amountMinor: 0 },
  ).catch(() => null);
  assert.equal(handover2, null); // nothing outstanding to hand over

  await service.recordDebtCollection(manager.id, merchant.id, order.id, {
    amountMinor: 2500,
    collectedBy: "manager",
    note: "secret collection note",
  } as any);
  await service.writeOffCustomerDebt(manager.id, merchant.id, order.id, {
    amountMinor: 1500,
    reason: "secret writeoff reason",
  } as any);

  // Cash adjustment (overage) + reversal of the handover.
  await service.recordCashAdjustment(manager.id, merchant.id, driver.id, {
    kind: "discrepancy_overage",
    amountMinor: 500,
    reason: "secret adjustment reason",
  } as any);

  // Return reported + confirmed with disposition.
  const order2 = await orderInTransit(ctx);
  const orderReturn = await service.markOrderReturned(
    driver.userId,
    merchant.id,
    order2.id,
    { reasonCode: "customer_refused", conditionNote: "secret condition" } as any,
  );
  await service.confirmReturnReceipt(manager.id, merchant.id, orderReturn.id, {
    disposition: "damaged",
    dispositionNote: "secret disposition note",
  } as any);

  const names = await ctx.eventNames();
  for (const expected of [
    "cod.handed_over",
    "cod.handover_disputed",
    "cod.handover_dispute_resolved",
    "debt.collected",
    "debt.written_off",
    "cash_adjustment.recorded",
    "return.reported",
    "return.confirmed",
  ]) {
    assert.ok(names.includes(expected as any), `missing ${expected}`);
  }
  const collected = await ctx.payloadOf("debt.collected");
  assert.equal(collected.data.debtCollection.outstandingMinor, 1500);
  const writtenOff = await ctx.payloadOf("debt.written_off");
  assert.equal(writtenOff.data.debtWriteOff.outstandingMinor, 0);
  const confirmed = await ctx.payloadOf("return.confirmed");
  assert.equal(confirmed.data.return.disposition, "damaged");
  assert.equal(confirmed.data.return.status, "confirmed");
  await assertNoLeakage(ctx, [
    ctx.secret,
    order.trackingToken,
    "123456",
    "secret dispute reason",
    "secret resolution",
    "secret collection note",
    "secret writeoff reason",
    "secret adjustment reason",
    "secret condition",
    "secret disposition note",
  ]);
});

test("handover acknowledgement event", async () => {
  const ctx = await setup();
  const order = await orderInTransit(ctx);
  await ctx.service.deliverOrder(ctx.driver.userId, ctx.merchant.id, order.id, {
    proof: { type: "confirmation_code", code: "123456" },
    collectedMinor: 10000,
  } as any);
  const handover = await ctx.service.recordCodHandover(
    ctx.manager.id,
    ctx.merchant.id,
    ctx.driver.id,
    { amountMinor: 10000 },
  );
  await ctx.service.acknowledgeCodHandover(
    ctx.driver.userId,
    ctx.merchant.id,
    handover.id,
  );
  const payload = await ctx.payloadOf("cod.handover_acknowledged");
  assert.equal(payload.data.handover.ackStatus, "acknowledged");
  assert.equal(payload.data.handover.amountMinor, 10000);
});

test("subscription, invoice, checkout, payment, refund events", async () => {
  const ctx = await setup({
    paymentProvider: "generic",
    vatRateBps: 1500,
    sellerName: "Platform Co",
    sellerVatNumber: "300000000000003",
  });
  const { service, admin, manager, merchant } = ctx;
  const plan = await service.createPlan(admin.id, {
    slug: "paid",
    name: "Paid",
    monthlyPriceMinor: 10000,
    currency: "SAR",
    pricePlaceholder: false,
    limits: { maxDrivers: null, maxOrdersPerMonth: null, maxStaffSeats: null },
  } as any);
  await service.changePlan(admin.id, merchant.id, { planId: plan.id });
  const invoice = await service.generateInvoice(admin.id, merchant.id);
  // Idempotent regeneration must not re-emit invoice.generated.
  await service.generateInvoice(admin.id, merchant.id);
  assert.equal(
    (await ctx.eventNames()).filter((n) => n === "invoice.generated").length,
    1,
  );

  // Partial manual payment, then checkout for the rest.
  await service.recordInvoicePayment(admin.id, invoice.id, {
    amountMinor: 5000,
    method: "transfer",
    reference: "SECRET-BANK-REF",
  } as any);
  const session = await service.createCheckoutSession(
    manager.id,
    merchant.id,
    invoice.id,
    {
      successUrl: "https://example.com/ok?token=secret-success-token",
      idempotencyKey: "secret-idempotency-key",
    } as any,
  );
  const failed = await service.applyPaymentEvent({
    provider: "generic",
    providerEventId: "evt-fail",
    type: "payment.failed",
    checkoutSessionId: session.id,
    failureReason: "secret failure reason",
  } as any);
  assert.equal(failed.event.outcome, "applied");
  const ok = await service.applyPaymentEvent({
    provider: "generic",
    providerEventId: "evt-ok",
    type: "payment.succeeded",
    checkoutSessionId: session.id,
    amountMinor: session.amountMinor,
    currency: "SAR",
  } as any);
  assert.equal(ok.event.outcome, "applied");
  // Replay emits nothing new.
  const before = (await ctx.deliveries()).length;
  await service.applyPaymentEvent({
    provider: "generic",
    providerEventId: "evt-ok",
    type: "payment.succeeded",
    checkoutSessionId: session.id,
    amountMinor: session.amountMinor,
    currency: "SAR",
  } as any);
  assert.equal((await ctx.deliveries()).length, before);

  const refund = await service.requestRefund(admin.id, invoice.id, {
    amountMinor: 2000,
    reason: "secret refund reason",
  } as any);
  await service.applyPaymentEvent({
    provider: "generic",
    providerEventId: "evt-refund",
    type: "refund.succeeded",
    refundId: refund.id,
    amountMinor: 2000,
  } as any);

  const names = await ctx.eventNames();
  for (const expected of [
    "subscription.plan_changed",
    "invoice.generated",
    "invoice.payment_recorded",
    "checkout_session.created",
    "payment.failed",
    "payment.succeeded",
    "invoice.paid",
    "checkout_session.completed",
    "refund.requested",
    "refund.succeeded",
  ]) {
    assert.ok(names.includes(expected as any), `missing ${expected}`);
  }
  const paid = await ctx.payloadOf("invoice.paid");
  assert.equal(paid.data.invoice.status, "paid");
  assert.equal(paid.data.invoice.balanceMinor, 0);
  await assertNoLeakage(ctx, [
    ctx.secret,
    "SECRET-BANK-REF",
    "secret-success-token",
    "secret-idempotency-key",
    "secret failure reason",
    "secret refund reason",
    "300000000000003",
  ]);
});

test("invoice draft/issue/void/overdue/credit-note + subscription lifecycle", async () => {
  const ctx = await setup();
  const { service, admin, merchant } = ctx;
  const plan = await service.createPlan(admin.id, {
    slug: "paid2",
    name: "Paid2",
    monthlyPriceMinor: 8000,
    currency: "SAR",
    pricePlaceholder: false,
    limits: { maxDrivers: null, maxOrdersPerMonth: null, maxStaffSeats: null },
  } as any);
  await service.changePlan(admin.id, merchant.id, { planId: plan.id });
  const draft = await service.generateInvoice(admin.id, merchant.id, {
    draft: true,
  } as any);
  await service.issueInvoice(admin.id, draft.id);
  const credit = await service.createCreditNote(admin.id, draft.id, {
    amountMinor: 8000,
    reason: "secret credit reason",
  } as any);
  assert.equal(credit.invoice.status, "paid");

  // Next period invoice -> overdue via dunning sweep.
  ctx.setClock("2027-02-01T08:00:00.000Z");
  await service.sweepSubscriptions(admin.id);
  await service.sweepInvoiceDunning(admin.id, {
    now: "2027-03-01T08:00:00.000Z",
  } as any);

  await service.cancelSubscription(admin.id, merchant.id);
  await service.reactivateSubscription(admin.id, merchant.id);
  await service.suspendMerchant(admin.id, merchant.id, {
    reason: "secret suspension reason",
  } as any);
  await service.reactivateMerchant(admin.id, merchant.id);

  const names = await ctx.eventNames();
  for (const expected of [
    "invoice.generated",
    "invoice.issued",
    "invoice.credit_note_issued",
    "invoice.paid",
    "invoice.overdue",
    "subscription.status_changed",
    "subscription.cancelled",
    "subscription.reactivated",
    "merchant.suspended",
    "merchant.reactivated",
  ]) {
    assert.ok(names.includes(expected as any), `missing ${expected}`);
  }
  await assertNoLeakage(ctx, [
    ctx.secret,
    "secret credit reason",
    "secret suspension reason",
  ]);
});

test("trial extension + checkout cancel/expire + refund cancel/fail", async () => {
  const ctx = await setup({ paymentProvider: "generic" });
  const { service, admin, manager, merchant } = ctx;
  await service.extendTrial(admin.id, merchant.id, { days: 7 } as any);

  const plan = await service.createPlan(admin.id, {
    slug: "paid3",
    name: "Paid3",
    monthlyPriceMinor: 6000,
    currency: "SAR",
    pricePlaceholder: false,
    limits: { maxDrivers: null, maxOrdersPerMonth: null, maxStaffSeats: null },
  } as any);
  await service.changePlan(admin.id, merchant.id, { planId: plan.id });
  const invoice = await service.generateInvoice(admin.id, merchant.id);
  const session = await service.createCheckoutSession(
    manager.id,
    merchant.id,
    invoice.id,
    {},
  );
  await service.cancelCheckoutSession(manager.id, merchant.id, session.id);

  const session2 = await service.createCheckoutSession(
    manager.id,
    merchant.id,
    invoice.id,
    {},
  );
  ctx.setClock("2026-12-14T09:00:00.000Z"); // past 30-minute expiry
  const expired = await service.applyPaymentEvent({
    provider: "generic",
    providerEventId: "evt-expired",
    type: "payment.succeeded",
    checkoutSessionId: session2.id,
    amountMinor: session2.amountMinor,
    currency: "SAR",
  } as any);
  assert.equal(expired.event.outcome, "rejected");

  await service.recordInvoicePayment(admin.id, invoice.id, {
    method: "transfer",
  } as any);
  const refund = await service.requestRefund(admin.id, invoice.id, {
    amountMinor: 1000,
    reason: "r",
  } as any);
  await service.cancelRefund(admin.id, refund.id);
  const refund2 = await service.requestRefund(admin.id, invoice.id, {
    amountMinor: 1000,
    reason: "r",
  } as any);
  await service.applyPaymentEvent({
    provider: "generic",
    providerEventId: "evt-refund-fail",
    type: "refund.failed",
    refundId: refund2.id,
    failureReason: "secret provider failure",
  } as any);

  const names = await ctx.eventNames();
  for (const expected of [
    "subscription.trial_extended",
    "checkout_session.created",
    "checkout_session.cancelled",
    "checkout_session.expired",
    "refund.requested",
    "refund.cancelled",
    "refund.failed",
  ]) {
    assert.ok(names.includes(expected as any), `missing ${expected}`);
  }
  await assertNoLeakage(ctx, [ctx.secret, "secret provider failure"]);
});

test("wave 5 entities: address, recurring, vehicle, shift, inbox, config", async () => {
  const ctx = await setup();
  const { service, manager, merchant, driver } = ctx;

  const address = await service.createCustomerAddress(manager.id, merchant.id, {
    label: "Home",
    customerName: "Secret Customer",
    customerPhone: "0555555555",
    address: "Secret Street 1",
    city: "Riyadh",
    notes: "secret address note",
  } as any);
  await service.updateCustomerAddress(manager.id, merchant.id, address.id, {
    label: "Home 2",
    customerName: "Secret Customer",
    customerPhone: "0555555555",
    address: "Secret Street 1",
  } as any);

  const template = await service.createRecurringTemplate(
    manager.id,
    merchant.id,
    {
      name: "Weekly",
      cadence: "weekly",
      intervalCount: 1,
      nextRunAt: "2026-12-14T08:00:00.000Z",
      order: orderInput(),
    } as any,
  );
  await service.updateRecurringTemplate(manager.id, merchant.id, template.id, {
    name: "Weekly 2",
    cadence: "weekly",
    intervalCount: 1,
    nextRunAt: "2026-12-14T08:00:00.000Z",
    order: orderInput(),
  } as any);
  const generated = await service.generateRecurringOrders(
    manager.id,
    merchant.id,
    {},
  );
  assert.equal(generated.generated.length, 1);
  await service.deleteRecurringTemplate(manager.id, merchant.id, template.id);
  await service.deleteCustomerAddress(manager.id, merchant.id, address.id);

  const vehicle = await service.createVehicle(manager.id, merchant.id, {
    plate: "ABC-123",
    label: "Van",
    assignedDriverId: driver.id,
    maintenanceDueAt: "2026-12-20T00:00:00.000Z",
  } as any);
  await service.updateVehicle(manager.id, merchant.id, vehicle.id, {
    plate: "ABC-123",
    label: "Van 2",
  } as any);

  const shift = await service.createDriverShift(manager.id, merchant.id, {
    driverId: driver.id,
    vehicleId: vehicle.id,
    startsAt: "2026-12-15T08:00:00.000Z",
    endsAt: "2026-12-15T16:00:00.000Z",
    note: "secret shift note",
  } as any);
  await service.updateDriverShift(manager.id, merchant.id, shift.id, {
    driverId: driver.id,
    vehicleId: vehicle.id,
    startsAt: "2026-12-15T09:00:00.000Z",
    endsAt: "2026-12-15T17:00:00.000Z",
  } as any);
  await service.deleteDriverShift(manager.id, merchant.id, shift.id);
  await service.deleteVehicle(manager.id, merchant.id, vehicle.id);

  // Inbox: vehicle maintenance alert via sweep, then acknowledge.
  const vehicle2 = await service.createVehicle(manager.id, merchant.id, {
    plate: "XYZ-9",
    label: "Truck",
    maintenanceDueAt: "2026-12-15T00:00:00.000Z",
  } as any);
  void vehicle2;
  const sweep = await service.sweepInboxAlerts(manager.id, merchant.id, {});
  assert.ok(sweep.created >= 1);
  const alert = sweep.alerts[0];
  await service.acknowledgeInboxAlert(manager.id, merchant.id, alert.id);

  const imported = await service.importMerchantConfig(manager.id, merchant.id, {
    zonesCsv: "name,description,active\nImported Zone,,true\n",
  } as any);
  assert.equal(imported.zonesCreated, 1);

  const names = await ctx.eventNames();
  for (const expected of [
    "customer_address.created",
    "customer_address.updated",
    "customer_address.deleted",
    "recurring_template.created",
    "recurring_template.updated",
    "recurring_template.deleted",
    "recurring_orders.generated",
    "vehicle.created",
    "vehicle.updated",
    "vehicle.deleted",
    "driver_shift.created",
    "driver_shift.updated",
    "driver_shift.deleted",
    "inbox_alert.created",
    "inbox_alert.status_changed",
    "config.imported",
  ]) {
    assert.ok(names.includes(expected as any), `missing ${expected}`);
  }
  await assertNoLeakage(ctx, [
    ctx.secret,
    "Secret Customer",
    "0555555555",
    "Secret Street 1",
    "secret address note",
    "secret shift note",
  ]);
});

test("subscription filter: unsubscribed events are not delivered", async () => {
  const ctx = await setup();
  // Second endpoint subscribed to branch events only.
  await ctx.service.createWebhookEndpoint(ctx.manager.id, ctx.merchant.id, {
    url: "https://other.example.com/hook",
    events: ["branch.created"],
  });
  await ctx.service.createZone(ctx.manager.id, ctx.merchant.id, {
    name: "Only Zone",
  } as any);
  await ctx.service.createBranch(ctx.manager.id, ctx.merchant.id, {
    name: "Only Branch",
  } as any);
  const all = await ctx.deliveries();
  const zoneDeliveries = all.filter((d) => d.event === "zone.created");
  const branchDeliveries = all.filter((d) => d.event === "branch.created");
  assert.equal(zoneDeliveries.length, 1); // catalogue endpoint only
  assert.equal(branchDeliveries.length, 2); // both endpoints
  // Unknown events are still rejected at subscription time.
  await assert.rejects(
    ctx.service.createWebhookEndpoint(ctx.manager.id, ctx.merchant.id, {
      url: "https://x.example.com/hook",
      events: ["mfa.enabled" as any],
    }),
    /Unknown webhook event/,
  );
});

test("invoice.voided + order outcome events still fire", async () => {
  const ctx = await setup();
  const { service, admin, manager, merchant } = ctx;
  const plan = await service.createPlan(admin.id, {
    slug: "paid4",
    name: "Paid4",
    monthlyPriceMinor: 5000,
    currency: "SAR",
    pricePlaceholder: false,
    limits: { maxDrivers: null, maxOrdersPerMonth: null, maxStaffSeats: null },
  } as any);
  await service.changePlan(admin.id, merchant.id, { planId: plan.id });
  const invoice = await service.generateInvoice(admin.id, merchant.id, {
    draft: true,
  } as any);
  await service.voidInvoice(admin.id, invoice.id);
  const voided = await ctx.payloadOf("invoice.voided");
  assert.equal(voided.data.invoice.status, "void");
  assert.equal(voided.data.previousStatus, "draft");

  const order = await orderInTransit(ctx);
  await service.advanceOrderStatus(
    ctx.driver.userId,
    merchant.id,
    order.id,
    "failed",
    { reasonCode: "customer_no_answer" } as any,
  );
  const names = await ctx.eventNames();
  for (const expected of [
    "order.created",
    "order.status_changed",
    "order.failed",
  ]) {
    assert.ok(names.includes(expected as any), `missing ${expected}`);
  }
  void manager;
});
