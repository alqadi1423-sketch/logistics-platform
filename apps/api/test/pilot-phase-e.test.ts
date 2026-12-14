import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { promisify } from "node:util";
import { createApp } from "../src/server.ts";

const execFileAsync = promisify(execFile);

async function startServer(t: any): Promise<string> {
  const app = createApp({
    serviceOptions: { confirmationCodeGen: () => "123456" },
  });
  await new Promise<void>((resolve) => app.server.listen(0, resolve));
  t.after(() => app.close());
  return `http://127.0.0.1:${app.server.address().port}`;
}

async function call(base: string, method: string, path: string, options: any = {}) {
  const res = await fetch(base + path, {
    method,
    headers: {
      ...(options.rawBody !== undefined
        ? { "content-type": options.contentType ?? "text/csv; charset=utf-8" }
        : { "content-type": "application/json" }),
      ...(options.token ? { authorization: `Bearer ${options.token}` } : {}),
    },
    body:
      options.rawBody !== undefined
        ? options.rawBody
        : options.body === undefined
          ? undefined
          : JSON.stringify(options.body),
  });
  const text = await res.text();
  let data: any = {};
  try {
    data = JSON.parse(text);
  } catch {
    // CSV responses land here.
  }
  return { status: res.status, data, text, headers: res.headers };
}

async function setupMerchant(base: string): Promise<any> {
  const boot = await call(base, "POST", "/bootstrap", {
    body: { name: "Admin", email: "admin@example.com" },
  });
  assert.equal(boot.status, 201);
  const adminToken = boot.data.token;
  const merchantRes = await call(base, "POST", "/merchants", {
    token: adminToken,
    body: { name: "Pilot Store" },
  });
  const merchantId = merchantRes.data.merchant.id;

  const makeUser = async (name: string, email: string, role: string) => {
    const res = await call(base, "POST", `/merchants/${merchantId}/users`, {
      token: adminToken,
      body: { name, email, role },
    });
    assert.equal(res.status, 201);
    const login = await call(base, "POST", "/login", {
      body: { accessKey: res.data.accessKey },
    });
    return { user: res.data.user, token: login.data.token };
  };
  const manager = await makeUser("Manager", "manager@example.com", "merchant_manager");
  const staff = await makeUser("Staff", "staff@example.com", "merchant_staff");

  const driverRes = await call(base, "POST", `/merchants/${merchantId}/drivers`, {
    token: manager.token,
    body: { name: "Driver", email: "driver@example.com", phone: "0500000000" },
  });
  assert.equal(driverRes.status, 201);
  const driverLogin = await call(base, "POST", "/login", {
    body: {
      userId: driverRes.data.driver.userId,
      accessKey: driverRes.data.accessKey,
    },
  });
  return {
    adminToken,
    merchantId,
    managerToken: manager.token,
    staffToken: staff.token,
    driver: driverRes.data.driver,
    driverToken: driverLogin.data.token,
  };
}

test("weekly report endpoint: manager/admin only, validated weekStart", async (t) => {
  const base = await startServer(t);
  const ctx = await setupMerchant(base);
  const path = `/merchants/${ctx.merchantId}/reports/weekly?weekStart=2026-12-14`;

  const ok = await call(base, "GET", path, { token: ctx.managerToken });
  assert.equal(ok.status, 200);
  assert.equal(ok.data.report.weekStart, "2026-12-14");
  assert.equal(ok.data.report.weekEnd, "2026-12-20");
  assert.equal(ok.data.report.ordersCreated, 0);
  assert.equal(ok.data.report.medianCreatedToDeliveredMinutes, null);

  const byAdmin = await call(base, "GET", path, { token: ctx.adminToken });
  assert.equal(byAdmin.status, 200);

  for (const token of [ctx.staffToken, ctx.driverToken]) {
    const denied = await call(base, "GET", path, { token });
    assert.equal(denied.status, 403);
  }
  const anonymous = await call(base, "GET", path);
  assert.equal(anonymous.status, 401);

  const bad = await call(
    base,
    "GET",
    `/merchants/${ctx.merchantId}/reports/weekly?weekStart=2026-02-30`,
    { token: ctx.managerToken },
  );
  assert.equal(bad.status, 400);

  // No weekStart: defaults to the current week's Monday.
  const defaulted = await call(
    base,
    "GET",
    `/merchants/${ctx.merchantId}/reports/weekly`,
    { token: ctx.managerToken },
  );
  assert.equal(defaulted.status, 200);
  assert.match(defaulted.data.report.weekStart, /^\d{4}-\d{2}-\d{2}$/);
});

test("export endpoints: CSV escaping, no secrets, manager only", async (t) => {
  const base = await startServer(t);
  const ctx = await setupMerchant(base);

  const orderRes = await call(base, "POST", `/merchants/${ctx.merchantId}/orders`, {
    token: ctx.managerToken,
    body: {
      customerName: '=HYPERLINK("x"), "سارة"',
      customerPhone: "0511111111",
      pickupAddress: "Warehouse",
      dropoffAddress: "Home\nSecond line",
      items: [{ description: "Box, large", quantity: 2 }],
      codAmountMinor: 15000,
    },
  });
  assert.equal(orderRes.status, 201);
  const order = orderRes.data.order;
  const orderPath = `/merchants/${ctx.merchantId}/orders/${order.id}`;
  await call(base, "POST", `${orderPath}/assign`, {
    token: ctx.managerToken,
    body: { driverId: ctx.driver.id },
  });
  await call(base, "POST", `${orderPath}/status`, {
    token: ctx.driverToken,
    body: { to: "picked_up" },
  });
  await call(base, "POST", `${orderPath}/status`, {
    token: ctx.driverToken,
    body: { to: "in_transit" },
  });
  const delivered = await call(base, "POST", `${orderPath}/deliver`, {
    token: ctx.driverToken,
    body: {
      proof: { type: "confirmation_code", code: "123456" },
      collectedMinor: 10000,
      allowPartial: true,
    },
  });
  assert.equal(delivered.status, 200);
  await call(
    base,
    "POST",
    `/merchants/${ctx.merchantId}/drivers/${ctx.driver.id}/handovers`,
    { token: ctx.managerToken, body: { amountMinor: 6000, note: "نقد" } },
  );

  const ordersCsv = await call(
    base,
    "GET",
    `/merchants/${ctx.merchantId}/export/orders.csv`,
    { token: ctx.managerToken },
  );
  assert.equal(ordersCsv.status, 200);
  assert.match(ordersCsv.headers.get("content-type"), /text\/csv/);
  assert.match(ordersCsv.headers.get("content-disposition"), /orders\.csv/);
  // Formula-injection guard + RFC4180 quoting of comma/quote/newline.
  assert.ok(ordersCsv.text.includes(`"'=HYPERLINK(""x""), ""سارة"""`));
  assert.ok(ordersCsv.text.includes('"Home\nSecond line"'));
  assert.ok(ordersCsv.text.includes('"Box, large x2"'));
  assert.ok(!ordersCsv.text.includes(order.trackingToken));
  assert.ok(!ordersCsv.text.includes("trackingToken"));
  assert.ok(!ordersCsv.text.includes("confirmationCodeHash"));

  const settlementsCsv = await call(
    base,
    "GET",
    `/merchants/${ctx.merchantId}/export/settlements.csv`,
    { token: ctx.managerToken },
  );
  assert.equal(settlementsCsv.status, 200);
  assert.ok(settlementsCsv.text.includes("collection"));
  assert.ok(settlementsCsv.text.includes("15000,10000,5000,true"));
  assert.ok(settlementsCsv.text.includes("handover"));
  assert.ok(settlementsCsv.text.includes(",6000,نقد"));

  for (const token of [ctx.staffToken, ctx.driverToken, ctx.adminToken]) {
    const denied = await call(
      base,
      "GET",
      `/merchants/${ctx.merchantId}/export/orders.csv`,
      { token },
    );
    assert.equal(denied.status, 403);
  }
});

test("import endpoint: CSV body, atomic errors, media type, manager only", async (t) => {
  const base = await startServer(t);
  const ctx = await setupMerchant(base);
  const path = `/merchants/${ctx.merchantId}/orders/import`;
  const header =
    "customerName,customerPhone,pickupAddress,dropoffAddress,itemDescription,codAmountMinor";

  const ok = await call(base, "POST", path, {
    token: ctx.managerToken,
    rawBody: `${header}\nسارة,0551234567,المتجر,البيت,صندوق,25900\nخالد,0559876543,المتجر,البيت,ظرف,0\n`,
  });
  assert.equal(ok.status, 201);
  assert.equal(ok.data.imported, 2);
  assert.equal(ok.data.orderIds.length, 2);

  const bad = await call(base, "POST", path, {
    token: ctx.managerToken,
    rawBody: `${header}\nسارة,0551234567,المتجر,البيت,صندوق,100\nخالد,bad,المتجر,البيت,ظرف,0\n`,
  });
  assert.equal(bad.status, 400);
  assert.deepEqual(bad.data.errors.map((e: any) => e.row), [3]);

  const list = await call(base, "GET", `/merchants/${ctx.merchantId}/orders`, {
    token: ctx.managerToken,
  });
  assert.equal(list.data.orders.length, 2); // failed import added nothing

  const wrongType = await call(base, "POST", path, {
    token: ctx.managerToken,
    rawBody: "{}",
    contentType: "application/json",
  });
  assert.equal(wrongType.status, 415);

  const staffDenied = await call(base, "POST", path, {
    token: ctx.staffToken,
    rawBody: `${header}\nسارة,0551234567,المتجر,البيت,صندوق,100\n`,
  });
  assert.equal(staffDenied.status, 403);
});

test("onboard script: dry-run validates without network, bad config fails", async () => {
  const dir = mkdtempSync(join(tmpdir(), "onboard-"));
  const configPath = join(dir, "onboard.json");
  writeFileSync(
    configPath,
    JSON.stringify({
      baseUrl: "https://pilot.example.com",
      admin: { email: "admin@example.com", password: "admin-password-1" },
      merchant: { name: "متجر التجربة" },
      manager: {
        name: "مدير",
        email: "manager@example.com",
        password: "manager-password-1",
      },
      drivers: [
        {
          name: "مندوب",
          email: "driver@example.com",
          phone: "0500000000",
          vehicle: "Van",
        },
      ],
    }),
  );
  const script = join(process.cwd(), "scripts/onboard-merchant.mjs");
  const { stdout } = await execFileAsync("node", [
    script,
    "--config",
    configPath,
    "--dry-run",
  ]);
  assert.match(stdout, /تجربة جافة/);
  assert.match(stdout, /متجر التجربة/);
  assert.ok(!stdout.includes("admin-password-1"));
  assert.ok(!stdout.includes("manager-password-1"));

  writeFileSync(configPath, JSON.stringify({ baseUrl: "pilot" }));
  await assert.rejects(
    execFileAsync("node", [script, "--config", configPath, "--dry-run"]),
    (error: any) => {
      assert.match(error.stderr, /إعدادات غير صالحة/);
      return true;
    },
  );
});
