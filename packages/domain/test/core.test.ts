import assert from "node:assert/strict";
import { test } from "node:test";
import { InMemoryRepository } from "../src/repository.ts";
import { LogisticsService } from "../src/services.ts";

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
  const merchantA = await service.createMerchant(admin.id, { name: "A" });
  const merchantB = await service.createMerchant(admin.id, { name: "B" });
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
    service,
    admin,
    merchantA,
    merchantB,
    managerA,
    staffA,
    driverA,
    managerB,
    driverB,
  };
}

const orderInput = {
  customerName: "Customer",
  customerPhone: "0555555555",
  pickupAddress: "Store, Riyadh",
  dropoffAddress: "Home, Riyadh",
  items: [{ description: "Box", quantity: 2 }],
  codAmountMinor: 15000,
};

test("happy path: create -> assign -> pickup -> in_transit -> delivered, with events", async () => {
  const { service, merchantA, managerA, staffA, driverA } = await setup();
  const order = await service.createOrder(staffA.id, merchantA.id, orderInput);
  assert.equal(order.status, "new");
  assert.equal(order.merchantId, merchantA.id);

  const assigned = await service.assignOrder(
    managerA.id,
    merchantA.id,
    order.id,
    driverA.id,
  );
  assert.equal(assigned.status, "assigned");
  assert.equal(assigned.driverId, driverA.id);

  for (const to of ["picked_up", "in_transit"] as const) {
    const updated = await service.advanceOrderStatus(
      driverA.userId,
      merchantA.id,
      order.id,
      to,
    );
    assert.equal(updated.status, to);
  }
  // Delivery requires proof of delivery (phase 2):
  const { order: delivered } = await service.deliverOrder(
    driverA.userId,
    merchantA.id,
    order.id,
    { proof: { type: "confirmation_code", code: "123456" } },
  );
  assert.equal(delivered.status, "delivered");

  const events = await service.listOrderEvents(
    managerA.id,
    merchantA.id,
    order.id,
  );
  assert.deepEqual(
    events.map((event) => event.toStatus),
    ["new", "assigned", "picked_up", "in_transit", "delivered"],
  );
  assert.equal(events[0].fromStatus, null);
  assert.equal(events[4].actorId, driverA.userId);
});

test("cross-tenant: cannot assign a driver from another merchant", async () => {
  const { service, merchantA, managerA, driverB } = await setup();
  const order = await service.createOrder(managerA.id, merchantA.id, orderInput);
  await assert.rejects(
    service.assignOrder(managerA.id, merchantA.id, order.id, driverB.id),
    /different merchant/,
  );
});

test("cross-tenant: cannot read or advance another merchant's order", async () => {
  const { service, merchantA, merchantB, managerA, managerB, driverB } =
    await setup();
  const order = await service.createOrder(managerA.id, merchantA.id, orderInput);
  // Actor from merchant B naming merchant A:
  await assert.rejects(
    service.getOrder(managerB.id, merchantA.id, order.id),
    /does not belong/,
  );
  // Merchant B actor naming own merchant but A's order id:
  await assert.rejects(
    service.getOrder(managerB.id, merchantB.id, order.id),
    /different merchant/,
  );
  await assert.rejects(
    service.advanceOrderStatus(driverB.userId, merchantB.id, order.id, "cancelled"),
    /different merchant/,
  );
  // Lists stay scoped:
  assert.equal((await service.listOrders(managerB.id, merchantB.id)).length, 0);
  assert.equal((await service.listDrivers(managerB.id, merchantB.id)).length, 1);
});

test("cross-tenant: staff of one merchant cannot create orders in another", async () => {
  const { service, merchantB, staffA } = await setup();
  await assert.rejects(
    service.createOrder(staffA.id, merchantB.id, orderInput),
    /does not belong/,
  );
});

test("invalid transitions are rejected and record no event", async () => {
  const { service, merchantA, managerA, driverA } = await setup();
  const order = await service.createOrder(managerA.id, merchantA.id, orderInput);
  // new -> delivered skips the lifecycle (also wrong actor, transition checked):
  await assert.rejects(
    service.advanceOrderStatus(driverA.userId, merchantA.id, order.id, "delivered"),
    /Invalid order transition/,
  );
  await service.assignOrder(managerA.id, merchantA.id, order.id, driverA.id);
  // assigned -> delivered skips pickup/transit:
  await assert.rejects(
    service.advanceOrderStatus(driverA.userId, merchantA.id, order.id, "delivered"),
    /Invalid order transition/,
  );
  // Direct assignment via advance is refused:
  await assert.rejects(
    service.advanceOrderStatus(managerA.id, merchantA.id, order.id, "assigned"),
    /assignOrder/,
  );
  const events = await service.listOrderEvents(
    managerA.id,
    merchantA.id,
    order.id,
  );
  assert.deepEqual(
    events.map((event) => event.toStatus),
    ["new", "assigned"],
  );
});

test("role checks: who may create and assign orders", async () => {
  const { service, admin, merchantA, managerA, staffA, driverA } =
    await setup();
  // Staff and manager may create:
  const byStaff = await service.createOrder(staffA.id, merchantA.id, orderInput);
  await service.createOrder(managerA.id, merchantA.id, orderInput);
  // Driver may not create:
  await assert.rejects(
    service.createOrder(driverA.userId, merchantA.id, orderInput),
    /cannot create orders/,
  );
  // Platform admin may not operate inside a merchant:
  await assert.rejects(
    service.createOrder(admin.id, merchantA.id, orderInput),
    /does not belong/,
  );
  // Only the manager may assign; staff and driver may not:
  await assert.rejects(
    service.assignOrder(staffA.id, merchantA.id, byStaff.id, driverA.id),
    /Only a merchant manager can assign/,
  );
  await assert.rejects(
    service.assignOrder(driverA.userId, merchantA.id, byStaff.id, driverA.id),
    /Only a merchant manager can assign/,
  );
  const assigned = await service.assignOrder(
    managerA.id,
    merchantA.id,
    byStaff.id,
    driverA.id,
  );
  assert.equal(assigned.status, "assigned");
});

test("role checks: only assigned driver advances delivery; only manager cancels", async () => {
  const { service, merchantA, managerA, staffA, driverA } = await setup();
  const otherDriver = await service.createDriver(managerA.id, merchantA.id, {
    name: "Driver A2",
    email: "driver-a2@example.com",
    phone: "0500000003",
  });
  const order = await service.createOrder(managerA.id, merchantA.id, orderInput);
  await service.assignOrder(managerA.id, merchantA.id, order.id, driverA.id);
  // Another driver of the same merchant cannot advance it:
  await assert.rejects(
    service.advanceOrderStatus(otherDriver.userId, merchantA.id, order.id, "picked_up"),
    /Only the assigned driver/,
  );
  // Manager/staff cannot fake delivery progress:
  await assert.rejects(
    service.advanceOrderStatus(managerA.id, merchantA.id, order.id, "picked_up"),
    /Only the assigned driver/,
  );
  // Staff cannot cancel; manager can:
  await assert.rejects(
    service.advanceOrderStatus(staffA.id, merchantA.id, order.id, "cancelled"),
    /Only a merchant manager can cancel/,
  );
  const cancelled = await service.advanceOrderStatus(
    managerA.id,
    merchantA.id,
    order.id,
    "cancelled",
  );
  assert.equal(cancelled.status, "cancelled");
});

test("driver sees only own assigned orders", async () => {
  const { service, merchantA, managerA, driverA } = await setup();
  const mine = await service.createOrder(managerA.id, merchantA.id, orderInput);
  const unassigned = await service.createOrder(
    managerA.id,
    merchantA.id,
    orderInput,
  );
  await service.assignOrder(managerA.id, merchantA.id, mine.id, driverA.id);
  const visible = await service.listOrders(driverA.userId, merchantA.id);
  assert.deepEqual(
    visible.map((order) => order.id),
    [mine.id],
  );
  await assert.rejects(
    service.getOrder(driverA.userId, merchantA.id, unassigned.id),
    /only access own/,
  );
});

test("unassign returns order to new and clears driver", async () => {
  const { service, merchantA, managerA, driverA } = await setup();
  const order = await service.createOrder(managerA.id, merchantA.id, orderInput);
  await service.assignOrder(managerA.id, merchantA.id, order.id, driverA.id);
  const unassigned = await service.unassignOrder(
    managerA.id,
    merchantA.id,
    order.id,
  );
  assert.equal(unassigned.status, "new");
  assert.equal(unassigned.driverId, null);
});

test("validation: bad COD amount and empty items are rejected", async () => {
  const { service, merchantA, managerA } = await setup();
  await assert.rejects(
    service.createOrder(managerA.id, merchantA.id, {
      ...orderInput,
      codAmountMinor: 10.5,
    }),
    /non-negative integer/,
  );
  await assert.rejects(
    service.createOrder(managerA.id, merchantA.id, { ...orderInput, items: [] }),
    /at least one item/,
  );
});

test("bootstrap: second platform admin is refused; non-admin cannot create merchants", async () => {
  const { service, managerA } = await setup();
  await assert.rejects(
    service.bootstrapPlatformAdmin({ name: "X", email: "x@example.com" }),
    /already exists/,
  );
  await assert.rejects(
    service.createMerchant(managerA.id, { name: "Nope" }),
    /Only a platform admin/,
  );
});
