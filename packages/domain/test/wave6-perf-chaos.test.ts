import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { SqliteRepository } from "../src/sqlite-repository.ts";
import { LogisticsService } from "../src/services.ts";

/**
 * Wave 6 part C (domain side): SQLite hot-path indexes + query
 * plans, outbox poison-message isolation, duplicate payment-webhook
 * storm, disk-full (SQLite quota) behaviour, benchmark smoke.
 * API-side chaos (backup interruption, clock skew, gzip) lives in
 * apps/api/test/wave6-chaos.test.ts.
 */

const at = "2026-12-14T08:00:00.000Z";

function order(i: number, extra: Record<string, unknown> = {}): any {
  const m = i % 10;
  const k = Math.floor(i / 10);
  return {
    id: `o${i}`,
    merchantId: `m${m}`,
    customerName: "Customer",
    customerPhone: "0555555555",
    pickupAddress: "Warehouse",
    dropoffAddress: "Home",
    items: [{ description: "Box", quantity: 1 }],
    weightGrams: 100,
    codAmountMinor: 1000,
    status: ["new", "assigned", "in_transit", "delivered"][k % 4],
    driverId: `m${m}-d${k % 5}`,
    trackingToken: `track-${i}`,
    confirmationCodeHash: "hash",
    createdBy: "mgr",
    createdAt: new Date(Date.parse(at) + i * 60_000).toISOString(),
    updatedAt: at,
    ...extra,
  };
}

function plan(repo: SqliteRepository, sql: string): string {
  // security-check: allow sql-interpolation test-only EXPLAIN of literal queries defined in this file
  return (repo.db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all() as any[])
    .map((row) => String(row.detail))
    .join(" | ");
}

test("wave6 indexes: generated columns track payload; hot queries SEARCH, never full SCAN", async () => {
  const repo = new SqliteRepository(":memory:");
  await repo.transaction(async () => {
    for (let i = 0; i < 2000; i++) await repo.insertOrder(order(i));
    for (let i = 0; i < 500; i++) {
      await repo.insertNotification({
        id: `n${i}`, merchantId: "m0", orderId: `o${i}`,
        recipientType: "customer", templateKey: "order_status",
        payload: {}, status: "pending", attempts: 0, lastError: null,
        createdAt: at, sentAt: null,
        nextAttemptAt: i % 2 ? "2027-01-01T00:00:00.000Z" : null,
      } as any);
      await repo.insertOrderEvent({
        id: `e${i}`, merchantId: "m0", orderId: `o${i * 10}`,
        fromStatus: null, toStatus: "new", actorId: "mgr", note: null, at,
      } as any);
      await repo.insertAuditEntry({
        id: `a${i}`, merchantId: "m0", actorId: "mgr",
        action: "order_created", orderId: `o${i}`, driverId: null,
        amountMinor: null, note: null, at,
      } as any);
      await repo.insertCodHandover({
        id: `h${i}`, merchantId: "m0", driverId: "m0-d1",
        amountMinor: 100, recordedBy: "mgr", note: null, at,
        ackStatus: i % 3 ? "acknowledged" : "pending",
      } as any);
    }
  });

  // Generated columns are derived from the payload, incl. updates.
  const moved = await repo.getOrder("o10");
  await repo.updateOrder({ ...moved!, driverId: "m0-d9", status: "in_transit" });
  const cols: any = repo.db
    .prepare("SELECT driver_id, created_at FROM orders WHERE id = 'o10'")
    .get();
  assert.equal(cols.driver_id, "m0-d9");
  assert.equal(cols.created_at, moved!.createdAt);

  const hot: Array<[string, string]> = [
    ["orders by merchant", "SELECT payload FROM orders WHERE merchant_id='m0' ORDER BY seq"],
    ["orders by merchant+status", "SELECT payload FROM orders WHERE merchant_id='m0' AND status='delivered' ORDER BY seq"],
    ["orders by merchant+driver+status", "SELECT payload FROM orders WHERE merchant_id='m0' AND driver_id='m0-d1' AND status IN ('assigned','in_transit') ORDER BY seq"],
    ["orders by merchant+date", "SELECT payload FROM orders WHERE merchant_id='m0' AND created_at>='2026-12-15' AND created_at<'2026-12-16' ORDER BY seq"],
    ["orders by tracking token", "SELECT payload FROM orders WHERE tracking_token='track-10'"],
    ["events by order", "SELECT payload FROM order_events WHERE merchant_id='m0' AND order_id='o100' ORDER BY seq"],
    ["events by merchant+status+date", "SELECT payload FROM order_events WHERE merchant_id='m0' AND to_status='new' AND event_at>='2026-12-01' ORDER BY seq"],
    ["audit by merchant", "SELECT payload FROM audit_entries WHERE merchant_id='m0' ORDER BY seq"],
    ["audit by merchant+action", "SELECT payload FROM audit_entries WHERE merchant_id='m0' AND action='order_created' ORDER BY seq"],
    ["handovers by driver", "SELECT payload FROM cod_handovers WHERE merchant_id='m0' AND driver_id='m0-d1' ORDER BY seq"],
    ["handovers by ack state", "SELECT payload FROM cod_handovers WHERE merchant_id='m0' AND ack_status='pending' ORDER BY seq"],
    ["notifications due", "SELECT payload FROM notifications WHERE status='pending' AND due_at<='2026-12-14T09:00:00.000Z' ORDER BY seq LIMIT 50"],
    ["webhook deliveries due", "SELECT payload FROM webhook_deliveries WHERE status='pending' AND due_at<='2026-12-14T09:00:00.000Z' ORDER BY seq LIMIT 50"],
  ];
  for (const [name, sql] of hot) {
    const detail = plan(repo, sql);
    assert.match(detail, /SEARCH .* USING (COVERING )?INDEX/, `${name}: ${detail}`);
    assert.doesNotMatch(detail, /(^|\| )SCAN (orders|order_events|audit_entries|cod_handovers|notifications|webhook_deliveries)( |$|\|)/, `${name}: ${detail}`);
  }
  // The due query must use the due index specifically (range seek
  // on due_at), not merely the status index over all pending rows.
  assert.match(
    plan(repo, hot[11][1]),
    /idx_notifications_pending_due \(status=\? AND due_at</,
  );
  repo.close();
});

test("wave6 indexed order helpers: correct rows, tenant-scoped", async () => {
  const repo = new SqliteRepository(":memory:");
  await repo.transaction(async () => {
    for (let i = 0; i < 200; i++) await repo.insertOrder(order(i));
  });
  const delivered = await repo.listOrdersByMerchantStatus("m0", "delivered");
  assert.ok(delivered.length > 0);
  assert.ok(delivered.every((o) => o.merchantId === "m0" && o.status === "delivered"));

  const driverOrders = await repo.listOrdersByDriver("m0", "m0-d1", ["assigned", "in_transit"]);
  assert.ok(driverOrders.every(
    (o) => o.merchantId === "m0" && o.driverId === "m0-d1" &&
      ["assigned", "in_transit"].includes(o.status),
  ));
  // Same driver id under another merchant sees nothing.
  assert.deepEqual(await repo.listOrdersByDriver("m1", "m0-d1"), []);

  const day = await repo.listOrdersByMerchantCreatedBetween(
    "m0", "2026-12-14T08:00:00.000Z", "2026-12-14T09:00:00.000Z",
  );
  assert.ok(day.every((o) => o.merchantId === "m0" && o.createdAt < "2026-12-14T09:00:00.000Z"));
  repo.close();
});

async function setupService() {
  let seq = 0;
  let clock = at;
  const repo = new SqliteRepository(":memory:");
  const service = new LogisticsService(repo, {
    idGen: () => `id-${++seq}`,
    now: () => clock,
    trackingTokenGen: () => `token-${++seq}`,
    confirmationCodeGen: () => "123456",
    paymentProvider: "generic",
  } as any);
  const admin = await service.bootstrapPlatformAdmin({ name: "Admin", email: "admin@x.com" });
  const merchant = await service.createMerchant(admin.id, { name: "Store" });
  const manager = await service.createUser(admin.id, merchant.id, {
    name: "Mgr", email: "mgr@x.com", role: "merchant_manager",
  });
  return {
    repo, service, admin, merchant, manager,
    setClock: (iso: string) => { clock = iso; },
  };
}

test("chaos: poison outbox messages do not block due messages; dead-letter after maxAttempts", async () => {
  const c = await setupService();
  // 60 poison messages backing off far into the future, inserted
  // FIRST: with the old LIMIT-then-skip behaviour a limit=50 drain
  // would see only poison and send nothing.
  for (let i = 0; i < 60; i++) {
    await c.repo.insertNotification({
      id: `poison-${i}`, merchantId: c.merchant.id, orderId: "o-poison",
      recipientType: "customer", templateKey: "order_status",
      payload: { status: "new" }, status: "pending", attempts: 4,
      lastError: "provider down", createdAt: at, sentAt: null,
      nextAttemptAt: "2027-01-01T00:00:00.000Z",
    } as any);
  }
  const created = await c.service.createOrder(c.manager.id, c.merchant.id, {
    customerName: "C", customerPhone: "0555555555",
    pickupAddress: "Store", dropoffAddress: "Home",
    items: [{ description: "Box", quantity: 1 }], codAmountMinor: 1000,
  } as any);
  assert.ok(created.id);

  const sent: string[] = [];
  const result = await c.service.dispatchNotifications(
    async (n: any) => { sent.push(n.id); },
    { limit: 50, maxAttempts: 5, retryBaseMs: 60_000 },
  );
  assert.equal(result.sent, 1, JSON.stringify(result));
  assert.equal(result.attempted, 1);
  assert.ok(!sent.some((id) => id.startsWith("poison-")));

  // When the poison finally comes due and keeps failing, it
  // dead-letters (status failed) instead of retrying forever, and
  // still does not block a fresh due message behind it.
  c.setClock("2027-01-02T00:00:00.000Z");
  const second = await c.service.dispatchNotifications(
    async (n: any) => {
      if (n.id.startsWith("poison-")) throw new Error("still down");
      sent.push(n.id);
    },
    { limit: 500, maxAttempts: 5, retryBaseMs: 60_000 },
  );
  assert.equal(second.failed, 60, JSON.stringify(second));
  const remaining = await c.repo.listPendingNotifications(500, "2027-01-02T00:00:00.000Z");
  assert.equal(remaining.filter((n) => n.id.startsWith("poison-")).length, 0);
  const failed = await c.repo.listNotificationsByMerchant(c.merchant.id, "failed");
  assert.equal(failed.filter((n) => n.id.startsWith("poison-")).length, 60);
  c.repo.close();
});

test("chaos: duplicate payment-webhook storm applies exactly once", async () => {
  const c = await setupService();
  const plan = await c.service.createPlan(c.admin.id, {
    slug: "paid", name: "Paid", monthlyPriceMinor: 10_000, currency: "SAR",
    pricePlaceholder: false,
    limits: { maxDrivers: null, maxOrdersPerMonth: null, maxStaffSeats: null },
  } as any);
  await c.service.changePlan(c.admin.id, c.merchant.id, { planId: plan.id });
  const invoice = await c.service.generateInvoice(c.admin.id, c.merchant.id);
  const session = await c.service.createCheckoutSession(
    c.manager.id, c.merchant.id, invoice.id, {},
  );

  const event = {
    provider: "generic", providerEventId: "evt-storm-1",
    type: "payment.succeeded" as const, checkoutSessionId: session.id,
    amountMinor: session.amountMinor, currency: "SAR",
  };
  const results = await Promise.all(
    Array.from({ length: 100 }, () => c.service.applyPaymentEvent({ ...event })),
  );
  assert.equal(results.filter((r) => !r.duplicate).length, 1);
  assert.equal(results.filter((r) => r.duplicate).length, 99);
  assert.ok(results.every((r) => r.event.outcome === "applied"));

  const after = await c.service.getMerchantInvoice(c.admin.id, c.merchant.id, invoice.id);
  assert.equal(after.status, "paid");
  assert.equal(after.amountPaidMinor, invoice.totalMinor);
  assert.equal(after.payments?.length, 1, "money moved exactly once");
  const rows: any = c.repo.db
    .prepare("SELECT COUNT(*) AS n FROM payment_events WHERE provider_event_id = 'evt-storm-1'")
    .get();
  assert.equal(Number(rows.n), 1);
  c.repo.close();
});

test("chaos: disk-full (SQLite page quota) fails cleanly, no partial writes, DB stays readable", async () => {
  const repo = new SqliteRepository(":memory:");
  await repo.insertOrder(order(0));
  // Quota injection: cap the database at its current size so the
  // next growth hits SQLITE_FULL, simulating a full disk.
  const pageCount = Number(
    (repo.db.prepare("PRAGMA page_count").get() as any).page_count,
  );
  // security-check: allow sql-interpolation test-only quota injection with a number read from PRAGMA
  repo.db.exec(`PRAGMA max_page_count = ${pageCount}`);

  let failures = 0;
  for (let i = 1; i < 200 && failures === 0; i++) {
    try {
      await repo.transaction(async () => {
        await repo.insertOrder(order(i, {
          customerName: "x".repeat(4000),
          dropoffAddress: "y".repeat(4000),
        }));
        await repo.insertOrderEvent({
          id: `e-full-${i}`, merchantId: "m0", orderId: `o${i}`,
          fromStatus: null, toStatus: "new", actorId: "mgr", note: null, at,
        } as any);
      });
    } catch (error) {
      failures += 1;
      assert.match(String(error), /full|SQLITE_FULL/i);
      // The whole transaction rolled back: no order without its
      // event, no event without its order.
      assert.equal(await repo.getOrder(`o${i}`), null);
      assert.deepEqual(await repo.listOrderEvents("m0", `o${i}`), []);
    }
  }
  assert.equal(failures, 1, "quota must actually be hit");
  // Pre-existing data intact and database not corrupt.
  assert.ok(await repo.getOrder("o0"));
  const integrity: any = repo.db.prepare("PRAGMA integrity_check").get();
  assert.equal(Object.values(integrity)[0], "ok");
  repo.close();
});

test("benchmark smoke: tiny run reports p50/p95/p99 shape (full 10k is npm run benchmark)", () => {
  const root = join(dirname(fileURLToPath(import.meta.url)), "../../..");
  const result = spawnSync(
    process.execPath,
    [join(root, "scripts/benchmark.mjs"), "--orders", "200", "--quick", "--json"],
    { cwd: root, encoding: "utf8", timeout: 60_000 },
  );
  assert.equal(result.status, 0, result.stderr);
  const report = JSON.parse(result.stdout);
  assert.equal(report.orders, 200);
  assert.ok(report.results.length >= 10);
  for (const r of report.results) {
    assert.equal(typeof r.operation, "string");
    assert.ok(r.p50Ms <= r.p95Ms && r.p95Ms <= r.p99Ms, JSON.stringify(r));
  }
});
