import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { test } from "node:test";
import { HttpMatrixDistanceProvider } from "../../../packages/domain/src/distance.ts";
import { createApp } from "../src/server.ts";

/**
 * Wave 9 routes: geofence arrival + settings, location history,
 * timeline verify, consumer inbox, distance-provider status.
 */
async function start(t: any) {
  const app = createApp({
    rateLimits: { login: { limit: 1000, windowMs: 60000 } },
    paymentProvider: "generic",
    paymentWebhookSecret: "test-webhook-secret-123456",
    serviceOptions: {
      confirmationCodeGen: () => "123456",
      distanceProvider: new HttpMatrixDistanceProvider({
        baseUrl: "https://router.example.com/secret-path",
        style: "osrm",
        apiKey: "super-secret-key",
      }),
    },
  });
  await new Promise<void>((r) => app.server.listen(0, r));
  t.after(() => app.close());
  return { app, base: `http://127.0.0.1:${app.server.address().port}` };
}

async function call(
  base: string, method: string, path: string,
  token?: string, body?: unknown, headers: Record<string, string> = {},
) {
  const res = await fetch(base + path, {
    method,
    headers: {
      "content-type": "application/json",
      ...(token ? { authorization: `Bearer ${token}` } : {}),
      ...headers,
    },
    body: body === undefined ? undefined
      : typeof body === "string" ? body : JSON.stringify(body),
  });
  const text = await res.text();
  let data: any = {};
  try { data = JSON.parse(text); } catch { data = { text }; }
  return { status: res.status, data, text };
}

test("wave9 routes: geofence, history, timeline verify, inbox, distance provider", async (t) => {
  const { app, base } = await start(t);
  const boot = await call(base, "POST", "/bootstrap", undefined, {
    name: "Admin", email: "admin@x.com",
  });
  assert.equal(boot.status, 201, boot.text);
  const admin = boot.data.token;
  const m = await call(base, "POST", "/merchants", admin, { name: "Store" });
  const merchantId = m.data.merchant.id;
  const mkUser = async (email: string, role: string) => {
    const res = await call(base, "POST", `/merchants/${merchantId}/users`, admin, {
      name: email, email, role,
    });
    assert.equal(res.status, 201, res.text);
    const login = await call(base, "POST", "/login", undefined, {
      accessKey: res.data.accessKey,
    });
    return login.data.token;
  };
  const manager = await mkUser("mgr@x.com", "merchant_manager");
  const staff = await mkUser("staff@x.com", "merchant_staff");
  const driverRes = await call(base, "POST", `/merchants/${merchantId}/drivers`, manager, {
    name: "Driver", email: "driver@x.com", phone: "0500000001",
  });
  assert.equal(driverRes.status, 201, driverRes.text);
  const driverId = driverRes.data.driver.id;
  const driver = (await call(base, "POST", "/login", undefined, {
    userId: driverRes.data.driver.userId, accessKey: driverRes.data.accessKey,
  })).data.token;

  // Settings: proposal default 150; manager can set 0 (off) and back.
  const settings = await call(base, "GET", `/merchants/${merchantId}/settings`, manager);
  assert.equal(settings.data.geofenceRadiusMeters, 150);
  const badRadius = await call(base, "POST", `/merchants/${merchantId}/settings`, manager, {
    geofenceRadiusMeters: -5,
  });
  assert.equal(badRadius.status, 400, badRadius.text);

  // Distance provider: exact shape, no URL/key, driver refused.
  const dp = await call(base, "GET", `/merchants/${merchantId}/distance-provider`, staff);
  assert.equal(dp.status, 200, dp.text);
  assert.deepEqual(dp.data, { provider: "http-matrix", configured: true, style: "osrm" });
  assert.ok(!dp.text.includes("secret"));
  assert.equal(
    (await call(base, "GET", `/merchants/${merchantId}/distance-provider`, driver)).status,
    403,
  );

  // Order in transit with dropoff coords; driver ping near it arrives once.
  const order = await call(base, "POST", `/merchants/${merchantId}/orders`, manager, {
    customerName: "C", customerPhone: "0500000000",
    pickupAddress: "Store", dropoffAddress: "Home",
    dropoffLocation: { lat: 24.7136, lng: 46.6753 },
    items: [{ description: "Box", quantity: 1 }], codAmountMinor: 1000,
  });
  assert.equal(order.status, 201, order.text);
  const orderId = order.data.order.id;
  const orderPath = `/merchants/${merchantId}/orders/${orderId}`;
  await call(base, "POST", `${orderPath}/assign`, manager, { driverId });
  for (const to of ["picked_up", "in_transit"]) {
    const res = await call(base, "POST", `${orderPath}/status`, driver, { to });
    assert.equal(res.status, 200, res.text);
  }
  await call(base, "POST", "/driver/location-sharing", driver, { enabled: true });
  const ping = await call(base, "POST", "/driver/location", driver, {
    lat: 24.714, lng: 46.6756,
  });
  assert.equal(ping.status, 200, ping.text);
  assert.equal(ping.data.location.geofenceArrivals.length, 1);
  assert.equal(ping.data.location.geofenceArrivals[0].orderId, orderId);
  const ping2 = await call(base, "POST", "/driver/location", driver, {
    lat: 24.7136, lng: 46.6753,
  });
  assert.deepEqual(ping2.data.location.geofenceArrivals, []);
  const detail = await call(base, "GET", orderPath, manager);
  assert.equal(detail.data.geofenceArrivals.length, 1);
  assert.equal(detail.data.order.status, "in_transit");

  // Location history: manager + driver read, staff refused.
  const histPath = `/merchants/${merchantId}/drivers/${driverId}/location-history`;
  const history = await call(base, "GET", histPath, manager);
  assert.equal(history.status, 200, history.text);
  assert.ok(history.data.history.length >= 1);
  assert.equal((await call(base, "GET", histPath, driver)).status, 200);
  assert.equal((await call(base, "GET", histPath, staff)).status, 403);
  assert.equal((await call(base, "GET", `${histPath}?limit=501`, manager)).status, 400);

  // Timeline verify: manager only, consistent.
  const verify = await call(base, "GET", `${orderPath}/timeline/verify`, manager);
  assert.equal(verify.status, 200, verify.text);
  assert.equal(verify.data.verification.consistent, true);
  assert.equal(verify.data.verification.rebuiltStatus, "in_transit");
  assert.equal(
    (await call(base, "GET", `${orderPath}/timeline/verify`, staff)).status,
    403,
  );

  // Consumer inbox via the signed payment webhook: applied once,
  // redelivery recorded duplicate, manager-only list, no secrets.
  const adminId = (await call(base, "GET", "/me", admin)).data.user.id;
  const plan = await app.service.createPlan(adminId, {
    slug: "paid", name: "Paid", monthlyPriceMinor: 10000, currency: "SAR",
    pricePlaceholder: false,
    limits: { maxDrivers: null, maxOrdersPerMonth: null, maxStaffSeats: null },
  });
  await app.service.changePlan(adminId, merchantId, { planId: plan.id });
  const invoice = await app.service.generateInvoice(adminId, merchantId);
  const session = await call(
    base, "POST",
    `/merchants/${merchantId}/invoices/${invoice.id}/checkout-sessions`,
    manager, {},
  );
  assert.equal(session.status, 201, session.text);
  const secret = "test-webhook-secret-123456";
  const event = JSON.stringify({
    id: "evt-wave9", type: "payment.succeeded",
    checkoutSessionId: session.data.checkoutSession.id,
    amountMinor: invoice.totalMinor, currency: "SAR",
  });
  const ts = Math.floor(Date.now() / 1000);
  const headers = {
    "x-payment-signature":
      `t=${ts},v1=${createHmac("sha256", secret).update(`${ts}.${event}`).digest("hex")}`,
  };
  const paid = await call(base, "POST", "/payments/webhook", undefined, event, headers);
  assert.equal(paid.data.outcome, "applied", paid.text);
  const replay = await call(base, "POST", "/payments/webhook", undefined, event, headers);
  assert.equal(replay.data.duplicate, true);
  const inbox = await call(base, "GET", `/merchants/${merchantId}/consumer-inbox`, manager);
  assert.equal(inbox.status, 200, inbox.text);
  assert.deepEqual(
    inbox.data.entries.map((e: any) => e.status),
    ["processed", "duplicate"],
  );
  assert.ok(!inbox.text.includes(secret));
  assert.ok(!("payload" in inbox.data.entries[0]));
  assert.equal(
    (await call(base, "GET", `/merchants/${merchantId}/consumer-inbox`, staff)).status,
    403,
  );
  const dupOnly = await call(
    base, "GET", `/merchants/${merchantId}/consumer-inbox?status=duplicate`, manager,
  );
  assert.equal(dupOnly.data.entries.length, 1);
});
