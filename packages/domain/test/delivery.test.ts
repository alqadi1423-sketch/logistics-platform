import assert from "node:assert/strict";
import { test } from "node:test";
import { InMemoryRepository } from "../src/repository.ts";
import { LogisticsService } from "../src/services.ts";

async function setup() {
  let seq = 0;
  const repo = new InMemoryRepository();
  const service = new LogisticsService(repo, {
    idGen: () => `id-${++seq}`,
    now: () => "2026-12-14T00:00:00.000Z",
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
  };
}

const orderInput = {
  customerName: "Secret Customer",
  customerPhone: "0555555555",
  pickupAddress: "Store, Riyadh",
  dropoffAddress: "Secret Home Address, Riyadh",
  items: [{ description: "Box", quantity: 1 }],
  codAmountMinor: 15000,
};

/** Creates an order and drives it to in_transit with driverA. */
async function orderInTransit(ctx: Awaited<ReturnType<typeof setup>>) {
  const order = await ctx.service.createOrder(
    ctx.managerA.id,
    ctx.merchantA.id,
    orderInput,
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

test("proof: confirmation code delivers; code is stored hashed only", async () => {
  const ctx = await setup();
  const order = await orderInTransit(ctx);
  assert.notEqual(order.confirmationCodeHash, "123456");
  // Salted scrypt, encoded params (G-08) — not a bare SHA-256 hex.
  assert.match(
    order.confirmationCodeHash,
    /^scrypt\$8192\$8\$1\$[A-Za-z0-9_-]+\$[A-Za-z0-9_-]+$/,
  );
  assert.ok(!JSON.stringify(order).includes("123456"));

  const result = await ctx.service.deliverOrder(
    ctx.driverA.userId,
    ctx.merchantA.id,
    order.id,
    { proof: { type: "confirmation_code", code: "123456" } },
  );
  assert.equal(result.order.status, "delivered");
  assert.equal(result.proof.type, "confirmation_code");
  assert.equal(result.proof.photoRef, null);
  assert.equal(result.proof.driverId, ctx.driverA.id);
  // Full COD collected by default:
  assert.equal(result.cod.collectedMinor, 15000);
  assert.equal(result.cod.outstandingMinor, 0);
  assert.equal(result.cod.partial, false);
});

test("proof: wrong code and empty photo are rejected, order stays in_transit", async () => {
  const ctx = await setup();
  const order = await orderInTransit(ctx);
  await assert.rejects(
    ctx.service.deliverOrder(ctx.driverA.userId, ctx.merchantA.id, order.id, {
      proof: { type: "confirmation_code", code: "000000" },
    }),
    /does not match/,
  );
  await assert.rejects(
    ctx.service.deliverOrder(ctx.driverA.userId, ctx.merchantA.id, order.id, {
      proof: { type: "photo", photoRef: "  " },
    }),
    /photoRef is required/,
  );
  const after = await ctx.service.getOrder(
    ctx.managerA.id,
    ctx.merchantA.id,
    order.id,
  );
  assert.equal(after.status, "in_transit");
});

test("proof: photo reference delivers", async () => {
  const ctx = await setup();
  const order = await orderInTransit(ctx);
  const result = await ctx.service.deliverOrder(
    ctx.driverA.userId,
    ctx.merchantA.id,
    order.id,
    { proof: { type: "photo", photoRef: "proofs/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa.jpg" } },
  );
  assert.equal(result.order.status, "delivered");
  assert.equal(result.proof.type, "photo");
  assert.equal(result.proof.photoRef, "proofs/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa.jpg");
});

test("proof: only the assigned driver, only from in_transit", async () => {
  const ctx = await setup();
  const order = await ctx.service.createOrder(
    ctx.managerA.id,
    ctx.merchantA.id,
    orderInput,
  );
  await ctx.service.assignOrder(
    ctx.managerA.id,
    ctx.merchantA.id,
    order.id,
    ctx.driverA.id,
  );
  // Not yet in_transit:
  await assert.rejects(
    ctx.service.deliverOrder(ctx.driverA.userId, ctx.merchantA.id, order.id, {
      proof: { type: "photo", photoRef: "proofs/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa.jpg" },
    }),
    /Invalid order transition|in_transit/,
  );
  await ctx.service.advanceOrderStatus(
    ctx.driverA.userId,
    ctx.merchantA.id,
    order.id,
    "picked_up",
  );
  await assert.rejects(
    ctx.service.deliverOrder(ctx.driverA.userId, ctx.merchantA.id, order.id, {
      proof: { type: "photo", photoRef: "proofs/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa.jpg" },
    }),
    /Invalid order transition|in_transit/,
  );
  await ctx.service.advanceOrderStatus(
    ctx.driverA.userId,
    ctx.merchantA.id,
    order.id,
    "in_transit",
  );
  // Another driver of the same merchant, the manager, and a driver of
  // another merchant are all refused:
  for (const actorId of [
    ctx.driverA2.userId,
    ctx.managerA.id,
    ctx.staffA.id,
  ]) {
    await assert.rejects(
      ctx.service.deliverOrder(actorId, ctx.merchantA.id, order.id, {
        proof: { type: "photo", photoRef: "proofs/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa.jpg" },
      }),
      /Only the assigned driver/,
    );
  }
  await assert.rejects(
    ctx.service.deliverOrder(ctx.driverB.userId, ctx.merchantB.id, order.id, {
      proof: { type: "photo", photoRef: "proofs/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa.jpg" },
    }),
    /different merchant|does not belong/,
  );
  // advanceOrderStatus cannot bypass proof:
  await assert.rejects(
    ctx.service.advanceOrderStatus(
      ctx.driverA.userId,
      ctx.merchantA.id,
      order.id,
      "delivered",
    ),
    /deliverOrder/,
  );
});

test("COD: partial collection must be explicit and tracks outstanding", async () => {
  const ctx = await setup();
  const order = await orderInTransit(ctx);
  await assert.rejects(
    ctx.service.deliverOrder(ctx.driverA.userId, ctx.merchantA.id, order.id, {
      proof: { type: "photo", photoRef: "proofs/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa.jpg" },
      collectedMinor: 10000,
    }),
    /allowPartial/,
  );
  const result = await ctx.service.deliverOrder(
    ctx.driverA.userId,
    ctx.merchantA.id,
    order.id,
    {
      proof: { type: "photo", photoRef: "proofs/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa.jpg" },
      collectedMinor: 10000,
      allowPartial: true,
    },
  );
  assert.equal(result.cod.partial, true);
  assert.equal(result.cod.outstandingMinor, 5000);

  const summary = await ctx.service.driverCodSummary(
    ctx.managerA.id,
    ctx.merchantA.id,
    ctx.driverA.id,
  );
  assert.equal(summary.totalCollectedMinor, 10000);
  assert.equal(summary.outstandingMinor, 10000); // nothing handed over yet
  assert.deepEqual(summary.ordersWithOutstanding, [order.id]);
});

test("COD: over-collection and float amounts are rejected", async () => {
  const ctx = await setup();
  const order = await orderInTransit(ctx);
  await assert.rejects(
    ctx.service.deliverOrder(ctx.driverA.userId, ctx.merchantA.id, order.id, {
      proof: { type: "photo", photoRef: "proofs/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa.jpg" },
      collectedMinor: 15001,
    }),
    /exceeds/,
  );
  await assert.rejects(
    ctx.service.deliverOrder(ctx.driverA.userId, ctx.merchantA.id, order.id, {
      proof: { type: "photo", photoRef: "proofs/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa.jpg" },
      collectedMinor: 10.5,
    }),
    /non-negative integer/,
  );
});

test("COD summary: driver reads own only; cross-tenant refused", async () => {
  const ctx = await setup();
  await assert.rejects(
    ctx.service.driverCodSummary(
      ctx.driverA2.userId,
      ctx.merchantA.id,
      ctx.driverA.id,
    ),
    /own COD/,
  );
  await assert.rejects(
    ctx.service.driverCodSummary(
      ctx.managerB.id,
      ctx.merchantB.id,
      ctx.driverA.id,
    ),
    /different merchant/,
  );
  const own = await ctx.service.driverCodSummary(
    ctx.driverA.userId,
    ctx.merchantA.id,
    ctx.driverA.id,
  );
  assert.equal(own.totalCollectedMinor, 0);
});

test("tracking: token view shows merchant, status timeline, COD — nothing else", async () => {
  const ctx = await setup();
  const order = await orderInTransit(ctx);
  const other = await ctx.service.createOrder(
    ctx.managerA.id,
    ctx.merchantA.id,
    orderInput,
  );
  assert.notEqual(order.trackingToken, other.trackingToken);

  const view = await ctx.service.getPublicTracking(order.trackingToken);
  assert.equal(view.merchantName, "Store A");
  assert.equal(view.status, "in_transit");
  assert.equal(view.codAmountMinor, 15000);
  assert.deepEqual(
    view.timeline.map((entry) => entry.status),
    ["new", "assigned", "picked_up", "in_transit"],
  );
  const serialized = JSON.stringify(view);
  for (const secret of [
    "Secret Customer",
    "0555555555",
    "Secret Home Address",
    "Store, Riyadh",
    "123456",
    order.confirmationCodeHash,
    ctx.driverA.phone,
    other.id,
  ]) {
    assert.ok(!serialized.includes(secret), `tracking view leaked: ${secret}`);
  }
  await assert.rejects(
    ctx.service.getPublicTracking("token-does-not-exist"),
    /not found/,
  );
  await assert.rejects(ctx.service.getPublicTracking(""), /not found/);
});

test("outbox: every status change enqueues customer notification; outcomes also merchant", async () => {
  const ctx = await setup();
  const order = await orderInTransit(ctx);
  await ctx.service.deliverOrder(ctx.driverA.userId, ctx.merchantA.id, order.id, {
    proof: { type: "confirmation_code", code: "123456" },
  });
  const all = await ctx.service.listNotifications(
    ctx.managerA.id,
    ctx.merchantA.id,
  );
  const customer = all.filter((n) => n.recipientType === "customer");
  const merchant = all.filter((n) => n.recipientType === "merchant");
  assert.deepEqual(
    customer.map((n) => n.templateKey),
    [
      "order_new",
      "order_assigned",
      "order_picked_up",
      "order_in_transit",
      "order_delivered",
    ],
  );
  assert.deepEqual(
    merchant.map((n) => n.templateKey),
    ["order_delivered"],
  );
  assert.ok(all.every((n) => n.status === "pending" && n.attempts === 0));
  // The creation notification is how the customer gets token + code:
  // stored payload carries them for the dispatcher, but the manager
  // outbox view is redacted (G-15).
  assert.equal(customer[0].payload.trackingToken, "[redacted]");
  assert.equal(customer[0].payload.confirmationCode, "[redacted]");
  const stored = await ctx.repo.listNotificationsByMerchant(ctx.merchantA.id);
  const storedCreation = stored.find(
    (n) => n.recipientType === "customer" && n.templateKey === "order_new",
  );
  assert.equal(storedCreation?.payload.trackingToken, order.trackingToken);
  assert.equal(storedCreation?.payload.confirmationCode, "123456");
  // Merchant B sees none of merchant A's outbox; drivers cannot read it:
  assert.equal(
    (await ctx.service.listNotifications(ctx.managerB.id, ctx.merchantB.id))
      .length,
    0,
  );
  await assert.rejects(
    ctx.service.listNotifications(ctx.driverA.userId, ctx.merchantA.id),
    /Only a merchant manager/,
  );
  // Staff cannot read the outbox either (G-15):
  await assert.rejects(
    ctx.service.listNotifications(ctx.staffA.id, ctx.merchantA.id),
    /Only a merchant manager/,
  );
});

test("outbox dispatcher: sends, scrubs secrets, retries, then marks failed", async () => {
  const ctx = await setup();
  await ctx.service.createOrder(ctx.managerA.id, ctx.merchantA.id, orderInput);

  const seen: string[] = [];
  const ok = await ctx.service.dispatchNotifications(async (n) => {
    seen.push(n.templateKey);
    // Sender receives the secrets it needs to deliver:
    assert.equal(n.payload.confirmationCode, "123456");
  });
  assert.deepEqual(ok, { attempted: 1, sent: 1, failed: 0, retrying: 0 });
  assert.deepEqual(seen, ["order_new"]);
  const [sent] = await ctx.service.listNotifications(
    ctx.managerA.id,
    ctx.merchantA.id,
    "sent",
  );
  assert.equal(sent.attempts, 1);
  assert.ok(sent.sentAt);
  // Secrets scrubbed from the stored record after sending:
  assert.equal(sent.payload.confirmationCode, undefined);
  assert.equal(sent.payload.trackingToken, undefined);

  // Flaky sender: fails once, succeeds on the next dispatch.
  await ctx.service.createOrder(ctx.managerA.id, ctx.merchantA.id, orderInput);
  let calls = 0;
  const flaky = async () => {
    calls += 1;
    if (calls === 1) throw new Error("provider down");
  };
  const first = await ctx.service.dispatchNotifications(flaky);
  assert.deepEqual(first, { attempted: 1, sent: 0, failed: 0, retrying: 1 });
  const second = await ctx.service.dispatchNotifications(flaky);
  assert.deepEqual(second, { attempted: 1, sent: 1, failed: 0, retrying: 0 });

  // Permanent failure: failed after maxAttempts, no more retries.
  await ctx.service.createOrder(ctx.managerA.id, ctx.merchantA.id, orderInput);
  const down = async () => {
    throw new Error("provider down");
  };
  await ctx.service.dispatchNotifications(down, { maxAttempts: 2 });
  const last = await ctx.service.dispatchNotifications(down, {
    maxAttempts: 2,
  });
  assert.deepEqual(last, { attempted: 1, sent: 0, failed: 1, retrying: 0 });
  const [failed] = await ctx.service.listNotifications(
    ctx.managerA.id,
    ctx.merchantA.id,
    "failed",
  );
  assert.equal(failed.attempts, 2);
  assert.equal(failed.lastError, "provider down");
  const none = await ctx.service.dispatchNotifications(down);
  assert.equal(none.attempted, 0);
});

test("driver location: self records; self and manager read; others refused", async () => {
  const ctx = await setup();
  // Opt-in (Phase D): recording is refused until sharing is enabled.
  await assert.rejects(
    ctx.service.recordDriverLocation(ctx.driverA.userId, ctx.merchantA.id, {
      lat: 24.7136,
      lng: 46.6753,
    }),
    /Location sharing is off/,
  );
  await ctx.service.setDriverLocationSharing(
    ctx.driverA.userId,
    ctx.merchantA.id,
    true,
  );
  const recorded = await ctx.service.recordDriverLocation(
    ctx.driverA.userId,
    ctx.merchantA.id,
    { lat: 24.7136, lng: 46.6753 },
  );
  assert.equal(recorded.driverId, ctx.driverA.id);
  assert.equal(recorded.merchantId, ctx.merchantA.id);

  const bySelf = await ctx.service.getDriverLocation(
    ctx.driverA.userId,
    ctx.merchantA.id,
    ctx.driverA.id,
  );
  assert.equal(bySelf?.lat, 24.7136);
  const byManager = await ctx.service.getDriverLocation(
    ctx.managerA.id,
    ctx.merchantA.id,
    ctx.driverA.id,
  );
  assert.equal(byManager?.lng, 46.6753);

  // Staff and another driver may not read it:
  await assert.rejects(
    ctx.service.getDriverLocation(ctx.staffA.id, ctx.merchantA.id, ctx.driverA.id),
    /Only the driver themself or the merchant manager/,
  );
  await assert.rejects(
    ctx.service.getDriverLocation(
      ctx.driverA2.userId,
      ctx.merchantA.id,
      ctx.driverA.id,
    ),
    /Only the driver themself or the merchant manager/,
  );
  // Cross-tenant manager may not read it:
  await assert.rejects(
    ctx.service.getDriverLocation(ctx.managerB.id, ctx.merchantB.id, ctx.driverA.id),
    /different merchant/,
  );
  // Non-drivers cannot record a location:
  await assert.rejects(
    ctx.service.recordDriverLocation(ctx.managerA.id, ctx.merchantA.id, {
      lat: 0,
      lng: 0,
    }),
    /Only a driver/,
  );
  // Invalid coordinates rejected; latest location wins:
  await assert.rejects(
    ctx.service.recordDriverLocation(ctx.driverA.userId, ctx.merchantA.id, {
      lat: 91,
      lng: 0,
    }),
    /lat must be/,
  );
  await ctx.service.recordDriverLocation(ctx.driverA.userId, ctx.merchantA.id, {
    lat: 24.8,
    lng: 46.7,
  });
  const latest = await ctx.service.getDriverLocation(
    ctx.managerA.id,
    ctx.merchantA.id,
    ctx.driverA.id,
  );
  assert.equal(latest?.lat, 24.8);
  // Driver with no recorded location returns null:
  assert.equal(
    await ctx.service.getDriverLocation(
      ctx.managerA.id,
      ctx.merchantA.id,
      ctx.driverA2.id,
    ),
    null,
  );
});
