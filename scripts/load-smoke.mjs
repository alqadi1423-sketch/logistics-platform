#!/usr/bin/env node
/**
 * Load smoke test (Phase C preparation): hammers a running server
 * with a fixed number of requests at fixed concurrency and reports
 * latency percentiles and errors. This is a smoke check, not a
 * capacity benchmark — run sustained load tests on the deployed
 * environment before the pilot (Phase E).
 *
 * Usage:
 *   node scripts/load-smoke.mjs [--url http://127.0.0.1:3000]
 *     [--requests 300] [--concurrency 20]
 *     [--paths /health,/ready,/] [--json]
 */
import { pathToFileURL } from "node:url";

export function percentile(sorted, p) {
  if (sorted.length === 0) return 0;
  const index = Math.min(
    sorted.length - 1,
    Math.max(0, Math.ceil((p / 100) * sorted.length) - 1),
  );
  return sorted[index];
}

export function computeStats(latenciesMs, errors, elapsedMs) {
  const sorted = [...latenciesMs].sort((a, b) => a - b);
  const total = latenciesMs.length + errors;
  return {
    requests: total,
    errors,
    errorRate: total === 0 ? 0 : errors / total,
    elapsedMs: Math.round(elapsedMs),
    requestsPerSecond:
      elapsedMs > 0 ? Math.round((total / elapsedMs) * 1000) : 0,
    p50Ms: round1(percentile(sorted, 50)),
    p95Ms: round1(percentile(sorted, 95)),
    p99Ms: round1(percentile(sorted, 99)),
    maxMs: round1(sorted.length ? sorted[sorted.length - 1] : 0),
  };
}

function round1(value) {
  return Math.round(value * 10) / 10;
}

export async function runLoadSmoke({
  baseUrl,
  requests = 300,
  concurrency = 20,
  paths = ["/health", "/ready", "/"],
}) {
  const latencies = [];
  let errors = 0;
  let next = 0;
  const startedAt = performance.now();
  async function worker() {
    while (true) {
      const index = next++;
      if (index >= requests) return;
      const path = paths[index % paths.length];
      const t0 = performance.now();
      try {
        const res = await fetch(baseUrl + path);
        await res.arrayBuffer();
        if (res.status >= 400) errors += 1;
        else latencies.push(performance.now() - t0);
      } catch {
        errors += 1;
      }
    }
  }
  await Promise.all(
    Array.from({ length: Math.min(concurrency, requests) }, worker),
  );
  return computeStats(latencies, errors, performance.now() - startedAt);
}

function parseArgs(argv) {
  const args = {};
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--url") args.baseUrl = argv[++i];
    else if (arg === "--requests") args.requests = Number(argv[++i]);
    else if (arg === "--concurrency") args.concurrency = Number(argv[++i]);
    else if (arg === "--paths") args.paths = argv[++i].split(",");
    else if (arg === "--json") args.json = true;
    else throw new Error(`Unknown argument: ${arg}`);
  }
  return args;
}

const isMain =
  process.argv[1] !== undefined &&
  import.meta.url === pathToFileURL(process.argv[1]).href;
if (isMain) {
  const args = parseArgs(process.argv.slice(2));
  const stats = await runLoadSmoke({
    baseUrl: (args.baseUrl ?? "http://127.0.0.1:3000").replace(/\/$/, ""),
    requests: args.requests ?? 300,
    concurrency: args.concurrency ?? 20,
    paths: args.paths,
  });
  if (args.json) {
    console.log(JSON.stringify(stats));
  } else {
    console.log(
      `requests=${stats.requests} errors=${stats.errors} ` +
        `errorRate=${(stats.errorRate * 100).toFixed(1)}% ` +
        `rps=${stats.requestsPerSecond} p50=${stats.p50Ms}ms ` +
        `p95=${stats.p95Ms}ms p99=${stats.p99Ms}ms max=${stats.maxMs}ms`,
    );
  }
  process.exit(stats.errors > 0 ? 1 : 0);
}
