import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { createApp } from "../src/server.ts";

/**
 * Wave 7 API: async gzip, batch labels, customer self-service via
 * tracking token (rate-limited), parcel/priced-item create,
 * return pickup workflow, /i18n.js serving.
 */

const root = join(dirname(fileURLToPath(import.meta.url)), "../../..");

async function start(t: any, options: any = {}) {
  const app = createApp({
    rateLimits: { login: { limit: 1000, windowMs: 60000 } },
    serviceOptions: { confirmationCodeGen: () => "123456" },
    ...options,
  });
  await new Promise<void>((r) => app.server.listen(0, r));
  t.after(() => app.close());
  return { app, base: `http://127.0.0.1:${app.server.address().port}` };
}
async function call(
  base: string, method: string, path: string, token?: string, body?: unknown,
  headers: Record<string, string> = {},
) {
  const res = await fetch(base + path, {
    method,
    headers: {
      "content-type": "application/json",
      ...(token ? { authorization: `Bearer ${token}` } : {}),
      ...headers,
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  let data: any = {};
  try { data = JSON.parse(text); } catch { data = { text }; }
  return { status: res.status, data, text, headers: res.headers };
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
  const login = async (email: string, password: string) =>
    (await call(base, "POST", "/login", undefined, { email, password })).data.token;
  return {
    admin, merchantId,
    driverId: drv.data.driver.id,
    manager: await login("mgr@x.com", "ManagerPass123!"),
    driver: await login("driver@x.com", "DriverPass123!"),
  };
}
function orderBody(extra: Record<string, unknown> = {}) {
  return {
    customerName: "Customer",
    customerPhone: "0555555555",
    pickupAddress: "Store",
    dropoffAddress: "Home",
    items: [{ description: "Box", quantity: 1 }],
    codAmountMinor: 10000,
    ...extra,
  };
}

test("async gzip: large body compressed off the sync path, round-trips", async (t) => {
  const source = readFileSync(join(root, "apps/api/src/server.ts"), "utf8");
  assert.ok(!/\bgzipSync\s*\(/.test(source), "sync gzip call must be gone (Wave 7)");
  assert.match(source, /gzipAsync/);
  const { base } = await start(t);
  const c = await setup(base);
  for (let i = 0; i < 30; i++) {
    const created = await call(
      base, "POST", `/merchants/${c.merchantId}/orders`, c.manager,
      orderBody({ dropoffAddress: `Home ${"x".repeat(200)} ${i}` }),
    );
    assert.equal(created.status, 201, JSON.stringify(created.data));
  }
  const res = await fetch(`${base}/merchants/${c.merchantId}/orders`, {
    headers: {
      authorization: `Bearer ${c.manager}`,
      "accept-encoding": "gzip",
    },
  });
  assert.equal(res.status, 200);
  assert.equal(res.headers.get("content-encoding"), "gzip");
  // fetch transparently decompresses; content-length is the
  // smaller on-the-wire (gzipped) length.
  const raw = Buffer.from(await res.arrayBuffer());
  assert.ok(Number(res.headers.get("content-length")) < raw.length);
  const parsed = JSON.parse(raw.toString("utf8"));
  assert.equal(parsed.orders.length, 30);
});

test("batch labels + parcel/priced create over HTTP", async (t) => {
  const { base } = await start(t);
  const c = await setup(base);
  const priced = await call(
    base, "POST", `/merchants/${c.merchantId}/orders`, c.manager,
    orderBody({
      items: [
        { description: "A", quantity: 2, unitAmountMinor: 3000 },
        { description: "B", quantity: 1, unitAmountMinor: 4000 },
      ],
      codAmountMinor: undefined,
      parcel: {
        lengthCm: 50, widthCm: 40, heightCm: 30,
        declaredValueMinor: 50000, fragile: true,
      },
    }),
  );
  assert.equal(priced.status, 201, JSON.stringify(priced.data));
  assert.equal(priced.data.order.codAmountMinor, 10000);
  assert.equal(priced.data.order.parcel.volumetricWeightGrams, 12000);
  assert.equal(priced.data.order.items[0].id, "item-1");
  const second = await call(
    base, "POST", `/merchants/${c.merchantId}/orders`, c.manager, orderBody(),
  );
  const batch = await call(
    base, "POST", `/merchants/${c.merchantId}/orders/labels`, c.manager,
    { orderIds: [priced.data.order.id, second.data.order.id, "nope"] },
  );
  assert.equal(batch.status, 200, JSON.stringify(batch.data));
  assert.equal(batch.data.labels.length, 2);
  assert.equal(batch.data.failures.length, 1);
  // Unknown parcel field rejected.
  const bad = await call(
    base, "POST", `/merchants/${c.merchantId}/orders`, c.manager,
    orderBody({ parcel: { weightKg: 3 } }),
  );
  assert.equal(bad.status, 400);
});

test("customer self-service: request, approve, rate limit, no PII", async (t) => {
  const { base } = await start(t, {
    rateLimits: {
      login: { limit: 1000, windowMs: 60000 },
      trackRequests: { limit: 3, windowMs: 60000 },
    },
  });
  const c = await setup(base);
  const created = await call(
    base, "POST", `/merchants/${c.merchantId}/orders`, c.manager, orderBody(),
  );
  const order = created.data.order;
  const token = order.trackingToken;
  assert.ok(token, "manager sees tracking token");
  const future = new Date(Date.now() + 24 * 3600_000);
  const startIso = future.toISOString();
  const endIso = new Date(future.getTime() + 2 * 3600_000).toISOString();
  const req = await call(base, "POST", `/track/${token}/requests`, undefined, {
    type: "reschedule",
    requestedWindowStart: startIso,
    requestedWindowEnd: endIso,
    note: "please",
  });
  assert.equal(req.status, 201, JSON.stringify(req.data));
  assert.equal(req.data.request.status, "pending");
  assert.ok(!JSON.stringify(req.data).includes("0555555555"));

  const queue = await call(
    base, "GET",
    `/merchants/${c.merchantId}/customer-requests?status=pending`,
    c.manager,
  );
  assert.equal(queue.data.customerRequests.length, 1);
  const decided = await call(
    base, "POST",
    `/merchants/${c.merchantId}/orders/${order.id}/customer-requests/${req.data.request.id}/decide`,
    c.manager, { decision: "approved" },
  );
  assert.equal(decided.status, 200, JSON.stringify(decided.data));
  assert.equal(decided.data.order.deliveryWindowStart, startIso);

  const tracking = await call(base, "GET", `/track/${token}`);
  assert.equal(tracking.data.tracking.customerRequests[0].status, "approved");
  assert.ok(!JSON.stringify(tracking.data).includes("0555555555"));

  // Rate limit: 3/hour bucket in this app; two more pass, then 429.
  for (const type of ["address_note", "delivery_instructions"]) {
    const ok = await call(base, "POST", `/track/${token}/requests`, undefined, {
      type, note: "note",
    });
    assert.equal(ok.status, 201, JSON.stringify(ok.data));
  }
  const limited = await call(
    base, "POST", `/track/${token}/requests`, undefined,
    { type: "address_note", note: "again" },
  );
  assert.equal(limited.status, 429);
});

test("return pickup workflow over HTTP + driver today", async (t) => {
  const { base } = await start(t);
  const c = await setup(base);
  const created = await call(
    base, "POST", `/merchants/${c.merchantId}/orders`, c.manager, orderBody(),
  );
  const orderId = created.data.order.id;
  const mid = c.merchantId;
  await call(base, "POST", `/merchants/${mid}/orders/${orderId}/assign`,
    c.manager, { driverId: c.driverId });
  for (const to of ["picked_up", "in_transit"]) {
    await call(base, "POST", `/merchants/${mid}/orders/${orderId}/status`,
      c.driver, { to });
  }
  const early = await call(
    base, "POST", `/merchants/${mid}/orders/${orderId}/return-pickup`,
    c.manager, {},
  );
  assert.equal(early.status, 400);
  assert.match(early.data.error.message, /delivered/);
  const delivered = await call(
    base, "POST", `/merchants/${mid}/orders/${orderId}/deliver`, c.driver,
    {
      proof: { type: "confirmation_code", code: "123456" },
      collectedMinor: 10000,
    },
  );
  assert.equal(delivered.status, 200, JSON.stringify(delivered.data));
  const pickup = await call(
    base, "POST", `/merchants/${mid}/orders/${orderId}/return-pickup`,
    c.manager, { driverId: c.driverId },
  );
  assert.equal(pickup.status, 201, JSON.stringify(pickup.data));
  assert.equal(pickup.data.return.pickupStatus, "assigned");
  const returnId = pickup.data.return.id;
  const today = await call(base, "GET", "/driver/today", c.driver);
  assert.equal(today.data.returnPickups.length, 1);
  const collected = await call(
    base, "POST",
    `/merchants/${mid}/returns/${returnId}/collect-pickup`, c.driver,
    { conditionNote: "Sealed" },
  );
  assert.equal(collected.data.return.pickupStatus, "picked_up");
  const received = await call(
    base, "POST", `/merchants/${mid}/returns/${returnId}/confirm`,
    c.manager, {},
  );
  assert.equal(received.data.return.pickupStatus, "received");
  const inspected = await call(
    base, "POST", `/merchants/${mid}/returns/${returnId}/inspect`,
    c.manager,
    { outcome: "restock", itemsReceived: [{ itemId: "item-1", quantity: 1 }] },
  );
  assert.equal(inspected.status, 200, JSON.stringify(inspected.data));
  assert.equal(inspected.data.return.pickupStatus, "inspected");
  assert.equal(inspected.data.return.disposition, "restock");
});

test("i18n asset served; driver/track pages reference it", async (t) => {
  const { base } = await start(t);
  const res = await fetch(`${base}/i18n.js`);
  assert.equal(res.status, 200);
  const body = await res.text();
  assert.match(body, /window\.I18N/);
  for (const page of ["/driver", "/track/some-token"]) {
    const pageRes = await fetch(base + page, {
      headers: { accept: "text/html" },
    });
    assert.equal(pageRes.status, 200, page);
    assert.match(await pageRes.text(), /\/i18n\.js/);
  }
});
