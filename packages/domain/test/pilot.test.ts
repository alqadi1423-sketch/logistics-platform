import assert from "node:assert/strict";
import { test } from "node:test";
import { parseCsv, toCsv } from "../src/csv.ts";
import { InMemoryRepository } from "../src/repository.ts";
import { LogisticsService, OrderImportError } from "../src/services.ts";

async function setup() {
  let seq = 0;
  let clock = "2026-12-10T08:00:00.000Z";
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

async function createAssigned(ctx: Ctx, driver: any, cod: number) {
  const order = await ctx.service.createOrder(
    ctx.managerA.id,
    ctx.merchantA.id,
    orderInput(cod),
  );
  return { order, driver };
}

async function assign(ctx: Ctx, orderId: string, driver: any) {
  await ctx.service.assignOrder(ctx.managerA.id, ctx.merchantA.id, orderId, driver.id);
}

async function toInTransit(ctx: Ctx, orderId: string, driver: any) {
  await ctx.service.advanceOrderStatus(driver.userId, ctx.merchantA.id, orderId, "picked_up");
  await ctx.service.advanceOrderStatus(driver.userId, ctx.merchantA.id, orderId, "in_transit");
}

async function deliver(ctx: Ctx, orderId: string, driver: any, collectedMinor?: number) {
  return ctx.service.deliverOrder(driver.userId, ctx.merchantA.id, orderId, {
    proof: { type: "photo", photoRef: "proofs/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa.jpg" },
    collectedMinor,
    allowPartial: collectedMinor !== undefined,
  });
}

test("weekly report: exact pilot metrics for a known week", async () => {
  const ctx = await setup();
  const { service, merchantA, managerA, driverA, driverA2 } = ctx;

  // Prior week: delivered 10000, handed over 4000 -> 6000 outstanding
  // carried into the measured week.
  ctx.setClock("2026-12-10T08:00:00.000Z");
  const prior = await createAssigned(ctx, driverA, 10000);
  await assign(ctx, prior.order.id, driverA);
  await toInTransit(ctx, prior.order.id, driverA);
  await deliver(ctx, prior.order.id, driverA);
  ctx.setClock("2026-12-11T08:00:00.000Z");
  await service.recordCodHandover(managerA.id, merchantA.id, driverA.id, {
    amountMinor: 4000,
  });

  // Created before the week, delivered inside it (counts as delivered,
  // not as created): assigned->delivered 1440m, created->delivered 1500m.
  ctx.setClock("2026-12-13T08:00:00.000Z");
  const carried = await createAssigned(ctx, driverA, 5000);
  ctx.setClock("2026-12-13T09:00:00.000Z");
  await assign(ctx, carried.order.id, driverA);
  await toInTransit(ctx, carried.order.id, driverA);
  ctx.setClock("2026-12-14T09:00:00.000Z");
  await deliver(ctx, carried.order.id, driverA);

  // O1: created 08:00, assigned 09:00, delivered 11:00 -> 120m / 180m.
  ctx.setClock("2026-12-14T08:00:00.000Z");
  const o1 = await createAssigned(ctx, driverA, 15000);
  ctx.setClock("2026-12-14T09:00:00.000Z");
  await assign(ctx, o1.order.id, driverA);
  await toInTransit(ctx, o1.order.id, driverA);
  ctx.setClock("2026-12-14T11:00:00.000Z");
  await deliver(ctx, o1.order.id, driverA);

  // O2: created 08:30, assigned 09:30, delivered 12:30 -> 180m / 240m,
  // partial collection 12000 of 20000.
  ctx.setClock("2026-12-14T08:30:00.000Z");
  const o2 = await createAssigned(ctx, driverA, 20000);
  ctx.setClock("2026-12-14T09:30:00.000Z");
  await assign(ctx, o2.order.id, driverA);
  await toInTransit(ctx, o2.order.id, driverA);
  ctx.setClock("2026-12-14T12:30:00.000Z");
  await deliver(ctx, o2.order.id, driverA, 12000);

  // O3: failed twice; only the last reason counts, order counted once.
  ctx.setClock("2026-12-15T08:00:00.000Z");
  const o3 = await createAssigned(ctx, driverA, 7000);
  await assign(ctx, o3.order.id, driverA);
  await toInTransit(ctx, o3.order.id, driverA);
  await service.advanceOrderStatus(driverA.userId, merchantA.id, o3.order.id, "failed", "العميل لا يرد");
  await service.advanceOrderStatus(driverA.userId, merchantA.id, o3.order.id, "in_transit");
  ctx.setClock("2026-12-15T12:00:00.000Z");
  await service.advanceOrderStatus(driverA.userId, merchantA.id, o3.order.id, "failed", "العنوان غير واضح");

  // O4: returned by driver A2, receipt not yet confirmed.
  ctx.setClock("2026-12-15T09:00:00.000Z");
  const o4 = await createAssigned(ctx, driverA2, 9000);
  await assign(ctx, o4.order.id, driverA2);
  await toInTransit(ctx, o4.order.id, driverA2);
  ctx.setClock("2026-12-15T13:00:00.000Z");
  await service.markOrderReturned(driverA2.userId, merchantA.id, o4.order.id, {
    reason: "رفض العميل الاستلام",
  });

  // O5: failed with no note -> canonical code "other" (G-10).
  ctx.setClock("2026-12-16T08:00:00.000Z");
  const o5 = await createAssigned(ctx, driverA2, 3000);
  await assign(ctx, o5.order.id, driverA2);
  await toInTransit(ctx, o5.order.id, driverA2);
  await service.advanceOrderStatus(driverA2.userId, merchantA.id, o5.order.id, "failed");

  // O8: cancelled inside the week.
  const o8 = await createAssigned(ctx, driverA, 1000);
  await service.advanceOrderStatus(managerA.id, merchantA.id, o8.order.id, "cancelled");

  // Handover inside the week.
  ctx.setClock("2026-12-17T08:00:00.000Z");
  await service.recordCodHandover(managerA.id, merchantA.id, driverA.id, {
    amountMinor: 20000,
  });

  // O6: created late in the week, still new. 20:00Z is 23:00 in
  // the merchant timezone (Asia/Riyadh, G-14) on the week's last
  // local day; 23:00Z would already be the next local day.
  ctx.setClock("2026-12-20T20:00:00.000Z");
  await createAssigned(ctx, driverA, 2000);

  // Outside the week entirely: must not leak into any number.
  ctx.setClock("2026-12-21T08:00:00.000Z");
  const outside = await createAssigned(ctx, driverA, 99000);
  await assign(ctx, outside.order.id, driverA);
  await toInTransit(ctx, outside.order.id, driverA);
  await deliver(ctx, outside.order.id, driverA);

  const report = await service.weeklyReport(managerA.id, merchantA.id, "2026-12-14");
  assert.equal(report.weekStart, "2026-12-14");
  assert.equal(report.weekEnd, "2026-12-20");
  assert.equal(report.ordersCreated, 7); // O1 O2 O3 O4 O5 O8 O6
  assert.equal(report.delivered, 3); // carried, O1, O2
  assert.equal(report.failed, 2); // O3 (once), O5
  assert.equal(report.returned, 1);
  assert.equal(report.cancelled, 1);
  assert.equal(report.deliverySuccessRate, 0.5);
  assert.equal(report.medianAssignedToDeliveredMinutes, 180); // [120,180,1440]
  assert.equal(report.medianCreatedToDeliveredMinutes, 240); // [180,240,1500]
  assert.equal(report.codCollectedMinor, 32000); // 5000+15000+12000
  assert.equal(report.codHandedOverMinor, 20000);
  assert.equal(report.codOutstandingMinor, 18000); // 6000 carried +32000 -20000
  assert.equal(report.pendingReturns, 1);
  assert.deepEqual(
    report.failureReasons.slice().sort((a, b) => a.reason.localeCompare(b.reason)),
    [
      { reason: "other", count: 1 },
      { reason: "العنوان غير واضح", count: 1 },
    ].sort((a, b) => a.reason.localeCompare(b.reason)),
  );
  const a = report.drivers.find((d) => d.driverId === driverA.id)!;
  assert.deepEqual(
    [a.delivered, a.failed, a.returned, a.codCollectedMinor, a.codHandedOverMinor, a.codOutstandingMinor],
    [3, 1, 0, 32000, 20000, 18000],
  );
  const a2 = report.drivers.find((d) => d.driverId === driverA2.id)!;
  assert.deepEqual(
    [a2.delivered, a2.failed, a2.returned, a2.codCollectedMinor, a2.codHandedOverMinor, a2.codOutstandingMinor],
    [0, 1, 1, 0, 0, 0],
  );

  // Platform admin may read it; staff, drivers, other tenants may not.
  const byAdmin = await service.weeklyReport(ctx.admin.id, merchantA.id, "2026-12-14");
  assert.equal(byAdmin.delivered, 3);
  await assert.rejects(service.weeklyReport(ctx.staffA.id, merchantA.id, "2026-12-14"), /manager or platform admin/);
  await assert.rejects(service.weeklyReport(driverA.userId, merchantA.id, "2026-12-14"), /manager or platform admin/);
  await assert.rejects(service.weeklyReport(ctx.managerB.id, merchantA.id, "2026-12-14"), /does not belong/);
  await assert.rejects(service.weeklyReport(managerA.id, merchantA.id, "2026-02-30"), /weekStart/);

  // Empty week: null medians, zero rate, outstanding carried forward.
  const empty = await service.weeklyReport(managerA.id, merchantA.id, "2027-01-04");
  assert.equal(empty.ordersCreated, 0);
  assert.equal(empty.deliverySuccessRate, 0);
  assert.equal(empty.medianAssignedToDeliveredMinutes, null);
  assert.equal(empty.medianCreatedToDeliveredMinutes, null);
  assert.equal(empty.codOutstandingMinor, 18000 + 99000);
});

test("csv: parse quoted/CRLF/BOM and write escaped, formula-safe cells", () => {
  const records = parseCsv(
    "\uFEFFa,b\r\n\"x, y\",\"say \"\"hi\"\"\"\r\n\"multi\nline\",2\n\nlast,3",
  );
  assert.deepEqual(records.map((r) => r.cells), [
    ["a", "b"],
    ["x, y", 'say "hi"'],
    ["multi\nline", "2"],
    ["last", "3"],
  ]);
  assert.equal(records[3].row, 6);
  assert.throws(() => parseCsv('a,b\n"unterminated'), /Unterminated/);

  const csv = toCsv(["name", "note"], [
    ['A, "B"', "=2+5"],
    ["@handle", "line1\nline2"],
    [null, -5],
  ]);
  assert.equal(
    csv,
    'name,note\r\n"A, ""B""",\'=2+5\r\n\'@handle,"line1\nline2"\r\n,-5\r\n',
  );
});

const IMPORT_HEADER =
  "customerName,customerPhone,pickupAddress,dropoffAddress,itemDescription,itemQuantity,weightGrams,codAmountMinor,pickupLat,pickupLng,dropoffLat,dropoffLng";

test("import: valid CSV creates orders with parsed optionals", async () => {
  const ctx = await setup();
  const csv = [
    IMPORT_HEADER,
    '"سارة, محمد",0551234567,"المتجر, الرياض","حي النرجس, الرياض","صندوق ""كبير""",2,1500,25900,24.7136,46.6753,24.8,46.7',
    "خالد,0559876543,المستودع,حي الياسمين,ظرف,,,,,,,",
  ].join("\r\n");
  const result = await ctx.service.importOrders(ctx.managerA.id, ctx.merchantA.id, csv);
  assert.equal(result.imported, 2);
  const orders = await ctx.service.listOrders(ctx.managerA.id, ctx.merchantA.id);
  assert.equal(orders.length, 2);
  const first = orders.find((o) => o.id === result.orderIds[0])!;
  assert.equal(first.customerName, "سارة, محمد");
  assert.equal(first.items[0].description, 'صندوق "كبير"');
  assert.equal(first.items[0].quantity, 2);
  assert.equal(first.weightGrams, 1500);
  assert.equal(first.codAmountMinor, 25900);
  assert.deepEqual(first.dropoffLocation, { lat: 24.8, lng: 46.7 });
  const second = orders.find((o) => o.id === result.orderIds[1])!;
  assert.equal(second.items[0].quantity, 1);
  assert.equal(second.codAmountMinor, 0);
  assert.equal(second.weightGrams, null);
  assert.equal(second.pickupLocation, null);
});

test("import: any bad row imports nothing and reports line numbers", async () => {
  const ctx = await setup();
  const csv = [
    IMPORT_HEADER,
    "سارة,0551234567,المتجر,البيت,صندوق,1,,1000,,,,",
    "خالد,not-a-phone,المتجر,البيت,صندوق,1,,1000,,,,",
    "ليلى,0551234567,المتجر,البيت,صندوق,1,,-50,,,,",
    "عمر,0551234567,المتجر,البيت,صندوق,1,,1000,24.7,,,",
  ].join("\n");
  const error: any = await ctx.service
    .importOrders(ctx.managerA.id, ctx.merchantA.id, csv)
    .catch((e) => e);
  assert.ok(error instanceof OrderImportError);
  assert.deepEqual(error.errors.map((e: any) => e.row), [3, 4, 5]);
  assert.match(error.errors[0].message, /customerPhone/);
  assert.match(error.errors[1].message, /codAmountMinor/);
  assert.match(error.errors[2].message, /together/);
  assert.equal(
    (await ctx.service.listOrders(ctx.managerA.id, ctx.merchantA.id)).length,
    0,
  );
});

test("import: header problems, row cap, and manager-only", async () => {
  const ctx = await setup();
  const unknown: any = await ctx.service
    .importOrders(ctx.managerA.id, ctx.merchantA.id, "customerName,secret\nx,y")
    .catch((e) => e);
  assert.ok(unknown instanceof OrderImportError);
  assert.match(unknown.errors.map((e: any) => e.message).join(" "), /Unknown column: secret/);
  assert.match(unknown.errors.map((e: any) => e.message).join(" "), /Missing required column: customerPhone/);

  const rows = Array.from({ length: 501 }, (_, i) =>
    `عميل ${i},0551234567,المتجر,البيت,صندوق`,
  );
  const capped: any = await ctx.service
    .importOrders(
      ctx.managerA.id,
      ctx.merchantA.id,
      ["customerName,customerPhone,pickupAddress,dropoffAddress,itemDescription", ...rows].join("\n"),
    )
    .catch((e) => e);
  assert.match(capped.errors[0].message, /Too many rows: 501 \(max 500\)/);

  await assert.rejects(
    ctx.service.importOrders(ctx.staffA.id, ctx.merchantA.id, IMPORT_HEADER + "\n"),
    /Only a merchant manager/,
  );
  await assert.rejects(
    ctx.service.importOrders(ctx.managerB.id, ctx.merchantA.id, IMPORT_HEADER + "\n"),
    /does not belong/,
  );
});

test("export: tenant-scoped rows without secrets, manager only", async () => {
  const ctx = await setup();
  const { service, merchantA, managerA, driverA } = ctx;
  const { order } = await createAssigned(ctx, driverA, 15000);
  await assign(ctx, order.id, driverA);
  await toInTransit(ctx, order.id, driverA);
  await deliver(ctx, order.id, driverA, 10000);
  await service.recordCodHandover(managerA.id, merchantA.id, driverA.id, {
    amountMinor: 6000,
    note: "تسليم نقدي",
  });

  const orderRows = await service.exportOrders(managerA.id, merchantA.id);
  assert.equal(orderRows.length, 1);
  assert.equal(orderRows[0].driverName, "Driver A");
  assert.equal(orderRows[0].items, "Box x1");
  const serialized = JSON.stringify(orderRows);
  assert.ok(!serialized.includes("trackingToken"));
  assert.ok(!serialized.includes("confirmationCodeHash"));
  assert.ok(!serialized.includes(order.trackingToken));

  const settlementRows = await service.exportSettlements(managerA.id, merchantA.id);
  assert.deepEqual(settlementRows.map((r) => r.recordType), ["collection", "handover"]);
  assert.equal(settlementRows[0].expectedMinor, 15000);
  assert.equal(settlementRows[0].collectedMinor, 10000);
  assert.equal(settlementRows[0].outstandingMinor, 5000);
  assert.equal(settlementRows[0].partial, true);
  assert.equal(settlementRows[1].amountMinor, 6000);
  assert.equal(settlementRows[1].note, "تسليم نقدي");

  await assert.rejects(service.exportOrders(ctx.staffA.id, merchantA.id), /Only a merchant manager/);
  await assert.rejects(service.exportSettlements(ctx.managerB.id, merchantA.id), /does not belong/);
  await assert.rejects(service.exportOrders(ctx.admin.id, merchantA.id), /does not belong/);
});
