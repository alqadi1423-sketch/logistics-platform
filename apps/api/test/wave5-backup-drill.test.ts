import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "../../..");
const drillScript = join(root, "scripts/backup-drill.mjs");

function runDrill(args: string[] = []) {
  const env = { ...process.env };
  // The drill must be hermetic: no real paths, no offsite hook, and
  // no ambient encryption key leaking into the test result.
  delete env.DATABASE_PATH;
  delete env.BACKUP_DIR;
  delete env.PROOFS_DIR;
  delete env.BACKUP_OFFSITE_COMMAND;
  delete env.BACKUP_ENCRYPTION_KEY;
  const result = spawnSync(process.execPath, [drillScript, ...args], {
    cwd: root,
    encoding: "utf8",
    env,
    timeout: 120_000,
  });
  return { ...result, report: JSON.parse(result.stdout) };
}

test("backup drill: seed -> bundle -> verify -> restore -> counts/audit/money match", () => {
  const { status, report, stderr } = runDrill();
  assert.equal(status, 0, stderr || JSON.stringify(report));
  assert.equal(report.ok, true, JSON.stringify(report.checks));
  assert.ok(Array.isArray(report.checks) && report.checks.length > 0);
  for (const check of report.checks) {
    assert.equal(check.ok, true, `${check.name}: ${check.detail}`);
    assert.equal(typeof check.name, "string");
    assert.equal(typeof check.detail, "string");
  }
  const names = report.checks.map((c: any) => c.name);
  for (const expected of [
    "seed",
    "backup_bundle_created",
    "bundle_manifest_verified",
    "restore_completed",
    "proof_file_restored",
    "audit_chain_valid",
    "money_outstanding_matches",
  ]) {
    assert.ok(names.includes(expected), `missing check ${expected}`);
  }
  assert.deepEqual(report.counts.restored, report.counts.source);
  assert.equal(report.counts.source.merchants, 1);
  assert.equal(report.counts.source.users, 3); // admin + manager + driver
  assert.equal(report.counts.source.drivers, 1);
  assert.equal(report.counts.source.orders, 3);
  assert.ok(report.counts.source.audit > 0);
  // 15_000 collected - 9_000 handed over = 6_000 still outstanding.
  assert.equal(report.money.sourceOutstandingMinor, 6_000);
  assert.equal(report.money.restoredOutstandingMinor, 6_000);
  // Default run cleans its temp directory up.
  assert.equal(report.kept, false);
  assert.equal(existsSync(report.tempDir), false);
});

test("backup drill: unknown argument fails with a JSON report and nonzero exit", () => {
  const { status, report } = runDrill(["--bogus"]);
  assert.notEqual(status, 0);
  assert.equal(report.ok, false);
  assert.equal(report.checks[0].name, "arguments");
});
