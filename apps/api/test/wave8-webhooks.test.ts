import assert from "node:assert/strict";
import { test } from "node:test";
import { createApp } from "../src/server.ts";
import { createWebhookSender } from "../src/webhooks.ts";

/**
 * Wave 8 webhook observability API (pattern 14, LEARNING-NOTES):
 * manager-only delivery log with latency + summary + filters, and
 * manual replay as a new audited delivery through the existing
 * SSRF-checked dispatcher, covered by Idempotency-Key deduplication.
 */

async function start(t: any, options: any = {}) {
  const app = createApp({
    rateLimits: { login: { limit: 1000, windowMs: 60000 } },
    serviceOptions: { confirmationCodeGen: () => "123456" },
    webhookResolver: async () => ["93.184.216.34"],
    webhookRetryBaseMs: 0,
    ...options,
  });
  await new Promise<void>((r) => app.server.listen(0, r));
  t.after(() => app.close());
  return { app, base: `http://127.0.0.1:${app.server.address().port}` };
}

async function call(
  base: string,
  method: string,
  path: string,
  token?: string,
  body?: unknown,
  headers: Record<string, string> = {},
) {
  const res = await fetch(base + path, {
    method,
    headers: {
      "content-type": "application/json",
      ...(token ? { authorization: `Bearer ${token}` } : {}),
      ...headers,
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  let data: any = {};
  try {
    data = JSON.parse(text);
  } catch {
    data = { text };
  }
  return { status: res.status, data, text, headers: res.headers };
}

async function setup(base: string) {
  const boot = await call(base, "POST", "/bootstrap", undefined, {
    name: "Admin",
    email: "admin@x.com",
    password: "AdminPass123!",
  });
  assert.equal(boot.status, 201, boot.text);
  const admin = boot.data.token;
  const makeMerchant = async (name: string, email: string) => {
    const m = await call(base, "POST", "/merchants", admin, { name });
    assert.equal(m.status, 201, m.text);
    const merchantId = m.data.merchant.id;
    const user = await call(
      base,
      "POST",
      `/merchants/${merchantId}/users`,
      admin,
      { name: "Mgr", email, role: "merchant_manager", password: "ManagerPass123!" },
    );
    assert.equal(user.status, 201, user.text);
    const login = await call(base, "POST", "/login", undefined, {
      email,
      password: "ManagerPass123!",
    });
    return { merchantId, manager: login.data.token };
  };
  const a = await makeMerchant("Store A", "mgr-a@x.com");
  const b = await makeMerchant("Store B", "mgr-b@x.com");
  const drv = await call(base, "POST", `/merchants/${a.merchantId}/drivers`, admin, {
    name: "Driver",
    email: "driver@x.com",
    phone: "0500000001",
    password: "DriverPass123!",
  });
  assert.equal(drv.status, 201, drv.text);
  const driverLogin = await call(base, "POST", "/login", undefined, {
    email: "driver@x.com",
    password: "DriverPass123!",
  });
  return { admin, a, b, driver: driverLogin.data.token };
}

function orderBody() {
  return {
    customerName: "Customer",
    customerPhone: "0555555555",
    pickupAddress: "Store",
    dropoffAddress: "Home",
    items: [{ description: "Box", quantity: 1 }],
    codAmountMinor: 10000,
  };
}

async function makeWebhook(base: string, merchant: any) {
  const created = await call(
    base,
    "POST",
    `/merchants/${merchant.merchantId}/webhooks`,
    merchant.manager,
    { url: "https://store.example.com/hook", events: ["order.created"] },
  );
  assert.equal(created.status, 201, created.text);
  return created.data.webhook.id as string;
}

test("delivery log: manager-only, tenant-isolated, latency, filters, summary", async (t) => {
  const received: any[] = [];
  const { app, base } = await start(t, {
    webhookFetch: async (url: any, init: any) => {
      await new Promise((r) => setTimeout(r, 12));
      received.push({ url: String(url), headers: init.headers, body: init.body });
      return new Response("{}", { status: 200 });
    },
  });
  const { a, b, driver } = await setup(base);
  const webhookId = await makeWebhook(base, a);
  const order = await call(
    base,
    "POST",
    `/merchants/${a.merchantId}/orders`,
    a.manager,
    orderBody(),
  );
  assert.equal(order.status, 201, order.text);
  await app.webhooks.drainOnce();
  const ping = await call(
    base,
    "POST",
    `/merchants/${a.merchantId}/webhooks/${webhookId}/test`,
    a.manager,
    {},
  );
  assert.equal(ping.status, 202, ping.text);
  assert.equal(received.length, 2);

  const log = await call(
    base,
    "GET",
    `/merchants/${a.merchantId}/webhook-deliveries`,
    a.manager,
  );
  assert.equal(log.status, 200, log.text);
  // Newest first, observability fields, payload never exposed.
  assert.deepEqual(
    log.data.deliveries.map((d: any) => d.event),
    ["webhook.test", "order.created"],
  );
  const first = log.data.deliveries[0];
  assert.equal(first.endpointId, webhookId);
  assert.equal(first.status, "delivered");
  assert.equal(first.attempts, 1);
  assert.equal(typeof first.lastLatencyMs, "number");
  assert.ok(first.lastLatencyMs >= 5, `latency ${first.lastLatencyMs}`);
  assert.deepEqual(first.attemptLatenciesMs, [first.lastLatencyMs]);
  assert.ok(!Number.isNaN(Date.parse(first.lastAttemptAt)));
  assert.equal(first.nextAttemptAt, null);
  assert.equal(first.lastError, null);
  assert.equal(first.replayOfDeliveryId, null);
  assert.equal(first.payload, undefined);
  assert.deepEqual(log.data.summary, {
    total: 2,
    delivered: 2,
    failed: 0,
    pending: 0,
    avgLatencyMs: log.data.summary.avgLatencyMs,
  });
  assert.equal(typeof log.data.summary.avgLatencyMs, "number");

  // Filters scope both the page and the summary; limit caps the page.
  const failedOnly = await call(
    base,
    "GET",
    `/merchants/${a.merchantId}/webhook-deliveries?status=failed`,
    a.manager,
  );
  assert.deepEqual(failedOnly.data.deliveries, []);
  assert.deepEqual(failedOnly.data.summary, {
    total: 0,
    delivered: 0,
    failed: 0,
    pending: 0,
    avgLatencyMs: null,
  });
  const byEndpoint = await call(
    base,
    "GET",
    `/merchants/${a.merchantId}/webhook-deliveries?endpointId=${webhookId}&limit=1`,
    a.manager,
  );
  assert.equal(byEndpoint.data.deliveries.length, 1);
  assert.equal(byEndpoint.data.summary.total, 2);
  const bogusEndpoint = await call(
    base,
    "GET",
    `/merchants/${a.merchantId}/webhook-deliveries?endpointId=nope`,
    a.manager,
  );
  assert.equal(bogusEndpoint.data.summary.total, 0);
  const capped = await call(
    base,
    "GET",
    `/merchants/${a.merchantId}/webhook-deliveries?limit=9999`,
    a.manager,
  );
  assert.equal(capped.status, 200, capped.text);
  assert.equal(capped.data.deliveries.length, 2);
  const badStatus = await call(
    base,
    "GET",
    `/merchants/${a.merchantId}/webhook-deliveries?status=bogus`,
    a.manager,
  );
  assert.equal(badStatus.status, 400);

  // Manager only + tenant isolation.
  const driverLog = await call(
    base,
    "GET",
    `/merchants/${a.merchantId}/webhook-deliveries`,
    driver,
  );
  assert.equal(driverLog.status, 403, driverLog.text);
  const crossTenant = await call(
    base,
    "GET",
    `/merchants/${a.merchantId}/webhook-deliveries`,
    b.manager,
  );
  assert.equal(crossTenant.status, 403, crossTenant.text);
  const ownEmpty = await call(
    base,
    "GET",
    `/merchants/${b.merchantId}/webhook-deliveries`,
    b.manager,
  );
  assert.equal(ownEmpty.status, 200);
  assert.equal(ownEmpty.data.summary.total, 0);
});

test("replay: new audited delivery, original preserved, idempotent, disabled rejected", async (t) => {
  let receiverStatus = 500;
  const received: any[] = [];
  const { app, base } = await start(t, {
    webhookMaxAttempts: 1,
    webhookFetch: async (_url: any, init: any) => {
      received.push({ headers: init.headers, body: init.body });
      return new Response("{}", { status: receiverStatus });
    },
  });
  const { a, b, driver } = await setup(base);
  const webhookId = await makeWebhook(base, a);
  await call(base, "POST", `/merchants/${a.merchantId}/orders`, a.manager, orderBody());
  await app.webhooks.drainOnce(); // 500 + maxAttempts 1 -> failed
  assert.equal(received.length, 1);
  const logBefore = await call(
    base,
    "GET",
    `/merchants/${a.merchantId}/webhook-deliveries`,
    a.manager,
  );
  const original = logBefore.data.deliveries[0];
  assert.equal(original.status, "failed");
  assert.equal(original.attempts, 1);
  assert.match(original.lastError, /HTTP 500/);
  assert.equal(logBefore.data.summary.failed, 1);

  // Cross-tenant / non-manager / unknown replays never send.
  const crossUnderOwn = await call(
    base,
    "POST",
    `/merchants/${b.merchantId}/webhook-deliveries/${original.id}/replay`,
    b.manager,
    {},
  );
  assert.equal(crossUnderOwn.status, 404, crossUnderOwn.text);
  const crossUnderA = await call(
    base,
    "POST",
    `/merchants/${a.merchantId}/webhook-deliveries/${original.id}/replay`,
    b.manager,
    {},
  );
  assert.equal(crossUnderA.status, 403, crossUnderA.text);
  const driverReplay = await call(
    base,
    "POST",
    `/merchants/${a.merchantId}/webhook-deliveries/${original.id}/replay`,
    driver,
    {},
  );
  assert.equal(driverReplay.status, 403, driverReplay.text);
  const unknown = await call(
    base,
    "POST",
    `/merchants/${a.merchantId}/webhook-deliveries/no-such-id/replay`,
    a.manager,
    {},
  );
  assert.equal(unknown.status, 404, unknown.text);
  assert.equal(received.length, 1);

  // Receiver healthy again: replay creates + sends a NEW delivery.
  receiverStatus = 200;
  const replay = await call(
    base,
    "POST",
    `/merchants/${a.merchantId}/webhook-deliveries/${original.id}/replay`,
    a.manager,
    {},
    { "idempotency-key": "wave8-replay-key-1" },
  );
  assert.equal(replay.status, 202, replay.text);
  const replayed = replay.data.delivery;
  assert.notEqual(replayed.id, original.id);
  assert.equal(replayed.replayOfDeliveryId, original.id);
  assert.equal(replayed.endpointId, webhookId);
  assert.equal(replayed.event, "order.created");
  assert.equal(replayed.status, "delivered");
  assert.equal(replayed.attempts, 1);
  assert.equal(typeof replayed.lastLatencyMs, "number");
  assert.equal(received.length, 2);
  assert.equal(received[1].headers["x-webhook-id"], replayed.id);
  assert.equal(JSON.parse(received[1].body).id, replayed.id);
  assert.equal(JSON.parse(received[1].body).event, "order.created");
  // Same payload content as the original send, apart from the id.
  const originalBody = JSON.parse(received[0].body);
  const replayBody = JSON.parse(received[1].body);
  assert.deepEqual(replayBody.data, originalBody.data);

  // Duplicate request with the same Idempotency-Key: stored response,
  // no second replay row, no second send.
  const duplicate = await call(
    base,
    "POST",
    `/merchants/${a.merchantId}/webhook-deliveries/${original.id}/replay`,
    a.manager,
    {},
    { "idempotency-key": "wave8-replay-key-1" },
  );
  assert.equal(duplicate.status, 202, duplicate.text);
  assert.equal(duplicate.data.delivery.id, replayed.id);
  assert.equal(duplicate.headers.get("idempotent-replay"), "true");
  assert.equal(received.length, 2);

  // Original preserved; both rows visible; replay audited; chain valid.
  const logAfter = await call(
    base,
    "GET",
    `/merchants/${a.merchantId}/webhook-deliveries`,
    a.manager,
  );
  assert.equal(logAfter.data.summary.total, 2);
  const originalAfter = logAfter.data.deliveries.find(
    (d: any) => d.id === original.id,
  );
  assert.equal(originalAfter.status, "failed");
  assert.equal(originalAfter.attempts, 1);
  const audit = await call(base, "GET", `/merchants/${a.merchantId}/audit`, a.manager);
  assert.equal(audit.status, 200, audit.text);
  const replayEntry = audit.data.audit.find((e: any) =>
    String(e.note ?? "").includes("Webhook delivery replayed"),
  );
  assert.ok(replayEntry, JSON.stringify(audit.data.audit));
  assert.ok(replayEntry.note.includes(`original=${original.id}`));
  assert.ok(replayEntry.note.includes(`replay=${replayed.id}`));
  const verify = await call(
    base,
    "GET",
    `/merchants/${a.merchantId}/audit/verify`,
    a.manager,
  );
  assert.equal(verify.status, 200, verify.text);
  assert.equal(verify.data.verification.valid, true, verify.text);

  // Disabled endpoint: clear 409, nothing queued or sent.
  const disabled = await call(
    base,
    "POST",
    `/merchants/${a.merchantId}/webhooks/${webhookId}`,
    a.manager,
    { enabled: false },
  );
  assert.equal(disabled.status, 200, disabled.text);
  const replayDisabled = await call(
    base,
    "POST",
    `/merchants/${a.merchantId}/webhook-deliveries/${original.id}/replay`,
    a.manager,
    {},
  );
  assert.equal(replayDisabled.status, 409, replayDisabled.text);
  assert.match(replayDisabled.data.error?.message ?? replayDisabled.text, /disabled/i);
  assert.equal(received.length, 2);
  const logFinal = await call(
    base,
    "GET",
    `/merchants/${a.merchantId}/webhook-deliveries`,
    a.manager,
  );
  assert.equal(logFinal.data.summary.total, 2);
});

test("sender records attempt latency on success, failure, and SSRF rejection", async () => {
  const endpoint: any = {
    id: "ep-1",
    merchantId: "m-1",
    url: "https://store.example.com/hook",
    events: ["order.created"],
    secret: "whsec_test",
    enabled: true,
    disabledReason: null,
    consecutiveFailures: 0,
    createdBy: "u-1",
    createdAt: "2026-12-14T00:00:00.000Z",
    updatedAt: "2026-12-14T00:00:00.000Z",
  };
  const delivery: any = {
    id: "d-1",
    merchantId: "m-1",
    endpointId: "ep-1",
    event: "order.created",
    payload: { event: "order.created", id: "d-1" },
    status: "pending",
    attempts: 1,
    lastError: null,
    lastStatusCode: null,
    nextAttemptAt: null,
    createdAt: "2026-12-14T00:00:00.000Z",
    deliveredAt: null,
  };
  const ticks = [1000, 1042, 2000, 2007];
  const sender = createWebhookSender({
    resolver: async () => ["93.184.216.34"],
    monotonicNow: () => ticks.shift() ?? 0,
    fetchImpl: (async () => new Response("{}", { status: 500 })) as any,
  });
  assert.equal(await sender(delivery, endpoint), 500);
  assert.equal(delivery.lastLatencyMs, 42);
  assert.deepEqual(delivery.attemptLatenciesMs, [42]);
  assert.ok(!Number.isNaN(Date.parse(delivery.lastAttemptAt)));

  const throwing = createWebhookSender({
    resolver: async () => ["93.184.216.34"],
    monotonicNow: () => ticks.shift() ?? 0,
    fetchImpl: (async () => {
      throw new Error("connection refused");
    }) as any,
  });
  await assert.rejects(() => throwing(delivery, endpoint), /connection refused/);
  assert.equal(delivery.lastLatencyMs, 7);
  assert.deepEqual(delivery.attemptLatenciesMs, [42, 7]);

  // SSRF-blocked attempts are timed too (dispatcher persists the row).
  const blockedTicks = [5000, 5015];
  const blocked = createWebhookSender({
    resolver: async () => ["127.0.0.1"],
    monotonicNow: () => blockedTicks.shift() ?? 0,
    fetchImpl: (async () => new Response("{}", { status: 200 })) as any,
  });
  await assert.rejects(() => blocked(delivery, endpoint), /public IP/);
  assert.equal(delivery.lastLatencyMs, 15);
  assert.deepEqual(delivery.attemptLatenciesMs, [42, 7, 15]);
});
