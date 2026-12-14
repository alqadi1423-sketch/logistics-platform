import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import { InMemoryRepository } from "../src/repository.ts";
import { LogisticsService } from "../src/services.ts";

/**
 * Wave 1 part B domain rules: G-08 confirmation-code hashing,
 * attempt lockout, reset and tracking rotation; G-09 stored-proof
 * photo pattern; G-13 location deletion; G-15 least privilege.
 */

const VALID_PHOTO_REF = `proofs/${"a".repeat(64)}.jpg`;

async function setup(codeGen: () => string = () => "123456") {
  let seq = 0;
  const repo = new InMemoryRepository();
  const service = new LogisticsService(repo, {
    idGen: () => `id-${++seq}`,
    now: () => "2026-12-14T00:00:00.000Z",
    trackingTokenGen: () => `token-${++seq}-unguessable`,
    confirmationCodeGen: codeGen,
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
  const driver2 = await service.createDriver(manager.id, merchant.id, {
    name: "Driver2",
    email: "driver2@example.com",
    phone: "0500000002",
  });
  return { repo, service, merchant, manager, staff, driver, driver2 };
}

const orderInput = {
  customerName: "Customer",
  customerPhone: "0511111111",
  pickupAddress: "Warehouse",
  dropoffAddress: "Home",
  items: [{ description: "Box", quantity: 1 }],
  codAmountMinor: 10000,
};

async function orderInTransit(ctx: Awaited<ReturnType<typeof setup>>) {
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

test("G-08 confirmation code: salted scrypt hash, unique per order", async () => {
  const ctx = await setup();
  const a = await ctx.service.createOrder(ctx.manager.id, ctx.merchant.id, orderInput);
  const b = await ctx.service.createOrder(ctx.manager.id, ctx.merchant.id, orderInput);
  // Same code ("123456"), different salt => different stored hash.
  assert.match(a.confirmationCodeHash, /^scrypt\$8192\$8\$1\$/);
  assert.notEqual(a.confirmationCodeHash, b.confirmationCodeHash);
  assert.notEqual(
    a.confirmationCodeHash,
    createHash("sha256").update("123456").digest("hex"),
  );
  assert.equal(a.confirmationCodeAttempts, 0);
  assert.equal(a.confirmationCodeLockedAt, null);
});

test("G-08 lockout: 5 wrong codes lock code proof; photo still delivers", async () => {
  const ctx = await setup();
  const order = await orderInTransit(ctx);
  for (let attempt = 1; attempt <= 4; attempt += 1) {
    await assert.rejects(
      ctx.service.deliverOrder(ctx.driver.userId, ctx.merchant.id, order.id, {
        proof: { type: "confirmation_code", code: "000000" },
      }),
      /does not match/,
    );
  }
  const afterFour = await ctx.service.getOrder(
    ctx.manager.id,
    ctx.merchant.id,
    order.id,
  );
  assert.equal(afterFour.confirmationCodeAttempts, 4);
  assert.equal(afterFour.confirmationCodeLockedAt, null);
  assert.equal(afterFour.status, "in_transit");

  // Fifth failure locks.
  await assert.rejects(
    ctx.service.deliverOrder(ctx.driver.userId, ctx.merchant.id, order.id, {
      proof: { type: "confirmation_code", code: "000000" },
    }),
    /locked/,
  );
  // Even the correct code is refused while locked.
  await assert.rejects(
    ctx.service.deliverOrder(ctx.driver.userId, ctx.merchant.id, order.id, {
      proof: { type: "confirmation_code", code: "123456" },
    }),
    /locked/,
  );
  const locked = await ctx.service.getOrder(
    ctx.manager.id,
    ctx.merchant.id,
    order.id,
  );
  assert.equal(locked.confirmationCodeAttempts, 5);
  assert.ok(locked.confirmationCodeLockedAt);

  // Photo proof remains allowed.
  const delivered = await ctx.service.deliverOrder(
    ctx.driver.userId,
    ctx.merchant.id,
    order.id,
    { proof: { type: "photo", photoRef: VALID_PHOTO_REF } },
  );
  assert.equal(delivered.order.status, "delivered");
});

test("G-08 manager reset: fresh code, old code dead, lock cleared", async () => {
  const codes = ["111111", "222222"];
  const ctx = await setup(() => codes.shift() ?? "333333");
  const order = await orderInTransit(ctx);
  for (let i = 0; i < 5; i += 1) {
    await assert.rejects(
      ctx.service.deliverOrder(ctx.driver.userId, ctx.merchant.id, order.id, {
        proof: { type: "confirmation_code", code: "999999" },
      }),
    );
  }
  // Staff/driver cannot reset; manager can.
  await assert.rejects(
    ctx.service.resetOrderConfirmationCode(ctx.staff.id, ctx.merchant.id, order.id),
    /Only a merchant manager/,
  );
  const reset = await ctx.service.resetOrderConfirmationCode(
    ctx.manager.id,
    ctx.merchant.id,
    order.id,
  );
  assert.equal(reset.confirmationCodeAttempts, 0);
  assert.equal(reset.confirmationCodeLockedAt, null);
  // Customer notification carries the new code (stored payload).
  const stored = await ctx.repo.listNotificationsByMerchant(ctx.merchant.id);
  const latest = stored[stored.length - 1];
  assert.equal(latest.payload.confirmationCode, "222222");
  // Stale secrets were scrubbed from older pending notifications;
  // only the reset notification carries a code.
  const carrying = stored.filter(
    (n) => n.status === "pending" && n.payload.confirmationCode,
  );
  assert.equal(carrying.length, 1);
  // Old code no longer works; new code delivers.
  await assert.rejects(
    ctx.service.deliverOrder(ctx.driver.userId, ctx.merchant.id, order.id, {
      proof: { type: "confirmation_code", code: "111111" },
    }),
    /does not match/,
  );
  const delivered = await ctx.service.deliverOrder(
    ctx.driver.userId,
    ctx.merchant.id,
    order.id,
    { proof: { type: "confirmation_code", code: "222222" } },
  );
  assert.equal(delivered.order.status, "delivered");
  // Terminal orders cannot be reset.
  await assert.rejects(
    ctx.service.resetOrderConfirmationCode(ctx.manager.id, ctx.merchant.id, order.id),
    /cannot be reset/,
  );
});

test("G-08 legacy unsalted hash verifies once, then upgrades to scrypt", async () => {
  const ctx = await setup();
  const order = await orderInTransit(ctx);
  // Simulate a pre-Wave-1 order: bare SHA-256 hex of the code.
  const stored = await ctx.repo.getOrder(order.id);
  assert.ok(stored);
  stored.confirmationCodeHash = createHash("sha256")
    .update("123456")
    .digest("hex");
  delete stored.confirmationCodeAttempts;
  delete stored.confirmationCodeLockedAt;
  await ctx.repo.updateOrder(stored);

  // Wrong code still counts toward lockout on legacy orders.
  await assert.rejects(
    ctx.service.deliverOrder(ctx.driver.userId, ctx.merchant.id, order.id, {
      proof: { type: "confirmation_code", code: "000000" },
    }),
    /does not match/,
  );
  const delivered = await ctx.service.deliverOrder(
    ctx.driver.userId,
    ctx.merchant.id,
    order.id,
    { proof: { type: "confirmation_code", code: "123456" } },
  );
  assert.equal(delivered.order.status, "delivered");
  assert.match(delivered.order.confirmationCodeHash, /^scrypt\$/);
});

test("G-08 tracking rotation: old token 404s, new token resolves", async () => {
  const ctx = await setup();
  const order = await orderInTransit(ctx);
  const oldToken = order.trackingToken;
  assert.equal(
    (await ctx.service.getPublicTracking(oldToken)).status,
    "in_transit",
  );
  await assert.rejects(
    ctx.service.rotateOrderTrackingToken(ctx.staff.id, ctx.merchant.id, order.id),
    /Only a merchant manager/,
  );
  const { trackingToken } = await ctx.service.rotateOrderTrackingToken(
    ctx.manager.id,
    ctx.merchant.id,
    order.id,
  );
  assert.notEqual(trackingToken, oldToken);
  await assert.rejects(
    ctx.service.getPublicTracking(oldToken),
    /not found/,
  );
  assert.equal(
    (await ctx.service.getPublicTracking(trackingToken)).status,
    "in_transit",
  );
  const audit = await ctx.service.listAuditLog(ctx.manager.id, ctx.merchant.id);
  assert.ok(audit.some((e) => e.action === "tracking_token_rotated"));
});

test("G-09 domain rejects bare/external photoRef, accepts stored pattern", async () => {
  const ctx = await setup();
  const order = await orderInTransit(ctx);
  for (const photoRef of [
    "x",
    "photo-1",
    "s3://proofs/order-1.jpg",
    "https://example.com/proof.jpg",
    `proofs/${"g".repeat(64)}.jpg`, // non-hex hash
    `proofs/${"a".repeat(63)}.jpg`, // short hash
    `proofs/${"a".repeat(64)}.gif`, // wrong extension
    `../proofs/${"a".repeat(64)}.jpg`,
  ]) {
    await assert.rejects(
      ctx.service.deliverOrder(ctx.driver.userId, ctx.merchant.id, order.id, {
        proof: { type: "photo", photoRef },
      }),
      /stored proof photo reference/,
      photoRef,
    );
  }
  const delivered = await ctx.service.deliverOrder(
    ctx.driver.userId,
    ctx.merchant.id,
    order.id,
    { proof: { type: "photo", photoRef: VALID_PHOTO_REF } },
  );
  assert.equal(delivered.proof.photoRef, VALID_PHOTO_REF);
});

test("G-13 disabling location sharing deletes the stored location", async () => {
  const ctx = await setup();
  await ctx.service.setDriverLocationSharing(
    ctx.driver.userId,
    ctx.merchant.id,
    true,
  );
  await ctx.service.recordDriverLocation(ctx.driver.userId, ctx.merchant.id, {
    lat: 24.7136,
    lng: 46.6753,
  });
  assert.ok(
    await ctx.service.getDriverLocation(
      ctx.manager.id,
      ctx.merchant.id,
      ctx.driver.id,
    ),
  );
  await ctx.service.setDriverLocationSharing(
    ctx.driver.userId,
    ctx.merchant.id,
    false,
  );
  // Manager view shows none, and the stored row is gone.
  assert.equal(
    await ctx.service.getDriverLocation(
      ctx.manager.id,
      ctx.merchant.id,
      ctx.driver.id,
    ),
    null,
  );
  assert.equal(await ctx.repo.getDriverLocation(ctx.driver.id), null);
  // Deactivating the driver also deletes the point and ends consent.
  await ctx.service.setDriverLocationSharing(ctx.driver.userId, ctx.merchant.id, true);
  await ctx.service.recordDriverLocation(ctx.driver.userId, ctx.merchant.id, {
    lat: 24.7,
    lng: 46.6,
  });
  await ctx.service.setDriverActive(ctx.manager.id, ctx.merchant.id, ctx.driver.id, false, "إجازة");
  assert.equal(await ctx.repo.getDriverLocation(ctx.driver.id), null);
  const [driverAfter] = await ctx.service.listDrivers(ctx.manager.id, ctx.merchant.id);
  assert.equal(driverAfter.locationSharing, false);
});

test("G-15 least privilege: users/drivers/outbox/handovers/cod-summary", async () => {
  const ctx = await setup();
  const order = await orderInTransit(ctx);
  await ctx.service.deliverOrder(ctx.driver.userId, ctx.merchant.id, order.id, {
    proof: { type: "confirmation_code", code: "123456" },
  });
  await ctx.service.recordCodHandover(
    ctx.manager.id,
    ctx.merchant.id,
    ctx.driver.id,
    { amountMinor: 5000 },
  );

  // User list: manager only.
  assert.ok((await ctx.service.listUsers(ctx.manager.id, ctx.merchant.id)).length >= 4);
  await assert.rejects(
    ctx.service.listUsers(ctx.staff.id, ctx.merchant.id),
    /Only a merchant manager/,
  );
  await assert.rejects(
    ctx.service.listUsers(ctx.driver.userId, ctx.merchant.id),
    /Only a merchant manager/,
  );
  // Driver roster: manager/staff, never a driver.
  assert.equal(
    (await ctx.service.listDrivers(ctx.staff.id, ctx.merchant.id)).length,
    2,
  );
  await assert.rejects(
    ctx.service.listDrivers(ctx.driver.userId, ctx.merchant.id),
    /Drivers cannot list/,
  );
  // Outbox: manager only, redacted even for the manager.
  const outbox = await ctx.service.listNotifications(
    ctx.manager.id,
    ctx.merchant.id,
  );
  const serialized = JSON.stringify(outbox);
  assert.ok(!serialized.includes(order.trackingToken));
  assert.ok(!serialized.includes('"123456"'));
  assert.ok(serialized.includes("[redacted]"));
  await assert.rejects(
    ctx.service.listNotifications(ctx.staff.id, ctx.merchant.id),
    /Only a merchant manager/,
  );
  await assert.rejects(
    ctx.service.listNotifications(ctx.driver.userId, ctx.merchant.id),
    /Only a merchant manager/,
  );
  // Handovers + COD summary: staff excluded, driver own only.
  await assert.rejects(
    ctx.service.listCodHandovers(ctx.staff.id, ctx.merchant.id),
    /Only a merchant manager/,
  );
  assert.equal(
    (await ctx.service.listCodHandovers(ctx.driver.userId, ctx.merchant.id))
      .length,
    1,
  );
  await assert.rejects(
    ctx.service.driverCodSummary(ctx.staff.id, ctx.merchant.id, ctx.driver.id),
    /Only a merchant manager or the driver/,
  );
  await assert.rejects(
    ctx.service.driverCodSummary(
      ctx.driver2.userId,
      ctx.merchant.id,
      ctx.driver.id,
    ),
    /own COD summary/,
  );
});
