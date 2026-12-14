#!/usr/bin/env node
/**
 * Wave 9 soak test (local, no dependencies).
 *
 * Sustained mixed workload against the domain service in-process
 * over a throwaway WAL SQLite database (same pattern as
 * scripts/benchmark.mjs): create -> assign -> pick up -> in transit
 * -> deliver with COD -> periodic handover, plus daily report and
 * search reads, alternating across 2 merchants / 4 drivers.
 *
 * While it runs it periodically checks invariants and fails
 * (non-zero exit) on any breach:
 * - money ledger: verifyMoneyLedger healthy + audit totals match,
 *   per merchant;
 * - audit hash chain verifies;
 * - tenant isolation: merchant A's manager cannot list merchant
 *   B's orders;
 * - usage recompute counts exactly the orders created per merchant.
 * Memory (process.memoryUsage rss + heapUsed) is sampled at start,
 * at every invariant check, and at the end; growth past the warning
 * threshold is reported as a warning (not a failure — GC timing on
 * a shared VM makes a hard memory gate flaky).
 *
 * Usage:
 *   node scripts/soak.mjs                    # 30s default
 *   node scripts/soak.mjs --duration-ms 60000
 *   node scripts/soak.mjs --ops 500 --json   # bounded op count
 *   SOAK_DURATION_MS=10000 SOAK_OPS=0 node scripts/soak.mjs
 *   node scripts/soak.mjs --check-every 50 --memory-warn-mb 128
 *
 * Whichever bound (duration / ops) is reached first stops the run;
 * one full order cycle always completes so invariants see a
 * consistent state. Numbers are this machine, single process:
 * regression spotting, not a capacity claim. See
 * docs/PERFORMANCE.md (Soak).
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { LogisticsService } from "../packages/domain/src/services.ts";
import { SqliteRepository } from "../packages/domain/src/sqlite-repository.ts";
import { percentile } from "./load-smoke.mjs";

const round = (v) => Math.round(v * 1000) / 1000;
const mb = (bytes) => Math.round((bytes / 1024 / 1024) * 10) / 10;

function latencyStats(samplesMs) {
  const sorted = [...samplesMs].sort((a, b) => a - b);
  return {
    samples: sorted.length,
    p50Ms: round(percentile(sorted, 50)),
    p95Ms: round(percentile(sorted, 95)),
    p99Ms: round(percentile(sorted, 99)),
    maxMs: round(sorted[sorted.length - 1] ?? 0),
  };
}

export async function runSoak({
  durationMs = 30_000,
  maxOps = 0, // 0 = bounded by duration only
  checkEvery = 100, // operations between invariant checks
  memoryWarnMb = 256,
} = {}) {
  const dir = mkdtempSync(join(tmpdir(), "logistics-soak-"));
  const repo = new SqliteRepository(join(dir, "soak.db"));
  const breaches = [];
  const warnings = [];
  const latencies = new Map(); // op name -> samplesMs
  const opCounts = {};
  let ops = 0;
  const memorySamples = [];
  const sampleMemory = (label) => {
    const m = process.memoryUsage();
    memorySamples.push({
      label, atOps: ops, rssMb: mb(m.rss), heapUsedMb: mb(m.heapUsed),
    });
  };

  async function op(name, fn) {
    const t0 = performance.now();
    try {
      return await fn();
    } finally {
      const samples = latencies.get(name) ?? [];
      samples.push(performance.now() - t0);
      latencies.set(name, samples);
      opCounts[name] = (opCounts[name] ?? 0) + 1;
      ops += 1;
    }
  }

  try {
    let seq = 0;
    const service = new LogisticsService(repo, {
      idGen: () => `soak-${++seq}`,
      trackingTokenGen: () => `soak-token-${++seq}-unguessable`,
      confirmationCodeGen: () => "123456",
    });
    const admin = await service.bootstrapPlatformAdmin({
      name: "Soak Admin", email: "soak-admin@example.com",
    });
    const tenants = [];
    for (let t = 0; t < 2; t++) {
      const merchant = await service.createMerchant(admin.id, {
        name: `Soak Store ${t}`,
      });
      const manager = await service.createUser(admin.id, merchant.id, {
        name: `Manager ${t}`, email: `soak-manager-${t}@example.com`,
        role: "merchant_manager",
      });
      const drivers = [];
      for (let d = 0; d < 2; d++) {
        drivers.push(await service.createDriver(manager.id, merchant.id, {
          name: `Driver ${t}-${d}`,
          email: `soak-driver-${t}-${d}@example.com`,
          phone: "0500000001",
        }));
      }
      tenants.push({ merchant, manager, drivers, created: 0, delivered: 0 });
    }

    let invariantChecks = 0;
    async function checkInvariants(label) {
      invariantChecks += 1;
      for (const tenant of tenants) {
        const v = await service.verifyMoneyLedger(
          tenant.manager.id, tenant.merchant.id);
        if (!v.healthy) {
          breaches.push(`${label}: money ledger unhealthy for ` +
            `${tenant.merchant.id}: discrepancies=` +
            `${JSON.stringify(v.discrepancies)} duplicates=` +
            `${JSON.stringify(v.duplicateSourceKeys)}`);
        }
        const auditBad = v.auditChecks.filter((c) => !c.ok);
        if (auditBad.length) {
          breaches.push(`${label}: money/audit totals differ for ` +
            `${tenant.merchant.id}: ${JSON.stringify(auditBad)}`);
        }
        const usage = await service.recomputeUsage(
          tenant.manager.id, tenant.merchant.id, {
            periodStart: "2000-01-01T00:00:00.000Z",
            periodEnd: "2100-01-01T00:00:00.000Z",
          });
        if (usage.ordersThisPeriod !== tenant.created) {
          breaches.push(`${label}: usage orders ${usage.ordersThisPeriod}` +
            ` != created ${tenant.created} for ${tenant.merchant.id}`);
        }
      }
      const chain = await service.verifyAuditChain(
        tenants[0].manager.id, tenants[0].merchant.id);
      if (!chain.valid) {
        breaches.push(`${label}: audit chain broken at ` +
          `${chain.brokenEntryId}`);
      }
      // Tenant isolation spot check: A's manager listing B's orders
      // must be rejected, never return rows.
      try {
        await service.listOrders(
          tenants[0].manager.id, tenants[1].merchant.id);
        breaches.push(`${label}: tenant isolation breach — merchant A ` +
          "manager listed merchant B orders");
      } catch { /* expected rejection */ }
      sampleMemory(label);
    }

    sampleMemory("start");
    const startedAt = performance.now();
    const deadline = startedAt + durationMs;
    let cycle = 0;
    let nextCheckAt = checkEvery;
    // At least one full cycle even with a tiny duration/ops bound,
    // so smoke runs exercise every operation and invariant.
    while (cycle === 0 ||
        (performance.now() < deadline &&
         (maxOps === 0 || ops < maxOps))) {
      const tenant = tenants[cycle % tenants.length];
      const driver = tenant.drivers[cycle % tenant.drivers.length];
      const codAmountMinor = 5_000 + (cycle % 40) * 250;
      const order = await op("createOrder", () =>
        service.createOrder(tenant.manager.id, tenant.merchant.id, {
          customerName: `Soak Customer ${cycle}`,
          customerPhone: "0555555555",
          pickupAddress: "Store, Riyadh",
          dropoffAddress: `Home ${cycle}, Riyadh`,
          items: [{ description: "Box", quantity: 1 }],
          codAmountMinor,
        }));
      tenant.created += 1;
      await op("assignOrder", () => service.assignOrder(
        tenant.manager.id, tenant.merchant.id, order.id, driver.id));
      await op("advanceStatus", () => service.advanceOrderStatus(
        driver.userId, tenant.merchant.id, order.id, "picked_up"));
      await op("advanceStatus", () => service.advanceOrderStatus(
        driver.userId, tenant.merchant.id, order.id, "in_transit"));
      await op("deliverOrder", () => service.deliverOrder(
        driver.userId, tenant.merchant.id, order.id, {
          proof: { type: "confirmation_code", code: "123456" },
        }));
      tenant.delivered += 1;
      // Hand over the driver's full outstanding every few cycles so
      // the money ledger sees collections AND handovers.
      if (cycle % 4 === 3) {
        const summary = await op("driverCodSummary", () =>
          service.driverCodSummary(
            tenant.manager.id, tenant.merchant.id, driver.id));
        if (summary.outstandingMinor > 0) {
          await op("recordCodHandover", () =>
            service.recordCodHandover(
              tenant.manager.id, tenant.merchant.id, driver.id, {
                amountMinor: summary.outstandingMinor,
                note: "soak handover",
              }));
        }
      }
      if (cycle % 5 === 4) {
        await op("dailyReport", () => service.dailyReport(
          tenant.manager.id, tenant.merchant.id));
        await op("searchMerchant", () => service.searchMerchant(
          tenant.manager.id, tenant.merchant.id, "Soak Customer"));
        await op("listOrders", () => service.listOrders(
          tenant.manager.id, tenant.merchant.id));
      }
      cycle += 1;
      if (ops >= nextCheckAt) {
        nextCheckAt += checkEvery;
        await checkInvariants(`ops=${ops}`);
        if (breaches.length) break;
      }
    }
    await checkInvariants("final");
    const elapsedMs = performance.now() - startedAt;
    sampleMemory("end");

    const first = memorySamples[0];
    const last = memorySamples[memorySamples.length - 1];
    const peakRssMb = Math.max(...memorySamples.map((s) => s.rssMb));
    const rssGrowthMb = Math.round((last.rssMb - first.rssMb) * 10) / 10;
    const heapGrowthMb =
      Math.round((last.heapUsedMb - first.heapUsedMb) * 10) / 10;
    if (rssGrowthMb > memoryWarnMb || heapGrowthMb > memoryWarnMb) {
      warnings.push(`memory growth rss +${rssGrowthMb}MB heap ` +
        `+${heapGrowthMb}MB exceeds warning threshold ` +
        `${memoryWarnMb}MB — investigate for a leak`);
    }
    const allSamples = [...latencies.values()].flat();
    return {
      ok: breaches.length === 0,
      durationMs: Math.round(elapsedMs),
      configured: { durationMs, maxOps, checkEvery, memoryWarnMb },
      cycles: cycle,
      ops,
      opsPerSecond: elapsedMs > 0
        ? Math.round((ops / elapsedMs) * 1000) : 0,
      merchants: tenants.map((t) => ({
        merchantId: t.merchant.id,
        ordersCreated: t.created,
        ordersDelivered: t.delivered,
      })),
      opCounts,
      latency: {
        overall: latencyStats(allSamples),
        byOp: Object.fromEntries([...latencies.entries()]
          .map(([name, samples]) => [name, latencyStats(samples)])),
      },
      invariantChecks,
      breaches,
      warnings,
      memory: {
        samples: memorySamples,
        rssGrowthMb,
        heapGrowthMb,
        peakRssMb,
      },
    };
  } finally {
    repo.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

function parseArgs(argv, env = process.env) {
  const args = {
    durationMs: env.SOAK_DURATION_MS
      ? Number(env.SOAK_DURATION_MS) : undefined,
    maxOps: env.SOAK_OPS ? Number(env.SOAK_OPS) : undefined,
    checkEvery: env.SOAK_CHECK_EVERY
      ? Number(env.SOAK_CHECK_EVERY) : undefined,
    memoryWarnMb: env.SOAK_MEMORY_WARN_MB
      ? Number(env.SOAK_MEMORY_WARN_MB) : undefined,
    json: false,
  };
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--duration-ms") args.durationMs = Number(argv[++i]);
    else if (argv[i] === "--ops") args.maxOps = Number(argv[++i]);
    else if (argv[i] === "--check-every") args.checkEvery = Number(argv[++i]);
    else if (argv[i] === "--memory-warn-mb") {
      args.memoryWarnMb = Number(argv[++i]);
    } else if (argv[i] === "--json") args.json = true;
    else throw new Error(`Unknown argument: ${argv[i]}`);
  }
  for (const [key, value] of Object.entries(args)) {
    if (key !== "json" && value !== undefined &&
        (!Number.isFinite(value) || value < 0)) {
      throw new Error(`${key} must be a non-negative number`);
    }
  }
  if (args.checkEvery !== undefined && args.checkEvery < 1) {
    throw new Error("checkEvery must be >= 1");
  }
  return args;
}

const isMain =
  process.argv[1] !== undefined &&
  import.meta.url === pathToFileURL(process.argv[1]).href;
if (isMain) {
  const { json, ...config } = parseArgs(process.argv.slice(2));
  // Drop undefined so runSoak defaults apply.
  for (const key of Object.keys(config)) {
    if (config[key] === undefined) delete config[key];
  }
  let report;
  try {
    report = await runSoak(config);
  } catch (error) {
    console.error(`soak failed: ${error?.stack ?? error}`);
    process.exit(1);
  }
  if (json) {
    console.log(JSON.stringify(report));
  } else {
    console.log(
      `soak ${report.ok ? "OK" : "BREACH"}: ${report.ops} ops / ` +
      `${report.cycles} order cycles in ${report.durationMs}ms ` +
      `(${report.opsPerSecond} ops/s), invariant checks ` +
      `${report.invariantChecks}, p50=${report.latency.overall.p50Ms}ms ` +
      `p95=${report.latency.overall.p95Ms}ms ` +
      `p99=${report.latency.overall.p99Ms}ms ` +
      `max=${report.latency.overall.maxMs}ms, memory rss ` +
      `${report.memory.rssGrowthMb >= 0 ? "+" : ""}` +
      `${report.memory.rssGrowthMb}MB (peak ${report.memory.peakRssMb}MB) ` +
      `heap ${report.memory.heapGrowthMb >= 0 ? "+" : ""}` +
      `${report.memory.heapGrowthMb}MB`);
    for (const [name, s] of Object.entries(report.latency.byOp)) {
      console.log(`  ${name.padEnd(20)} n=${String(s.samples).padStart(5)} ` +
        `p50=${s.p50Ms}ms p95=${s.p95Ms}ms p99=${s.p99Ms}ms`);
    }
    for (const warning of report.warnings) {
      console.log(`WARNING: ${warning}`);
    }
    for (const breach of report.breaches) {
      console.error(`BREACH: ${breach}`);
    }
  }
  process.exit(report.ok ? 0 : 1);
}
