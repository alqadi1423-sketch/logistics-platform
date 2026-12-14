import assert from "node:assert/strict";
import { test } from "node:test";
import { InMemoryRepository } from "../src/repository.ts";
import { LogisticsService } from "../src/services.ts";

async function setup() {
  let seq = 0;
  let clock = "2026-12-14T08:00:00.000Z";
  const repo = new InMemoryRepository();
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

function orderInput(codAmountMinor: number) {
  return {
    customerName: "Customer",
    customerPhone: "0555555555",
    pickupAddress: "Store, Riyadh",
    dropoffAddress: "Home, Riyadh",
    items: [{ description: "Box", quantity: 1 }],
    codAmountMinor,
  };
}

/** Creates an order for driverA and drives it to in_transit. */
async function orderInTransit(ctx: Ctx, codAmountMinor: number) {
  const order = await ctx.service.createOrder(
    ctx.managerA.id,
    ctx.merchantA.id,
    orderInput(codAmountMinor),
  );
  await ctx.service.assignOrder(
    ctx.managerA.id,
    ctx.merchantA.id,
    order.id,
    ctx.driverA.id,
  );
  await ctx.service.advanceOrderStatus(
    ctx.driverA.userId,
    ctx.merchantA.id,
    order.id,
    "picked_up",
  );
  await ctx.service.advanceOrderStatus(
    ctx.driverA.userId,
    ctx.merchantA.id,
    order.id,
    "in_transit",
  );
  return order;
}

async function deliver(
  ctx: Ctx,
  orderId: string,
  collectedMinor?: number,
  allowPartial = false,
) {
  return ctx.service.deliverOrder(ctx.driverA.userId, ctx.merchantA.id, orderId, {
    proof: { type: "photo", photoRef: "proofs/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa.jpg" },
    collectedMinor,
    allowPartial,
  });
}

test("handover: manager records; summary reflects handed-over and outstanding", async () => {
  const ctx = await setup();
  const order = await orderInTransit(ctx, 15000);
  await deliver(ctx, order.id);

  let summary = await ctx.service.driverCodSummary(
    ctx.managerA.id,
    ctx.merchantA.id,
    ctx.driverA.id,
  );
  assert.equal(summary.totalCollectedMinor, 15000);
  assert.equal(summary.totalHandedOverMinor, 0);
  assert.equal(summary.outstandingMinor, 15000);
  assert.deepEqual(summary.ordersWithOutstanding, [order.id]);

  const handover = await ctx.service.recordCodHandover(
    ctx.managerA.id,
    ctx.merchantA.id,
    ctx.driverA.id,
    { amountMinor: 10000, note: "Evening cash" },
  );
  assert.equal(handover.amountMinor, 10000);
  assert.equal(handover.recordedBy, ctx.managerA.id);
  assert.equal(handover.note, "Evening cash");

  summary = await ctx.service.driverCodSummary(
    ctx.driverA.userId,
    ctx.merchantA.id,
    ctx.driverA.id,
  );
  assert.equal(summary.totalHandedOverMinor, 10000);
  assert.equal(summary.outstandingMinor, 5000);
  assert.deepEqual(summary.ordersWithOutstanding, [order.id]);

  await ctx.service.recordCodHandover(
    ctx.managerA.id,
    ctx.merchantA.id,
    ctx.driverA.id,
    { amountMinor: 5000 },
  );
  summary = await ctx.service.driverCodSummary(
    ctx.managerA.id,
    ctx.merchantA.id,
    ctx.driverA.id,
  );
  assert.equal(summary.outstandingMinor, 0);
  assert.deepEqual(summary.ordersWithOutstanding, []);
  assert.equal(
    (await ctx.service.listCodHandovers(ctx.managerA.id, ctx.merchantA.id))
      .length,
    2,
  );
});

test("handover limits: cannot exceed outstanding; invalid amounts rejected", async () => {
  const ctx = await setup();
  const order = await orderInTransit(ctx, 8000);
  // Partial collection: customer paid 6000 of 8000.
  await deliver(ctx, order.id, 6000, true);

  await assert.rejects(
    ctx.service.recordCodHandover(
      ctx.managerA.id,
      ctx.merchantA.id,
      ctx.driverA.id,
      { amountMinor: 6001 },
    ),
    /exceeds/,
  );
  for (const amountMinor of [0, -100, 10.5]) {
    await assert.rejects(
      ctx.service.recordCodHandover(
        ctx.managerA.id,
        ctx.merchantA.id,
        ctx.driverA.id,
        { amountMinor },
      ),
      /positive integer/,
    );
  }
  await ctx.service.recordCodHandover(
    ctx.managerA.id,
    ctx.merchantA.id,
    ctx.driverA.id,
    { amountMinor: 6000 },
  );
  // Nothing left in the driver's hands now.
  await assert.rejects(
    ctx.service.recordCodHandover(
      ctx.managerA.id,
      ctx.merchantA.id,
      ctx.driverA.id,
      { amountMinor: 1 },
    ),
    /exceeds/,
  );
});

test("outstanding math: partial collection plus handover across orders (FIFO)", async () => {
  const ctx = await setup();
  const first = await orderInTransit(ctx, 10000);
  await deliver(ctx, first.id, 7000, true); // collected 7000, owes 3000
  const second = await orderInTransit(ctx, 5000);
  await deliver(ctx, second.id); // collected 5000

  await ctx.service.recordCodHandover(
    ctx.managerA.id,
    ctx.merchantA.id,
    ctx.driverA.id,
    { amountMinor: 9000 },
  );
  const summary = await ctx.service.driverCodSummary(
    ctx.managerA.id,
    ctx.merchantA.id,
    ctx.driverA.id,
  );
  assert.equal(summary.totalCollectedMinor, 12000);
  assert.equal(summary.totalHandedOverMinor, 9000);
  assert.equal(summary.outstandingMinor, 3000);
  // FIFO: first order fully handed over, second still holding 3000.
  assert.deepEqual(summary.ordersWithOutstanding, [second.id]);
});

test("handover roles and tenant isolation", async () => {
  const ctx = await setup();
  const order = await orderInTransit(ctx, 5000);
  await deliver(ctx, order.id);

  // Staff and the driver themself cannot record handovers.
  await assert.rejects(
    ctx.service.recordCodHandover(ctx.staffA.id, ctx.merchantA.id, ctx.driverA.id, {
      amountMinor: 5000,
    }),
    /manager/,
  );
  await assert.rejects(
    ctx.service.recordCodHandover(
      ctx.driverA.userId,
      ctx.merchantA.id,
      ctx.driverA.id,
      { amountMinor: 5000 },
    ),
    /manager/,
  );
  // Another merchant's manager cannot touch merchant A at all.
  await assert.rejects(
    ctx.service.recordCodHandover(
      ctx.managerB.id,
      ctx.merchantA.id,
      ctx.driverA.id,
      { amountMinor: 5000 },
    ),
  );
  // Manager A cannot record a handover for merchant B's driver.
  await assert.rejects(
    ctx.service.recordCodHandover(
      ctx.managerA.id,
      ctx.merchantA.id,
      ctx.driverB.id,
      { amountMinor: 100 },
    ),
    /different merchant/,
  );
  // Driver reads own handovers only.
  await ctx.service.recordCodHandover(
    ctx.managerA.id,
    ctx.merchantA.id,
    ctx.driverA.id,
    { amountMinor: 5000 },
  );
  assert.equal(
    (
      await ctx.service.listCodHandovers(
        ctx.driverA.userId,
        ctx.merchantA.id,
      )
    ).length,
    1,
  );
  await assert.rejects(
    ctx.service.listCodHandovers(
      ctx.driverA2.userId,
      ctx.merchantA.id,
      ctx.driverA.id,
    ),
    /own handovers/,
  );
});

test("return flow: pending until manager confirms receipt; double-confirm rejected", async () => {
  const ctx = await setup();
  const order = await orderInTransit(ctx, 9000);
  const orderReturn = await ctx.service.markOrderReturned(
    ctx.driverA.userId,
    ctx.merchantA.id,
    order.id,
    { reason: "Customer refused", conditionNote: "Box sealed" },
  );
  assert.equal(orderReturn.status, "pending");
  assert.equal(orderReturn.reason, "Customer refused");
  assert.equal(orderReturn.conditionNote, "Box sealed");
  assert.equal(orderReturn.driverId, ctx.driverA.id);
  assert.equal(
    (await ctx.service.getOrder(ctx.managerA.id, ctx.merchantA.id, order.id))
      .status,
    "returned",
  );

  const pending = await ctx.service.listPendingReturns(
    ctx.managerA.id,
    ctx.merchantA.id,
  );
  assert.deepEqual(
    pending.map((entry) => entry.id),
    [orderReturn.id],
  );

  // Staff and driver cannot confirm; only the manager.
  await assert.rejects(
    ctx.service.confirmReturnReceipt(ctx.staffA.id, ctx.merchantA.id, orderReturn.id),
    /manager/,
  );
  await assert.rejects(
    ctx.service.confirmReturnReceipt(
      ctx.driverA.userId,
      ctx.merchantA.id,
      orderReturn.id,
    ),
    /manager/,
  );
  // Cross-tenant confirmation refused.
  await assert.rejects(
    ctx.service.confirmReturnReceipt(ctx.managerB.id, ctx.merchantB.id, orderReturn.id),
    /different merchant/,
  );

  ctx.setClock("2026-12-14T18:00:00.000Z");
  const confirmed = await ctx.service.confirmReturnReceipt(
    ctx.managerA.id,
    ctx.merchantA.id,
    orderReturn.id,
    { conditionNote: "Received, box sealed and undamaged" },
  );
  assert.equal(confirmed.status, "confirmed");
  assert.equal(confirmed.receivedBackAt, "2026-12-14T18:00:00.000Z");
  assert.equal(confirmed.confirmedBy, ctx.managerA.id);
  assert.equal(confirmed.conditionNote, "Received, box sealed and undamaged");
  assert.equal(
    (await ctx.service.listPendingReturns(ctx.managerA.id, ctx.merchantA.id))
      .length,
    0,
  );
  await assert.rejects(
    ctx.service.confirmReturnReceipt(ctx.managerA.id, ctx.merchantA.id, orderReturn.id),
    /already confirmed/,
  );
});

test("advanceOrderStatus to returned also creates a pending return record", async () => {
  const ctx = await setup();
  const order = await orderInTransit(ctx, 0);
  await ctx.service.advanceOrderStatus(
    ctx.driverA.userId,
    ctx.merchantA.id,
    order.id,
    "returned",
    "Address unreachable",
  );
  const pending = await ctx.service.listPendingReturns(
    ctx.managerA.id,
    ctx.merchantA.id,
  );
  assert.equal(pending.length, 1);
  assert.equal(pending[0].orderId, order.id);
  assert.equal(pending[0].reason, "Address unreachable");
});

test("daily report: seeded scenario closes with exact numbers", async () => {
  const ctx = await setup();
  // Day 1 (2026-12-14): two delivered (one partial), one returned,
  // one failed, one cancelled, one left new. Handover of 12000.
  const o1 = await orderInTransit(ctx, 10000);
  await deliver(ctx, o1.id); // collected 10000
  const o2 = await orderInTransit(ctx, 8000);
  await deliver(ctx, o2.id, 5000, true); // collected 5000
  const o3 = await orderInTransit(ctx, 4000);
  await ctx.service.markOrderReturned(ctx.driverA.userId, ctx.merchantA.id, o3.id, {
    reason: "Refused",
  });
  const o4 = await orderInTransit(ctx, 3000);
  await ctx.service.advanceOrderStatus(
    ctx.driverA.userId,
    ctx.merchantA.id,
    o4.id,
    "failed",
  );
  const o5 = await ctx.service.createOrder(
    ctx.managerA.id,
    ctx.merchantA.id,
    orderInput(2000),
  );
  await ctx.service.advanceOrderStatus(
    ctx.managerA.id,
    ctx.merchantA.id,
    o5.id,
    "cancelled",
  );
  await ctx.service.createOrder(ctx.staffA.id, ctx.merchantA.id, orderInput(1000));
  await ctx.service.recordCodHandover(
    ctx.managerA.id,
    ctx.merchantA.id,
    ctx.driverA.id,
    { amountMinor: 12000 },
  );

  const report = await ctx.service.dailyReport(
    ctx.staffA.id,
    ctx.merchantA.id,
    "2026-12-14",
  );
  assert.equal(report.ordersCreated, 6);
  assert.equal(report.delivered, 2);
  assert.equal(report.failed, 1);
  assert.equal(report.returned, 1);
  assert.equal(report.cancelled, 1);
  assert.equal(report.deliverySuccessRate, 0.5); // 2 / (2+1+1)
  assert.equal(report.codCollectedMinor, 15000);
  assert.equal(report.codHandedOverMinor, 12000);
  assert.equal(report.codOutstandingMinor, 3000);
  assert.equal(report.pendingReturns, 1);
  const driverStats = report.drivers.find(
    (entry) => entry.driverId === ctx.driverA.id,
  );
  assert.equal(driverStats?.deliveredCount, 2);
  assert.equal(driverStats?.collectedMinor, 15000);
  const idleStats = report.drivers.find(
    (entry) => entry.driverId === ctx.driverA2.id,
  );
  assert.equal(idleStats?.deliveredCount, 0);
  assert.equal(idleStats?.collectedMinor, 0);

  // Day 2: driver hands over the remaining 3000; nothing else happens.
  ctx.setClock("2026-12-15T09:00:00.000Z");
  await ctx.service.recordCodHandover(
    ctx.managerA.id,
    ctx.merchantA.id,
    ctx.driverA.id,
    { amountMinor: 3000 },
  );
  const day2 = await ctx.service.dailyReport(
    ctx.managerA.id,
    ctx.merchantA.id,
    "2026-12-15",
  );
  assert.equal(day2.ordersCreated, 0);
  assert.equal(day2.delivered, 0);
  assert.equal(day2.deliverySuccessRate, 0);
  assert.equal(day2.codCollectedMinor, 0);
  assert.equal(day2.codHandedOverMinor, 3000);
  assert.equal(day2.codOutstandingMinor, 0); // cumulative position closed
});

test("daily report: role checks, tenant isolation, date validation", async () => {
  const ctx = await setup();
  await assert.rejects(
    ctx.service.dailyReport(ctx.driverA.userId, ctx.merchantA.id, "2026-12-14"),
    /manager\/staff/,
  );
  await assert.rejects(
    ctx.service.dailyReport(ctx.managerB.id, ctx.merchantA.id, "2026-12-14"),
  );
  await assert.rejects(
    ctx.service.dailyReport(ctx.managerA.id, ctx.merchantA.id, "14-12-2026"),
    /YYYY-MM-DD/,
  );
  // Merchant B's report contains none of merchant A's activity.
  const order = await orderInTransit(ctx, 5000);
  await deliver(ctx, order.id);
  const reportB = await ctx.service.dailyReport(
    ctx.managerB.id,
    ctx.merchantB.id,
    "2026-12-14",
  );
  assert.equal(reportB.ordersCreated, 0);
  assert.equal(reportB.codCollectedMinor, 0);
  assert.equal(reportB.drivers.length, 1);
});

test("audit log: collection, handover, and return confirmation recorded", async () => {
  const ctx = await setup();
  const order = await orderInTransit(ctx, 10000);
  await deliver(ctx, order.id, 8000, true);
  await ctx.service.recordCodHandover(
    ctx.managerA.id,
    ctx.merchantA.id,
    ctx.driverA.id,
    { amountMinor: 8000, note: "Full cash" },
  );
  const returned = await orderInTransit(ctx, 0);
  const orderReturn = await ctx.service.markOrderReturned(
    ctx.driverA.userId,
    ctx.merchantA.id,
    returned.id,
    { reason: "Refused" },
  );
  await ctx.service.confirmReturnReceipt(
    ctx.managerA.id,
    ctx.merchantA.id,
    orderReturn.id,
  );

  const log = await ctx.service.listAuditLog(ctx.managerA.id, ctx.merchantA.id);
  assert.deepEqual(
    log.map((entry) => entry.action),
    ["cod_collected", "cod_handed_over", "return_confirmed"],
  );
  assert.equal(log[0].actorId, ctx.driverA.userId);
  assert.equal(log[0].amountMinor, 8000);
  assert.equal(log[0].orderId, order.id);
  assert.match(log[0].note ?? "", /Partial/);
  assert.equal(log[1].actorId, ctx.managerA.id);
  assert.equal(log[1].amountMinor, 8000);
  assert.equal(log[1].driverId, ctx.driverA.id);
  assert.equal(log[2].orderId, returned.id);
  assert.equal(log[2].amountMinor, null);
  for (const entry of log) {
    assert.equal(entry.merchantId, ctx.merchantA.id);
    assert.ok(entry.at.length > 0);
  }

  // Staff/driver cannot read the audit log; other tenant sees empty.
  await assert.rejects(
    ctx.service.listAuditLog(ctx.staffA.id, ctx.merchantA.id),
    /manager/,
  );
  await assert.rejects(
    ctx.service.listAuditLog(ctx.driverA.userId, ctx.merchantA.id),
    /manager/,
  );
  assert.equal(
    (await ctx.service.listAuditLog(ctx.managerB.id, ctx.merchantB.id)).length,
    0,
  );
});
