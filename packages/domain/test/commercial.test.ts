import assert from "node:assert/strict";
import { test } from "node:test";
import { InMemoryRepository } from "../src/repository.ts";
import { LogisticsService } from "../src/services.ts";

async function setup(options: Record<string, any> = {}) {
  let seq = 0;
  let clock = "2026-12-14T08:00:00.000Z";
  const repo = new InMemoryRepository();
  const service = new LogisticsService(repo, {
    idGen: () => `id-${++seq}`,
    now: () => clock,
    trackingTokenGen: () => `token-${++seq}-unguessable`,
    confirmationCodeGen: () => "123456",
    ...options,
  });
  const admin = await service.bootstrapPlatformAdmin({
    name: "Admin",
    email: "admin@example.com",
  });
  return {
    repo,
    service,
    admin,
    setClock: (iso: string) => {
      clock = iso;
    },
  };
}

function orderInput() {
  return {
    customerName: "Customer",
    customerPhone: "0555555555",
    pickupAddress: "Store, Riyadh",
    dropoffAddress: "Home, Riyadh",
    items: [{ description: "Box", quantity: 1 }],
    codAmountMinor: 0,
  };
}

async function signupVerified(ctx: any, email = "owner@shop.example") {
  const result = await ctx.service.signupMerchant({
    merchantName: "Shop",
    managerName: "Owner",
    email,
  });
  await ctx.service.markEmailVerified(result.manager.id);
  const manager = await ctx.repo.getUser(result.manager.id);
  return { ...result, manager };
}

test("plans: seeded defaults are editable data with placeholder zero prices", async () => {
  const ctx = await setup();
  const plans = await ctx.service.listPlans();
  assert.equal(plans.length, 3);
  assert.ok(plans.every((p: any) => p.monthlyPriceMinor === 0));
  assert.ok(plans.every((p: any) => p.pricePlaceholder === true));
  const starter = plans.find((p: any) => p.slug === "starter");
  assert.equal(starter.isDefault, true);
  assert.deepEqual(starter.limits, {
    maxDrivers: 5,
    maxOrdersPerMonth: 500,
    maxStaffSeats: 3,
  });
  // Seeding is idempotent.
  assert.equal((await ctx.service.listPlans()).length, 3);

  const updated = await ctx.service.updatePlan(ctx.admin.id, starter.id, {
    monthlyPriceMinor: 9900,
    limits: { maxDrivers: 7 },
  });
  assert.equal(updated.monthlyPriceMinor, 9900);
  assert.equal(updated.pricePlaceholder, false);
  assert.equal(updated.limits.maxDrivers, 7);
  assert.equal(updated.limits.maxOrdersPerMonth, 500);

  await assert.rejects(
    ctx.service.createPlan(ctx.admin.id, { slug: "starter", name: "Dup" }),
    /already exists/,
  );
  const custom = await ctx.service.createPlan(ctx.admin.id, {
    slug: "tiny",
    name: "Tiny",
    limits: { maxDrivers: 1, maxOrdersPerMonth: 2, maxStaffSeats: 1 },
  });
  assert.equal(custom.pricePlaceholder, true);
});

test("signup: merchant + manager + trial on default plan; duplicate email rejected", async () => {
  const ctx = await setup();
  const { merchant, manager, subscription } = await ctx.service.signupMerchant({
    merchantName: "متجر النور",
    managerName: "سارة",
    email: "Sara@Shop.example",
  });
  assert.equal(merchant.origin, "self_service");
  assert.equal(merchant.status, "active");
  assert.equal(manager.role, "merchant_manager");
  assert.equal(manager.email, "sara@shop.example");
  assert.equal(manager.emailVerified, false);
  assert.equal(subscription.status, "trial");
  assert.equal(subscription.planId, "plan-starter");
  assert.equal(subscription.trialEndsAt, "2026-12-28T08:00:00.000Z");
  assert.equal(subscription.currentPeriodEnd, subscription.trialEndsAt);

  await assert.rejects(
    ctx.service.signupMerchant({
      merchantName: "Other",
      managerName: "Other",
      email: "sara@shop.example",
    }),
    /already in use/,
  );
  assert.equal((await ctx.repo.listMerchants()).length, 1);
});

test("email verification gate: self-service only, configurable", async () => {
  const ctx = await setup();
  const { merchant, manager } = await ctx.service.signupMerchant({
    merchantName: "Shop",
    managerName: "Owner",
    email: "owner@shop.example",
  });
  await assert.rejects(
    ctx.service.createOrder(manager.id, merchant.id, orderInput()),
    (error: any) => {
      assert.equal(error.code, "EMAIL_NOT_VERIFIED");
      assert.ok(error.messageAr.length > 0);
      return true;
    },
  );
  await ctx.service.markEmailVerified(manager.id);
  const order = await ctx.service.createOrder(manager.id, merchant.id, orderInput());
  assert.equal(order.status, "new");

  // Admin-onboarded pilot merchant: unverified manager is not gated.
  const pilot = await ctx.service.createMerchant(ctx.admin.id, { name: "Pilot" });
  const pilotManager = await ctx.service.createUser(ctx.admin.id, pilot.id, {
    name: "Pilot Manager",
    email: "pilot@example.com",
    role: "merchant_manager",
  });
  await ctx.service.createOrder(pilotManager.id, pilot.id, orderInput());

  // Gate can be disabled by configuration.
  const open = await setup({ requireVerifiedEmailForOrders: false });
  const openSignup = await open.service.signupMerchant({
    merchantName: "Open",
    managerName: "Owner",
    email: "open@shop.example",
  });
  await open.service.createOrder(
    openSignup.manager.id,
    openSignup.merchant.id,
    orderInput(),
  );
});

test("usage counting is exact and limits block orders/drivers/staff", async () => {
  const ctx = await setup();
  const { merchant, manager } = await signupVerified(ctx);
  const tiny = await ctx.service.createPlan(ctx.admin.id, {
    slug: "tiny",
    name: "Tiny",
    limits: { maxDrivers: 1, maxOrdersPerMonth: 2, maxStaffSeats: 2 },
  });
  await ctx.service.changePlan(ctx.admin.id, merchant.id, { planId: tiny.id });

  await ctx.service.createOrder(manager.id, merchant.id, orderInput());
  const second = await ctx.service.createOrder(manager.id, merchant.id, orderInput());
  // Cancelled orders still count toward the monthly limit.
  await ctx.service.advanceOrderStatus(manager.id, merchant.id, second.id, "cancelled");
  await assert.rejects(
    ctx.service.createOrder(manager.id, merchant.id, orderInput()),
    (error: any) => {
      assert.equal(error.code, "PLAN_LIMIT_EXCEEDED");
      assert.deepEqual(error.details, { resource: "orders", limit: 2, usage: 2 });
      assert.match(error.messageAr, /حد باقتك/);
      return true;
    },
  );

  await ctx.service.createDriver(manager.id, merchant.id, {
    name: "D1",
    email: "d1@shop.example",
    phone: "0500000001",
  });
  await assert.rejects(
    ctx.service.createDriver(manager.id, merchant.id, {
      name: "D2",
      email: "d2@shop.example",
      phone: "0500000002",
    }),
    (error: any) => error.code === "PLAN_LIMIT_EXCEEDED" && error.details.resource === "drivers",
  );

  // Manager already occupies 1 of 2 seats.
  await ctx.service.createUser(manager.id, merchant.id, {
    name: "Staff",
    email: "staff@shop.example",
    role: "merchant_staff",
  });
  await assert.rejects(
    ctx.service.createUser(manager.id, merchant.id, {
      name: "Staff 2",
      email: "staff2@shop.example",
      role: "merchant_staff",
    }),
    (error: any) => error.code === "PLAN_LIMIT_EXCEEDED" && error.details.resource === "staffSeats",
  );

  const view = await ctx.service.getMerchantSubscription(manager.id, merchant.id);
  assert.equal(view.usage.ordersThisPeriod, 2);
  assert.equal(view.usage.activeDrivers, 1);
  assert.equal(view.usage.staffSeats, 2);
  assert.equal(view.plan.slug, "tiny");
});

test("merchant without subscription is unrestricted (pilot)", async () => {
  const ctx = await setup();
  const merchant = await ctx.service.createMerchant(ctx.admin.id, { name: "Pilot" });
  const manager = await ctx.service.createUser(ctx.admin.id, merchant.id, {
    name: "Manager",
    email: "manager@pilot.example",
    role: "merchant_manager",
  });
  for (let i = 0; i < 5; i++) {
    await ctx.service.createOrder(manager.id, merchant.id, orderInput());
  }
  const view = await ctx.service.getMerchantSubscription(manager.id, merchant.id);
  assert.equal(view.subscription, null);
  assert.equal(view.usage.ordersThisPeriod, 5);
});

test("trial expiry: lazy transition to past_due, invoice issued, payment reactivates", async () => {
  const ctx = await setup({ vatRateBps: 1500 });
  const { merchant, manager, subscription } = await signupVerified(ctx);
  await ctx.service.updatePlan(ctx.admin.id, "plan-starter", {
    monthlyPriceMinor: 10000,
  });
  await ctx.service.createOrder(manager.id, merchant.id, orderInput());

  // Day after the 14-day trial ends.
  ctx.setClock("2026-12-29T08:00:00.000Z");
  const view = await ctx.service.getMerchantSubscription(manager.id, merchant.id);
  assert.equal(view.subscription.status, "past_due");
  assert.equal(view.subscription.currentPeriodStart, "2026-12-28T08:00:00.000Z");
  assert.equal(view.subscription.currentPeriodEnd, "2027-01-28T08:00:00.000Z");

  await assert.rejects(
    ctx.service.createOrder(manager.id, merchant.id, orderInput()),
    (error: any) => error.code === "SUBSCRIPTION_INACTIVE",
  );

  // The lazy transition generated exactly one issued invoice.
  const invoices = await ctx.service.listMerchantInvoices(manager.id, merchant.id);
  assert.equal(invoices.length, 1);
  const invoice = invoices[0];
  assert.equal(invoice.status, "issued");
  assert.equal(invoice.number, "INV-202612-0001");
  assert.equal(invoice.subtotalMinor, 10000);
  assert.equal(invoice.vatRateBps, 1500);
  assert.equal(invoice.vatMinor, 1500);
  assert.equal(invoice.totalMinor, 11500);
  assert.equal(invoice.periodStart, "2026-12-28T08:00:00.000Z");

  const paid = await ctx.service.recordInvoicePayment(ctx.admin.id, invoice.id, {
    method: "manual_transfer",
    reference: "TRX-1",
  });
  assert.equal(paid.status, "paid");
  assert.equal(paid.paymentReference, "TRX-1");

  const after = await ctx.service.getMerchantSubscription(manager.id, merchant.id);
  assert.equal(after.subscription.status, "active");
  await ctx.service.createOrder(manager.id, merchant.id, orderInput());
  assert.equal(subscription.status, "trial"); // original snapshot untouched
});

test("sweep is idempotent and invoices each elapsed period once", async () => {
  const ctx = await setup();
  const { merchant } = await signupVerified(ctx);
  ctx.setClock("2027-03-01T08:00:00.000Z"); // trial + 2 periods elapsed
  const first = await ctx.service.sweepSubscriptions(ctx.admin.id);
  assert.equal(first.checked, 1);
  assert.equal(first.changed, 1);
  const invoices = await ctx.repo.listInvoicesByMerchant(merchant.id);
  // Periods starting 2026-12-28, 2027-01-28, 2027-02-28.
  assert.equal(invoices.length, 3);
  assert.deepEqual(
    invoices.map((i: any) => i.periodStart.slice(0, 10)),
    ["2026-12-28", "2027-01-28", "2027-02-28"],
  );
  const second = await ctx.service.sweepSubscriptions(ctx.admin.id);
  assert.equal(second.changed, 0);
  assert.equal((await ctx.repo.listInvoicesByMerchant(merchant.id)).length, 3);
});

test("plan change is proration-free: period unchanged, next invoice new price", async () => {
  const ctx = await setup();
  const { merchant, subscription } = await signupVerified(ctx);
  await ctx.service.updatePlan(ctx.admin.id, "plan-growth", {
    monthlyPriceMinor: 20000,
  });
  ctx.setClock("2026-12-20T08:00:00.000Z");
  const changed = await ctx.service.changePlan(ctx.admin.id, merchant.id, {
    planId: "plan-growth",
  });
  assert.equal(changed.planId, "plan-growth");
  assert.equal(changed.status, "trial");
  assert.equal(changed.currentPeriodStart, subscription.currentPeriodStart);
  assert.equal(changed.currentPeriodEnd, subscription.currentPeriodEnd);
  assert.equal(changed.trialEndsAt, subscription.trialEndsAt);

  ctx.setClock("2026-12-29T08:00:00.000Z");
  await ctx.service.sweepSubscriptions(ctx.admin.id);
  const [invoice] = await ctx.repo.listInvoicesByMerchant(merchant.id);
  assert.equal(invoice.planId, "plan-growth");
  assert.equal(invoice.subtotalMinor, 20000);
  assert.equal(invoice.vatMinor, 0); // VAT placeholder default
});

test("extend trial, cancel at period end, reactivate", async () => {
  const ctx = await setup();
  const { merchant, manager } = await signupVerified(ctx);
  const extended = await ctx.service.extendTrial(ctx.admin.id, merchant.id, {
    days: 7,
  });
  assert.equal(extended.trialEndsAt, "2027-01-04T08:00:00.000Z");

  const cancelling = await ctx.service.cancelSubscription(ctx.admin.id, merchant.id);
  assert.equal(cancelling.status, "trial");
  assert.equal(cancelling.cancelAtPeriodEnd, true);
  // Access continues until period end.
  await ctx.service.createOrder(manager.id, merchant.id, orderInput());

  ctx.setClock("2027-01-05T08:00:00.000Z");
  await ctx.service.sweepSubscriptions(ctx.admin.id);
  const view = await ctx.service.getMerchantSubscription(manager.id, merchant.id);
  assert.equal(view.subscription.status, "cancelled");
  assert.equal((await ctx.repo.listInvoicesByMerchant(merchant.id)).length, 0);
  await assert.rejects(
    ctx.service.createOrder(manager.id, merchant.id, orderInput()),
    (error: any) => error.code === "SUBSCRIPTION_INACTIVE",
  );

  const reactivated = await ctx.service.reactivateSubscription(ctx.admin.id, merchant.id);
  assert.equal(reactivated.status, "active");
  assert.equal(reactivated.currentPeriodStart, "2027-01-05T08:00:00.000Z");
  await ctx.service.createOrder(manager.id, merchant.id, orderInput());
});

test("suspend blocks new orders, preserves data + read grace, admin keeps access, audit logged (D-066)", async () => {
  const ctx = await setup();
  const { merchant, manager } = await signupVerified(ctx);
  const order = await ctx.service.createOrder(manager.id, merchant.id, orderInput());

  await assert.rejects(
    ctx.service.suspendMerchant(manager.id, merchant.id),
    /platform admin/,
  );
  const suspended = await ctx.service.suspendMerchant(ctx.admin.id, merchant.id, {
    reason: "عدم السداد",
  });
  assert.equal(suspended.status, "suspended");
  assert.equal(suspended.suspensionReason, "عدم السداد");

  await assert.rejects(
    ctx.service.createOrder(manager.id, merchant.id, orderInput()),
    (error: any) => error.code === "MERCHANT_SUSPENDED",
  );
  // D-066 read/export grace: members can still see and export data.
  assert.equal((await ctx.service.listOrders(manager.id, merchant.id)).length, 1);
  assert.equal((await ctx.service.exportOrders(manager.id, merchant.id)).length, 1);

  // Admin console still sees everything; data preserved.
  const view = await ctx.service.adminGetMerchant(ctx.admin.id, merchant.id);
  assert.equal(view.ordersTotal, 1);
  assert.equal(view.merchant.status, "suspended");

  await ctx.service.reactivateMerchant(ctx.admin.id, merchant.id);
  const orders = await ctx.service.listOrders(manager.id, merchant.id);
  assert.equal(orders.length, 1);
  assert.equal(orders[0].id, order.id);

  const audit = await ctx.service.adminListAudit(ctx.admin.id, merchant.id);
  assert.deepEqual(
    audit.map((a: any) => a.action),
    ["merchant_suspended", "merchant_reactivated"],
  );
});

test("suspended merchant (D-066): in-flight completes/returns, new orders blocked, export grace", async () => {
  const ctx = await setup();
  const { merchant, manager } = await signupVerified(ctx);
  const driver = await ctx.service.createDriver(manager.id, merchant.id, {
    name: "Driver",
    email: "driver@shop.example",
    phone: "0500000001",
  });
  const cod = { ...orderInput(), codAmountMinor: 15000 };
  const inTransit = async () => {
    const order = await ctx.service.createOrder(manager.id, merchant.id, cod);
    await ctx.service.assignOrder(manager.id, merchant.id, order.id, driver.id);
    await ctx.service.advanceOrderStatus(driver.userId, merchant.id, order.id, "picked_up");
    await ctx.service.advanceOrderStatus(driver.userId, merchant.id, order.id, "in_transit");
    return order;
  };
  const toDeliver = await inTransit();
  const toReturn = await inTransit();
  const toFail = await inTransit();
  const unassigned = await ctx.service.createOrder(manager.id, merchant.id, cod);
  const { secret } = await ctx.service.createApiKey(manager.id, merchant.id, {
    name: "store",
    scopes: ["orders:write", "orders:read"],
  });

  await ctx.service.suspendMerchant(ctx.admin.id, merchant.id, { reason: "مراجعة" });

  // NEW business is refused on every creation path.
  const suspended = (error: any) => error.code === "MERCHANT_SUSPENDED";
  await assert.rejects(ctx.service.createOrder(manager.id, merchant.id, cod), suspended);
  await assert.rejects(
    ctx.service.importOrders(manager.id, merchant.id, "customerName,customerPhone,pickupAddress,dropoffAddress\nA,0555555555,X,Y"),
    suspended,
  );
  const apiKey = await ctx.service.authenticateApiKey(secret);
  assert.ok(apiKey);
  await assert.rejects(ctx.service.apiCreateOrder(apiKey, cod), suspended);
  // Administration stays blocked too.
  await assert.rejects(
    ctx.service.createDriver(manager.id, merchant.id, {
      name: "Late",
      email: "late@shop.example",
      phone: "0500000002",
    }),
    suspended,
  );
  await assert.rejects(
    ctx.service.updateMerchantSettings(manager.id, merchant.id, { city: "الرياض" }),
    suspended,
  );

  // In-flight work completes safely: assign existing, fail, deliver
  // (partial COD -> visible debt), return + confirm receipt.
  await ctx.service.assignOrder(manager.id, merchant.id, unassigned.id, driver.id);
  const today = await ctx.service.listDriverToday(driver.userId);
  assert.ok(today.orders.some((o: any) => o.id === toDeliver.id));
  await ctx.service.advanceOrderStatus(driver.userId, merchant.id, toFail.id, "failed", {
    reasonCode: "customer_no_answer",
  });
  const delivered = await ctx.service.deliverOrder(driver.userId, merchant.id, toDeliver.id, {
    proof: { type: "confirmation_code", code: "123456" },
    collectedMinor: 10000,
    allowPartial: true,
  });
  assert.equal(delivered.order.status, "delivered");
  assert.equal(delivered.cod.outstandingMinor, 5000);
  const orderReturn = await ctx.service.markOrderReturned(
    driver.userId,
    merchant.id,
    toReturn.id,
    { reasonCode: "customer_refused" },
  );
  const confirmed = await ctx.service.confirmReturnReceipt(
    manager.id,
    merchant.id,
    orderReturn.id,
    {},
  );
  assert.ok(confirmed.receivedBackAt);

  // Money wind-down: debt collection and COD handover still record.
  const debt = await ctx.service.recordDebtCollection(manager.id, merchant.id, toDeliver.id, {
    amountMinor: 5000,
    collectedBy: "manager",
  });
  assert.equal(debt.amountMinor, 5000);
  const handover = await ctx.service.recordCodHandover(manager.id, merchant.id, driver.id, {
    amountMinor: 10000,
  });
  assert.equal(handover.amountMinor, 10000);
  await ctx.service.acknowledgeCodHandover(driver.userId, merchant.id, handover.id);

  // Read/export grace for members and integration keys.
  assert.equal((await ctx.service.listOrders(manager.id, merchant.id)).length, 4);
  assert.equal((await ctx.service.exportOrders(manager.id, merchant.id)).length, 4);
  assert.ok((await ctx.service.exportSettlements(manager.id, merchant.id)).length >= 1);
  const bundle = await ctx.service.exportMerchantData(manager.id, merchant.id);
  assert.equal(bundle.orders.length, 4);
  assert.equal((await ctx.service.apiListOrders(apiKey)).length, 4);
  assert.equal((await ctx.service.dailyReport(manager.id, merchant.id)).ordersCreated, 4);
});

test("invoices: draft/issue/pay/void rules and manual payment audit", async () => {
  const ctx = await setup();
  const { merchant, manager } = await signupVerified(ctx);
  const draft = await ctx.service.generateInvoice(ctx.admin.id, merchant.id, {
    draft: true,
  });
  assert.equal(draft.status, "draft");
  // Idempotent per period.
  const again = await ctx.service.generateInvoice(ctx.admin.id, merchant.id, {});
  assert.equal(again.id, draft.id);
  await assert.rejects(
    ctx.service.recordInvoicePayment(ctx.admin.id, draft.id, {}),
    /Issue the invoice/,
  );
  const issued = await ctx.service.issueInvoice(ctx.admin.id, draft.id);
  assert.equal(issued.status, "issued");
  assert.ok(issued.dueAt);
  const paid = await ctx.service.recordInvoicePayment(ctx.admin.id, draft.id, {});
  assert.equal(paid.paymentMethod, "manual_transfer");
  await assert.rejects(
    ctx.service.voidInvoice(ctx.admin.id, draft.id),
    /cannot be voided/,
  );
  await assert.rejects(
    ctx.service.recordInvoicePayment(ctx.admin.id, draft.id, {}),
    /already paid/,
  );
  // Merchant of another tenant cannot read it.
  const other = await signupVerified(ctx, "other@shop.example");
  await assert.rejects(
    ctx.service.getMerchantInvoice(other.manager.id, other.merchant.id, draft.id),
    /different merchant/,
  );
  assert.equal(manager.role, "merchant_manager");
});

test("admin console: totals and merchant views; non-admin rejected", async () => {
  const ctx = await setup();
  const a = await signupVerified(ctx, "a@shop.example");
  await ctx.service.createOrder(a.manager.id, a.merchant.id, orderInput());
  const pilot = await ctx.service.createMerchant(ctx.admin.id, { name: "Pilot" });
  await ctx.service.suspendMerchant(ctx.admin.id, pilot.id, {});

  await assert.rejects(ctx.service.platformTotals(a.manager.id), /platform admin/);
  await assert.rejects(ctx.service.adminListMerchants(a.manager.id), /platform admin/);

  const totals = await ctx.service.platformTotals(ctx.admin.id);
  assert.equal(totals.merchantsTotal, 2);
  assert.equal(totals.merchantsActive, 1);
  assert.equal(totals.merchantsSuspended, 1);
  assert.equal(totals.ordersTotal, 1);
  assert.equal(totals.subscriptionsByStatus.trial, 1);
  assert.equal(totals.monthlyRecurringMinor, 0);

  const views = await ctx.service.adminListMerchants(ctx.admin.id);
  assert.equal(views.length, 2);
  const pilotView = views.find((v: any) => v.merchant.id === pilot.id);
  assert.equal(pilotView.subscription, null);
});

test("merchant settings: profile, logo validation, notification toggles apply", async () => {
  const ctx = await setup();
  const { merchant, manager } = await signupVerified(ctx);
  const updated = await ctx.service.updateMerchantSettings(manager.id, merchant.id, {
    name: "متجر النور الجديد",
    phone: "0551234567",
    city: "الرياض",
    logoUrl: "https://example.com/logo.png",
    notificationPreferences: { customerOrderUpdates: false },
  });
  assert.equal(updated.name, "متجر النور الجديد");
  assert.equal(updated.profile.city, "الرياض");
  assert.equal(updated.notificationPreferences.customerOrderUpdates, false);
  assert.equal(updated.notificationPreferences.merchantOutcomeAlerts, true);

  await assert.rejects(
    ctx.service.updateMerchantSettings(manager.id, merchant.id, {
      logoUrl: "http://insecure.example/logo.png",
    }),
    /https/,
  );
  await assert.rejects(
    ctx.service.updateMerchantSettings(manager.id, merchant.id, {
      notificationPreferences: { bogus: true } as any,
    }),
    /Unknown notification preference/,
  );

  // Customer notifications suppressed; merchant alerts still queued.
  const order = await ctx.service.createOrder(manager.id, merchant.id, orderInput());
  let notifications = await ctx.repo.listNotificationsByMerchant(merchant.id);
  assert.equal(notifications.filter((n: any) => n.recipientType === "customer").length, 0);
  const driver = await ctx.service.createDriver(manager.id, merchant.id, {
    name: "D",
    email: "d@shop.example",
    phone: "0500000009",
  });
  await ctx.service.assignOrder(manager.id, merchant.id, order.id, driver.id);
  await ctx.service.advanceOrderStatus(driver.userId, merchant.id, order.id, "picked_up");
  await ctx.service.advanceOrderStatus(driver.userId, merchant.id, order.id, "in_transit");
  await ctx.service.deliverOrder(driver.userId, merchant.id, order.id, {
    proof: { type: "confirmation_code", code: "123456" },
  });
  notifications = await ctx.repo.listNotificationsByMerchant(merchant.id);
  assert.equal(notifications.filter((n: any) => n.recipientType === "customer").length, 0);
  assert.ok(notifications.some((n: any) => n.recipientType === "merchant" && n.templateKey === "order_delivered"));
});

test("sqlite: commercial entities persist and pre-Phase-F audit table migrates", async () => {
  const { DatabaseSync } = await import("node:sqlite");
  const { SqliteRepository } = await import("../src/sqlite-repository.ts");
  const db = new DatabaseSync(":memory:");
  // Simulate a pre-Phase-F database: audit merchant_id NOT NULL.
  db.exec(`
    CREATE TABLE audit_entries (
      seq INTEGER PRIMARY KEY AUTOINCREMENT,
      id TEXT NOT NULL UNIQUE,
      merchant_id TEXT NOT NULL,
      payload TEXT NOT NULL
    );
    INSERT INTO audit_entries (id, merchant_id, payload) VALUES
      ('old-1', 'm-old', '{"id":"old-1","merchantId":"m-old","actorId":"u1","action":"cod_collected","orderId":null,"driverId":null,"amountMinor":100,"note":null,"at":"2026-12-01T00:00:00.000Z"}');
  `);
  const repo = new SqliteRepository(db);
  let seq = 0;
  const service = new LogisticsService(repo, {
    idGen: () => `sq-${++seq}`,
    now: () => "2026-12-14T08:00:00.000Z",
  });
  const admin = await service.bootstrapPlatformAdmin({
    name: "Admin",
    email: "admin@sqlite.example",
  });
  // Plan creation writes a platform-level audit entry (merchantId null).
  await service.createPlan(admin.id, { slug: "sqlite-plan", name: "SQLite" });
  const { merchant, subscription } = await service.signupMerchant({
    merchantName: "Shop",
    managerName: "Owner",
    email: "owner@sqlite.example",
  });
  const invoice = await service.generateInvoice(admin.id, merchant.id, {});
  assert.equal(invoice.number, "INV-202612-0001");

  // Reopen on the same database: everything is still there.
  const repo2 = new SqliteRepository(db);
  assert.equal((await repo2.listPlans()).length, 4);
  assert.equal(
    (await repo2.getSubscriptionByMerchant(merchant.id))?.id,
    subscription.id,
  );
  assert.equal((await repo2.listInvoicesByMerchant(merchant.id)).length, 1);
  const audit = await repo2.listAuditEntries();
  assert.equal(audit[0].id, "old-1"); // pre-migration row preserved
  assert.ok(audit.some((a: any) => a.action === "plan_created" && a.merchantId === null));
  db.close();
});
