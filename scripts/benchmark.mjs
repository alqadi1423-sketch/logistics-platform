#!/usr/bin/env node
/**
 * Wave 6 performance benchmark (local, no dependencies).
 *
 * Seeds a throwaway SQLite database (temp dir, WAL) with N orders
 * across 10 merchants / 50 drivers, plus order events, audit
 * entries, COD collections/handovers and pending notifications,
 * then measures the hot operations with warmup + repeated samples
 * and reports p50/p95/p99 per operation.
 *
 * Usage:
 *   npm run benchmark                      # 10,000 orders (default)
 *   node scripts/benchmark.mjs --orders 50000
 *   node scripts/benchmark.mjs --orders 200 --quick --json   # smoke
 *   node scripts/benchmark.mjs --keep      # keep the temp DB (path printed)
 *
 * Notes / honesty:
 * - Seeding inserts through SqliteRepository inside one transaction
 *   (bulk path); the measured insertOrder operation is the normal
 *   one-at-a-time autocommit path, so it includes WAL fsync cost.
 * - Numbers are this machine, this disk, single process. They are
 *   for regression spotting, not a capacity claim. See
 *   docs/PERFORMANCE.md.
 * - `npm test` never runs the full benchmark; only a tiny
 *   --orders 200 --quick smoke asserting the report shape.
 */
import { mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { SqliteRepository } from "../packages/domain/src/sqlite-repository.ts";
import { LogisticsService } from "../packages/domain/src/services.ts";

const STATUSES = [
  "new", "assigned", "picked_up", "in_transit",
  "delivered", "delivered", "delivered", "failed", "returned", "cancelled",
];

export function percentile(sorted, p) {
  if (sorted.length === 0) return 0;
  const index = Math.min(
    sorted.length - 1,
    Math.max(0, Math.ceil((p / 100) * sorted.length) - 1),
  );
  return sorted[index];
}

function stats(samplesMs) {
  const sorted = [...samplesMs].sort((a, b) => a - b);
  const round = (v) => Math.round(v * 1000) / 1000;
  return {
    samples: sorted.length,
    p50Ms: round(percentile(sorted, 50)),
    p95Ms: round(percentile(sorted, 95)),
    p99Ms: round(percentile(sorted, 99)),
    maxMs: round(sorted[sorted.length - 1] ?? 0),
  };
}

async function measure(name, iterations, fn, results) {
  // Warmup (JIT + page cache), not sampled.
  for (let i = 0; i < Math.min(3, iterations); i++) await fn(i);
  const samples = [];
  for (let i = 0; i < iterations; i++) {
    const t0 = performance.now();
    await fn(i);
    samples.push(performance.now() - t0);
  }
  results.push({ operation: name, ...stats(samples) });
}

export async function runBenchmark({ orders = 10_000, quick = false, keep = false } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "logistics-bench-"));
  const dbPath = join(dir, "bench.db");
  const repo = new SqliteRepository(dbPath);
  const merchants = 10;
  const driversPerMerchant = 5;
  const baseTime = Date.parse("2026-12-01T00:00:00.000Z");
  const iso = (offsetMs) => new Date(baseTime + offsetMs).toISOString();
  let seedMs = 0;
  try {
    const seedStart = performance.now();
    await repo.transaction(async () => {
      for (let m = 0; m < merchants; m++) {
        await repo.insertMerchant({
          id: `m${m}`, name: `Merchant ${m}`, createdAt: iso(0),
        });
        for (let d = 0; d < driversPerMerchant; d++) {
          await repo.insertDriver({
            id: `m${m}-d${d}`, merchantId: `m${m}`, userId: `m${m}-u${d}`,
            name: `Driver ${d}`, phone: "0500000000", vehicle: "Van",
            active: true, createdAt: iso(0),
          });
        }
      }
      for (let i = 0; i < orders; i++) {
        const m = i % merchants;
        // Rotate status/driver by per-merchant sequence, not by i,
        // or merchant m0 would only ever get STATUSES[0] orders.
        const k = Math.floor(i / merchants);
        const driver = `m${m}-d${k % driversPerMerchant}`;
        const status = STATUSES[k % STATUSES.length];
        const createdAt = iso(i * 60_000); // one order per minute
        const order = {
          id: `o${i}`, merchantId: `m${m}`,
          customerName: `Customer ${i}`, customerPhone: "0555555555",
          pickupAddress: "Warehouse district, Riyadh",
          dropoffAddress: `Home ${i}, Al Yasmin, Riyadh`,
          items: [{ description: "Box", quantity: 1 }],
          weightGrams: 500, codAmountMinor: 10_000 + (i % 500),
          status, driverId: status === "new" ? null : driver,
          trackingToken: `track-${i}-unguessable-token`,
          confirmationCodeHash: "hash",
          orderNumber: Math.floor(i / merchants) + 1,
          createdBy: `m${m}-mgr`, createdAt, updatedAt: createdAt,
        };
        await repo.insertOrder(order);
        await repo.insertOrderEvent({
          id: `e${i}-a`, merchantId: `m${m}`, orderId: order.id,
          fromStatus: null, toStatus: "new", actorId: `m${m}-mgr`,
          note: null, at: createdAt,
        });
        await repo.insertOrderEvent({
          id: `e${i}-b`, merchantId: `m${m}`, orderId: order.id,
          fromStatus: "new", toStatus: status, actorId: driver,
          note: null, at: iso(i * 60_000 + 30_000),
        });
        await repo.insertAuditEntry({
          id: `a${i}`, merchantId: `m${m}`, actorId: `m${m}-mgr`,
          action: "order_created", orderId: order.id, driverId: null,
          amountMinor: null, note: null, at: createdAt,
        });
        if (status === "delivered") {
          await repo.insertCodCollection({
            id: `c${i}`, merchantId: `m${m}`, orderId: order.id,
            driverId: driver, expectedMinor: order.codAmountMinor,
            collectedMinor: order.codAmountMinor, outstandingMinor: 0,
            partial: false, at: createdAt,
          });
        }
        if (i % 10 === 0) {
          await repo.insertCodHandover({
            id: `h${i}`, merchantId: `m${m}`, driverId: driver,
            amountMinor: 50_000, recordedBy: `m${m}-mgr`, note: null,
            at: createdAt, ackStatus: i % 30 === 0 ? "pending" : "acknowledged",
          });
        }
        if (i % 5 === 0) {
          await repo.insertNotification({
            id: `n${i}`, merchantId: `m${m}`, orderId: order.id,
            recipientType: "customer", templateKey: "order_status",
            payload: { status }, status: "pending", attempts: 0,
            lastError: null, createdAt, sentAt: null,
            // Half due now, half backing off into the future.
            nextAttemptAt: i % 10 === 0 ? iso(365 * 86_400_000) : null,
          });
        }
      }
    });
    seedMs = performance.now() - seedStart;

    const iters = quick ? 5 : 50;
    const results = [];
    let probe = 0;
    await measure("getOrderByTrackingToken", iters * 4, async () => {
      await repo.getOrderByTrackingToken(`track-${(probe++ * 37) % orders}-unguessable-token`);
    }, results);
    await measure("getOrder (by id)", iters * 4, async () => {
      await repo.getOrder(`o${(probe++ * 41) % orders}`);
    }, results);
    await measure("listOrdersByMerchant (all)", iters, async () => {
      await repo.listOrdersByMerchant("m0");
    }, results);
    await measure("listOrdersByMerchantStatus (delivered)", iters, async () => {
      await repo.listOrdersByMerchantStatus("m0", "delivered");
    }, results);
    await measure("listOrdersByDriver (active statuses)", iters, async () => {
      await repo.listOrdersByDriver("m0", "m0-d1", ["assigned", "picked_up", "in_transit"]);
    }, results);
    await measure("listOrdersByMerchantCreatedBetween (1 day)", iters, async () => {
      await repo.listOrdersByMerchantCreatedBetween(
        "m0", iso(2 * 86_400_000), iso(3 * 86_400_000),
      );
    }, results);
    await measure("listOrderEvents (one order)", iters * 2, async () => {
      await repo.listOrderEvents("m0", `o${(probe++ * 10) % orders}`);
    }, results);
    await measure("listAuditEntriesByMerchant", iters, async () => {
      await repo.listAuditEntriesByMerchant("m0");
    }, results);
    await measure("listCodHandoversByDriver", iters * 2, async () => {
      await repo.listCodHandoversByDriver("m0", "m0-d1");
    }, results);
    await measure("listCodCollectionsByDriver", iters, async () => {
      await repo.listCodCollectionsByDriver("m0", "m0-d1");
    }, results);
    await measure("listPendingNotifications due (limit 50)", iters * 2, async () => {
      await repo.listPendingNotifications(50, iso(30 * 86_400_000));
    }, results);
    // Wave 11: merchant analytics end-to-end (service layer) over
    // merchant m0's full seeded history. m0 holds orders/merchants
    // orders, so `--orders 100000` measures analytics at 10,000
    // orders for one merchant; the default 10,000-order run
    // measures it at 1,000. Window is the default 90 days anchored
    // at the seed start, covering every seeded order/event.
    await repo.insertUser({
      id: "m0-mgr", merchantId: "m0", name: "Bench Manager",
      email: "bench-mgr@example.com", role: "merchant_manager",
      emailVerified: true, active: true, createdAt: iso(0),
    });
    const service = new LogisticsService(repo);
    const analyticsOrders = Math.ceil(orders / merchants);
    // Wave 12: cold = cache disabled; cached = same window repeat
    // within the proposal 60s TTL (invalidated by order events).
    const coldService = new LogisticsService(repo, {
      analyticsCacheTtlMs: 0,
    });
    await measure(
      `merchantAnalytics cold (m0, ${analyticsOrders} orders, 90d)`,
      Math.max(5, Math.floor(iters / 5)),
      async () => {
        await coldService.merchantAnalytics("m0-mgr", "m0", {
          from: iso(0), to: iso(90 * 86_400_000),
        });
      },
      results,
    );
    await service.merchantAnalytics("m0-mgr", "m0", {
      from: iso(0), to: iso(90 * 86_400_000),
    });
    await measure(
      `merchantAnalytics cached (m0, ${analyticsOrders} orders, 90d)`,
      Math.max(5, Math.floor(iters / 5)),
      async () => {
        await service.merchantAnalytics("m0-mgr", "m0", {
          from: iso(0), to: iso(90 * 86_400_000),
        });
      },
      results,
    );
    let inserted = 0;
    await measure("insertOrder (autocommit, WAL)", iters, async () => {
      const n = inserted++;
      await repo.insertOrder({
        id: `bench-new-${n}`, merchantId: "m0", customerName: "Bench",
        customerPhone: "0555555555", pickupAddress: "Warehouse",
        dropoffAddress: "Home", items: [{ description: "Box", quantity: 1 }],
        weightGrams: 100, codAmountMinor: 1000, status: "new",
        driverId: null, trackingToken: `track-bench-${n}`,
        confirmationCodeHash: "hash", createdBy: "m0-mgr",
        createdAt: iso(40 * 86_400_000 + n * 1000),
        updatedAt: iso(40 * 86_400_000 + n * 1000),
      });
    }, results);
    await measure("updateOrder status (autocommit)", iters, async () => {
      const order = await repo.getOrder(`o${(probe++ * 10) % orders}`);
      order.status = order.status === "delivered" ? "in_transit" : "delivered";
      await repo.updateOrder(order);
    }, results);

    const counts = {};
    for (const table of ["orders", "order_events", "audit_entries", "cod_collections", "cod_handovers", "notifications"]) {
      counts[table] = Number(
        // security-check: allow sql-interpolation table names are a static literal list in this script
        repo.db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get().n,
      );
    }
    return {
      orders,
      merchants,
      seedMs: Math.round(seedMs),
      dbBytes: (repo.db.exec("PRAGMA wal_checkpoint(TRUNCATE);"), statSync(dbPath).size),
      counts,
      results,
      dbPath: keep ? dbPath : null,
    };
  } finally {
    repo.close();
    if (!keep) rmSync(dir, { recursive: true, force: true });
  }
}

function parseArgs(argv) {
  const args = {};
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--orders") args.orders = Number(argv[++i]);
    else if (argv[i] === "--quick") args.quick = true;
    else if (argv[i] === "--keep") args.keep = true;
    else if (argv[i] === "--json") args.json = true;
    else throw new Error(`Unknown argument: ${argv[i]}`);
  }
  if (args.orders !== undefined && (!Number.isInteger(args.orders) || args.orders < 10)) {
    throw new Error("--orders must be an integer >= 10");
  }
  return args;
}

const isMain =
  process.argv[1] !== undefined &&
  import.meta.url === pathToFileURL(process.argv[1]).href;
if (isMain) {
  const args = parseArgs(process.argv.slice(2));
  const report = await runBenchmark(args);
  if (args.json) {
    console.log(JSON.stringify(report));
  } else {
    console.log(
      `seeded ${report.orders} orders / ${report.merchants} merchants ` +
        `in ${report.seedMs}ms, db ${(report.dbBytes / 1024).toFixed(0)} KiB, ` +
        `counts=${JSON.stringify(report.counts)}`,
    );
    for (const r of report.results) {
      console.log(
        `${r.operation.padEnd(48)} n=${String(r.samples).padStart(3)} ` +
          `p50=${r.p50Ms}ms p95=${r.p95Ms}ms p99=${r.p99Ms}ms max=${r.maxMs}ms`,
      );
    }
    if (report.dbPath) console.log(`kept db: ${report.dbPath}`);
  }
}
