import assert from "node:assert/strict";
import { createHmac, timingSafeEqual } from "node:crypto";
import { createServer } from "node:http";
import { test } from "node:test";
import { createApp } from "../src/server.ts";
import { isPrivateIp } from "../src/webhooks.ts";

async function startServer(t: any, options: any = {}): Promise<any> {
  const app = createApp({
    serviceOptions: { confirmationCodeGen: () => "123456" },
    ...options,
  });
  await new Promise<void>((resolve) => app.server.listen(0, resolve));
  t.after(() => app.close());
  return { app, base: `http://127.0.0.1:${app.server.address().port}` };
}

async function call(base: string, method: string, path: string, options: any = {}) {
  const res = await fetch(base + path, {
    method,
    headers: {
      "content-type": "application/json",
      ...(options.token ? { authorization: `Bearer ${options.token}` } : {}),
      ...(options.headers ?? {}),
    },
    body: options.body === undefined ? undefined : JSON.stringify(options.body),
  });
  const text = await res.text();
  let data: any = {};
  try {
    data = JSON.parse(text);
  } catch {
    // Non-JSON response.
  }
  return { status: res.status, data, text, headers: res.headers };
}

async function setupMerchant(base: string, suffix = ""): Promise<any> {
  const boot = await call(base, "POST", "/bootstrap", {
    body: { name: "Admin", email: `admin${suffix}@example.com` },
  });
  // Bootstrap succeeds once per app; later merchants reuse the admin
  // token passed via suffix-less first call. Tests that need a second
  // merchant create it with the first admin token instead.
  assert.equal(boot.status, 201);
  const adminToken = boot.data.token;
  const makeMerchant = async (name: string, email: string) => {
    const merchantRes = await call(base, "POST", "/merchants", {
      token: adminToken,
      body: { name },
    });
    const merchantId = merchantRes.data.merchant.id;
    const userRes = await call(base, "POST", `/merchants/${merchantId}/users`, {
      token: adminToken,
      body: { name: "Manager", email, role: "merchant_manager" },
    });
    assert.equal(userRes.status, 201);
    const login = await call(base, "POST", "/login", {
      body: { accessKey: userRes.data.accessKey },
    });
    return { merchantId, managerToken: login.data.token };
  };
  const a = await makeMerchant("Store A", `manager-a${suffix}@example.com`);
  const b = await makeMerchant("Store B", `manager-b${suffix}@example.com`);
  return { adminToken, a, b };
}

function orderBody(externalRef?: string) {
  return {
    ...(externalRef ? { externalRef } : {}),
    customerName: "Customer",
    customerPhone: "0500000002",
    pickupAddress: "Store",
    dropoffAddress: "Home",
    items: [{ description: "Box", quantity: 1 }],
    codAmountMinor: 5000,
  };
}

async function makeKey(base: string, merchant: any, scopes: string[]) {
  const res = await call(base, "POST", `/merchants/${merchant.merchantId}/api-keys`, {
    token: merchant.managerToken,
    body: { name: "integration", scopes },
  });
  assert.equal(res.status, 201);
  return res.data;
}

test("API keys: scope enforcement, cross-tenant, revoke, secret never listed", async (t) => {
  const { base } = await startServer(t);
  const { a, b } = await setupMerchant(base);

  const readOnly = await makeKey(base, a, ["orders:read"]);
  const writeOnly = await makeKey(base, a, ["orders:write"]);
  const reports = await makeKey(base, a, ["reports:read"]);
  assert.match(readOnly.secret, /^lk_/);
  assert.equal(readOnly.apiKey.keyHash, undefined);

  // Write key creates; read key cannot.
  const created = await call(base, "POST", `/merchants/${a.merchantId}/orders`, {
    token: writeOnly.secret,
    body: orderBody("STORE-100"),
  });
  assert.equal(created.status, 201);
  assert.equal(created.data.order.externalRef, "STORE-100");
  const deniedWrite = await call(base, "POST", `/merchants/${a.merchantId}/orders`, {
    token: readOnly.secret,
    body: orderBody("STORE-101"),
  });
  assert.equal(deniedWrite.status, 403);

  // Read key lists, gets, and looks up by externalRef; write key cannot read.
  const list = await call(base, "GET", `/merchants/${a.merchantId}/orders`, {
    token: readOnly.secret,
  });
  assert.equal(list.status, 200);
  assert.equal(list.data.orders.length, 1);
  const byRef = await call(
    base,
    "GET",
    `/merchants/${a.merchantId}/orders/by-external-ref/STORE-100`,
    { token: readOnly.secret },
  );
  assert.equal(byRef.status, 200);
  assert.equal(byRef.data.order.id, created.data.order.id);
  const deniedRead = await call(base, "GET", `/merchants/${a.merchantId}/orders`, {
    token: writeOnly.secret,
  });
  assert.equal(deniedRead.status, 403);

  // Duplicate externalRef via API is a clear 400.
  const duplicate = await call(base, "POST", `/merchants/${a.merchantId}/orders`, {
    token: writeOnly.secret,
    body: orderBody("STORE-100"),
  });
  assert.equal(duplicate.status, 400);
  assert.match(duplicate.data.error.message, /externalRef already exists/);

  // Reports scope is separate from orders scopes.
  const daily = await call(
    base,
    "GET",
    `/merchants/${a.merchantId}/reports/daily?date=${new Date().toISOString().slice(0, 10)}`,
    { token: reports.secret },
  );
  assert.equal(daily.status, 200);
  assert.equal(daily.data.report.ordersCreated, 1);
  const deniedReport = await call(
    base,
    "GET",
    `/merchants/${a.merchantId}/reports/daily`,
    { token: readOnly.secret },
  );
  assert.equal(deniedReport.status, 403);

  // Cross-tenant: key of A against merchant B's path is impossible.
  const cross = await call(base, "GET", `/merchants/${b.merchantId}/orders`, {
    token: readOnly.secret,
  });
  assert.equal(cross.status, 403);
  assert.equal(cross.data.error.code, "TENANT_ISOLATION");

  // Keys reach nothing else: not /me, not key management, not drivers.
  for (const path of [
    "/me",
    `/merchants/${a.merchantId}/api-keys`,
    `/merchants/${a.merchantId}/drivers`,
    `/merchants/${a.merchantId}/webhooks`,
  ]) {
    const res = await call(base, "GET", path, { token: readOnly.secret });
    assert.equal(res.status, 403, path);
  }

  // Listing keys never returns secret or hash.
  const keys = await call(base, "GET", `/merchants/${a.merchantId}/api-keys`, {
    token: a.managerToken,
  });
  assert.equal(keys.status, 200);
  assert.equal(keys.data.apiKeys.length, 3);
  assert.equal(keys.text.includes(readOnly.secret), false);
  assert.equal(keys.text.includes("keyHash"), false);
  const readKeyRow = keys.data.apiKeys.find(
    (k: any) => k.id === readOnly.apiKey.id,
  );
  assert.ok(readKeyRow.lastUsedAt, "lastUsedAt recorded after use");

  // Revoked key is rejected everywhere.
  const revoke = await call(
    base,
    "POST",
    `/merchants/${a.merchantId}/api-keys/${readOnly.apiKey.id}/revoke`,
    { token: a.managerToken, body: {} },
  );
  assert.equal(revoke.status, 200);
  const afterRevoke = await call(base, "GET", `/merchants/${a.merchantId}/orders`, {
    token: readOnly.secret,
  });
  assert.equal(afterRevoke.status, 401);

  // Garbage lk_ token is a 401, not a session fallback.
  const garbage = await call(base, "GET", `/merchants/${a.merchantId}/orders`, {
    token: "lk_notarealkey",
  });
  assert.equal(garbage.status, 401);
});

test("API key rate limit is per key", async (t) => {
  const { base } = await startServer(t, {
    rateLimits: { apiKey: { limit: 3, windowMs: 60_000 } },
  });
  const { a } = await setupMerchant(base);
  const key1 = await makeKey(base, a, ["orders:read"]);
  const key2 = await makeKey(base, a, ["orders:read"]);
  for (let i = 0; i < 3; i += 1) {
    const res = await call(base, "GET", `/merchants/${a.merchantId}/orders`, {
      token: key1.secret,
    });
    assert.equal(res.status, 200);
  }
  const limited = await call(base, "GET", `/merchants/${a.merchantId}/orders`, {
    token: key1.secret,
  });
  assert.equal(limited.status, 429);
  assert.ok(limited.headers.get("retry-after"));
  // A different key has its own budget.
  const other = await call(base, "GET", `/merchants/${a.merchantId}/orders`, {
    token: key2.secret,
  });
  assert.equal(other.status, 200);
});

test("webhook SSRF: private IPs, localhost, http, and private DNS are rejected", async (t) => {
  const { base } = await startServer(t, {
    webhookResolver: async (hostname: string) => {
      if (hostname === "rebind.example.com") return ["93.184.216.34", "10.0.0.5"];
      if (hostname === "internal.example.com") return ["192.168.1.10"];
      return ["93.184.216.34"];
    },
  });
  const { a } = await setupMerchant(base);
  const create = (url: string) =>
    call(base, "POST", `/merchants/${a.merchantId}/webhooks`, {
      token: a.managerToken,
      body: { url, events: ["order.created"] },
    });

  for (const url of [
    "https://127.0.0.1/hook",
    "https://10.0.0.5/hook",
    "https://172.16.0.9/hook",
    "https://192.168.1.1/hook",
    "https://169.254.169.254/latest/meta-data",
    "https://[::1]/hook",
    "https://[fd00::1]/hook",
    "https://[::ffff:127.0.0.1]/hook",
    "https://localhost/hook",
    "https://foo.local/hook",
    "https://internal.example.com/hook",
    "https://rebind.example.com/hook",
    "http://store.example.com/hook",
    "https://user:pass@store.example.com/hook",
  ]) {
    const res = await create(url);
    assert.equal(res.status, 400, url);
  }
  const ok = await create("https://store.example.com/hook");
  assert.equal(ok.status, 201);
  assert.match(ok.data.secret, /^whsec_/);
  assert.equal(ok.data.webhook.secret, undefined);

  const listed = await call(base, "GET", `/merchants/${a.merchantId}/webhooks`, {
    token: a.managerToken,
  });
  assert.equal(listed.data.webhooks.length, 1);
  assert.equal(listed.text.includes(ok.data.secret), false);
});

test("isPrivateIp covers the reserved ranges", () => {
  for (const ip of [
    "0.0.0.0", "10.1.2.3", "127.0.0.1", "100.64.0.1", "169.254.169.254",
    "172.31.255.255", "192.168.0.1", "192.0.2.1", "198.51.100.1",
    "203.0.113.1", "224.0.0.1", "255.255.255.255",
    "::1", "::", "fe80::1", "fd12::1", "ff02::1", "2001:db8::1",
    "::ffff:10.0.0.1", "not-an-ip",
  ]) {
    assert.equal(isPrivateIp(ip), true, ip);
  }
  for (const ip of ["8.8.8.8", "93.184.216.34", "172.32.0.1", "2606:4700:4700::1111"]) {
    assert.equal(isPrivateIp(ip), false, ip);
  }
});

test("webhook delivery to a local receiver: signed, test ping, event flow, log", async (t) => {
  // Local receiver (dev http allowed + resolver bypassed for the
  // literal 127.0.0.1? No: SSRF guard blocks loopback even in dev.
  // So the receiver is reached through an injected fetch that
  // rewrites the public URL to the local server, while the SSRF
  // check runs against the fake public resolver.)
  const received: any[] = [];
  const receiver = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    received.push({
      headers: req.headers,
      body: Buffer.concat(chunks).toString("utf8"),
    });
    res.writeHead(200, { "content-type": "application/json" });
    res.end("{}");
  });
  await new Promise<void>((resolve) => receiver.listen(0, resolve));
  t.after(() => receiver.close());
  const receiverPort = (receiver.address() as any).port;

  const { app, base } = await startServer(t, {
    webhookResolver: async () => ["93.184.216.34"],
    webhookFetch: (url: any, init: any) =>
      fetch(`http://127.0.0.1:${receiverPort}/hook`, init),
    webhookRetryBaseMs: 0,
  });
  const { a } = await setupMerchant(base);

  const created = await call(base, "POST", `/merchants/${a.merchantId}/webhooks`, {
    token: a.managerToken,
    body: {
      url: "https://store.example.com/hook",
      events: ["order.created", "order.status_changed"],
    },
  });
  assert.equal(created.status, 201);
  const webhookId = created.data.webhook.id;
  const secret = created.data.secret;

  // Test ping delivers immediately and is signed correctly.
  const ping = await call(
    base,
    "POST",
    `/merchants/${a.merchantId}/webhooks/${webhookId}/test`,
    { token: a.managerToken, body: {} },
  );
  assert.equal(ping.status, 202);
  assert.equal(ping.data.delivery.status, "delivered");
  assert.equal(received.length, 1);
  const first = received[0];
  assert.equal(first.headers["x-webhook-event"], "webhook.test");
  const timestamp = first.headers["x-webhook-timestamp"];
  const expected =
    "sha256=" +
    createHmac("sha256", secret).update(`${timestamp}.${first.body}`).digest("hex");
  assert.ok(
    timingSafeEqual(
      Buffer.from(expected),
      Buffer.from(first.headers["x-webhook-signature"]),
    ),
  );
  assert.equal(JSON.parse(first.body).event, "webhook.test");

  // A real order enqueues order.created; draining delivers it.
  const order = await call(base, "POST", `/merchants/${a.merchantId}/orders`, {
    token: a.managerToken,
    body: orderBody("WH-API-1"),
  });
  assert.equal(order.status, 201);
  const drained = await app.webhooks.drainOnce();
  assert.equal(drained.sent, 1);
  assert.equal(received.length, 2);
  const eventBody = JSON.parse(received[1].body);
  assert.equal(eventBody.event, "order.created");
  assert.equal(eventBody.data.order.externalRef, "WH-API-1");
  assert.equal(eventBody.data.order.status, "new");
  assert.equal(received[1].body.includes(order.data.order.trackingToken), false);

  // Delivery log is manager-visible with attempts and status.
  const log = await call(
    base,
    "GET",
    `/merchants/${a.merchantId}/webhook-deliveries`,
    { token: a.managerToken },
  );
  assert.equal(log.status, 200);
  assert.deepEqual(
    log.data.deliveries.map((d: any) => [d.event, d.status, d.attempts]),
    [
      ["order.created", "delivered", 1],
      ["webhook.test", "delivered", 1],
    ],
  );

  // Update + delete round-trip.
  const updated = await call(
    base,
    "POST",
    `/merchants/${a.merchantId}/webhooks/${webhookId}`,
    { token: a.managerToken, body: { enabled: false } },
  );
  assert.equal(updated.data.webhook.enabled, false);
  const deleted = await call(
    base,
    "DELETE",
    `/merchants/${a.merchantId}/webhooks/${webhookId}`,
    { token: a.managerToken },
  );
  assert.equal(deleted.status, 200);
  const after = await call(base, "GET", `/merchants/${a.merchantId}/webhooks`, {
    token: a.managerToken,
  });
  assert.equal(after.data.webhooks.length, 0);
});

test("webhook delivery failure retries then succeeds; redirect is failure", async (t) => {
  let attempts = 0;
  const { app, base } = await startServer(t, {
    webhookResolver: async () => ["93.184.216.34"],
    webhookFetch: async () => {
      attempts += 1;
      // First a redirect (must not be followed into success),
      // then a 500, then success.
      const status = attempts === 1 ? 302 : attempts === 2 ? 500 : 200;
      return new Response("{}", { status });
    },
    webhookRetryBaseMs: 0,
  });
  const { a } = await setupMerchant(base);
  await call(base, "POST", `/merchants/${a.merchantId}/webhooks`, {
    token: a.managerToken,
    body: { url: "https://store.example.com/hook", events: ["order.created"] },
  });
  await call(base, "POST", `/merchants/${a.merchantId}/orders`, {
    token: a.managerToken,
    body: orderBody("RETRY-1"),
  });
  // retryBaseMs=0 makes each drain retry immediately.
  await app.webhooks.drainOnce();
  await app.webhooks.drainOnce();
  const third = await app.webhooks.drainOnce();
  assert.equal(third.sent, 1);
  assert.equal(attempts, 3);
  const log = await call(
    base,
    "GET",
    `/merchants/${a.merchantId}/webhook-deliveries`,
    { token: a.managerToken },
  );
  assert.equal(log.data.deliveries[0].status, "delivered");
  assert.equal(log.data.deliveries[0].attempts, 3);
  assert.equal(log.data.deliveries[0].lastStatusCode, 200);
});
