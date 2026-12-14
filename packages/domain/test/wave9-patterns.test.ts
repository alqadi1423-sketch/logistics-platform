import assert from "node:assert/strict";
import { test } from "node:test";
import { HttpMatrixDistanceProvider } from "../src/distance.ts";
import { InMemoryRepository } from "../src/repository.ts";
import { LogisticsService } from "../src/services.ts";
import { SqliteRepository } from "../src/sqlite-repository.ts";

/**
 * Wave 9 domain patterns (docs/LEARNING-NOTES.md 3, 13 + inbox):
 * geofence arrival once per order, capped/retained location history,
 * event-sourced timeline verification, idempotent consumer inbox,
 * distance-provider status. Learning only, no copied code.
 * Proposal defaults: geofence 150m (0 = off), history retention 7d.
 */

async function setup(repo: any = new InMemoryRepository(), options: any = {}) {
  let seq = 0;
  let clock = "2026-12-14T08:00:00.000Z";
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
  const merchant = await service.createMerchant(admin.id, { name: "Store" });
  const other = await service.createMerchant(admin.id, { name: "Other" });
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
  const otherManager = await service.createUser(admin.id, other.id, {
    name: "Other Manager",
    email: "other-manager@example.com",
    role: "merchant_manager",
  });
  return {
    repo, service, admin, merchant, other, manager, staff, driver,
    otherManager,
    setClock: (iso: string) => { clock = iso; },
  };
}

const DROPOFF = { lat: 24.7136, lng: 46.6753 };
const NEAR = { lat: 24.714, lng: 46.6756 }; // ~50m from dropoff
const FAR = { lat: 24.8, lng: 46.7 };

function orderInput(extra: Record<string, unknown> = {}) {
  return {
    customerName: "Customer",
    customerPhone: "0555555555",
    pickupAddress: "Store, Riyadh",
    dropoffAddress: "Home, Riyadh",
    dropoffLocation: DROPOFF,
    items: [{ description: "Box", quantity: 1 }],
    codAmountMinor: 10000,
    ...extra,
  } as any;
}

async function activeOrder(c: any, extra: Record<string, unknown> = {}) {
  const order = await c.service.createOrder(c.manager.id, c.merchant.id, orderInput(extra));
  await c.service.assignOrder(c.manager.id, c.merchant.id, order.id, c.driver.id);
  await c.service.advanceOrderStatus(c.driver.userId, c.merchant.id, order.id, "picked_up");
  await c.service.advanceOrderStatus(c.driver.userId, c.merchant.id, order.id, "in_transit");
  return order;
}

async function sharingOn(c: any) {
  await c.service.setDriverLocationSharing(c.driver.userId, c.merchant.id, true);
}

test("geofence: arrival once per order, no status change, audited, tenant-scoped", async () => {
  const c = await setup();
  const order = await activeOrder(c);
  // Default proposal radius is 150 and visible in settings.
  const settings = await c.service.getMerchantSettings(c.manager.id, c.merchant.id);
  assert.equal(settings.geofenceRadiusMeters, 150);

  await sharingOn(c);
  const far = await c.service.recordDriverLocation(c.driver.userId, c.merchant.id, FAR);
  assert.deepEqual(far.geofenceArrivals, []);

  c.setClock("2026-12-14T08:01:00.000Z");
  const near = await c.service.recordDriverLocation(c.driver.userId, c.merchant.id, NEAR);
  assert.equal(near.geofenceArrivals.length, 1);
  assert.equal(near.geofenceArrivals[0].orderId, order.id);
  assert.equal(near.geofenceArrivals[0].radiusMeters, 150);
  assert.ok(near.geofenceArrivals[0].distanceMeters <= 150);

  // Repeated pings inside, leaving beyond 2x, and returning: still one.
  c.setClock("2026-12-14T08:02:00.000Z");
  assert.deepEqual(
    (await c.service.recordDriverLocation(c.driver.userId, c.merchant.id, NEAR)).geofenceArrivals,
    [],
  );
  c.setClock("2026-12-14T08:03:00.000Z");
  await c.service.recordDriverLocation(c.driver.userId, c.merchant.id, FAR);
  c.setClock("2026-12-14T08:04:00.000Z");
  assert.deepEqual(
    (await c.service.recordDriverLocation(c.driver.userId, c.merchant.id, DROPOFF)).geofenceArrivals,
    [],
  );
  const arrivals = await c.service.listGeofenceArrivals(c.manager.id, c.merchant.id, order.id);
  assert.equal(arrivals.length, 1);
  // Status untouched by arrival.
  assert.equal((await c.service.getOrder(c.manager.id, c.merchant.id, order.id)).status, "in_transit");
  const audit = await c.service.listAuditLog(c.manager.id, c.merchant.id);
  assert.equal(audit.filter((e: any) => e.action === "geofence_arrival_recorded").length, 1);
  // Other tenant cannot see it.
  await assert.rejects(
    c.service.listGeofenceArrivals(c.otherManager.id, c.merchant.id, order.id),
    /does not belong/,
  );
});

test("geofence: radius 0 = off; custom radius; invalid rejected; change audited", async () => {
  const c = await setup();
  const order = await activeOrder(c);
  await assert.rejects(
    c.service.updateMerchantSettings(c.manager.id, c.merchant.id, { geofenceRadiusMeters: -1 }),
    /geofenceRadiusMeters/,
  );
  await assert.rejects(
    c.service.updateMerchantSettings(c.staff.id, c.merchant.id, { geofenceRadiusMeters: 10 }),
    /manager/,
  );
  await c.service.updateMerchantSettings(c.manager.id, c.merchant.id, { geofenceRadiusMeters: 0 });
  await sharingOn(c);
  const at = await c.service.recordDriverLocation(c.driver.userId, c.merchant.id, DROPOFF);
  assert.deepEqual(at.geofenceArrivals, []);
  // A 10m radius does not trigger from ~50m, a 100m radius does.
  await c.service.updateMerchantSettings(c.manager.id, c.merchant.id, { geofenceRadiusMeters: 10 });
  c.setClock("2026-12-14T08:01:00.000Z");
  assert.deepEqual(
    (await c.service.recordDriverLocation(c.driver.userId, c.merchant.id, NEAR)).geofenceArrivals,
    [],
  );
  await c.service.updateMerchantSettings(c.manager.id, c.merchant.id, { geofenceRadiusMeters: 100 });
  c.setClock("2026-12-14T08:02:00.000Z");
  const hit = await c.service.recordDriverLocation(c.driver.userId, c.merchant.id, NEAR);
  assert.equal(hit.geofenceArrivals.length, 1);
  assert.equal(hit.geofenceArrivals[0].orderId, order.id);
  const audit = await c.service.listAuditLog(c.manager.id, c.merchant.id);
  assert.ok(audit.some((e: any) => e.action === "merchant_settings_updated"));
});

test("geofence: unassigned/terminal/no-coords orders never arrive; sharing off records nothing", async () => {
  const c = await setup();
  await c.service.createOrder(c.manager.id, c.merchant.id, orderInput()); // unassigned
  const noCoords = await activeOrder(c, { dropoffLocation: null });
  await assert.rejects(
    c.service.recordDriverLocation(c.driver.userId, c.merchant.id, DROPOFF),
    /sharing is off/,
  );
  await sharingOn(c);
  const ping = await c.service.recordDriverLocation(c.driver.userId, c.merchant.id, DROPOFF);
  assert.deepEqual(ping.geofenceArrivals, []);
  assert.deepEqual(
    await c.service.listGeofenceArrivals(c.manager.id, c.merchant.id, noCoords.id),
    [],
  );
});

test("location history: only while sharing, throttled, least-privilege reads", async () => {
  const c = await setup();
  await assert.rejects(
    c.service.recordDriverLocation(c.driver.userId, c.merchant.id, NEAR),
    /sharing is off/,
  );
  await sharingOn(c);
  await c.service.recordDriverLocation(c.driver.userId, c.merchant.id, NEAR);
  // Same instant: last point updates, history does not grow.
  await c.service.recordDriverLocation(c.driver.userId, c.merchant.id, FAR);
  let history = await c.service.getDriverLocationHistory(c.manager.id, c.merchant.id, c.driver.id);
  assert.equal(history.length, 1);
  c.setClock("2026-12-14T08:00:20.000Z");
  await c.service.recordDriverLocation(c.driver.userId, c.merchant.id, FAR);
  history = await c.service.getDriverLocationHistory(c.driver.userId, c.merchant.id, c.driver.id);
  assert.equal(history.length, 2);
  assert.equal(history[1].lat, FAR.lat);
  // Staff and other tenants are refused; limit is capped.
  await assert.rejects(
    c.service.getDriverLocationHistory(c.staff.id, c.merchant.id, c.driver.id),
    /driver themself or the merchant manager/,
  );
  await assert.rejects(
    c.service.getDriverLocationHistory(c.otherManager.id, c.merchant.id, c.driver.id),
    /does not belong/,
  );
  await assert.rejects(
    c.service.getDriverLocationHistory(c.manager.id, c.merchant.id, c.driver.id, { limit: 501 }),
    /limit/,
  );
  const limited = await c.service.getDriverLocationHistory(
    c.manager.id, c.merchant.id, c.driver.id, { limit: 1 },
  );
  assert.equal(limited.length, 1);
  assert.equal(limited[0].at, "2026-12-14T08:00:20.000Z");
  // Stopping sharing deletes the last point and stops new pings;
  // recorded history remains until retention purge (documented).
  await c.service.setDriverLocationSharing(c.driver.userId, c.merchant.id, false);
  assert.equal(await c.service.getDriverLocation(c.manager.id, c.merchant.id, c.driver.id), null);
  await assert.rejects(
    c.service.recordDriverLocation(c.driver.userId, c.merchant.id, NEAR),
    /sharing is off/,
  );
  assert.equal(
    (await c.service.getDriverLocationHistory(c.manager.id, c.merchant.id, c.driver.id)).length,
    2,
  );
});

test("location history: retention purge dry-run then real, same 7d knob", async () => {
  const c = await setup();
  await sharingOn(c);
  await c.service.recordDriverLocation(c.driver.userId, c.merchant.id, NEAR);
  c.setClock("2026-12-14T08:01:00.000Z");
  await c.service.recordDriverLocation(c.driver.userId, c.merchant.id, FAR);
  const dry = await c.service.runRetentionPurge(c.manager.id, c.merchant.id, {
    now: "2026-12-22T08:00:00.000Z",
  });
  assert.equal(dry.dryRun, true);
  assert.equal(dry.driverLocationHistoryDeleted, 2);
  assert.equal(
    (await c.service.getDriverLocationHistory(c.manager.id, c.merchant.id, c.driver.id)).length,
    2,
  );
  const real = await c.service.runRetentionPurge(c.manager.id, c.merchant.id, {
    dryRun: false,
    now: "2026-12-22T08:00:00.000Z",
  });
  assert.equal(real.driverLocationHistoryDeleted, 2);
  assert.equal(
    (await c.service.getDriverLocationHistory(c.manager.id, c.merchant.id, c.driver.id)).length,
    0,
  );
  // Within retention nothing is purged.
  const fresh = await setup();
  await sharingOn(fresh);
  await fresh.service.recordDriverLocation(fresh.driver.userId, fresh.merchant.id, NEAR);
  const kept = await fresh.service.runRetentionPurge(fresh.manager.id, fresh.merchant.id, {
    dryRun: false,
    now: "2026-12-20T08:00:00.000Z",
  });
  assert.equal(kept.driverLocationHistoryDeleted, 0);
});

test("timeline verify: healthy lifecycle is consistent; manager only", async () => {
  const c = await setup();
  const order = await activeOrder(c);
  await c.service.deliverOrder(c.driver.userId, c.merchant.id, order.id, {
    proof: { type: "confirmation_code", code: "123456" },
    collectedMinor: 10000,
  } as any);
  const v = await c.service.verifyOrderTimeline(c.manager.id, c.merchant.id, order.id);
  assert.equal(v.consistent, true);
  assert.equal(v.storedStatus, "delivered");
  assert.equal(v.rebuiltStatus, "delivered");
  assert.deepEqual(v.discrepancies, []);
  await assert.rejects(
    c.service.verifyOrderTimeline(c.staff.id, c.merchant.id, order.id),
    /manager/,
  );
  await assert.rejects(
    c.service.verifyOrderTimeline(c.otherManager.id, c.merchant.id, order.id),
    /does not belong/,
  );
});

test("timeline verify: tampered events and stored status are reported, never repaired", async () => {
  const c = await setup();
  const order = await activeOrder(c);
  // Inject corrupt events directly (simulating a bad write path):
  // illegal jump, missing actor, missing reason, time regression.
  await c.repo.insertOrderEvent({
    id: "bad-1", merchantId: c.merchant.id, orderId: order.id,
    fromStatus: "in_transit", toStatus: "failed", actorId: "",
    note: null, reasonCode: null, at: "2026-12-14T07:00:00.000Z",
  });
  await c.repo.insertOrderEvent({
    id: "bad-2", merchantId: c.merchant.id, orderId: order.id,
    fromStatus: "delivered", toStatus: "new", actorId: c.manager.id,
    note: null, reasonCode: "other", at: "2026-12-14T09:00:00.000Z",
  });
  const v = await c.service.verifyOrderTimeline(c.manager.id, c.merchant.id, order.id);
  assert.equal(v.consistent, false);
  const codes = v.discrepancies.map((d: any) => d.code);
  assert.ok(codes.includes("missing_actor"), codes.join(","));
  assert.ok(codes.includes("missing_reason"), codes.join(","));
  assert.ok(codes.includes("timestamp_regression"), codes.join(","));
  assert.ok(codes.includes("chain_break"), codes.join(","));
  assert.ok(codes.includes("unexpected_reason"), codes.join(","));
  assert.ok(codes.includes("status_mismatch"), codes.join(","));
  assert.equal(v.rebuiltStatus, "new");
  assert.equal(v.storedStatus, "in_transit");
  // Verification mutated nothing.
  assert.equal((await c.service.getOrder(c.manager.id, c.merchant.id, order.id)).status, "in_transit");

  // Illegal transition with intact chain + invalid reason code.
  const c2 = await setup();
  const order2 = await c2.service.createOrder(c2.manager.id, c2.merchant.id, orderInput());
  await c2.repo.insertOrderEvent({
    id: "bad-3", merchantId: c2.merchant.id, orderId: order2.id,
    fromStatus: "new", toStatus: "delivered", actorId: c2.manager.id,
    note: null, reasonCode: null, at: "2026-12-14T08:01:00.000Z",
  });
  await c2.repo.insertOrderEvent({
    id: "bad-4", merchantId: c2.merchant.id, orderId: order2.id,
    fromStatus: "delivered", toStatus: "failed", actorId: c2.manager.id,
    note: null, reasonCode: "merchant_cancelled", at: "2026-12-14T08:02:00.000Z",
  });
  const v2 = await c2.service.verifyOrderTimeline(c2.manager.id, c2.merchant.id, order2.id);
  const codes2 = v2.discrepancies.map((d: any) => d.code);
  assert.ok(codes2.includes("illegal_transition"), codes2.join(","));
  assert.ok(codes2.includes("invalid_reason"), codes2.join(","));
});

async function invoiced(c: any) {
  const plan = await c.service.createPlan(c.admin.id, {
    slug: "paid", name: "Paid", monthlyPriceMinor: 10000,
    currency: "SAR", pricePlaceholder: false,
    limits: { maxDrivers: null, maxOrdersPerMonth: null, maxStaffSeats: null },
  } as any);
  await c.service.changePlan(c.admin.id, c.merchant.id, { planId: plan.id });
  const invoice = await c.service.generateInvoice(c.admin.id, c.merchant.id);
  const session = await c.service.createCheckoutSession(
    c.manager.id, c.merchant.id, invoice.id, {},
  );
  return { invoice, session };
}

test("consumer inbox: processed once, redelivery duplicate row, hash only, manager list", async () => {
  const c = await setup(undefined, { paymentProvider: "generic" });
  const { invoice, session } = await invoiced(c);
  const event = {
    provider: "generic", providerEventId: "evt-9",
    type: "payment.succeeded", checkoutSessionId: session.id,
    amountMinor: session.amountMinor, currency: "SAR",
    payload: { id: "evt-9", secretish: "do-not-store-me" },
  } as any;
  const ok = await c.service.applyPaymentEvent(event);
  assert.equal(ok.event.outcome, "applied");
  const replay = await c.service.applyPaymentEvent(event);
  assert.equal(replay.duplicate, true);
  const paid = await c.service.getMerchantInvoice(c.admin.id, c.merchant.id, invoice.id);
  assert.equal(paid.payments?.length, 1);

  const entries = await c.service.listConsumerInbox(c.manager.id, c.merchant.id);
  assert.deepEqual(entries.map((e: any) => e.status), ["processed", "duplicate"]);
  assert.equal(entries[0].eventId, "evt-9");
  assert.match(entries[0].payloadHash, /^[a-f0-9]{64}$/);
  assert.ok(entries[0].processedAt);
  assert.ok(!JSON.stringify(entries).includes("do-not-store-me"));
  assert.ok(!("payload" in entries[0]));
  // Least privilege + tenant isolation + filters.
  await assert.rejects(c.service.listConsumerInbox(c.staff.id, c.merchant.id), /manager/);
  assert.deepEqual(await c.service.listConsumerInbox(c.otherManager.id, c.other.id), []);
  const dups = await c.service.listConsumerInbox(c.manager.id, c.merchant.id, { status: "duplicate" });
  assert.equal(dups.length, 1);
  await assert.rejects(
    c.service.listConsumerInbox(c.manager.id, c.merchant.id, { status: "nope" }),
    /status/,
  );
});

test("consumer inbox: rejected events recorded; unknown session unattributed", async () => {
  const c = await setup(undefined, { paymentProvider: "generic" });
  const { session } = await invoiced(c);
  const bad = await c.service.applyPaymentEvent({
    provider: "generic", providerEventId: "evt-bad",
    type: "payment.succeeded", checkoutSessionId: session.id,
    amountMinor: 1, currency: "SAR",
  } as any);
  assert.equal(bad.event.outcome, "rejected");
  const unknown = await c.service.applyPaymentEvent({
    provider: "generic", providerEventId: "evt-unknown",
    type: "payment.succeeded", checkoutSessionId: "no-such-session",
    amountMinor: 100, currency: "SAR",
  } as any);
  assert.equal(unknown.event.outcome, "rejected");
  const entries = await c.service.listConsumerInbox(c.manager.id, c.merchant.id);
  // Only the attributable rejected entry is visible to this manager.
  assert.equal(entries.length, 1);
  assert.equal(entries[0].status, "rejected");
  assert.match(entries[0].detail ?? "", /amount mismatch/);
  // Redelivery of the rejected event is a duplicate, not a retry.
  const replay = await c.service.applyPaymentEvent({
    provider: "generic", providerEventId: "evt-bad",
    type: "payment.succeeded", checkoutSessionId: session.id,
    amountMinor: session.amountMinor, currency: "SAR",
  } as any);
  assert.equal(replay.duplicate, true);
  assert.equal(replay.event.outcome, "rejected");
});

test("consumer inbox: received entry resumes instead of being dropped", async () => {
  const c = await setup(undefined, { paymentProvider: "generic" });
  const { invoice, session } = await invoiced(c);
  // Simulate a crash after the received row committed.
  await c.repo.insertConsumerInboxEntry({
    id: "inbox-crash", merchantId: c.merchant.id, provider: "generic",
    eventId: "evt-crash", eventType: "payment.succeeded",
    payloadHash: "0".repeat(64), status: "received", detail: null,
    receivedAt: "2026-12-14T08:00:00.000Z", processedAt: null,
  });
  const result = await c.service.applyPaymentEvent({
    provider: "generic", providerEventId: "evt-crash",
    type: "payment.succeeded", checkoutSessionId: session.id,
    amountMinor: session.amountMinor, currency: "SAR",
  } as any);
  assert.equal(result.duplicate, false);
  assert.equal(result.event.outcome, "applied");
  const entries = await c.service.listConsumerInbox(c.manager.id, c.merchant.id);
  assert.equal(entries.length, 1);
  assert.equal(entries[0].id, "inbox-crash");
  assert.equal(entries[0].status, "processed");
  const paid = await c.service.getMerchantInvoice(c.admin.id, c.merchant.id, invoice.id);
  assert.equal(paid.status, "paid");
});

test("distance provider status: haversine default, http-matrix without secrets", async () => {
  const c = await setup();
  assert.deepEqual(
    await c.service.getDistanceProviderStatus(c.manager.id, c.merchant.id),
    { provider: "haversine", configured: true, style: null },
  );
  assert.deepEqual(
    await c.service.getDistanceProviderStatus(c.staff.id, c.merchant.id),
    { provider: "haversine", configured: true, style: null },
  );
  await assert.rejects(
    c.service.getDistanceProviderStatus(c.driver.userId, c.merchant.id),
    /manager\/staff/,
  );
  await assert.rejects(
    c.service.getDistanceProviderStatus(c.otherManager.id, c.merchant.id),
    /does not belong/,
  );

  const http = await setup(new InMemoryRepository(), {
    distanceProvider: new HttpMatrixDistanceProvider({
      baseUrl: "https://router.example.com/secret-path",
      style: "graphhopper",
      apiKey: "super-secret-key",
    }),
  });
  const status = await http.service.getDistanceProviderStatus(http.manager.id, http.merchant.id);
  assert.deepEqual(status, { provider: "http-matrix", configured: true, style: "graphhopper" });
  assert.ok(!JSON.stringify(status).includes("secret"));

  const unconfigured = await setup(new InMemoryRepository(), {
    distanceProvider: new HttpMatrixDistanceProvider({ style: "osrm" }),
  });
  assert.deepEqual(
    await unconfigured.service.getDistanceProviderStatus(
      unconfigured.manager.id, unconfigured.merchant.id,
    ),
    { provider: "http-matrix", configured: false, style: "osrm" },
  );
});

test("sqlite parity: geofence/history/inbox invariants hold on SQLite", async () => {
  const repo = new SqliteRepository(":memory:");
  const c = await setup(repo, { paymentProvider: "generic" });
  const order = await activeOrder(c);
  await sharingOn(c);
  const near = await c.service.recordDriverLocation(c.driver.userId, c.merchant.id, NEAR);
  assert.equal(near.geofenceArrivals.length, 1);
  c.setClock("2026-12-14T08:01:00.000Z");
  const again = await c.service.recordDriverLocation(c.driver.userId, c.merchant.id, NEAR);
  assert.deepEqual(again.geofenceArrivals, []);
  assert.equal(
    (await c.service.getDriverLocationHistory(c.manager.id, c.merchant.id, c.driver.id)).length,
    2,
  );
  // Repository-level uniqueness, both entities.
  await assert.rejects(
    repo.insertGeofenceArrival({
      id: "dup-arrival", merchantId: c.merchant.id, orderId: order.id,
      driverId: c.driver.id, distanceMeters: 1, radiusMeters: 150,
      at: "2026-12-14T08:02:00.000Z",
    }),
    /already recorded/,
  );
  const { session } = await invoiced(c);
  const event = {
    provider: "generic", providerEventId: "evt-sqlite",
    type: "payment.succeeded", checkoutSessionId: session.id,
    amountMinor: session.amountMinor, currency: "SAR",
  } as any;
  await c.service.applyPaymentEvent(event);
  const replay = await c.service.applyPaymentEvent(event);
  assert.equal(replay.duplicate, true);
  const entries = await c.service.listConsumerInbox(c.manager.id, c.merchant.id);
  assert.deepEqual(entries.map((e: any) => e.status), ["processed", "duplicate"]);
  await assert.rejects(
    repo.insertConsumerInboxEntry({
      id: "dup-inbox", merchantId: c.merchant.id, provider: "generic",
      eventId: "evt-sqlite", eventType: "payment.succeeded",
      payloadHash: "0".repeat(64), status: "received", detail: null,
      receivedAt: "2026-12-14T08:03:00.000Z", processedAt: null,
    }),
    /already has/,
  );
  const v = await c.service.verifyOrderTimeline(c.manager.id, c.merchant.id, order.id);
  assert.equal(v.consistent, true);
  repo.close?.();
});
