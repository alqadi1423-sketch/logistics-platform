import assert from "node:assert/strict";
import { mkdtempSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createApp } from "../src/server.ts";
import {
  LogNotificationProvider,
  renderNotification,
  type NotificationMessage,
} from "../src/notifications.ts";

async function startServer(t: any, options: any = {}): Promise<any> {
  const app = createApp({
    serviceOptions: { confirmationCodeGen: () => "123456" },
    ...options,
  });
  await new Promise<void>((resolve) => app.server.listen(0, resolve));
  t.after(() => app.close());
  return { app, base: `http://127.0.0.1:${app.server.address().port}` };
}

async function call(
  base: string,
  method: string,
  path: string,
  options: {
    token?: string;
    body?: unknown;
    headers?: Record<string, string>;
  } = {},
): Promise<{ status: number; data: any; headers: Headers }> {
  const res = await fetch(base + path, {
    method,
    headers: {
      "content-type": "application/json",
      ...(options.token ? { authorization: `Bearer ${options.token}` } : {}),
      ...(options.headers ?? {}),
    },
    body: options.body === undefined ? undefined : JSON.stringify(options.body),
  });
  const data = await res.json().catch(() => ({}));
  return { status: res.status, data, headers: res.headers };
}

async function setupMerchant(base: string): Promise<any> {
  const boot = await call(base, "POST", "/bootstrap", {
    body: { name: "Admin", email: "admin@example.com" },
  });
  const adminToken = boot.data.token;
  const merchant = await call(base, "POST", "/merchants", {
    token: adminToken,
    body: { name: "Store" },
  });
  const merchantId = merchant.data.merchant.id;
  const manager = await call(base, "POST", `/merchants/${merchantId}/users`, {
    token: adminToken,
    body: { name: "Manager", email: "manager@example.com", role: "merchant_manager" },
  });
  const managerToken = (
    await call(base, "POST", "/login", { body: { accessKey: manager.data.accessKey } })
  ).data.token;
  const mkDriver = async (email: string) => {
    const res = await call(base, "POST", `/merchants/${merchantId}/drivers`, {
      token: managerToken,
      body: { name: email, email, phone: "0500000000" },
    });
    const login = await call(base, "POST", "/login", {
      body: { userId: res.data.driver.userId, accessKey: res.data.accessKey },
    });
    return { driver: res.data.driver, token: login.data.token };
  };
  const driver1 = await mkDriver("driver1@example.com");
  const driver2 = await mkDriver("driver2@example.com");
  return { merchantId, managerToken, driver1, driver2 };
}

async function createOrder(
  base: string,
  ctx: any,
  extra: Record<string, unknown> = {},
): Promise<any> {
  const res = await call(base, "POST", `/merchants/${ctx.merchantId}/orders`, {
    token: ctx.managerToken,
    body: {
      customerName: "Customer",
      customerPhone: "0511111111",
      pickupAddress: "Warehouse",
      dropoffAddress: "Home",
      items: [{ description: "Box", quantity: 1 }],
      codAmountMinor: 15000,
      ...extra,
    },
  });
  assert.equal(res.status, 201, JSON.stringify(res.data));
  return res.data.order;
}

async function driveToInTransit(base: string, ctx: any, order: any, who: any) {
  const path = `/merchants/${ctx.merchantId}/orders/${order.id}`;
  await call(base, "POST", `${path}/assign`, {
    token: ctx.managerToken,
    body: { driverId: who.driver.id },
  });
  for (const to of ["picked_up", "in_transit"]) {
    const res = await call(base, "POST", `${path}/status`, {
      token: who.token,
      body: { to },
    });
    assert.equal(res.status, 200, JSON.stringify(res.data));
  }
  return path;
}

// Minimal valid 1x1 PNG and a tiny JPEG header payload.
const PNG_1PX =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8Xw8AAwMCAO+ip1sAAAAASUVORK5CYII=";
const JPEG_BYTES = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 16, 74, 70, 73, 70, 0, 1]);

test("driver today: only own orders, with distance and navigation links", async (t) => {
  const { base } = await startServer(t);
  const ctx = await setupMerchant(base);
  const mine = await createOrder(base, ctx, {
    dropoffLocation: { lat: 24.7136, lng: 46.6753 },
  });
  const theirs = await createOrder(base, ctx);
  await driveToInTransit(base, ctx, mine, ctx.driver1);
  await call(base, "POST", `/merchants/${ctx.merchantId}/orders/${theirs.id}/assign`, {
    token: ctx.managerToken,
    body: { driverId: ctx.driver2.driver.id },
  });

  // Location off by default: sending location is refused.
  const refused = await call(base, "POST", "/driver/location", {
    token: ctx.driver1.token,
    body: { lat: 24.7, lng: 46.66 },
  });
  assert.equal(refused.status, 403);

  await call(base, "POST", "/driver/location-sharing", {
    token: ctx.driver1.token,
    body: { enabled: true },
  });
  const located = await call(base, "POST", "/driver/location", {
    token: ctx.driver1.token,
    body: { lat: 24.7, lng: 46.66 },
  });
  assert.equal(located.status, 200);

  const today = await call(base, "GET", "/driver/today", {
    token: ctx.driver1.token,
  });
  assert.equal(today.status, 200);
  assert.equal(today.data.orders.length, 1);
  assert.equal(today.data.orders[0].id, mine.id);
  assert.ok(today.data.orders[0].distanceMeters > 0);
  assert.ok(today.data.orders[0].navigationUrl.includes("destination=24.7136,46.6753"));
  assert.equal(today.data.driver.locationSharing, true);

  // Manager reads last location + age; the other driver cannot.
  const locPath = `/merchants/${ctx.merchantId}/drivers/${ctx.driver1.driver.id}/location`;
  const byManager = await call(base, "GET", locPath, { token: ctx.managerToken });
  assert.equal(byManager.status, 200);
  assert.equal(byManager.data.location.lat, 24.7);
  assert.ok(byManager.data.ageSeconds >= 0);
  const byOther = await call(base, "GET", locPath, { token: ctx.driver2.token });
  assert.equal(byOther.status, 403);

  // Manager is not a driver.
  const managerToday = await call(base, "GET", "/driver/today", {
    token: ctx.managerToken,
  });
  assert.equal(managerToday.status, 403);
});

test("coordinates validation over HTTP", async (t) => {
  const { base } = await startServer(t);
  const ctx = await setupMerchant(base);
  for (const dropoffLocation of [
    { lat: 91, lng: 0 },
    { lat: 24.7 },
    { lat: 24.7, lng: 46.6, altitude: 5 },
  ]) {
    const res = await call(base, "POST", `/merchants/${ctx.merchantId}/orders`, {
      token: ctx.managerToken,
      body: {
        customerName: "C",
        customerPhone: "0511111111",
        pickupAddress: "W",
        dropoffAddress: "H",
        items: [{ description: "Box", quantity: 1 }],
        dropoffLocation,
      },
    });
    assert.equal(res.status, 400, JSON.stringify(dropoffLocation));
  }
});

test("idempotency: replay returns stored response, no double COD; key reuse conflicts", async (t) => {
  const { base } = await startServer(t);
  const ctx = await setupMerchant(base);
  const order = await createOrder(base, ctx);
  const path = await driveToInTransit(base, ctx, order, ctx.driver1);
  const deliverBody = { proof: { type: "confirmation_code", code: "123456" } };
  const headers = { "idempotency-key": "offline-action-0001" };

  const first = await call(base, "POST", `${path}/deliver`, {
    token: ctx.driver1.token,
    body: deliverBody,
    headers,
  });
  assert.equal(first.status, 200);
  assert.equal(first.data.cod.collectedMinor, 15000);

  // Offline replay of the exact same action: same response, replay flag.
  const replay = await call(base, "POST", `${path}/deliver`, {
    token: ctx.driver1.token,
    body: deliverBody,
    headers,
  });
  assert.equal(replay.status, 200);
  assert.equal(replay.headers.get("idempotent-replay"), "true");
  assert.deepEqual(replay.data, first.data);

  // COD counted exactly once.
  const summary = await call(
    base,
    "GET",
    `/merchants/${ctx.merchantId}/drivers/${ctx.driver1.driver.id}/cod-summary`,
    { token: ctx.managerToken },
  );
  assert.equal(summary.data.summary.outstandingMinor, 15000);

  // Same key, different request: clear conflict, nothing executed.
  const conflict = await call(base, "POST", `${path}/deliver`, {
    token: ctx.driver1.token,
    body: { proof: { type: "confirmation_code", code: "123456" }, collectedMinor: 1, allowPartial: true },
    headers,
  });
  assert.equal(conflict.status, 409);

  // Without a key, a second delivery is rejected as before.
  const again = await call(base, "POST", `${path}/deliver`, {
    token: ctx.driver1.token,
    body: deliverBody,
  });
  assert.equal(again.status, 400);
});

test("photo proof: upload validated, stored hashed, served only to authorized", async (t) => {
  const proofsDir = mkdtempSync(join(tmpdir(), "proofs-test-"));
  const { base } = await startServer(t, { proofsDir });
  const ctx = await setupMerchant(base);

  // Wrong magic bytes for the declared type.
  const order1 = await createOrder(base, ctx);
  const path1 = await driveToInTransit(base, ctx, order1, ctx.driver1);
  const fake = await call(base, "POST", `${path1}/deliver`, {
    token: ctx.driver1.token,
    body: {
      proof: {
        type: "photo",
        photoBase64: Buffer.from("not an image at all").toString("base64"),
        photoContentType: "image/png",
      },
    },
  });
  assert.equal(fake.status, 400);

  // Oversized photo (valid JPEG magic, > 1.5MB decoded).
  const big = Buffer.concat([JPEG_BYTES, Buffer.alloc(1_600_000, 1)]);
  const oversized = await call(base, "POST", `${path1}/deliver`, {
    token: ctx.driver1.token,
    body: {
      proof: {
        type: "photo",
        photoBase64: big.toString("base64"),
        photoContentType: "image/jpeg",
      },
    },
  });
  assert.equal(oversized.status, 413);

  // Valid PNG delivers; file stored under a content-hash name.
  const delivered = await call(base, "POST", `${path1}/deliver`, {
    token: ctx.driver1.token,
    body: {
      proof: { type: "photo", photoBase64: PNG_1PX, photoContentType: "image/png" },
    },
  });
  assert.equal(delivered.status, 200, JSON.stringify(delivered.data));
  assert.match(delivered.data.proof.photoRef, /^proofs\/[a-f0-9]{64}\.png$/);
  assert.equal(readdirSync(proofsDir).length, 1);

  // Manager and the assigned driver can fetch it; another driver cannot.
  const photoPath = `${path1}/proof-photo`;
  const byManager = await fetch(base + photoPath, {
    headers: { authorization: `Bearer ${ctx.managerToken}` },
  });
  assert.equal(byManager.status, 200);
  assert.equal(byManager.headers.get("content-type"), "image/png");
  assert.ok((await byManager.arrayBuffer()).byteLength > 0);

  const byOther = await fetch(base + photoPath, {
    headers: { authorization: `Bearer ${ctx.driver2.token}` },
  });
  assert.equal(byOther.status, 403);

  const anonymous = await fetch(base + photoPath);
  assert.equal(anonymous.status, 401);
});

test("notifications: Arabic templates, fake provider drain, log redaction", async (t) => {
  const sent: NotificationMessage[] = [];
  const fakeProvider = {
    name: "fake",
    async send(message: NotificationMessage) {
      sent.push(message);
    },
  };
  const { app, base } = await startServer(t, {
    notificationProvider: fakeProvider,
    publicBaseUrl: "https://example.com",
  });
  const ctx = await setupMerchant(base);
  const order = await createOrder(base, ctx);
  const path = await driveToInTransit(base, ctx, order, ctx.driver1);
  await call(base, "POST", `${path}/deliver`, {
    token: ctx.driver1.token,
    body: { proof: { type: "confirmation_code", code: "123456" } },
  });

  assert.ok(app.notifications, "worker created with injected provider");
  const result = await app.notifications.drainOnce();
  assert.equal(result.failed, 0);
  assert.ok(result.sent >= 5);

  const created = sent.find((m) => m.templateKey === "order_new");
  assert.ok(created);
  assert.equal(created.recipientPhone, "0511111111");
  assert.ok(created.text.includes("رمز تأكيد الاستلام: 123456"));
  assert.ok(created.text.includes(`https://example.com/track/${order.trackingToken}`));

  const inTransit = sent.find((m) => m.templateKey === "order_in_transit");
  assert.ok(inTransit?.text.includes("في الطريق"));
  const merchantAlert = sent.find(
    (m) => m.recipientType === "merchant" && m.templateKey === "order_delivered",
  );
  assert.ok(merchantAlert);
  assert.ok(!merchantAlert.text.includes("123456"));

  // Second drain: nothing left pending.
  const again = await app.notifications.drainOnce();
  assert.equal(again.attempted, 0);

  // Log provider redacts code + token from its log line.
  const lines: string[] = [];
  const logProvider = new LogNotificationProvider((line) => lines.push(line));
  await logProvider.send(created);
  assert.ok(!lines[0].includes("123456"));
  assert.ok(!lines[0].includes(order.trackingToken));
  assert.ok(lines[0].includes("[redacted]"));

  // Template rendering for failed delivery (customer wording).
  const failedText = renderNotification(
    {
      id: "n1",
      merchantId: ctx.merchantId,
      orderId: order.id,
      recipientType: "customer",
      templateKey: "order_failed",
      payload: { status: "failed" },
      status: "pending",
      attempts: 0,
      lastError: null,
      createdAt: new Date().toISOString(),
      sentAt: null,
    },
    { merchantName: "Store" },
  );
  assert.ok(failedText.includes("تعذر التسليم"));
});

test("tracking page: HTML for browsers, JSON for API clients, no leaks", async (t) => {
  const { base } = await startServer(t);
  const ctx = await setupMerchant(base);
  const order = await createOrder(base, ctx);
  await driveToInTransit(base, ctx, order, ctx.driver1);

  const page = await fetch(`${base}/track/${order.trackingToken}`, {
    headers: { accept: "text/html,application/xhtml+xml" },
  });
  assert.equal(page.status, 200);
  assert.match(page.headers.get("content-type") ?? "", /text\/html/);
  const html = await page.text();
  assert.ok(html.includes("/track.js"));
  assert.ok(!html.includes("Customer"));
  assert.ok(!html.includes("0511111111"));

  const json = await call(base, "GET", `/track/${order.trackingToken}`, {
    headers: { accept: "application/json" },
  });
  assert.equal(json.status, 200);
  assert.equal(json.data.tracking.status, "in_transit");
  assert.ok(!JSON.stringify(json.data).includes("0511111111"));

  // Driver page and assets are served same-origin.
  for (const path of ["/driver", "/driver.js", "/track.js"]) {
    const res = await fetch(base + path);
    assert.equal(res.status, 200, path);
    const text = await res.text();
    assert.ok(!text.includes("unsafe-inline"), path);
  }
  const driverPage = await (await fetch(base + "/driver")).text();
  assert.ok(driverPage.includes("مهامي اليوم"));
});
