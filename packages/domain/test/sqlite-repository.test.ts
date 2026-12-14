import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { SqliteRepository } from "../src/sqlite-repository.ts";

const at = "2026-12-14T00:00:00.000Z";

async function seed(repo: SqliteRepository): Promise<void> {
  await repo.insertMerchant({ id: "m1", name: "Store", createdAt: at });
  await repo.insertMerchant({ id: "m2", name: "Other", createdAt: at });
  await repo.insertUser({
    id: "admin",
    merchantId: null,
    name: "Admin",
    email: "admin@example.com",
    role: "platform_admin",
    createdAt: at,
  });
  await repo.insertUser({
    id: "mgr1",
    merchantId: "m1",
    name: "Manager",
    email: "mgr@example.com",
    role: "merchant_manager",
    createdAt: at,
  });
  await repo.insertDriver({
    id: "d1",
    merchantId: "m1",
    userId: "drv-user-1",
    name: "Driver",
    phone: "0500000000",
    vehicle: "Van",
    active: true,
    createdAt: at,
  });
  await repo.insertOrder({
    id: "o1",
    merchantId: "m1",
    customerName: "Customer",
    customerPhone: "0511111111",
    pickupAddress: "Warehouse",
    dropoffAddress: "Home",
    items: [{ description: "Box", quantity: 2 }],
    weightGrams: 500,
    codAmountMinor: 15000,
    status: "in_transit",
    driverId: "d1",
    trackingToken: "track-token-1",
    confirmationCodeHash: "hash",
    createdBy: "mgr1",
    createdAt: at,
    updatedAt: at,
  });
  await repo.insertOrderEvent({
    id: "e1",
    merchantId: "m1",
    orderId: "o1",
    fromStatus: null,
    toStatus: "new",
    actorId: "mgr1",
    note: null,
    at,
  });
  await repo.insertOrderEvent({
    id: "e2",
    merchantId: "m1",
    orderId: "o1",
    fromStatus: "assigned",
    toStatus: "picked_up",
    actorId: "drv-user-1",
    note: null,
    at,
  });
  await repo.insertNotification({
    id: "n1",
    merchantId: "m1",
    orderId: "o1",
    recipientType: "customer",
    templateKey: "order_created",
    payload: { code: "123456" },
    status: "pending",
    attempts: 0,
    lastError: null,
    createdAt: at,
    sentAt: null,
  });
  await repo.insertCodCollection({
    id: "c1",
    merchantId: "m1",
    orderId: "o1",
    driverId: "d1",
    expectedMinor: 15000,
    collectedMinor: 15000,
    outstandingMinor: 0,
    partial: false,
    at,
  });
  await repo.insertCodHandover({
    id: "h1",
    merchantId: "m1",
    driverId: "d1",
    amountMinor: 15000,
    recordedBy: "mgr1",
    note: null,
    at,
  });
  await repo.insertAuditEntry({
    id: "a1",
    merchantId: "m1",
    actorId: "mgr1",
    action: "cod_handed_over",
    orderId: null,
    driverId: "d1",
    amountMinor: 15000,
    note: null,
    at,
  });
  await repo.upsertDriverLocation({
    driverId: "d1",
    merchantId: "m1",
    lat: 24.7136,
    lng: 46.6753,
    at,
  });
}

test("sqlite repository survives close and reopen on the same file", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "logistics-sqlite-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, "logistics.db");

  const first = new SqliteRepository(path);
  await seed(first);
  first.close();

  // Reopening runs schema creation again; it must be idempotent.
  const repo = new SqliteRepository(path);
  t.after(() => repo.close());

  assert.equal((await repo.getMerchant("m1"))?.name, "Store");
  assert.equal(await repo.countUsersByRole("platform_admin"), 1);
  assert.deepEqual(
    (await repo.listUsersByMerchant("m1")).map((u) => u.id),
    ["mgr1"],
  );
  assert.equal((await repo.getDriverByUserId("drv-user-1"))?.id, "d1");

  const order = await repo.getOrderByTrackingToken("track-token-1");
  assert.equal(order?.id, "o1");
  assert.equal(order?.status, "in_transit");
  assert.deepEqual(order?.items, [{ description: "Box", quantity: 2 }]);
  assert.equal(await repo.getOrderByTrackingToken("nope"), null);

  // Tenant scoping: merchant m2 sees none of m1's records.
  assert.deepEqual(await repo.listOrdersByMerchant("m2"), []);
  assert.deepEqual(await repo.listOrderEvents("m2", "o1"), []);
  assert.deepEqual(await repo.listCodCollectionsByMerchant("m2"), []);

  // Append-only records keep insertion order after reopen.
  assert.deepEqual(
    (await repo.listOrderEvents("m1", "o1")).map((e) => e.id),
    ["e1", "e2"],
  );
  assert.equal((await repo.listPendingNotifications(10)).length, 1);
  assert.equal(
    (await repo.listCodCollectionsByDriver("m1", "d1"))[0]
      ?.collectedMinor,
    15000,
  );
  assert.equal((await repo.listCodHandoversByDriver("m1", "d1")).length, 1);
  assert.equal((await repo.listAuditEntriesByMerchant("m1")).length, 1);
  assert.equal((await repo.getDriverLocation("d1"))?.lat, 24.7136);

  // Updates after reopen persist too.
  const updated = { ...order!, status: "delivered" as const };
  await repo.updateOrder(updated);
  assert.equal((await repo.getOrder("o1"))?.status, "delivered");
});

test("sqlite repository works on :memory:", async () => {
  const repo = new SqliteRepository(":memory:");
  await seed(repo);
  assert.equal((await repo.listOrdersByMerchant("m1")).length, 1);
  repo.close();
});

test("wave 1 ledger tables persist across reopen; handover ack updates", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "logistics-sqlite-wave1-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, "logistics.db");

  const first = new SqliteRepository(path);
  await seed(first);
  await first.insertCashAdjustment({
    id: "adj1",
    merchantId: "m1",
    driverId: "d1",
    kind: "discrepancy_shortage",
    amountMinor: -500,
    magnitudeMinor: 500,
    reason: "shortage",
    note: null,
    handoverId: "h1",
    collectionId: null,
    recordedBy: "mgr1",
    status: "approved",
    at,
  });
  await first.insertDebtCollection({
    id: "debt1",
    merchantId: "m1",
    orderId: "o1",
    collectionId: "c1",
    collectedBy: "manager",
    driverId: null,
    recordedBy: "mgr1",
    amountMinor: 1000,
    note: null,
    at,
  });
  await first.insertDebtWriteOff({
    id: "wo1",
    merchantId: "m1",
    orderId: "o1",
    collectionId: "c1",
    amountMinor: 250,
    reason: "uncollectible",
    recordedBy: "mgr1",
    at,
  });
  await first.insertOrderChange({
    id: "chg1",
    merchantId: "m1",
    orderId: "o1",
    actorId: "mgr1",
    changes: [{ field: "codAmountMinor", from: 15000, to: 14000 }],
    note: null,
    at,
  });
  const handover = await first.getCodHandover("h1");
  await first.updateCodHandover({
    ...handover!,
    ackStatus: "disputed",
    disputeReason: "amount mismatch",
    disputedAt: at,
  });
  first.close();

  const repo = new SqliteRepository(path);
  t.after(() => repo.close());
  const adjustments = await repo.listCashAdjustmentsByDriver("m1", "d1");
  assert.equal(adjustments.length, 1);
  assert.equal(adjustments[0].amountMinor, -500);
  assert.deepEqual(await repo.listCashAdjustmentsByMerchant("m2"), []);
  assert.equal((await repo.listDebtCollectionsByMerchant("m1")).length, 1);
  assert.equal((await repo.listDebtWriteOffsByMerchant("m1"))[0].amountMinor, 250);
  const changes = await repo.listOrderChanges("m1", "o1");
  assert.equal(changes.length, 1);
  assert.equal(changes[0].changes[0].field, "codAmountMinor");
  const reopened = await repo.getCodHandover("h1");
  assert.equal(reopened?.ackStatus, "disputed");
  assert.equal(reopened?.amountMinor, 15000);
});
