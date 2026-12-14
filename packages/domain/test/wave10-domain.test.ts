import assert from "node:assert/strict";
import { test } from "node:test";
import { csvRow, toCsv } from "../src/csv.ts";
import { InMemoryRepository } from "../src/repository.ts";
import { LogisticsService } from "../src/services.ts";

/**
 * Wave 10 domain: generic (non-payment) consumer inbox, merchant
 * analytics, column-mapping import wizard, CSV row serializer
 * equivalence. Proposal defaults only.
 */

async function setup() {
  let seq = 0;
  let clock = "2026-10-05T08:00:00.000Z";
  const repo = new InMemoryRepository();
  const service = new LogisticsService(repo, {
    idGen: () => `id-${++seq}`,
    now: () => clock,
    trackingTokenGen: () => `token-${++seq}-unguessable`,
    confirmationCodeGen: () => "123456",
  } as any);
  const admin = await service.bootstrapPlatformAdmin({
    name: "Admin", email: "admin@example.com",
  });
  const merchant = await service.createMerchant(admin.id, { name: "Store" });
  const other = await service.createMerchant(admin.id, { name: "Other" });
  const manager = await service.createUser(admin.id, merchant.id, {
    name: "Manager", email: "manager@example.com", role: "merchant_manager",
  });
  const staff = await service.createUser(manager.id, merchant.id, {
    name: "Staff", email: "staff@example.com", role: "merchant_staff",
  });
  const driver = await service.createDriver(manager.id, merchant.id, {
    name: "Driver", email: "driver@example.com", phone: "0500000001",
  });
  const otherManager = await service.createUser(admin.id, other.id, {
    name: "Other Manager", email: "other-manager@example.com",
    role: "merchant_manager",
  });
  return {
    repo, service, admin, merchant, other, manager, staff, driver,
    otherManager, setClock: (iso: string) => { clock = iso; },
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

async function deliver(c: any, order: any, collectedMinor = 10000) {
  await c.service.assignOrder(c.manager.id, c.merchant.id, order.id, c.driver.id);
  await c.service.advanceOrderStatus(c.driver.userId, c.merchant.id, order.id, "picked_up");
  await c.service.advanceOrderStatus(c.driver.userId, c.merchant.id, order.id, "in_transit");
  await c.service.deliverOrder(c.driver.userId, c.merchant.id, order.id, {
    proof: { type: "confirmation_code", code: "123456" },
    collectedMinor,
    allowPartial: collectedMinor < 10000,
  } as any);
}

test("generic inbox: non-payment event processed once, duplicate recorded, payload hashed only", async () => {
  const c = await setup();
  const input = {
    provider: "store-system",
    eventId: "evt-1",
    eventType: "store.order_updated",
    payload: { secret: "do-not-store", phone: "0555555555" },
  };
  const first = await c.service.recordConsumerInboxEvent(
    c.manager.id, c.merchant.id, input,
  );
  assert.equal(first.duplicate, false);
  assert.equal(first.entry.status, "processed");
  assert.match(first.entry.payloadHash, /^[a-f0-9]{64}$/);
  assert.ok(!JSON.stringify(first.entry).includes("do-not-store"));
  assert.ok(!JSON.stringify(first.entry).includes("0555555555"));

  const again = await c.service.recordConsumerInboxEvent(
    c.manager.id, c.merchant.id, input,
  );
  assert.equal(again.duplicate, true);
  assert.equal(again.entry.status, "duplicate");
  assert.notEqual(again.entry.id, first.entry.id);

  const entries = await c.service.listConsumerInbox(c.manager.id, c.merchant.id);
  assert.equal(entries.length, 2);
  assert.deepEqual(entries.map((e) => e.status), ["processed", "duplicate"]);

  // Payment-family types and malformed types are refused; staff too.
  await assert.rejects(
    c.service.recordConsumerInboxEvent(c.manager.id, c.merchant.id, {
      provider: "x", eventId: "e2", eventType: "payment.succeeded",
    }),
    /signed payment webhook/,
  );
  await assert.rejects(
    c.service.recordConsumerInboxEvent(c.manager.id, c.merchant.id, {
      provider: "x", eventId: "e3", eventType: "NotDotted",
    }),
    /dotted lowercase/,
  );
  await assert.rejects(
    c.service.recordConsumerInboxEvent(c.staff.id, c.merchant.id, {
      provider: "x", eventId: "e4", eventType: "store.ping",
    }),
    /manager/,
  );
  // Wave 12: same provider/event under another merchant is that
  // merchant's own event — processed, never a leak of the first.
  const cross = await c.service.recordConsumerInboxEvent(
    c.otherManager.id, c.other.id, input,
  );
  assert.equal(cross.duplicate, false);
  assert.equal(cross.entry.status, "processed");
  assert.equal(cross.entry.merchantId, c.other.id);
});

test("analytics: cohorts, percentiles, zone heat, scorecard formula", async () => {
  const c = await setup();
  const zone = await c.service.createZone(c.manager.id, c.merchant.id, {
    name: "North",
  } as any);
  // Oct: customers A and B first order. A returns in Nov.
  c.setClock("2026-10-05T08:00:00.000Z");
  const a1 = await c.service.createOrder(c.manager.id, c.merchant.id,
    orderInput({ customerPhone: "0551111111", zoneId: zone.id,
      slaDueAt: "2026-10-05T12:00:00.000Z" }));
  c.setClock("2026-10-05T09:00:00.000Z"); // delivered +60m, on time
  await deliver(c, a1);
  c.setClock("2026-10-06T08:00:00.000Z");
  const b1 = await c.service.createOrder(c.manager.id, c.merchant.id,
    orderInput({ customerPhone: "+966552222222" }));
  c.setClock("2026-10-06T11:00:00.000Z"); // delivered +180m, partial COD
  await deliver(c, b1, 4000);
  // Nov: A again (same phone, different format), C first order.
  c.setClock("2026-11-10T08:00:00.000Z");
  await c.service.createOrder(c.manager.id, c.merchant.id,
    orderInput({ customerPhone: "551111111" }));
  await c.service.createOrder(c.manager.id, c.merchant.id,
    orderInput({ customerPhone: "0553333333", zoneId: zone.id }));

  const a = await c.service.merchantAnalytics(c.manager.id, c.merchant.id, {
    from: "2026-10-01T00:00:00.000Z",
    to: "2026-12-01T00:00:00.000Z",
  });
  assert.equal(a.cohorts.length, 2);
  const oct = a.cohorts.find((row) => row.cohortMonth === "2026-10")!;
  assert.equal(oct.customers, 2);
  assert.equal(oct.retention[0].rate, 1);
  assert.equal(oct.retention[1].activeCustomers, 1); // only A returned
  assert.equal(oct.retention[1].rate, 0.5);
  const nov = a.cohorts.find((row) => row.cohortMonth === "2026-11")!;
  assert.equal(nov.customers, 1);
  // No phone ever appears in the report.
  assert.ok(!JSON.stringify(a).includes("0551111111"));

  assert.equal(a.deliveryDurations.count, 2);
  assert.equal(a.deliveryDurations.p50Minutes, 60); // nearest-rank
  assert.equal(a.deliveryDurations.p90Minutes, 180);
  assert.equal(a.deliveryDurations.meanMinutes, 120);

  const north = a.zoneHeat.find((row) => row.zoneId === zone.id)!;
  assert.equal(north.orders, 2);
  assert.equal(north.delivered, 1);
  assert.equal(north.share, 0.5);
  const unzoned = a.zoneHeat.find((row) => row.zoneId === null)!;
  assert.equal(unzoned.orders, 2);

  const card = a.driverScorecards.find((row) => row.driverId === c.driver.id)!;
  assert.equal(card.delivered, 2);
  assert.equal(card.deliveryRate, 1);
  assert.equal(card.onTimeRate, 1);
  assert.equal(card.partialRate, 0.5);
  // 100*(0.5*1 + 0.3*1 + 0.2*0.5) = 90
  assert.equal(card.score, 90);
  assert.equal(a.scoreFormula.weightsAreProposal, true);
  assert.match(a.scoreFormula.description, /0\.5\*deliveryRate/);

  await assert.rejects(
    c.service.merchantAnalytics(c.staff.id, c.merchant.id, {}),
    /manager/,
  );
  await assert.rejects(
    c.service.merchantAnalytics(c.manager.id, c.merchant.id, {
      from: "2026-12-01T00:00:00.000Z", to: "2026-10-01T00:00:00.000Z",
    }),
    /from must be before to/,
  );
});

test("mapped import: preview suggests aliases, dry-run validates, commit converts units", async () => {
  const c = await setup();
  const csv = [
    "Order Number,Customer Name,Mobile,Shipping Address,Product,Qty,Total,Weight",
    'A-1,"Sara, A.",0551111111,"Home, Riyadh",Box,2,150.50,1.5',
    "A-2,Omar,0552222222,Home 2,Bag,1,20,0.25",
  ].join("\n");
  const input = {
    csvText: csv,
    defaults: { pickupAddress: "Warehouse, Riyadh" },
    codAmountUnit: "major" as const,
    weightUnit: "kilograms" as const,
  };
  const preview = await c.service.previewMappedOrderImport(
    c.manager.id, c.merchant.id, input,
  );
  assert.equal(preview.valid, true, JSON.stringify(preview.errors));
  assert.equal(preview.rowCount, 2);
  assert.equal(preview.suggestedMapping.customerName, "Customer Name");
  assert.equal(preview.suggestedMapping.customerPhone, "Mobile");
  assert.equal(preview.suggestedMapping.externalRef, "Order Number");
  assert.equal(preview.sample[0].codAmountMinor, "15050");
  assert.equal(preview.sample[0].weightGrams, "1500");
  // Preview writes nothing.
  assert.equal(
    (await c.service.listOrders(c.manager.id, c.merchant.id)).length, 0,
  );

  const committed = await c.service.commitMappedOrderImport(
    c.manager.id, c.merchant.id, input,
  );
  assert.equal(committed.imported, 2);
  const orders = await c.service.listOrders(c.manager.id, c.merchant.id);
  const first = orders.find((o: any) => o.externalRef === "A-1")!;
  assert.equal(first.customerName, "Sara, A.");
  assert.equal(first.codAmountMinor, 15050);
  assert.equal(first.weightGrams, 1500);
  assert.equal(first.pickupAddress, "Warehouse, Riyadh");
  assert.equal(first.items[0].quantity, 2);

  // Wave 12: re-commit of the same file is a reported duplicate,
  // not a second creation (externalRef path unchanged for new files).
  const recommitted = await c.service.commitMappedOrderImport(
    c.manager.id, c.merchant.id, input,
  );
  assert.equal(recommitted.duplicate, true);
  assert.equal(recommitted.imported, 0);
  assert.deepEqual(recommitted.orderIds, committed.orderIds);
  assert.equal(
    (await c.service.listOrders(c.manager.id, c.merchant.id)).length, 2,
  );
});

test("mapped import: Arabic headers, explicit mapping, errors are row-numbered", async () => {
  const c = await setup();
  const csv = [
    "اسم العميل,رقم الجوال,عنوان التوصيل,المنتج,المبلغ",
    "ليلى,0553333333,الرياض,صندوق,99.999",
  ].join("\n");
  const preview = await c.service.previewMappedOrderImport(
    c.manager.id, c.merchant.id, {
      csvText: csv,
      defaults: { pickupAddress: "المستودع" },
      codAmountUnit: "major",
    },
  );
  assert.equal(preview.suggestedMapping.customerName, "اسم العميل");
  assert.equal(preview.valid, false);
  assert.ok(preview.errors.some(
    (e) => e.row === 2 && /decimal amount/.test(e.message),
  ), JSON.stringify(preview.errors));

  // Unmapped required field without default + unknown mapping field.
  const bad = await c.service.previewMappedOrderImport(
    c.manager.id, c.merchant.id, {
      csvText: "Name,Phone\nSara,0551111111",
      mapping: { nope: "Name", customerName: "Missing" } as any,
    },
  );
  assert.equal(bad.valid, false);
  assert.ok(bad.errors.some((e) => /Unknown import field/.test(e.message)));
  assert.ok(bad.errors.some((e) => /not in CSV header/.test(e.message)));
  assert.ok(bad.errors.some(
    (e) => /pickupAddress is not mapped/.test(e.message),
  ));
  await assert.rejects(
    c.service.previewMappedOrderImport(c.staff.id, c.merchant.id, {
      csvText: csv,
    }),
    /manager/,
  );
});

test("csvRow concatenation is byte-identical to toCsv", () => {
  const header = ["a", "b", "c"];
  const rows: (string | number | boolean | null)[][] = [
    ["plain", 1, true],
    ['with,comma', 'with"quote', null],
    ["=formula", "+plus", "-minus"],
    ["line\nbreak", "arabic نص", 0],
  ];
  const streamed = csvRow(header) + rows.map((row) => csvRow(row)).join("");
  assert.equal(streamed, toCsv(header, rows));
});
