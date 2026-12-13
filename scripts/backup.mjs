#!/usr/bin/env node
/**
 * Automated online backup with retention pruning (Phase C).
 *
 * One run:  node scripts/backup.mjs [--keep N] [--dir DIR] [--source DB]
 * Loop:     node scripts/backup.mjs --loop   (compose backup service)
 *
 * Env: DATABASE_PATH (source, default ./data/logistics.db),
 *      BACKUP_DIR (default ./data/backups),
 *      BACKUP_KEEP (default 14),
 *      BACKUP_INTERVAL_SECONDS (loop mode, default 86400).
 *
 * Uses VACUUM INTO via apps/api/src/backup.ts, so the copy is
 * consistent while the server runs. Files are named
 * logistics-<ISO timestamp>.db; pruning deletes only files matching
 * that pattern, oldest first, keeping the newest BACKUP_KEEP.
 *
 * A backup on the same host/volume is NOT disaster recovery:
 * copy backups off-server (object storage / another host) and test
 * restores. See docs/DEPLOYMENT.md.
 */
import { mkdirSync, readdirSync, statSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { backupDatabase } from "../apps/api/src/backup.ts";

export const BACKUP_PATTERN = /^logistics-.*\.db$/;

/** Deletes oldest backups beyond `keep`; returns deleted names. */
export function pruneBackups(dir, keep) {
  if (!Number.isInteger(keep) || keep < 1) {
    throw new Error(`keep must be a positive integer, got ${keep}`);
  }
  let entries;
  try {
    entries = readdirSync(dir)
      .filter((name) => BACKUP_PATTERN.test(name))
      .map((name) => ({ name, mtimeMs: statSync(join(dir, name)).mtimeMs }))
      .sort((a, b) => a.mtimeMs - b.mtimeMs || a.name.localeCompare(b.name));
  } catch (error) {
    if (error && error.code === "ENOENT") return [];
    throw error;
  }
  const excess = entries.slice(0, Math.max(0, entries.length - keep));
  for (const entry of excess) {
    unlinkSync(join(dir, entry.name));
  }
  return excess.map((entry) => entry.name);
}

export function runBackup({ source, dir, keep, now = new Date() }) {
  mkdirSync(dir, { recursive: true });
  const stamp = now.toISOString().replace(/[:.]/g, "-");
  const destination = join(dir, `logistics-${stamp}.db`);
  backupDatabase(source, destination);
  const pruned = pruneBackups(dir, keep);
  return { destination, pruned };
}

function parseArgs(argv) {
  const args = { loop: false };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--loop") args.loop = true;
    else if (arg === "--keep") args.keep = Number(argv[++i]);
    else if (arg === "--dir") args.dir = argv[++i];
    else if (arg === "--source") args.source = argv[++i];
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
    const { destination, pruned } = runBackup({ source, dir, keep });
    console.log(
      JSON.stringify({
        ts: new Date().toISOString(),
        backup: destination,
        pruned,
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
