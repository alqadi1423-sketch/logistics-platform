import assert from "node:assert/strict";
import { createHmac, randomBytes } from "node:crypto";
import { test } from "node:test";
import { createApp } from "../src/server.ts";
import { totpCode } from "../src/totp.ts";

/**
 * Wave 3 API: G-32 MFA login gate, G-31 checkout + signed payment
 * webhook + refunds + tax report, G-33 pricing/statement routes,
 * S-052/S-062/S-095 routes, and the security suite (authz matrix,
 * injection/XSS payloads, rate limits).
 */

async function start(t: any, options: any = {}) {
  const app = createApp({
    rateLimits: { login: { limit: 1000, windowMs: 60000 } },
    ...options,
  });
  await new Promise<void>((r) => app.server.listen(0, r));
  t.after(() => app.close());
  return { app, base: `http://127.0.0.1:${app.server.address().port}` };
}
async function call(base: string, method: string, path: string, token?: string, body?: unknown, headers: Record<string, string> = {}) {
  const res = await fetch(base + path, {
    method,
    headers: {
      "content-type": "application/json",
      ...(token ? { authorization: `Bearer ${token}` } : {}),
      ...headers,
    },
    body: body === undefined ? undefined : typeof body === "string" ? body : JSON.stringify(body),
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
  const u = await call(base, "POST", `/merchants/${merchantId}/users`, admin,
    { name: "Mgr", email: "mgr@x.com", role: "merchant_manager", password: "ManagerPass123!" });
  const staff = await call(base, "POST", `/merchants/${merchantId}/users`, admin,
    { name: "Staff", email: "staff@x.com", role: "merchant_staff", password: "StaffPass123!" });
  const m2 = await call(base, "POST", "/merchants", admin, { name: "Other" });
  const otherId = m2.data.merchant.id;
  const u2 = await call(base, "POST", `/merchants/${otherId}/users`, admin,
    { name: "OtherMgr", email: "other@x.com", role: "merchant_manager", password: "OtherPass123!" });
  const login = async (email: string, password: string, extra: any = {}) =>
    call(base, "POST", "/login", undefined, { email, password, ...extra });
  return {
    admin, merchantId, otherId, login,
    manager: (await login("mgr@x.com", "ManagerPass123!")).data.token,
    staff: (await login("staff@x.com", "StaffPass123!")).data.token,
    otherManager: (await login("other@x.com", "OtherPass123!")).data.token,
    managerAccessKey: u.data.accessKey,
    staffId: staff.data.user.id,
    otherManagerId: u2.data.user.id,
  };
}

test("MFA: enroll/confirm, login gate, replay rejected, recovery single-use, disable", async (t) => {
  const key = randomBytes(32).toString("base64");
  const { app, base } = await start(t, { mfaSecretEncryptionKey: key });
  const c = await setup(base);

  // Staff cannot enroll.
  const staffEnroll = await call(base, "POST", "/auth/mfa/enroll", c.staff, {});
  assert.equal(staffEnroll.status, 403);

  const enroll = await call(base, "POST", "/auth/mfa/enroll", c.manager, {});
  assert.equal(enroll.status, 200, JSON.stringify(enroll.data));
  assert.match(enroll.data.otpauthUrl, /^otpauth:\/\/totp\//);
  const secret = enroll.data.secret;
  // Secret encrypted at rest, not stored plaintext.
  const row = app.db.prepare("SELECT pending_secret_stored FROM auth_mfa").get() as any;
  assert.ok(!row.pending_secret_stored.includes(secret));

  const badConfirm = await call(base, "POST", "/auth/mfa/confirm", c.manager, { code: "000000" });
  assert.equal(badConfirm.status, 401);
  const confirm = await call(base, "POST", "/auth/mfa/confirm", c.manager,
    { code: totpCode(secret) });
  assert.equal(confirm.status, 200, JSON.stringify(confirm.data));
  assert.equal(confirm.data.recoveryCodes.length, 10);
  assert.equal(confirm.data.mfa.enabled, true);
  assert.equal(confirm.data.mfa.secretEncryptedAtRest, true);
  // Recovery hashes only in DB.
  const hashes = app.db.prepare("SELECT code_hash FROM auth_mfa_recovery").all() as any[];
  assert.ok(hashes.every((h) => /^[0-9a-f]{64}$/.test(h.code_hash)));

  // Login without code -> MFA_REQUIRED; wrong code -> MFA_INVALID.
  const noCode = await c.login("mgr@x.com", "ManagerPass123!");
  assert.equal(noCode.status, 401);
  assert.equal(noCode.data.error?.code ?? noCode.data.code, "MFA_REQUIRED");
  const wrong = await c.login("mgr@x.com", "ManagerPass123!", { totpCode: "000000" });
  assert.equal(wrong.status, 401);
  // The confirm code cannot be replayed for login (same counter).
  const replay = await c.login("mgr@x.com", "ManagerPass123!",
    { totpCode: totpCode(secret) });
  assert.equal(replay.status, 401, "replay of confirm code rejected");
  // Recovery code works once, then never again.
  const recovery = confirm.data.recoveryCodes[0];
  const viaRecovery = await c.login("mgr@x.com", "ManagerPass123!",
    { recoveryCode: recovery });
  assert.equal(viaRecovery.status, 200, JSON.stringify(viaRecovery.data));
  const reuse = await c.login("mgr@x.com", "ManagerPass123!",
    { recoveryCode: recovery });
  assert.equal(reuse.status, 401);
  // Access-key login is gated too.
  const keyLogin = await call(base, "POST", "/login", undefined,
    { accessKey: c.managerAccessKey });
  assert.equal(keyLogin.status, 401);

  // Disable requires password + fresh code (next counter via recovery).
  const token = viaRecovery.data.token;
  const badDisable = await call(base, "POST", "/auth/mfa/disable", token,
    { password: "wrong-password", code: confirm.data.recoveryCodes[1] });
  assert.equal(badDisable.status, 401);
  const disable = await call(base, "POST", "/auth/mfa/disable", token,
    { password: "ManagerPass123!", code: confirm.data.recoveryCodes[1] });
  assert.equal(disable.status, 200, JSON.stringify(disable.data));
  const plainLogin = await c.login("mgr@x.com", "ManagerPass123!");
  assert.equal(plainLogin.status, 200);
});

test("payments: checkout requires_provider by default; signed webhook pays once", async (t) => {
  const plain = await start(t);
  const c0 = await setup(plain.base);
  const adminUser = (await plain.app.repo.listUsersByMerchant(c0.merchantId))[0];
  void adminUser;
  const bootAdmin = await plain.app.service.adminListInvoices(
    (await call(plain.base, "GET", "/me", c0.admin)).data.user.id,
  ).catch(() => []);
  void bootAdmin;
  // Seed a priced invoice through the service (admin id from /me).
  const adminId = (await call(plain.base, "GET", "/me", c0.admin)).data.user.id;
  const plan = await plain.app.service.createPlan(adminId, {
    slug: "paid", name: "Paid", monthlyPriceMinor: 10000, currency: "SAR",
    pricePlaceholder: false,
    limits: { maxDrivers: null, maxOrdersPerMonth: null, maxStaffSeats: null },
  });
  await plain.app.service.changePlan(adminId, c0.merchantId, { planId: plan.id });
  const invoice = await plain.app.service.generateInvoice(adminId, c0.merchantId);
  const session = await call(plain.base, "POST",
    `/merchants/${c0.merchantId}/invoices/${invoice.id}/checkout-sessions`,
    c0.manager, { idempotencyKey: "order-1" });
  assert.equal(session.status, 201, JSON.stringify(session.data));
  assert.equal(session.data.checkoutSession.status, "requires_provider");
  assert.equal(session.data.checkoutSession.redirectUrl, null);
  // Webhook unconfigured -> explicit 503.
  const hook = await call(plain.base, "POST", "/payments/webhook", undefined, "{}");
  assert.equal(hook.status, 503);

  // Configured generic provider: signature enforced, replay safe.
  const secret = "test-webhook-secret-123456";
  const conf = await start(t, {
    paymentProvider: "generic", paymentWebhookSecret: secret,
    vatRateBps: 1500, sellerName: "Platform Co",
    sellerVatNumber: "300000000000003",
  });
  const c = await setup(conf.base);
  const adminId2 = (await call(conf.base, "GET", "/me", c.admin)).data.user.id;
  const plan2 = await conf.app.service.createPlan(adminId2, {
    slug: "paid", name: "Paid", monthlyPriceMinor: 10000, currency: "SAR",
    pricePlaceholder: false,
    limits: { maxDrivers: null, maxOrdersPerMonth: null, maxStaffSeats: null },
  });
  await conf.app.service.changePlan(adminId2, c.merchantId, { planId: plan2.id });
  const invoice2 = await conf.app.service.generateInvoice(adminId2, c.merchantId);
  assert.equal(invoice2.totalMinor, 11500);
  assert.ok(invoice2.tax.qrPayload);
  const session2 = await call(conf.base, "POST",
    `/merchants/${c.merchantId}/invoices/${invoice2.id}/checkout-sessions`,
    c.manager, {});
  assert.equal(session2.data.checkoutSession.status, "open");

  const sign = (raw: string, ts = Math.floor(Date.now() / 1000)) => ({
    "x-payment-signature":
      `t=${ts},v1=${createHmac("sha256", secret).update(`${ts}.${raw}`).digest("hex")}`,
  });
  const event = JSON.stringify({
    id: "evt-1", type: "payment.succeeded",
    checkoutSessionId: session2.data.checkoutSession.id,
    amountMinor: 11500, currency: "SAR",
  });
  const unsigned = await call(conf.base, "POST", "/payments/webhook", undefined, event);
  assert.equal(unsigned.status, 401);
  const stale = await call(conf.base, "POST", "/payments/webhook", undefined,
    event, sign(event, Math.floor(Date.now() / 1000) - 3600));
  assert.equal(stale.status, 401);
  const paid = await call(conf.base, "POST", "/payments/webhook", undefined,
    event, sign(event));
  assert.equal(paid.status, 200, JSON.stringify(paid.data));
  assert.equal(paid.data.outcome, "applied");
  const replay = await call(conf.base, "POST", "/payments/webhook", undefined,
    event, sign(event));
  assert.equal(replay.data.duplicate, true);
  const invoices = await call(conf.base, "GET",
    `/merchants/${c.merchantId}/invoices`, c.manager);
  assert.equal(invoices.data.invoices[0].status, "paid");
  assert.equal(invoices.data.invoices[0].payments.length, 1);

  // Refund request + verified refund event reopens balance.
  const refund = await call(conf.base, "POST",
    `/admin/invoices/${invoice2.id}/refunds`, c.admin,
    { amountMinor: 1500, reason: "vat correction" });
  assert.equal(refund.status, 201, JSON.stringify(refund.data));
  const refundEvent = JSON.stringify({
    id: "evt-2", type: "refund.succeeded",
    refundId: refund.data.refund.id, amountMinor: 1500,
  });
  const refunded = await call(conf.base, "POST", "/payments/webhook",
    undefined, refundEvent, sign(refundEvent));
  assert.equal(refunded.data.outcome, "applied");
  const after = await call(conf.base, "GET",
    `/merchants/${c.merchantId}/invoices`, c.manager);
  assert.equal(after.data.invoices[0].amountRefundedMinor, 1500);
  assert.equal(after.data.invoices[0].status, "partially_paid");

  const tax = await call(conf.base, "GET",
    "/admin/tax-report?from=2020-01-01T00:00:00Z&to=2030-01-01T00:00:00Z",
    c.admin);
  assert.equal(tax.data.taxReport.vatMinor, 1500);
  assert.equal(tax.data.taxReport.zatcaVerifiedAgainstOfficialSource, false);
  const taxForbidden = await call(conf.base, "GET",
    "/admin/tax-report?from=2020-01-01T00:00:00Z&to=2030-01-01T00:00:00Z",
    c.manager);
  assert.equal(taxForbidden.status, 403);
});

test("pricing/statement/flags/self-service/period routes + authz matrix", async (t) => {
  const { base } = await start(t);
  const c = await setup(base);
  const policyBody = {
    enabled: true, currency: "SAR",
    deliveryFee: { baseFeeMinor: 2000, zoneFeeOverrides: {}, perStartedKgMinor: 0, freeAboveCodMinor: null },
    driverPay: { perDeliveryMinor: 1000, zonePayOverrides: {}, codCommissionBps: 0, failedAttemptMinor: 0, returnMinor: 0 },
  };
  // Authz matrix: staff/other-tenant cannot write policy; manager can.
  assert.equal((await call(base, "POST",
    `/merchants/${c.merchantId}/pricing-policy`, c.staff, policyBody)).status, 403);
  assert.equal((await call(base, "POST",
    `/merchants/${c.merchantId}/pricing-policy`, c.otherManager, policyBody)).status, 403);
  assert.equal((await call(base, "POST",
    `/merchants/${c.merchantId}/pricing-policy`, undefined, policyBody)).status, 401);
  const saved = await call(base, "POST",
    `/merchants/${c.merchantId}/pricing-policy`, c.manager, policyBody);
  assert.equal(saved.status, 200, JSON.stringify(saved.data));
  assert.equal(saved.data.policy.version, 1);

  const driver = await call(base, "POST", `/merchants/${c.merchantId}/drivers`,
    c.manager, { name: "D", email: "d@x.com", phone: "0500000000" });
  const statement = await call(base, "GET",
    `/merchants/${c.merchantId}/drivers/${driver.data.driver.id}/pay-statement?from=2020-01-01T00:00:00Z&to=2030-01-01T00:00:00Z`,
    c.manager);
  assert.equal(statement.status, 200, JSON.stringify(statement.data));
  assert.equal(statement.data.statement.totalPayMinor, 0);
  assert.equal((await call(base, "GET",
    `/merchants/${c.merchantId}/drivers/${driver.data.driver.id}/pay-statement?from=2020-01-01T00:00:00Z&to=2030-01-01T00:00:00Z`,
    c.otherManager)).status, 403);

  // Feature flags: admin writes, merchant evaluates, manager cannot write.
  assert.equal((await call(base, "POST", "/admin/feature-flags", c.manager,
    { key: "beta", enabled: true, rolloutPercent: 100 })).status, 403);
  await call(base, "POST", "/admin/feature-flags", c.admin,
    { key: "beta", enabled: true, rolloutPercent: 100 });
  const flag = await call(base, "GET",
    `/merchants/${c.merchantId}/feature-flags/beta`, c.manager);
  assert.equal(flag.data.enabled, true);

  // Self-service subscription: manager cancels own, staff cannot.
  assert.equal((await call(base, "POST",
    `/merchants/${c.merchantId}/subscription/cancel`, c.staff, {})).status, 403);
  const cancel = await call(base, "POST",
    `/merchants/${c.merchantId}/subscription/cancel`, c.manager, {});
  // No subscription yet in this setup -> 404 is also honest; accept either
  // explicit outcome but never a silent success for staff/other tenant.
  assert.ok([200, 404].includes(cancel.status), JSON.stringify(cancel.data));
  assert.equal((await call(base, "POST",
    `/merchants/${c.merchantId}/subscription/cancel`, c.otherManager, {})).status, 403);

  // Period close route.
  const close = await call(base, "POST",
    `/merchants/${c.merchantId}/financial-periods/close`, c.manager,
    { periodStart: "2020-01-01T00:00:00Z", periodEnd: "2020-02-01T00:00:00Z" });
  assert.equal(close.status, 201, JSON.stringify(close.data));
});

test("security: injection/XSS payloads stored inert, no secret leakage, rate limits", async (t) => {
  const { base } = await start(t, {
    paymentProvider: "generic",
    paymentWebhookSecret: "test-webhook-secret-123456",
    rateLimits: {
      login: { limit: 1000, windowMs: 60000 },
      mfa: { limit: 3, windowMs: 60000 },
      paymentWebhook: { limit: 3, windowMs: 60000 },
    },
  });
  const c = await setup(base);
  const xss = `<script>alert(1)</script><img src=x onerror=alert(2)>`;
  const sqli = `x'; DROP TABLE orders; --`;
  const order = await call(base, "POST", `/merchants/${c.merchantId}/orders`,
    c.manager, {
      customerName: xss, customerPhone: "0500000000",
      pickupAddress: sqli, dropoffAddress: "B",
      items: [{ description: xss, quantity: 1 }], codAmountMinor: 100,
    });
  assert.equal(order.status, 201, JSON.stringify(order.data));
  // Stored verbatim as data (JSON), tables intact, no HTML execution
  // surface: response is JSON with nosniff + CSP headers.
  assert.equal(order.data.order.customerName, xss);
  assert.match(order.headers.get("content-security-policy") ?? "", /default-src 'self'/);
  assert.equal(order.headers.get("x-content-type-options"), "nosniff");
  const list = await call(base, "GET", `/merchants/${c.merchantId}/orders`, c.manager);
  assert.equal(list.status, 200);
  assert.equal(list.data.orders.length, 1);
  // Search with injection payload does not error or leak other tenant.
  const search = await call(base, "GET",
    `/merchants/${c.merchantId}/orders?search=${encodeURIComponent("' OR 1=1 --")}`,
    c.manager);
  assert.equal(search.status, 200);
  // Unknown-field smuggling rejected on wave3 routes.
  const smuggle = await call(base, "POST",
    `/merchants/${c.merchantId}/pricing-policy`, c.manager,
    { enabled: true, deliveryFee: {}, driverPay: {}, isAdmin: true });
  assert.equal(smuggle.status, 400);
  // MFA endpoint rate limit kicks in.
  let limited = false;
  for (let i = 0; i < 6; i++) {
    const res = await call(base, "POST", "/auth/mfa/confirm", c.manager, { code: "000000" });
    if (res.status === 429) limited = true;
  }
  assert.equal(limited, true, "mfa rate limit");
  // Payment webhook rate limit (unsigned floods capped).
  let hookLimited = false;
  for (let i = 0; i < 6; i++) {
    const res = await call(base, "POST", "/payments/webhook", undefined, "{}");
    if (res.status === 429) hookLimited = true;
  }
  assert.equal(hookLimited, true, "payment webhook rate limit");
  // Error responses never echo secrets/stack.
  const err = await call(base, "POST", "/login", undefined,
    { email: "mgr@x.com", password: "ManagerPass123!x" });
  assert.equal(err.status, 401);
  assert.ok(!err.text.includes("ManagerPass123"));
  assert.ok(!/at .*\.ts:\d+/.test(err.text));
});
