import { DatabaseSync } from "node:sqlite";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { randomBytes } from "node:crypto";
import { dirname, join, relative, resolve, sep } from "node:path";
import { pathToFileURL } from "node:url";
import {
  decryptBuffer,
  encryptBuffer,
  isEncryptedBuffer,
  parseEncryptionKey,
  type EncryptionKey,
} from "./crypto-box.ts";

/**
 * Backup + restore (Phase B online copy; G-19 bundle).
 *
 * backupDatabase(): online SQLite backup via VACUUM INTO —
 * consistent standalone copy while the server runs (WAL included).
 *
 * createBackupBundle(): a directory `logistics-bundle-<stamp>/`
 * containing database.db (VACUUM INTO), proofs/ (proof-photo files
 * copied recursively), and manifest.json with a SHA-256 + size per
 * file (hashes of the PLAINTEXT). With an encryption key every
 * payload file is stored AES-256-GCM-encrypted as `<name>.enc`;
 * the manifest stays readable so integrity can be checked for
 * structure, but content verification needs the key.
 *
 * restoreBackupBundle() verifies the manifest (decrypting in
 * memory) BEFORE writing anything, then restores database.db +
 * proofs/ into a target directory. A backup that has never been
 * restore-tested is a hope, not a backup — see docs/DEPLOYMENT.md
 * for the monthly drill.
 *
 * Offsite hook: BACKUP_OFFSITE_COMMAND is executed with execFile
 * (NO shell): first token is the executable, remaining tokens are
 * fixed args, and the bundle path is appended as the last arg.
 * Example: BACKUP_OFFSITE_COMMAND="rclone copy --s3-no-check-bucket"
 * runs `rclone copy --s3-no-check-bucket <bundleDir>`... note the
 * destination must be in the fixed args BEFORE the bundle path is
 * appended, so prefer a wrapper script:
 * BACKUP_OFFSITE_COMMAND="/usr/local/bin/backup-offsite.sh".
 */

export function backupDatabase(
  sourcePath: string,
  destinationPath: string,
): string {
  if (sourcePath === ":memory:") {
    throw new Error("Cannot back up an in-memory database");
  }
  if (existsSync(destinationPath)) {
    // VACUUM INTO refuses to overwrite; keep that contract explicit
    // so the atomic rename below can never clobber a prior backup.
    throw new Error(`Backup destination already exists: ${destinationPath}`);
  }
  mkdirSync(dirname(destinationPath), { recursive: true });
  // Wave 6 chaos fix: write to a hidden partial sibling and rename
  // into place only on success. A kill / disk-full mid-VACUUM used
  // to leave a truncated file at the final `logistics-*.db` name,
  // which retention pruning counted as a valid backup (and could
  // prune a real one) and legacy restore would happily copy.
  const partialPath = join(
    dirname(destinationPath),
    `.partial-${randomBytes(6).toString("hex")}.db`,
  );
  const db = new DatabaseSync(sourcePath, { readOnly: true });
  try {
    // VACUUM INTO takes a string literal; escape single quotes.
    const literal = `'${partialPath.replace(/'/g, "''")}'`;
    db.exec(`VACUUM INTO ${literal}`);
  } catch (error) {
    rmSync(partialPath, { force: true });
    throw error;
  } finally {
    db.close();
  }
  renameSync(partialPath, destinationPath);
  return destinationPath;
}

export interface BackupManifestFile {
  /** Path inside the bundle, plaintext name (".enc" added on disk). */
  path: string;
  size: number;
  sha256: string;
}

export interface BackupManifest {
  version: 1;
  createdAt: string;
  encrypted: boolean;
  files: BackupManifestFile[];
}

export interface CreateBundleOptions {
  sourceDbPath: string;
  /** Proof-photo directory; copied when it exists. */
  proofsDir?: string | null;
  /** Parent directory the bundle folder is created in. */
  destinationDir: string;
  encryptionKey?: EncryptionKey | null;
  now?: Date;
  /** Offsite hook command (execFile, no shell); see header. */
  offsiteCommand?: string | null;
  /** Injectable for tests. */
  execFileImpl?: typeof execFileSync;
  /**
   * Injectable file operations for chaos tests (disk-full /
   * interrupted copy simulation). Defaults to node:fs sync calls.
   */
  fsImpl?: {
    copyFileSync: typeof copyFileSync;
    writeFileSync: typeof writeFileSync;
  };
}

export interface BackupBundleResult {
  bundleDir: string;
  manifest: BackupManifest;
  offsiteRan: boolean;
}

function sha256(data: Buffer): string {
  return createHash("sha256").update(data).digest("hex");
}

function listFilesRecursive(root: string): string[] {
  const out: string[] = [];
  const walk = (dir: string) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.isFile()) out.push(full);
    }
  };
  walk(root);
  return out.sort();
}

/** Runs the offsite hook: execFile, no shell, bundle path appended. */
export function runOffsiteHook(
  command: string,
  bundleDir: string,
  execFileImpl: typeof execFileSync = execFileSync,
): void {
  const tokens = command.trim().split(/\s+/).filter(Boolean);
  if (tokens.length === 0) throw new Error("Offsite command is empty");
  const [exe, ...fixedArgs] = tokens;
  execFileImpl(exe, [...fixedArgs, resolve(bundleDir)], {
    timeout: 10 * 60 * 1000,
    stdio: "pipe",
  });
}

export function createBackupBundle(
  options: CreateBundleOptions,
): BackupBundleResult {
  const now = options.now ?? new Date();
  const stamp = now.toISOString().replace(/[:.]/g, "-");
  const bundleDir = join(options.destinationDir, `logistics-bundle-${stamp}`);
  if (existsSync(bundleDir)) {
    throw new Error(`Backup bundle already exists: ${bundleDir}`);
  }
  const key = options.encryptionKey
    ? parseEncryptionKey(options.encryptionKey)
    : null;
  const copyFile = options.fsImpl?.copyFileSync ?? copyFileSync;
  const writeFile = options.fsImpl?.writeFileSync ?? writeFileSync;

  // Wave 6 chaos fix: build in a hidden staging directory and
  // rename to the final bundle name only after the manifest is
  // complete. A kill / disk-full mid-bundle previously left a
  // partial `logistics-bundle-*` directory that retention pruning
  // counted as a backup (potentially pruning a valid older one)
  // and that a same-stamp retry then collided with. The staging
  // name matches no backup pattern, and failure cleans it up.
  mkdirSync(options.destinationDir, { recursive: true });
  const stagingDir = join(
    options.destinationDir,
    `.logistics-bundle-${stamp}.partial-${randomBytes(6).toString("hex")}`,
  );
  mkdirSync(stagingDir, { recursive: true });
  let manifest: BackupManifest;
  try {
    // Stage plaintext, then encrypt in place if a key is configured.
    const staged: Array<{ rel: string; abs: string }> = [];
    const dbRel = "database.db";
    backupDatabase(options.sourceDbPath, join(stagingDir, dbRel));
    staged.push({ rel: dbRel, abs: join(stagingDir, dbRel) });

    if (options.proofsDir && existsSync(options.proofsDir)) {
      for (const file of listFilesRecursive(options.proofsDir)) {
        const rel = join("proofs", relative(options.proofsDir, file));
        const abs = join(stagingDir, rel);
        mkdirSync(dirname(abs), { recursive: true });
        copyFile(file, abs);
        staged.push({ rel: rel.split(sep).join("/"), abs });
      }
    }

    const files: BackupManifestFile[] = staged.map(({ rel, abs }) => {
      const data = readFileSync(abs);
      return { path: rel, size: data.length, sha256: sha256(data) };
    });

    if (key) {
      for (const { abs } of staged) {
        const data = readFileSync(abs);
        writeFile(`${abs}.enc`, encryptBuffer(data, key));
        // Remove plaintext: overwrite-then-unlink via write of zeros
        // is best-effort on modern filesystems; unlink is the point.
        writeFile(abs, Buffer.alloc(0));
        unlinkSync(abs);
      }
    }

    manifest = {
      version: 1,
      createdAt: now.toISOString(),
      encrypted: key !== null,
      files,
    };
    // Manifest via temp + rename: a torn manifest.json is never
    // visible under its real name.
    const manifestTmp = join(stagingDir, ".manifest.json.tmp");
    writeFile(manifestTmp, JSON.stringify(manifest, null, 2) + "\n");
    renameSync(manifestTmp, join(stagingDir, "manifest.json"));
    if (existsSync(bundleDir)) {
      throw new Error(`Backup bundle already exists: ${bundleDir}`);
    }
    renameSync(stagingDir, bundleDir);
  } catch (error) {
    rmSync(stagingDir, { recursive: true, force: true });
    throw error;
  }

  let offsiteRan = false;
  if (options.offsiteCommand) {
    runOffsiteHook(options.offsiteCommand, bundleDir, options.execFileImpl);
    offsiteRan = true;
  }
  return { bundleDir, manifest, offsiteRan };
}

export function readManifest(bundleDir: string): BackupManifest {
  const raw = readFileSync(join(bundleDir, "manifest.json"), "utf8");
  const manifest = JSON.parse(raw) as BackupManifest;
  if (manifest.version !== 1 || !Array.isArray(manifest.files)) {
    throw new Error(`Unsupported backup manifest in ${bundleDir}`);
  }
  return manifest;
}

function readBundleFile(
  bundleDir: string,
  file: BackupManifestFile,
  manifest: BackupManifest,
  key: Buffer | null,
): Buffer {
  // Manifest paths must stay inside the bundle (tampered manifest
  // must not make restore write outside the target).
  const rel = file.path.split("/").join(sep);
  const abs = resolve(bundleDir, manifest.encrypted ? `${rel}.enc` : rel);
  if (!abs.startsWith(resolve(bundleDir) + sep)) {
    throw new Error(`Manifest path escapes bundle: ${file.path}`);
  }
  const stored = readFileSync(abs);
  if (manifest.encrypted) {
    if (!key) {
      throw new Error(
        "Backup bundle is encrypted; BACKUP_ENCRYPTION_KEY is required",
      );
    }
    if (!isEncryptedBuffer(stored)) {
      throw new Error(`Bundle file is not encrypted as manifest claims: ${file.path}`);
    }
    return decryptBuffer(stored, key);
  }
  return stored;
}

/**
 * Verifies every manifest entry: file exists, decrypts (when
 * encrypted), size + SHA-256 match. Throws on the first problem;
 * returns the manifest on success.
 */
export function verifyBackupBundle(
  bundleDir: string,
  encryptionKey?: EncryptionKey | null,
): BackupManifest {
  const manifest = readManifest(bundleDir);
  const key = encryptionKey ? parseEncryptionKey(encryptionKey) : null;
  for (const file of manifest.files) {
    const data = readBundleFile(bundleDir, file, manifest, key);
    if (data.length !== file.size || sha256(data) !== file.sha256) {
      throw new Error(
        `Backup verification failed for ${file.path}: ` +
          "size/SHA-256 mismatch (corrupt or tampered bundle)",
      );
    }
  }
  return manifest;
}

export interface RestoreOptions {
  bundleDir: string;
  /** Receives database.db and proofs/. Created if missing. */
  targetDir: string;
  encryptionKey?: EncryptionKey | null;
  /** Allow replacing an existing database.db in the target. */
  force?: boolean;
  /** Injectable for chaos tests (disk-full during restore). */
  fsImpl?: { writeFileSync: typeof writeFileSync };
}

/**
 * Verifies first, writes second: a corrupt bundle restores
 * nothing. Returns the restored database path.
 */
export function restoreBackupBundle(options: RestoreOptions): {
  databasePath: string;
  proofsDir: string;
  filesRestored: number;
} {
  const manifest = verifyBackupBundle(options.bundleDir, options.encryptionKey);
  const key = options.encryptionKey
    ? parseEncryptionKey(options.encryptionKey)
    : null;
  const databasePath = join(options.targetDir, "database.db");
  if (existsSync(databasePath) && !options.force) {
    throw new Error(
      `Refusing to overwrite existing ${databasePath} (pass force/--force)`,
    );
  }
  mkdirSync(options.targetDir, { recursive: true });
  const writeFile = options.fsImpl?.writeFileSync ?? writeFileSync;
  // Wave 6 chaos fix: every file lands via temp + rename (a torn
  // write never appears under its real name) and database.db is
  // restored LAST, as the commit point — a disk-full / kill during
  // restore leaves proof files but no half-written database that
  // the app could boot against.
  const ordered = [...manifest.files].sort((a, b) =>
    a.path === "database.db" ? 1 : b.path === "database.db" ? -1 : 0,
  );
  for (const file of ordered) {
    const data = readBundleFile(options.bundleDir, file, manifest, key);
    const rel = file.path.split("/").join(sep);
    const abs = resolve(options.targetDir, rel);
    if (!abs.startsWith(resolve(options.targetDir) + sep)) {
      throw new Error(`Manifest path escapes target: ${file.path}`);
    }
    mkdirSync(dirname(abs), { recursive: true });
    const tmp = join(
      dirname(abs),
      `.partial-${randomBytes(6).toString("hex")}`,
    );
    try {
      writeFile(tmp, data);
      renameSync(tmp, abs);
    } catch (error) {
      rmSync(tmp, { force: true });
      throw error;
    }
  }
  return {
    databasePath,
    proofsDir: join(options.targetDir, "proofs"),
    filesRestored: manifest.files.length,
  };
}

const isMain =
  process.argv[1] !== undefined &&
  import.meta.url === pathToFileURL(process.argv[1]).href;
if (isMain) {
  const source = process.env.DATABASE_PATH ?? "./data/logistics.db";
  const args = process.argv.slice(2);
  try {
    if (args.includes("--bundle")) {
      const dirIdx = args.indexOf("--dir");
      const destinationDir =
        dirIdx >= 0 ? args[dirIdx + 1] : (process.env.BACKUP_DIR ?? "./data/backups");
      const proofsIdx = args.indexOf("--proofs");
      const proofsDir =
        proofsIdx >= 0
          ? args[proofsIdx + 1]
          : (process.env.PROOFS_DIR ?? join(dirname(source), "proofs"));
      const result = createBackupBundle({
        sourceDbPath: source,
        proofsDir,
        destinationDir,
        encryptionKey: process.env.BACKUP_ENCRYPTION_KEY ?? null,
        offsiteCommand: process.env.BACKUP_OFFSITE_COMMAND ?? null,
      });
      console.log(
        JSON.stringify({
          backupBundle: result.bundleDir,
          files: result.manifest.files.length,
          encrypted: result.manifest.encrypted,
          offsiteRan: result.offsiteRan,
        }),
      );
    } else {
      const stamp = new Date().toISOString().replace(/[:.]/g, "-");
      const destination = args[0] ?? `./data/backup-${stamp}.db`;
      backupDatabase(source, destination);
      console.log(`Backup written: ${destination} (source: ${source})`);
    }
  } catch (error) {
    console.error(
      `Backup failed: ${error instanceof Error ? error.message : error}`,
    );
    process.exit(1);
  }
}

