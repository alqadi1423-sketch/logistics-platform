import assert from "node:assert/strict";
import { test } from "node:test";
import { InMemoryRepository } from "../src/repository.ts";
import { LIMITS, LogisticsService } from "../src/services.ts";

async function setup() {
  let seq = 0;
  const service = new LogisticsService(new InMemoryRepository(), {
    idGen: () => `id-${++seq}`,
    now: () => "2026-12-14T00:00:00.000Z",
    trackingTokenGen: () => `token-${++seq}`,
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
  return { service, admin, merchant, manager, driver };
}

const orderInput = {
  customerName: "Customer",
  customerPhone: "0555555555",
  pickupAddress: "Store, Riyadh",
  dropoffAddress: "Home, Riyadh",
  items: [{ description: "Box", quantity: 2 }],
  codAmountMinor: 15000,
};

async function inTransitOrder(ctx: any) {
  const order = await ctx.service.createOrder(
    ctx.manager.id,
    ctx.merchant.id,
    orderInput,
  );
  await ctx.service.assignOrder(
    ctx.manager.id,
    ctx.merchant.id,
    order.id,
    ctx.driver.id,
  );
  await ctx.service.advanceOrderStatus(
    ctx.driver.userId,
    ctx.merchant.id,
    order.id,
    "picked_up",
  );
  await ctx.service.advanceOrderStatus(
    ctx.driver.userId,
    ctx.merchant.id,
    order.id,
    "in_transit",
  );
  return order;
}

test("validation: roles, emails, phones, and string caps are enforced", async () => {
  const { service, admin, merchant, manager } = await setup();
  await assert.rejects(
    service.createUser(manager.id, merchant.id, {
      name: "X",
      email: "x@example.com",
      role: "superuser" as any,
    }),
    /Unknown role/,
  );
  await assert.rejects(
    service.createUser(manager.id, merchant.id, {
      name: "X",
      email: "not-an-email",
      role: "merchant_staff",
    }),
    /valid email/,
  );
  await assert.rejects(
    service.createDriver(manager.id, merchant.id, {
      name: "X",
      email: "x2@example.com",
      phone: "call-me-maybe",
    }),
    /valid phone/,
  );
  await assert.rejects(
    service.createMerchant(admin.id, {
      name: "m".repeat(LIMITS.merchantName + 1),
    }),
    /at most/,
  );
  await assert.rejects(
    service.createOrder(manager.id, merchant.id, {
      ...orderInput,
      customerName: "c".repeat(LIMITS.name + 1),
    }),
    /at most/,
  );
  await assert.rejects(
    service.createOrder(manager.id, merchant.id, {
      ...orderInput,
      dropoffAddress: "a".repeat(LIMITS.address + 1),
    }),
    /at most/,
  );
  await assert.rejects(
    service.createOrder(manager.id, merchant.id, {
      ...orderInput,
      customerName: "bad\u0001name",
    }),
    /control characters/,
  );
});

test("validation: numeric bounds on orders and money", async () => {
  const { service, merchant, manager } = await setup();
  for (const bad of [
    { codAmountMinor: LIMITS.codAmountMinor + 1 },
    { codAmountMinor: 1.5 },
    { weightGrams: LIMITS.weightGrams + 1 },
    { weightGrams: 0 },
    { items: [] },
    {
      items: Array.from({ length: LIMITS.itemsPerOrder + 1 }, () => ({
        description: "Box",
        quantity: 1,
      })),
    },
    { items: [{ description: "Box", quantity: LIMITS.itemQuantity + 1 }] },
    { items: [{ description: "x".repeat(LIMITS.itemDescription + 1), quantity: 1 }] },
    { items: [null as any] },
  ]) {
    await assert.rejects(
      service.createOrder(manager.id, merchant.id, { ...orderInput, ...bad }),
      /must|at most|at least|object/,
    );
  }
});

test("validation: malformed status, proof, note, and date are rejected, not crashes", async () => {
  const ctx = await setup();
  const { service, merchant, manager, driver } = ctx;
  const order = await inTransitOrder(ctx);
  await assert.rejects(
    service.advanceOrderStatus(driver.userId, merchant.id, order.id, "teleported" as any),
    /Unknown order status/,
  );
  await assert.rejects(
    service.advanceOrderStatus(
      driver.userId,
      merchant.id,
      order.id,
      "failed",
      42 as any,
    ),
    /note must be a string/,
  );
  await assert.rejects(
    service.deliverOrder(driver.userId, merchant.id, order.id, {
      proof: undefined as any,
    }),
    /proof is required/,
  );
  await assert.rejects(
    service.deliverOrder(driver.userId, merchant.id, order.id, {
      proof: { type: "photo", photoRef: "p".repeat(LIMITS.photoRef + 1) },
    }),
    /at most/,
  );
  await assert.rejects(
    service.dailyReport(manager.id, merchant.id, "2026-02-30"),
    /real YYYY-MM-DD/,
  );
  await assert.rejects(
    service.dispatchNotifications(async () => {}, { limit: 10_000 }),
    /limit must be/,
  );
});

test("concurrency: parallel bootstrap creates exactly one admin", async () => {
  const service = new LogisticsService(new InMemoryRepository());
  const results = await Promise.allSettled([
    service.bootstrapPlatformAdmin({ name: "A", email: "a@example.com" }),
    service.bootstrapPlatformAdmin({ name: "B", email: "b@example.com" }),
    service.bootstrapPlatformAdmin({ name: "C", email: "c@example.com" }),
  ]);
  assert.equal(results.filter((r) => r.status === "fulfilled").length, 1);
  assert.equal(results.filter((r) => r.status === "rejected").length, 2);
});

test("concurrency: parallel delivery and handovers cannot double-spend cash", async () => {
  const ctx = await setup();
  const { service, merchant, manager, driver } = ctx;
  const order = await inTransitOrder(ctx);
  const deliveries = await Promise.allSettled([
    service.deliverOrder(driver.userId, merchant.id, order.id, {
      proof: { type: "confirmation_code", code: "123456" },
    }),
    service.deliverOrder(driver.userId, merchant.id, order.id, {
      proof: { type: "confirmation_code", code: "123456" },
    }),
  ]);
  assert.equal(deliveries.filter((r) => r.status === "fulfilled").length, 1);

  // Collected 15000; two parallel handovers of 10000 each: only one fits.
  const handovers = await Promise.allSettled([
    service.recordCodHandover(manager.id, merchant.id, driver.id, {
      amountMinor: 10000,
    }),
    service.recordCodHandover(manager.id, merchant.id, driver.id, {
      amountMinor: 10000,
    }),
  ]);
  assert.equal(handovers.filter((r) => r.status === "fulfilled").length, 1);
  const summary = await service.driverCodSummary(
    manager.id,
    merchant.id,
    driver.id,
  );
  assert.equal(summary.outstandingMinor, 5000);
});
