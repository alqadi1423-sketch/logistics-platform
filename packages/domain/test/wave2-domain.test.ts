import assert from "node:assert/strict";
import { test } from "node:test";
import { InMemoryRepository } from "../src/repository.ts";
import { LogisticsService, invoiceBalanceMinor } from "../src/services.ts";
import { SqliteRepository } from "../src/sqlite-repository.ts";
import { paginateByCursor } from "../src/pagination.ts";

/**
 * Wave 2 domain: G-22 audit chain, G-23 pagination, G-28
 * scheduling/zones/capacity/SLA, G-29 billing, G-30 retention and
 * data rights, return disposition.
 */

async function setup(repo: any = new InMemoryRepository()) {
  let seq = 0;
  let clock = "2026-12-14T08:00:00.000Z";
  const service = new LogisticsService(repo, {
    idGen: () => `id-${++seq}`,
    now: () => clock,
    trackingTokenGen: () => `token-${++seq}-unguessable`,
    confirmationCodeGen: () => "123456",
  });
  const admin = await service.bootstrapPlatformAdmin({
    name: "Admin",
    email: "admin@example.com",
  });
  const merchantA = await service.createMerchant(admin.id, { name: "Store A" });
  const merchantB = await service.createMerchant(admin.id, { name: "Store B" });
  const managerA = await service.createUser(admin.id, merchantA.id, {
    name: "Manager A",
    email: "manager-a@example.com",
    role: "merchant_manager",
  });
  const staffA = await service.createUser(managerA.id, merchantA.id, {
    name: "Staff A",
    email: "staff-a@example.com",
    role: "merchant_staff",
  });
  const driverA = await service.createDriver(managerA.id, merchantA.id, {
    name: "Driver A",
    email: "driver-a@example.com",
    phone: "0500000001",
  });
  const driverA2 = await service.createDriver(managerA.id, merchantA.id, {
    name: "Driver A2",
    email: "driver-a2@example.com",
    phone: "0500000003",
  });
  const managerB = await service.createUser(admin.id, merchantB.id, {
    name: "Manager B",
    email: "manager-b@example.com",
    role: "merchant_manager",
  });
  const driverB = await service.createDriver(managerB.id, merchantB.id, {
    name: "Driver B",
    email: "driver-b@example.com",
    phone: "0500000002",
  });
  return {
    repo,
    service,
    admin,
    merchantA,
    merchantB,
    managerA,
    staffA,
    driverA,
    driverA2,
    managerB,
    driverB,
    setClock: (iso: string) => {
      clock = iso;
    },
  };
}

type Ctx = Awaited<ReturnType<typeof setup>>;

function orderInput(extra: Record<string, unknown> = {}) {
  return {
    customerName: "Customer",
    customerPhone: "0555555555",
    pickupAddress: "Store, Riyadh",
    dropoffAddress: "Home, Riyadh",
    items: [{ description: "Box", quantity: 1 }],
    codAmountMinor: 1000,
    ...extra,
  } as any;
}

async function create(ctx: Ctx, extra: Record<string, unknown> = {}) {
  return ctx.service.createOrder(ctx.managerA.id, ctx.merchantA.id, orderInput(extra));
}

test("G-28 scheduling fields validated and normalized; defaults applied", async () => {
  const ctx = await setup();
  const zone = await ctx.service.createZone(ctx.managerA.id, ctx.merchantA.id, {
    name: "North",
  });
  const order = await create(ctx, {
    deliveryWindowStart: "2026-12-15T09:00:00+03:00",
    deliveryWindowEnd: "2026-12-15T12:00:00+03:00",
    priority: "urgent",
    slaDueAt: "2026-12-15T12:00:00+03:00",
    zoneId: zone.id,
  });
  assert.equal(order.deliveryWindowStart, "2026-12-15T06:00:00.000Z");
  assert.equal(order.priority, "urgent");
  assert.equal(order.zoneId, zone.id);
  const plain = await create(ctx);
  assert.equal(plain.priority, "normal");
  assert.equal(plain.zoneId, null);
  assert.equal(plain.slaDueAt, null);

  await assert.rejects(
    create(ctx, {
      deliveryWindowStart: "2026-12-15T12:00:00.000Z",
      deliveryWindowEnd: "2026-12-15T09:00:00.000Z",
    }),
    /deliveryWindowEnd must be after/,
  );
  await assert.rejects(create(ctx, { priority: "whenever" }), /priority/);
  await assert.rejects(create(ctx, { slaDueAt: "tomorrow" }), /slaDueAt/);
  await assert.rejects(create(ctx, { zoneId: "missing" }), /Zone .* not found/);
  // Cross-tenant zone is refused.
  const zoneB = await ctx.service.createZone(ctx.managerB.id, ctx.merchantB.id, {
    name: "South",
  });
  await assert.rejects(
    create(ctx, { zoneId: zoneB.id }),
    /different merchant/,
  );
  // Inactive zone cannot take new orders.
  await ctx.service.updateZone(ctx.managerA.id, ctx.merchantA.id, zone.id, {
    active: false,
  });
  await assert.rejects(create(ctx, { zoneId: zone.id }), /inactive/);
});

test("G-28 orderNumber sequential per merchant across create/import/api", async () => {
  const ctx = await setup();
  const a1 = await create(ctx);
  const a2 = await create(ctx);
  const b1 = await ctx.service.createOrder(
    ctx.managerB.id,
    ctx.merchantB.id,
    orderInput(),
  );
  assert.deepEqual([a1.orderNumber, a2.orderNumber, b1.orderNumber], [1, 2, 1]);

  const csv = [
    "customerName,customerPhone,pickupAddress,dropoffAddress,itemDescription,priority",
    "C1,0555555555,Store,Home,Box,high",
    "C2,0555555556,Store,Home,Box,low",
  ].join("\n");
  const imported = await ctx.service.importOrders(
    ctx.managerA.id,
    ctx.merchantA.id,
    csv,
  );
  const importedOrders = await Promise.all(
    imported.orderIds.map((id) =>
      ctx.service.getOrder(ctx.managerA.id, ctx.merchantA.id, id),
    ),
  );
  assert.deepEqual(
    importedOrders.map((o) => o.orderNumber),
    [3, 4],
  );
  assert.equal(importedOrders[0].priority, "high");

  const { apiKey } = await ctx.service.createApiKey(
    ctx.managerA.id,
    ctx.merchantA.id,
    { name: "store", scopes: ["orders:write"] },
  );
  const viaApi = await ctx.service.apiCreateOrder(apiKey, orderInput());
  assert.equal(viaApi.orderNumber, 5);

  // Concurrent creates never share a number.
  const many = await Promise.all(
    Array.from({ length: 10 }, () => create(ctx)),
  );
  assert.equal(new Set(many.map((o) => o.orderNumber)).size, 10);
});

test("G-28 zones CRUD: manager only, unique names, referenced delete refused", async () => {
  const ctx = await setup();
  await assert.rejects(
    ctx.service.createZone(ctx.staffA.id, ctx.merchantA.id, { name: "X" }),
    /manager/,
  );
  const zone = await ctx.service.createZone(ctx.managerA.id, ctx.merchantA.id, {
    name: "North",
    description: "Northern districts",
  });
  await assert.rejects(
    ctx.service.createZone(ctx.managerA.id, ctx.merchantA.id, { name: "north" }),
    /already exists/,
  );
  assert.equal(
    (await ctx.service.listZones(ctx.staffA.id, ctx.merchantA.id)).length,
    1,
  );
  await assert.rejects(
    ctx.service.listZones(ctx.managerB.id, ctx.merchantA.id),
    /does not belong/,
  );
  const renamed = await ctx.service.updateZone(
    ctx.managerA.id,
    ctx.merchantA.id,
    zone.id,
    { name: "North Riyadh" },
  );
  assert.equal(renamed.name, "North Riyadh");
  // Referenced by an order: delete refused, deactivate works.
  await create(ctx, { zoneId: zone.id });
  await assert.rejects(
    ctx.service.deleteZone(ctx.managerA.id, ctx.merchantA.id, zone.id),
    /deactivate/,
  );
  const spare = await ctx.service.createZone(ctx.managerA.id, ctx.merchantA.id, {
    name: "Spare",
  });
  await ctx.service.deleteZone(ctx.managerA.id, ctx.merchantA.id, spare.id);
  assert.equal(
    (await ctx.service.listZones(ctx.managerA.id, ctx.merchantA.id)).length,
    1,
  );
});

test("G-28 driver capacity and zone match enforced on assignment", async () => {
  const ctx = await setup();
  const north = await ctx.service.createZone(ctx.managerA.id, ctx.merchantA.id, {
    name: "North",
  });
  const south = await ctx.service.createZone(ctx.managerA.id, ctx.merchantA.id, {
    name: "South",
  });
  await ctx.service.updateDriverCapacity(
    ctx.managerA.id,
    ctx.merchantA.id,
    ctx.driverA.id,
    { maxActiveOrders: 2, zoneIds: [north.id] },
  );
  const o1 = await create(ctx, { zoneId: north.id });
  const o2 = await create(ctx, { zoneId: north.id });
  const o3 = await create(ctx, { zoneId: north.id });
  const southOrder = await create(ctx, { zoneId: south.id });
  await assert.rejects(
    ctx.service.assignOrder(ctx.managerA.id, ctx.merchantA.id, southOrder.id, ctx.driverA.id),
    (error: any) => error.code === "DRIVER_ZONE_MISMATCH",
  );
  await ctx.service.assignOrder(ctx.managerA.id, ctx.merchantA.id, o1.id, ctx.driverA.id);
  await ctx.service.assignOrder(ctx.managerA.id, ctx.merchantA.id, o2.id, ctx.driverA.id);
  await assert.rejects(
    ctx.service.assignOrder(ctx.managerA.id, ctx.merchantA.id, o3.id, ctx.driverA.id),
    (error: any) => error.code === "DRIVER_AT_CAPACITY",
  );
  // Unzoned order to a zoned driver is fine once capacity frees up;
  // a driver with no zones serves everywhere.
  await ctx.service.unassignOrder(ctx.managerA.id, ctx.merchantA.id, o2.id);
  const unzoned = await create(ctx);
  await ctx.service.assignOrder(ctx.managerA.id, ctx.merchantA.id, unzoned.id, ctx.driverA.id);
  await ctx.service.assignOrder(ctx.managerA.id, ctx.merchantA.id, southOrder.id, ctx.driverA2.id);
  // Cross-tenant zone in capacity update refused.
  const zoneB = await ctx.service.createZone(ctx.managerB.id, ctx.merchantB.id, {
    name: "B zone",
  });
  await assert.rejects(
    ctx.service.updateDriverCapacity(ctx.managerA.id, ctx.merchantA.id, ctx.driverA.id, {
      zoneIds: [zoneB.id],
    }),
    /different merchant/,
  );
  await assert.rejects(
    ctx.service.updateDriverCapacity(ctx.managerA.id, ctx.merchantA.id, ctx.driverA.id, {
      maxActiveOrders: 0,
    }),
    /maxActiveOrders/,
  );
});

test("G-28 bulk assign/reassign reports per-order results", async () => {
  const ctx = await setup();
  await ctx.service.updateDriverCapacity(
    ctx.managerA.id,
    ctx.merchantA.id,
    ctx.driverA.id,
    { maxActiveOrders: 1 },
  );
  const o1 = await create(ctx);
  const o2 = await create(ctx);
  const o3 = await create(ctx);
  const results = await ctx.service.bulkAssignOrders(
    ctx.managerA.id,
    ctx.merchantA.id,
    [
      { orderId: o1.id, driverId: ctx.driverA.id },
      { orderId: o2.id, driverId: ctx.driverA.id }, // capacity
      { orderId: o3.id, driverId: ctx.driverB.id }, // cross-tenant
      { orderId: "missing", driverId: ctx.driverA2.id },
    ],
  );
  assert.deepEqual(
    results.map((r) => r.ok),
    [true, false, false, false],
  );
  assert.equal(results[1].errorCode, "DRIVER_AT_CAPACITY");
  assert.equal(
    (await ctx.service.getOrder(ctx.managerA.id, ctx.merchantA.id, o1.id)).status,
    "assigned",
  );
  // Bulk reassign moves o1 to driverA2; o2 (still new) fails.
  const moved = await ctx.service.bulkReassignOrders(
    ctx.managerA.id,
    ctx.merchantA.id,
    [
      { orderId: o1.id, driverId: ctx.driverA2.id },
      { orderId: o2.id, driverId: ctx.driverA2.id },
    ],
  );
  assert.deepEqual(
    moved.map((r) => r.ok),
    [true, false],
  );
  const after = await ctx.service.getOrder(ctx.managerA.id, ctx.merchantA.id, o1.id);
  assert.equal(after.driverId, ctx.driverA2.id);
  assert.equal(after.assignmentResponse, "pending");
});

test("G-28 driver accept/reject assignment", async () => {
  const ctx = await setup();
  const order = await create(ctx);
  await ctx.service.assignOrder(ctx.managerA.id, ctx.merchantA.id, order.id, ctx.driverA.id);
  await assert.rejects(
    ctx.service.respondToAssignment(ctx.driverA2.userId, ctx.merchantA.id, order.id, {
      response: "accepted",
    }),
    /assigned driver/,
  );
  const accepted = await ctx.service.respondToAssignment(
    ctx.driverA.userId,
    ctx.merchantA.id,
    order.id,
    { response: "accepted" },
  );
  assert.equal(accepted.assignmentResponse, "accepted");
  assert.equal(accepted.status, "assigned");

  const order2 = await create(ctx);
  await ctx.service.assignOrder(ctx.managerA.id, ctx.merchantA.id, order2.id, ctx.driverA.id);
  const rejected = await ctx.service.respondToAssignment(
    ctx.driverA.userId,
    ctx.merchantA.id,
    order2.id,
    { response: "rejected", note: "Vehicle issue" },
  );
  assert.equal(rejected.status, "new");
  assert.equal(rejected.driverId, null);
  assert.equal(rejected.assignmentResponse, "rejected");
  // Manager can assign it elsewhere afterwards.
  await ctx.service.assignOrder(ctx.managerA.id, ctx.merchantA.id, order2.id, ctx.driverA2.id);
});

test("G-28 SLA breaches list overdue non-terminal orders", async () => {
  const ctx = await setup();
  const breached = await create(ctx, { slaDueAt: "2026-12-14T07:00:00.000Z" });
  await create(ctx, { slaDueAt: "2026-12-15T07:00:00.000Z" });
  await create(ctx, {
    deliveryWindowStart: "2026-12-14T05:00:00.000Z",
    deliveryWindowEnd: "2026-12-14T06:00:00.000Z",
  });
  const breaches = await ctx.service.listSlaBreaches(
    ctx.managerA.id,
    ctx.merchantA.id,
  );
  assert.equal(breaches.length, 2);
  assert.equal(breaches[1].order.id, breached.id);
  assert.equal(breaches[1].overdueMinutes, 60);
  await assert.rejects(
    ctx.service.listSlaBreaches(ctx.driverA.userId, ctx.merchantA.id),
    /manager\/staff/,
  );
});

async function billingSetup() {
  const ctx = await setup();
  const plans = await ctx.service.listPlans();
  const starter = plans.find((p: any) => p.slug === "starter")!;
  await ctx.service.updatePlan(ctx.admin.id, starter.id, {
    monthlyPriceMinor: 10000,
  });
  const signup = await ctx.service.signupMerchant({
    merchantName: "Shop",
    managerName: "Owner",
    email: "owner@shop.example",
  });
  await ctx.service.markEmailVerified(signup.manager.id);
  return { ...ctx, merchant: signup.merchant, manager: signup.manager };
}

test("G-29 overlapping invoice periods rejected, adjacent allowed", async () => {
  const ctx = await billingSetup();
  const invoice = await ctx.service.generateInvoice(ctx.admin.id, ctx.merchant.id, {});
  assert.equal(invoice.totalMinor, 10000);
  // Exact same period stays idempotent.
  const again = await ctx.service.generateInvoice(ctx.admin.id, ctx.merchant.id, {});
  assert.equal(again.id, invoice.id);
  await assert.rejects(
    ctx.service.generateInvoice(ctx.admin.id, ctx.merchant.id, {
      periodStart: "2026-12-20T00:00:00.000Z",
      periodEnd: "2027-01-20T00:00:00.000Z",
    }),
    (error: any) => error.code === "INVOICE_PERIOD_OVERLAP",
  );
  // Adjacent period (starts at current period end) is allowed.
  const adjacent = await ctx.service.generateInvoice(ctx.admin.id, ctx.merchant.id, {
    periodStart: invoice.periodEnd,
    periodEnd: "2027-02-14T08:00:00.000Z",
    draft: true,
  });
  assert.equal(adjacent.status, "draft");
  // Voiding frees the period.
  await ctx.service.voidInvoice(ctx.admin.id, adjacent.id);
  const refilled = await ctx.service.generateInvoice(ctx.admin.id, ctx.merchant.id, {
    periodStart: invoice.periodEnd,
    periodEnd: "2027-02-14T08:00:00.000Z",
    draft: true,
  });
  assert.notEqual(refilled.id, adjacent.id);
});

test("G-29 partial payments, overpayment guard, credit notes", async () => {
  const ctx = await billingSetup();
  const invoice = await ctx.service.generateInvoice(ctx.admin.id, ctx.merchant.id, {});
  const partial = await ctx.service.recordInvoicePayment(ctx.admin.id, invoice.id, {
    amountMinor: 4000,
    reference: "TRX-1",
  });
  assert.equal(partial.status, "partially_paid");
  assert.equal(partial.amountPaidMinor, 4000);
  assert.equal(partial.payments?.length, 1);
  assert.equal(invoiceBalanceMinor(partial), 6000);
  await assert.rejects(
    ctx.service.recordInvoicePayment(ctx.admin.id, invoice.id, { amountMinor: 6001 }),
    (error: any) => error.code === "INVOICE_OVERPAYMENT",
  );
  await assert.rejects(
    ctx.service.voidInvoice(ctx.admin.id, invoice.id),
    /cannot be voided/,
  );
  const { creditNote, invoice: credited } = await ctx.service.createCreditNote(
    ctx.admin.id,
    invoice.id,
    { amountMinor: 2500, reason: "Service outage" },
  );
  assert.match(creditNote.number, /^CN-202612-0001$/);
  assert.equal(invoiceBalanceMinor(credited), 3500);
  assert.equal(credited.status, "partially_paid");
  await assert.rejects(
    ctx.service.createCreditNote(ctx.admin.id, invoice.id, {
      amountMinor: 3501,
      reason: "Too much",
    }),
    /balance/,
  );
  const paid = await ctx.service.recordInvoicePayment(ctx.admin.id, invoice.id, {
    amountMinor: 3500,
  });
  assert.equal(paid.status, "paid");
  assert.equal(paid.amountPaidMinor, 7500);
  assert.equal(paid.amountCreditedMinor, 2500);
  const notes = await ctx.service.listCreditNotes(
    ctx.manager.id,
    ctx.merchant.id,
  );
  assert.equal(notes.length, 1);
  await assert.rejects(
    ctx.service.listCreditNotes(ctx.managerB.id, ctx.merchant.id),
    /does not belong/,
  );
});

test("G-29 dunning sweep marks overdue and throttles reminders", async () => {
  const ctx = await billingSetup();
  const invoice = await ctx.service.generateInvoice(ctx.admin.id, ctx.merchant.id, {});
  // dueAt = periodStart + 7d = 2026-12-21; not yet overdue.
  let sweep = await ctx.service.sweepInvoiceDunning(ctx.admin.id);
  assert.deepEqual(sweep.markedOverdue, []);
  ctx.setClock("2026-12-22T08:00:00.000Z");
  sweep = await ctx.service.sweepInvoiceDunning(ctx.admin.id);
  assert.deepEqual(sweep.markedOverdue, [invoice.id]);
  assert.deepEqual(sweep.reminders, [invoice.id]);
  let stored = await ctx.service.getMerchantInvoice(
    ctx.manager.id,
    ctx.merchant.id,
    invoice.id,
  );
  assert.equal(stored.status, "overdue");
  assert.equal(stored.dunningReminderCount, 1);
  // Same day again: throttled.
  sweep = await ctx.service.sweepInvoiceDunning(ctx.admin.id);
  assert.deepEqual(sweep.reminders, []);
  // After the interval: another reminder, no re-marking.
  ctx.setClock("2026-12-26T08:00:00.000Z");
  sweep = await ctx.service.sweepInvoiceDunning(ctx.admin.id);
  assert.deepEqual(sweep.markedOverdue, []);
  assert.deepEqual(sweep.reminders, [invoice.id]);
  // Partial payment while overdue stays overdue until settled.
  const partial = await ctx.service.recordInvoicePayment(ctx.admin.id, invoice.id, {
    amountMinor: 1000,
  });
  assert.equal(partial.status, "overdue");
  const paid = await ctx.service.recordInvoicePayment(ctx.admin.id, invoice.id, {});
  assert.equal(paid.status, "paid");
  const audit = await ctx.service.adminListAudit(ctx.admin.id, ctx.merchant.id);
  assert.ok(audit.some((e: any) => e.action === "invoice_overdue"));
  assert.equal(
    audit.filter((e: any) => e.action === "invoice_dunning_reminder").length,
    2,
  );
});

test("G-22 audit hash chain verifies, detects tampering, tolerates legacy", async () => {
  const ctx = await setup();
  // Legacy unhashed entry inserted directly (pre-Wave-2 history).
  await ctx.repo.insertAuditEntry({
    id: "legacy-1",
    merchantId: ctx.merchantA.id,
    actorId: ctx.managerA.id,
    action: "cod_handed_over",
    orderId: null,
    driverId: null,
    amountMinor: 500,
    note: "legacy",
    at: "2026-12-01T08:00:00.000Z",
  });
  const zone = await ctx.service.createZone(ctx.managerA.id, ctx.merchantA.id, {
    name: "North",
  });
  await ctx.service.updateZone(ctx.managerA.id, ctx.merchantA.id, zone.id, {
    name: "North 2",
  });
  const verification = await ctx.service.verifyAuditChain(
    ctx.managerA.id,
    ctx.merchantA.id,
  );
  assert.equal(verification.valid, true);
  assert.equal(verification.legacyEntries, 1);
  assert.equal(verification.hashedEntries, 2);
  assert.ok(verification.headHash);
  const entries = await ctx.repo.listAuditEntries();
  assert.match(entries[1].prevHash, /^legacy:/);
  assert.equal(entries[2].prevHash, entries[1].hash);
  assert.ok(entries[2].beforeSummary?.includes("North"));
  assert.ok(entries[2].afterSummary?.includes("North 2"));

  // Tamper with a hashed entry: verification breaks at it.
  ctx.repo.auditEntries[1].note = "forged";
  const broken = await ctx.service.verifyAuditChain(ctx.admin.id);
  assert.equal(broken.valid, false);
  assert.equal(broken.brokenEntryId, entries[1].id);
  ctx.repo.auditEntries[1].note = entries[1].note;

  const exported = await ctx.service.exportAuditLog(
    ctx.managerA.id,
    ctx.merchantA.id,
  );
  assert.equal(exported.entries.length, 3);
  assert.equal(exported.verification.valid, true);
  await assert.rejects(
    ctx.service.exportAuditLog(ctx.managerB.id, ctx.merchantA.id),
    /does not belong/,
  );
  await assert.rejects(
    ctx.service.verifyAuditChain(ctx.staffA.id, ctx.merchantA.id),
    /manager/,
  );
});

test("G-23 cursor pagination: stable pages, clamped limit, tenant scope", async () => {
  const ctx = await setup();
  for (let i = 0; i < 7; i += 1) await create(ctx);
  await ctx.service.createOrder(ctx.managerB.id, ctx.merchantB.id, orderInput());
  const page1 = await ctx.service.listOrdersPage(
    ctx.managerA.id,
    ctx.merchantA.id,
    { limit: 3 },
  );
  assert.equal(page1.items.length, 3);
  assert.equal(page1.total, 7);
  assert.ok(page1.nextCursor);
  const page2 = await ctx.service.listOrdersPage(
    ctx.managerA.id,
    ctx.merchantA.id,
    { limit: 3, cursor: page1.nextCursor },
  );
  const page3 = await ctx.service.listOrdersPage(
    ctx.managerA.id,
    ctx.merchantA.id,
    { limit: 3, cursor: page2.nextCursor },
  );
  assert.equal(page3.items.length, 1);
  assert.equal(page3.nextCursor, null);
  const ids = [...page1.items, ...page2.items, ...page3.items].map((o) => o.id);
  assert.equal(new Set(ids).size, 7);
  // Limit clamps to [1, 100]; invalid cursor rejected.
  const clamped = await ctx.service.listOrdersPage(
    ctx.managerA.id,
    ctx.merchantA.id,
    { limit: 10000 },
  );
  assert.equal(clamped.limit, 100);
  const tiny = await ctx.service.listOrdersPage(
    ctx.managerA.id,
    ctx.merchantA.id,
    { limit: 0 },
  );
  assert.equal(tiny.limit, 1);
  await assert.rejects(
    ctx.service.listOrdersPage(ctx.managerA.id, ctx.merchantA.id, {
      cursor: "not-a-cursor!!",
    }),
    /cursor/,
  );
  // Driver page only shows own orders; drivers page forbidden to drivers.
  const mine = page1.items[0];
  await ctx.service.assignOrder(ctx.managerA.id, ctx.merchantA.id, mine.id, ctx.driverA.id);
  const driverPage = await ctx.service.listOrdersPage(
    ctx.driverA.userId,
    ctx.merchantA.id,
    {},
  );
  assert.deepEqual(
    driverPage.items.map((o) => o.id),
    [mine.id],
  );
  await assert.rejects(
    ctx.service.listDriversPage(ctx.driverA.userId, ctx.merchantA.id, {}),
    /Drivers cannot/,
  );
  const drivers = await ctx.service.listDriversPage(
    ctx.managerA.id,
    ctx.merchantA.id,
    { limit: 1 },
  );
  assert.equal(drivers.total, 2);
  assert.ok(drivers.nextCursor);
  // Helper directly: same-timestamp rows order by id.
  const rows = [
    { id: "b", createdAt: "2026-01-01T00:00:00.000Z" },
    { id: "a", createdAt: "2026-01-01T00:00:00.000Z" },
  ];
  assert.deepEqual(
    paginateByCursor(rows, { limit: 1 }).items.map((r) => r.id),
    ["a"],
  );
});

test("return disposition recorded, original condition preserved", async () => {
  const ctx = await setup();
  const order = await create(ctx);
  await ctx.service.assignOrder(ctx.managerA.id, ctx.merchantA.id, order.id, ctx.driverA.id);
  await ctx.service.advanceOrderStatus(ctx.driverA.userId, ctx.merchantA.id, order.id, "picked_up");
  const orderReturn = await ctx.service.markOrderReturned(
    ctx.driverA.userId,
    ctx.merchantA.id,
    order.id,
    { reasonCode: "customer_refused", conditionNote: "Box dented" },
  );
  assert.equal(orderReturn.originalConditionNote, "Box dented");
  await assert.rejects(
    ctx.service.confirmReturnReceipt(ctx.managerA.id, ctx.merchantA.id, orderReturn.id, {
      disposition: "burn" as any,
    }),
    /disposition/,
  );
  const confirmed = await ctx.service.confirmReturnReceipt(
    ctx.managerA.id,
    ctx.merchantA.id,
    orderReturn.id,
    {
      conditionNote: "Received, contents intact",
      disposition: "restock",
      dispositionNote: "Back on shelf",
    },
  );
  assert.equal(confirmed.disposition, "restock");
  assert.equal(confirmed.originalConditionNote, "Box dented");
  assert.equal(confirmed.confirmationConditionNote, "Received, contents intact");
  assert.equal(confirmed.conditionNote, "Received, contents intact");
});

test("G-30 data requests workflow and secret-free export bundle", async () => {
  const ctx = await setup();
  const order = await create(ctx);
  await ctx.service.createApiKey(ctx.managerA.id, ctx.merchantA.id, {
    name: "store",
    scopes: ["orders:read"],
  });
  const request = await ctx.service.createDataRequest(
    ctx.managerA.id,
    ctx.merchantA.id,
    { type: "export", subjectRef: "0555555555" },
  );
  assert.equal(request.status, "pending");
  await assert.rejects(
    ctx.service.createDataRequest(ctx.staffA.id, ctx.merchantA.id, {
      type: "export",
      subjectRef: "x",
    }),
    /manager/,
  );
  const inReview = await ctx.service.updateDataRequestStatus(
    ctx.managerA.id,
    ctx.merchantA.id,
    request.id,
    { status: "in_review" },
  );
  assert.equal(inReview.request.status, "in_review");
  const completed = await ctx.service.updateDataRequestStatus(
    ctx.managerA.id,
    ctx.merchantA.id,
    request.id,
    { status: "completed" },
  );
  const bundle: any = completed.exportBundle;
  assert.equal(bundle.orders.length, 1);
  assert.equal(bundle.orders[0].id, order.id);
  const serialized = JSON.stringify(bundle);
  assert.ok(!serialized.includes(order.trackingToken));
  assert.ok(!serialized.includes("confirmationCodeHash"));
  assert.ok(!serialized.includes("keyHash"));
  assert.ok(!serialized.includes("123456")); // confirmation code scrubbed
  await assert.rejects(
    ctx.service.updateDataRequestStatus(ctx.managerA.id, ctx.merchantA.id, request.id, {
      status: "in_review",
    }),
    /cannot move/,
  );
  // Cross-tenant request access refused.
  const other = await ctx.service.createDataRequest(
    ctx.managerA.id,
    ctx.merchantA.id,
    { type: "correct", subjectRef: "0555555555" },
  );
  await assert.rejects(
    ctx.service.updateDataRequestStatus(ctx.managerB.id, ctx.merchantB.id, other.id, {
      status: "completed",
    }),
    /different merchant/,
  );
});

test("G-30 delete request anonymizes terminal orders only", async () => {
  const ctx = await setup();
  const live = await create(ctx);
  const done = await create(ctx);
  await ctx.service.assignOrder(ctx.managerA.id, ctx.merchantA.id, done.id, ctx.driverA.id);
  await ctx.service.advanceOrderStatus(ctx.driverA.userId, ctx.merchantA.id, done.id, "picked_up");
  await ctx.service.advanceOrderStatus(ctx.driverA.userId, ctx.merchantA.id, done.id, "in_transit");
  await ctx.service.deliverOrder(ctx.driverA.userId, ctx.merchantA.id, done.id, {
    proof: { type: "confirmation_code", code: "123456" },
  });
  const request = await ctx.service.createDataRequest(
    ctx.managerA.id,
    ctx.merchantA.id,
    { type: "delete", subjectRef: "0555555555" },
  );
  const { request: completed } = await ctx.service.updateDataRequestStatus(
    ctx.managerA.id,
    ctx.merchantA.id,
    request.id,
    { status: "completed" },
  );
  assert.equal(completed.anonymizedOrders, 1);
  const anonymized = await ctx.service.getOrder(ctx.managerA.id, ctx.merchantA.id, done.id);
  assert.equal(anonymized.customerName, "[deleted]");
  assert.equal(anonymized.codAmountMinor, 1000); // money untouched
  const untouched = await ctx.service.getOrder(ctx.managerA.id, ctx.merchantA.id, live.id);
  assert.equal(untouched.customerName, "Customer");
});

test("G-30 retention purge: dry-run default, scoped, never money/audit/orders", async () => {
  const ctx = await setup();
  const order = await create(ctx);
  // Old terminal + old pending (with secret) notifications.
  await ctx.repo.insertNotification({
    id: "n-old-sent",
    merchantId: ctx.merchantA.id,
    orderId: order.id,
    recipientType: "customer",
    templateKey: "order_new",
    payload: { orderId: order.id },
    status: "sent",
    attempts: 1,
    lastError: null,
    createdAt: "2026-01-01T00:00:00.000Z",
    sentAt: "2026-01-01T00:01:00.000Z",
    nextAttemptAt: null,
  });
  await ctx.repo.insertNotification({
    id: "n-old-pending",
    merchantId: ctx.merchantA.id,
    orderId: order.id,
    recipientType: "customer",
    templateKey: "order_new",
    payload: { orderId: order.id, confirmationCode: "123456" },
    status: "pending",
    attempts: 0,
    lastError: null,
    createdAt: "2026-01-01T00:00:00.000Z",
    sentAt: null,
    nextAttemptAt: null,
  });
  await ctx.repo.upsertDriverLocation({
    driverId: ctx.driverA.id,
    merchantId: ctx.merchantA.id,
    lat: 24.7,
    lng: 46.7,
    at: "2026-01-01T00:00:00.000Z",
  });
  await ctx.repo.insertWebhookDelivery({
    id: "w-old",
    merchantId: ctx.merchantA.id,
    endpointId: "ep-1",
    event: "order.created",
    payload: {},
    status: "delivered",
    attempts: 1,
    lastError: null,
    lastStatusCode: 200,
    nextAttemptAt: null,
    createdAt: "2026-01-01T00:00:00.000Z",
    deliveredAt: "2026-01-01T00:01:00.000Z",
  });
  const auditBefore = (await ctx.repo.listAuditEntries()).length;

  const dry = await ctx.service.runRetentionPurge(
    ctx.managerA.id,
    ctx.merchantA.id,
  );
  assert.equal(dry.dryRun, true);
  assert.equal(dry.notificationsDeleted, 1);
  assert.equal(dry.notificationSecretsScrubbed, 1);
  assert.equal(dry.driverLocationsDeleted, 1);
  assert.equal(dry.webhookDeliveriesDeleted, 1);
  assert.equal(dry.protectedRecordsPurged, 0);
  // Dry run changed nothing.
  assert.equal((await ctx.repo.listNotifications()).length >= 2, true);
  assert.ok(await ctx.repo.getDriverLocation(ctx.driverA.id));

  const real = await ctx.service.runRetentionPurge(
    ctx.managerA.id,
    ctx.merchantA.id,
    { dryRun: false },
  );
  assert.equal(real.dryRun, false);
  const remaining = await ctx.repo.listNotificationsByMerchant(ctx.merchantA.id);
  assert.ok(!remaining.some((n: any) => n.id === "n-old-sent"));
  const pending = remaining.find((n: any) => n.id === "n-old-pending");
  assert.ok(pending);
  assert.equal(pending.payload.confirmationCode, undefined);
  assert.equal(await ctx.repo.getDriverLocation(ctx.driverA.id), null);
  assert.equal((await ctx.repo.listWebhookDeliveries()).length, 0);
  // Order and audit survive; purge itself is audited.
  assert.ok(await ctx.repo.getOrder(order.id));
  assert.equal((await ctx.repo.listAuditEntries()).length, auditBefore + 1);
  // Staff cannot purge; manager cannot purge another merchant.
  await assert.rejects(
    ctx.service.runRetentionPurge(ctx.staffA.id, ctx.merchantA.id),
    /manager/,
  );
  await assert.rejects(
    ctx.service.runRetentionPurge(ctx.managerA.id, ctx.merchantB.id),
    /does not belong/,
  );
});

test("G-28/G-29/G-30 SQLite persistence for new entities and order numbers", async () => {
  const repo = new SqliteRepository(":memory:");
  try {
    const ctx = await setup(repo);
    const zone = await ctx.service.createZone(ctx.managerA.id, ctx.merchantA.id, {
      name: "North",
    });
    const o1 = await create(ctx, { zoneId: zone.id, priority: "high" });
    const o2 = await create(ctx);
    assert.deepEqual([o1.orderNumber, o2.orderNumber], [1, 2]);
    await ctx.service.updateDriverCapacity(
      ctx.managerA.id,
      ctx.merchantA.id,
      ctx.driverA.id,
      { maxActiveOrders: 5, zoneIds: [zone.id] },
    );
    const request = await ctx.service.createDataRequest(
      ctx.managerA.id,
      ctx.merchantA.id,
      { type: "export", subjectRef: "0555555555" },
    );
    // Read back through the repository (payload round-trip).
    assert.equal((await repo.getZone(zone.id))?.name, "North");
    assert.equal((await repo.getOrder(o1.id))?.orderNumber, 1);
    assert.equal((await repo.getDriver(ctx.driverA.id))?.maxActiveOrders, 5);
    assert.deepEqual((await repo.getDriver(ctx.driverA.id))?.zoneIds, [zone.id]);
    assert.equal((await repo.getDataRequest(request.id))?.status, "pending");
    const verification = await ctx.service.verifyAuditChain(ctx.admin.id);
    assert.equal(verification.valid, true);
    // Unique (merchant, order_number) enforced by the database.
    assert.throws(() =>
      repo.db
        .prepare(
          "UPDATE orders SET order_number = 1 WHERE id = ?",
        )
        .run(o2.id),
    );
  } finally {
    repo.close();
  }
});

test("editOrder can change scheduling with change log", async () => {
  const ctx = await setup();
  const zone = await ctx.service.createZone(ctx.managerA.id, ctx.merchantA.id, {
    name: "North",
  });
  const order = await create(ctx);
  const edited = await ctx.service.editOrder(
    ctx.managerA.id,
    ctx.merchantA.id,
    order.id,
    { priority: "high", zoneId: zone.id, slaDueAt: "2026-12-15T08:00:00.000Z" },
  );
  assert.equal(edited.priority, "high");
  assert.equal(edited.zoneId, zone.id);
  const changes = await ctx.service.listOrderChanges(
    ctx.managerA.id,
    ctx.merchantA.id,
    order.id,
  );
  assert.deepEqual(
    changes[0].changes.map((c) => c.field).sort(),
    ["priority", "slaDueAt", "zoneId"],
  );
});
