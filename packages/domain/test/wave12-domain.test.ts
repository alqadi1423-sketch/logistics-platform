import assert from "node:assert/strict";
import { test } from "node:test";
import { DatabaseSync } from "node:sqlite";
import { InMemoryRepository } from "../src/repository.ts";
import { SqliteRepository } from "../src/sqlite-repository.ts";
import { LogisticsService } from "../src/services.ts";

/** Wave 12: per-merchant inbox, import dedupe, analytics cache,
 * order-event hash chain. */

async function setup(repo: any = new InMemoryRepository()) {
  let seq = 0;
  let clock = "2026-10-05T08:00:00.000Z";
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
  const otherManager = await service.createUser(admin.id, other.id, {
    name: "Other Manager", email: "other-manager@example.com",
    role: "merchant_manager",
  });
  return {
    repo, service, admin, merchant, other, manager, otherManager,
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

test("wave12 inbox: same provider/event processed per merchant, duplicate only within scope", async () => {
  const c = await setup();
  const input = {
    provider: "store-system", eventId: "evt-shared",
    eventType: "store.order_updated", payload: { x: 1 },
  };
  const a = await c.service.recordConsumerInboxEvent(c.manager.id, c.merchant.id, input);
  const b = await c.service.recordConsumerInboxEvent(c.otherManager.id, c.other.id, input);
  assert.equal(a.duplicate, false);
  assert.equal(b.duplicate, false);
  assert.equal(b.entry.merchantId, c.other.id);
  const again = await c.service.recordConsumerInboxEvent(c.manager.id, c.merchant.id, input);
  assert.equal(again.duplicate, true);
  assert.equal((await c.service.listConsumerInbox(c.manager.id, c.merchant.id)).length, 2);
  assert.equal((await c.service.listConsumerInbox(c.otherManager.id, c.other.id)).length, 1);
});

test("wave12 sqlite migration: legacy global uniqueness becomes per-merchant, rows preserved", async () => {
  const db = new DatabaseSync(":memory:");
  db.exec(`
    CREATE TABLE consumer_inbox (
      seq INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT NOT NULL UNIQUE,
      merchant_id TEXT, provider TEXT NOT NULL, event_id TEXT NOT NULL,
      status TEXT NOT NULL, payload TEXT NOT NULL);
    CREATE UNIQUE INDEX idx_consumer_inbox_canonical
      ON consumer_inbox (provider, event_id) WHERE status != 'duplicate';
    CREATE TABLE payment_events (
      seq INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT NOT NULL UNIQUE,
      provider TEXT NOT NULL, provider_event_id TEXT NOT NULL,
      payload TEXT NOT NULL, UNIQUE (provider, provider_event_id));
  `);
  const entry = {
    id: "legacy-1", merchantId: "m-a", provider: "p", eventId: "e1",
    eventType: "store.ping", payloadHash: "a".repeat(64),
    status: "processed", detail: null,
    receivedAt: "2026-01-01T00:00:00.000Z",
    processedAt: "2026-01-01T00:00:00.000Z",
  };
  db.prepare(
    "INSERT INTO consumer_inbox (id, merchant_id, provider, event_id, status, payload) VALUES (?,?,?,?,?,?)",
  ).run(entry.id, entry.merchantId, entry.provider, entry.eventId, entry.status, JSON.stringify(entry));
  const repo = new SqliteRepository(db);
  // Same provider/event under another merchant now inserts.
  await repo.insertConsumerInboxEntry({ ...entry, id: "new-1", merchantId: "m-b" } as any);
  assert.equal((await repo.listConsumerInboxEntriesByMerchant("m-a")).length, 1);
  assert.equal((await repo.listConsumerInboxEntriesByMerchant("m-b")).length, 1);
  // Same scope still rejected.
  await assert.rejects(
    repo.insertConsumerInboxEntry({ ...entry, id: "new-2" } as any),
    /already has/,
  );
  // Payment events: same provider event, two merchants.
  const payment = {
    id: "pay-1", provider: "p", providerEventId: "pe1",
    type: "payment.succeeded", merchantId: "m-a", invoiceId: null,
    checkoutSessionId: null, amountMinor: 100, currency: "SAR",
    outcome: "applied", detail: null, payload: {},
    receivedAt: "2026-01-01T00:00:00.000Z", appliedAt: null,
  };
  await repo.insertPaymentEvent(payment as any);
  await repo.insertPaymentEvent({ ...payment, id: "pay-2", merchantId: "m-b" } as any);
  assert.equal((await repo.getPaymentEventByProviderId("p", "pe1", "m-b"))?.id, "pay-2");
  db.close();
});

test("wave12 mapped import: no-externalRef dedupe, batchKey, preview token binding", async () => {
  const c = await setup();
  const csv = [
    "Customer Name,Mobile,Shipping Address,Product,Total",
    "Sara,0551111111,Home,Box,100",
  ].join("\n");
  const input = {
    csvText: csv,
    defaults: { pickupAddress: "Warehouse" },
    codAmountUnit: "major" as const,
  };
  const preview = await c.service.previewMappedOrderImport(c.manager.id, c.merchant.id, input);
  assert.equal(preview.valid, true, JSON.stringify(preview.errors));
  assert.equal(preview.alreadyImported, false);
  assert.match(preview.contentHash, /^[a-f0-9]{64}$/);

  await assert.rejects(
    c.service.commitMappedOrderImport(c.manager.id, c.merchant.id, {
      ...input, previewToken: "0".repeat(64),
    }),
    /previewToken does not match/,
  );
  const committed = await c.service.commitMappedOrderImport(
    c.manager.id, c.merchant.id,
    { ...input, previewToken: preview.previewToken, batchKey: "batch-1" },
  );
  assert.equal(committed.imported, 1);
  assert.equal(committed.duplicate, false);

  // Same file, no batchKey: content-hash dedupe, no double creation.
  const again = await c.service.commitMappedOrderImport(c.manager.id, c.merchant.id, input);
  assert.equal(again.duplicate, true);
  assert.equal(again.imported, 0);
  assert.deepEqual(again.orderIds, committed.orderIds);
  // Same batchKey, different file: also duplicate by key.
  const byKey = await c.service.commitMappedOrderImport(c.manager.id, c.merchant.id, {
    ...input,
    csvText: csv.replace("Sara", "Omar"),
    batchKey: "batch-1",
  });
  assert.equal(byKey.duplicate, true);
  assert.equal((await c.service.listOrders(c.manager.id, c.merchant.id)).length, 1);
  const preview2 = await c.service.previewMappedOrderImport(c.manager.id, c.merchant.id, input);
  assert.equal(preview2.alreadyImported, true);
  // Other merchant can import the same file independently.
  const cross = await c.service.commitMappedOrderImport(c.otherManager.id, c.other.id, input);
  assert.equal(cross.duplicate, false);
  assert.equal(cross.imported, 1);
});

test("wave12 analytics cache: TTL hit, order-event invalidation", async () => {
  const c = await setup();
  await c.service.createOrder(c.manager.id, c.merchant.id, orderInput());
  c.setClock("2026-10-05T09:00:00.000Z");
  const first = await c.service.merchantAnalytics(c.manager.id, c.merchant.id);
  assert.equal(first.zoneHeat[0].orders, 1);
  // Bypass the service (no order event): within TTL the cache serves.
  const orders = await c.repo.listOrdersByMerchant(c.merchant.id);
  await c.repo.insertOrder({ ...orders[0], id: "direct-1", trackingToken: "direct-token-1" });
  const cached = await c.service.merchantAnalytics(c.manager.id, c.merchant.id);
  assert.equal(cached.zoneHeat[0].orders, 1);
  assert.equal(cached.generatedAt, first.generatedAt);
  // A real order event invalidates immediately.
  await c.service.createOrder(c.manager.id, c.merchant.id, orderInput());
  c.setClock("2026-10-05T09:00:30.000Z");
  const fresh = await c.service.merchantAnalytics(c.manager.id, c.merchant.id);
  assert.equal(fresh.zoneHeat[0].orders, 3);
  // TTL expiry: direct insert + clock past 60s proposal TTL.
  await c.repo.insertOrder({ ...orders[0], id: "direct-2", trackingToken: "direct-token-2" });
  c.setClock("2026-10-05T09:02:00.000Z");
  const expired = await c.service.merchantAnalytics(c.manager.id, c.merchant.id);
  assert.equal(expired.zoneHeat[0].orders, 4);
});

test("wave12 order-event chain: legacy anchor, verify, tamper detected, tenant gate", async () => {
  const c = await setup();
  await c.repo.insertOrderEvent({
    id: "legacy-event", merchantId: c.merchant.id, orderId: "old-order",
    fromStatus: null, toStatus: "new", actorId: c.manager.id,
    note: null, reasonCode: null, at: "2026-10-01T08:00:00.000Z",
  } as any);
  const order = await c.service.createOrder(c.manager.id, c.merchant.id, orderInput());
  const events = await c.repo.listOrderEventsByMerchant(c.merchant.id);
  assert.equal(events.length, 2);
  assert.match(events[1].prevHash, /^legacy:[a-f0-9]{64}$/);
  assert.match(events[1].hash, /^[a-f0-9]{64}$/);
  const ok = await c.service.verifyOrderEventChain(c.manager.id, c.merchant.id);
  assert.equal(ok.valid, true);
  assert.equal(ok.legacyEntries, 1);
  assert.equal(ok.hashedEntries, 1);
  assert.equal(ok.headHash, events[1].hash);
  await assert.rejects(
    c.service.verifyOrderEventChain(c.otherManager.id, c.merchant.id),
    /does not belong|Forbidden|manager/i,
  );
  // Tamper with the stored hashed event.
  c.repo.orderEvents[1].note = "tampered";
  const broken = await c.service.verifyOrderEventChain(c.manager.id, c.merchant.id);
  assert.equal(broken.valid, false);
  assert.equal(broken.brokenEntryId, events[1].id);
  assert.ok(order.id);
});
