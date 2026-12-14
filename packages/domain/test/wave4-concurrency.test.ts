import assert from "node:assert/strict";
import { test } from "node:test";
import { DomainError } from "../src/errors.ts";
import { InMemoryRepository } from "../src/repository.ts";
import { LogisticsService } from "../src/services.ts";

/**
 * Wave 4 hardening: larger parallel-load concurrency tests.
 *
 * The domain service serializes mutations within the process (see
 * the LogisticsService constructor), so check-then-write sequences
 * — deliver vs. duplicate delivery, handover vs. outstanding cash,
 * debt collection vs. write-off, assign vs. assign, create vs.
 * externalRef replay — must never double-spend cash, lose an
 * update, or drive a balance negative, however calls interleave.
 * These tests fire 30–100 concurrent calls per phase (well beyond
 * the pairs in validation.test.ts) and assert exact totals, exact
 * success/rejection counts, and reconciliation through the public
 * surface (driverCodSummary, dailyReport, exportSettlements,
 * listCustomerDebts, listCodHandovers, listCashAdjustments,
 * listOrderEvents, listOrderProofs).
 *
 * Photo proof only: no confirmation-code scrypt verification.
 * Order creation still hashes a code, so creation counts are sized
 * to keep the whole file in single-digit seconds.
 */

const PHOTO_REF =
  "proofs/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa.jpg";
const REPORT_DATE = "2026-12-14"; // clock is 11:00 Asia/Riyadh that day

async function setup() {
  let seq = 0;
  const service = new LogisticsService(new InMemoryRepository(), {
    idGen: () => `id-${++seq}`,
    now: () => "2026-12-14T08:00:00.000Z",
    trackingTokenGen: () => `token-${++seq}-unguessable`,
    confirmationCodeGen: () => "123456",
  });
  const admin = await service.bootstrapPlatformAdmin({
    name: "Admin",
    email: "admin@example.com",
  });
  return { service, admin };
}

async function makeMerchant(
  service: LogisticsService,
  admin: any,
  label: string,
  driverCount: number,
) {
  const merchant = await service.createMerchant(admin.id, {
    name: `Store ${label}`,
  });
  const manager = await service.createUser(admin.id, merchant.id, {
    name: `Manager ${label}`,
    email: `manager-${label.toLowerCase()}@example.com`,
    role: "merchant_manager",
  });
  const drivers: any[] = [];
  for (let n = 1; n <= driverCount; n += 1) {
    drivers.push(
      await service.createDriver(manager.id, merchant.id, {
        name: `Driver ${label}${n}`,
        email: `driver-${label.toLowerCase()}${n}@example.com`,
        phone: `05000000${n}`,
      }),
    );
  }
  return { merchant, manager, drivers };
}

function orderInput(codAmountMinor: number, externalRef?: string) {
  return {
    customerName: "Customer",
    customerPhone: "0555555555",
    pickupAddress: "Store, Riyadh",
    dropoffAddress: "Home, Riyadh",
    items: [{ description: "Box", quantity: 1 }],
    codAmountMinor,
    ...(externalRef ? { externalRef } : {}),
  };
}

async function inTransitOrder(
  service: LogisticsService,
  ctx: { merchant: any; manager: any },
  driver: any,
  codAmountMinor: number,
) {
  const order = await service.createOrder(
    ctx.manager.id,
    ctx.merchant.id,
    orderInput(codAmountMinor),
  );
  await service.assignOrder(ctx.manager.id, ctx.merchant.id, order.id, driver.id);
  await service.advanceOrderStatus(driver.userId, ctx.merchant.id, order.id, "picked_up");
  await service.advanceOrderStatus(driver.userId, ctx.merchant.id, order.id, "in_transit");
  return order;
}

const deliverFull = (
  service: LogisticsService,
  merchantId: string,
  driver: any,
  orderId: string,
) =>
  service.deliverOrder(driver.userId, merchantId, orderId, {
    proof: { type: "photo" as const, photoRef: PHOTO_REF },
  });

function split<T>(results: PromiseSettledResult<T>[]) {
  const fulfilled = results.filter(
    (r): r is PromiseFulfilledResult<T> => r.status === "fulfilled",
  );
  const rejected = results.filter(
    (r): r is PromiseRejectedResult => r.status === "rejected",
  );
  for (const r of rejected) {
    assert.ok(
      r.reason instanceof DomainError,
      `rejection is a domain error, got: ${String(r.reason)}`,
    );
  }
  return { fulfilled, rejected };
}

test("wave4 concurrency: 50 concurrent deliveries with duplicate replays collect COD exactly once (2 merchants)", async (t) => {
  const { service, admin } = await setup();
  const contexts = [
    await makeMerchant(service, admin, "A", 2),
    await makeMerchant(service, admin, "B", 2),
  ];
  // 25 in-transit orders per merchant, alternating drivers, varied COD.
  const jobs: { ctx: (typeof contexts)[number]; driver: any; order: any; cod: number }[] = [];
  for (const ctx of contexts) {
    for (let i = 0; i < 25; i += 1) {
      const driver = ctx.drivers[i % ctx.drivers.length];
      const cod = 5000 + i * 137;
      const order = await inTransitOrder(service, ctx, driver, cod);
      jobs.push({ ctx, driver, order, cod });
    }
  }

  // 100 concurrent calls: every delivery fired twice (the second is
  // an idempotent-replay / double-tap duplicate that must reject).
  const started = Date.now();
  const results = await Promise.allSettled(
    jobs.flatMap((job) => [
      deliverFull(service, job.ctx.merchant.id, job.driver, job.order.id),
      deliverFull(service, job.ctx.merchant.id, job.driver, job.order.id),
    ]),
  );
  t.diagnostic(`100 concurrent deliver calls settled in ${Date.now() - started}ms`);
  const { fulfilled, rejected } = split(results);
  assert.equal(fulfilled.length, 50, "exactly one delivery per order succeeds");
  assert.equal(rejected.length, 50, "every duplicate replay rejects");
  assert.equal(
    new Set(fulfilled.map((r) => r.value.order.id)).size,
    50,
    "no order delivered twice",
  );
  for (const r of fulfilled) {
    assert.equal(r.value.order.status, "delivered");
    assert.equal(r.value.cod.collectedMinor, r.value.cod.expectedMinor);
    assert.equal(r.value.cod.outstandingMinor, 0);
  }

  for (const ctx of contexts) {
    const own = jobs.filter((j) => j.ctx === ctx);
    const expectedTotal = own.reduce((s, j) => s + j.cod, 0);
    for (const driver of ctx.drivers) {
      const expected = own
        .filter((j) => j.driver.id === driver.id)
        .reduce((s, j) => s + j.cod, 0);
      const summary = await service.driverCodSummary(
        ctx.manager.id,
        ctx.merchant.id,
        driver.id,
      );
      assert.equal(summary.totalCollectedMinor, expected);
      assert.equal(summary.totalHandedOverMinor, 0);
      assert.equal(summary.outstandingMinor, expected);
      assert.equal(summary.ordersWithOutstanding.length, own.filter((j) => j.driver.id === driver.id).length);
    }
    const report = await service.dailyReport(ctx.manager.id, ctx.merchant.id, REPORT_DATE);
    assert.equal(report.delivered, 25);
    assert.equal(report.codCollectedMinor, expectedTotal);
    assert.equal(report.codOutstandingMinor, expectedTotal);
    const collections = (
      await service.exportSettlements(ctx.manager.id, ctx.merchant.id)
    ).filter((r: any) => r.recordType === "collection");
    assert.equal(collections.length, 25, "one collection row per delivery");
    assert.equal(new Set(collections.map((r: any) => r.orderId)).size, 25);
    assert.equal(
      collections.reduce((s: number, r: any) => s + r.collectedMinor, 0),
      expectedTotal,
    );
    const orders = await service.listOrders(ctx.manager.id, ctx.merchant.id);
    assert.ok(orders.every((o: any) => o.status === "delivered"));
    for (const job of own) {
      const proofs = await service.listOrderProofs(
        ctx.manager.id,
        ctx.merchant.id,
        job.order.id,
      );
      assert.equal(proofs.length, 1, "exactly one proof per order");
    }
  }
});

test("wave4 concurrency: 50 concurrent handovers and adjustments never overdraw driver cash", async (t) => {
  const { service, admin } = await setup();
  const ctx = await makeMerchant(service, admin, "A", 1);
  const driver = ctx.drivers[0];
  for (let i = 0; i < 10; i += 1) {
    const order = await inTransitOrder(service, ctx, driver, 10000);
    await deliverFull(service, ctx.merchant.id, driver, order.id);
  }
  const summaryOf = () =>
    service.driverCodSummary(ctx.manager.id, ctx.merchant.id, driver.id);
  assert.equal((await summaryOf()).outstandingMinor, 100000);

  // 50 concurrent handovers of 3000 against 100000: floor = 33 fit.
  let started = Date.now();
  let { fulfilled, rejected } = split(
    await Promise.allSettled(
      Array.from({ length: 50 }, () =>
        service.recordCodHandover(ctx.manager.id, ctx.merchant.id, driver.id, {
          amountMinor: 3000,
        }),
      ),
    ),
  );
  t.diagnostic(`50 concurrent handovers settled in ${Date.now() - started}ms`);
  assert.equal(fulfilled.length, 33);
  assert.equal(rejected.length, 17);
  assert.equal(new Set(fulfilled.map((r) => r.value.id)).size, 33);
  let summary = await summaryOf();
  assert.equal(summary.totalHandedOverMinor, 99000);
  assert.equal(summary.outstandingMinor, 1000);
  const handovers = await service.listCodHandovers(
    ctx.manager.id,
    ctx.merchant.id,
    driver.id,
  );
  assert.equal(handovers.length, 33);
  assert.equal(handovers.reduce((s: number, h: any) => s + h.amountMinor, 0), 99000);

  // 20 concurrent shortage adjustments of 100 against the remaining
  // 1000: exactly 10 fit, outstanding lands on exactly zero.
  ({ fulfilled, rejected } = split(
    await Promise.allSettled(
      Array.from({ length: 20 }, () =>
        service.recordCashAdjustment(ctx.manager.id, ctx.merchant.id, driver.id, {
          kind: "discrepancy_shortage",
          amountMinor: 100,
          reason: "concurrent shortage",
        }),
      ),
    ),
  ));
  assert.equal(fulfilled.length, 10);
  assert.equal(rejected.length, 10);
  summary = await summaryOf();
  assert.equal(summary.totalAdjustmentsMinor, -1000);
  assert.equal(summary.outstandingMinor, 0);

  // At zero, 30 concurrent negative adjustments all reject: the
  // balance can never be driven negative under load.
  ({ fulfilled, rejected } = split(
    await Promise.allSettled(
      Array.from({ length: 30 }, () =>
        service.recordCashAdjustment(ctx.manager.id, ctx.merchant.id, driver.id, {
          kind: "correction",
          amountMinor: -100,
          reason: "concurrent negative correction",
        }),
      ),
    ),
  ));
  assert.equal(fulfilled.length, 0);
  assert.equal(rejected.length, 30);
  assert.equal((await summaryOf()).outstandingMinor, 0);

  // Mixed load, no lost updates: 20 overage adjustments (+500)
  // interleaved with 20 handovers (500), starting from zero. Each
  // overage funds the handover behind it; all 40 succeed and the
  // ledger totals move by exactly 10000 on both sides.
  started = Date.now();
  const mixed = await Promise.allSettled(
    Array.from({ length: 20 }, () => [
      service.recordCashAdjustment(ctx.manager.id, ctx.merchant.id, driver.id, {
        kind: "discrepancy_overage" as const,
        amountMinor: 500,
        reason: "concurrent overage",
      }),
      service.recordCodHandover(ctx.manager.id, ctx.merchant.id, driver.id, {
        amountMinor: 500,
      }),
    ]).flat(),
  );
  t.diagnostic(`40 mixed concurrent money calls settled in ${Date.now() - started}ms`);
  ({ fulfilled, rejected } = split(mixed));
  assert.equal(fulfilled.length, 40);
  assert.equal(rejected.length, 0);
  summary = await summaryOf();
  assert.equal(summary.totalCollectedMinor, 100000);
  assert.equal(summary.totalHandedOverMinor, 99000 + 10000);
  assert.equal(summary.totalAdjustmentsMinor, -1000 + 10000);
  assert.equal(summary.outstandingMinor, 0);
  assert.equal(
    summary.outstandingMinor,
    summary.totalCollectedMinor -
      summary.totalHandedOverMinor +
      summary.totalAdjustmentsMinor,
  );
  const adjustments = await service.listCashAdjustments(
    ctx.manager.id,
    ctx.merchant.id,
    driver.id,
  );
  assert.equal(adjustments.length, 10 + 20);
  assert.equal(
    adjustments.reduce((s: number, a: any) => s + a.amountMinor, 0),
    summary.totalAdjustmentsMinor,
  );
  const report = await service.dailyReport(ctx.manager.id, ctx.merchant.id, REPORT_DATE);
  assert.equal(report.codCollectedMinor, 100000);
  assert.equal(report.codHandedOverMinor, summary.totalHandedOverMinor);
  assert.equal(report.codAdjustmentsMinor, summary.totalAdjustmentsMinor);
  assert.equal(report.codOutstandingMinor, 0);
});

test("wave4 concurrency: debt collections racing write-offs settle a partial-COD debt exactly once", async () => {
  const { service, admin } = await setup();
  const ctx = await makeMerchant(service, admin, "A", 1);
  const driver = ctx.drivers[0];
  const order = await inTransitOrder(service, ctx, driver, 50000);
  await service.deliverOrder(driver.userId, ctx.merchant.id, order.id, {
    proof: { type: "photo", photoRef: PHOTO_REF },
    collectedMinor: 10000,
    allowPartial: true,
  }); // customer debt: 40000

  const race = () =>
    Promise.allSettled(
      Array.from({ length: 25 }, () => [
        service.recordDebtCollection(ctx.manager.id, ctx.merchant.id, order.id, {
          amountMinor: 1000,
          collectedBy: "driver" as const,
          driverId: driver.id,
        }),
        service.writeOffCustomerDebt(ctx.manager.id, ctx.merchant.id, order.id, {
          amountMinor: 1000,
          reason: "concurrent write-off",
        }),
      ]).flat(),
    );

  // 50 concurrent claims of 1000 against a 40000 debt: exactly 40 fit.
  const results = await race();
  const { fulfilled, rejected } = split(results);
  assert.equal(fulfilled.length, 40);
  assert.equal(rejected.length, 10);
  const collectSuccesses = results.filter(
    (r, i) => i % 2 === 0 && r.status === "fulfilled",
  ).length;
  const writeOffSuccesses = results.filter(
    (r, i) => i % 2 === 1 && r.status === "fulfilled",
  ).length;
  assert.equal(collectSuccesses + writeOffSuccesses, 40);

  const debt = await service.getCustomerDebt(ctx.manager.id, ctx.merchant.id, order.id);
  assert.ok(debt);
  assert.equal(debt.originalDebtMinor, 40000);
  assert.equal(debt.debtCollectedMinor, collectSuccesses * 1000);
  assert.equal(debt.writtenOffMinor, writeOffSuccesses * 1000);
  assert.equal(debt.outstandingMinor, 0, "debt settled, never negative");

  const summary = await service.driverCodSummary(
    ctx.manager.id,
    ctx.merchant.id,
    driver.id,
  );
  assert.equal(summary.totalDebtCollectedMinor, collectSuccesses * 1000);
  assert.equal(summary.totalCollectedMinor, 10000 + collectSuccesses * 1000);
  assert.equal(summary.outstandingMinor, summary.totalCollectedMinor);

  const report = await service.dailyReport(ctx.manager.id, ctx.merchant.id, REPORT_DATE);
  assert.equal(report.debtCollectedByDriverMinor, collectSuccesses * 1000);
  assert.equal(report.debtWrittenOffMinor, writeOffSuccesses * 1000);
  assert.equal(report.customerDebtOutstandingMinor, 0);
  assert.equal(report.codCollectedMinor, 10000 + collectSuccesses * 1000);
  assert.equal(report.codOutstandingMinor, summary.outstandingMinor);

  // Replaying the whole race against the settled debt: every call
  // rejects and no total moves (no double collection on retry).
  const replay = split(await race());
  assert.equal(replay.fulfilled.length, 0);
  assert.equal(replay.rejected.length, 50);
  const after = await service.driverCodSummary(
    ctx.manager.id,
    ctx.merchant.id,
    driver.id,
  );
  assert.deepEqual(after, summary);
  assert.equal(
    (await service.getCustomerDebt(ctx.manager.id, ctx.merchant.id, order.id))
      ?.outstandingMinor,
    0,
  );
});

test("wave4 concurrency: assign race, externalRef replay race, and concurrent creates lose nothing", async () => {
  const { service, admin } = await setup();
  const ctx = await makeMerchant(service, admin, "A", 5);

  // 50 concurrent assigns of one new order to 5 drivers: one winner.
  const order = await service.createOrder(
    ctx.manager.id,
    ctx.merchant.id,
    orderInput(9000),
  );
  const assignResults = await Promise.allSettled(
    Array.from({ length: 50 }, (_, i) =>
      service.assignOrder(
        ctx.manager.id,
        ctx.merchant.id,
        order.id,
        ctx.drivers[i % ctx.drivers.length].id,
      ),
    ),
  );
  const assign = split(assignResults);
  assert.equal(assign.fulfilled.length, 1);
  assert.equal(assign.rejected.length, 49);
  const winner = assign.fulfilled[0].value;
  assert.equal(winner.status, "assigned");
  const current = await service.getOrder(ctx.manager.id, ctx.merchant.id, order.id);
  assert.equal(current.status, "assigned");
  assert.equal(current.driverId, winner.driverId);
  const events = await service.listOrderEvents(ctx.manager.id, ctx.merchant.id, order.id);
  assert.equal(
    events.filter((e: any) => e.toStatus === "assigned").length,
    1,
    "exactly one assignment event",
  );

  // 30 concurrent creates replaying one externalRef: one order.
  const replayResults = await Promise.allSettled(
    Array.from({ length: 30 }, () =>
      service.createOrder(
        ctx.manager.id,
        ctx.merchant.id,
        orderInput(7000, "store-order-replay-1"),
      ),
    ),
  );
  const replay = split(replayResults);
  assert.equal(replay.fulfilled.length, 1);
  assert.equal(replay.rejected.length, 29);
  assert.equal(
    (await service.listOrders(ctx.manager.id, ctx.merchant.id)).length,
    2,
    "replay created no duplicates",
  );

  // 30 concurrent creates with distinct externalRefs: all succeed,
  // unique ids, and order numbers form a contiguous block with no
  // gaps or collisions (no lost update in the sequence).
  const createResults = await Promise.allSettled(
    Array.from({ length: 30 }, (_, i) =>
      service.createOrder(
        ctx.manager.id,
        ctx.merchant.id,
        orderInput(1000 + i, `store-order-${i}`),
      ),
    ),
  );
  const created = split(createResults);
  assert.equal(created.fulfilled.length, 30);
  assert.equal(created.rejected.length, 0);
  assert.equal(new Set(created.fulfilled.map((r) => r.value.id)).size, 30);
  const numbers = created.fulfilled
    .map((r) => r.value.orderNumber)
    .sort((x: number, y: number) => x - y);
  assert.deepEqual(
    numbers,
    Array.from({ length: 30 }, (_, i) => i + 3),
    "order numbers 3..32, contiguous (2 orders existed before)",
  );
  const all = await service.listOrders(ctx.manager.id, ctx.merchant.id);
  assert.equal(all.length, 32);
  assert.equal(new Set(all.map((o: any) => o.orderNumber)).size, 32);
  assert.equal(new Set(all.map((o: any) => o.trackingToken)).size, 32);
});

test("wave4 concurrency: deliveries racing handovers for the same driver keep exact totals", async () => {
  const { service, admin } = await setup();
  const ctx = await makeMerchant(service, admin, "A", 1);
  const driver = ctx.drivers[0];
  const orders: any[] = [];
  for (let i = 0; i < 20; i += 1) {
    orders.push(await inTransitOrder(service, ctx, driver, 5000));
  }

  // Interleaved handover/delivery pairs, handover first: the first
  // handover finds no cash and rejects; each delivery then funds
  // the next handover. Exact counts pin the serialization, and the
  // totals must reconcile however the calls were scheduled.
  const calls: Promise<any>[] = [];
  for (const order of orders) {
    calls.push(
      service.recordCodHandover(ctx.manager.id, ctx.merchant.id, driver.id, {
        amountMinor: 5000,
      }),
    );
    calls.push(deliverFull(service, ctx.merchant.id, driver, order.id));
  }
  const results = await Promise.allSettled(calls);
  const { fulfilled, rejected } = split(results);
  const handoverResults = results.filter((_, i) => i % 2 === 0);
  const deliveryResults = results.filter((_, i) => i % 2 === 1);
  assert.equal(deliveryResults.filter((r) => r.status === "fulfilled").length, 20);
  assert.equal(handoverResults.filter((r) => r.status === "fulfilled").length, 19);
  assert.equal(fulfilled.length, 39);
  assert.equal(rejected.length, 1);

  const summary = await service.driverCodSummary(
    ctx.manager.id,
    ctx.merchant.id,
    driver.id,
  );
  assert.equal(summary.totalCollectedMinor, 20 * 5000);
  assert.equal(summary.totalHandedOverMinor, 19 * 5000);
  assert.equal(summary.outstandingMinor, 5000);
  assert.ok(summary.outstandingMinor >= 0);
  const report = await service.dailyReport(ctx.manager.id, ctx.merchant.id, REPORT_DATE);
  assert.equal(report.delivered, 20);
  assert.equal(report.codCollectedMinor, summary.totalCollectedMinor);
  assert.equal(report.codHandedOverMinor, summary.totalHandedOverMinor);
  assert.equal(report.codOutstandingMinor, summary.outstandingMinor);
  const collections = (
    await service.exportSettlements(ctx.manager.id, ctx.merchant.id)
  ).filter((r: any) => r.recordType === "collection");
  assert.equal(collections.length, 20);
  assert.equal(new Set(collections.map((r: any) => r.orderId)).size, 20);
});
