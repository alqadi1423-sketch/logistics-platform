import assert from "node:assert/strict";
import { test } from "node:test";
import { createApp } from "../src/server.ts";

/**
 * Wave 6 part A API: onboarding wizard progress endpoint.
 * Progress is stored on the merchant record (settings has no
 * free-form store) so the wizard resumes across devices.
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
  await call(base, "POST", `/merchants/${merchantId}/users`, admin,
    { name: "Mgr", email: "mgr@x.com", role: "merchant_manager", password: "ManagerPass123!" });
  await call(base, "POST", `/merchants/${merchantId}/users`, admin,
    { name: "Staff", email: "staff@x.com", role: "merchant_staff", password: "StaffPass123!" });
  await call(base, "POST", `/merchants/${merchantId}/drivers`, admin,
    { name: "Driver", email: "driver@x.com", phone: "0500000001", password: "DriverPass123!" });
  const m2 = await call(base, "POST", "/merchants", admin, { name: "Other" });
  const otherId = m2.data.merchant.id;
  await call(base, "POST", `/merchants/${otherId}/users`, admin,
    { name: "OtherMgr", email: "other@x.com", role: "merchant_manager", password: "OtherPass123!" });
  const login = async (email: string, password: string) =>
    (await call(base, "POST", "/login", undefined, { email, password })).data.token;
  return {
    admin, merchantId, otherId,
    manager: await login("mgr@x.com", "ManagerPass123!"),
    staff: await login("staff@x.com", "StaffPass123!"),
    driver: await login("driver@x.com", "DriverPass123!"),
    otherManager: await login("other@x.com", "OtherPass123!"),
  };
}

test("onboarding: defaults, partial progress, resume point, completion", async (t) => {
  const { base } = await start(t);
  const c = await setup(base);
  const path = `/merchants/${c.merchantId}/onboarding`;

  const fresh = await call(base, "GET", path, c.manager);
  assert.equal(fresh.status, 200, JSON.stringify(fresh.data));
  assert.deepEqual(fresh.data.onboarding.steps, {
    branch: "pending", zone: "pending", driver: "pending", pricing: "pending",
  });
  assert.equal(fresh.data.onboarding.currentStep, "branch");
  assert.equal(fresh.data.onboarding.completedAt, null);
  assert.equal(fresh.data.onboarding.dismissedAt, null);

  // Done + skipped steps advance the resume point server-side.
  const step1 = await call(base, "POST", path, c.manager,
    { steps: { branch: "done", zone: "skipped" } });
  assert.equal(step1.status, 200, JSON.stringify(step1.data));
  assert.equal(step1.data.onboarding.currentStep, "driver");
  assert.equal(step1.data.onboarding.completedAt, null);
  assert.ok(step1.data.onboarding.updatedAt);

  // A fresh read (another device/session) resumes at the same step.
  const resumed = await call(base, "GET", path, c.manager);
  assert.equal(resumed.data.onboarding.currentStep, "driver");
  assert.equal(resumed.data.onboarding.steps.zone, "skipped");

  // Settling every step stamps completion and clears the resume point.
  const done = await call(base, "POST", path, c.manager,
    { steps: { driver: "done", pricing: "skipped" } });
  assert.ok(done.data.onboarding.completedAt);
  assert.equal(done.data.onboarding.currentStep, null);

  // Reopening a step clears completion honestly.
  const reopened = await call(base, "POST", path, c.manager,
    { steps: { pricing: "pending" } });
  assert.equal(reopened.data.onboarding.completedAt, null);
  assert.equal(reopened.data.onboarding.currentStep, "pricing");

  // Explicit early completion keeps remaining steps recorded as-is.
  const early = await call(base, "POST", path, c.manager, { completed: true });
  assert.ok(early.data.onboarding.completedAt);
  assert.equal(early.data.onboarding.steps.pricing, "pending");

  // Dismissing the banner does not clear completion or steps.
  const dismissed = await call(base, "POST", path, c.manager,
    { dismissed: true });
  assert.ok(dismissed.data.onboarding.dismissedAt);
  assert.ok(dismissed.data.onboarding.completedAt);
  assert.equal(dismissed.data.onboarding.steps.branch, "done");

  // Reset returns to a fresh wizard.
  const reset = await call(base, "POST", path, c.manager, { reset: true });
  assert.deepEqual(reset.data.onboarding.steps, {
    branch: "pending", zone: "pending", driver: "pending", pricing: "pending",
  });
  assert.equal(reset.data.onboarding.currentStep, "branch");
  assert.equal(reset.data.onboarding.completedAt, null);
  assert.equal(reset.data.onboarding.dismissedAt, null);
});

test("onboarding: manager-only, tenant-isolated, validated", async (t) => {
  const { base } = await start(t);
  const c = await setup(base);
  const path = `/merchants/${c.merchantId}/onboarding`;

  for (const [label, token] of [
    ["staff", c.staff], ["driver", c.driver],
    ["other merchant manager", c.otherManager], ["platform admin", c.admin],
  ] as const) {
    assert.equal((await call(base, "GET", path, token)).status, 403, label);
    assert.equal(
      (await call(base, "POST", path, token, { steps: { branch: "done" } })).status,
      403, label);
  }
  assert.equal((await call(base, "GET", path)).status, 401);

  // The other merchant's progress is untouched by this merchant's.
  await call(base, "POST", path, c.manager, { steps: { branch: "done" } });
  const other = await call(base, "GET",
    `/merchants/${c.otherId}/onboarding`, c.otherManager);
  assert.equal(other.data.onboarding.steps.branch, "pending");

  for (const body of [
    { steps: { warehouse: "done" } },
    { steps: { branch: "finished" } },
    { steps: "branch" },
    { currentStep: "checkout" },
    { completed: "yes" },
    { dismissed: 1 },
    { reset: "all" },
    { unknownField: true },
  ]) {
    const res = await call(base, "POST", path, c.manager, body);
    assert.equal(res.status, 400, JSON.stringify(body));
  }
  // Failed validation changed nothing.
  const after = await call(base, "GET", path, c.manager);
  assert.equal(after.data.onboarding.steps.branch, "done");
  assert.equal(after.data.onboarding.currentStep, "zone");
});
