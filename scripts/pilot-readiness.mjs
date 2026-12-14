#!/usr/bin/env node
/**
 * Pilot-readiness checks (G-18/G-19/G-20, GOVERNANCE §7 gate
 * "قبل Pilot منشور"): one command that says, with evidence, what
 * is ready and what is not. It checks configuration and artifacts
 * only — it cannot check owner decisions (city, customer, pricing)
 * or legal review; those stay manual gates.
 *
 *   node scripts/pilot-readiness.mjs [--url https://domain]
 *     [--strict] [--json]
 *     [--load-stats '<json from load-smoke --json>']
 *     [--max-p95-ms 500] [--max-error-rate 0.01]
 *
 * Exit code: 1 when any check FAILs (or WARNs under --strict),
 * else 0. Load thresholds: pass load-smoke JSON to enforce
 * p95/error-rate budgets in CI or before a pilot (G-20) — the
 * smoke script itself only fails on errors.
 */
import { existsSync, readdirSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { verifyBackupBundle } from "../apps/api/src/backup.ts";

/** Threshold gate for load-smoke stats (G-20). */
export function evaluateLoadStats(
  stats,
  { maxP95Ms = 500, maxErrorRate = 0.01 } = {},
) {
  const problems = [];
  if (!stats || typeof stats.p95Ms !== "number") {
    return { ok: false, problems: ["load stats missing p95Ms"] };
  }
  if (stats.p95Ms > maxP95Ms) {
    problems.push(`p95 ${stats.p95Ms}ms exceeds budget ${maxP95Ms}ms`);
  }
  if ((stats.errorRate ?? 0) > maxErrorRate) {
    problems.push(
      `error rate ${(stats.errorRate * 100).toFixed(2)}% exceeds budget ${(maxErrorRate * 100).toFixed(2)}%`,
    );
  }
  return { ok: problems.length === 0, problems };
}

function newestBundle(backupDir) {
  try {
    const bundles = readdirSync(backupDir)
      .filter((n) => n.startsWith("logistics-bundle-"))
      .map((n) => ({ name: n, mtimeMs: statSync(join(backupDir, n)).mtimeMs }))
      .sort((a, b) => b.mtimeMs - a.mtimeMs);
    return bundles.length ? join(backupDir, bundles[0].name) : null;
  } catch {
    return null;
  }
}

/**
 * Pure-ish core (env + filesystem reads) for tests. `fetchImpl`
 * only used when options.url is set.
 */
export async function runPilotReadiness(env = process.env, options = {}) {
  const checks = [];
  const add = (id, status, detail) => checks.push({ id, status, detail });
  const production = env.NODE_ENV === "production";

  const nodeMajor = Number(process.versions.node.split(".")[0]);
  add(
    "node",
    nodeMajor >= 22 ? "pass" : "fail",
    `Node ${process.versions.node} (need >=22)`,
  );

  if (env.DATABASE_URL?.startsWith("postgres")) {
    add(
      "database",
      "fail",
      "DATABASE_URL postgres:// has no driver yet (db/postgres/001_schema.sql is schema-only); use SQLite",
    );
  } else {
    const dbPath = env.DATABASE_PATH ?? "./data/logistics.db";
    add(
      "database",
      existsSync(dbPath) ? "pass" : "warn",
      existsSync(dbPath)
        ? `SQLite at ${dbPath}`
        : `SQLite file not found yet at ${dbPath} (created on first boot)`,
    );
  }

  const provider = (env.NOTIFICATION_PROVIDER ?? (production ? "none" : "log")).toLowerCase();
  if (provider === "http" && env.NOTIFICATION_HTTP_URL) {
    add("notifications", "pass", "generic HTTPS provider configured");
  } else if (provider === "log" && production) {
    add("notifications", "fail", "NOTIFICATION_PROVIDER=log in production marks mail sent without delivering");
  } else {
    add(
      "notifications",
      "warn",
      `provider=${provider}: customers will not receive tracking/confirmation messages until http/SMTP is configured (owner channel decision)`,
    );
  }

  add(
    "email",
    env.SMTP_HOST ? "pass" : "warn",
    env.SMTP_HOST
      ? `SMTP via ${env.SMTP_HOST}`
      : "SMTP_HOST unset: password reset / email verification cannot be delivered",
  );

  const publicBase = env.PUBLIC_BASE_URL ?? "";
  add(
    "public-url",
    publicBase.startsWith("https://") ? "pass" : "warn",
    publicBase
      ? `PUBLIC_BASE_URL=${publicBase}`
      : "PUBLIC_BASE_URL unset: tracking links in messages will be relative",
  );

  add(
    "backup-encryption",
    env.BACKUP_ENCRYPTION_KEY ? "pass" : "warn",
    env.BACKUP_ENCRYPTION_KEY
      ? "BACKUP_ENCRYPTION_KEY set (store it separately from backups)"
      : "BACKUP_ENCRYPTION_KEY unset: bundles are plaintext (DB + proof photos)",
  );
  add(
    "backup-offsite",
    env.BACKUP_OFFSITE_COMMAND ? "pass" : "warn",
    env.BACKUP_OFFSITE_COMMAND
      ? "offsite hook configured"
      : "BACKUP_OFFSITE_COMMAND unset: backups stay on this host (not DR)",
  );

  const backupDir = env.BACKUP_DIR ?? "./data/backups";
  const bundle = newestBundle(backupDir);
  if (!bundle) {
    add("backup-bundle", "warn", `no backup bundle in ${backupDir} yet`);
  } else {
    const ageHours = (Date.now() - statSync(bundle).mtimeMs) / 3_600_000;
    try {
      const manifest = verifyBackupBundle(
        bundle,
        env.BACKUP_ENCRYPTION_KEY ?? null,
      );
      add(
        "backup-bundle",
        ageHours <= 48 ? "pass" : "warn",
        `newest bundle ${bundle} verified (${manifest.files.length} files, ${ageHours.toFixed(1)}h old)`,
      );
    } catch (error) {
      add(
        "backup-bundle",
        "fail",
        `newest bundle ${bundle} FAILED verification: ${error.message}`,
      );
    }
  }

  add(
    "metrics",
    env.METRICS_TOKEN ? "pass" : "warn",
    env.METRICS_TOKEN
      ? "/metrics bearer token configured"
      : "METRICS_TOKEN unset: protect /metrics at the proxy or set a token",
  );
  add(
    "webhook-secret-encryption",
    env.WEBHOOK_SECRET_ENCRYPTION_KEY ? "pass" : "warn",
    env.WEBHOOK_SECRET_ENCRYPTION_KEY
      ? "webhook secrets can be encrypted at rest"
      : "WEBHOOK_SECRET_ENCRYPTION_KEY unset: webhook secrets stored plaintext",
  );
  if (production && env.AUTH_DEV_TOKENS && env.AUTH_DEV_TOKENS !== "0") {
    add("dev-tokens", "fail", "AUTH_DEV_TOKENS enabled in production");
  }

  if (options.loadStats) {
    const verdict = evaluateLoadStats(options.loadStats, options);
    add(
      "load-smoke",
      verdict.ok ? "pass" : "fail",
      verdict.ok
        ? `p95=${options.loadStats.p95Ms}ms errorRate=${options.loadStats.errorRate}`
        : verdict.problems.join("; "),
    );
  }

  if (options.url) {
    const fetchImpl = options.fetchImpl ?? fetch;
    try {
      const res = await fetchImpl(`${options.url.replace(/\/$/, "")}/ready`);
      add("ready", res.status === 200 ? "pass" : "fail", `GET /ready -> ${res.status}`);
    } catch (error) {
      add("ready", "fail", `GET /ready failed: ${error.message}`);
    }
  }

  const failed = checks.filter((c) => c.status === "fail").length;
  const warned = checks.filter((c) => c.status === "warn").length;
  return { checks, failed, warned, ok: failed === 0 };
}

const isMain =
  process.argv[1] !== undefined &&
  import.meta.url === pathToFileURL(process.argv[1]).href;
if (isMain) {
  const args = process.argv.slice(2);
  const opt = (name) => {
    const i = args.indexOf(name);
    return i >= 0 ? args[i + 1] : undefined;
  };
  const result = await runPilotReadiness(process.env, {
    url: opt("--url"),
    loadStats: opt("--load-stats") ? JSON.parse(opt("--load-stats")) : null,
    maxP95Ms: opt("--max-p95-ms") ? Number(opt("--max-p95-ms")) : undefined,
    maxErrorRate: opt("--max-error-rate")
      ? Number(opt("--max-error-rate"))
      : undefined,
  });
  if (args.includes("--json")) {
    console.log(JSON.stringify(result, null, 2));
  } else {
    for (const check of result.checks) {
      console.log(`${check.status.toUpperCase().padEnd(4)} ${check.id}: ${check.detail}`);
    }
    console.log(
      `\n${result.failed} failed, ${result.warned} warnings. ` +
        "Owner decisions (city/customer/pricing/legal) are not checked here.",
    );
  }
  const strict = args.includes("--strict");
  process.exit(result.failed > 0 || (strict && result.warned > 0) ? 1 : 0);
}
