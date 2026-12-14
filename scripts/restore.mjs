#!/usr/bin/env node
/**
 * Restore a backup bundle (G-19) — the other half of backup.mjs.
 *
 *   node scripts/restore.mjs <bundleDir> <targetDir> [--force]
 *   node scripts/restore.mjs --verify <bundleDir>
 *
 * Verifies the SHA-256 manifest (decrypting with
 * BACKUP_ENCRYPTION_KEY when the bundle is encrypted) BEFORE
 * writing anything; a corrupt/tampered bundle restores nothing.
 * The target receives database.db + proofs/. Refuses to overwrite
 * an existing database.db unless --force.
 *
 * Monthly drill (docs/DEPLOYMENT.md): restore the newest bundle
 * into a scratch dir, boot the app against it, log in, check a
 * known order + proof photo. Record the date/result.
 */
import { existsSync, mkdirSync, statSync, copyFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import {
  restoreBackupBundle,
  verifyBackupBundle,
} from "../apps/api/src/backup.ts";

export function restore({ bundleDir, targetDir, force = false, encryptionKey = null }) {
  // Legacy single-file .db backups still restore (no manifest to
  // verify — that is exactly why bundles replaced them).
  if (existsSync(bundleDir) && statSync(bundleDir).isFile()) {
    const databasePath = join(targetDir, "database.db");
    if (existsSync(databasePath) && !force) {
      throw new Error(
        `Refusing to overwrite existing ${databasePath} (pass --force)`,
      );
    }
    mkdirSync(targetDir, { recursive: true });
    copyFileSync(bundleDir, databasePath);
    return { databasePath, filesRestored: 1, verified: false };
  }
  const result = restoreBackupBundle({
    bundleDir,
    targetDir,
    force,
    encryptionKey,
  });
  return { ...result, verified: true };
}

const isMain =
  process.argv[1] !== undefined &&
  import.meta.url === pathToFileURL(process.argv[1]).href;
if (isMain) {
  const args = process.argv.slice(2);
  const encryptionKey = process.env.BACKUP_ENCRYPTION_KEY ?? null;
  try {
    if (args[0] === "--verify") {
      if (!args[1]) throw new Error("Usage: restore.mjs --verify <bundleDir>");
      const manifest = verifyBackupBundle(args[1], encryptionKey);
      console.log(
        JSON.stringify({
          verified: true,
          bundle: args[1],
          createdAt: manifest.createdAt,
          encrypted: manifest.encrypted,
          files: manifest.files.length,
        }),
      );
    } else {
      const [bundleDir, targetDir] = args.filter((a) => !a.startsWith("--"));
      if (!bundleDir || !targetDir) {
        throw new Error(
          "Usage: restore.mjs <bundleDir> <targetDir> [--force] | --verify <bundleDir>",
        );
      }
      const result = restore({
        bundleDir,
        targetDir,
        force: args.includes("--force"),
        encryptionKey,
      });
      console.log(JSON.stringify({ restored: true, ...result }));
    }
  } catch (error) {
    console.error(
      `Restore failed: ${error instanceof Error ? error.message : error}`,
    );
    process.exit(1);
  }
}
