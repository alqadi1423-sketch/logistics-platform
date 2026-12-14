import assert from "node:assert/strict";
import { test } from "node:test";
import { InMemoryRepository } from "../src/repository.ts";
import { SqliteRepository } from "../src/sqlite-repository.ts";
import {
  advanceRecurrence,
  LogisticsService,
  normalizeSearchText,
} from "../src/services.ts";

/** Wave 5: address book, recurring, shifts/vehicles, inbox, search,
 * saved filters, config round-trip, data quality. */

async function setup(repo: any = new InMemoryRepository()) {
  let seq = 0;
  let clock = "2026-12-14T08:00:00.000Z";
  const service = new LogisticsService(repo, {
    idGen: () => `id-${++seq}`,
    now: () => clock,
    trackingTokenGen: () => `token-${++seq}-unguessable`,
    confirmationCodeGen: () => "123456",
  } as any);
  const admin = await service.bootstrapPlatformAdmin({
    name: "Admin", email: "admin@example.com",
  });
  const merchantA = await service.createMerchant(admin.id, { name: "Store A" });
  const merchantB = await service.createMerchant(admin.id, { name: "Store B" });
  const managerA = await service.createUser(admin.id, merchantA.id, {
    name: "Manager A", email: "manager-a@example.com", role: "merchant_manager",
  });
  const staffA = await service.createUser(managerA.id, merchantA.id, {
    name: "Staff A", email: "staff-a@example.com", role: "merchant_staff",
  });
  const driverA = await service.createDriver(managerA.id, merchantA.id, {
    name: "أحمد السائق", email: "driver-a@example.com", phone: "0500000001",
  });
  const managerB = await service.createUser(admin.id, merchantB.id, {
    name: "Manager B", email: "manager-b@example.com", role: "merchant_manager",
  });
  return {
    repo, service, admin, merchantA, merchantB, managerA, staffA,
    driverA, managerB, setClock: (iso: string) => { clock = iso; },
  };
}

function orderInput(extra: Record<string, unknown> = {}) {
  return {
    customerName: "Customer", customerPhone: "0555555555",
    pickupAddress: "Store, Riyadh", dropoffAddress: "Home, Riyadh",
    items: [{ description: "Box", quantity: 1 }], codAmountMinor: 10000,
    ...extra,
  } as any;
}

test("address book CRUD, tenant isolation, order-from-address snapshot", async () => {
  const c = await setup();
  const entry = await c.service.createCustomerAddress(c.staffA.id, c.merchantA.id, {
    label: "بيت فاطمة", customerName: "فاطمة الزهراء",
    customerPhone: "0551112222", address: "حي الياسمين، الرياض",
    city: "الرياض", location: { lat: 24.8, lng: 46.6 },
  });
  await assert.rejects(
    c.service.listCustomerAddresses(c.managerB.id, c.merchantA.id),
    /different merchant|does not belong/,
  );
  await assert.rejects(
    c.service.updateCustomerAddress(c.managerB.id, c.merchantB.id, entry.id, {
      label: "x", customerName: "x", customerPhone: "0551112222", address: "x",
    }),
    /different merchant/,
  );
  const order = await c.service.createOrderFromAddress(
    c.staffA.id, c.merchantA.id, entry.id,
    { pickupAddress: "Store", items: [{ description: "Box", quantity: 2 }] } as any,
  );
  assert.equal(order.customerName, "فاطمة الزهراء");
  assert.equal(order.dropoffAddress, "حي الياسمين، الرياض");
  assert.equal(order.customerAddressId, entry.id);
  // Editing the address afterwards never rewrites the order snapshot.
  await c.service.updateCustomerAddress(c.managerA.id, c.merchantA.id, entry.id, {
    label: "بيت فاطمة", customerName: "اسم جديد",
    customerPhone: "0551112222", address: "عنوان جديد",
  });
  const reread = (await c.service.listOrders(c.managerA.id, c.merchantA.id))[0];
  assert.equal(reread.customerName, "فاطمة الزهراء");
  await assert.rejects(
    c.service.deleteCustomerAddress(c.staffA.id, c.merchantA.id, entry.id),
    /manager/,
  );
  await c.service.deleteCustomerAddress(c.managerA.id, c.merchantA.id, entry.id);
  assert.equal((await c.service.listCustomerAddresses(c.managerA.id, c.merchantA.id)).length, 0);
});

test("recurring generation idempotent, catch-up cap, cadence math", async () => {
  assert.equal(
    advanceRecurrence("2026-01-31T08:00:00.000Z", "monthly", 1),
    "2026-02-28T08:00:00.000Z",
  );
  assert.equal(
    advanceRecurrence("2026-12-14T08:00:00.000Z", "weekly", 2),
    "2026-12-28T08:00:00.000Z",
  );
  const c = await setup();
  const template = await c.service.createRecurringTemplate(c.managerA.id, c.merchantA.id, {
    name: "طلب يومي", cadence: "daily", intervalCount: 1,
    nextRunAt: "2026-12-12T08:00:00.000Z", order: orderInput(),
  });
  const first = await c.service.generateRecurringOrders(c.managerA.id, c.merchantA.id);
  assert.equal(first.generated.length, 3); // 12, 13, 14 Dec
  const second = await c.service.generateRecurringOrders(c.managerA.id, c.merchantA.id);
  assert.equal(second.generated.length, 0);
  // Simulate crash-after-create: rewind nextRunAt, regenerate — the
  // externalRef uniqueness must skip every existing occurrence.
  const stored = await c.repo.getRecurringTemplate(template.id);
  await c.repo.updateRecurringTemplate({ ...stored, nextRunAt: "2026-12-12T08:00:00.000Z" });
  const third = await c.service.generateRecurringOrders(c.managerA.id, c.merchantA.id);
  assert.equal(third.generated.length, 0);
  assert.equal(third.skippedExisting, 3);
  const orders = await c.service.listOrders(c.managerA.id, c.merchantA.id);
  assert.equal(orders.length, 3);
  assert.ok(orders.every((o: any) => o.recurringTemplateId === template.id));
  // Cap: far-past template generates at most cap per run.
  await c.service.createRecurringTemplate(c.managerA.id, c.merchantA.id, {
    name: "قديم", cadence: "daily",
    nextRunAt: "2026-01-01T08:00:00.000Z", order: orderInput(),
  });
  const capped = await c.service.generateRecurringOrders(
    c.managerA.id, c.merchantA.id, { maxPerTemplate: 5 },
  );
  assert.equal(capped.generated.length, 5);
  // endsAt stops generation.
  const c2 = await setup();
  await c2.service.createRecurringTemplate(c2.managerA.id, c2.merchantA.id, {
    name: "محدود", cadence: "daily",
    nextRunAt: "2026-12-10T08:00:00.000Z", endsAt: "2026-12-11T08:00:00.000Z",
    order: orderInput(),
  });
  const limited = await c2.service.generateRecurringOrders(c2.managerA.id, c2.merchantA.id);
  assert.equal(limited.generated.length, 2);
});

test("vehicles: plate uniqueness, shift overlap, maintenance guard", async () => {
  const c = await setup();
  const vehicle = await c.service.createVehicle(c.managerA.id, c.merchantA.id, {
    plate: "ABC 1234", label: "فان ١", capacityKg: 500, capacityOrders: 10,
    maintenanceDueAt: "2027-01-01T00:00:00.000Z",
  });
  await assert.rejects(
    c.service.createVehicle(c.managerA.id, c.merchantA.id, {
      plate: "abc 1234", label: "dup",
    }),
    /already exists/,
  );
  const shift = await c.service.createDriverShift(c.managerA.id, c.merchantA.id, {
    driverId: c.driverA.id, vehicleId: vehicle.id,
    startsAt: "2026-12-14T06:00:00.000Z", endsAt: "2026-12-14T14:00:00.000Z",
  });
  await assert.rejects(
    c.service.createDriverShift(c.managerA.id, c.merchantA.id, {
      driverId: c.driverA.id,
      startsAt: "2026-12-14T10:00:00.000Z", endsAt: "2026-12-14T18:00:00.000Z",
    }),
    /overlapping/,
  );
  const overdue = await c.service.createVehicle(c.managerA.id, c.merchantA.id, {
    plate: "XYZ 9", label: "قديمة",
    maintenanceDueAt: "2026-12-01T00:00:00.000Z",
  });
  await assert.rejects(
    c.service.createDriverShift(c.managerA.id, c.merchantA.id, {
      driverId: c.driverA.id, vehicleId: overdue.id,
      startsAt: "2026-12-15T06:00:00.000Z", endsAt: "2026-12-15T14:00:00.000Z",
    }),
    /maintenance is overdue/,
  );
  await assert.rejects(
    c.service.deleteVehicle(c.managerA.id, c.merchantA.id, vehicle.id),
    /scheduled shifts/,
  );
  const availability = await c.service.driverAvailability(c.managerA.id, c.merchantA.id);
  assert.equal(availability[0].onShiftNow, true);
  assert.equal(availability[0].currentShift?.id, shift.id);
});

test("assignment guard: off-shift refused, no calendar assignable, vehicle capacity", async () => {
  const c = await setup();
  const order1 = await c.service.createOrder(c.managerA.id, c.merchantA.id, orderInput());
  // No calendar: assignable (opt-in scheduling).
  await c.service.assignOrder(c.managerA.id, c.merchantA.id, order1.id, c.driverA.id);
  const c2 = await setup();
  await c2.service.createDriverShift(c2.managerA.id, c2.merchantA.id, {
    driverId: c2.driverA.id,
    startsAt: "2026-12-15T06:00:00.000Z", endsAt: "2026-12-15T14:00:00.000Z",
  });
  const order2 = await c2.service.createOrder(c2.managerA.id, c2.merchantA.id, orderInput());
  await assert.rejects(
    c2.service.assignOrder(c2.managerA.id, c2.merchantA.id, order2.id, c2.driverA.id),
    /not on a scheduled shift/,
  );
  // On shift with a 1-order vehicle: second assignment refused.
  const c3 = await setup();
  const vehicle = await c3.service.createVehicle(c3.managerA.id, c3.merchantA.id, {
    plate: "CAP 1", label: "صغيرة", capacityOrders: 1, capacityKg: 1,
  });
  await c3.service.createDriverShift(c3.managerA.id, c3.merchantA.id, {
    driverId: c3.driverA.id, vehicleId: vehicle.id,
    startsAt: "2026-12-14T06:00:00.000Z", endsAt: "2026-12-14T14:00:00.000Z",
  });
  const heavy = await c3.service.createOrder(
    c3.managerA.id, c3.merchantA.id, orderInput({ weightGrams: 5000 }),
  );
  await assert.rejects(
    c3.service.assignOrder(c3.managerA.id, c3.merchantA.id, heavy.id, c3.driverA.id),
    /exceeds vehicle capacity/,
  );
  const a = await c3.service.createOrder(c3.managerA.id, c3.merchantA.id, orderInput());
  await c3.service.assignOrder(c3.managerA.id, c3.merchantA.id, a.id, c3.driverA.id);
  const b = await c3.service.createOrder(c3.managerA.id, c3.merchantA.id, orderInput());
  await assert.rejects(
    c3.service.assignOrder(c3.managerA.id, c3.merchantA.id, b.id, c3.driverA.id),
    /capacity reached/,
  );
});

test("inbox sweep: dedupe, ack/snooze/resolve, auto-resolve on clear", async () => {
  const c = await setup();
  const order = await c.service.createOrder(
    c.managerA.id, c.merchantA.id,
    orderInput({ slaDueAt: "2026-12-14T07:00:00.000Z" }),
  );
  await c.service.createVehicle(c.managerA.id, c.merchantA.id, {
    plate: "MNT 1", label: "فان",
    maintenanceDueAt: "2026-12-20T00:00:00.000Z",
  });
  const sweep1 = await c.service.sweepInboxAlerts(c.managerA.id, c.merchantA.id);
  assert.equal(sweep1.created, 2); // sla_breach + maintenance due
  assert.equal(sweep1.unread, 2);
  const sweep2 = await c.service.sweepInboxAlerts(c.managerA.id, c.merchantA.id);
  assert.equal(sweep2.created, 0); // dedupe
  const breach = sweep2.alerts.find((a: any) => a.kind === "sla_breach")!;
  const acked = await c.service.acknowledgeInboxAlert(
    c.staffA.id, c.merchantA.id, breach.id,
  );
  assert.equal(acked.status, "acknowledged");
  const maint = sweep2.alerts.find((a: any) => a.kind === "vehicle_maintenance_due")!;
  await c.service.snoozeInboxAlert(c.managerA.id, c.merchantA.id, maint.id, 120);
  let inbox = await c.service.listInboxAlerts(c.managerA.id, c.merchantA.id);
  assert.equal(inbox.unread, 0);
  // Cancel the order: breach condition clears -> auto-resolved.
  await c.service.advanceOrderStatus(c.managerA.id, c.merchantA.id, order.id, "cancelled", {
    reasonCode: "merchant_cancelled",
  } as any);
  const sweep3 = await c.service.sweepInboxAlerts(c.managerA.id, c.merchantA.id);
  assert.equal(sweep3.resolved, 1);
  inbox = await c.service.listInboxAlerts(c.managerA.id, c.merchantA.id);
  assert.equal(inbox.alerts.length, 1);
  // Snooze expiry reopens on next sweep.
  c.setClock("2026-12-14T11:00:00.000Z");
  const sweep4 = await c.service.sweepInboxAlerts(c.managerA.id, c.merchantA.id);
  assert.equal(sweep4.unread, 1);
  await assert.rejects(
    c.service.listInboxAlerts(c.managerB.id, c.merchantA.id),
    /different merchant|does not belong/,
  );
});

test("search: Arabic normalization, tenant + driver scoping, no secrets", async () => {
  assert.equal(normalizeSearchText("فَاطِمَة"), "فاطمه");
  assert.equal(normalizeSearchText("٠٥٥٥"), "0555");
  const c = await setup();
  await c.service.createCustomerAddress(c.managerA.id, c.merchantA.id, {
    label: "بيت", customerName: "فاطمة الزهراء",
    customerPhone: "0551112222", address: "حي الياسمين",
  });
  const order = await c.service.createOrder(
    c.managerA.id, c.merchantA.id,
    orderInput({ customerName: "فاطمة الزهراء", customerPhone: "0551112222" }),
  );
  await c.service.createOrder(c.managerB.id, c.merchantB.id,
    orderInput({ customerName: "فاطمة الزهراء" }));
  const results = await c.service.searchMerchant(c.managerA.id, c.merchantA.id, "فاطمه");
  assert.ok(results.some((r: any) => r.type === "customer"));
  assert.ok(results.some((r: any) => r.type === "order" && r.id === order.id));
  assert.ok(!JSON.stringify(results).includes("token-"));
  const byNumber = await c.service.searchMerchant(
    c.managerA.id, c.merchantA.id, String(order.orderNumber),
  );
  assert.equal(byNumber[0].id, order.id);
  const driverResults = await c.service.searchMerchant(
    c.driverA.userId, c.merchantA.id, "فاطمه",
  );
  assert.equal(driverResults.length, 0); // not assigned to driver
  const driverSearch = await c.service.searchMerchant(
    c.managerA.id, c.merchantA.id, "احمد السائق",
  );
  assert.ok(driverSearch.some((r: any) => r.type === "driver"));
});

test("saved filters private to owner", async () => {
  const c = await setup();
  const saved = await c.service.createSavedFilter(c.managerA.id, c.merchantA.id, {
    name: "عالقة", query: "ياسمين", filters: { status: "failed" },
  });
  assert.equal((await c.service.listSavedFilters(c.managerA.id, c.merchantA.id)).length, 1);
  assert.equal((await c.service.listSavedFilters(c.staffA.id, c.merchantA.id)).length, 0);
  await assert.rejects(
    c.service.deleteSavedFilter(c.staffA.id, c.merchantA.id, saved.id),
    /private/,
  );
  await c.service.deleteSavedFilter(c.managerA.id, c.merchantA.id, saved.id);
  assert.equal((await c.service.listSavedFilters(c.managerA.id, c.merchantA.id)).length, 0);
});

test("config export/import round-trip across merchants with zone remap", async () => {
  const c = await setup();
  const zone = await c.service.createZone(c.managerA.id, c.merchantA.id, {
    name: "الشمال", description: "أحياء شمالية",
  } as any);
  await c.service.createBranch(c.managerA.id, c.merchantA.id, {
    name: "فرع الياسمين", code: "YAS", city: "الرياض",
    location: { lat: 24.8, lng: 46.6 },
  } as any);
  const policy = await c.service.getPricingPolicy(c.managerA.id, c.merchantA.id);
  await c.service.updatePricingPolicy(c.managerA.id, c.merchantA.id, {
    enabled: true, currency: "SAR",
    deliveryFee: {
      ...policy.deliveryFee, baseFeeMinor: 2000,
      zoneFeeOverrides: { [zone.id]: 3500 },
    },
    driverPay: policy.driverPay,
  });
  const bundle = await c.service.exportMerchantConfig(c.managerA.id, c.merchantA.id);
  const imported = await c.service.importMerchantConfig(c.managerB.id, c.merchantB.id, bundle);
  assert.equal(imported.zonesCreated, 1);
  assert.equal(imported.branchesCreated, 1);
  assert.equal(imported.pricingImported, true);
  const zonesB = await c.repo.listZonesByMerchant(c.merchantB.id);
  const policyB = await c.service.getPricingPolicy(c.managerB.id, c.merchantB.id);
  assert.equal(policyB.deliveryFee.baseFeeMinor, 2000);
  assert.equal(policyB.deliveryFee.zoneFeeOverrides[zonesB[0].id], 3500);
  // Re-import updates instead of duplicating.
  const again = await c.service.importMerchantConfig(c.managerB.id, c.merchantB.id, bundle);
  assert.equal(again.zonesUpdated, 1);
  assert.equal((await c.repo.listZonesByMerchant(c.merchantB.id)).length, 1);
  await assert.rejects(
    c.service.importMerchantConfig(c.managerB.id, c.merchantB.id, {
      zonesCsv: "wrong,header\nx,y\n",
    }),
    /header must be/,
  );
});

test("data quality report counts gaps and duplicate phones", async () => {
  const c = await setup();
  await c.service.createOrder(c.managerA.id, c.merchantA.id, orderInput());
  await c.service.createCustomerAddress(c.managerA.id, c.merchantA.id, {
    label: "أ", customerName: "أحمد", customerPhone: "+966551112222", address: "حي ١",
  });
  await c.service.createCustomerAddress(c.managerA.id, c.merchantA.id, {
    label: "ب", customerName: "أحمد", customerPhone: "0551112222", address: "حي ٢",
  });
  await c.service.createVehicle(c.managerA.id, c.merchantA.id, {
    plate: "OLD 1", label: "قديمة", maintenanceDueAt: "2026-12-01T00:00:00.000Z",
  });
  const report = await c.service.dataQualityReport(c.managerA.id, c.merchantA.id);
  assert.equal(report.openOrders, 1);
  assert.equal(report.ordersMissingDropoffCoords, 1);
  assert.equal(report.ordersMissingZone, 1);
  assert.equal(report.addressesMissingCoords, 2);
  assert.equal(report.duplicateCustomerPhones.length, 1);
  assert.equal(report.vehiclesMaintenanceOverdue.length, 1);
  await assert.rejects(
    c.service.dataQualityReport(c.staffA.id, c.merchantA.id), /manager/,
  );
});

test("wave5 entities persist in SQLite", async () => {
  const repo = new SqliteRepository(":memory:");
  try {
    const c = await setup(repo);
    const entry = await c.service.createCustomerAddress(c.managerA.id, c.merchantA.id, {
      label: "بيت", customerName: "سارة", customerPhone: "0553334444",
      address: "حي النرجس",
    });
    await c.service.createVehicle(c.managerA.id, c.merchantA.id, {
      plate: "SQL 1", label: "فان",
    });
    await c.service.createRecurringTemplate(c.managerA.id, c.merchantA.id, {
      name: "أسبوعي", cadence: "weekly",
      nextRunAt: "2026-12-21T08:00:00.000Z", order: orderInput(),
    });
    assert.equal((await repo.listCustomerAddressesByMerchant(c.merchantA.id))[0].id, entry.id);
    assert.equal((await repo.listVehiclesByMerchant(c.merchantA.id)).length, 1);
    assert.equal((await repo.listRecurringTemplatesByMerchant(c.merchantA.id)).length, 1);
  } finally {
    repo.close();
  }
});
