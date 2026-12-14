import assert from "node:assert/strict";
import { test } from "node:test";
import { createApp } from "../src/server.ts";

/**
 * Wave 4 API: branches, order label/scan, operations intelligence,
 * retention of expired auth tokens + webhook log, invoice locking.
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
  return { status: res.status, data, text, headers: res.headers };
}
async function setup(base: string) {
  const boot = await call(base, "POST", "/bootstrap", undefined,
    { name: "Admin", email: "admin@x.com", password: "AdminPass123!" });
  const admin = boot.data.token;
  const m = await call(base, "POST", "/merchants", admin, { name: "Store" });
  const merchantId = m.data.merchant.id;
  const mgr = await call(base, "POST", `/merchants/${merchantId}/users`, admin,
    { name: "Mgr", email: "mgr@x.com", role: "merchant_manager", password: "ManagerPass123!" });
  await call(base, "POST", `/merchants/${merchantId}/users`, admin,
    { name: "Staff", email: "staff@x.com", role: "merchant_staff", password: "StaffPass123!" });
  const drv = await call(base, "POST", `/merchants/${merchantId}/drivers`, admin,
    { name: "Driver", email: "driver@x.com", phone: "0500000001", password: "DriverPass123!" });
  const m2 = await call(base, "POST", "/merchants", admin, { name: "Other" });
  const otherId = m2.data.merchant.id;
  const otherMgr = await call(base, "POST", `/merchants/${otherId}/users`, admin,
    { name: "OtherMgr", email: "other@x.com", role: "merchant_manager", password: "OtherPass123!" });
  const login = async (email: string, password: string) =>
    (await call(base, "POST", "/login", undefined, { email, password })).data.token;
  return {
    admin, merchantId, otherId,
    managerId: mgr.data.user.id,
    otherManagerId: otherMgr.data.user.id,
    driverId: drv.data.driver.id,
    manager: await login("mgr@x.com", "ManagerPass123!"),
    staff: await login("staff@x.com", "StaffPass123!"),
    driver: await login("driver@x.com", "DriverPass123!"),
    otherManager: await login("other@x.com", "OtherPass123!"),
  };
}
const orderBody = (extra: any = {}) => ({
  customerName: "Customer", customerPhone: "0555555555",
  pickupAddress: "Store", dropoffAddress: "Home",
  items: [{ description: "Box", quantity: 1 }], codAmountMinor: 10000,
  ...extra,
});

test("branches CRUD, order branch, label, scan, filters", async (t) => {
  const { base } = await start(t);
  const c = await setup(base);
  const staffCreate = await call(base, "POST",
    `/merchants/${c.merchantId}/branches`, c.staff, { name: "North" });
  assert.equal(staffCreate.status, 403);
  const created = await call(base, "POST",
    `/merchants/${c.merchantId}/branches`, c.manager,
    { name: "North", code: "N1", city: "Riyadh", location: { lat: 24.8, lng: 46.7 } });
  assert.equal(created.status, 201, JSON.stringify(created.data));
  const branchId = created.data.branch.id;
  const list = await call(base, "GET",
    `/merchants/${c.merchantId}/branches`, c.manager);
  assert.equal(list.data.branches.length, 1);
  assert.equal(
    (await call(base, "GET", `/merchants/${c.merchantId}/branches`, c.staff)).status,
    403,
  );
  assert.equal(
    (await call(base, "GET", `/merchants/${c.merchantId}/branches/${branchId}`, c.otherManager)).status,
    403,
  );

  const order = await call(base, "POST",
    `/merchants/${c.merchantId}/orders`, c.manager, orderBody({ branchId }));
  assert.equal(order.status, 201, JSON.stringify(order.data));
  assert.equal(order.data.order.branchId, branchId);
  assert.equal(order.data.order.orderNumber, 1);
  const plain = await call(base, "POST",
    `/merchants/${c.merchantId}/orders`, c.manager, orderBody());
  assert.equal(plain.data.order.branchId, null);

  const filtered = await call(base, "GET",
    `/merchants/${c.merchantId}/orders?branchId=${branchId}`, c.manager);
  assert.deepEqual(filtered.data.orders.map((o: any) => o.id), [order.data.order.id]);
  const daily = await call(base, "GET",
    `/merchants/${c.merchantId}/reports/daily?branchId=${branchId}`, c.manager);
  assert.equal(daily.data.report.branchId, branchId);
  assert.equal(daily.data.report.ordersCreated, 1);

  const label = await call(base, "GET",
    `/merchants/${c.merchantId}/orders/${order.data.order.id}/label`, c.staff);
  assert.equal(label.status, 200, JSON.stringify(label.data));
  assert.equal(label.data.label.orderNumber, 1);
  assert.match(label.data.label.barcodeSvg, /<svg /);
  assert.equal(label.data.label.branchName, "North");
  assert.equal(
    (await call(base, "GET",
      `/merchants/${c.merchantId}/orders/${order.data.order.id}/label`, c.driver)).status,
    403,
  );

  const scan = await call(base, "GET",
    `/merchants/${c.merchantId}/orders/by-order-number/1`, c.staff);
  assert.equal(scan.data.order.id, order.data.order.id);
  assert.equal(scan.data.order.confirmationCodeHash, undefined);
  assert.equal(
    (await call(base, "GET",
      `/merchants/${c.merchantId}/orders/by-order-number/1`, c.driver)).status,
    403, // not assigned yet
  );
  assert.equal(
    (await call(base, "GET",
      `/merchants/${c.merchantId}/orders/by-order-number/abc`, c.manager)).status,
    400,
  );
  assert.equal(
    (await call(base, "GET",
      `/merchants/${c.otherId}/orders/by-order-number/1`, c.otherManager)).status,
    404, // tenant-scoped: number 1 is not theirs
  );

  const del = await call(base, "DELETE",
    `/merchants/${c.merchantId}/branches/${branchId}`, c.manager);
  assert.equal(del.status, 400); // referenced by order
  const deactivate = await call(base, "POST",
    `/merchants/${c.merchantId}/branches/${branchId}`, c.manager,
    { active: false });
  assert.equal(deactivate.data.branch.active, false);
});

test("operations endpoints: manager-only, suggestion, reports, journal CSV", async (t) => {
  const { app, base } = await start(t);
  const c = await setup(base);
  for (const [lat, lng] of [[24.71, 46.71], [24.72, 46.72], [24.73, 46.73]]) {
    const res = await call(base, "POST", `/merchants/${c.merchantId}/orders`,
      c.manager, orderBody({ dropoffLocation: { lat, lng } }));
    assert.equal(res.status, 201);
  }
  await call(base, "POST", `/merchants/${c.merchantId}/orders`, c.manager, orderBody());

  const suggestion = await call(base, "POST",
    `/merchants/${c.merchantId}/operations/route-suggestion`, c.manager,
    { source: "unassigned", startLocation: { lat: 24.7, lng: 46.7 } });
  assert.equal(suggestion.status, 200, JSON.stringify(suggestion.data));
  assert.equal(suggestion.data.suggestion.suggestionOnly, true);
  assert.equal(suggestion.data.suggestion.stops.length, 3);
  assert.equal(suggestion.data.suggestion.withoutCoordinates.length, 1);
  assert.ok(suggestion.data.suggestion.totalDistanceMeters > 0);
  assert.equal(
    (await call(base, "POST",
      `/merchants/${c.merchantId}/operations/route-suggestion`, c.staff, {})).status,
    403,
  );

  const anomalies = await call(base, "GET",
    `/merchants/${c.merchantId}/operations/cash-anomalies`, c.manager);
  assert.equal(anomalies.status, 200);
  assert.equal(anomalies.data.report.thresholdsAreProposal, true);
  assert.equal(anomalies.data.report.flaggedDrivers, 0);
  assert.equal(
    (await call(base, "GET",
      `/merchants/${c.merchantId}/operations/cash-anomalies`, c.staff)).status,
    403,
  );

  const today = await app.service.merchantLocalToday(c.merchantId);
  const rec = await call(base, "GET",
    `/merchants/${c.merchantId}/operations/reconciliation?date=${today}`, c.manager);
  assert.equal(rec.status, 200, JSON.stringify(rec.data));
  assert.equal(rec.data.reconciliation.balanced, true);
  assert.equal(rec.data.reconciliation.equation.differenceMinor, 0);

  const journalJson = await call(base, "GET",
    `/merchants/${c.merchantId}/operations/accounting-journal.csv?date=${today}&format=json`,
    c.manager);
  assert.equal(journalJson.status, 200);
  assert.equal(journalJson.data.journal.totals.differenceMinor, 0);
  const journalCsv = await call(base, "GET",
    `/merchants/${c.merchantId}/operations/accounting-journal.csv?date=${today}`,
    c.manager);
  assert.equal(journalCsv.status, 200);
  assert.match(journalCsv.headers.get("content-type") ?? "", /text\/csv/);
  assert.match(journalCsv.text, /entryId,date,accountCode/);
  assert.equal(
    (await call(base, "GET",
      `/merchants/${c.merchantId}/operations/accounting-journal.csv`, c.staff)).status,
    403,
  );
});

test("retention purge: expired auth tokens scoped, webhook log, dry-run", async (t) => {
  const { app, base } = await start(t);
  const c = await setup(base);
  const now = Date.now();
  const insertToken = (hash: string, userId: string, purpose: string, expires: number) =>
    app.db.prepare(
      "INSERT INTO auth_tokens (token_hash, user_id, purpose, expires_at) VALUES (?, ?, ?, ?)",
    ).run(hash, userId, purpose, expires);
  insertToken("h1", c.managerId, "password_reset", now - 1000);
  insertToken("h2", c.managerId, "email_verification", now - 1000);
  insertToken("h3", c.managerId, "password_reset", now + 3600_000); // live
  insertToken("h4", c.otherManagerId, "password_reset", now - 1000); // other tenant
  await app.repo.insertWebhookDelivery({
    id: "w-old", merchantId: c.merchantId, endpointId: "ep-1",
    event: "order.created", payload: {}, status: "failed", attempts: 5,
    lastError: "x", lastStatusCode: 500, nextAttemptAt: null,
    createdAt: "2020-01-01T00:00:00.000Z", deliveredAt: null,
  });

  const dry = await call(base, "POST",
    `/merchants/${c.merchantId}/retention-purge`, c.manager, {});
  assert.equal(dry.status, 200, JSON.stringify(dry.data));
  assert.equal(dry.data.dryRun, true);
  assert.equal(dry.data.authTokensPurged, 2);
  assert.deepEqual(dry.data.authTokensByPurpose, {
    passwordReset: 1, emailVerification: 1,
  });
  assert.equal(dry.data.webhookDeliveriesDeleted, 1);
  // Dry-run deleted nothing (setup also minted live verification
  // tokens, so check our four fixture hashes specifically).
  const fixtureCount = () => (app.db.prepare(
    "SELECT COUNT(*) AS n FROM auth_tokens WHERE token_hash IN ('h1','h2','h3','h4')",
  ).get() as any).n;
  assert.equal(fixtureCount(), 4);

  const real = await call(base, "POST",
    `/merchants/${c.merchantId}/retention-purge`, c.manager, { dryRun: false });
  assert.equal(real.data.authTokensPurged, 2);
  const remaining = app.db
    .prepare(
      "SELECT token_hash FROM auth_tokens WHERE token_hash IN ('h1','h2','h3','h4') ORDER BY token_hash",
    )
    .all() as any[];
  assert.deepEqual(remaining.map((r) => r.token_hash), ["h3", "h4"]);
  assert.equal((await app.repo.listWebhookDeliveries()).length, 0);
});

test("invoice pay blocked by closed period over HTTP (409)", async (t) => {
  const { app, base } = await start(t);
  const c = await setup(base);
  const adminId = (await call(base, "GET", "/me", c.admin)).data.user.id;
  const plans = await app.service.listPlans();
  const starter = plans.find((p: any) => p.slug === "starter");
  await app.service.updatePlan(adminId, starter.id, { monthlyPriceMinor: 10000 });
  const signup = await app.service.signupMerchant({
    merchantName: "Shop", managerName: "Owner", email: "owner@shop.example",
  });
  await app.service.markEmailVerified(signup.manager.id);
  const invoice = await app.service.generateInvoice(adminId, signup.merchant.id, {});
  await app.service.closeFinancialPeriod(signup.manager.id, signup.merchant.id, {
    periodStart: invoice.periodStart, periodEnd: invoice.periodEnd,
  });
  const pay = await call(base, "POST",
    `/admin/invoices/${invoice.id}/pay`, c.admin, { amountMinor: 100 });
  assert.equal(pay.status, 409, JSON.stringify(pay.data));
  assert.equal(pay.data.error.code, "FINANCIAL_PERIOD_CLOSED");
  const voidRes = await call(base, "POST",
    `/admin/invoices/${invoice.id}/void`, c.admin, {});
  assert.equal(voidRes.status, 409);
  const credit = await call(base, "POST",
    `/admin/invoices/${invoice.id}/credit-notes`, c.admin,
    { amountMinor: 100, reason: "x" });
  assert.equal(credit.status, 409);
});
