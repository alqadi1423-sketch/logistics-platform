import assert from "node:assert/strict";
import { test } from "node:test";
import {
  DistanceProviderConfigError,
  DistanceProviderError,
  HaversineDistanceProvider,
  HttpMatrixDistanceProvider,
} from "../src/distance.ts";
import { usageFromEvents } from "../src/entities.ts";
import {
  sequenceRoute,
  sequenceRouteWithProvider,
} from "../src/operations.ts";
import { InMemoryRepository } from "../src/repository.ts";
import { LogisticsService } from "../src/services.ts";
import { SqliteRepository } from "../src/sqlite-repository.ts";

/**
 * Wave 8 domain patterns (docs/LEARNING-NOTES.md 6, 5, 12, 11/9):
 * distance-matrix provider separation, recomputable usage events,
 * offline conflicts surfaced to a human, money source keys with
 * derived-balance verification. Learning only, no copied code.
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
    repo,
    service,
    admin,
    merchant,
    manager,
    staff,
    driver,
    setClock: (iso: string) => {
      clock = iso;
    },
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

async function deliveredOrder(c: any, extra: Record<string, unknown> = {}, deliver: any = {}) {
  const order = await c.service.createOrder(c.manager.id, c.merchant.id, orderInput(extra));
  await toInTransit(c, order);
  return c.service.deliverOrder(c.driver.userId, c.merchant.id, order.id, {
    proof: { type: "confirmation_code", code: "123456" },
    ...deliver,
  } as any);
}

/** Legacy (pre-Wave-8) merchant: entities straight into the repo, no events. */
async function legacyMerchant(repo: any, service: any) {
  const merchant = {
    id: "legacy-merchant",
    name: "Legacy",
    createdAt: "2026-11-01T00:00:00.000Z",
    timezone: "Asia/Riyadh",
    status: "active",
    origin: "admin",
  };
  await repo.insertMerchant(merchant);
  const manager = {
    id: "legacy-manager",
    merchantId: merchant.id,
    name: "Legacy Manager",
    email: "legacy-manager@example.com",
    role: "merchant_manager",
    emailVerified: true,
    active: true,
    createdAt: "2026-11-01T00:00:00.000Z",
  };
  await repo.insertUser(manager);
  await repo.insertUser({
    id: "legacy-staff-off",
    merchantId: merchant.id,
    name: "Gone Staff",
    email: "gone@example.com",
    role: "merchant_staff",
    active: false,
    disabledAt: "2026-11-20T00:00:00.000Z",
    createdAt: "2026-11-02T00:00:00.000Z",
  });
  const driverUser = {
    id: "legacy-driver-user",
    merchantId: merchant.id,
    name: "Legacy Driver",
    email: "legacy-driver@example.com",
    role: "driver",
    active: true,
    createdAt: "2026-11-03T00:00:00.000Z",
  };
  await repo.insertUser(driverUser);
  const driver = {
    id: "legacy-driver",
    merchantId: merchant.id,
    userId: driverUser.id,
    name: "Legacy Driver",
    phone: "0500000009",
    vehicle: null,
    active: true,
    createdAt: "2026-11-03T00:00:00.000Z",
  };
  await repo.insertDriver(driver);
  await repo.insertDriver({
    id: "legacy-driver-off",
    merchantId: merchant.id,
    userId: "legacy-driver-off-user",
    name: "Off Driver",
    phone: "0500000010",
    vehicle: null,
    active: false,
    disabledAt: "2026-11-25T00:00:00.000Z",
    createdAt: "2026-11-04T00:00:00.000Z",
  });
  const mkOrder = (id: string, createdAt: string) => ({
    id,
    merchantId: merchant.id,
    externalRef: null,
    customerName: "C",
    customerPhone: "0555555555",
    pickupAddress: "P",
    dropoffAddress: "D",
    pickupLocation: null,
    dropoffLocation: null,
    items: [],
    codAmountMinor: 1000,
    status: "delivered",
    driverId: driver.id,
    trackingToken: `tok-${id}`,
    confirmationCodeHash: "x",
    createdBy: manager.id,
    createdAt,
    updatedAt: createdAt,
  });
  await repo.insertOrder(mkOrder("legacy-order-nov", "2026-11-10T00:00:00.000Z"));
  await repo.insertOrder(mkOrder("legacy-order-dec", "2026-12-05T00:00:00.000Z"));
  return { merchant, manager, driver, service };
}

// ---- pattern 6: distance providers -----------------------------------

test("haversine provider: matrix shape, symmetry, zero diagonal", async () => {
  const provider = new HaversineDistanceProvider();
  const matrix = await provider.matrix([
    { lat: 24.7136, lng: 46.6753 },
    { lat: 24.8, lng: 46.7 },
    { lat: 24.7136, lng: 46.6753 },
  ]);
  assert.equal(matrix.provider, "haversine");
  assert.equal(matrix.durationsSeconds, undefined);
  assert.equal(matrix.distancesMeters[0][0], 0);
  assert.equal(matrix.distancesMeters[0][2], 0);
  assert.equal(matrix.distancesMeters[0][1], matrix.distancesMeters[1][0]);
  assert.ok(matrix.distancesMeters[0][1] > 9000);
  await assert.rejects(provider.matrix([]), /non-empty/);
  await assert.rejects(provider.matrix([{ lat: 999, lng: 0 }]), /valid/);
});

test("http provider disabled by default: clear config error, no fetch", async () => {
  let calls = 0;
  const provider = new HttpMatrixDistanceProvider({
    fetch: async () => {
      calls += 1;
      throw new Error("must not be called");
    },
  });
  assert.equal(provider.configured, false);
  await assert.rejects(
    provider.matrix([{ lat: 0, lng: 0 }]),
    (error: any) =>
      error instanceof DistanceProviderConfigError &&
      error.code === "DISTANCE_PROVIDER_NOT_CONFIGURED" &&
      /not configured/.test(error.message),
  );
  assert.equal(calls, 0);
  assert.throws(
    () => new HttpMatrixDistanceProvider({ baseUrl: "ftp://x.example" }),
    DistanceProviderConfigError,
  );
  assert.throws(
    () => new HttpMatrixDistanceProvider({ style: "nope" as any }),
    DistanceProviderConfigError,
  );
});

test("osrm style: table URL, api key, distances+durations mapped", async () => {
  let seenUrl = "";
  const provider = new HttpMatrixDistanceProvider({
    baseUrl: "https://router.example.com/",
    style: "osrm",
    apiKey: "secret-key",
    fetch: async (url: string) => {
      seenUrl = url;
      return {
        ok: true,
        status: 200,
        json: async () => ({
          code: "Ok",
          distances: [
            [0, 1500.4],
            [1600, 0],
          ],
          durations: [
            [0, 300],
            [320, 0],
          ],
        }),
      };
    },
  });
  const matrix = await provider.matrix([
    { lat: 24.7, lng: 46.6 },
    { lat: 24.8, lng: 46.7 },
  ]);
  assert.match(seenUrl, /\/table\/v1\/driving\/46\.6,24\.7;46\.7,24\.8\?/);
  assert.match(seenUrl, /annotations=distance%2Cduration/);
  assert.match(seenUrl, /api_key=secret-key/);
  assert.equal(matrix.provider, "osrm");
  assert.deepEqual(matrix.distancesMeters, [
    [0, 1500],
    [1600, 0],
  ]);
  assert.deepEqual(matrix.durationsSeconds, [
    [0, 300],
    [320, 0],
  ]);
});

test("graphhopper style: POST body, key param, times ms -> seconds", async () => {
  let seen: any = null;
  const provider = new HttpMatrixDistanceProvider({
    baseUrl: "https://gh.example.com",
    style: "graphhopper",
    apiKey: "gh-key",
    fetch: async (url: string, init: any) => {
      seen = { url, init };
      return {
        ok: true,
        status: 200,
        json: async () => ({
          distances: [
            [0, 2000],
            [2100, 0],
          ],
          times: [
            [0, 600000],
            [660000, 0],
          ],
        }),
      };
    },
  });
  const matrix = await provider.matrix([
    { lat: 24.7, lng: 46.6 },
    { lat: 24.8, lng: 46.7 },
  ]);
  assert.match(seen.url, /\/matrix\?key=gh-key/);
  assert.equal(seen.init.method, "POST");
  const body = JSON.parse(seen.init.body);
  assert.deepEqual(body.points, [
    [46.6, 24.7],
    [46.7, 24.8],
  ]);
  assert.deepEqual(body.out_arrays, ["distances", "times"]);
  assert.deepEqual(matrix.durationsSeconds, [
    [0, 600],
    [660, 0],
  ]);
});

test("http provider: bad shapes and failures are errors, never silent fallback", async () => {
  const points = [
    { lat: 0, lng: 0 },
    { lat: 0, lng: 0.01 },
  ];
  const mk = (fetchFn: any, extra: any = {}) =>
    new HttpMatrixDistanceProvider({
      baseUrl: "https://router.example.com",
      fetch: fetchFn,
      ...extra,
    });
  // null distance (unreachable) is rejected, not estimated
  await assert.rejects(
    mk(async () => ({
      ok: true,
      status: 200,
      json: async () => ({ code: "Ok", distances: [[0, null], [1, 0]] }),
    })).matrix(points),
    DistanceProviderError,
  );
  // wrong dimensions
  await assert.rejects(
    mk(async () => ({
      ok: true,
      status: 200,
      json: async () => ({ code: "Ok", distances: [[0]] }),
    })).matrix(points),
    /invalid matrix/,
  );
  // osrm error code
  await assert.rejects(
    mk(async () => ({
      ok: true,
      status: 200,
      json: async () => ({ code: "NoRoute", message: "no route" }),
    })).matrix(points),
    /NoRoute/,
  );
  // HTTP failure
  await assert.rejects(
    mk(async () => ({ ok: false, status: 503, json: async () => ({}) })).matrix(points),
    /HTTP 503/,
  );
  // network failure without configured fallback propagates
  await assert.rejects(
    mk(async () => {
      throw new Error("socket reset");
    }).matrix(points),
    /socket reset/,
  );
  // explicit fallback only: result keeps the fallback's provider name
  const withFallback = mk(
    async () => {
      throw new Error("down");
    },
    { fallback: new HaversineDistanceProvider() },
  );
  const matrix = await withFallback.matrix(points);
  assert.equal(matrix.provider, "haversine");
  assert.ok(matrix.distancesMeters[0][1] > 1000);
});

test("sequencer consumes provider matrix (asymmetric) and durations", async () => {
  const stops = [
    { orderId: "far", orderNumber: 1, location: { lat: 0, lng: 0.05 } },
    { orderId: "near", orderNumber: 2, location: { lat: 0, lng: 0.01 } },
  ];
  const start = { lat: 0, lng: 0 };
  // Road matrix says "far" is actually a short drive from start and
  // on to "near"; haversine alone would visit "near" first.
  const roadProvider = {
    provider: "fake-road",
    matrix: async () => ({
      provider: "fake-road",
      distancesMeters: [
        [0, 500, 9000],
        [500, 0, 400],
        [9000, 8000, 0],
      ],
      durationsSeconds: [
        [0, 60, 900],
        [60, 0, 50],
        [900, 800, 0],
      ],
    }),
  };
  const road = await sequenceRouteWithProvider(stops, start, {
    distanceProvider: roadProvider as any,
  });
  assert.equal(road.provider, "fake-road");
  assert.deepEqual(road.stops.map((s) => s.orderId), ["far", "near"]);
  assert.equal(road.totalDistanceMeters, 900);
  assert.equal(road.totalDurationSeconds, 110);
  assert.equal(road.stops[0].legDurationSeconds, 60);

  const straight = sequenceRoute(stops, start);
  assert.equal(straight.provider, "haversine");
  assert.deepEqual(straight.stops.map((s) => s.orderId), ["near", "far"]);
  assert.equal(straight.totalDurationSeconds, null);

  // Precomputed matrix option on the synchronous sequencer.
  const viaMatrix = sequenceRoute(stops, start, {
    distanceMatrix: await roadProvider.matrix(),
  });
  assert.deepEqual(viaMatrix.stops.map((s) => s.orderId), ["far", "near"]);

  // A lying custom provider is validated, not trusted.
  await assert.rejects(
    sequenceRouteWithProvider(stops, start, {
      distanceProvider: {
        provider: "liar",
        matrix: async () => ({ provider: "liar", distancesMeters: [[0]] }),
      } as any,
    }),
    /invalid matrix/,
  );
});

test("route suggestion: provider injectable, suggestion only unchanged", async () => {
  const fake = {
    provider: "fake-road",
    matrix: async (points: any[]) => ({
      provider: "fake-road",
      distancesMeters: points.map((_, i) =>
        points.map((_, j) => Math.abs(i - j) * 1000),
      ),
      durationsSeconds: points.map((_, i) =>
        points.map((_, j) => Math.abs(i - j) * 100),
      ),
    }),
  };
  const c = await setup(new InMemoryRepository(), { distanceProvider: fake });
  const o1 = await c.service.createOrder(
    c.manager.id,
    c.merchant.id,
    orderInput({ dropoffLocation: { lat: 24.8, lng: 46.8 } }),
  );
  const o2 = await c.service.createOrder(
    c.manager.id,
    c.merchant.id,
    orderInput({ dropoffLocation: { lat: 24.9, lng: 46.9 } }),
  );
  const suggestion = await c.service.suggestRouteSequence(
    c.manager.id,
    c.merchant.id,
    { startLocation: { lat: 24.7, lng: 46.7 } },
  );
  assert.equal(suggestion.suggestionOnly, true);
  assert.equal(suggestion.distanceProvider, "fake-road");
  assert.equal(suggestion.stops.length, 2);
  assert.equal(suggestion.totalDurationSeconds, 200);
  // Nothing was assigned or mutated.
  for (const order of [o1, o2]) {
    const fresh = await c.service.getOrder(c.manager.id, c.merchant.id, order.id);
    assert.equal(fresh.driverId, null);
    assert.equal(fresh.status, "new");
  }
  // Per-call override back to haversine.
  const straight = await c.service.suggestRouteSequence(
    c.manager.id,
    c.merchant.id,
    {
      startLocation: { lat: 24.7, lng: 46.7 },
      distanceProvider: new HaversineDistanceProvider(),
    } as any,
  );
  assert.equal(straight.distanceProvider, "haversine");
  assert.equal(straight.totalDurationSeconds, null);
});

// ---- pattern 5: usage events -----------------------------------------

test("usage events recorded live; recompute equals entity counting", async () => {
  const c = await setup();
  await c.service.createOrder(c.manager.id, c.merchant.id, orderInput());
  await c.service.createOrder(c.manager.id, c.merchant.id, orderInput());
  const events = await c.service.getUsageEvents(c.manager.id, c.merchant.id);
  assert.deepEqual(
    events.map((e: any) => e.type).sort(),
    [
      "driver_activated",
      "order_created",
      "order_created",
      "staff_seat_created",
      "staff_seat_created",
    ],
  );
  assert.ok(events.every((e: any) => e.origin === "live"));
  let usage = await c.service.recomputeUsage(c.manager.id, c.merchant.id);
  assert.equal(usage.source, "usage_events");
  assert.deepEqual(
    [usage.ordersThisPeriod, usage.activeDrivers, usage.staffSeats],
    [2, 1, 2],
  );

  // Toggles are signed events; net stays equal to active counts.
  await c.service.setDriverActive(c.manager.id, c.merchant.id, c.driver.id, false);
  await c.service.disableUser(c.manager.id, c.merchant.id, c.staff.id);
  usage = await c.service.recomputeUsage(c.manager.id, c.merchant.id);
  assert.deepEqual([usage.activeDrivers, usage.staffSeats], [0, 1]);
  await c.service.setDriverActive(c.manager.id, c.merchant.id, c.driver.id, true);
  await c.service.enableUser(c.manager.id, c.merchant.id, c.staff.id);
  usage = await c.service.recomputeUsage(c.manager.id, c.merchant.id);
  assert.deepEqual([usage.activeDrivers, usage.staffSeats], [1, 2]);

  // Period filtering: orders counted inside the window only.
  const november = await c.service.recomputeUsage(c.manager.id, c.merchant.id, {
    periodStart: "2026-11-01T00:00:00.000Z",
    periodEnd: "2026-12-01T00:00:00.000Z",
  });
  assert.equal(november.ordersThisPeriod, 0);
  const filtered = await c.service.getUsageEvents(c.manager.id, c.merchant.id, {
    resource: "orders",
  });
  assert.equal(filtered.length, 2);
  // Staff cannot read the ledger.
  await assert.rejects(
    c.service.getUsageEvents(c.staff.id, c.merchant.id),
    /manager|admin/,
  );
});

test("legacy backfill: idempotent, equivalence with entity counting", async () => {
  const repo = new InMemoryRepository();
  const c = await setup(repo);
  const legacy = await legacyMerchant(repo, c.service);
  assert.equal(
    (await repo.listUsageEventsByMerchant(legacy.merchant.id)).length,
    0,
  );
  const first = await c.service.backfillUsageEvents(
    legacy.manager.id,
    legacy.merchant.id,
  );
  // 2 orders + driver(+1) + off-driver(+1,-1) + manager(+1) + off-staff(+1,-1)
  assert.equal(first.inserted, 8);
  assert.equal(first.totalEvents, 8);
  const second = await c.service.backfillUsageEvents(
    legacy.manager.id,
    legacy.merchant.id,
  );
  assert.equal(second.inserted, 0);
  assert.equal(second.totalEvents, 8);

  const december = await c.service.recomputeUsage(
    legacy.manager.id,
    legacy.merchant.id,
    {
      periodStart: "2026-12-01T00:00:00.000Z",
      periodEnd: "2027-01-01T00:00:00.000Z",
    },
  );
  // Entity counting: 1 December order, 1 active driver, 1 active seat.
  assert.deepEqual(
    [december.ordersThisPeriod, december.activeDrivers, december.staffSeats],
    [1, 1, 1],
  );
  const november = await c.service.recomputeUsage(
    legacy.manager.id,
    legacy.merchant.id,
    {
      periodStart: "2026-11-01T00:00:00.000Z",
      periodEnd: "2026-12-01T00:00:00.000Z",
    },
  );
  assert.equal(november.ordersThisPeriod, 1);

  // Pure helper agrees.
  const events = await repo.listUsageEventsByMerchant(legacy.merchant.id);
  assert.deepEqual(
    usageFromEvents(events, "2026-12-01T00:00:00.000Z", "2027-01-01T00:00:00.000Z"),
    { ordersThisPeriod: 1, activeDrivers: 1, staffSeats: 1 },
  );
});

test("backfill reconciles partial ledgers (toggle before backfill)", async () => {
  const repo = new InMemoryRepository();
  const c = await setup(repo);
  const legacy = await legacyMerchant(repo, c.service);
  // Legacy driver deactivated after Wave 8, before any backfill:
  // only a live -1 exists. Backfill must add the missing +1.
  await c.service.setDriverActive(
    legacy.manager.id,
    legacy.merchant.id,
    legacy.driver.id,
    false,
  );
  let events = await repo.listUsageEventsByMerchant(legacy.merchant.id);
  assert.deepEqual(events.map((e: any) => e.type), ["driver_deactivated"]);
  await c.service.backfillUsageEvents(legacy.manager.id, legacy.merchant.id);
  const usage = await c.service.recomputeUsage(
    legacy.manager.id,
    legacy.merchant.id,
  );
  assert.equal(usage.activeDrivers, 0);
  assert.equal(usage.staffSeats, 1);
  events = await repo.listUsageEventsByMerchant(legacy.merchant.id);
  const driverNet = events
    .filter((e: any) => e.entityId === legacy.driver.id)
    .reduce((sum: number, e: any) => sum + e.quantity, 0);
  assert.equal(driverNet, 0);
});

test("plan limits read from events for legacy merchants (backfill on demand)", async () => {
  const repo = new InMemoryRepository();
  const c = await setup(repo);
  const legacy = await legacyMerchant(repo, c.service);
  await repo.insertPlan({
    id: "legacy-plan",
    slug: "legacy",
    name: "Legacy",
    monthlyPriceMinor: 0,
    currency: "SAR",
    pricePlaceholder: true,
    limits: { maxDrivers: 1, maxOrdersPerMonth: 1, maxStaffSeats: 1 },
    isDefault: false,
    active: true,
    createdAt: "2026-11-01T00:00:00.000Z",
    updatedAt: "2026-11-01T00:00:00.000Z",
  });
  await repo.insertSubscription({
    id: "legacy-sub",
    merchantId: legacy.merchant.id,
    planId: "legacy-plan",
    status: "active",
    trialEndsAt: null,
    currentPeriodStart: "2026-12-01T00:00:00.000Z",
    currentPeriodEnd: "2027-01-01T00:00:00.000Z",
    cancelledAt: null,
    cancelAtPeriodEnd: false,
    createdAt: "2026-12-01T00:00:00.000Z",
    updatedAt: "2026-12-01T00:00:00.000Z",
  });
  // No explicit backfill: the limit check itself backfills, then
  // the event-derived counts (1 driver / 1 seat / 1 Dec order) block.
  await assert.rejects(
    c.service.createDriver(legacy.manager.id, legacy.merchant.id, {
      name: "Second",
      email: "second@example.com",
      phone: "0500000011",
    }),
    (error: any) =>
      error.code === "PLAN_LIMIT_EXCEEDED" && error.details.usage === 1,
  );
  await assert.rejects(
    c.service.createUser(legacy.manager.id, legacy.merchant.id, {
      name: "Second Seat",
      email: "seat@example.com",
      role: "merchant_staff",
    }),
    (error: any) => error.code === "PLAN_LIMIT_EXCEEDED",
  );
  await assert.rejects(
    c.service.createOrder(legacy.manager.id, legacy.merchant.id, orderInput()),
    (error: any) => error.code === "PLAN_LIMIT_EXCEEDED",
  );
  assert.ok(
    (await repo.listUsageEventsByMerchant(legacy.merchant.id)).length > 0,
  );
  // Subscription view usage is the same event-derived numbers.
  const view = await c.service.getMerchantSubscription(
    legacy.manager.id,
    legacy.merchant.id,
  );
  assert.deepEqual(
    [view.usage.ordersThisPeriod, view.usage.activeDrivers, view.usage.staffSeats],
    [1, 1, 1],
  );
});

test("sqlite usage events: persisted, duplicate sourceKey rejected", async () => {
  const repo = new SqliteRepository(":memory:");
  const c = await setup(repo);
  await c.service.createOrder(c.manager.id, c.merchant.id, orderInput());
  const events = await repo.listUsageEventsByMerchant(c.merchant.id);
  assert.equal(events.length, 4);
  await assert.rejects(
    repo.insertUsageEvent({ ...events[0], id: "another-id" }),
    (error: any) => error.code === "DUPLICATE_SOURCE_KEY",
  );
  const usage = await c.service.recomputeUsage(c.manager.id, c.merchant.id);
  assert.deepEqual(
    [usage.ordersThisPeriod, usage.activeDrivers, usage.staffSeats],
    [1, 1, 2],
  );
});

// ---- pattern 12: sync conflicts --------------------------------------

test("stale expectedStatus: rejected, conflict recorded, replay deduped", async () => {
  const c = await setup();
  const order = await c.service.createOrder(c.manager.id, c.merchant.id, orderInput());
  await c.service.assignOrder(c.manager.id, c.merchant.id, order.id, c.driver.id);
  await c.service.advanceOrderStatus(c.driver.userId, c.merchant.id, order.id, "picked_up");
  const attempt = () =>
    c.service.advanceOrderStatus(c.driver.userId, c.merchant.id, order.id, "in_transit", null, {
      expectedStatus: "assigned",
      clientActionId: "offline-act-1",
      clientActionAt: "2026-12-14T07:30:00.000Z",
    } as any);
  await assert.rejects(attempt(), (error: any) => {
    assert.equal(error.code, "SYNC_CONFLICT");
    assert.equal(error.details.serverStatus, "picked_up");
    return true;
  });
  // Server state untouched by the stale action.
  const fresh = await c.service.getOrder(c.manager.id, c.merchant.id, order.id);
  assert.equal(fresh.status, "picked_up");
  const conflicts = await c.service.listSyncConflicts(c.manager.id, c.merchant.id);
  assert.equal(conflicts.length, 1);
  assert.equal(conflicts[0].action, "advance_status");
  assert.equal(conflicts[0].expectedStatus, "assigned");
  assert.equal(conflicts[0].serverStatus, "picked_up");
  assert.equal(conflicts[0].attemptedStatus, "in_transit");
  assert.equal(conflicts[0].driverId, c.driver.id);
  assert.equal(conflicts[0].status, "open");
  // Replaying the same queued action does not flood the queue.
  await assert.rejects(attempt(), (error: any) => error.code === "SYNC_CONFLICT");
  assert.equal(
    (await c.service.listSyncConflicts(c.manager.id, c.merchant.id)).length,
    1,
  );
  const audit = await c.service.listAuditLog(c.manager.id, c.merchant.id);
  assert.ok(audit.some((e: any) => e.action === "sync_conflict_recorded"));
});

test("invalid transition by assigned driver surfaces; manager/other driver do not", async () => {
  const c = await setup();
  const order = await c.service.createOrder(c.manager.id, c.merchant.id, orderInput());
  await c.service.assignOrder(c.manager.id, c.merchant.id, order.id, c.driver.id);
  // Assigned driver replays an in_transit action from "assigned".
  await assert.rejects(
    c.service.advanceOrderStatus(c.driver.userId, c.merchant.id, order.id, "in_transit"),
    (error: any) =>
      /Invalid order transition/.test(error.message) &&
      Boolean(error.details?.conflictId),
  );
  assert.equal(
    (await c.service.listSyncConflicts(c.manager.id, c.merchant.id)).length,
    1,
  );
  // Manager mistake is a plain validation error, no conflict row.
  await assert.rejects(
    c.service.advanceOrderStatus(c.manager.id, c.merchant.id, order.id, "in_transit"),
    /Invalid order transition/,
  );
  // A different driver probing the order creates no conflict either.
  const other = await c.service.createDriver(c.manager.id, c.merchant.id, {
    name: "Other",
    email: "other@example.com",
    phone: "0500000002",
  });
  await assert.rejects(
    c.service.advanceOrderStatus(other.userId, c.merchant.id, order.id, "in_transit"),
  );
  assert.equal(
    (await c.service.listSyncConflicts(c.manager.id, c.merchant.id)).length,
    1,
  );
});

test("stale offline delivery: conflict, no COD collected; re-delivery conflicts too", async () => {
  const c = await setup();
  const order = await c.service.createOrder(c.manager.id, c.merchant.id, orderInput());
  await toInTransit(c, order);
  await assert.rejects(
    c.service.deliverOrder(c.driver.userId, c.merchant.id, order.id, {
      proof: { type: "confirmation_code", code: "123456" },
      collectedMinor: 10000,
      expectedStatus: "picked_up",
      clientActionId: "offline-deliver-1",
    } as any),
    (error: any) => error.code === "SYNC_CONFLICT",
  );
  const summary = await c.service.driverCodSummary(
    c.manager.id,
    c.merchant.id,
    c.driver.id,
  );
  assert.equal(summary.totalCollectedMinor, 0);
  let conflicts = await c.service.listSyncConflicts(c.manager.id, c.merchant.id);
  assert.equal(conflicts.length, 1);
  assert.equal(conflicts[0].action, "deliver_order");

  // Correct delivery, then an offline replay of the same delivery.
  await c.service.deliverOrder(c.driver.userId, c.merchant.id, order.id, {
    proof: { type: "confirmation_code", code: "123456" },
    collectedMinor: 10000,
  } as any);
  await assert.rejects(
    c.service.deliverOrder(c.driver.userId, c.merchant.id, order.id, {
      proof: { type: "confirmation_code", code: "123456" },
      collectedMinor: 10000,
      clientActionId: "offline-deliver-2",
    } as any),
    /Invalid order transition/,
  );
  conflicts = await c.service.listSyncConflicts(c.manager.id, c.merchant.id);
  assert.equal(conflicts.length, 2);
  const after = await c.service.driverCodSummary(
    c.manager.id,
    c.merchant.id,
    c.driver.id,
  );
  assert.equal(after.totalCollectedMinor, 10000);
});

test("conflict resolution: accept_server / retry_action / dismiss, audited, guarded", async () => {
  const c = await setup();
  const mk = async (clientActionId: string) =>
    c.service.recordSyncConflict(c.driver.userId, c.merchant.id, {
      action: "offline_action",
      clientActionId,
      detail: `queued action ${clientActionId} conflicted`,
    } as any);
  const a = await mk("act-a");
  const b = await mk("act-b");
  const d = await mk("act-d");
  // Explicit report dedupes on clientActionId.
  const again = await mk("act-a");
  assert.equal(again.id, a.id);
  assert.equal(
    (await c.service.listSyncConflicts(c.manager.id, c.merchant.id, { status: "open" })).length,
    3,
  );
  // Staff cannot see or resolve the queue.
  await assert.rejects(c.service.listSyncConflicts(c.staff.id, c.merchant.id));
  await assert.rejects(
    c.service.resolveSyncConflict(c.staff.id, c.merchant.id, a.id, {
      resolution: "accept_server",
    } as any),
  );
  const resolvedA = await c.service.resolveSyncConflict(
    c.manager.id,
    c.merchant.id,
    a.id,
    { resolution: "accept_server", note: "cash handed over manually" } as any,
  );
  assert.equal(resolvedA.status, "resolved");
  assert.equal(resolvedA.resolution, "accept_server");
  assert.equal(resolvedA.resolvedBy, c.manager.id);
  await assert.rejects(
    c.service.resolveSyncConflict(c.manager.id, c.merchant.id, a.id, {
      resolution: "accept_server",
    } as any),
    /already resolved/,
  );
  const resolvedB = await c.service.resolveSyncConflict(
    c.manager.id,
    c.merchant.id,
    b.id,
    { resolution: "retry_action" } as any,
  );
  assert.equal(resolvedB.resolution, "retry_action");
  await assert.rejects(
    c.service.resolveSyncConflict(c.manager.id, c.merchant.id, d.id, {
      resolution: "dismiss",
    } as any),
    /requires a note/,
  );
  await c.service.resolveSyncConflict(c.manager.id, c.merchant.id, d.id, {
    resolution: "dismiss",
    note: "duplicate of act-a",
  } as any);
  assert.equal(
    (await c.service.listSyncConflicts(c.manager.id, c.merchant.id, { status: "open" })).length,
    0,
  );
  const audit = await c.service.listAuditLog(c.manager.id, c.merchant.id);
  assert.equal(
    audit.filter((e: any) => e.action === "sync_conflict_resolved").length,
    3,
  );
  // Cross-merchant isolation.
  const otherMerchant = await c.service.createMerchant(c.admin.id, { name: "Other" });
  const otherManager = await c.service.createUser(c.admin.id, otherMerchant.id, {
    name: "OM",
    email: "om@example.com",
    role: "merchant_manager",
  });
  await assert.rejects(
    c.service.resolveSyncConflict(otherManager.id, otherMerchant.id, a.id, {
      resolution: "accept_server",
    } as any),
    /different merchant/,
  );
});

test("sqlite sync conflicts persist and resolve", async () => {
  const repo = new SqliteRepository(":memory:");
  const c = await setup(repo);
  const order = await c.service.createOrder(c.manager.id, c.merchant.id, orderInput());
  await c.service.assignOrder(c.manager.id, c.merchant.id, order.id, c.driver.id);
  await assert.rejects(
    c.service.advanceOrderStatus(c.driver.userId, c.merchant.id, order.id, "failed", null, {
      expectedStatus: "in_transit",
      clientActionId: "sqlite-act",
    } as any),
    (error: any) => error.code === "SYNC_CONFLICT",
  );
  const conflicts = await c.service.listSyncConflicts(c.manager.id, c.merchant.id);
  assert.equal(conflicts.length, 1);
  const resolved = await c.service.resolveSyncConflict(
    c.manager.id,
    c.merchant.id,
    conflicts[0].id,
    { resolution: "accept_server" } as any,
  );
  assert.equal(resolved.status, "resolved");
});

// ---- patterns 11/9: money source keys + verification -----------------

test("every money movement carries a source key; ledger verifies healthy", async () => {
  const c = await setup();
  await c.service.updatePricingPolicy(c.manager.id, c.merchant.id, {
    enabled: true,
    currency: "SAR",
    deliveryFee: { baseFeeMinor: 2000, zoneFeeOverrides: {}, perStartedKgMinor: 0, freeAboveCodMinor: null },
    driverPay: { perDeliveryMinor: 1200, zonePayOverrides: {}, codCommissionBps: 0, failedAttemptMinor: 400, returnMinor: 600 },
  } as any);
  // Partial delivery: COD collection + driver earning + customer debt.
  const { order, cod } = await deliveredOrder(c, {}, {
    collectedMinor: 6000,
    allowPartial: true,
  });
  assert.equal(cod.sourceKey, `cod_collection:${cod.id}`);
  const debtCollection = await c.service.recordDebtCollection(
    c.manager.id,
    c.merchant.id,
    order.id,
    { amountMinor: 1500, collectedBy: "driver", driverId: c.driver.id } as any,
  );
  assert.equal(debtCollection.sourceKey, `debt_collection:${debtCollection.id}`);
  const writeOff = await c.service.writeOffCustomerDebt(
    c.manager.id,
    c.merchant.id,
    order.id,
    { amountMinor: 500, reason: "goodwill" } as any,
  );
  assert.equal(writeOff.sourceKey, `debt_write_off:${writeOff.id}`);
  const handover = await c.service.recordCodHandover(
    c.manager.id,
    c.merchant.id,
    c.driver.id,
    { amountMinor: 7000 } as any,
  );
  assert.equal(handover.sourceKey, `cod_handover:${handover.id}`);
  const adjustment = await c.service.recordCashAdjustment(
    c.manager.id,
    c.merchant.id,
    c.driver.id,
    { kind: "discrepancy_shortage", amountMinor: 500, reason: "short at count" } as any,
  );
  assert.equal(adjustment.sourceKey, `cash_adjustment:${adjustment.id}`);
  const earnings = await c.repo.listDriverEarningsByMerchant(c.merchant.id);
  assert.equal(earnings.length, 1);
  assert.equal(earnings[0].sourceKey, `driver_earning:${earnings[0].id}`);

  const verification = await c.service.verifyMoneyLedger(
    c.manager.id,
    c.merchant.id,
  );
  assert.equal(verification.healthy, true);
  assert.deepEqual(verification.discrepancies, []);
  assert.deepEqual(verification.duplicateSourceKeys, []);
  assert.ok(verification.auditChecks.every((check: any) => check.ok));
  assert.equal(verification.legacyDerivedSourceKeys, 0);
  // 6000 + 1500 - 7000 - 500 = 0 outstanding.
  assert.equal(verification.drivers[0].derivedOutstandingMinor, 0);
  assert.equal(verification.drivers[0].reportedOutstandingMinor, 0);
});

test("duplicate source key rejected across paths and types (memory + sqlite)", async () => {
  for (const repo of [new InMemoryRepository(), new SqliteRepository(":memory:")]) {
    const c = await setup(repo);
    await deliveredOrder(c);
    await c.service.recordCodHandover(c.manager.id, c.merchant.id, c.driver.id, {
      amountMinor: 4000,
      sourceKey: "handover-receipt-1",
    } as any);
    // Same key, same path (retry).
    await assert.rejects(
      c.service.recordCodHandover(c.manager.id, c.merchant.id, c.driver.id, {
        amountMinor: 4000,
        sourceKey: "handover-receipt-1",
      } as any),
      (error: any) => error.code === "DUPLICATE_SOURCE_KEY",
    );
    // Same key, different movement type (cross-path duplicate).
    await assert.rejects(
      c.service.recordCashAdjustment(c.manager.id, c.merchant.id, c.driver.id, {
        kind: "correction",
        amountMinor: 100,
        reason: "retry via adjustment",
        sourceKey: "handover-receipt-1",
      } as any),
      (error: any) => error.code === "DUPLICATE_SOURCE_KEY",
    );
    // Repository level: re-inserting the same movement id/key fails.
    const collections = await repo.listCodCollectionsByMerchant(c.merchant.id);
    await assert.rejects(
      repo.insertCodCollection({ ...collections[0], id: "copy-id" }),
      (error: any) => error.code === "DUPLICATE_SOURCE_KEY",
    );
    // Same key under a different merchant is fine.
    const other = await c.service.createMerchant(c.admin.id, { name: "Other" });
    const otherManager = await c.service.createUser(c.admin.id, other.id, {
      name: "OM",
      email: `om-${repo.constructor.name}@example.com`,
      role: "merchant_manager",
    });
    const otherDriver = await c.service.createDriver(otherManager.id, other.id, {
      name: "OD",
      email: `od-${repo.constructor.name}@example.com`,
      phone: "0500000003",
    });
    await repo.insertCodHandover({
      id: "other-handover",
      merchantId: other.id,
      driverId: otherDriver.id,
      amountMinor: 100,
      recordedBy: otherManager.id,
      note: null,
      at: "2026-12-14T09:00:00.000Z",
      sourceKey: "handover-receipt-1",
    } as any);
  }
});

test("legacy movements without stored key: derived key, uniqueness, verification", async () => {
  const repo = new SqliteRepository(":memory:");
  const c = await setup(repo);
  // Pre-Wave-8 row: no sourceKey in the payload.
  await repo.insertCodCollection({
    id: "legacy-collection",
    merchantId: c.merchant.id,
    orderId: "legacy-order",
    driverId: c.driver.id,
    expectedMinor: 5000,
    collectedMinor: 5000,
    outstandingMinor: 0,
    partial: false,
    at: "2026-12-01T00:00:00.000Z",
  } as any);
  // A new movement claiming the derived legacy key is rejected.
  await assert.rejects(
    c.service.recordCodHandover(c.manager.id, c.merchant.id, c.driver.id, {
      amountMinor: 1000,
      sourceKey: "cod_collection:legacy-collection",
    } as any),
    (error: any) => error.code === "DUPLICATE_SOURCE_KEY",
  );
  const verification = await c.service.verifyMoneyLedger(
    c.manager.id,
    c.merchant.id,
  );
  assert.equal(verification.legacyDerivedSourceKeys, 1);
  assert.equal(verification.drivers[0].derivedOutstandingMinor, 5000);
  assert.equal(verification.drivers[0].reportedOutstandingMinor, 5000);
  assert.deepEqual(verification.discrepancies, []);
});

test("tamper detection: duplicated row and altered amount are surfaced", async () => {
  const repo = new InMemoryRepository();
  const c = await setup(repo);
  const { cod } = await deliveredOrder(c);
  await c.service.recordCodHandover(c.manager.id, c.merchant.id, c.driver.id, {
    amountMinor: 4000,
  } as any);
  let verification = await c.service.verifyMoneyLedger(c.manager.id, c.merchant.id);
  assert.equal(verification.healthy, true);
  assert.equal(verification.drivers[0].reportedOutstandingMinor, 6000);

  // Tamper 1: a duplicated collection row bypassing the repository
  // guard (direct store write). Derived (per source key) stays
  // 6000, reported (raw sums) jumps to 16000.
  repo.codCollections.push({ ...cod, id: "tampered-copy" });
  verification = await c.service.verifyMoneyLedger(c.manager.id, c.merchant.id);
  assert.equal(verification.healthy, false);
  assert.equal(verification.duplicateSourceKeys.length, 1);
  assert.equal(verification.duplicateSourceKeys[0].sourceKey, cod.sourceKey);
  assert.equal(verification.duplicateSourceKeys[0].count, 2);
  assert.equal(verification.discrepancies.length, 1);
  assert.equal(verification.discrepancies[0].derivedOutstandingMinor, 6000);
  assert.equal(verification.discrepancies[0].reportedOutstandingMinor, 16000);
  assert.equal(verification.discrepancies[0].differenceMinor, -10000);
  repo.codCollections.pop();

  // Tamper 2: alter a stored amount; audit totals no longer match.
  repo.codHandovers[0].amountMinor = 4500;
  verification = await c.service.verifyMoneyLedger(c.manager.id, c.merchant.id);
  const handoverCheck = verification.auditChecks.find(
    (check: any) => check.type === "cod_handover",
  );
  assert.equal(handoverCheck.ok, false);
  assert.equal(handoverCheck.differenceMinor, 500);
});
