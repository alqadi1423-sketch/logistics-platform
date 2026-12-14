import assert from "node:assert/strict";
import { test } from "node:test";
import { createApp } from "../src/server.ts";

/** Wave 5 API: address book, recurring, vehicles/shifts, inbox,
 * search, saved filters, config round-trip, data quality. */

async function start(t: any) {
  const app = createApp({ rateLimits: { login: { limit: 1000, windowMs: 60000 } } });
  await new Promise<void>((r) => app.server.listen(0, r));
  t.after(() => app.close());
  return { app, base: `http://127.0.0.1:${app.server.address().port}` };
}
async function call(base: string, method: string, path: string, token?: string, body?: unknown) {
  const res = await fetch(base + path, {
    method,
    headers: {
      "content-type": "application/json",
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  let data: any = {};
  try { data = JSON.parse(text); } catch { data = { text }; }
  return { status: res.status, data };
}
async function setup(base: string) {
  const boot = await call(base, "POST", "/bootstrap", undefined,
    { name: "Admin", email: "admin@x.com", password: "AdminPass123!" });
  const admin = boot.data.token;
  const m = await call(base, "POST", "/merchants", admin, { name: "Store" });
  const merchantId = m.data.merchant.id;
  await call(base, "POST", `/merchants/${merchantId}/users`, admin,
    { name: "Mgr", email: "mgr@x.com", role: "merchant_manager", password: "ManagerPass123!" });
  const drv = await call(base, "POST", `/merchants/${merchantId}/drivers`, admin,
    { name: "Driver", email: "driver@x.com", phone: "0500000001", password: "DriverPass123!" });
  const m2 = await call(base, "POST", "/merchants", admin, { name: "Other" });
  const otherId = m2.data.merchant.id;
  await call(base, "POST", `/merchants/${otherId}/users`, admin,
    { name: "OtherMgr", email: "other@x.com", role: "merchant_manager", password: "OtherPass123!" });
  const login = async (email: string, password: string) =>
    (await call(base, "POST", "/login", undefined, { email, password })).data.token;
  return {
    admin, merchantId, otherId, driverId: drv.data.driver.id,
    manager: await login("mgr@x.com", "ManagerPass123!"),
    driver: await login("driver@x.com", "DriverPass123!"),
    otherManager: await login("other@x.com", "OtherPass123!"),
  };
}
const orderBody = (extra: any = {}) => ({
  customerName: "Customer", customerPhone: "0555555555",
  pickupAddress: "Store", dropoffAddress: "Home",
  items: [{ description: "Box", quantity: 1 }], codAmountMinor: 10000,
  ...extra,
});

test("wave5 endpoints end-to-end with tenant isolation", async (t) => {
  const { base } = await start(t);
  const c = await setup(base);
  const M = `/merchants/${c.merchantId}`;

  const addr = await call(base, "POST", `${M}/customer-addresses`, c.manager, {
    label: "بيت فاطمة", customerName: "فاطمة", customerPhone: "0551112222",
    address: "حي الياسمين",
  });
  assert.equal(addr.status, 201, JSON.stringify(addr.data));
  const addressId = addr.data.address.id;
  assert.equal(
    (await call(base, "GET", `${M}/customer-addresses`, c.otherManager)).status, 403);
  assert.equal(
    (await call(base, "POST", `${M}/customer-addresses`, c.manager,
      { label: "x", customerName: "x", customerPhone: "0551112222", address: "x", evil: 1 })).status,
    400);

  const fromAddr = await call(base, "POST",
    `${M}/customer-addresses/${addressId}/orders`, c.manager,
    { pickupAddress: "Store", items: [{ description: "Box", quantity: 1 }] });
  assert.equal(fromAddr.status, 201, JSON.stringify(fromAddr.data));
  assert.equal(fromAddr.data.order.customerName, "فاطمة");

  const tpl = await call(base, "POST", `${M}/recurring-templates`, c.manager, {
    name: "يومي", cadence: "daily",
    nextRunAt: new Date(Date.now() - 2 * 86400_000).toISOString(),
    order: orderBody(),
  });
  assert.equal(tpl.status, 201, JSON.stringify(tpl.data));
  const gen = await call(base, "POST", `${M}/recurring-templates/generate`, c.manager, {});
  assert.equal(gen.data.generated.length, 3);
  const gen2 = await call(base, "POST", `${M}/recurring-templates/generate`, c.manager, {});
  assert.equal(gen2.data.generated.length, 0);

  const vehicle = await call(base, "POST", `${M}/vehicles`, c.manager, {
    plate: "ABC 1", label: "فان", capacityOrders: 5,
    maintenanceDueAt: new Date(Date.now() + 3 * 86400_000).toISOString(),
  });
  assert.equal(vehicle.status, 201, JSON.stringify(vehicle.data));
  const shift = await call(base, "POST", `${M}/driver-shifts`, c.manager, {
    driverId: c.driverId, vehicleId: vehicle.data.vehicle.id,
    startsAt: new Date(Date.now() - 3600_000).toISOString(),
    endsAt: new Date(Date.now() + 3600_000).toISOString(),
  });
  assert.equal(shift.status, 201, JSON.stringify(shift.data));
  const avail = await call(base, "GET", `${M}/driver-availability`, c.manager);
  assert.equal(avail.data.availability[0].onShiftNow, true);
  const ownShifts = await call(base, "GET", `${M}/driver-shifts`, c.driver);
  assert.equal(ownShifts.data.shifts.length, 1);

  const sweep = await call(base, "POST", `${M}/inbox/sweep`, c.manager, {});
  assert.ok(sweep.data.created >= 1, JSON.stringify(sweep.data));
  const inbox = await call(base, "GET", `${M}/inbox`, c.manager);
  assert.ok(inbox.data.unread >= 1);
  const alertId = inbox.data.alerts[0].id;
  const ack = await call(base, "POST", `${M}/inbox/${alertId}/ack`, c.manager, {});
  assert.equal(ack.data.alert.status, "acknowledged");
  const snooze = await call(base, "POST", `${M}/inbox/${alertId}/snooze`, c.manager,
    { minutes: 30 });
  assert.equal(snooze.data.alert.status, "snoozed");

  const search = await call(base, "GET",
    `${M}/search?q=${encodeURIComponent("فاطمه")}`, c.manager);
  assert.ok(search.data.results.length >= 1);
  const filter = await call(base, "POST", `${M}/saved-filters`, c.manager,
    { name: "بحثي", query: "فاطمه", filters: { status: "new" } });
  assert.equal(filter.status, 201);
  const filters = await call(base, "GET", `${M}/saved-filters`, c.manager);
  assert.equal(filters.data.filters.length, 1);

  const exported = await call(base, "GET", `${M}/config-export`, c.manager);
  assert.equal(exported.data.bundle.format, "logistics-config/v1");
  const imported = await call(base, "POST",
    `/merchants/${c.otherId}/config-import`, c.otherManager, exported.data.bundle);
  assert.equal(imported.status, 200, JSON.stringify(imported.data));

  const quality = await call(base, "GET", `${M}/data-quality`, c.manager);
  assert.ok(quality.data.report.totalOrders >= 4);
  assert.equal(
    (await call(base, "GET", `${M}/data-quality`, c.driver)).status, 403);
});
