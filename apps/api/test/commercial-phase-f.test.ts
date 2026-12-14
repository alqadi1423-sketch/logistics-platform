import assert from "node:assert/strict";
import { test } from "node:test";
import { createApp } from "../src/server.ts";

async function startServer(t: any, options: any = {}): Promise<any> {
  const app = createApp({
    serviceOptions: { confirmationCodeGen: () => "123456" },
    devAuthTokens: true,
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
    // HTML responses land here.
  }
  return { status: res.status, data, text, headers: res.headers };
}

async function bootstrapAdmin(base: string) {
  const boot = await call(base, "POST", "/bootstrap", {
    body: { name: "Admin", email: "admin@example.com", password: "admin-password-1" },
  });
  assert.equal(boot.status, 201);
  return boot.data.token as string;
}

async function signupAndLogin(base: string, email = "owner@shop.example") {
  const signup = await call(base, "POST", "/signup", {
    body: {
      merchantName: "متجر <script>alert(1)</script>",
      managerName: "Owner",
      email,
      password: "owner-password-1",
    },
  });
  assert.equal(signup.status, 202);
  assert.ok(signup.data.devToken, "dev verification token expected");
  const login = await call(base, "POST", "/login", {
    body: { email, password: "owner-password-1" },
  });
  assert.equal(login.status, 200);
  return { signup, token: login.data.token, user: login.data.user };
}

function orderBody() {
  return {
    customerName: "Customer",
    customerPhone: "0555555555",
    pickupAddress: "Store",
    dropoffAddress: "Home",
    items: [{ description: "Box", quantity: 1 }],
    codAmountMinor: 0,
  };
}

test("signup flow: trial created, verification gates orders, duplicate is generic and safe", async (t) => {
  const { base } = await startServer(t);
  await bootstrapAdmin(base);

  const plans = await call(base, "GET", "/plans");
  assert.equal(plans.status, 200);
  assert.equal(plans.data.plans.length, 3);
  assert.ok(plans.data.plans.every((p: any) => p.pricePlaceholder === true));

  const { signup, token, user } = await signupAndLogin(base);
  const merchantId = user.merchantId;
  assert.ok(merchantId);

  // Unverified: order creation blocked with Arabic-ready error.
  const blocked = await call(base, "POST", `/merchants/${merchantId}/orders`, {
    token,
    body: orderBody(),
  });
  assert.equal(blocked.status, 403);
  assert.equal(blocked.data.error.code, "EMAIL_NOT_VERIFIED");
  assert.ok(blocked.data.error.messageAr.length > 0);

  const verify = await call(base, "POST", "/auth/email-verification/confirm", {
    body: { token: signup.data.devToken },
  });
  assert.equal(verify.status, 200);

  const created = await call(base, "POST", `/merchants/${merchantId}/orders`, {
    token,
    body: orderBody(),
  });
  assert.equal(created.status, 201);

  const sub = await call(base, "GET", `/merchants/${merchantId}/subscription`, { token });
  assert.equal(sub.status, 200);
  assert.equal(sub.data.subscription.subscription.status, "trial");
  assert.equal(sub.data.subscription.plan.slug, "starter");
  assert.equal(sub.data.subscription.usage.ordersThisPeriod, 1);

  // Duplicate signup: same generic 202, no new merchant, password untouched.
  const dup = await call(base, "POST", "/signup", {
    body: {
      merchantName: "Attacker Shop",
      managerName: "Attacker",
      email: "owner@shop.example",
      password: "attacker-password-1",
    },
  });
  assert.equal(dup.status, 202);
  assert.equal(dup.data.message, signup.data.message);
  assert.equal(dup.data.devToken, undefined);
  const attackerLogin = await call(base, "POST", "/login", {
    body: { email: "owner@shop.example", password: "attacker-password-1" },
  });
  assert.equal(attackerLogin.status, 401);
  const ownerLogin = await call(base, "POST", "/login", {
    body: { email: "owner@shop.example", password: "owner-password-1" },
  });
  assert.equal(ownerLogin.status, 200);
});

test("signup rate limit and disabled switch", async (t) => {
  const limited = await startServer(t, {
    rateLimits: { signup: { limit: 2, windowMs: 60_000 } },
  });
  for (let i = 0; i < 2; i++) {
    const res = await call(limited.base, "POST", "/signup", {
      body: {
        merchantName: `Shop ${i}`,
        managerName: "Owner",
        email: `owner${i}@shop.example`,
        password: "owner-password-1",
      },
    });
    assert.equal(res.status, 202);
  }
  const third = await call(limited.base, "POST", "/signup", {
    body: {
      merchantName: "Shop 3",
      managerName: "Owner",
      email: "owner3@shop.example",
      password: "owner-password-1",
    },
  });
  assert.equal(third.status, 429);

  const disabled = await startServer(t, { signupEnabled: false });
  const res = await call(disabled.base, "POST", "/signup", {
    body: {
      merchantName: "Shop",
      managerName: "Owner",
      email: "owner@shop.example",
      password: "owner-password-1",
    },
  });
  assert.equal(res.status, 403);
  assert.equal(res.data.error.code, "SIGNUP_DISABLED");
});

test("admin console API: authz, suspend = D-066 grace (login/read/export ok, new orders refused), plan/invoice/payment", async (t) => {
  const { base } = await startServer(t);
  const adminToken = await bootstrapAdmin(base);
  const { signup, token, user } = await signupAndLogin(base);
  const merchantId = user.merchantId;
  await call(base, "POST", "/auth/email-verification/confirm", {
    body: { token: signup.data.devToken },
  });

  // Manager cannot use the admin console.
  for (const [method, path, body] of [
    ["GET", "/admin/merchants", undefined],
    ["GET", "/admin/totals", undefined],
    ["POST", `/admin/merchants/${merchantId}/suspend`, {}],
    ["POST", "/admin/subscriptions/sweep", {}],
  ] as const) {
    const res = await call(base, method, path, { token, body });
    assert.equal(res.status, 403, `${method} ${path}`);
  }
  const anon = await call(base, "GET", "/admin/merchants");
  assert.equal(anon.status, 401);

  const list = await call(base, "GET", "/admin/merchants", { token: adminToken });
  assert.equal(list.status, 200);
  assert.equal(list.data.merchants.length, 1);
  assert.equal(list.data.merchants[0].subscription.status, "trial");

  const totals = await call(base, "GET", "/admin/totals", { token: adminToken });
  assert.equal(totals.data.totals.merchantsTotal, 1);
  assert.equal(totals.data.totals.subscriptionsByStatus.trial, 1);

  // Generate + pay an invoice manually.
  const gen = await call(base, "POST", `/admin/merchants/${merchantId}/generate-invoice`, {
    token: adminToken,
    body: {},
  });
  assert.equal(gen.status, 201);
  const invoice = gen.data.invoice;
  assert.equal(invoice.totalMinor, 0); // placeholder price
  const pay = await call(base, "POST", `/admin/invoices/${invoice.id}/pay`, {
    token: adminToken,
    body: { method: "manual_transfer", reference: "REF-9" },
  });
  assert.equal(pay.status, 200);
  assert.equal(pay.data.invoice.status, "paid");

  // Invoice HTML: authenticated, escaped merchant name.
  const html = await call(base, "GET", `/merchants/${merchantId}/invoices/${invoice.id}.html`, {
    token,
  });
  assert.equal(html.status, 200);
  assert.match(html.headers.get("content-type"), /text\/html/);
  assert.ok(html.text.includes("فاتورة اشتراك"));
  assert.ok(!html.text.includes("<script>alert(1)</script>"));
  assert.ok(html.text.includes("&lt;script&gt;"));
  const htmlAnon = await call(base, "GET", `/merchants/${merchantId}/invoices/${invoice.id}.html`);
  assert.equal(htmlAnon.status, 401);

  // Suspend (D-066): session + fresh login keep read/export grace,
  // new orders are refused; admin fine.
  const suspend = await call(base, "POST", `/admin/merchants/${merchantId}/suspend`, {
    token: adminToken,
    body: { reason: "مراجعة" },
  });
  assert.equal(suspend.status, 200);
  const sessionUse = await call(base, "GET", `/merchants/${merchantId}/orders`, { token });
  assert.equal(sessionUse.status, 200);
  const createWhileSuspended = await call(
    base,
    "POST",
    `/merchants/${merchantId}/orders`,
    { token, body: orderBody() },
  );
  assert.equal(createWhileSuspended.status, 403);
  assert.equal(createWhileSuspended.data.error.code, "MERCHANT_SUSPENDED");
  const exportWhileSuspended = await call(
    base,
    "GET",
    `/merchants/${merchantId}/export/orders.csv`,
    { token },
  );
  assert.equal(exportWhileSuspended.status, 200);
  const login = await call(base, "POST", "/login", {
    body: { email: "owner@shop.example", password: "owner-password-1" },
  });
  assert.equal(login.status, 200);
  const adminView = await call(base, "GET", `/admin/merchants/${merchantId}`, {
    token: adminToken,
  });
  assert.equal(adminView.status, 200);
  assert.equal(adminView.data.merchant.merchant.status, "suspended");

  const reactivate = await call(base, "POST", `/admin/merchants/${merchantId}/reactivate`, {
    token: adminToken,
    body: {},
  });
  assert.equal(reactivate.status, 200);
  const loginAgain = await call(base, "POST", "/login", {
    body: { email: "owner@shop.example", password: "owner-password-1" },
  });
  assert.equal(loginAgain.status, 200);

  const audit = await call(base, "GET", `/admin/audit?merchantId=${merchantId}`, {
    token: adminToken,
  });
  const actions = audit.data.audit.map((a: any) => a.action);
  assert.ok(actions.includes("merchant_suspended"));
  assert.ok(actions.includes("merchant_reactivated"));
  assert.ok(actions.includes("invoice_paid"));
});

test("plan limits over HTTP carry code, Arabic message, and details", async (t) => {
  const { base } = await startServer(t);
  const adminToken = await bootstrapAdmin(base);
  const { signup, token, user } = await signupAndLogin(base);
  const merchantId = user.merchantId;
  await call(base, "POST", "/auth/email-verification/confirm", {
    body: { token: signup.data.devToken },
  });

  const plan = await call(base, "POST", "/admin/plans", {
    token: adminToken,
    body: {
      slug: "micro",
      name: "Micro",
      limits: { maxDrivers: 0, maxOrdersPerMonth: 1, maxStaffSeats: 1 },
    },
  });
  assert.equal(plan.status, 201);
  const change = await call(base, "POST", `/admin/merchants/${merchantId}/change-plan`, {
    token: adminToken,
    body: { planId: plan.data.plan.id },
  });
  assert.equal(change.status, 200);

  const first = await call(base, "POST", `/merchants/${merchantId}/orders`, {
    token,
    body: orderBody(),
  });
  assert.equal(first.status, 201);
  const second = await call(base, "POST", `/merchants/${merchantId}/orders`, {
    token,
    body: orderBody(),
  });
  assert.equal(second.status, 403);
  assert.equal(second.data.error.code, "PLAN_LIMIT_EXCEEDED");
  assert.deepEqual(second.data.error.details, {
    resource: "orders",
    limit: 1,
    usage: 1,
  });
  assert.match(second.data.error.messageAr, /حد باقتك/);
});

test("merchant settings endpoint: update, validation, manager-only", async (t) => {
  const { base } = await startServer(t);
  await bootstrapAdmin(base);
  const { token, user } = await signupAndLogin(base);
  const merchantId = user.merchantId;

  const before = await call(base, "GET", `/merchants/${merchantId}/settings`, { token });
  assert.equal(before.status, 200);
  assert.equal(before.data.notificationPreferences.customerOrderUpdates, true);

  const update = await call(base, "POST", `/merchants/${merchantId}/settings`, {
    token,
    body: {
      city: "جدة",
      phone: "0551234567",
      logoUrl: "https://example.com/logo.png",
      notificationPreferences: { merchantOutcomeAlerts: false },
    },
  });
  assert.equal(update.status, 200);
  assert.equal(update.data.merchant.profile.city, "جدة");
  assert.equal(update.data.merchant.notificationPreferences.merchantOutcomeAlerts, false);
  assert.equal(update.data.merchant.notificationPreferences.customerOrderUpdates, true);

  const badLogo = await call(base, "POST", `/merchants/${merchantId}/settings`, {
    token,
    body: { logoUrl: "javascript:alert(1)" },
  });
  assert.equal(badLogo.status, 400);
  const unknownPref = await call(base, "POST", `/merchants/${merchantId}/settings`, {
    token,
    body: { notificationPreferences: { sms: true } },
  });
  assert.equal(unknownPref.status, 400);
  const unknownField = await call(base, "POST", `/merchants/${merchantId}/settings`, {
    token,
    body: { status: "active" },
  });
  assert.equal(unknownField.status, 400);
});

test("admin page and dashboard signup section are served", async (t) => {
  const { base } = await startServer(t);
  const admin = await call(base, "GET", "/admin");
  assert.equal(admin.status, 200);
  assert.ok(admin.text.includes("إدارة المنصة"));
  const adminJs = await call(base, "GET", "/admin.js");
  assert.equal(adminJs.status, 200);
  const dash = await call(base, "GET", "/");
  assert.ok(dash.text.includes("signupForm"));
  // Billing/settings are client-rendered views in the rebuilt UI.
  const appJs = await call(base, "GET", "/app.js");
  assert.equal(appJs.status, 200);
  assert.ok(appJs.text.includes("renderBilling"));
  assert.ok(appJs.text.includes("renderSettings"));
});
