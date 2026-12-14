import assert from "node:assert/strict";
import { test } from "node:test";
import { createApp } from "../src/server.ts";

/** Wave 8 routes: sync conflicts, money verify, usage ledger. */
async function start(t: any) {
  const app = createApp({
    rateLimits: { login: { limit: 1000, windowMs: 60000 } },
    serviceOptions: { confirmationCodeGen: () => "123456" },
  });
  await new Promise<void>((r) => app.server.listen(0, r));
  t.after(() => app.close());
  return `http://127.0.0.1:${app.server.address().port}`;
}
async function call(base: string, method: string, path: string, token?: string, body?: unknown) {
  const res = await fetch(base + path, {
    method,
    headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  let data: any = {};
  try { data = JSON.parse(text); } catch { data = { text }; }
  return { status: res.status, data, text };
}

test("wave8 routes: usage, money verify, sync conflict surfacing", async (t) => {
  const base = await start(t);
  const boot = await call(base, "POST", "/bootstrap", undefined, {
    name: "Admin", email: "admin@x.com", password: "AdminPass123!",
  });
  assert.equal(boot.status, 201, boot.text);
  const m = await call(base, "POST", "/merchants", boot.data.token, { name: "Store" });
  const merchantId = m.data.merchant.id;
  const user = await call(base, "POST", `/merchants/${merchantId}/users`, boot.data.token, {
    name: "Mgr", email: "mgr@x.com", role: "merchant_manager", password: "ManagerPass123!",
  });
  assert.equal(user.status, 201, user.text);
  const login = await call(base, "POST", "/login", undefined, { email: "mgr@x.com", password: "ManagerPass123!" });
  const mgr = login.data.token;

  const order = await call(base, "POST", `/merchants/${merchantId}/orders`, mgr, {
    customerName: "C", customerPhone: "0500000000", pickupAddress: "Store", dropoffAddress: "Home", items: [{ description: "Box", quantity: 1 }], codAmountMinor: 1000,
  });
  assert.equal(order.status, 201, order.text);
  const orderId = order.data.order.id;

  const usage = await call(base, "GET", `/merchants/${merchantId}/usage/recompute`, mgr);
  assert.equal(usage.status, 200, usage.text);
  assert.equal(usage.data.usage.ordersThisPeriod, 1);
  const events = await call(base, "GET", `/merchants/${merchantId}/usage-events`, mgr);
  assert.ok(events.data.events.some((e: any) => e.type === "order_created"));
  const backfill = await call(base, "POST", `/merchants/${merchantId}/usage-events/backfill`, mgr, {});
  assert.equal(backfill.status, 200, backfill.text);
  assert.equal(backfill.data.inserted, 0);

  const verify = await call(base, "GET", `/merchants/${merchantId}/money-ledger/verify`, mgr);
  assert.equal(verify.status, 200, verify.text);
  assert.equal(verify.data.verification.healthy, true);

  // Stale expected status surfaces a conflict instead of silent apply.
  const stale = await call(base, "POST", `/merchants/${merchantId}/orders/${orderId}/status`, mgr, {
    to: "assigned", expectedStatus: "delivered", clientActionId: "act-1",
  });
  assert.equal(stale.status, 409, stale.text);
  const conflicts = await call(base, "GET", `/merchants/${merchantId}/sync-conflicts?status=open`, mgr);
  assert.equal(conflicts.status, 200, conflicts.text);
  assert.equal(conflicts.data.conflicts.length, 1);
  const resolved = await call(base, "POST",
    `/merchants/${merchantId}/sync-conflicts/${conflicts.data.conflicts[0].id}/resolve`, mgr,
    { resolution: "accept_server" });
  assert.equal(resolved.status, 200, resolved.text);
  assert.equal(resolved.data.conflict.status, "resolved");
});
