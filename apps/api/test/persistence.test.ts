import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createApp } from "../src/server.ts";

async function startApp(databasePath: string): Promise<any> {
  const app = createApp({
    databasePath,
    serviceOptions: { confirmationCodeGen: () => "123456" },
  });
  await new Promise<void>((resolve) => app.server.listen(0, resolve));
  return { ...app, base: `http://127.0.0.1:${app.server.address().port}` };
}

async function call(
  base: string,
  method: string,
  path: string,
  options: { token?: string; body?: unknown } = {},
): Promise<{ status: number; data: any }> {
  const res = await fetch(base + path, {
    method,
    headers: {
      "content-type": "application/json",
      ...(options.token ? { authorization: `Bearer ${options.token}` } : {}),
    },
    body: options.body === undefined ? undefined : JSON.stringify(options.body),
  });
  const data = await res.json().catch(() => ({}));
  return { status: res.status, data };
}

test("restart preserves merchants, orders, credentials, and sessions", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "logistics-api-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  // Nested path: the server must create the data directory.
  const databasePath = join(dir, "data", "logistics.db");

  // --- First run: bootstrap, merchant, manager, driver, order in transit.
  const first = await startApp(databasePath);
  const boot = await call(first.base, "POST", "/bootstrap", {
    body: { name: "Admin", email: "admin@example.com" },
  });
  assert.equal(boot.status, 201);
  const adminToken = boot.data.token;

  const merchant = await call(first.base, "POST", "/merchants", {
    token: adminToken,
    body: { name: "Store" },
  });
  const merchantId = merchant.data.merchant.id;

  const manager = await call(
    first.base,
    "POST",
    `/merchants/${merchantId}/users`,
    {
      token: adminToken,
      body: {
        name: "Manager",
        email: "manager@example.com",
        role: "merchant_manager",
      },
    },
  );
  const managerAccessKey = manager.data.accessKey;
  const managerLogin = await call(first.base, "POST", "/login", {
    body: { accessKey: managerAccessKey },
  });
  const managerToken = managerLogin.data.token;

  // Second merchant, to prove tenant isolation after the restart.
  const other = await call(first.base, "POST", "/merchants", {
    token: adminToken,
    body: { name: "Other Store" },
  });
  const otherManager = await call(
    first.base,
    "POST",
    `/merchants/${other.data.merchant.id}/users`,
    {
      token: adminToken,
      body: {
        name: "Other Manager",
        email: "other@example.com",
        role: "merchant_manager",
      },
    },
  );
  const otherAccessKey = otherManager.data.accessKey;

  const driver = await call(
    first.base,
    "POST",
    `/merchants/${merchantId}/drivers`,
    {
      token: managerToken,
      body: {
        name: "Driver",
        email: "driver@example.com",
        phone: "0500000000",
        vehicle: "Van",
      },
    },
  );
  const driverId = driver.data.driver.id;
  const driverAccessKey = driver.data.accessKey;
  const driverLogin = await call(first.base, "POST", "/login", {
    body: { accessKey: driverAccessKey },
  });
  const driverToken = driverLogin.data.token;

  const orderRes = await call(
    first.base,
    "POST",
    `/merchants/${merchantId}/orders`,
    {
      token: managerToken,
      body: {
        customerName: "Customer",
        customerPhone: "0511111111",
        pickupAddress: "Store warehouse",
        dropoffAddress: "Customer home",
        items: [{ description: "Box", quantity: 2 }],
        codAmountMinor: 15000,
      },
    },
  );
  assert.equal(orderRes.status, 201);
  const order = orderRes.data.order;
  const orderPath = `/merchants/${merchantId}/orders/${order.id}`;

  await call(first.base, "POST", `${orderPath}/assign`, {
    token: managerToken,
    body: { driverId },
  });
  for (const to of ["picked_up", "in_transit"]) {
    const res = await call(first.base, "POST", `${orderPath}/status`, {
      token: driverToken,
      body: { to },
    });
    assert.equal(res.status, 200);
  }

  await first.close();

  // --- Second run on the same file: everything must still be there.
  const second = await startApp(databasePath);
  t.after(() => second.close());

  // Admin persisted: bootstrap is closed.
  const secondBootstrap = await call(second.base, "POST", "/bootstrap", {
    body: { name: "Second", email: "second@example.com" },
  });
  assert.equal(secondBootstrap.status, 409);

  // Session issued before the restart still authenticates.
  const me = await call(second.base, "GET", "/me", { token: managerToken });
  assert.equal(me.status, 200);
  assert.equal(me.data.user.merchantId, merchantId);

  // Access keys issued before the restart still log in.
  const relogin = await call(second.base, "POST", "/login", {
    body: { accessKey: managerAccessKey },
  });
  assert.equal(relogin.status, 200);
  const driverRelogin = await call(second.base, "POST", "/login", {
    body: { accessKey: driverAccessKey },
  });
  assert.equal(driverRelogin.status, 200);

  // Order persisted with its status and driver.
  const orders = await call(second.base, "GET", `/merchants/${merchantId}/orders`, {
    token: relogin.data.token,
  });
  assert.equal(orders.status, 200);
  assert.equal(orders.data.orders.length, 1);
  assert.equal(orders.data.orders[0].id, order.id);
  assert.equal(orders.data.orders[0].status, "in_transit");
  assert.equal(orders.data.orders[0].driverId, driverId);

  // Public tracking token still resolves after the restart.
  const tracked = await call(second.base, "GET", `/track/${order.trackingToken}`);
  assert.equal(tracked.status, 200);
  assert.equal(tracked.data.tracking.merchantName, "Store");
  assert.equal(tracked.data.tracking.status, "in_transit");

  // Tenant isolation still enforced with persisted credentials.
  const otherLogin = await call(second.base, "POST", "/login", {
    body: { accessKey: otherAccessKey },
  });
  assert.equal(otherLogin.status, 200);
  const foreign = await call(
    second.base,
    "GET",
    `/merchants/${merchantId}/orders`,
    { token: otherLogin.data.token },
  );
  assert.equal(foreign.status, 403);
  assert.equal(foreign.data.error.code, "TENANT_ISOLATION");

  // The flow continues after restart: deliver and settle COD.
  const delivered = await call(second.base, "POST", `${orderPath}/deliver`, {
    token: driverRelogin.data.token,
    body: { proof: { type: "confirmation_code", code: "123456" } },
  });
  assert.equal(delivered.status, 200);
  assert.equal(delivered.data.order.status, "delivered");
  assert.equal(delivered.data.cod.collectedMinor, 15000);
});
