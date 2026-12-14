#!/usr/bin/env node
/**
 * Automated online backup with retention pruning (Phase C; G-19).
 *
 * One run:  node scripts/backup.mjs [--keep N] [--dir DIR] [--source DB]
 *           [--proofs DIR] [--no-bundle]
 * Loop:     node scripts/backup.mjs --loop   (compose backup service)
 *
 * Env: DATABASE_PATH (source, default ./data/logistics.db),
 *      BACKUP_DIR (default ./data/backups),
 *      BACKUP_KEEP (default 14),
 *      BACKUP_INTERVAL_SECONDS (loop mode, default 86400),
 *      PROOFS_DIR (default: proofs/ next to the database),
 *      BACKUP_ENCRYPTION_KEY (32-byte base64; encrypts the bundle),
 *      BACKUP_OFFSITE_COMMAND (execFile, no shell; bundle path is
 *        appended as last arg — prefer a wrapper script).
 *
 * Default output is a bundle directory logistics-bundle-<stamp>/
 * with database.db (VACUUM INTO, consistent while the server
 * runs), proofs/, and a SHA-256 manifest (apps/api/src/backup.ts).
 * --no-bundle keeps the legacy single logistics-<stamp>.db file.
 * Pruning deletes only matching bundles/.db files, oldest first,
 * keeping the newest BACKUP_KEEP of each kind.
 *
 * A backup on the same host/volume is NOT disaster recovery:
 * set BACKUP_OFFSITE_COMMAND and test restores monthly
 * (scripts/restore.mjs). See docs/DEPLOYMENT.md.
 */
import { mkdirSync, readdirSync, rmSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import {
  backupDatabase,
  createBackupBundle,
} from "../apps/api/src/backup.ts";

export const BACKUP_PATTERN = /^logistics-.*\.db$/;
export const BUNDLE_PATTERN = /^logistics-bundle-.*$/;

/** Deletes oldest backups beyond `keep` (per kind); returns deleted names. */
export function pruneBackups(dir, keep) {
  if (!Number.isInteger(keep) || keep < 1) {
    throw new Error(`keep must be a positive integer, got ${keep}`);
  }
  let names;
  try {
    names = readdirSync(dir);
  } catch (error) {
    if (error && error.code === "ENOENT") return [];
    throw error;
  }
  const deleted = [];
  for (const pattern of [BACKUP_PATTERN, BUNDLE_PATTERN]) {
    const entries = names
      .filter((name) => pattern.test(name))
      .map((name) => ({ name, mtimeMs: statSync(join(dir, name)).mtimeMs }))
      .sort((a, b) => a.mtimeMs - b.mtimeMs || a.name.localeCompare(b.name));
    const excess = entries.slice(0, Math.max(0, entries.length - keep));
    for (const entry of excess) {
      rmSync(join(dir, entry.name), { recursive: true, force: true });
      deleted.push(entry.name);
    }
  }
  return deleted;
}

export function runBackup({
  source,
  dir,
  keep,
  now = new Date(),
  bundle = false,
  proofsDir = null,
  encryptionKey = null,
  offsiteCommand = null,
  execFileImpl = undefined,
}) {
  mkdirSync(dir, { recursive: true });
  if (bundle) {
    const result = createBackupBundle({
      sourceDbPath: source,
      proofsDir: proofsDir ?? join(dirname(source), "proofs"),
      destinationDir: dir,
      encryptionKey,
      offsiteCommand,
      execFileImpl,
      now,
    });
    const pruned = pruneBackups(dir, keep);
    return {
      destination: result.bundleDir,
      bundle: true,
      manifest: result.manifest,
      offsiteRan: result.offsiteRan,
      pruned,
    };
  }
  const stamp = now.toISOString().replace(/[:.]/g, "-");
  const destination = join(dir, `logistics-${stamp}.db`);
  backupDatabase(source, destination);
  const pruned = pruneBackups(dir, keep);
  return { destination, bundle: false, pruned };
}

function parseArgs(argv) {
  const args = { loop: false };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--loop") args.loop = true;
    else if (arg === "--no-bundle") args.bundle = false;
    else if (arg === "--keep") args.keep = Number(argv[++i]);
    else if (arg === "--dir") args.dir = argv[++i];
    else if (arg === "--source") args.source = argv[++i];
    else if (arg === "--proofs") args.proofsDir = argv[++i];
    else throw new Error(`Unknown argument: ${arg}`);
  }
  return args;
}

const isMain =
  process.argv[1] !== undefined &&
  import.meta.url === pathToFileURL(process.argv[1]).href;
if (isMain) {
  const args = parseArgs(process.argv.slice(2));
  const source = args.source ?? process.env.DATABASE_PATH ?? "./data/logistics.db";
  const dir = args.dir ?? process.env.BACKUP_DIR ?? "./data/backups";
  const keep = args.keep ?? Number(process.env.BACKUP_KEEP ?? 14);
  const intervalMs =
    Number(process.env.BACKUP_INTERVAL_SECONDS ?? 86400) * 1000;
  const once = () => {
    const result = runBackup({
      source,
      dir,
      keep,
      bundle: args.bundle !== false,
      proofsDir: args.proofsDir ?? process.env.PROOFS_DIR ?? null,
      encryptionKey: process.env.BACKUP_ENCRYPTION_KEY ?? null,
      offsiteCommand: process.env.BACKUP_OFFSITE_COMMAND ?? null,
    });
    console.log(
      JSON.stringify({
        ts: new Date().toISOString(),
        backup: result.destination,
        bundle: result.bundle,
        encrypted: result.manifest?.encrypted ?? false,
        offsiteRan: result.offsiteRan ?? false,
        pruned: result.pruned,
        keep,
      }),
    );
  };
  try {
    once();
  } catch (error) {
    console.error(
      `Backup failed: ${error instanceof Error ? error.message : error}`,
    );
    if (!args.loop) process.exit(1);
  }
  if (args.loop) {
    setInterval(() => {
      try {
        once();
      } catch (error) {
        console.error(
          `Backup failed: ${error instanceof Error ? error.message : error}`,
        );
      }
    }, intervalMs);
  }
}
