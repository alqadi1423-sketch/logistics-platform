import assert from "node:assert/strict";
import { test } from "node:test";
import { createApp } from "../src/server.ts";

async function startServer(t: any): Promise<string> {
  const { server } = createApp({
    serviceOptions: { confirmationCodeGen: () => "123456" },
  });
  await new Promise<void>((resolve) => server.listen(0, resolve));
  t.after(() => server.close());
  return `http://127.0.0.1:${server.address().port}`;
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

/** Bootstraps admin + merchant + manager + driver; returns their tokens/ids. */
async function setupMerchant(base: string, suffix = ""): Promise<any> {
  const boot = await call(base, "POST", "/bootstrap", {
    body: { name: "Admin", email: "admin@example.com" },
  });
  assert.equal(boot.status, 201);
  const adminToken = boot.data.token;

  const merchantRes = await call(base, "POST", "/merchants", {
    token: adminToken,
    body: { name: `Store${suffix}` },
  });
  assert.equal(merchantRes.status, 201);
  const merchantId = merchantRes.data.merchant.id;

  const managerRes = await call(base, "POST", `/merchants/${merchantId}/users`, {
    token: adminToken,
    body: {
      name: "Manager",
      email: `manager${suffix}@example.com`,
      role: "merchant_manager",
    },
  });
  assert.equal(managerRes.status, 201);
  assert.ok(managerRes.data.accessKey.startsWith("ak_"));

  const managerLogin = await call(base, "POST", "/login", {
    body: { accessKey: managerRes.data.accessKey },
  });
  assert.equal(managerLogin.status, 200);
  const managerToken = managerLogin.data.token;

  const driverRes = await call(base, "POST", `/merchants/${merchantId}/drivers`, {
    token: managerToken,
    body: {
      name: "Driver",
      email: `driver${suffix}@example.com`,
      phone: "0500000000",
      vehicle: "Van",
    },
  });
  assert.equal(driverRes.status, 201);
  const driverLogin = await call(base, "POST", "/login", {
    body: {
      userId: driverRes.data.driver.userId,
      accessKey: driverRes.data.accessKey,
    },
  });
  assert.equal(driverLogin.status, 200);

  return {
    adminToken,
    merchantId,
    managerToken,
    driver: driverRes.data.driver,
    driverToken: driverLogin.data.token,
  };
}

async function createOrder(base: string, ctx: any): Promise<any> {
  const res = await call(base, "POST", `/merchants/${ctx.merchantId}/orders`, {
    token: ctx.managerToken,
    body: {
      customerName: "Customer",
      customerPhone: "0511111111",
      pickupAddress: "Store warehouse",
      dropoffAddress: "Customer home",
      items: [{ description: "Box", quantity: 2 }],
      codAmountMinor: 15000,
    },
  });
  assert.equal(res.status, 201);
  assert.equal(res.data.order.confirmationCodeHash, undefined);
  return res.data.order;
}

test("happy path: bootstrap to delivery, handover, and daily report", async (t) => {
  const base = await startServer(t);
  const ctx = await setupMerchant(base);
  const order = await createOrder(base, ctx);
  const orderPath = `/merchants/${ctx.merchantId}/orders/${order.id}`;

  const assigned = await call(base, "POST", `${orderPath}/assign`, {
    token: ctx.managerToken,
    body: { driverId: ctx.driver.id },
  });
  assert.equal(assigned.status, 200);
  assert.equal(assigned.data.order.status, "assigned");

  for (const to of ["picked_up", "in_transit"]) {
    const res = await call(base, "POST", `${orderPath}/status`, {
      token: ctx.driverToken,
      body: { to },
    });
    assert.equal(res.status, 200);
    assert.equal(res.data.order.status, to);
  }

  const wrongCode = await call(base, "POST", `${orderPath}/deliver`, {
    token: ctx.driverToken,
    body: { proof: { type: "confirmation_code", code: "000000" } },
  });
  assert.equal(wrongCode.status, 400);

  const delivered = await call(base, "POST", `${orderPath}/deliver`, {
    token: ctx.driverToken,
    body: { proof: { type: "confirmation_code", code: "123456" } },
  });
  assert.equal(delivered.status, 200);
  assert.equal(delivered.data.order.status, "delivered");
  assert.equal(delivered.data.cod.collectedMinor, 15000);

  const summaryPath = `/merchants/${ctx.merchantId}/drivers/${ctx.driver.id}/cod-summary`;
  const before = await call(base, "GET", summaryPath, { token: ctx.managerToken });
  assert.equal(before.data.summary.outstandingMinor, 15000);

  const handover = await call(
    base,
    "POST",
    `/merchants/${ctx.merchantId}/drivers/${ctx.driver.id}/handovers`,
    { token: ctx.managerToken, body: { amountMinor: 15000 } },
  );
  assert.equal(handover.status, 201);

  const after = await call(base, "GET", summaryPath, { token: ctx.managerToken });
  assert.equal(after.data.summary.outstandingMinor, 0);

  const report = await call(
    base,
    "GET",
    `/merchants/${ctx.merchantId}/reports/daily`,
    { token: ctx.managerToken },
  );
  assert.equal(report.status, 200);
  assert.equal(report.data.report.ordersCreated, 1);
  assert.equal(report.data.report.delivered, 1);
  assert.equal(report.data.report.codCollectedMinor, 15000);
  assert.equal(report.data.report.codHandedOverMinor, 15000);
  assert.equal(report.data.report.codOutstandingMinor, 0);
});

test("return flow: pending return confirmed by manager", async (t) => {
  const base = await startServer(t);
  const ctx = await setupMerchant(base);
  const order = await createOrder(base, ctx);
  const orderPath = `/merchants/${ctx.merchantId}/orders/${order.id}`;
  await call(base, "POST", `${orderPath}/assign`, {
    token: ctx.managerToken,
    body: { driverId: ctx.driver.id },
  });
  await call(base, "POST", `${orderPath}/status`, {
    token: ctx.driverToken,
    body: { to: "picked_up" },
  });
  const returned = await call(base, "POST", `${orderPath}/return`, {
    token: ctx.driverToken,
    body: { reasonCode: "customer_refused", note: "Customer refused" },
  });
  assert.equal(returned.status, 201);
  assert.equal(returned.data.return.status, "pending");

  const pending = await call(
    base,
    "GET",
    `/merchants/${ctx.merchantId}/returns/pending`,
    { token: ctx.managerToken },
  );
  assert.equal(pending.data.returns.length, 1);

  const confirmed = await call(
    base,
    "POST",
    `/merchants/${ctx.merchantId}/returns/${returned.data.return.id}/confirm`,
    { token: ctx.managerToken, body: {} },
  );
  assert.equal(confirmed.status, 200);
  assert.equal(confirmed.data.return.status, "confirmed");
});

test("auth failures and bootstrap only once", async (t) => {
  const base = await startServer(t);
  const ctx = await setupMerchant(base);

  const secondBootstrap = await call(base, "POST", "/bootstrap", {
    body: { name: "Second", email: "second@example.com" },
  });
  assert.equal(secondBootstrap.status, 409);

  const noToken = await call(base, "GET", `/merchants/${ctx.merchantId}/orders`);
  assert.equal(noToken.status, 401);

  const badToken = await call(base, "GET", "/me", { token: "st_nope" });
  assert.equal(badToken.status, 401);

  const badLogin = await call(base, "POST", "/login", {
    body: { accessKey: "ak_nope" },
  });
  assert.equal(badLogin.status, 401);

  const logout = await call(base, "POST", "/logout", { token: ctx.driverToken, body: {} });
  assert.equal(logout.status, 200);
  const afterLogout = await call(base, "GET", "/me", { token: ctx.driverToken });
  assert.equal(afterLogout.status, 401);
});

test("public tracking without auth leaks no customer data", async (t) => {
  const base = await startServer(t);
  const ctx = await setupMerchant(base);
  const order = await createOrder(base, ctx);

  const tracked = await call(base, "GET", `/track/${order.trackingToken}`);
  assert.equal(tracked.status, 200);
  assert.equal(tracked.data.tracking.merchantName, "Store");
  assert.equal(tracked.data.tracking.status, "new");
  assert.equal(tracked.data.tracking.codAmountMinor, 15000);
  const serialized = JSON.stringify(tracked.data);
  assert.ok(!serialized.includes("Customer"));
  assert.ok(!serialized.includes("0511111111"));

  const missing = await call(base, "GET", "/track/not-a-token");
  assert.equal(missing.status, 404);
});

test("cross-tenant access is 403", async (t) => {
  const base = await startServer(t);
  const ctx = await setupMerchant(base);

  // Second merchant with its own manager, created by the same admin.
  const merchant2 = await call(base, "POST", "/merchants", {
    token: ctx.adminToken,
    body: { name: "Other Store" },
  });
  const merchant2Id = merchant2.data.merchant.id;
  const manager2 = await call(base, "POST", `/merchants/${merchant2Id}/users`, {
    token: ctx.adminToken,
    body: { name: "Other Manager", email: "other@example.com", role: "merchant_manager" },
  });
  const login2 = await call(base, "POST", "/login", {
    body: { accessKey: manager2.data.accessKey },
  });

  const foreignOrders = await call(
    base,
    "GET",
    `/merchants/${ctx.merchantId}/orders`,
    { token: login2.data.token },
  );
  assert.equal(foreignOrders.status, 403);
  assert.equal(foreignOrders.data.error.code, "TENANT_ISOLATION");

  const foreignReport = await call(
    base,
    "GET",
    `/merchants/${ctx.merchantId}/reports/daily`,
    { token: login2.data.token },
  );
  assert.equal(foreignReport.status, 403);
});

test("unknown route 404, wrong method 405, dashboard served", async (t) => {
  const base = await startServer(t);

  const missing = await call(base, "GET", "/no-such-route");
  assert.equal(missing.status, 404);

  const wrongMethod = await call(base, "DELETE", "/login", { body: {} });
  assert.equal(wrongMethod.status, 405);

  const page = await fetch(base + "/");
  assert.equal(page.status, 200);
  const html = await page.text();
  assert.ok(html.includes('dir="rtl"'));
});
