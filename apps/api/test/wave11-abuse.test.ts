import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { request } from "node:http";
import { test } from "node:test";
import { createApp } from "../src/server.ts";

/**
 * Wave 11 abuse cases for the newest surfaces (Wave 10 analytics,
 * mapped import, generic consumer inbox, driver PWA assets).
 * Asserts the secure behaviour an attacker probing these endpoints
 * must meet: tenant isolation, role gates, bounded windows/bodies,
 * no injection, no formula execution on re-export, replay safety,
 * and no static-asset path traversal. Harness copied minimally
 * from wave10-api.test.ts (test files do not export helpers).
 */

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
  return { status: res.status, data, text, headers: res.headers };
}

/** Raw request: fetch/URL would normalize dot segments client-side. */
function rawGet(base: string, path: string) {
  const url = new URL(base);
  return new Promise<{ status: number; text: string; headers: any }>(
    (resolve, reject) => {
      const req = request(
        { host: url.hostname, port: url.port, path, method: "GET" },
        (res) => {
          const chunks: Buffer[] = [];
          res.on("data", (c) => chunks.push(c));
          res.on("end", () => resolve({
            status: res.statusCode ?? 0,
            text: Buffer.concat(chunks).toString("utf8"),
            headers: res.headers,
          }));
        },
      );
      req.on("error", reject);
      req.end();
    },
  );
}

async function setup(t: any, options: any = {}) {
  const { app, base } = await start(t, options);
  const boot = await call(base, "POST", "/bootstrap", undefined, {
    name: "Admin", email: "admin@x.com",
  });
  assert.equal(boot.status, 201, boot.text);
  const admin = boot.data.token;
  const mkMerchant = async (name: string, tag: string) => {
    const m = await call(base, "POST", "/merchants", admin, { name });
    assert.equal(m.status, 201, m.text);
    const merchantId = m.data.merchant.id;
    const mkUser = async (role: string) => {
      const res = await call(
        base, "POST", `/merchants/${merchantId}/users`, admin,
        { name: role, email: `${tag}-${role}@x.com`, role },
      );
      assert.equal(res.status, 201, res.text);
      const login = await call(base, "POST", "/login", undefined, {
        accessKey: res.data.accessKey,
      });
      assert.equal(login.status, 200, login.text);
      return login.data.token as string;
    };
    return { merchantId, mkUser };
  };
  const a = await mkMerchant("Store A", "a");
  const b = await mkMerchant("Store B", "b");
  const manager = await a.mkUser("merchant_manager");
  const staff = await a.mkUser("merchant_staff");
  const otherManager = await b.mkUser("merchant_manager");
  const driverRes = await call(
    base, "POST", `/merchants/${a.merchantId}/drivers`, manager,
    { name: "Driver", email: "driver@x.com", phone: "0500000000" },
  );
  assert.equal(driverRes.status, 201, driverRes.text);
  const driverLogin = await call(base, "POST", "/login", undefined, {
    accessKey: driverRes.data.accessKey,
  });
  assert.equal(driverLogin.status, 200, driverLogin.text);
  return {
    app, base, admin,
    merchantId: a.merchantId, otherId: b.merchantId,
    manager, staff, otherManager,
    driver: driverLogin.data.token as string,
    driverId: driverRes.data.driver.id as string,
  };
}

const orderBody = (phone = "0551111111") => ({
  customerName: "Sara", customerPhone: phone,
  pickupAddress: "Store", dropoffAddress: "Home",
  items: [{ description: "Box", quantity: 1 }], codAmountMinor: 1000,
});

test("abuse analytics: tenant/role gates, window cap, injection, fixture correctness", async (t) => {
  const c = await setup(t);
  const mp = (p: string) => `/merchants/${c.merchantId}${p}`;

  // Fixture: two orders, distinct customers; one delivered.
  const o1 = await call(c.base, "POST", mp("/orders"), c.manager, orderBody());
  assert.equal(o1.status, 201, o1.text);
  const o2 = await call(
    c.base, "POST", mp("/orders"), c.manager, orderBody("0552222222"),
  );
  assert.equal(o2.status, 201, o2.text);
  const orderId = o1.data.order.id;
  for (const [path, token, body] of [
    [mp(`/orders/${orderId}/assign`), c.manager, { driverId: c.driverId }],
    [mp(`/orders/${orderId}/status`), c.driver, { to: "picked_up" }],
    [mp(`/orders/${orderId}/status`), c.driver, { to: "in_transit" }],
    [mp(`/orders/${orderId}/deliver`), c.driver, {
      proof: { type: "confirmation_code", code: "123456" },
      collectedMinor: 1000,
    }],
  ] as const) {
    const res = await call(c.base, "POST", path, token, body);
    assert.equal(res.status, 200, `${path}: ${res.text}`);
  }

  const day = 24 * 3600 * 1000;
  const from = new Date(Date.now() - day).toISOString();
  const to = new Date(Date.now() + day).toISOString();
  const ok = await call(
    c.base, "GET",
    mp(`/analytics?from=${encodeURIComponent(from)}&to=${encodeURIComponent(to)}`),
    c.manager,
  );
  assert.equal(ok.status, 200, ok.text);
  const analytics = ok.data.analytics;
  // Correctness on the fixture: 2 customers in one cohort month,
  // 2 unzoned orders (1 delivered), 1 delivery duration, driver
  // scorecard shows the single delivery. Phone identity never leaks.
  assert.equal(analytics.cohorts.length, 1, ok.text);
  assert.equal(analytics.cohorts[0].customers, 2);
  assert.equal(analytics.zoneHeat.length, 1);
  assert.equal(analytics.zoneHeat[0].orders, 2);
  assert.equal(analytics.zoneHeat[0].delivered, 1);
  assert.equal(analytics.deliveryDurations.count, 1);
  assert.ok(analytics.deliveryDurations.p50Minutes >= 0);
  const card = analytics.driverScorecards.find(
    (d: any) => d.driverId === c.driverId,
  );
  assert.equal(card.delivered, 1);
  assert.equal(card.codCollectedMinor, 1000);
  assert.ok(!ok.text.includes("0551111111"), "customer phone leaked");
  assert.ok(!ok.text.includes("0552222222"), "customer phone leaked");

  // Role/tenant gates: staff, driver, other merchant's manager,
  // platform admin, and anonymous all refused; no data in errors.
  for (const [label, token] of [
    ["staff", c.staff], ["driver", c.driver],
    ["otherManager", c.otherManager], ["admin", c.admin],
    ["anonymous", undefined],
  ] as const) {
    const res = await call(c.base, "GET", mp("/analytics"), token);
    assert.ok(
      res.status === 401 || res.status === 403,
      `${label}: expected 401/403, got ${res.status}`,
    );
    assert.ok(!res.text.includes("cohorts"), `${label}: data leaked`);
  }

  // Window bounds: exactly 366 days accepted, 366 days + 1s and
  // inverted windows refused.
  const wFrom = "2025-01-01T00:00:00.000Z";
  const wTo366 = new Date(Date.parse(wFrom) + 366 * day).toISOString();
  const exact = await call(
    c.base, "GET",
    mp(`/analytics?from=${wFrom}&to=${encodeURIComponent(wTo366)}`),
    c.manager,
  );
  assert.equal(exact.status, 200, exact.text);
  const over = await call(
    c.base, "GET",
    mp(`/analytics?from=${wFrom}&to=${encodeURIComponent(
      new Date(Date.parse(wTo366) + 1000).toISOString())}`),
    c.manager,
  );
  assert.equal(over.status, 400, over.text);
  assert.match(over.text, /366/);
  const inverted = await call(
    c.base, "GET", mp(`/analytics?from=${to}&to=${from}`), c.manager,
  );
  assert.equal(inverted.status, 400, inverted.text);

  // Injection-shaped parameters are validation errors, never data.
  for (const bad of [
    "2025-01-01' OR '1'='1",
    "2025-01-01T00:00:00Z; DROP TABLE orders",
    "<script>alert(1)</script>",
    "../../etc/passwd",
  ]) {
    const res = await call(
      c.base, "GET",
      mp(`/analytics?from=${encodeURIComponent(bad)}`), c.manager,
    );
    assert.equal(res.status, 400, `${bad}: ${res.text}`);
    assert.ok(!res.text.includes("cohorts"));
  }
  const badMerchant = await call(
    c.base, "GET",
    `/merchants/${encodeURIComponent("' OR 1=1 --")}/analytics`, c.manager,
  );
  assert.ok([400, 403, 404].includes(badMerchant.status), badMerchant.text);
  assert.ok(!badMerchant.text.includes("cohorts"));
});

test("abuse mapped import: tenant gate, row cap, duplicates, formula cells, commit idempotency", async (t) => {
  const c = await setup(t);
  const mp = (p: string) => `/merchants/${c.merchantId}${p}`;
  const header = "Order Number,Customer Name,Mobile,Shipping Address,Product,Total";
  const body = (csvText: string, extra: any = {}) => ({
    csvText, defaults: { pickupAddress: "Warehouse" },
    codAmountUnit: "major", ...extra,
  });
  const orderCount = async () => {
    const res = await call(c.base, "GET", mp("/orders"), c.manager);
    assert.equal(res.status, 200, res.text);
    return res.data.orders.length as number;
  };

  // Cross-tenant and lower roles cannot preview or commit into A.
  const oneRow = body([header, "A-1,Sara,0551111111,Home,Box,10"].join("\n"));
  for (const [label, token] of [
    ["otherManager", c.otherManager], ["staff", c.staff],
    ["driver", c.driver], ["anonymous", undefined],
  ] as const) {
    for (const path of ["/orders/import/preview", "/orders/import/commit"]) {
      const res = await call(c.base, "POST", mp(path), token, oneRow);
      assert.ok(
        res.status === 401 || res.status === 403,
        `${label} ${path}: ${res.status}`,
      );
    }
  }
  assert.equal(await orderCount(), 0);

  // Huge row count: preview reports invalid, commit refuses,
  // nothing is written (cap is 500 rows; body cap is 1MB -> 413).
  const manyRows = [header, ...Array.from({ length: 501 }, (_, i) =>
    `R-${i},Sara,0551111111,Home,Box,10`)].join("\n");
  const hugePreview = await call(
    c.base, "POST", mp("/orders/import/preview"), c.manager, body(manyRows),
  );
  assert.equal(hugePreview.status, 200, hugePreview.text);
  assert.equal(hugePreview.data.preview.valid, false);
  assert.match(JSON.stringify(hugePreview.data.preview.errors), /500/);
  const hugeCommit = await call(
    c.base, "POST", mp("/orders/import/commit"), c.manager, body(manyRows),
  );
  assert.equal(hugeCommit.status, 400, hugeCommit.text);
  const oversized = await call(
    c.base, "POST", mp("/orders/import/commit"), c.manager,
    body(header + "\n" + "x".repeat(1_100_000)),
  );
  assert.equal(oversized.status, 413, oversized.text);
  assert.equal(await orderCount(), 0);

  // Duplicate externalRef inside the file: all-or-nothing refusal.
  const dupCsv = [
    header,
    "D-1,Sara,0551111111,Home,Box,10",
    "D-1,Omar,0552222222,Home,Box,20",
  ].join("\n");
  const dupPreview = await call(
    c.base, "POST", mp("/orders/import/preview"), c.manager, body(dupCsv),
  );
  assert.equal(dupPreview.data.preview.valid, false);
  const dupCommit = await call(
    c.base, "POST", mp("/orders/import/commit"), c.manager, body(dupCsv),
  );
  assert.equal(dupCommit.status, 400, dupCommit.text);
  assert.equal(await orderCount(), 0);

  // Mapping/defaults injection: unknown fields and prototype keys
  // are row errors, never applied.
  for (const extra of [
    { mapping: { customerName: "__proto__" } },
    { defaults: { pickupAddress: "W", constructor: "x" } },
    { mapping: { customerName: "No Such Column" } },
  ]) {
    const res = await call(
      c.base, "POST", mp("/orders/import/preview"), c.manager,
      body([header, "A-9,Sara,0551111111,Home,Box,10"].join("\n"), extra),
    );
    assert.equal(res.status, 200, res.text);
    assert.equal(res.data.preview.valid, false, JSON.stringify(extra));
  }
  // A literal __proto__ mapping key (raw JSON, since an object
  // literal would swallow it) is an unknown-field error, and the
  // prototype is untouched afterwards.
  const protoBody = JSON.stringify({
    ...body([header, "A-9,Sara,0551111111,Home,Box,10"].join("\n")),
  }).replace(
    '"codAmountUnit":"major"',
    '"codAmountUnit":"major","mapping":{"__proto__":{"polluted":true}}',
  );
  const proto = await call(
    c.base, "POST", mp("/orders/import/preview"), c.manager, protoBody,
  );
  assert.equal(proto.status, 200, proto.text);
  assert.equal(proto.data.preview.valid, false, proto.text);
  assert.equal(({} as any).polluted, undefined);

  // Commit without a prior preview is allowed by design (stateless;
  // same validation); Wave 12 re-commit of the same file is a
  // reported duplicate and creates nothing twice.
  const formulaCsv = [
    header,
    'F-1,"=2+5+cmd|\' /C calc\'!A0",0551111111,Home,"@SUM(A1:A10)",10',
  ].join("\n");
  const commit = await call(
    c.base, "POST", mp("/orders/import/commit"), c.manager, body(formulaCsv),
  );
  assert.equal(commit.status, 201, commit.text);
  assert.equal(await orderCount(), 1);
  const recommit = await call(
    c.base, "POST", mp("/orders/import/commit"), c.manager, body(formulaCsv),
  );
  assert.equal(recommit.status, 201, recommit.text);
  assert.equal(recommit.data.duplicate, true);
  assert.equal(recommit.data.imported, 0);
  assert.equal(await orderCount(), 1);

  // Formula-injection cells are stored as text and neutralized on
  // CSV re-export (leading single quote), never emitted as formulas.
  const exported = await call(
    c.base, "GET", mp("/export/orders.csv"), c.manager,
  );
  assert.equal(exported.status, 200, exported.text);
  assert.ok(exported.text.includes("'=2+5"), exported.text);
  assert.ok(!/(^|,)=2\+5/m.test(exported.text), exported.text);
  assert.ok(exported.text.includes("'@SUM"), exported.text);
});

test("abuse consumer inbox: auth, replay, oversized, payment-type and signature boundaries", async (t) => {
  const secret = "wave11-test-webhook-secret";
  const c = await setup(t, {
    paymentProvider: "generic", paymentWebhookSecret: secret,
  });
  const mp = (p: string) => `/merchants/${c.merchantId}${p}`;
  const event = {
    provider: "store-system", eventId: "evt-abuse-1",
    eventType: "store.order_updated",
    payload: { secret: "do-not-store", phone: "0551111111" },
  };

  // Unauthenticated / staff / driver / cross-tenant manager refused.
  for (const [label, token] of [
    ["anonymous", undefined], ["staff", c.staff],
    ["driver", c.driver], ["otherManager", c.otherManager],
  ] as const) {
    const res = await call(
      c.base, "POST", mp("/consumer-inbox/events"), token, event,
    );
    assert.ok(
      res.status === 401 || res.status === 403,
      `${label}: ${res.status}`,
    );
  }
  const listAnon = await call(c.base, "GET", mp("/consumer-inbox"));
  assert.equal(listAnon.status, 401, listAnon.text);

  // First delivery processed once; payload hashed, never echoed.
  const first = await call(
    c.base, "POST", mp("/consumer-inbox/events"), c.manager, event,
  );
  assert.equal(first.status, 201, first.text);
  assert.ok(!first.text.includes("do-not-store"));
  assert.ok(!first.text.includes("0551111111"));

  // Replay (even with a different payload) is a recorded duplicate,
  // never re-processed.
  const replay = await call(
    c.base, "POST", mp("/consumer-inbox/events"), c.manager,
    { ...event, payload: { secret: "changed" } },
  );
  assert.equal(replay.status, 200, replay.text);
  assert.equal(replay.data.duplicate, true);
  assert.equal(replay.data.entry.status, "duplicate");
  assert.notEqual(replay.data.entry.id, first.data.entry.id);

  // Wave 12: same provider/eventId under merchant B is B's own
  // event, processed independently; A's entry is never disclosed.
  const cross = await call(
    c.base, "POST", `/merchants/${c.otherId}/consumer-inbox/events`,
    c.otherManager, event,
  );
  assert.equal(cross.status, 201, cross.text);
  assert.equal(cross.data.duplicate, false);
  assert.equal(cross.data.entry.merchantId, c.otherId);
  assert.notEqual(cross.data.entry.id, first.data.entry.id);
  assert.ok(!cross.text.includes("do-not-store"));

  // Payment-family types cannot enter through the generic inbox;
  // malformed types and oversized identifiers are refused.
  for (const bad of [
    { provider: "x", eventId: "e1", eventType: "payment.succeeded" },
    { provider: "x", eventId: "e2", eventType: "refund.succeeded" },
    { provider: "x", eventId: "e3", eventType: "checkout.completed" },
    { provider: "x", eventId: "e4", eventType: "Not Dotted!" },
    { provider: "p".repeat(41), eventId: "e5", eventType: "store.ping" },
    { provider: "x", eventId: "e".repeat(161), eventType: "store.ping" },
    { provider: "x", eventId: "e6", eventType: "store." + "a".repeat(90) },
  ]) {
    const res = await call(
      c.base, "POST", mp("/consumer-inbox/events"), c.manager, bad,
    );
    assert.equal(res.status, 400, `${JSON.stringify(bad)}: ${res.text}`);
  }

  // Oversized payload hits the 64KiB body cap.
  const oversized = await call(
    c.base, "POST", mp("/consumer-inbox/events"), c.manager,
    { ...event, eventId: "evt-big", payload: { blob: "x".repeat(100_000) } },
  );
  assert.equal(oversized.status, 413, oversized.text);

  // The signed payment webhook sharing this inbox rejects wrong,
  // stale, and missing signatures before any processing.
  const raw = JSON.stringify({
    id: "pay-abuse-1", type: "payment.succeeded",
    checkoutSessionId: "nope", amountMinor: 100, currency: "SAR",
  });
  const sign = (body: string, ts = Math.floor(Date.now() / 1000), key = secret) =>
    `t=${ts},v1=${createHmac("sha256", key).update(`${ts}.${body}`).digest("hex")}`;
  for (const [label, headers] of [
    ["missing", {}],
    ["wrong-key", { "x-payment-signature": sign(raw, undefined, "wrong-secret") }],
    ["stale", {
      "x-payment-signature": sign(raw, Math.floor(Date.now() / 1000) - 3600),
    }],
    ["garbage", { "x-payment-signature": "t=abc,v1=xyz" }],
  ] as const) {
    const res = await call(
      c.base, "POST", "/payments/webhook", undefined, raw, headers,
    );
    assert.equal(res.status, 401, `${label}: ${res.text}`);
  }
  // Tampering with the body after signing also fails.
  const tampered = await call(
    c.base, "POST", "/payments/webhook", undefined,
    raw.replace("100", "999999"),
    { "x-payment-signature": sign(raw) },
  );
  assert.equal(tampered.status, 401, tampered.text);
});

test("abuse PWA assets: traversal refused, manifest/SW scope and types pinned", async (t) => {
  const { base } = await start(t);

  // Path traversal attempts (raw paths, no client normalization)
  // never serve files outside the static allowlist.
  for (const path of [
    "/../package.json",
    "/%2e%2e/package.json",
    "/..%2fpackage.json",
    "/%2e%2e%2fapps%2fapi%2fsrc%2fserver.ts",
    "/....//package.json",
    "/service-worker.js/../../package.json",
    "/manifest.webmanifest%00.png",
    "/driver-icon-192.png/../../docs/SPEC.md",
    "//etc/passwd",
    "/%2e%2e%5cpackage.json",
  ]) {
    const res = await rawGet(base, path);
    assert.ok(
      res.status === 400 || res.status === 404,
      `${path}: expected 400/404, got ${res.status}`,
    );
    assert.ok(!res.text.includes('"name": "logistics-platform"'), path);
    assert.ok(!res.text.includes("createApp"), path);
    assert.ok(!res.text.includes("root:"), path);
  }

  // Manifest: correct type, driver start URL, root scope (the SW
  // itself only handles the driver shell — asserted below).
  const manifestRes = await fetch(base + "/manifest.webmanifest");
  assert.equal(manifestRes.status, 200);
  assert.match(
    manifestRes.headers.get("content-type") ?? "",
    /application\/manifest\+json/,
  );
  const manifest = await manifestRes.json() as any;
  assert.equal(manifest.start_url, "/driver");
  assert.equal(manifest.scope, "/");
  assert.equal(manifest.display, "standalone");
  for (const icon of manifest.icons) {
    assert.match(icon.src, /^\/driver-icon-(192|512)\.png$/);
    assert.equal(icon.type, "image/png");
  }

  // Service worker: JS type, root-scope allowance, never cached,
  // shell-only allowlist (no API/auth paths cached).
  const swRes = await fetch(base + "/service-worker.js");
  assert.equal(swRes.status, 200);
  assert.match(swRes.headers.get("content-type") ?? "", /text\/javascript/);
  assert.equal(swRes.headers.get("service-worker-allowed"), "/");
  assert.equal(swRes.headers.get("cache-control"), "no-cache");
  const sw = await swRes.text();
  assert.match(sw, /SHELL_SET\.has\(url\.pathname\)/);
  assert.ok(!sw.includes("/merchants/"));
  assert.ok(!sw.includes("/login"));
  assert.ok(!sw.includes("/payments/"));
  assert.ok(!sw.includes("/track/"));

  // Static assets are read-only: writes are not routed.
  for (const path of ["/service-worker.js", "/manifest.webmanifest"]) {
    const res = await call(base, "POST", path, undefined, { x: 1 });
    assert.ok(
      res.status === 404 || res.status === 405,
      `POST ${path}: ${res.status}`,
    );
  }
});
