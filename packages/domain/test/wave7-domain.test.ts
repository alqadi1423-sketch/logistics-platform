import assert from "node:assert/strict";
import { test } from "node:test";
import {
  buildReportWindowData,
  InMemoryRepository,
} from "../src/repository.ts";
import { LogisticsService } from "../src/services.ts";
import { SqliteRepository } from "../src/sqlite-repository.ts";
import {
  quoteDeliveryFee,
  volumetricWeightGrams,
} from "../src/pricing.ts";

/**
 * Wave 7 domain: indexed report window (equivalence + plans),
 * batch labels, customer self-service, parcel depth (volumetric,
 * driver cash limit, partial item delivery), return pickups.
 * Defaults stay proposal/off where an owner decision is pending.
 */

async function setup(repo: any = new InMemoryRepository()) {
  let seq = 0;
  let clock = "2026-12-14T08:00:00.000Z";
  const service = new LogisticsService(repo, {
    idGen: () => `id-${++seq}`,
    now: () => clock,
    trackingTokenGen: () => `token-${++seq}-unguessable`,
    confirmationCodeGen: () => "123456",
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
  return {
    repo, service, admin, merchant, manager, staff, driver,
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

async function toInTransit(c: any, order: any) {
  await c.service.assignOrder(c.manager.id, c.merchant.id, order.id, c.driver.id);
  await c.service.advanceOrderStatus(c.driver.userId, c.merchant.id, order.id, "picked_up");
  await c.service.advanceOrderStatus(c.driver.userId, c.merchant.id, order.id, "in_transit");
}

test("report window: sqlite indexed data equals reference computation", async () => {
  const c = await setup(new SqliteRepository(":memory:"));
  const branch = await c.service.createBranch(c.manager.id, c.merchant.id, {
    name: "North",
  } as any);
  // Day 1 (2026-12-14 UTC; merchant tz Asia/Riyadh = UTC+3, so the
  // local day starts 2026-12-13T21:00Z).
  const delivered = await c.service.createOrder(
    c.manager.id, c.merchant.id, orderInput({ branchId: branch.id }),
  );
  await toInTransit(c, delivered);
  await c.service.deliverOrder(c.driver.userId, c.merchant.id, delivered.id, {
    proof: { type: "confirmation_code", code: "123456" },
    collectedMinor: 8000,
    allowPartial: true,
  } as any);
  const failed = await c.service.createOrder(
    c.manager.id, c.merchant.id, orderInput(),
  );
  await toInTransit(c, failed);
  await c.service.advanceOrderStatus(
    c.driver.userId, c.merchant.id, failed.id, "failed",
    { reasonCode: "customer_no_answer" } as any,
  );
  const returned = await c.service.createOrder(
    c.manager.id, c.merchant.id, orderInput({ codAmountMinor: 5000 }),
  );
  await toInTransit(c, returned);
  await c.service.markOrderReturned(c.driver.userId, c.merchant.id, returned.id, {
    reasonCode: "customer_refused",
  } as any);
  await c.service.recordCodHandover(c.manager.id, c.merchant.id, c.driver.id, {
    amountMinor: 3000,
  } as any);
  // Next local day: debt collection + another order.
  c.setClock("2026-12-15T08:00:00.000Z");
  const debts = await c.service.listCustomerDebts(c.manager.id, c.merchant.id);
  assert.equal(debts.length, 1);
  await c.service.recordDebtCollection(c.manager.id, c.merchant.id, debts[0].orderId, {
    amountMinor: 2000, collectedBy: "driver", driverId: c.driver.id,
  } as any);
  await c.service.createOrder(c.manager.id, c.merchant.id, orderInput());

  const repo = c.repo as SqliteRepository;
  const rows = {
    orders: await repo.listOrdersByMerchant(c.merchant.id),
    events: await repo.listOrderEventsByMerchant(c.merchant.id),
    collections: await repo.listCodCollectionsByMerchant(c.merchant.id),
    handovers: await repo.listCodHandoversByMerchant(c.merchant.id),
    adjustments: await repo.listCashAdjustmentsByMerchant(c.merchant.id),
    debtCollections: await repo.listDebtCollectionsByMerchant(c.merchant.id),
    writeOffs: await repo.listDebtWriteOffsByMerchant(c.merchant.id),
    returns: await repo.listOrderReturnsByMerchant(c.merchant.id),
  };
  for (const [start, end, branchId] of [
    ["2026-12-13T21:00:00.000Z", "2026-12-14T21:00:00.000Z", undefined],
    ["2026-12-14T21:00:00.000Z", "2026-12-15T21:00:00.000Z", undefined],
    ["2026-12-13T21:00:00.000Z", "2026-12-20T21:00:00.000Z", undefined],
    ["2026-12-13T21:00:00.000Z", "2026-12-14T21:00:00.000Z", branch.id],
  ] as const) {
    const expected = buildReportWindowData(
      rows, c.merchant.id, start, end, branchId,
    );
    const actual = await repo.getReportWindowData(
      c.merchant.id, start, end, branchId,
    );
    const sortById = (list: any[]) =>
      [...list].sort((a, b) => a.id.localeCompare(b.id));
    assert.deepEqual(sortById(actual.orders), sortById(expected.orders));
    assert.deepEqual(sortById(actual.events), sortById(expected.events));
    const { orders: _o, events: _e, ...actualMoney } = actual;
    const { orders: _o2, events: _e2, ...expectedMoney } = expected;
    assert.deepEqual(actualMoney, expectedMoney);
  }

  // Daily report numbers through the indexed path.
  const daily = await c.service.dailyReport(
    c.manager.id, c.merchant.id, "2026-12-14",
  );
  assert.equal(daily.ordersCreated, 3);
  assert.equal(daily.delivered, 1);
  assert.equal(daily.failed, 1);
  assert.equal(daily.returned, 1);
  assert.equal(daily.codCollectedMinor, 8000);
  assert.equal(daily.codHandedOverMinor, 3000);
  assert.equal(daily.codOutstandingMinor, 5000);
  assert.equal(daily.customerDebtOutstandingMinor, 2000);
  assert.equal(daily.pendingReturns, 1);

  // Query plans: every report query seeks via an index.
  const plans = repo.explainReportWindowQueries(
    c.merchant.id,
    "2026-12-13T21:00:00.000Z",
    "2026-12-14T21:00:00.000Z",
  );
  assert.ok(plans.length >= 10);
  for (const { name, plan } of plans) {
    const text = plan.join(" | ");
    assert.match(text, /SEARCH .* USING (COVERING )?INDEX/, `${name}: ${text}`);
    assert.doesNotMatch(
      text,
      /(^|\| )SCAN (orders|order_events|cod_collections|cod_handovers|cash_adjustments|debt_collections|debt_write_offs|order_returns)( |$|\|)/,
      `${name}: ${text}`,
    );
  }
  repo.close();
});

test("batch labels: one call, dedupe, per-order failures", async () => {
  const c = await setup();
  const a = await c.service.createOrder(c.manager.id, c.merchant.id, orderInput());
  const b = await c.service.createOrder(c.manager.id, c.merchant.id, orderInput());
  const result = await c.service.getOrderLabels(
    c.staff.id, c.merchant.id, [a.id, b.id, a.id, "missing-id"],
  );
  assert.equal(result.labels.length, 2);
  assert.equal(result.labels[0].orderNumber, a.orderNumber);
  assert.match(result.labels[0].barcodeSvg, /<svg/);
  assert.equal(result.failures.length, 1);
  assert.equal(result.failures[0].orderId, "missing-id");
  await assert.rejects(
    c.service.getOrderLabels(c.driver.userId, c.merchant.id, [a.id]),
    /manager\/staff/,
  );
  await assert.rejects(
    c.service.getOrderLabels(
      c.manager.id, c.merchant.id,
      Array.from({ length: 101 }, (_, i) => `x${i}`),
    ),
    /At most 100/,
  );
});

test("customer requests: token create, manager approve/reject, no PII leak", async () => {
  const c = await setup();
  const order = await c.service.createOrder(
    c.manager.id, c.merchant.id, orderInput(),
  );
  const token = order.trackingToken;
  const created = await c.service.createCustomerRequest(token, {
    type: "reschedule",
    requestedWindowStart: "2026-12-15T10:00:00.000Z",
    requestedWindowEnd: "2026-12-15T12:00:00.000Z",
    note: "afternoon please",
  });
  assert.equal(created.request.status, "pending");
  // Duplicate pending of same type refused; order unchanged pre-approval.
  await assert.rejects(
    c.service.createCustomerRequest(token, {
      type: "reschedule",
      requestedWindowStart: "2026-12-16T10:00:00.000Z",
      requestedWindowEnd: "2026-12-16T12:00:00.000Z",
    }),
    /already exists/,
  );
  let fresh = await c.service.getOrder(c.manager.id, c.merchant.id, order.id);
  assert.equal(fresh.deliveryWindowStart ?? null, null);

  const noteReq = await c.service.createCustomerRequest(token, {
    type: "address_note",
    note: "Gate code 42, ring twice",
  });
  const queue = await c.service.listCustomerRequests(
    c.staff.id, c.merchant.id, { status: "pending" },
  );
  assert.equal(queue.length, 2);

  // Staff cannot decide; manager approves reschedule, rejects note.
  await assert.rejects(
    c.service.decideCustomerRequest(
      c.staff.id, c.merchant.id, order.id, created.request.id,
      { decision: "approved" },
    ),
  );
  const decided = await c.service.decideCustomerRequest(
    c.manager.id, c.merchant.id, order.id, created.request.id,
    { decision: "approved" },
  );
  assert.equal(decided.order.deliveryWindowStart, "2026-12-15T10:00:00.000Z");
  await c.service.decideCustomerRequest(
    c.manager.id, c.merchant.id, order.id, noteReq.request.id,
    { decision: "rejected", note: "call us" },
  );
  fresh = await c.service.getOrder(c.manager.id, c.merchant.id, order.id);
  assert.equal(fresh.addressNote ?? null, null);
  const changes = await c.service.listOrderChanges(
    c.manager.id, c.merchant.id, order.id,
  );
  assert.ok(changes.some((change) =>
    change.changes.some((f) => f.field === "deliveryWindowStart")));
  const audit = await c.service.listAuditLog(c.manager.id, c.merchant.id);
  assert.ok(audit.some((e) => e.action === "customer_request_created"));
  assert.ok(audit.some((e) => e.action === "customer_request_approved"));
  assert.ok(audit.some((e) => e.action === "customer_request_rejected"));

  // Public tracking shows request states but no PII/notes.
  const tracking = await c.service.getPublicTracking(token);
  assert.equal(tracking.customerRequests.length, 2);
  const serialized = JSON.stringify(tracking);
  assert.ok(!serialized.includes("Gate code"));
  assert.ok(!serialized.includes(order.customerPhone));
  assert.ok(!serialized.includes(order.dropoffAddress));

  // Terminal orders and bad windows refused.
  await assert.rejects(
    c.service.createCustomerRequest("no-such-token", {
      type: "address_note", note: "x",
    }),
    /not found/,
  );
  await assert.rejects(
    c.service.createCustomerRequest(token, {
      type: "reschedule",
      requestedWindowStart: "2026-12-15T12:00:00.000Z",
      requestedWindowEnd: "2026-12-15T10:00:00.000Z",
    }),
    /after/,
  );
});

test("parcel: dimensions, declared value, fragile, volumetric fee option", async () => {
  assert.equal(
    volumetricWeightGrams({ lengthCm: 50, widthCm: 40, heightCm: 30 }),
    12000,
  );
  assert.equal(
    volumetricWeightGrams({ lengthCm: 50, widthCm: null, heightCm: 30 }),
    null,
  );
  const policy = {
    baseFeeMinor: 2000, zoneFeeOverrides: {}, perStartedKgMinor: 300,
    freeAboveCodMinor: null, useVolumetricWeight: true,
    volumetricDivisorCm3PerKg: null,
  };
  const quote = quoteDeliveryFee(policy, {
    zoneId: null, weightGrams: 2000, codAmountMinor: 0,
    dimensions: { lengthCm: 50, widthCm: 40, heightCm: 30 },
  });
  assert.equal(quote.volumetricWeightGrams, 12000);
  assert.equal(quote.billableWeightGrams, 12000);
  assert.equal(quote.volumetricApplied, true);
  assert.equal(quote.weightMinor, 12 * 300);
  // Default off: actual weight bills.
  const off = quoteDeliveryFee(
    { ...policy, useVolumetricWeight: false },
    {
      zoneId: null, weightGrams: 2000, codAmountMinor: 0,
      dimensions: { lengthCm: 50, widthCm: 40, heightCm: 30 },
    },
  );
  assert.equal(off.billableWeightGrams, 2000);
  assert.equal(off.volumetricApplied, false);

  const c = await setup();
  const order = await c.service.createOrder(c.manager.id, c.merchant.id, orderInput({
    parcel: {
      lengthCm: 50, widthCm: 40, heightCm: 30,
      declaredValueMinor: 50000, fragile: true,
    },
  }));
  assert.equal(order.parcel?.volumetricWeightGrams, 12000);
  assert.equal(order.parcel?.fragile, true);
  assert.equal(order.parcel?.declaredValueMinor, 50000);
  await assert.rejects(
    c.service.createOrder(c.manager.id, c.merchant.id, orderInput({
      parcel: { lengthCm: 0 },
    })),
    /lengthCm/,
  );
  await assert.rejects(
    c.service.createOrder(c.manager.id, c.merchant.id, orderInput({
      parcel: { fragile: "yes" },
    })),
    /fragile/,
  );
});

test("priced items define COD; partial item delivery adjusts expectation", async () => {
  const c = await setup();
  const input = orderInput({
    items: [
      { description: "A", quantity: 2, unitAmountMinor: 3000 },
      { description: "B", quantity: 1, unitAmountMinor: 4000 },
    ],
  });
  delete input.codAmountMinor;
  const order = await c.service.createOrder(c.manager.id, c.merchant.id, input);
  assert.equal(order.codAmountMinor, 10000);
  assert.equal(order.items[0].id, "item-1");
  await assert.rejects(
    c.service.createOrder(c.manager.id, c.merchant.id, orderInput({
      items: [{ description: "A", quantity: 1, unitAmountMinor: 3000 }],
      codAmountMinor: 9999,
    })),
    /must equal the priced/,
  );
  await assert.rejects(
    c.service.createOrder(c.manager.id, c.merchant.id, orderInput({
      items: [
        { description: "A", quantity: 1, unitAmountMinor: 3000 },
        { description: "B", quantity: 1 },
      ],
    })),
    /every item/,
  );

  await toInTransit(c, order);
  // Deliver 1xA + 1xB = 7000 expected; collect 6000 partial -> debt 1000,
  // undelivered 3000 is NOT debt.
  const result = await c.service.deliverOrder(
    c.driver.userId, c.merchant.id, order.id,
    {
      proof: { type: "confirmation_code", code: "123456" },
      itemOutcomes: [
        { itemId: "item-1", deliveredQuantity: 1 },
        { itemId: "item-2", deliveredQuantity: 1 },
      ],
      collectedMinor: 6000,
      allowPartial: true,
    } as any,
  );
  assert.equal(result.cod.expectedMinor, 7000);
  assert.equal(result.cod.originalExpectedMinor, 10000);
  assert.equal(result.cod.itemAdjustmentMinor, 3000);
  assert.equal(result.cod.outstandingMinor, 1000);
  assert.equal(result.order.items[0].status, "partially_delivered");
  assert.equal(result.order.items[1].status, "delivered");
  const debts = await c.service.listCustomerDebts(c.manager.id, c.merchant.id);
  assert.equal(debts[0].outstandingMinor, 1000);

  // Unpriced lines cannot partial-deliver; zero delivery refused.
  const plain = await c.service.createOrder(c.manager.id, c.merchant.id, orderInput());
  await toInTransit(c, plain);
  await assert.rejects(
    c.service.deliverOrder(c.driver.userId, c.merchant.id, plain.id, {
      proof: { type: "confirmation_code", code: "123456" },
      itemOutcomes: [{ itemId: "item-1", deliveredQuantity: 1 }],
    } as any),
    /priced items/,
  );
});

test("driver cash limit: off by default, guards assignment and collection", async () => {
  const c = await setup();
  const big = await c.service.createOrder(
    c.manager.id, c.merchant.id, orderInput({ codAmountMinor: 50000 }),
  );
  // No limit: assignment fine.
  await c.service.assignOrder(c.manager.id, c.merchant.id, big.id, c.driver.id);
  await c.service.unassignOrder(c.manager.id, c.merchant.id, big.id);
  await c.service.updateDriverCapacity(c.manager.id, c.merchant.id, c.driver.id, {
    codCashLimitMinor: 20000,
  });
  await assert.rejects(
    c.service.assignOrder(c.manager.id, c.merchant.id, big.id, c.driver.id),
    (error: any) => error.code === "DRIVER_CASH_LIMIT",
  );
  const small = await c.service.createOrder(
    c.manager.id, c.merchant.id, orderInput({ codAmountMinor: 15000 }),
  );
  await toInTransit(c, small);
  await c.service.deliverOrder(c.driver.userId, c.merchant.id, small.id, {
    proof: { type: "confirmation_code", code: "123456" },
    collectedMinor: 15000,
  } as any);
  // Outstanding 15000; another 10000 collection would exceed 20000.
  const next = await c.service.createOrder(
    c.manager.id, c.merchant.id, orderInput({ codAmountMinor: 10000 }),
  );
  await assert.rejects(
    c.service.assignOrder(c.manager.id, c.merchant.id, next.id, c.driver.id),
    (error: any) => error.code === "DRIVER_CASH_LIMIT",
  );
  await c.service.recordCodHandover(c.manager.id, c.merchant.id, c.driver.id, {
    amountMinor: 15000,
  } as any);
  await toInTransit(c, next);
  const done = await c.service.deliverOrder(
    c.driver.userId, c.merchant.id, next.id,
    {
      proof: { type: "confirmation_code", code: "123456" },
      collectedMinor: 10000,
    } as any,
  );
  assert.equal(done.order.status, "delivered");
  // Clearing the limit restores unrestricted assignment.
  await c.service.updateDriverCapacity(c.manager.id, c.merchant.id, c.driver.id, {
    codCashLimitMinor: null,
  });
  const another = await c.service.createOrder(
    c.manager.id, c.merchant.id, orderInput({ codAmountMinor: 90000 }),
  );
  await c.service.assignOrder(c.manager.id, c.merchant.id, another.id, c.driver.id);
});

test("return pickup: schedule, assign, collect, receive, inspect", async () => {
  const c = await setup();
  const order = await c.service.createOrder(c.manager.id, c.merchant.id, orderInput({
    items: [{ description: "A", quantity: 2, unitAmountMinor: 5000 }],
  }));
  await assert.rejects(
    c.service.createReturnPickup(c.manager.id, c.merchant.id, order.id, {}),
    /delivered/,
  );
  await toInTransit(c, order);
  await c.service.deliverOrder(c.driver.userId, c.merchant.id, order.id, {
    proof: { type: "confirmation_code", code: "123456" },
    collectedMinor: 10000,
  } as any);
  const pickup = await c.service.createReturnPickup(
    c.staff.id, c.merchant.id, order.id,
    {
      reasonCode: "customer_refused",
      pickupWindowStart: "2026-12-16T10:00:00.000Z",
      pickupWindowEnd: "2026-12-16T12:00:00.000Z",
    },
  );
  assert.equal(pickup.kind, "pickup_return");
  assert.equal(pickup.pickupStatus, "scheduled");
  assert.equal(pickup.orderId, order.id);
  await assert.rejects(
    c.service.createReturnPickup(c.manager.id, c.merchant.id, order.id, {}),
    /already exists/,
  );
  // Receipt before collection refused; inspection before receipt refused.
  await assert.rejects(
    c.service.confirmReturnReceipt(c.manager.id, c.merchant.id, pickup.id, {}),
    /collect/,
  );
  await assert.rejects(
    c.service.inspectReturn(c.manager.id, c.merchant.id, pickup.id, {
      outcome: "restock",
    }),
    /received/,
  );
  await c.service.assignReturnPickup(
    c.manager.id, c.merchant.id, pickup.id, c.driver.id,
  );
  const today = await c.service.listDriverToday(c.driver.userId);
  assert.equal(today.returnPickups.length, 1);
  const collected = await c.service.collectReturnPickup(
    c.driver.userId, c.merchant.id, pickup.id,
    { conditionNote: "Sealed box" },
  );
  assert.equal(collected.pickupStatus, "picked_up");
  const received = await c.service.confirmReturnReceipt(
    c.manager.id, c.merchant.id, pickup.id, {},
  );
  assert.equal(received.pickupStatus, "received");
  const inspected = await c.service.inspectReturn(
    c.manager.id, c.merchant.id, pickup.id,
    {
      outcome: "restock",
      itemsReceived: [{ itemId: "item-1", quantity: 2 }],
    },
  );
  assert.equal(inspected.pickupStatus, "inspected");
  assert.equal(inspected.disposition, "restock");
  assert.equal(inspected.inspection?.outcome, "restock");
  await assert.rejects(
    c.service.inspectReturn(c.manager.id, c.merchant.id, pickup.id, {
      outcome: "damaged",
    }),
    /already inspected/,
  );
  // Original order stays delivered throughout.
  const fresh = await c.service.getOrder(c.manager.id, c.merchant.id, order.id);
  assert.equal(fresh.status, "delivered");

  // Cancel path.
  const order2 = await c.service.createOrder(c.manager.id, c.merchant.id, orderInput());
  await toInTransit(c, order2);
  await c.service.deliverOrder(c.driver.userId, c.merchant.id, order2.id, {
    proof: { type: "confirmation_code", code: "123456" },
    collectedMinor: 10000,
  } as any);
  const pickup2 = await c.service.createReturnPickup(
    c.manager.id, c.merchant.id, order2.id, {},
  );
  const cancelled = await c.service.cancelReturnPickup(
    c.manager.id, c.merchant.id, pickup2.id, { reason: "Customer kept it" },
  );
  assert.equal(cancelled.pickupStatus, "cancelled");
});
