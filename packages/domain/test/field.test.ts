import assert from "node:assert/strict";
import { test } from "node:test";
import { haversineMeters, navigationUrl } from "../src/geo.ts";
import { InMemoryRepository } from "../src/repository.ts";
import { LogisticsService } from "../src/services.ts";

async function setup(nowRef = { value: "2026-12-14T08:00:00.000Z" }) {
  let seq = 0;
  const service = new LogisticsService(new InMemoryRepository(), {
    idGen: () => `id-${++seq}`,
    now: () => nowRef.value,
    trackingTokenGen: () => `token-${++seq}-unguessable`,
    confirmationCodeGen: () => "123456",
  });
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
  const driver = await service.createDriver(manager.id, merchant.id, {
    name: "Driver",
    email: "driver@example.com",
    phone: "0500000001",
  });
  const otherDriver = await service.createDriver(manager.id, merchant.id, {
    name: "Other",
    email: "other@example.com",
    phone: "0500000002",
  });
  return { service, merchant, manager, driver, otherDriver, nowRef };
}

const baseOrder = {
  customerName: "Customer",
  customerPhone: "0555555555",
  pickupAddress: "Store, Riyadh",
  dropoffAddress: "Home, Riyadh",
  items: [{ description: "Box", quantity: 1 }],
  codAmountMinor: 10000,
};

test("coordinates: stored when valid, rejected when out of range or partial", async () => {
  const ctx = await setup();
  const order = await ctx.service.createOrder(ctx.manager.id, ctx.merchant.id, {
    ...baseOrder,
    dropoffLocation: { lat: 24.7136, lng: 46.6753 },
  });
  assert.deepEqual(order.dropoffLocation, { lat: 24.7136, lng: 46.6753 });
  assert.equal(order.pickupLocation, null);

  for (const bad of [
    { lat: 91, lng: 0 },
    { lat: 0, lng: 181 },
    { lat: Number.NaN, lng: 0 },
    { lat: 24.7 } as any,
    "24.7,46.6" as any,
  ]) {
    await assert.rejects(
      ctx.service.createOrder(ctx.manager.id, ctx.merchant.id, {
        ...baseOrder,
        dropoffLocation: bad,
      }),
      /dropoffLocation must be/,
    );
  }
});

test("geo: haversine distance and provider-free navigation links", () => {
  // Riyadh -> Jeddah is roughly 850 km straight-line.
  const meters = haversineMeters(
    { lat: 24.7136, lng: 46.6753 },
    { lat: 21.4858, lng: 39.1925 },
  );
  assert.ok(meters > 800_000 && meters < 900_000, String(meters));
  assert.equal(
    haversineMeters({ lat: 24.7, lng: 46.6 }, { lat: 24.7, lng: 46.6 }),
    0,
  );
  assert.ok(
    navigationUrl({ lat: 24.7, lng: 46.6 }, "ignored").includes(
      "destination=24.7,46.6",
    ),
  );
  assert.ok(
    navigationUrl(null, "حي العليا، الرياض").includes(
      encodeURIComponent("حي العليا، الرياض"),
    ),
  );
});

test("driver today: own orders only, active first, old completed excluded", async () => {
  const ctx = await setup();
  const mk = async (driverId: string | null, steps: string[]) => {
    const order = await ctx.service.createOrder(
      ctx.manager.id,
      ctx.merchant.id,
      baseOrder,
    );
    if (driverId) {
      await ctx.service.assignOrder(
        ctx.manager.id,
        ctx.merchant.id,
        order.id,
        driverId,
      );
      for (const step of steps) {
        const actor =
          step === "delivered" ? null : ctx.driver.userId;
        if (step === "delivered") {
          await ctx.service.deliverOrder(
            ctx.driver.userId,
            ctx.merchant.id,
            order.id,
            { proof: { type: "photo", photoRef: "proofs/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa.jpg" } },
          );
        } else {
          await ctx.service.advanceOrderStatus(
            actor!,
            ctx.merchant.id,
            order.id,
            step as any,
          );
        }
      }
    }
    return order;
  };

  const assigned = await mk(ctx.driver.id, []);
  const inTransit = await mk(ctx.driver.id, ["picked_up", "in_transit"]);
  const deliveredToday = await mk(ctx.driver.id, [
    "picked_up",
    "in_transit",
    "delivered",
  ]);
  await mk(ctx.otherDriver.id, []); // someone else's task
  await mk(null, []); // unassigned

  const { driver, orders } = await ctx.service.listDriverToday(
    ctx.driver.userId,
  );
  assert.equal(driver.id, ctx.driver.id);
  assert.deepEqual(
    orders.map((o) => o.id),
    [inTransit.id, assigned.id, deliveredToday.id],
  );

  // Non-drivers have no field view.
  await assert.rejects(
    ctx.service.listDriverToday(ctx.manager.id),
    /Only a driver/,
  );
});

test("location sharing: opt-in only, driver controls it, off stops updates", async () => {
  const ctx = await setup();
  assert.equal(ctx.driver.locationSharing, false);
  await assert.rejects(
    ctx.service.recordDriverLocation(ctx.driver.userId, ctx.merchant.id, {
      lat: 24.7,
      lng: 46.6,
    }),
    /Location sharing is off/,
  );
  // The manager cannot switch it on for the driver.
  await assert.rejects(
    ctx.service.setDriverLocationSharing(ctx.manager.id, ctx.merchant.id, true),
    /Only a driver/,
  );
  const on = await ctx.service.setDriverLocationSharing(
    ctx.driver.userId,
    ctx.merchant.id,
    true,
  );
  assert.equal(on.locationSharing, true);
  await ctx.service.recordDriverLocation(ctx.driver.userId, ctx.merchant.id, {
    lat: 24.7,
    lng: 46.6,
  });
  await ctx.service.setDriverLocationSharing(
    ctx.driver.userId,
    ctx.merchant.id,
    false,
  );
  await assert.rejects(
    ctx.service.recordDriverLocation(ctx.driver.userId, ctx.merchant.id, {
      lat: 24.8,
      lng: 46.7,
    }),
    /Location sharing is off/,
  );
  // Turning sharing off deletes the stored point (G-13).
  const last = await ctx.service.getDriverLocation(
    ctx.manager.id,
    ctx.merchant.id,
    ctx.driver.id,
  );
  assert.equal(last, null);
});

test("outbox backoff: failed send is deferred until nextAttemptAt is due", async () => {
  const nowRef = { value: "2026-12-14T08:00:00.000Z" };
  const ctx = await setup(nowRef);
  await ctx.service.createOrder(ctx.manager.id, ctx.merchant.id, baseOrder);

  let calls = 0;
  const flaky = async () => {
    calls += 1;
    if (calls === 1) throw new Error("provider down");
  };
  const first = await ctx.service.dispatchNotifications(flaky, {
    retryBaseMs: 60_000,
  });
  assert.deepEqual(first, { attempted: 1, sent: 0, failed: 0, retrying: 1 });

  // Immediately after: still backing off, not attempted again.
  const deferred = await ctx.service.dispatchNotifications(flaky, {
    retryBaseMs: 60_000,
  });
  assert.equal(deferred.attempted, 0);
  assert.equal(calls, 1);

  const [pending] = await ctx.service.listNotifications(
    ctx.manager.id,
    ctx.merchant.id,
    "pending",
  );
  assert.equal(pending.nextAttemptAt, "2026-12-14T08:01:00.000Z");

  // After the backoff window the retry goes through.
  nowRef.value = "2026-12-14T08:01:01.000Z";
  const retried = await ctx.service.dispatchNotifications(flaky, {
    retryBaseMs: 60_000,
  });
  assert.deepEqual(retried, { attempted: 1, sent: 1, failed: 0, retrying: 0 });
});
