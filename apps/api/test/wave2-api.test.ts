import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { test } from "node:test";
import { createApp } from "../src/server.ts";
import { AuthStore } from "../src/auth.ts";

async function start(t: any, options: any = {}) {
  const app = createApp({
    webhookResolver: async () => ["93.184.216.34"],
    rateLimits: { login: { limit: 1000, windowMs: 60000 } },
    ...options,
  });
  await new Promise<void>((r) => app.server.listen(0, r));
  t.after(() => app.close());
  return { app, base: `http://127.0.0.1:${app.server.address().port}` };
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
  return { status: res.status, data, text, headers: res.headers };
}
async function setup(base: string) {
  const boot = await call(base, "POST", "/bootstrap", undefined, { name: "Admin", email: "admin@x.com" });
  const admin = boot.data.token;
  const m = await call(base, "POST", "/merchants", admin, { name: "Store" });
  const merchantId = m.data.merchant.id;
  const u = await call(base, "POST", `/merchants/${merchantId}/users`, admin, { name: "Mgr", email: "mgr@x.com", role: "merchant_manager" });
  const login = await call(base, "POST", "/login", undefined, { accessKey: u.data.accessKey });
  return { admin, merchantId, manager: login.data.token };
}
const orderBody = (n: number) => ({
  customerName: `C${n}`, customerPhone: "0500000000", pickupAddress: "A", dropoffAddress: "B",
  items: [{ description: "x", quantity: 1 }], codAmountMinor: 1000,
});

test("wave2 API: metrics, zones, scheduling, pagination, bulk assign", async (t) => {
  const { base } = await start(t, { metricsToken: "metrics-secret" });
  const { merchantId, manager } = await setup(base);
  const noTok = await call(base, "GET", "/metrics");
  assert.equal(noTok.status, 401);
  const metrics = await call(base, "GET", "/metrics", "metrics-secret");
  assert.equal(metrics.status, 200);
  assert.match(metrics.text, /http_requests_total/);
  const zone = await call(base, "POST", `/merchants/${merchantId}/zones`, manager, { name: "شمال الرياض" });
  assert.equal(zone.status, 201, JSON.stringify(zone.data));
  const driver = await call(base, "POST", `/merchants/${merchantId}/drivers`, manager, {
    name: "D", email: "d@x.com", phone: "0500000000", maxActiveOrders: 1, zoneIds: [zone.data.zone.id],
  });
  assert.equal(driver.status, 201, JSON.stringify(driver.data));
  const driverId = driver.data.driver.id;
  const o1 = await call(base, "POST", `/merchants/${merchantId}/orders`, manager, {
    ...orderBody(1), zoneId: zone.data.zone.id, priority: "high",
    deliveryWindowStart: "2026-12-15T08:00:00.000Z", deliveryWindowEnd: "2026-12-15T12:00:00.000Z",
    slaDueAt: "2026-12-15T12:00:00.000Z",
  });
  assert.equal(o1.status, 201, JSON.stringify(o1.data));
  assert.equal(o1.data.order.orderNumber, 1);
  await call(base, "POST", `/merchants/${merchantId}/orders`, manager, orderBody(2));
  const page1 = await call(base, "GET", `/merchants/${merchantId}/orders?limit=1`, manager);
  assert.equal(page1.data.orders.length, 1);
  assert.ok(page1.data.nextCursor);
  const page2 = await call(base, "GET", `/merchants/${merchantId}/orders?limit=1&cursor=${encodeURIComponent(page1.data.nextCursor)}`, manager);
  assert.equal(page2.data.orders.length, 1);
  assert.notEqual(page1.data.orders[0].id, page2.data.orders[0].id);
  const bulk = await call(base, "POST", `/merchants/${merchantId}/orders/bulk-assign`, manager, {
    assignments: [
      { orderId: o1.data.order.id, driverId },
      { orderId: page2.data.orders[0].id, driverId },
    ],
  });
  assert.equal(bulk.status, 200, JSON.stringify(bulk.data));
  assert.equal(bulk.data.results.filter((r: any) => r.ok).length, 1, "capacity 1 enforced");
});

test("wave2 API: api-key expiry/rotation, webhook secret encrypted+rotation, audit/data routes", async (t) => {
  const key = randomBytes(32).toString("base64");
  const { app, base } = await start(t, { webhookSecretEncryptionKey: key });
  const { merchantId, manager } = await setup(base);
  const created = await call(base, "POST", `/merchants/${merchantId}/api-keys`, manager, {
    name: "store", scopes: ["orders:read"], expiresInDays: 30,
  });
  assert.equal(created.status, 201, JSON.stringify(created.data));
  assert.ok(created.data.apiKey.expiresAt);
  const oldSecret = created.data.secret;
  const rotated = await call(base, "POST", `/merchants/${merchantId}/api-keys/${created.data.apiKey.id}/rotate`, manager, {});
  assert.equal(rotated.status, 200, JSON.stringify(rotated.data));
  const oldUse = await call(base, "GET", `/merchants/${merchantId}/orders`, oldSecret);
  assert.equal(oldUse.status, 401);
  const newUse = await call(base, "GET", `/merchants/${merchantId}/orders`, rotated.data.secret);
  assert.equal(newUse.status, 200);

  const wh = await call(base, "POST", `/merchants/${merchantId}/webhooks`, manager, {
    url: "https://example.com/hook", events: ["order.created"],
  });
  assert.equal(wh.status, 201, JSON.stringify(wh.data));
  const stored = await app.repo.getWebhookEndpoint(wh.data.webhook.id);
  assert.notEqual(stored.secret, wh.data.secret, "stored encrypted at rest");
  assert.ok(!stored.secret.includes(wh.data.secret));
  const whRot = await call(base, "POST", `/merchants/${merchantId}/webhooks/${wh.data.webhook.id}/rotate-secret`, manager, {});
  assert.equal(whRot.status, 200, JSON.stringify(whRot.data));
  assert.notEqual(whRot.data.secret, wh.data.secret);

  const verify = await call(base, "GET", `/merchants/${merchantId}/audit/verify`, manager);
  assert.equal(verify.data.verification.valid, true);
  const dr = await call(base, "POST", `/merchants/${merchantId}/data-requests`, manager, {
    type: "export", subjectRef: "customer:0500000000",
  });
  assert.equal(dr.status, 201, JSON.stringify(dr.data));
  const purge = await call(base, "POST", `/merchants/${merchantId}/retention-purge`, manager, {});
  assert.equal(purge.status, 200, JSON.stringify(purge.data));
  assert.equal(purge.data.dryRun, true);
});

test("wave2 auth: lockout after 8 failures, common password rejected", async () => {
  const auth = new AuthStore();
  await auth.setPassword("u1", "correct-horse-9");
  for (let i = 0; i < 8; i++) assert.equal(await auth.verifyPassword("u1", "wrong-password-1"), false);
  assert.equal(auth.loginLockStatus("u1").locked, true);
  assert.equal(await auth.verifyPassword("u1", "correct-horse-9"), false, "locked even with correct password");
  auth.clearLoginLockout("u1");
  assert.equal(await auth.verifyPassword("u1", "correct-horse-9"), true);
  assert.throws(() => AuthStore.validatePassword("password123"));
  auth.close();
});
