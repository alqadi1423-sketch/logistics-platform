import assert from "node:assert/strict";
import { test } from "node:test";
import { InMemoryRepository } from "../src/repository.ts";
import { LogisticsService } from "../src/services.ts";
import { SqliteRepository } from "../src/sqlite-repository.ts";

/**
 * Wave 1 part A (money/data core): G-01..G-06, G-10, G-11, G-14.
 * Each test names the gap it proves.
 */

async function setup(repo: any = new InMemoryRepository()) {
  let seq = 0;
  let clock = "2026-12-14T08:00:00.000Z"; // 11:00 Asia/Riyadh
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

async function orderInTransit(ctx: Ctx, codAmountMinor: number, driver = ctx.driverA) {
  const order = await ctx.service.createOrder(
    ctx.managerA.id,
    ctx.merchantA.id,
    orderInput(codAmountMinor),
  );
  await ctx.service.assignOrder(ctx.managerA.id, ctx.merchantA.id, order.id, driver.id);
  await ctx.service.advanceOrderStatus(driver.userId, ctx.merchantA.id, order.id, "picked_up");
  await ctx.service.advanceOrderStatus(driver.userId, ctx.merchantA.id, order.id, "in_transit");
  return order;
}

async function deliver(
  ctx: Ctx,
  orderId: string,
  collectedMinor?: number,
  driver = ctx.driverA,
) {
  return ctx.service.deliverOrder(driver.userId, ctx.merchantA.id, orderId, {
    proof: { type: "photo", photoRef: "proofs/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa.jpg" },
    collectedMinor,
    allowPartial: collectedMinor !== undefined,
  });
}

/**
 * Repository wrapper that fails a chosen method once armed, to prove
 * transactional rollback of multi-write flows (G-02/G-05/G-06).
 */
function failingRepo(inner: any) {
  const control = { method: "", failAtCall: 1, calls: 0, armed: false };
  const repo = new Proxy(inner, {
    get(target, prop) {
      const value = target[prop];
      if (typeof value !== "function") return value;
      if (control.armed && prop === control.method) {
        return async (...args: any[]) => {
          control.calls += 1;
          if (control.calls >= control.failAtCall) {
            throw new Error(`injected failure in ${String(prop)}`);
          }
          return value.apply(target, args);
        };
      }
      return value.bind(target);
    },
  });
  return {
    repo,
    arm(method: string, failAtCall = 1) {
      control.method = method;
      control.failAtCall = failAtCall;
      control.calls = 0;
      control.armed = true;
    },
    disarm() {
      control.armed = false;
    },
  };
}

test("G-01 cash adjustments: shortage/overage/reversal/correction ledger", async () => {
  const ctx = await setup();
  const { service, merchantA, managerA, staffA, driverA } = ctx;

  const o1 = await orderInTransit(ctx, 10000);
  await deliver(ctx, o1.id);
  await service.recordCodHandover(managerA.id, merchantA.id, driverA.id, {
    amountMinor: 9000,
  });
  // Driver is 1000 short at handover; manager writes it off with a
  // reason instead of editing history.
  const shortage = await service.recordCashAdjustment(
    managerA.id,
    merchantA.id,
    driverA.id,
    { kind: "discrepancy_shortage", amountMinor: 1000, reason: "نقص عند التسليم" },
  );
  assert.equal(shortage.amountMinor, -1000);
  assert.equal(shortage.magnitudeMinor, 1000);
  assert.equal(shortage.status, "approved");
  assert.equal(shortage.recordedBy, managerA.id);
  let summary = await service.driverCodSummary(managerA.id, merchantA.id, driverA.id);
  assert.equal(summary.outstandingMinor, 0);
  assert.equal(summary.totalAdjustmentsMinor, -1000);

  // Overage: extra cash in hand beyond recorded collections.
  const o2 = await orderInTransit(ctx, 5000);
  await deliver(ctx, o2.id);
  const overage = await service.recordCashAdjustment(
    managerA.id,
    merchantA.id,
    driverA.id,
    { kind: "discrepancy_overage", amountMinor: 500, reason: "زيادة نقدية" },
  );
  assert.equal(overage.amountMinor, 500);
  summary = await service.driverCodSummary(managerA.id, merchantA.id, driverA.id);
  assert.equal(summary.outstandingMinor, 5500);
  const handover = await service.recordCodHandover(
    managerA.id,
    merchantA.id,
    driverA.id,
    { amountMinor: 5500 },
  );
  summary = await service.driverCodSummary(managerA.id, merchantA.id, driverA.id);
  assert.equal(summary.outstandingMinor, 0);

  // Partial reversal, then the remainder; never more than original.
  const reversal = await service.reverseCodHandover(
    managerA.id,
    merchantA.id,
    handover.id,
    { amountMinor: 1000, reason: "سُجل التسليم مرتين جزئيًا" },
  );
  assert.equal(reversal.kind, "reversal");
  assert.equal(reversal.amountMinor, 1000);
  assert.equal(reversal.handoverId, handover.id);
  await assert.rejects(
    service.reverseCodHandover(managerA.id, merchantA.id, handover.id, {
      amountMinor: 4501,
      reason: "too much",
    }),
    /exceeds the unreversed remainder/,
  );
  await service.reverseCodHandover(managerA.id, merchantA.id, handover.id, {
    reason: "عكس الباقي",
  });
  await assert.rejects(
    service.reverseCodHandover(managerA.id, merchantA.id, handover.id, {
      reason: "double reverse",
    }),
    /already fully reversed/,
  );
  summary = await service.driverCodSummary(managerA.id, merchantA.id, driverA.id);
  assert.equal(summary.outstandingMinor, 5500);

  // Signed correction; cannot drive outstanding negative.
  await service.recordCashAdjustment(managerA.id, merchantA.id, driverA.id, {
    kind: "correction",
    amountMinor: -500,
    reason: "خطأ تسجيل",
  });
  await assert.rejects(
    service.recordCashAdjustment(managerA.id, merchantA.id, driverA.id, {
      kind: "correction",
      amountMinor: -5001,
      reason: "too far",
    }),
    /negative/,
  );
  await assert.rejects(
    service.recordCashAdjustment(managerA.id, merchantA.id, driverA.id, {
      kind: "discrepancy_shortage",
      amountMinor: 5001,
      reason: "too far",
    }),
    /negative/,
  );
  // Reason is required; staff cannot record adjustments.
  await assert.rejects(
    service.recordCashAdjustment(managerA.id, merchantA.id, driverA.id, {
      kind: "correction",
      amountMinor: 100,
      reason: "  ",
    }),
    /reason/,
  );
  await assert.rejects(
    service.recordCashAdjustment(staffA.id, merchantA.id, driverA.id, {
      kind: "correction",
      amountMinor: 100,
      reason: "staff attempt",
    }),
    /manager/,
  );
  // Reversal must reference a handover of the same driver.
  await assert.rejects(
    service.recordCashAdjustment(managerA.id, merchantA.id, driverA.id, {
      kind: "reversal",
      amountMinor: 100,
      reason: "no reference",
    }),
    /handoverId/,
  );

  summary = await service.driverCodSummary(managerA.id, merchantA.id, driverA.id);
  assert.equal(summary.outstandingMinor, 5000);
  assert.equal(
    (await service.listCashAdjustments(managerA.id, merchantA.id)).length,
    5,
  );
  // Driver reads only their own adjustments.
  assert.equal(
    (await service.listCashAdjustments(driverA.userId, merchantA.id)).length,
    5,
  );
  await assert.rejects(
    service.listCashAdjustments(ctx.driverA2.userId, merchantA.id, driverA.id),
    /only read their own/,
  );
  const audit = await service.listAuditLog(managerA.id, merchantA.id);
  assert.equal(
    audit.filter((entry) => entry.action === "cash_adjustment_recorded").length,
    5,
  );
  // Reports incorporate adjustments and reconcile with the summary.
  const report = await service.dailyReport(managerA.id, merchantA.id, "2026-12-14");
  assert.equal(report.codAdjustmentsMinor, -1000 + 500 + 1000 + 4500 - 500);
  assert.equal(report.codOutstandingMinor, summary.outstandingMinor);
});

test("G-02 transactions: rollback, nested join, mid-flow failure", async () => {
  const repo = new InMemoryRepository();
  await assert.rejects(
    repo.transaction(async () => {
      await repo.insertMerchant({ id: "m-x", name: "X", createdAt: "2026-12-14T00:00:00.000Z" });
      throw new Error("boom");
    }),
    /boom/,
  );
  assert.equal(await repo.getMerchant("m-x"), null);

  // Nested transaction joins the outer one and commits with it.
  await repo.transaction(async () => {
    await repo.insertMerchant({ id: "m-1", name: "One", createdAt: "2026-12-14T00:00:00.000Z" });
    await repo.transaction(async () => {
      await repo.insertMerchant({ id: "m-2", name: "Two", createdAt: "2026-12-14T00:00:00.000Z" });
    });
  });
  assert.ok(await repo.getMerchant("m-1"));
  assert.ok(await repo.getMerchant("m-2"));
  // A nested failure propagating out rolls back the outer writes too.
  await assert.rejects(
    repo.transaction(async () => {
      await repo.insertMerchant({ id: "m-3", name: "Three", createdAt: "2026-12-14T00:00:00.000Z" });
      await repo.transaction(async () => {
        throw new Error("inner boom");
      });
    }),
    /inner boom/,
  );
  assert.equal(await repo.getMerchant("m-3"), null);

  // Service flow: delivery failing on the status-event write (after
  // proof + collection + audit) leaves no trace.
  const inner = new InMemoryRepository();
  const failing = failingRepo(inner);
  const ctx = await setup(failing.repo);
  const order = await orderInTransit(ctx, 7000);
  failing.arm("insertOrderEvent");
  await assert.rejects(deliver(ctx, order.id), /injected failure/);
  failing.disarm();
  const after = await ctx.service.getOrder(ctx.managerA.id, ctx.merchantA.id, order.id);
  assert.equal(after.status, "in_transit");
  assert.deepEqual(
    await ctx.service.listOrderProofs(ctx.managerA.id, ctx.merchantA.id, order.id),
    [],
  );
  const summary = await ctx.service.driverCodSummary(
    ctx.managerA.id,
    ctx.merchantA.id,
    ctx.driverA.id,
  );
  assert.equal(summary.totalCollectedMinor, 0);
  assert.equal(summary.outstandingMinor, 0);
  // And the delivery can be retried cleanly afterwards.
  await deliver(ctx, order.id);
  assert.equal(
    (await ctx.service.driverCodSummary(ctx.managerA.id, ctx.merchantA.id, ctx.driverA.id))
      .outstandingMinor,
    7000,
  );
});

test("G-02 sqlite transaction rolls back and commits", async () => {
  const repo = new SqliteRepository(":memory:");
  try {
    await assert.rejects(
      repo.transaction(async () => {
        await repo.insertMerchant({ id: "m-x", name: "X", createdAt: "2026-12-14T00:00:00.000Z" });
        throw new Error("boom");
      }),
      /boom/,
    );
    assert.equal(await repo.getMerchant("m-x"), null);
    await repo.transaction(async () => {
      await repo.insertMerchant({ id: "m-1", name: "One", createdAt: "2026-12-14T00:00:00.000Z" });
      await repo.transaction(async () => {
        await repo.insertMerchant({ id: "m-2", name: "Two", createdAt: "2026-12-14T00:00:00.000Z" });
      });
    });
    assert.ok(await repo.getMerchant("m-1"));
    assert.ok(await repo.getMerchant("m-2"));
  } finally {
    repo.close();
  }
});

test("G-02 subscription sweep: invoice failure rolls back the period roll", async () => {
  const inner = new InMemoryRepository();
  const failing = failingRepo(inner);
  const ctx = await setup(failing.repo);
  const { merchant } = await ctx.service.signupMerchant({
    merchantName: "Sweep Store",
    managerName: "Sweep Manager",
    email: "sweep@example.com",
  });
  ctx.setClock("2026-12-29T08:00:00.000Z"); // past the 14-day trial
  failing.arm("insertInvoice");
  await assert.rejects(
    ctx.service.sweepSubscriptions(ctx.admin.id),
    /injected failure/,
  );
  failing.disarm();
  const stored = await inner.getSubscriptionByMerchant(merchant.id);
  assert.equal(stored?.status, "trial");
  assert.deepEqual(await inner.listInvoicesByMerchant(merchant.id), []);
  const result = await ctx.service.sweepSubscriptions(ctx.admin.id);
  assert.equal(result.changed, 1);
  assert.equal((await inner.listInvoicesByMerchant(merchant.id)).length, 1);
});

test("G-03 partial-COD debt: visible, later collection both routes, write-off", async () => {
  const ctx = await setup();
  const { service, merchantA, managerA, staffA, driverA } = ctx;
  const order = await orderInTransit(ctx, 10000);
  await deliver(ctx, order.id, 6000);

  let debts = await service.listCustomerDebts(managerA.id, merchantA.id);
  assert.equal(debts.length, 1);
  assert.equal(debts[0].outstandingMinor, 4000);
  assert.equal(debts[0].originalDebtMinor, 4000);
  assert.equal(
    (await service.getCustomerDebt(managerA.id, merchantA.id, order.id))
      ?.outstandingMinor,
    4000,
  );

  // Collected later by the driver: cash-in-hand rises.
  const byDriver = await service.recordDebtCollection(
    managerA.id,
    merchantA.id,
    order.id,
    { amountMinor: 1500, collectedBy: "driver" },
  );
  assert.equal(byDriver.driverId, driverA.id);
  let summary = await service.driverCodSummary(managerA.id, merchantA.id, driverA.id);
  assert.equal(summary.totalCollectedMinor, 7500);
  assert.equal(summary.totalDebtCollectedMinor, 1500);
  assert.equal(summary.outstandingMinor, 7500);

  // Paid directly to the merchant: debt falls, driver cash unchanged.
  const direct = await service.recordDebtCollection(
    managerA.id,
    merchantA.id,
    order.id,
    { amountMinor: 1000, collectedBy: "manager" },
  );
  assert.equal(direct.driverId, null);
  summary = await service.driverCodSummary(managerA.id, merchantA.id, driverA.id);
  assert.equal(summary.outstandingMinor, 7500);

  // Over-collection and over-write-off are rejected; manager only.
  await assert.rejects(
    service.recordDebtCollection(managerA.id, merchantA.id, order.id, {
      amountMinor: 1501,
      collectedBy: "manager",
    }),
    /exceeds the outstanding customer debt/,
  );
  await assert.rejects(
    service.recordDebtCollection(staffA.id, merchantA.id, order.id, {
      amountMinor: 100,
      collectedBy: "manager",
    }),
    /manager/,
  );
  await assert.rejects(
    service.writeOffCustomerDebt(managerA.id, merchantA.id, order.id, {
      amountMinor: 1501,
      reason: "too much",
    }),
    /exceeds/,
  );
  const writeOff = await service.writeOffCustomerDebt(
    managerA.id,
    merchantA.id,
    order.id,
    { amountMinor: 500, reason: "عميل متعثر" },
  );
  assert.equal(writeOff.amountMinor, 500);

  debts = await service.listCustomerDebts(managerA.id, merchantA.id);
  assert.equal(debts[0].outstandingMinor, 1000);
  assert.equal(debts[0].debtCollectedMinor, 2500);
  assert.equal(debts[0].writtenOffMinor, 500);

  const report = await service.dailyReport(managerA.id, merchantA.id, "2026-12-14");
  assert.equal(report.customerDebtOutstandingMinor, 1000);
  assert.equal(report.debtCollectedMinor, 2500);
  assert.equal(report.debtCollectedByDriverMinor, 1500);
  assert.equal(report.debtCollectedDirectMinor, 1000);
  assert.equal(report.debtWrittenOffMinor, 500);
  assert.equal(report.codCollectedMinor, 7500);

  const audit = await service.listAuditLog(managerA.id, merchantA.id);
  assert.equal(audit.filter((e) => e.action === "debt_collected").length, 2);
  assert.equal(audit.filter((e) => e.action === "debt_written_off").length, 1);
});

test("G-04 handover acknowledgement and dispute", async () => {
  const ctx = await setup();
  const { service, merchantA, managerA, driverA, driverA2 } = ctx;
  const order = await orderInTransit(ctx, 8000);
  await deliver(ctx, order.id);
  const handover = await service.recordCodHandover(
    managerA.id,
    merchantA.id,
    driverA.id,
    { amountMinor: 8000 },
  );
  assert.equal(handover.ackStatus, "pending");

  // Only the handover's own driver may ack/dispute.
  await assert.rejects(
    service.acknowledgeCodHandover(driverA2.userId, merchantA.id, handover.id),
    /Only the driver/,
  );
  await assert.rejects(
    service.disputeCodHandover(managerA.id, merchantA.id, handover.id, {
      reason: "manager dispute",
    }),
    /Only the driver/,
  );

  const disputed = await service.disputeCodHandover(
    driverA.userId,
    merchantA.id,
    handover.id,
    { reason: "سلّمت ٨٠٠٠ وسُجلت بلا ملاحظة" },
  );
  assert.equal(disputed.ackStatus, "disputed");
  let report = await service.dailyReport(managerA.id, merchantA.id, "2026-12-14");
  assert.equal(report.disputedHandovers, 1);
  assert.equal(report.disputedHandoverMinor, 8000);
  assert.equal(
    report.drivers.find((d) => d.driverId === driverA.id)?.disputedHandovers,
    1,
  );
  await assert.rejects(
    service.disputeCodHandover(driverA.userId, merchantA.id, handover.id, {
      reason: "again",
    }),
    /already disputed/,
  );

  const resolved = await service.resolveCodHandoverDispute(
    managerA.id,
    merchantA.id,
    handover.id,
    { resolutionNote: "تمت مراجعة العدّ مع المندوب" },
  );
  assert.equal(resolved.ackStatus, "acknowledged");
  assert.equal(resolved.disputeResolutionNote, "تمت مراجعة العدّ مع المندوب");
  assert.ok(resolved.disputeReason);
  report = await service.dailyReport(managerA.id, merchantA.id, "2026-12-14");
  assert.equal(report.disputedHandovers, 0);
  await assert.rejects(
    service.acknowledgeCodHandover(driverA.userId, merchantA.id, handover.id),
    /already acknowledged/,
  );
  await assert.rejects(
    service.resolveCodHandoverDispute(managerA.id, merchantA.id, handover.id, {
      resolutionNote: "nothing to resolve",
    }),
    /not disputed/,
  );

  // Plain acknowledgement path on a second handover.
  const o2 = await orderInTransit(ctx, 2000);
  await deliver(ctx, o2.id);
  const h2 = await service.recordCodHandover(managerA.id, merchantA.id, driverA.id, {
    amountMinor: 2000,
  });
  const acked = await service.acknowledgeCodHandover(
    driverA.userId,
    merchantA.id,
    h2.id,
  );
  assert.equal(acked.ackStatus, "acknowledged");
  assert.equal(acked.acknowledgedBy, driverA.userId);
});

test("G-05 CSV import is atomic at execution stage", async () => {
  const inner = new InMemoryRepository();
  const failing = failingRepo(inner);
  const ctx = await setup(failing.repo);
  const csv = [
    "customerName,customerPhone,pickupAddress,dropoffAddress,itemDescription,codAmountMinor",
    "A,0555555551,Store,Home,Box,1000",
    "B,0555555552,Store,Home,Box,2000",
    "C,0555555553,Store,Home,Box,3000",
  ].join("\n");
  // Second order insert fails mid-import: zero orders may remain.
  failing.arm("insertOrder", 2);
  await assert.rejects(
    ctx.service.importOrders(ctx.managerA.id, ctx.merchantA.id, csv),
    /injected failure/,
  );
  failing.disarm();
  assert.deepEqual(
    await ctx.service.listOrders(ctx.managerA.id, ctx.merchantA.id),
    [],
  );
  const result = await ctx.service.importOrders(
    ctx.managerA.id,
    ctx.merchantA.id,
    csv,
  );
  assert.equal(result.imported, 3);
});

test("G-06 createDriver leaves no orphan user on validation or storage failure", async () => {
  const inner = new InMemoryRepository();
  const failing = failingRepo(inner);
  const ctx = await setup(failing.repo);
  const { service, merchantA, managerA } = ctx;

  // Bad phone validated before any write: the email stays usable.
  await assert.rejects(
    service.createDriver(managerA.id, merchantA.id, {
      name: "New Driver",
      email: "new-driver@example.com",
      phone: "not-a-phone",
    }),
    /phone/,
  );
  const created = await service.createDriver(managerA.id, merchantA.id, {
    name: "New Driver",
    email: "new-driver@example.com",
    phone: "0500000099",
  });
  assert.ok(created.id);

  // Storage failure on the driver row rolls the user back too.
  failing.arm("insertDriver");
  await assert.rejects(
    service.createDriver(managerA.id, merchantA.id, {
      name: "Second Driver",
      email: "second-driver@example.com",
      phone: "0500000098",
    }),
    /injected failure/,
  );
  failing.disarm();
  const second = await service.createDriver(managerA.id, merchantA.id, {
    name: "Second Driver",
    email: "second-driver@example.com",
    phone: "0500000098",
  });
  assert.ok(second.id);
});

test("G-14 merchant timezone boundaries, validation, settings", async () => {
  const ctx = await setup();
  const { service, admin, merchantA, managerA } = ctx;
  assert.equal(merchantA.timezone, "Asia/Riyadh");

  await assert.rejects(
    service.createMerchant(admin.id, { name: "Bad TZ", timezone: "Mars/Olympus" }),
    /IANA/,
  );
  await assert.rejects(
    service.createMerchant(admin.id, { name: "Offset TZ", timezone: "+03:00" }),
    /IANA/,
  );

  // 22:30Z on Dec 14 is 01:30 on Dec 15 in Riyadh.
  ctx.setClock("2026-12-14T22:30:00.000Z");
  await service.createOrder(managerA.id, merchantA.id, orderInput(1000));
  const day14 = await service.dailyReport(managerA.id, merchantA.id, "2026-12-14");
  const day15 = await service.dailyReport(managerA.id, merchantA.id, "2026-12-15");
  assert.equal(day14.timezone, "Asia/Riyadh");
  assert.equal(day14.ordersCreated, 0);
  assert.equal(day15.ordersCreated, 1);

  // Switching the merchant to UTC moves the same order to Dec 14.
  const updated = await service.updateMerchantSettings(managerA.id, merchantA.id, {
    timezone: "UTC",
  });
  assert.equal(updated.timezone, "UTC");
  assert.equal(
    (await service.getMerchantSettings(managerA.id, merchantA.id)).timezone,
    "UTC",
  );
  assert.equal(
    (await service.dailyReport(managerA.id, merchantA.id, "2026-12-14"))
      .ordersCreated,
    1,
  );
  await assert.rejects(
    service.updateMerchantSettings(managerA.id, merchantA.id, {
      timezone: "Not/AZone",
    }),
    /IANA/,
  );
});

test("G-14 per-driver attribution by event actor; pendingReturns as of period end", async () => {
  const ctx = await setup();
  const { service, merchantA, managerA, driverA, driverA2, repo } = ctx;

  // Order currently assigned to driverA2, but the delivered event
  // was acted by driverA: the report credits driverA.
  const at = "2026-12-14T08:00:00.000Z";
  await repo.insertOrder({
    id: "order-actor",
    merchantId: merchantA.id,
    customerName: "Customer",
    customerPhone: "0555555555",
    pickupAddress: "Store",
    dropoffAddress: "Home",
    items: [{ description: "Box", quantity: 1 }],
    weightGrams: null,
    codAmountMinor: 1000,
    status: "delivered",
    driverId: driverA2.id,
    trackingToken: "token-actor",
    confirmationCodeHash: "hash",
    createdBy: managerA.id,
    createdAt: at,
    updatedAt: at,
  });
  await repo.insertOrderEvent({
    id: "event-actor",
    merchantId: merchantA.id,
    orderId: "order-actor",
    fromStatus: "in_transit",
    toStatus: "delivered",
    actorId: driverA.userId,
    note: null,
    at,
  });
  const report = await service.dailyReport(managerA.id, merchantA.id, "2026-12-14");
  assert.equal(
    report.drivers.find((d) => d.driverId === driverA.id)?.deliveredCount,
    1,
  );
  assert.equal(
    report.drivers.find((d) => d.driverId === driverA2.id)?.deliveredCount,
    0,
  );

  // Return created Dec 14, receipt confirmed Dec 16: it was pending
  // at the end of Dec 14 and Dec 15, not at the end of Dec 16.
  const order = await orderInTransit(ctx, 3000);
  const orderReturn = await service.markOrderReturned(
    driverA.userId,
    merchantA.id,
    order.id,
    { reasonCode: "customer_refused" },
  );
  ctx.setClock("2026-12-16T08:00:00.000Z");
  await service.confirmReturnReceipt(managerA.id, merchantA.id, orderReturn.id);
  assert.equal(
    (await service.dailyReport(managerA.id, merchantA.id, "2026-12-14"))
      .pendingReturns,
    1,
  );
  assert.equal(
    (await service.dailyReport(managerA.id, merchantA.id, "2026-12-15"))
      .pendingReturns,
    1,
  );
  assert.equal(
    (await service.dailyReport(managerA.id, merchantA.id, "2026-12-16"))
      .pendingReturns,
    0,
  );
});

test("G-10 order edit with change log, only before pickup", async () => {
  const ctx = await setup();
  const { service, merchantA, managerA, staffA, driverA } = ctx;
  const order = await service.createOrder(
    managerA.id,
    merchantA.id,
    orderInput(5000),
  );
  const edited = await service.editOrder(staffA.id, merchantA.id, order.id, {
    customerPhone: "0555555599",
    dropoffAddress: "New Home, Riyadh",
    codAmountMinor: 6500,
    items: [{ description: "Big box", quantity: 2 }],
    note: "العميل صحّح العنوان",
  });
  assert.equal(edited.customerPhone, "0555555599");
  assert.equal(edited.codAmountMinor, 6500);
  const changes = await service.listOrderChanges(
    managerA.id,
    merchantA.id,
    order.id,
  );
  assert.equal(changes.length, 1);
  assert.equal(changes[0].actorId, staffA.id);
  assert.deepEqual(
    changes[0].changes.map((change) => change.field).sort(),
    ["codAmountMinor", "customerPhone", "dropoffAddress", "items"],
  );
  const codChange = changes[0].changes.find((c) => c.field === "codAmountMinor");
  assert.equal(codChange?.from, 5000);
  assert.equal(codChange?.to, 6500);

  // No-op edit writes no change record.
  await service.editOrder(managerA.id, merchantA.id, order.id, {
    codAmountMinor: 6500,
  });
  assert.equal(
    (await service.listOrderChanges(managerA.id, merchantA.id, order.id)).length,
    1,
  );
  // Drivers cannot edit; invalid values are validated like creation.
  await assert.rejects(
    service.editOrder(driverA.userId, merchantA.id, order.id, {
      codAmountMinor: 1,
    }),
    /cannot edit/,
  );
  await assert.rejects(
    service.editOrder(managerA.id, merchantA.id, order.id, {
      codAmountMinor: -5,
    }),
    /codAmountMinor/,
  );

  // After pickup nothing is editable.
  await service.assignOrder(managerA.id, merchantA.id, order.id, driverA.id);
  await service.advanceOrderStatus(driverA.userId, merchantA.id, order.id, "picked_up");
  await assert.rejects(
    service.editOrder(managerA.id, merchantA.id, order.id, {
      customerPhone: "0555555500",
    }),
    /only before pickup/,
  );
});

test("G-10 canonical reason codes for failed/return/cancel", async () => {
  const ctx = await setup();
  const { service, merchantA, managerA, driverA } = ctx;
  const order = await orderInTransit(ctx, 1000);

  // Structured callers must give a valid code for the outcome.
  await assert.rejects(
    service.advanceOrderStatus(driverA.userId, merchantA.id, order.id, "failed", {
      note: "no code",
    }),
    /reasonCode is required/,
  );
  await assert.rejects(
    service.advanceOrderStatus(driverA.userId, merchantA.id, order.id, "failed", {
      reasonCode: "damaged_goods" as any,
    }),
    /not valid for failed/,
  );
  await service.advanceOrderStatus(driverA.userId, merchantA.id, order.id, "failed", {
    reasonCode: "customer_no_answer",
    note: "اتصلت مرتين",
  });
  let events = await service.listOrderEvents(managerA.id, merchantA.id, order.id);
  const failed = events.find((event) => event.toStatus === "failed");
  assert.equal(failed?.reasonCode, "customer_no_answer");
  assert.equal(failed?.note, "اتصلت مرتين");

  // Legacy free-text note still works, recorded as code "other".
  await service.advanceOrderStatus(driverA.userId, merchantA.id, order.id, "in_transit");
  await service.advanceOrderStatus(
    driverA.userId,
    merchantA.id,
    order.id,
    "failed",
    "العنوان غير واضح",
  );
  events = await service.listOrderEvents(managerA.id, merchantA.id, order.id);
  const legacy = events.filter((event) => event.toStatus === "failed").at(-1);
  assert.equal(legacy?.reasonCode, "other");
  assert.equal(legacy?.note, "العنوان غير واضح");

  // Cancel with a code; return with a code via markOrderReturned.
  const o2 = await service.createOrder(managerA.id, merchantA.id, orderInput(100));
  await service.advanceOrderStatus(managerA.id, merchantA.id, o2.id, "cancelled", {
    reasonCode: "duplicate_order",
  });
  const cancelEvent = (
    await service.listOrderEvents(managerA.id, merchantA.id, o2.id)
  ).find((event) => event.toStatus === "cancelled");
  assert.equal(cancelEvent?.reasonCode, "duplicate_order");

  const o3 = await orderInTransit(ctx, 100);
  const orderReturn = await service.markOrderReturned(
    driverA.userId,
    merchantA.id,
    o3.id,
    { reasonCode: "damaged_goods", conditionNote: "الكرتون ممزق" },
  );
  assert.equal(orderReturn.reasonCode, "damaged_goods");
});

test("G-10 max delivery attempts, manager decision, stuck orders", async () => {
  const ctx = await setup();
  const { service, merchantA, managerA, driverA } = ctx;
  const order = await orderInTransit(ctx, 1000);
  const fail = () =>
    service.advanceOrderStatus(driverA.userId, merchantA.id, order.id, "failed", {
      reasonCode: "customer_unavailable",
    });
  const retry = () =>
    service.advanceOrderStatus(driverA.userId, merchantA.id, order.id, "in_transit");

  await fail(); // attempt 1
  // Cancel from failed is not available before the cap.
  await assert.rejects(
    service.advanceOrderStatus(managerA.id, merchantA.id, order.id, "cancelled", {
      reasonCode: "merchant_cancelled",
    }),
    /only be cancelled after/,
  );
  await retry();
  await fail(); // attempt 2
  await retry();
  await fail(); // attempt 3 = cap
  await assert.rejects(retry(), (error: any) => {
    assert.equal(error.code, "MAX_DELIVERY_ATTEMPTS");
    return true;
  });
  // Staff cannot approve; manager approval allows exactly one retry.
  await assert.rejects(
    service.approveDeliveryRetry(ctx.staffA.id, merchantA.id, order.id),
    /manager/,
  );
  await service.approveDeliveryRetry(managerA.id, merchantA.id, order.id, {
    note: "العميل أكد التواجد",
  });
  await retry();
  await fail(); // attempt 4
  await assert.rejects(retry(), /attempts exhausted/);
  // Manager decision: cancel now works.
  const cancelled = await service.advanceOrderStatus(
    managerA.id,
    merchantA.id,
    order.id,
    "cancelled",
    { reasonCode: "customer_cancelled" },
  );
  assert.equal(cancelled.status, "cancelled");
  assert.equal(cancelled.deliveryAttempts, 4);

  // Stuck orders: non-terminal and stale only, oldest first.
  const stuckOrder = await service.createOrder(
    managerA.id,
    merchantA.id,
    orderInput(100),
  );
  ctx.setClock("2026-12-15T09:00:00.000Z"); // 25h later
  const fresh = await service.createOrder(managerA.id, merchantA.id, orderInput(100));
  const stuck = await service.listStuckOrders(managerA.id, merchantA.id);
  assert.deepEqual(
    stuck.map((entry) => entry.order.id),
    [stuckOrder.id],
  );
  assert.ok(stuck[0].ageHours >= 24);
  assert.equal(stuck[0].awaitingManagerDecision, false);
  assert.ok(fresh.id);
  assert.deepEqual(
    await service.listStuckOrders(managerA.id, merchantA.id, {
      thresholdHours: 48,
    }),
    [],
  );
});

test("G-11 disable user/driver, last-manager protection, role change", async () => {
  const ctx = await setup();
  const { service, admin, merchantA, merchantB, managerA, managerB, staffA, driverA } =
    ctx;

  // Last active manager can be neither disabled nor demoted.
  await assert.rejects(
    service.disableUser(admin.id, merchantB.id, managerB.id),
    /last active merchant manager/,
  );
  await assert.rejects(
    service.changeUserRole(admin.id, merchantB.id, managerB.id, "merchant_staff"),
    /last active merchant manager/,
  );

  // Disable staff: they can no longer act; re-enable restores.
  await service.disableUser(managerA.id, merchantA.id, staffA.id, {
    reason: "إجازة",
  });
  await assert.rejects(
    service.createOrder(staffA.id, merchantA.id, orderInput(100)),
    /disabled/,
  );
  await assert.rejects(
    service.disableUser(managerA.id, merchantA.id, staffA.id),
    /already disabled/,
  );
  await service.enableUser(managerA.id, merchantA.id, staffA.id);
  await service.createOrder(staffA.id, merchantA.id, orderInput(100));

  // A second manager can be demoted; driver roles cannot change.
  const manager2 = await service.createUser(managerA.id, merchantA.id, {
    name: "Manager Two",
    email: "manager-two@example.com",
    role: "merchant_manager",
  });
  const demoted = await service.changeUserRole(
    managerA.id,
    merchantA.id,
    manager2.id,
    "merchant_staff",
  );
  assert.equal(demoted.role, "merchant_staff");
  await assert.rejects(
    service.changeUserRole(managerA.id, merchantA.id, driverA.userId, "merchant_staff"),
    /cannot be changed/,
  );

  // Deactivated driver: no assignment, no field progress.
  const order = await service.createOrder(managerA.id, merchantA.id, orderInput(1000));
  await service.assignOrder(managerA.id, merchantA.id, order.id, driverA.id);
  await service.setDriverActive(managerA.id, merchantA.id, driverA.id, false, {
    reason: "صيانة المركبة",
  });
  await assert.rejects(
    service.advanceOrderStatus(driverA.userId, merchantA.id, order.id, "picked_up"),
    /not active/,
  );
  const o2 = await service.createOrder(managerA.id, merchantA.id, orderInput(100));
  await assert.rejects(
    service.assignOrder(managerA.id, merchantA.id, o2.id, driverA.id),
    /not active/,
  );
  await service.setDriverActive(managerA.id, merchantA.id, driverA.id, true);
  await service.advanceOrderStatus(driverA.userId, merchantA.id, order.id, "picked_up");

  // Disabling the driver's login also deactivates the profile;
  // enabling the login alone does not reactivate the profile.
  await service.disableUser(managerA.id, merchantA.id, driverA.userId);
  await assert.rejects(
    service.advanceOrderStatus(driverA.userId, merchantA.id, order.id, "in_transit"),
    /disabled/,
  );
  await service.enableUser(managerA.id, merchantA.id, driverA.userId);
  await assert.rejects(
    service.advanceOrderStatus(driverA.userId, merchantA.id, order.id, "in_transit"),
    /not active/,
  );
  await service.setDriverActive(managerA.id, merchantA.id, driverA.id, true);
  await service.advanceOrderStatus(driverA.userId, merchantA.id, order.id, "in_transit");
});
