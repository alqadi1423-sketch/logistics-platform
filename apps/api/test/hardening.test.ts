import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { createApp } from "../src/server.ts";

async function startApp(t: any, options: Record<string, any> = {}) {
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
    rawBody?: string;
  } = {},
): Promise<{ status: number; data: any; headers: Headers }> {
  const res = await fetch(base + path, {
    method,
    headers: {
      "content-type": "application/json",
      ...(options.token ? { authorization: `Bearer ${options.token}` } : {}),
      ...(options.headers ?? {}),
    },
    body:
      options.rawBody ??
      (options.body === undefined ? undefined : JSON.stringify(options.body)),
  });
  const data = await res.json().catch(() => ({}));
  return { status: res.status, data, headers: res.headers };
}

async function setupMerchant(base: string) {
  const boot = await call(base, "POST", "/bootstrap", {
    body: { name: "Admin", email: "admin@example.com" },
  });
  assert.equal(boot.status, 201);
  const merchant = await call(base, "POST", "/merchants", {
    token: boot.data.token,
    body: { name: "Store" },
  });
  const merchantId = merchant.data.merchant.id;
  const manager = await call(base, "POST", `/merchants/${merchantId}/users`, {
    token: boot.data.token,
    body: {
      name: "Manager",
      email: "manager@example.com",
      role: "merchant_manager",
    },
  });
  const login = await call(base, "POST", "/login", {
    body: { accessKey: manager.data.accessKey },
  });
  return {
    adminToken: boot.data.token,
    adminAccessKey: boot.data.accessKey,
    merchantId,
    managerToken: login.data.token,
    managerAccessKey: manager.data.accessKey,
  };
}

const orderBody = {
  customerName: "Customer",
  customerPhone: "0555555555",
  pickupAddress: "Store",
  dropoffAddress: "Home",
  items: [{ description: "Box", quantity: 1 }],
  codAmountMinor: 15000,
};

test("headers: security headers on API and dashboard, no-store, request id", async (t) => {
  const { base } = await startApp(t);
  const health = await fetch(base + "/health");
  assert.equal(health.status, 200);
  assert.match(health.headers.get("content-security-policy") ?? "", /frame-ancestors 'none'/);
  assert.equal(health.headers.get("x-content-type-options"), "nosniff");
  assert.equal(health.headers.get("referrer-policy"), "no-referrer");
  assert.equal(health.headers.get("x-frame-options"), "DENY");
  assert.equal(health.headers.get("cache-control"), "no-store");
  assert.ok(health.headers.get("x-request-id"));

  const dash = await fetch(base + "/");
  assert.equal(dash.status, 200);
  assert.match(dash.headers.get("content-security-policy") ?? "", /default-src 'self'/);
  const head = await fetch(base + "/", { method: "HEAD" });
  assert.equal(head.status, 200);
  assert.equal(await head.text(), "");
});

test("errors: no path/token reflection, clean shape, 405 with Allow", async (t) => {
  const { base } = await startApp(t);
  const secretPath = "/nope/super-secret-token-value";
  const notFound = await call(base, "GET", secretPath);
  assert.equal(notFound.status, 404);
  assert.deepEqual(Object.keys(notFound.data), ["error"]);
  // Wave 10: bilingual error shape (code/message + messageEn/
  // messageAr/locale), still no reflection or internals.
  assert.deepEqual(
    Object.keys(notFound.data.error).sort(),
    ["code", "locale", "message", "messageAr", "messageEn"],
  );
  assert.ok(!JSON.stringify(notFound.data).includes("super-secret-token-value"));
  assert.ok(!/at\s+\w+\s+\(|SELECT|INSERT|sqlite/i.test(notFound.data.error.message));

  const wrongMethod = await call(base, "DELETE", "/health");
  assert.equal(wrongMethod.status, 405);
  assert.match(wrongMethod.headers.get("allow") ?? "", /GET/);

  const malformed = await call(base, "GET", "/track/%E0%A4%A");
  assert.equal(malformed.status, 400);

  const badId = await call(base, "GET", "/merchants/bad%20id!/orders", {
    token: "st_whatever",
  });
  assert.equal(badId.status, 401); // auth runs first; id checked after login below
  const ctx = await setupMerchant(base);
  const badIdAuthed = await call(base, "GET", "/merchants/bad%20id!/orders", {
    token: ctx.managerToken,
  });
  assert.equal(badIdAuthed.status, 400);
});

test("rate limits: login, bootstrap, and track return 429 with Retry-After", async (t) => {
  const { base } = await startApp(t, {
    rateLimits: {
      login: { limit: 3, windowMs: 60_000 },
      bootstrap: { limit: 2, windowMs: 60_000 },
      track: { limit: 3, windowMs: 60_000 },
    },
  });
  for (let i = 0; i < 3; i++) {
    const res = await call(base, "POST", "/login", {
      body: { accessKey: "ak_wrong" },
    });
    assert.equal(res.status, 401);
  }
  const limited = await call(base, "POST", "/login", {
    body: { accessKey: "ak_wrong" },
    // Spoofed forwarding header must not reset the bucket by default.
    headers: { "x-forwarded-for": "203.0.113.99" },
  });
  assert.equal(limited.status, 429);
  assert.equal(limited.data.error.code, "RATE_LIMITED");
  assert.ok(Number(limited.headers.get("retry-after")) >= 1);

  for (let i = 0; i < 3; i++) {
    assert.equal((await call(base, "GET", "/track/nope")).status, 404);
  }
  assert.equal((await call(base, "GET", "/track/nope")).status, 429);

  assert.equal(
    (await call(base, "POST", "/bootstrap", { body: { name: "A", email: "a@example.com" } })).status,
    201,
  );
  assert.equal(
    (await call(base, "POST", "/bootstrap", { body: { name: "B", email: "b@example.com" } })).status,
    409,
  );
  assert.equal(
    (await call(base, "POST", "/bootstrap", { body: { name: "C", email: "c@example.com" } })).status,
    429,
  );
});

test("rate limits: trustProxy separates clients by X-Forwarded-For", async (t) => {
  const { base } = await startApp(t, {
    trustProxy: true,
    rateLimits: { login: { limit: 1, windowMs: 60_000 } },
  });
  const first = { "x-forwarded-for": "198.51.100.1" };
  const second = { "x-forwarded-for": "198.51.100.2" };
  assert.equal(
    (await call(base, "POST", "/login", { body: { accessKey: "x" }, headers: first })).status,
    401,
  );
  assert.equal(
    (await call(base, "POST", "/login", { body: { accessKey: "x" }, headers: first })).status,
    429,
  );
  assert.equal(
    (await call(base, "POST", "/login", { body: { accessKey: "x" }, headers: second })).status,
    401,
  );
});

test("input: unknown fields, wrong content type, oversized body, malformed JSON", async (t) => {
  const { base } = await startApp(t);
  const ctx = await setupMerchant(base);
  const ordersPath = `/merchants/${ctx.merchantId}/orders`;

  const unknown = await call(base, "POST", ordersPath, {
    token: ctx.managerToken,
    body: { ...orderBody, isAdmin: true },
  });
  assert.equal(unknown.status, 400);
  assert.match(unknown.data.error.message, /Unknown field: isAdmin/);

  const nested = await call(base, "POST", ordersPath, {
    token: ctx.managerToken,
    body: { ...orderBody, items: [{ description: "Box", quantity: 1, price: 5 }] },
  });
  assert.equal(nested.status, 400);
  assert.match(nested.data.error.message, /Unknown field: items\.price/);

  const wrongType = await fetch(base + ordersPath, {
    method: "POST",
    headers: {
      "content-type": "text/plain",
      authorization: `Bearer ${ctx.managerToken}`,
    },
    body: JSON.stringify(orderBody),
  });
  assert.equal(wrongType.status, 415);

  const oversized = await call(base, "POST", ordersPath, {
    token: ctx.managerToken,
    body: { ...orderBody, customerName: "x".repeat(70_000) },
  });
  assert.equal(oversized.status, 413);

  const malformed = await call(base, "POST", ordersPath, {
    token: ctx.managerToken,
    rawBody: "{not json",
  });
  assert.equal(malformed.status, 400);
});

test("input: oversized and malformed values are 400, never 500", async (t) => {
  const { base } = await startApp(t);
  const ctx = await setupMerchant(base);
  const ordersPath = `/merchants/${ctx.merchantId}/orders`;
  for (const body of [
    { ...orderBody, customerName: "c".repeat(121) },
    { ...orderBody, codAmountMinor: 100_000_001 },
    { ...orderBody, weightGrams: -5 },
    { ...orderBody, items: [{ description: "Box", quantity: 0 }] },
    { ...orderBody, customerPhone: "not a phone" },
  ]) {
    const res = await call(base, "POST", ordersPath, {
      token: ctx.managerToken,
      body,
    });
    assert.equal(res.status, 400, JSON.stringify(body).slice(0, 80));
  }
  const badRole = await call(base, "POST", `/merchants/${ctx.merchantId}/users`, {
    token: ctx.managerToken,
    body: { name: "X", email: "x@example.com", role: "superuser" },
  });
  assert.equal(badRole.status, 400);

  const created = await call(base, "POST", ordersPath, {
    token: ctx.managerToken,
    body: orderBody,
  });
  assert.equal(created.status, 201);
  const deliverNoProof = await call(
    base,
    "POST",
    `${ordersPath}/${created.data.order.id}/deliver`,
    { token: ctx.managerToken, body: {} },
  );
  assert.ok([400, 403].includes(deliverNoProof.status));
  const statusBadNote = await call(
    base,
    "POST",
    `${ordersPath}/${created.data.order.id}/status`,
    { token: ctx.managerToken, body: { to: "cancelled", note: 42 } },
  );
  assert.equal(statusBadNote.status, 400);
});

test("logging: structured, redacted, and free of secrets", async (t) => {
  const lines: string[] = [];
  const { base } = await startApp(t, { logger: (line: string) => lines.push(line) });
  const ctx = await setupMerchant(base);
  const created = await call(base, "POST", `/merchants/${ctx.merchantId}/orders`, {
    token: ctx.managerToken,
    body: orderBody,
  });
  const trackingToken = created.data.order.trackingToken;
  const tracked = await call(base, "GET", `/track/${trackingToken}`);
  assert.equal(tracked.status, 200);
  // finish handler is async; give it a tick.
  await new Promise((resolve) => setTimeout(resolve, 30));

  assert.ok(lines.length >= 5);
  const parsed = lines.map((line) => JSON.parse(line));
  for (const entry of parsed) {
    assert.ok(entry.method && entry.path && entry.status && entry.requestId);
    assert.equal(typeof entry.durationMs, "number");
  }
  const joined = lines.join("\n");
  assert.ok(joined.includes("/track/[redacted]"));
  assert.ok(!joined.includes(trackingToken));
  assert.ok(!joined.includes(ctx.managerAccessKey));
  assert.ok(!joined.includes(ctx.managerToken));
  assert.ok(!joined.includes(ctx.adminAccessKey));
});

test("xss: payload is stored as data, dashboard escapes every interpolation", async (t) => {
  const { base } = await startApp(t);
  const ctx = await setupMerchant(base);
  const payload = `<script>alert(1)</script><img src=x onerror=alert(2)>`;
  const created = await call(base, "POST", `/merchants/${ctx.merchantId}/orders`, {
    token: ctx.managerToken,
    body: { ...orderBody, customerName: payload, dropoffAddress: payload },
  });
  assert.equal(created.status, 201);
  assert.equal(created.data.order.customerName, payload);
  assert.match(created.headers.get("content-type") ?? "", /application\/json/);

  const publicDir = join(
    dirname(fileURLToPath(import.meta.url)),
    "../../web/public",
  );
  const read = (name: string) => readFileSync(join(publicDir, name), "utf8");
  const appJs = read("app.js");
  const uiJs = read("ui.js");
  const trackJs = read("track.js");
  // esc() (shared in ui.js) covers the five HTML-significant chars...
  assert.match(uiJs, /&amp;.*&lt;.*&gt;.*&quot;.*&#39;/s);
  // ...and no raw id/status interpolation remains inside HTML strings.
  for (const [name, src] of [["app.js", appJs], ["track.js", trackJs]] as const) {
    assert.ok(!/\+\s*[odr]\.id\s*\+/.test(src), `unescaped id interpolation in ${name}`);
    assert.ok(
      !/(?<![A-Z_])STATUS_AR\[[a-z]\.status\] \|\| [a-z]\.status/.test(
        src.replaceAll("esc(STATUS_AR", "ESC("),
      ),
      `unescaped status interpolation in ${name}`,
    );
  }
  assert.ok(appJs.includes("esc(o.customerName)"));
  assert.ok(appJs.includes("esc(o.dropoffAddress)"));
  assert.ok(trackJs.includes("esc(tr.merchantName)"));
  // UX rebuild invariants: no native dialogs, no inline styles
  // (strict CSP style-src 'self' would block them anyway).
  for (const name of ["app.js", "driver.js", "admin.js", "track.js", "ui.js",
    "index.html", "driver.html", "admin.html", "track.html"]) {
    const src = read(name);
    // Wave 10: beforeinstallprompt's deferredPrompt.prompt() is
    // the PWA install prompt, not a native dialog; bare
    // alert/confirm/prompt calls remain banned.
    assert.ok(!/(?<![\w.])(alert|confirm|prompt)\s*\(/.test(src),
      `native dialog in ${name}`);
    assert.ok(!/\sstyle=/.test(src), `inline style in ${name}`);
  }
});

test("auth: key entropy, expiry cleanup, oversized secrets rejected", async (t) => {
  const { app, base } = await startApp(t);
  const ctx = await setupMerchant(base);
  // ak_ + 32 base64url chars (24 bytes), st_ + 43 (32 bytes).
  assert.match(ctx.managerAccessKey, /^ak_[A-Za-z0-9_-]{32}$/);
  assert.match(ctx.managerToken, /^st_[A-Za-z0-9_-]{43}$/);

  const huge = await call(base, "POST", "/login", {
    body: { accessKey: "ak_" + "x".repeat(1000) },
  });
  assert.equal(huge.status, 401);

  // Expire every session directly, then cleanup removes them.
  app.db
    .prepare("UPDATE auth_sessions SET expires_at = ?")
    .run(Date.now() - 1000);
  assert.ok(app.auth.cleanupExpiredSessions() >= 1);
  assert.equal(app.auth.authenticate(ctx.managerToken), null);
});

test("load smoke: parallel reads and serialized parallel writes stay consistent", async (t) => {
  const { base } = await startApp(t);
  const ctx = await setupMerchant(base);
  const reads = await Promise.all(
    Array.from({ length: 50 }, () => fetch(base + "/health")),
  );
  assert.ok(reads.every((res) => res.status === 200));

  const creates = await Promise.all(
    Array.from({ length: 20 }, (_, i) =>
      call(base, "POST", `/merchants/${ctx.merchantId}/orders`, {
        token: ctx.managerToken,
        body: { ...orderBody, customerName: `Customer ${i}` },
      }),
    ),
  );
  assert.ok(creates.every((res) => res.status === 201));
  const ids = new Set(creates.map((res) => res.data.order.id));
  const tokens = new Set(creates.map((res) => res.data.order.trackingToken));
  assert.equal(ids.size, 20);
  assert.equal(tokens.size, 20);
});

test("rate limits: confirmation-code guessing on deliver is capped", async (t) => {
  const { base } = await startApp(t, {
    rateLimits: { deliver: { limit: 2, windowMs: 60_000 } },
  });
  const ctx = await setupMerchant(base);
  const path = `/merchants/${ctx.merchantId}/orders/some-order/deliver`;
  for (let i = 0; i < 2; i++) {
    const res = await call(base, "POST", path, {
      token: ctx.managerToken,
      body: { proof: { type: "confirmation_code", code: "000000" } },
    });
    assert.notEqual(res.status, 429);
  }
  const limited = await call(base, "POST", path, {
    token: ctx.managerToken,
    body: { proof: { type: "confirmation_code", code: "000000" } },
  });
  assert.equal(limited.status, 429);
  assert.ok(Number(limited.headers.get("retry-after")) >= 1);
});
