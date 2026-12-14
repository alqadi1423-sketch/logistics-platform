import assert from "node:assert/strict";
import { test } from "node:test";
import { InMemoryRepository } from "../src/repository.ts";
import { LogisticsService } from "../src/services.ts";
import { SqliteRepository } from "../src/sqlite-repository.ts";
import {
  CODE128_PATTERNS,
  code128Svg,
  encodeCode128B,
} from "../src/barcode.ts";
import { sequenceRoute } from "../src/operations.ts";

/**
 * Wave 4 domain: Code128 labels/scan, merchant branches, invoice
 * locking under period close, retention (auth-token hook + webhook
 * log), and operations intelligence (route suggestion, cash
 * anomalies, daily reconciliation, accounting journal).
 */

async function setup(
  options: Record<string, unknown> = {},
  repo: any = new InMemoryRepository(),
) {
  let seq = 0;
  let clock = "2026-12-14T08:00:00.000Z"; // 11:00 Asia/Riyadh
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
    repo, service, admin, merchantA, merchantB, managerA, staffA,
    driverA, driverA2, managerB,
    setClock: (iso: string) => { clock = iso; },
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
    codAmountMinor: 10000,
    ...extra,
  } as any;
}

async function deliver(
  ctx: Ctx,
  extra: Record<string, unknown> = {},
  collectedMinor = 10000,
  driver = ctx.driverA,
) {
  const order = await ctx.service.createOrder(
    ctx.managerA.id, ctx.merchantA.id, orderInput(extra),
  );
  await ctx.service.assignOrder(ctx.managerA.id, ctx.merchantA.id, order.id, driver.id);
  await ctx.service.advanceOrderStatus(driver.userId, ctx.merchantA.id, order.id, "picked_up");
  await ctx.service.advanceOrderStatus(driver.userId, ctx.merchantA.id, order.id, "in_transit");
  const result = await ctx.service.deliverOrder(
    driver.userId, ctx.merchantA.id, order.id,
    {
      proof: { type: "confirmation_code", code: "123456" },
      collectedMinor,
      allowPartial: collectedMinor < 10000,
    } as any,
  );
  return { order: result.order, cod: result.cod };
}

test("code128-b: known checksum/encoding vectors, patterns, SVG", () => {
  // "123456": data values 17..22, checksum
  // (104 + 17 + 36 + 57 + 80 + 105 + 132) mod 103 = 531 mod 103 = 16.
  const encoded = encodeCode128B("123456");
  assert.deepEqual(encoded.values, [104, 17, 18, 19, 20, 21, 22, 16, 106]);
  assert.equal(encoded.checksum, 16);
  assert.equal(encoded.modules.length, 8 * 11 + 13);
  assert.ok(encoded.modules.startsWith("11010010000")); // Start B 211214
  assert.ok(encoded.modules.endsWith("1100011101011")); // Stop 2331112
  // "ABC": (104 + 33 + 68 + 105) mod 103 = 1.
  assert.deepEqual(encodeCode128B("ABC").values, [104, 33, 34, 35, 1, 106]);
  // Every pattern is 11 modules except Stop (13).
  assert.equal(CODE128_PATTERNS.length, 107);
  CODE128_PATTERNS.forEach((pattern, value) => {
    const modules = [...pattern].reduce((sum, run) => sum + Number(run), 0);
    assert.equal(modules, value === 106 ? 13 : 11, `value ${value}`);
  });
  const svg = code128Svg("123456");
  assert.match(svg, /^<svg /);
  assert.match(svg, /123456<\/text>/);
  assert.equal(svg, code128Svg("123456")); // deterministic
  assert.throws(() => encodeCode128B(""), /1-64/);
  assert.throws(() => encodeCode128B("طلب"), /printable ASCII/);
  assert.throws(() => encodeCode128B("a".repeat(65)), /1-64/);
});

test("label + scan lookup: auth, tenant scope, driver visibility", async () => {
  const ctx = await setup();
  const branch = await ctx.service.createBranch(ctx.managerA.id, ctx.merchantA.id, {
    name: "North Branch",
  });
  const order = await ctx.service.createOrder(
    ctx.managerA.id, ctx.merchantA.id, orderInput({ branchId: branch.id }),
  );
  assert.equal(order.orderNumber, 1);
  const label = await ctx.service.getOrderLabel(
    ctx.staffA.id, ctx.merchantA.id, order.id,
  );
  assert.equal(label.orderNumber, 1);
  assert.equal(label.barcodeText, "1");
  assert.equal(label.barcodeFormat, "code128-b");
  assert.match(label.barcodeSvg, /<svg /);
  assert.equal(label.customerName, "Customer");
  assert.equal(label.branchName, "North Branch");
  // Driver cannot print labels; other tenant cannot either.
  await assert.rejects(
    ctx.service.getOrderLabel(ctx.driverA.userId, ctx.merchantA.id, order.id),
    /manager\/staff/,
  );
  await assert.rejects(
    ctx.service.getOrderLabel(ctx.managerB.id, ctx.merchantA.id, order.id),
    /does not belong/,
  );

  // Scan: manager/staff find it; unassigned driver does not.
  const scanned = await ctx.service.getOrderByOrderNumber(
    ctx.staffA.id, ctx.merchantA.id, 1,
  );
  assert.equal(scanned.id, order.id);
  await assert.rejects(
    ctx.service.getOrderByOrderNumber(ctx.driverA.userId, ctx.merchantA.id, 1),
    /own assigned/,
  );
  await ctx.service.assignOrder(ctx.managerA.id, ctx.merchantA.id, order.id, ctx.driverA.id);
  const driverScan = await ctx.service.getOrderByOrderNumber(
    ctx.driverA.userId, ctx.merchantA.id, 1,
  );
  assert.equal(driverScan.id, order.id);
  await assert.rejects(
    ctx.service.getOrderByOrderNumber(ctx.driverA2.userId, ctx.merchantA.id, 1),
    /own assigned/,
  );
  // Same number under another merchant is a different order.
  const otherOrder = await ctx.service.createOrder(
    ctx.managerB.id, ctx.merchantB.id, orderInput(),
  );
  assert.equal(otherOrder.orderNumber, 1);
  const otherScan = await ctx.service.getOrderByOrderNumber(
    ctx.managerB.id, ctx.merchantB.id, 1,
  );
  assert.equal(otherScan.id, otherOrder.id);
  await assert.rejects(
    ctx.service.getOrderByOrderNumber(ctx.managerA.id, ctx.merchantA.id, 999),
    /not found/,
  );
  await assert.rejects(
    ctx.service.getOrderByOrderNumber(ctx.managerA.id, ctx.merchantA.id, 0),
    /positive integer/,
  );
});

test("branches: manager-only CRUD, uniqueness, order validation, filters", async () => {
  const ctx = await setup();
  await assert.rejects(
    ctx.service.createBranch(ctx.staffA.id, ctx.merchantA.id, { name: "X" }),
    /manager/,
  );
  const north = await ctx.service.createBranch(ctx.managerA.id, ctx.merchantA.id, {
    name: "North", code: "N1", city: "Riyadh",
    location: { lat: 24.8, lng: 46.7 },
  });
  const south = await ctx.service.createBranch(ctx.managerA.id, ctx.merchantA.id, {
    name: "South",
  });
  await assert.rejects(
    ctx.service.createBranch(ctx.managerA.id, ctx.merchantA.id, { name: "north" }),
    /already exists/,
  );
  await assert.rejects(
    ctx.service.createBranch(ctx.managerA.id, ctx.merchantA.id, {
      name: "East", code: "n1",
    }),
    /code already exists/,
  );
  await assert.rejects(
    ctx.service.listBranches(ctx.staffA.id, ctx.merchantA.id),
    /manager/,
  );
  const otherBranch = await ctx.service.createBranch(
    ctx.managerB.id, ctx.merchantB.id, { name: "Other" },
  );

  const inNorth = await ctx.service.createOrder(
    ctx.managerA.id, ctx.merchantA.id, orderInput({ branchId: north.id }),
  );
  const noBranch = await ctx.service.createOrder(
    ctx.managerA.id, ctx.merchantA.id, orderInput(),
  );
  assert.equal(noBranch.branchId ?? null, null); // backward compatible
  await assert.rejects(
    ctx.service.createOrder(ctx.managerA.id, ctx.merchantA.id,
      orderInput({ branchId: otherBranch.id })),
    /different merchant/,
  );
  await assert.rejects(
    ctx.service.createOrder(ctx.managerA.id, ctx.merchantA.id,
      orderInput({ branchId: "missing" })),
    /not found/,
  );

  const filtered = await ctx.service.listOrders(
    ctx.managerA.id, ctx.merchantA.id, { branchId: north.id },
  );
  assert.deepEqual(filtered.map((o: any) => o.id), [inNorth.id]);
  const page = await ctx.service.listOrdersPage(
    ctx.managerA.id, ctx.merchantA.id, { branchId: south.id },
  );
  assert.equal(page.total, 0);

  // Edit moves the order to another branch, change-logged.
  const moved = await ctx.service.editOrder(
    ctx.managerA.id, ctx.merchantA.id, inNorth.id, { branchId: south.id },
  );
  assert.equal(moved.branchId, south.id);
  const changes = await ctx.service.listOrderChanges(
    ctx.managerA.id, ctx.merchantA.id, inNorth.id,
  );
  assert.ok(changes.some((c: any) =>
    c.changes.some((f: any) => f.field === "branchId")));

  // Referenced branch cannot be deleted; unreferenced can.
  await assert.rejects(
    ctx.service.deleteBranch(ctx.managerA.id, ctx.merchantA.id, south.id),
    /deactivate/,
  );
  await ctx.service.deleteBranch(ctx.managerA.id, ctx.merchantA.id, north.id);
  // Inactive branch rejects new orders but stays readable.
  await ctx.service.updateBranch(ctx.managerA.id, ctx.merchantA.id, south.id, {
    active: false,
  });
  await assert.rejects(
    ctx.service.createOrder(ctx.managerA.id, ctx.merchantA.id,
      orderInput({ branchId: south.id })),
    /inactive/,
  );
  const audit = await ctx.repo.listAuditEntriesByMerchant(ctx.merchantA.id);
  assert.ok(audit.some((e: any) => e.action === "branch_created"));
  assert.ok(audit.some((e: any) => e.action === "branch_deleted"));
});

test("branch daily report attributes order-linked money only", async () => {
  const ctx = await setup();
  const branch = await ctx.service.createBranch(ctx.managerA.id, ctx.merchantA.id, {
    name: "North",
  });
  await deliver(ctx, { branchId: branch.id }, 10000);
  await deliver(ctx, {}, 10000, ctx.driverA2);
  await ctx.service.recordCodHandover(
    ctx.managerA.id, ctx.merchantA.id, ctx.driverA.id, { amountMinor: 4000 },
  );
  const whole = await ctx.service.dailyReport(
    ctx.managerA.id, ctx.merchantA.id, "2026-12-14",
  );
  assert.equal(whole.branchId, null);
  assert.equal(whole.ordersCreated, 2);
  assert.equal(whole.codCollectedMinor, 20000);
  assert.equal(whole.codHandedOverMinor, 4000);

  const scoped = await ctx.service.dailyReport(
    ctx.managerA.id, ctx.merchantA.id, "2026-12-14", { branchId: branch.id },
  );
  assert.equal(scoped.branchId, branch.id);
  assert.equal(scoped.ordersCreated, 1);
  assert.equal(scoped.delivered, 1);
  assert.equal(scoped.codCollectedMinor, 10000);
  // Handovers are driver-level with no branch: excluded, not guessed.
  assert.equal(scoped.codHandedOverMinor, 0);
  assert.equal(scoped.codOutstandingMinor, 10000);
  await assert.rejects(
    ctx.service.dailyReport(ctx.managerA.id, ctx.merchantA.id, "2026-12-14",
      { branchId: "missing" }),
    /not found/,
  );
});

test("branches + order branchId persist in SQLite", async () => {
  const repo = new SqliteRepository(":memory:");
  try {
    const ctx = await setup({}, repo);
    const branch = await ctx.service.createBranch(
      ctx.managerA.id, ctx.merchantA.id, { name: "North", code: "N1" },
    );
    const order = await ctx.service.createOrder(
      ctx.managerA.id, ctx.merchantA.id, orderInput({ branchId: branch.id }),
    );
    assert.equal((await repo.getBranch(branch.id))?.code, "N1");
    assert.equal((await repo.getOrder(order.id))?.branchId, branch.id);
    const row = repo.db
      .prepare("SELECT branch_id FROM orders WHERE id = ?")
      .get(order.id) as any;
    assert.equal(row.branch_id, branch.id);
    assert.equal(
      (await repo.listBranchesByMerchant(ctx.merchantA.id)).length, 1,
    );
  } finally {
    repo.close();
  }
});

test("invoice locking: create/issue/pay/void/credit blocked, audited, adjacent ok", async () => {
  const ctx = await setup();
  const plans = await ctx.service.listPlans();
  const starter = plans.find((p: any) => p.slug === "starter")!;
  await ctx.service.updatePlan(ctx.admin.id, starter.id, {
    monthlyPriceMinor: 10000,
  });
  const signup = await ctx.service.signupMerchant({
    merchantName: "Shop", managerName: "Owner", email: "owner@shop.example",
  });
  await ctx.service.markEmailVerified(signup.manager.id);
  const invoice = await ctx.service.generateInvoice(
    ctx.admin.id, signup.merchant.id, {},
  );
  // Adjacent draft (starts at invoice period end) created pre-close.
  const adjacent = await ctx.service.generateInvoice(
    ctx.admin.id, signup.merchant.id,
    {
      periodStart: invoice.periodEnd,
      periodEnd: "2027-02-14T08:00:00.000Z",
      draft: true,
    },
  );
  const close = await ctx.service.closeFinancialPeriod(
    signup.manager.id, signup.merchant.id,
    { periodStart: invoice.periodStart, periodEnd: invoice.periodEnd },
  );
  const blocked = (error: any) => error.code === "FINANCIAL_PERIOD_CLOSED";
  await assert.rejects(
    ctx.service.generateInvoice(ctx.admin.id, signup.merchant.id, {}),
    blocked,
  );
  await assert.rejects(
    ctx.service.recordInvoicePayment(ctx.admin.id, invoice.id, { amountMinor: 100 }),
    blocked,
  );
  await assert.rejects(ctx.service.voidInvoice(ctx.admin.id, invoice.id), blocked);
  await assert.rejects(
    ctx.service.createCreditNote(ctx.admin.id, invoice.id, {
      amountMinor: 100, reason: "x",
    }),
    blocked,
  );
  // Draft in the closed period cannot be issued either: close the
  // adjacent period too, try, then reopen only that one.
  const close2 = await ctx.service.closeFinancialPeriod(
    signup.manager.id, signup.merchant.id,
    { periodStart: adjacent.periodStart, periodEnd: adjacent.periodEnd },
  );
  await assert.rejects(
    ctx.service.issueInvoice(ctx.admin.id, adjacent.id), blocked,
  );
  await ctx.service.reopenFinancialPeriod(
    signup.manager.id, signup.merchant.id, close2.id, { reason: "issue it" },
  );
  const issued = await ctx.service.issueInvoice(ctx.admin.id, adjacent.id);
  assert.equal(issued.status, "issued"); // adjacent to still-closed period

  const audit = await ctx.repo.listAuditEntriesByMerchant(signup.merchant.id);
  assert.equal(
    audit.filter((e: any) => e.action === "invoice_period_lock_blocked").length,
    5,
  );
  // Invoice untouched by blocked attempts.
  const stored = await ctx.repo.getInvoice(invoice.id);
  assert.equal(stored.status, "issued");
  assert.equal(stored.amountPaidMinor ?? 0, 0);

  await ctx.service.reopenFinancialPeriod(
    signup.manager.id, signup.merchant.id, close.id, { reason: "late payment" },
  );
  const paid = await ctx.service.recordInvoicePayment(
    ctx.admin.id, invoice.id, { amountMinor: 10000 },
  );
  assert.equal(paid.status, "paid");
});

test("retention: auth-token hook scoped, webhook log, dry-run default", async () => {
  const calls: any[] = [];
  const ctx = await setup({
    authTokenRetention: (input: any) => {
      calls.push(input);
      return input.dryRun
        ? { passwordReset: 2, emailVerification: 1 }
        : { passwordReset: 2, emailVerification: 1 };
    },
  });
  const order = await ctx.service.createOrder(
    ctx.managerA.id, ctx.merchantA.id, orderInput(),
  );
  await ctx.repo.insertWebhookDelivery({
    id: "w-old", merchantId: ctx.merchantA.id, endpointId: "ep-1",
    event: "order.created", payload: {}, status: "delivered", attempts: 1,
    lastError: null, lastStatusCode: 200, nextAttemptAt: null,
    createdAt: "2026-01-01T00:00:00.000Z",
    deliveredAt: "2026-01-01T00:01:00.000Z",
  });
  await ctx.repo.insertWebhookDelivery({
    id: "w-pending-old", merchantId: ctx.merchantA.id, endpointId: "ep-1",
    event: "order.created", payload: {}, status: "pending", attempts: 0,
    lastError: null, lastStatusCode: null, nextAttemptAt: null,
    createdAt: "2026-01-01T00:00:00.000Z", deliveredAt: null,
  });
  const dry = await ctx.service.runRetentionPurge(
    ctx.managerA.id, ctx.merchantA.id,
  );
  assert.equal(dry.dryRun, true);
  assert.equal(dry.webhookDeliveriesDeleted, 1); // pending never deleted
  assert.equal(dry.authTokensPurged, 3);
  assert.deepEqual(dry.authTokensByPurpose, {
    passwordReset: 2, emailVerification: 1,
  });
  assert.equal(dry.authTokenPurgeConfigured, true);
  assert.equal(calls[0].dryRun, true);
  assert.ok(calls[0].userIds.includes(ctx.managerA.id));
  assert.ok(!calls[0].userIds.includes(ctx.managerB.id));
  assert.equal((await ctx.repo.listWebhookDeliveries()).length, 2);

  const real = await ctx.service.runRetentionPurge(
    ctx.managerA.id, ctx.merchantA.id, { dryRun: false },
  );
  assert.equal(real.authTokensPurged, 3);
  const remaining = await ctx.repo.listWebhookDeliveries();
  assert.deepEqual(remaining.map((d: any) => d.id), ["w-pending-old"]);
  assert.ok(await ctx.repo.getOrder(order.id));

  // Without a hook the count is an honest, flagged zero.
  const bare = await setup();
  const bareResult = await bare.service.runRetentionPurge(
    bare.managerA.id, bare.merchantA.id, { dryRun: false },
  );
  assert.equal(bareResult.authTokensPurged, 0);
  assert.equal(bareResult.authTokenPurgeConfigured, false);
});

test("route sequencing: 2-opt improves NN, deterministic", () => {
  const points = [[0, 3], [3, 3], [3, 0], [1, 1], [2, 1], [1, 2]]
    .map((p, i) => ({
      orderId: `o${i}`, orderNumber: i + 1,
      location: { lat: p[0] / 100, lng: p[1] / 100 },
    }));
  const result = sequenceRoute(points, { lat: 0, lng: 0 });
  assert.ok(result.totalDistanceMeters < result.nearestNeighborDistanceMeters);
  assert.equal(
    result.improvementMeters,
    result.nearestNeighborDistanceMeters - result.totalDistanceMeters,
  );
  assert.deepEqual(sequenceRoute(points, { lat: 0, lng: 0 }), result);
  assert.equal(
    result.stops[result.stops.length - 1].cumulativeDistanceMeters,
    result.totalDistanceMeters,
  );
});

test("route suggestion: capacity/zone aware, no coords separate, never mutates", async () => {
  const ctx = await setup();
  const zone = await ctx.service.createZone(ctx.managerA.id, ctx.merchantA.id, {
    name: "North",
  });
  const otherZone = await ctx.service.createZone(
    ctx.managerA.id, ctx.merchantA.id, { name: "South" },
  );
  await ctx.service.updateDriverCapacity(
    ctx.managerA.id, ctx.merchantA.id, ctx.driverA.id,
    { maxActiveOrders: 2, zoneIds: [zone.id] },
  );
  const mk = (extra: any) =>
    ctx.service.createOrder(ctx.managerA.id, ctx.merchantA.id, orderInput(extra));
  const a = await mk({ zoneId: zone.id, dropoffLocation: { lat: 24.71, lng: 46.71 } });
  const b = await mk({ zoneId: zone.id, dropoffLocation: { lat: 24.72, lng: 46.72 } });
  const c = await mk({ zoneId: zone.id, dropoffLocation: { lat: 24.73, lng: 46.73 } });
  const wrongZone = await mk({
    zoneId: otherZone.id, dropoffLocation: { lat: 24.6, lng: 46.6 },
  });
  const noCoords = await mk({ zoneId: zone.id });

  const suggestion = await ctx.service.suggestRouteSequence(
    ctx.managerA.id, ctx.merchantA.id,
    {
      driverId: ctx.driverA.id, source: "unassigned",
      startLocation: { lat: 24.7, lng: 46.7 },
    },
  );
  assert.equal(suggestion.suggestionOnly, true);
  assert.equal(suggestion.stops.length, 2); // capacity limit applied
  assert.equal(suggestion.deferredOverCapacity.length, 1);
  assert.deepEqual(
    suggestion.withoutCoordinates.map((o: any) => o.orderId), [noCoords.id],
  );
  assert.deepEqual(suggestion.excluded, [{
    orderId: wrongZone.id,
    orderNumber: wrongZone.orderNumber,
    reason: "zone_incompatible",
  }]);
  assert.equal(suggestion.capacity.limitApplied, 2);
  assert.ok(suggestion.totalDistanceMeters > 0);
  // Nothing mutated: all still unassigned/new.
  for (const order of [a, b, c, wrongZone, noCoords]) {
    const stored = await ctx.repo.getOrder(order.id);
    assert.equal(stored.status, "new");
    assert.equal(stored.driverId, null);
  }
  await assert.rejects(
    ctx.service.suggestRouteSequence(ctx.staffA.id, ctx.merchantA.id, {}),
    /manager/,
  );
  // Explicit set with a terminal order lists it as excluded.
  const { order: delivered } = await deliver(ctx, {
    dropoffLocation: { lat: 24.74, lng: 46.74 },
  });
  const explicit = await ctx.service.suggestRouteSequence(
    ctx.managerA.id, ctx.merchantA.id,
    { orderIds: [a.id, delivered.id], startLocation: { lat: 24.7, lng: 46.7 } },
  );
  assert.equal(explicit.source, "explicit");
  assert.deepEqual(explicit.stops.map((s: any) => s.orderId), [a.id]);
  assert.equal(explicit.excluded[0].reason, "terminal_status");
});

test("cash anomalies: flags under proposal thresholds, configurable", async () => {
  const ctx = await setup();
  for (let i = 0; i < 5; i += 1) {
    await deliver(ctx, {}, 6000); // partial every time
  }
  await deliver(ctx, {}, 10000, ctx.driverA2); // clean driver
  await ctx.service.recordCashAdjustment(
    ctx.managerA.id, ctx.merchantA.id, ctx.driverA.id,
    { kind: "discrepancy_shortage", amountMinor: 3000, reason: "short" },
  );
  await ctx.service.recordCashAdjustment(
    ctx.managerA.id, ctx.merchantA.id, ctx.driverA.id,
    { kind: "discrepancy_shortage", amountMinor: 3000, reason: "short again" },
  );
  const report = await ctx.service.cashAnomalyReport(
    ctx.managerA.id, ctx.merchantA.id,
    { from: "2026-12-01T00:00:00.000Z", to: "2027-01-01T00:00:00.000Z" },
  );
  assert.equal(report.thresholdsAreProposal, true);
  const flagged = report.drivers.find((d: any) => d.driverId === ctx.driverA.id)!;
  assert.equal(flagged.partialCollections, 5);
  assert.equal(flagged.partialRate, 1);
  assert.equal(flagged.shortageMinor, 6000);
  assert.equal(flagged.outstandingMinor, 30000 - 6000);
  assert.deepEqual(
    flagged.flags.map((f: any) => f.type).sort(),
    [
      "frequent_partial_collection", "high_outstanding",
      "large_shortage_total", "repeated_shortage",
    ],
  );
  const clean = report.drivers.find((d: any) => d.driverId === ctx.driverA2.id)!;
  assert.deepEqual(clean.flags, []);
  assert.equal(report.flaggedDrivers, 1);

  const relaxed = await ctx.service.cashAnomalyReport(
    ctx.managerA.id, ctx.merchantA.id,
    {
      from: "2026-12-01T00:00:00.000Z", to: "2027-01-01T00:00:00.000Z",
      thresholds: {
        minCollections: 99, shortageCountThreshold: 99,
        shortageMinorThreshold: 999999, outstandingMinorThreshold: 999999,
      },
    },
  );
  assert.equal(relaxed.flaggedDrivers, 0);
  await assert.rejects(
    ctx.service.cashAnomalyReport(ctx.staffA.id, ctx.merchantA.id, {}),
    /manager/,
  );
});

test("daily reconciliation balances; journal entries balance and total", async () => {
  const ctx = await setup();
  const { order, cod } = await deliver(ctx, {}, 7000); // partial, debt 3000
  await ctx.service.recordDebtCollection(
    ctx.managerA.id, ctx.merchantA.id, order.id,
    { amountMinor: 1000, collectedBy: "driver", driverId: ctx.driverA.id },
  );
  await ctx.service.recordDebtCollection(
    ctx.managerA.id, ctx.merchantA.id, order.id,
    { amountMinor: 500, collectedBy: "manager" },
  );
  await ctx.service.writeOffCustomerDebt(
    ctx.managerA.id, ctx.merchantA.id, order.id,
    { amountMinor: 500, reason: "uncollectible" },
  );
  await ctx.service.recordCodHandover(
    ctx.managerA.id, ctx.merchantA.id, ctx.driverA.id, { amountMinor: 5000 },
  );
  await ctx.service.recordCashAdjustment(
    ctx.managerA.id, ctx.merchantA.id, ctx.driverA.id,
    { kind: "discrepancy_shortage", amountMinor: 500, reason: "short" },
  );
  void cod;

  const rec = await ctx.service.dailyReconciliation(
    ctx.managerA.id, ctx.merchantA.id, "2026-12-14",
  );
  assert.equal(rec.timezone, "Asia/Riyadh");
  assert.equal(rec.openingDriverCashMinor, 0);
  assert.equal(rec.collectionsMinor, 7000);
  assert.equal(rec.expectedCollectionsMinor, 10000);
  assert.equal(rec.partialOutstandingCreatedMinor, 3000);
  assert.equal(rec.debtCollectedByDriverMinor, 1000);
  assert.equal(rec.debtCollectedDirectMinor, 500);
  assert.equal(rec.debtWrittenOffMinor, 500);
  assert.equal(rec.handoversMinor, 5000);
  assert.equal(rec.adjustmentsMinor, -500);
  assert.equal(rec.closingDriverCashMinor, 2500);
  assert.equal(rec.closingCustomerDebtMinor, 1000);
  assert.equal(rec.equation.differenceMinor, 0);
  assert.equal(rec.balanced, true);
  assert.ok(rec.checks.every((check: any) => check.ok));

  const journal = await ctx.service.accountingJournal(
    ctx.managerA.id, ctx.merchantA.id, { date: "2026-12-14" },
  );
  assert.equal(journal.totals.differenceMinor, 0);
  assert.equal(journal.totals.debitMinor, journal.totals.creditMinor);
  assert.ok(journal.entries.length >= 6);
  for (const entry of journal.entries) {
    assert.equal(entry.debitMinor, entry.creditMinor, entry.entryId);
  }
  const collection = journal.entries.find(
    (e: any) => e.sourceType === "cod_collection",
  )!;
  assert.equal(collection.debitMinor, 10000); // 7000 cash + 3000 receivable
  const csvLines = journal.csv.trim().split("\r\n");
  assert.match(csvLines[0], /^entryId,date,accountCode/);
  let csvDebit = 0;
  let csvCredit = 0;
  for (const line of csvLines.slice(1)) {
    const cells = line.split(",");
    csvDebit += Number(cells[4]);
    csvCredit += Number(cells[5]);
  }
  assert.equal(csvDebit, journal.totals.debitMinor);
  assert.equal(csvCredit, journal.totals.creditMinor);
  await assert.rejects(
    ctx.service.dailyReconciliation(ctx.staffA.id, ctx.merchantA.id),
    /manager/,
  );
  await assert.rejects(
    ctx.service.accountingJournal(ctx.staffA.id, ctx.merchantA.id, {}),
    /manager/,
  );
});

test("reconciliation detects inconsistent adjustment data", async () => {
  const ctx = await setup();
  await deliver(ctx, {}, 10000);
  const balanced = await ctx.service.dailyReconciliation(
    ctx.managerA.id, ctx.merchantA.id, "2026-12-14",
  );
  assert.equal(balanced.balanced, true);
  // Corrupt/legacy row inserted directly: a shortage whose signed
  // amount contradicts its kind (service would never write this).
  await ctx.repo.insertCashAdjustment({
    id: "corrupt-1", merchantId: ctx.merchantA.id,
    driverId: ctx.driverA.id, kind: "discrepancy_shortage",
    amountMinor: 400, magnitudeMinor: 400, reason: "legacy import",
    note: null, handoverId: null, collectionId: null,
    recordedBy: ctx.managerA.id, status: "approved",
    at: "2026-12-14T09:00:00.000Z",
  });
  const rec = await ctx.service.dailyReconciliation(
    ctx.managerA.id, ctx.merchantA.id, "2026-12-14",
  );
  assert.equal(rec.balanced, false);
  const signCheck = rec.checks.find(
    (c: any) => c.key === "adjustment_sign_consistency",
  )!;
  assert.equal(signCheck.ok, false);
  assert.equal(signCheck.differenceMinor, 800);
});
