import assert from "node:assert/strict";
import { test } from "node:test";
import { InMemoryRepository } from "../src/repository.ts";
import { LogisticsService } from "../src/services.ts";

async function setup() {
  let seq = 0;
  let clock = "2026-12-10T08:00:00.000Z";
  const repo = new InMemoryRepository();
  const service = new LogisticsService(repo, {
    idGen: () => `id-${++seq}`,
    now: () => clock,
    trackingTokenGen: () => `token-${++seq}-unguessable`,
    confirmationCodeGen: () => "123456",
  });
  const admin = await service.bootstrapPlatformAdmin({
    name: "Admin",
    email: "admin@example.com",
  });
  const merchantA = await service.createMerchant(admin.id, { name: "Store A" });
  const merchantB = await service.createMerchant(admin.id, { name: "Store B" });
  const managerA = await service.createUser(admin.id, merchantA.id, {
    name: "Manager A",
    email: "manager-a@example.com",
    role: "merchant_manager",
  });
  const staffA = await service.createUser(managerA.id, merchantA.id, {
    name: "Staff A",
    email: "staff-a@example.com",
    role: "merchant_staff",
  });
  const driverA = await service.createDriver(managerA.id, merchantA.id, {
    name: "Driver A",
    email: "driver-a@example.com",
    phone: "0500000001",
  });
  const managerB = await service.createUser(admin.id, merchantB.id, {
    name: "Manager B",
    email: "manager-b@example.com",
    role: "merchant_manager",
  });
  return {
    repo,
    service,
    admin,
    merchantA,
    merchantB,
    managerA,
    staffA,
    driverA,
    managerB,
    setClock: (iso: string) => {
      clock = iso;
    },
  };
}

function orderInput(externalRef?: string) {
  return {
    externalRef: externalRef ?? null,
    customerName: "Customer",
    customerPhone: "0500000002",
    pickupAddress: "Store",
    dropoffAddress: "Home",
    items: [{ description: "Box", quantity: 1 }],
    codAmountMinor: 5000,
  };
}

test("externalRef: unique per merchant, lookup, other merchant may reuse", async () => {
  const ctx = await setup();
  const order = await ctx.service.createOrder(
    ctx.managerA.id,
    ctx.merchantA.id,
    orderInput("STORE-1"),
  );
  assert.equal(order.externalRef, "STORE-1");

  await assert.rejects(
    ctx.service.createOrder(ctx.managerA.id, ctx.merchantA.id, orderInput("STORE-1")),
    /externalRef already exists/,
  );
  // Same reference under a different merchant is a different order.
  const other = await ctx.service.createOrder(
    ctx.managerB.id,
    ctx.merchantB.id,
    orderInput("STORE-1"),
  );
  assert.notEqual(other.id, order.id);

  const found = await ctx.service.getOrderByExternalRef(
    ctx.staffA.id,
    ctx.merchantA.id,
    "STORE-1",
  );
  assert.equal(found.id, order.id);
  await assert.rejects(
    ctx.service.getOrderByExternalRef(ctx.managerA.id, ctx.merchantA.id, "NOPE"),
    /not found/,
  );
  // No externalRef at all stays allowed, repeatedly.
  await ctx.service.createOrder(ctx.managerA.id, ctx.merchantA.id, orderInput());
  await ctx.service.createOrder(ctx.managerA.id, ctx.merchantA.id, orderInput());
});

test("CSV import carries externalRef and rejects duplicates all-or-nothing", async () => {
  const ctx = await setup();
  const header =
    "customerName,customerPhone,pickupAddress,dropoffAddress,itemDescription,externalRef";
  const row = (ref: string) =>
    `Customer,0500000002,Store,Home,Box,${ref}`;
  const ok = await ctx.service.importOrders(
    ctx.managerA.id,
    ctx.merchantA.id,
    [header, row("CSV-1"), row("CSV-2")].join("\n"),
  );
  assert.equal(ok.imported, 2);
  const found = await ctx.service.getOrderByExternalRef(
    ctx.managerA.id,
    ctx.merchantA.id,
    "CSV-2",
  );
  assert.equal(found.externalRef, "CSV-2");

  // Duplicate inside the file: nothing imports.
  await assert.rejects(
    ctx.service.importOrders(
      ctx.managerA.id,
      ctx.merchantA.id,
      [header, row("CSV-3"), row("CSV-3")].join("\n"),
    ),
    (error: any) => {
      assert.equal(error.errors[0].row, 3);
      assert.match(error.errors[0].message, /duplicates row 2/);
      return true;
    },
  );
  // Duplicate against an existing order: nothing imports.
  await assert.rejects(
    ctx.service.importOrders(
      ctx.managerA.id,
      ctx.merchantA.id,
      [header, row("CSV-4"), row("CSV-1")].join("\n"),
    ),
    /Order import failed/,
  );
  const orders = await ctx.service.listOrders(ctx.managerA.id, ctx.merchantA.id);
  assert.equal(orders.length, 2);
});

test("API keys: manager-only, secret once, hash stored, auth + revoke + audit", async () => {
  const ctx = await setup();
  await assert.rejects(
    ctx.service.createApiKey(ctx.staffA.id, ctx.merchantA.id, {
      name: "staff key",
      scopes: ["orders:read"],
    }),
    /Only a merchant manager/,
  );
  await assert.rejects(
    ctx.service.createApiKey(ctx.managerA.id, ctx.merchantA.id, {
      name: "bad",
      scopes: ["orders:delete" as any],
    }),
    /Unknown API key scope/,
  );
  await assert.rejects(
    ctx.service.createApiKey(ctx.managerA.id, ctx.merchantA.id, {
      name: "empty",
      scopes: [],
    }),
    /non-empty/,
  );

  const { apiKey, secret } = await ctx.service.createApiKey(
    ctx.managerA.id,
    ctx.merchantA.id,
    { name: "Store sync", scopes: ["orders:read", "orders:write"] },
  );
  assert.match(secret, /^lk_/);
  assert.equal(apiKey.prefix, secret.slice(0, 11));
  assert.equal((apiKey as any).keyHash, undefined);

  const listed = await ctx.service.listApiKeys(ctx.managerA.id, ctx.merchantA.id);
  assert.equal(listed.length, 1);
  assert.equal(JSON.stringify(listed).includes(secret), false);
  assert.equal((listed[0] as any).keyHash, undefined);

  // Stored record holds only the hash.
  const stored = await ctx.repo.getApiKey(apiKey.id);
  assert.ok(stored);
  assert.notEqual(stored.keyHash, secret);
  assert.match(stored.keyHash, /^[a-f0-9]{64}$/);

  const authed = await ctx.service.authenticateApiKey(secret);
  assert.equal(authed?.id, apiKey.id);
  assert.equal(authed?.merchantId, ctx.merchantA.id);
  assert.ok(authed?.lastUsedAt);
  assert.equal(await ctx.service.authenticateApiKey("lk_wrong"), null);
  assert.equal(await ctx.service.authenticateApiKey("not-a-key"), null);

  // Cross-tenant revoke is impossible.
  await assert.rejects(
    ctx.service.revokeApiKey(ctx.managerB.id, ctx.merchantB.id, apiKey.id),
    /different merchant/,
  );
  await ctx.service.revokeApiKey(ctx.managerA.id, ctx.merchantA.id, apiKey.id);
  assert.equal(await ctx.service.authenticateApiKey(secret), null);
  await assert.rejects(
    ctx.service.revokeApiKey(ctx.managerA.id, ctx.merchantA.id, apiKey.id),
    /already revoked/,
  );

  const audit = await ctx.service.listAuditLog(ctx.managerA.id, ctx.merchantA.id);
  assert.deepEqual(
    audit.map((entry) => entry.action),
    ["api_key_created", "api_key_revoked"],
  );
  assert.equal(JSON.stringify(audit).includes(secret), false);
});

test("API-key operations stay inside the key's merchant", async () => {
  const ctx = await setup();
  const { secret } = await ctx.service.createApiKey(
    ctx.managerA.id,
    ctx.merchantA.id,
    { name: "k", scopes: ["orders:read", "orders:write", "reports:read"] },
  );
  const key = await ctx.service.authenticateApiKey(secret);
  assert.ok(key);
  const order = await ctx.service.apiCreateOrder(key, orderInput("API-1"));
  assert.equal(order.merchantId, ctx.merchantA.id);
  assert.equal(order.createdBy, `api-key:${key.id}`);

  const foreign = await ctx.service.createOrder(
    ctx.managerB.id,
    ctx.merchantB.id,
    orderInput("API-1"),
  );
  await assert.rejects(ctx.service.apiGetOrder(key, foreign.id), /different merchant/);
  const byRef = await ctx.service.apiGetOrderByExternalRef(key, "API-1");
  assert.equal(byRef.id, order.id);
  const report = await ctx.service.apiDailyReport(key, "2026-12-10");
  assert.equal(report.ordersCreated, 1);
});

test("webhooks: events fan out, payload has no secrets, dispatch + backoff", async () => {
  const ctx = await setup();
  const { webhook, secret } = await ctx.service.createWebhookEndpoint(
    ctx.managerA.id,
    ctx.merchantA.id,
    {
      url: "https://store.example.com/hook",
      events: ["order.created", "order.delivered", "cod.handed_over"],
    },
  );
  assert.match(secret, /^whsec_/);
  assert.equal((webhook as any).secret, undefined);
  const listed = await ctx.service.listWebhookEndpoints(
    ctx.managerA.id,
    ctx.merchantA.id,
  );
  assert.equal(JSON.stringify(listed).includes(secret), false);

  const order = await ctx.service.createOrder(
    ctx.managerA.id,
    ctx.merchantA.id,
    orderInput("WH-1"),
  );
  await ctx.service.assignOrder(
    ctx.managerA.id,
    ctx.merchantA.id,
    order.id,
    ctx.driverA.id,
  );
  await ctx.service.advanceOrderStatus(
    ctx.driverA.userId,
    ctx.merchantA.id,
    order.id,
    "picked_up",
  );
  await ctx.service.advanceOrderStatus(
    ctx.driverA.userId,
    ctx.merchantA.id,
    order.id,
    "in_transit",
  );
  await ctx.service.deliverOrder(ctx.driverA.userId, ctx.merchantA.id, order.id, {
    proof: { type: "confirmation_code", code: "123456" },
  });
  await ctx.service.recordCodHandover(
    ctx.managerA.id,
    ctx.merchantA.id,
    ctx.driverA.id,
    { amountMinor: 5000 },
  );

  const deliveries = await ctx.service.listWebhookDeliveries(
    ctx.managerA.id,
    ctx.merchantA.id,
  );
  // Newest first; status_changed was not subscribed.
  assert.deepEqual(
    deliveries.map((d) => d.event),
    ["cod.handed_over", "order.delivered", "order.created"],
  );
  const created = deliveries[2];
  assert.equal((created.payload.data as any).order.externalRef, "WH-1");
  assert.equal(created.payload.id, created.id);
  const payloadJson = JSON.stringify(deliveries.map((d) => d.payload));
  assert.equal(payloadJson.includes(order.trackingToken), false);
  assert.equal(payloadJson.includes("123456"), false);

  // First pass: receiver 500s -> retrying with backoff, not attempted again early.
  let calls = 0;
  const failing = async () => {
    calls += 1;
    return 500;
  };
  const first = await ctx.service.dispatchWebhooks(failing, {
    retryBaseMs: 60_000,
  });
  assert.equal(first.attempted, 3);
  assert.equal(first.retrying, 3);
  const early = await ctx.service.dispatchWebhooks(failing, {
    retryBaseMs: 60_000,
  });
  assert.equal(early.attempted, 0);
  assert.equal(calls, 3);

  ctx.setClock("2026-12-10T08:02:00.000Z");
  const ok = await ctx.service.dispatchWebhooks(async () => 200, {
    retryBaseMs: 60_000,
  });
  assert.equal(ok.sent, 3);
  const after = await ctx.service.listWebhookDeliveries(
    ctx.managerA.id,
    ctx.merchantA.id,
  );
  assert.ok(after.every((d) => d.status === "delivered" && d.attempts === 2));
});

test("webhooks: exhausted deliveries auto-disable; manager re-enables; test ping", async () => {
  const ctx = await setup();
  const { webhook } = await ctx.service.createWebhookEndpoint(
    ctx.managerA.id,
    ctx.merchantA.id,
    { url: "https://store.example.com/hook", events: ["order.created"] },
  );
  // Two orders -> two deliveries; each exhausts at maxAttempts=1.
  await ctx.service.createOrder(ctx.managerA.id, ctx.merchantA.id, orderInput("A-1"));
  await ctx.service.createOrder(ctx.managerA.id, ctx.merchantA.id, orderInput("A-2"));
  const result = await ctx.service.dispatchWebhooks(
    async () => {
      throw new Error("connect ECONNREFUSED");
    },
    { maxAttempts: 1, retryBaseMs: 0, autoDisableAfter: 2 },
  );
  assert.equal(result.failed, 2);

  const [endpoint] = await ctx.service.listWebhookEndpoints(
    ctx.managerA.id,
    ctx.merchantA.id,
  );
  assert.equal(endpoint.enabled, false);
  assert.match(endpoint.disabledReason ?? "", /Auto-disabled/);
  assert.equal(endpoint.consecutiveFailures, 2);

  // Disabled endpoints get no new deliveries.
  await ctx.service.createOrder(ctx.managerA.id, ctx.merchantA.id, orderInput("A-3"));
  let deliveries = await ctx.service.listWebhookDeliveries(
    ctx.managerA.id,
    ctx.merchantA.id,
  );
  assert.equal(deliveries.length, 2);
  assert.ok(deliveries.every((d) => d.status === "failed" && d.lastError));

  // Test ping still enqueues while disabled; re-enable resets counters.
  const ping = await ctx.service.sendWebhookTestPing(
    ctx.managerA.id,
    ctx.merchantA.id,
    webhook.id,
  );
  assert.equal(ping.event, "webhook.test");
  const reenabled = await ctx.service.updateWebhookEndpoint(
    ctx.managerA.id,
    ctx.merchantA.id,
    webhook.id,
    { enabled: true },
  );
  assert.equal(reenabled.enabled, true);
  assert.equal(reenabled.consecutiveFailures, 0);
  assert.equal(reenabled.disabledReason, null);

  const audit = await ctx.service.listAuditLog(ctx.managerA.id, ctx.merchantA.id);
  assert.ok(audit.some((entry) => entry.action === "webhook_auto_disabled"));
  assert.ok(audit.some((entry) => entry.action === "webhook_created"));

  // Delete removes the endpoint and its pending ping.
  await ctx.service.deleteWebhookEndpoint(
    ctx.managerA.id,
    ctx.merchantA.id,
    webhook.id,
  );
  deliveries = await ctx.service.listWebhookDeliveries(
    ctx.managerA.id,
    ctx.merchantA.id,
  );
  assert.equal(deliveries.some((d) => d.event === "webhook.test"), false);
  assert.equal(
    (await ctx.service.listWebhookEndpoints(ctx.managerA.id, ctx.merchantA.id))
      .length,
    0,
  );
});

test("webhook URL/event validation in the domain", async () => {
  const ctx = await setup();
  await assert.rejects(
    ctx.service.createWebhookEndpoint(ctx.managerA.id, ctx.merchantA.id, {
      url: "http://store.example.com/hook",
      events: ["order.created"],
    }),
    /https/,
  );
  await assert.rejects(
    ctx.service.createWebhookEndpoint(ctx.managerA.id, ctx.merchantA.id, {
      url: "https://user:pass@store.example.com/hook",
      events: ["order.created"],
    }),
    /credentials/,
  );
  await assert.rejects(
    ctx.service.createWebhookEndpoint(ctx.managerA.id, ctx.merchantA.id, {
      url: "https://store.example.com/hook",
      events: ["order.exploded" as any],
    }),
    /Unknown webhook event/,
  );
  await assert.rejects(
    ctx.service.createWebhookEndpoint(ctx.staffA.id, ctx.merchantA.id, {
      url: "https://store.example.com/hook",
      events: ["order.created"],
    }),
    /Only a merchant manager/,
  );
});
