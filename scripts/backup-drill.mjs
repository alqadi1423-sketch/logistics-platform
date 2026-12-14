#!/usr/bin/env node
/**
 * Automated local backup/restore drill (Wave 5).
 *
 *   node scripts/backup-drill.mjs [--keep]
 *
 * Seeds a throwaway SQLite database in a fresh temp directory via
 * the domain service (platform admin, merchant, manager, driver,
 * orders, one COD delivery + partial handover so audit entries and
 * money exist), creates a real backup bundle through the existing
 * CLI (scripts/backup.mjs), verifies + restores it through
 * scripts/restore.mjs into a second temp location, then opens the
 * restored database and checks that entity counts, the audit hash
 * chain, and the driver's outstanding COD match the source.
 *
 * Prints exactly one JSON report to stdout:
 *   { ok, checks: [{ name, ok, detail }], counts, money, ... }
 * Exits nonzero when any check fails. The temp directory is
 * removed afterwards unless --keep is passed (then its path is in
 * the report as tempDir).
 *
 * Safety: everything lives under os.tmpdir(); the real data/
 * directory is never read or written. BACKUP_OFFSITE_COMMAND and
 * the DATABASE_PATH/BACKUP_DIR/PROOFS_DIR env vars are stripped
 * from the child processes so a drill can never touch production
 * paths or fire the offsite hook. BACKUP_ENCRYPTION_KEY, when set
 * in this process's environment, IS passed through, so the drill
 * also exercises the encrypted-bundle path end to end.
 *
 * This proves the local bundle -> verify -> restore -> open loop
 * works on synthetic data. It does NOT prove offsite copies exist,
 * that a production bundle restores, or any RTO/RPO figure; see
 * docs/DR-DRILL.md and docs/DR-RUNBOOK.md.
 */
import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  LogisticsService,
  SqliteRepository,
} from "../packages/domain/src/index.ts";

const here = dirname(fileURLToPath(import.meta.url));
const PROOF_NAME = `${"a".repeat(64)}.jpg`;
const PROOF_BYTES = Buffer.from("backup-drill synthetic proof photo\n");
const COD_MINOR = 15_000;
const HANDOVER_MINOR = 9_000; // partial: leaves 6_000 outstanding

/** Child env: inherit, minus anything that could point at real data. */
function childEnv() {
  const env = { ...process.env };
  delete env.DATABASE_PATH;
  delete env.BACKUP_DIR;
  delete env.PROOFS_DIR;
  delete env.BACKUP_OFFSITE_COMMAND;
  delete env.BACKUP_KEEP;
  return env;
}

/** Runs a sibling script, returns its parsed last-line JSON stdout. */
function runScriptJson(script, args) {
  const stdout = execFileSync(process.execPath, [join(here, script), ...args], {
    encoding: "utf8",
    env: childEnv(),
    timeout: 120_000,
    stdio: ["ignore", "pipe", "pipe"],
  });
  const lines = stdout.trim().split("\n").filter(Boolean);
  return JSON.parse(lines[lines.length - 1]);
}

/** Seeds the source DB; returns the ids needed for verification. */
async function seed(sourceDbPath, proofsDir) {
  mkdirSync(proofsDir, { recursive: true });
  writeFileSync(join(proofsDir, PROOF_NAME), PROOF_BYTES);
  const repo = new SqliteRepository(sourceDbPath);
  try {
    const service = new LogisticsService(repo);
    const admin = await service.bootstrapPlatformAdmin({
      name: "Drill Admin",
      email: "admin@drill.example",
    });
    const merchant = await service.createMerchant(admin.id, {
      name: "Drill Merchant",
    });
    const manager = await service.createUser(admin.id, merchant.id, {
      name: "Drill Manager",
      email: "manager@drill.example",
      role: "merchant_manager",
    });
    const driver = await service.createDriver(manager.id, merchant.id, {
      name: "Drill Driver",
      email: "driver@drill.example",
      phone: "0500000001",
      vehicle: "car",
    });
    const makeOrder = (customerName, codAmountMinor) =>
      service.createOrder(manager.id, merchant.id, {
        customerName,
        customerPhone: "0555000000",
        pickupAddress: "Drill warehouse",
        dropoffAddress: "Drill customer address",
        items: [{ description: "drill parcel", quantity: 1 }],
        weightGrams: 500,
        codAmountMinor,
      });

    // Order 1: delivered with full COD collection, then a partial
    // handover, so audit + nonzero outstanding money exist.
    const delivered = await makeOrder("Drill Customer 1", COD_MINOR);
    await service.assignOrder(manager.id, merchant.id, delivered.id, driver.id);
    await service.advanceOrderStatus(driver.userId, merchant.id, delivered.id, "picked_up");
    await service.advanceOrderStatus(driver.userId, merchant.id, delivered.id, "in_transit");
    await service.deliverOrder(driver.userId, merchant.id, delivered.id, {
      proof: { type: "photo", photoRef: `proofs/${PROOF_NAME}` },
      collectedMinor: COD_MINOR,
    });
    await service.recordCodHandover(manager.id, merchant.id, driver.id, {
      amountMinor: HANDOVER_MINOR,
      note: "backup drill partial handover",
    });

    // Order 2: assigned, not delivered. Order 3: new, unassigned.
    const assigned = await makeOrder("Drill Customer 2", 8_500);
    await service.assignOrder(manager.id, merchant.id, assigned.id, driver.id);
    await makeOrder("Drill Customer 3", 0);

    return {
      adminId: admin.id,
      merchantId: merchant.id,
      managerId: manager.id,
      driverId: driver.id,
    };
  } finally {
    repo.close();
  }
}

/**
 * Read-only snapshot of a database file: entity counts, audit-chain
 * verification, and the drill driver's COD position. Opening via
 * SqliteRepository also proves the file is a usable database.
 */
async function snapshot(dbPath, ids) {
  const repo = new SqliteRepository(dbPath);
  try {
    const service = new LogisticsService(repo);
    const merchants = await repo.listMerchants();
    const merchantUsers = await repo.listUsersByMerchant(ids.merchantId);
    const admins = await repo.countUsersByRole("platform_admin");
    const drivers = await repo.listDriversByMerchant(ids.merchantId);
    const orders = await repo.listOrdersByMerchant(ids.merchantId);
    const audit = await repo.listAuditEntries();
    const verification = await service.verifyAuditChain(ids.adminId);
    const cod = await service.driverCodSummary(
      ids.managerId,
      ids.merchantId,
      ids.driverId,
    );
    return {
      counts: {
        merchants: merchants.length,
        users: merchantUsers.length + admins,
        drivers: drivers.length,
        orders: orders.length,
        audit: audit.length,
      },
      verification,
      cod: {
        totalCollectedMinor: cod.totalCollectedMinor,
        totalHandedOverMinor: cod.totalHandedOverMinor,
        outstandingMinor: cod.outstandingMinor,
      },
      deliveredOrders: orders.filter((o) => o.status === "delivered").length,
    };
  } finally {
    repo.close();
  }
}

async function runDrill({ keep }) {
  const checks = [];
  const check = (name, ok, detail) => {
    checks.push({ name, ok: Boolean(ok), detail: String(detail) });
    return Boolean(ok);
  };
  const report = { ok: false, checks, counts: null, money: null };

  const tempRoot = mkdtempSync(join(tmpdir(), "logistics-backup-drill-"));
  report.tempDir = tempRoot;
  report.kept = keep;
  try {
    const sourceDir = join(tempRoot, "source");
    const sourceDbPath = join(sourceDir, "logistics.db");
    const proofsDir = join(sourceDir, "proofs");
    const backupsDir = join(tempRoot, "backups");
    const restoredDir = join(tempRoot, "restored");
    mkdirSync(sourceDir, { recursive: true });

    // Guard rail: refuse to operate anywhere but our temp root.
    if (!resolve(sourceDbPath).startsWith(resolve(tempRoot))) {
      throw new Error("source DB escaped the drill temp directory");
    }

    const ids = await seed(sourceDbPath, proofsDir);
    const source = await snapshot(sourceDbPath, ids);
    check(
      "seed",
      source.counts.merchants === 1 &&
        source.counts.orders === 3 &&
        source.counts.audit > 0 &&
        source.cod.outstandingMinor === COD_MINOR - HANDOVER_MINOR,
      `counts=${JSON.stringify(source.counts)} ` +
        `outstandingMinor=${source.cod.outstandingMinor}`,
    );

    const backup = runScriptJson("backup.mjs", [
      "--source", sourceDbPath,
      "--dir", backupsDir,
      "--proofs", proofsDir,
      "--keep", "1",
    ]);
    const bundleDir = backup.backup;
    check(
      "backup_bundle_created",
      backup.bundle === true &&
        typeof bundleDir === "string" &&
        resolve(bundleDir).startsWith(resolve(backupsDir)) &&
        existsSync(join(bundleDir, "manifest.json")),
      `bundle=${bundleDir} encrypted=${backup.encrypted ?? false}`,
    );

    const verified = runScriptJson("restore.mjs", ["--verify", bundleDir]);
    check(
      "bundle_manifest_verified",
      verified.verified === true && verified.files >= 2,
      `files=${verified.files} encrypted=${verified.encrypted}`,
    );

    const restored = runScriptJson("restore.mjs", [bundleDir, restoredDir]);
    const restoredDbPath = join(restoredDir, "database.db");
    check(
      "restore_completed",
      restored.restored === true &&
        restored.verified === true &&
        existsSync(restoredDbPath),
      `databasePath=${restored.databasePath} filesRestored=${restored.filesRestored}`,
    );

    const proofPath = join(restoredDir, "proofs", PROOF_NAME);
    check(
      "proof_file_restored",
      existsSync(proofPath) && readFileSync(proofPath).equals(PROOF_BYTES),
      `proof=${proofPath}`,
    );

    const after = await snapshot(restoredDbPath, ids);
    report.counts = { source: source.counts, restored: after.counts };
    report.money = {
      sourceOutstandingMinor: source.cod.outstandingMinor,
      restoredOutstandingMinor: after.cod.outstandingMinor,
      totalCollectedMinor: after.cod.totalCollectedMinor,
      totalHandedOverMinor: after.cod.totalHandedOverMinor,
    };

    for (const key of ["merchants", "users", "drivers", "orders", "audit"]) {
      check(
        `counts_match_${key}`,
        after.counts[key] === source.counts[key] && after.counts[key] > 0,
        `source=${source.counts[key]} restored=${after.counts[key]}`,
      );
    }
    check(
      "audit_chain_valid",
      after.verification.valid === true &&
        after.verification.totalEntries === source.verification.totalEntries &&
        after.verification.headHash === source.verification.headHash &&
        after.verification.headHash !== null,
      `valid=${after.verification.valid} ` +
        `entries=${after.verification.totalEntries} ` +
        `hashed=${after.verification.hashedEntries} ` +
        `legacy=${after.verification.legacyEntries} ` +
        `headHashMatch=${after.verification.headHash === source.verification.headHash}`,
    );
    check(
      "money_outstanding_matches",
      after.cod.outstandingMinor === source.cod.outstandingMinor &&
        after.cod.totalCollectedMinor === source.cod.totalCollectedMinor &&
        after.cod.totalHandedOverMinor === source.cod.totalHandedOverMinor &&
        after.deliveredOrders === source.deliveredOrders,
      `sourceOutstanding=${source.cod.outstandingMinor} ` +
        `restoredOutstanding=${after.cod.outstandingMinor} ` +
        `collected=${after.cod.totalCollectedMinor} ` +
        `handedOver=${after.cod.totalHandedOverMinor}`,
    );
  } catch (error) {
    check(
      "drill_completed",
      false,
      error instanceof Error ? error.message : String(error),
    );
  } finally {
    if (!keep) {
      rmSync(tempRoot, { recursive: true, force: true });
    }
  }
  report.ok = checks.length > 0 && checks.every((c) => c.ok);
  return report;
}

const args = process.argv.slice(2);
const unknown = args.filter((a) => a !== "--keep");
if (unknown.length > 0) {
  console.log(
    JSON.stringify({
      ok: false,
      checks: [
        {
          name: "arguments",
          ok: false,
          detail: `Unknown argument(s): ${unknown.join(", ")} (usage: backup-drill.mjs [--keep])`,
        },
      ],
      counts: null,
      money: null,
    }),
  );
  process.exit(2);
}

const report = await runDrill({ keep: args.includes("--keep") });
console.log(JSON.stringify(report, null, 2));
process.exit(report.ok ? 0 : 1);
