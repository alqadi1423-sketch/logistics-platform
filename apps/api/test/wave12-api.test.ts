import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { test } from "node:test";
import { DatabaseSync } from "node:sqlite";
import { AuthStore } from "../src/auth.ts";
import { loadConfig } from "../src/config.ts";
import { createApp } from "../src/server.ts";

/** Wave 12 API/config: analytics rate limit, audit-verify extension,
 * MFA encryption requirement + plain-secret migration. */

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

async function call(base: string, method: string, path: string, token?: string, body?: unknown) {
  const res = await fetch(base + path, {
    method,
    headers: {
      "content-type": "application/json",
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  let data: any = {};
  try { data = JSON.parse(text); } catch { data = { text }; }
  return { status: res.status, data, text };
}

test("wave12 config: MFA require-encryption fail-closed only when set, production warning otherwise", () => {
  assert.throws(
    () => loadConfig({ MFA_REQUIRE_ENCRYPTION: "1" }),
    /MFA_REQUIRE_ENCRYPTION=1 but MFA_SECRET_ENCRYPTION_KEY is not set/,
  );
  const key = randomBytes(32).toString("base64");
  const ok = loadConfig({
    MFA_REQUIRE_ENCRYPTION: "1", MFA_SECRET_ENCRYPTION_KEY: key,
  });
  assert.equal(ok.mfaRequireEncryption, true);
  assert.deepEqual(ok.warnings, []);
  const prod = loadConfig({ NODE_ENV: "production" });
  assert.equal(prod.warnings.length, 1);
  assert.match(prod.warnings[0], /plain:-prefixed/);
  assert.equal(loadConfig({}).analyticsCacheTtlSeconds, 60);
  assert.equal(loadConfig({}).analyticsRateLimitPerMinute, 30);
});

test("wave12 MFA migration: plain secrets encrypted, idempotent, counts only", () => {
  const db = new DatabaseSync(":memory:");
  const plain = new AuthStore(db);
  const begin = plain.beginMfaEnrollment("user-1", {
    issuer: "Test", account: "a@x.com",
  });
  assert.ok(begin.secret.length > 0);
  const rowBefore = db.prepare(
    "SELECT pending_secret_stored FROM auth_mfa WHERE user_id = ?",
  ).get("user-1") as any;
  assert.ok(String(rowBefore.pending_secret_stored).startsWith("plain:"));
  assert.throws(() => plain.encryptPlainMfaSecrets(), /required/);

  const key = randomBytes(32).toString("base64");
  const keyed = new AuthStore(db, { mfaEncryptionKey: key });
  const result = keyed.encryptPlainMfaSecrets();
  assert.equal(result.migrated, 1);
  const rowAfter = db.prepare(
    "SELECT pending_secret_stored FROM auth_mfa WHERE user_id = ?",
  ).get("user-1") as any;
  assert.ok(!String(rowAfter.pending_secret_stored).startsWith("plain:"));
  assert.ok(!JSON.stringify(result).includes(begin.secret));
  assert.equal(keyed.encryptPlainMfaSecrets().migrated, 0);
  db.close();
});

test("wave12 analytics rate limit + audit verify includes order-event chain", async (t) => {
  const { base } = await start(t, {
    rateLimits: {
      login: { limit: 1000, windowMs: 60000 },
      analytics: { limit: 2, windowMs: 60000 },
    },
  });
  const boot = await call(base, "POST", "/bootstrap", undefined, {
    name: "Admin", email: "admin@x.com",
  });
  const admin = boot.data.token;
  const m = await call(base, "POST", "/merchants", admin, { name: "Store" });
  const merchantId = m.data.merchant.id;
  const user = await call(base, "POST", `/merchants/${merchantId}/users`, admin, {
    name: "Manager", email: "manager@x.com", role: "merchant_manager",
  });
  const login = await call(base, "POST", "/login", undefined, {
    accessKey: user.data.accessKey,
  });
  const manager = login.data.token;
  const order = await call(base, "POST", `/merchants/${merchantId}/orders`, manager, {
    customerName: "Sara", customerPhone: "0551111111",
    pickupAddress: "Store", dropoffAddress: "Home",
    items: [{ description: "Box", quantity: 1 }], codAmountMinor: 1000,
  });
  assert.equal(order.status, 201, order.text);

  const verify = await call(base, "GET", `/merchants/${merchantId}/audit/verify`, manager);
  assert.equal(verify.status, 200, verify.text);
  assert.equal(verify.data.verification.valid, true);
  assert.equal(verify.data.orderEventVerification.valid, true);
  assert.equal(verify.data.orderEventVerification.hashedEntries, 1);
  assert.equal(verify.data.orderEventVerification.merchantId, merchantId);

  assert.equal((await call(base, "GET", `/merchants/${merchantId}/analytics`, manager)).status, 200);
  assert.equal((await call(base, "GET", `/merchants/${merchantId}/analytics`, manager)).status, 200);
  const limited = await call(base, "GET", `/merchants/${merchantId}/analytics`, manager);
  assert.equal(limited.status, 429, limited.text);
});
