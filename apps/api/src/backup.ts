import { DatabaseSync } from "node:sqlite";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { pathToFileURL } from "node:url";

/**
 * Online SQLite backup via VACUUM INTO: produces a consistent,
 * standalone copy of the database while the server keeps running
 * (WAL included), unlike copying the .db file by hand.
 *
 * CLI: npm run backup -- [destination]
 *   DATABASE_PATH selects the source (default ./data/logistics.db);
 *   destination defaults to ./data/backup-<timestamp>.db and must
 *   not already exist (VACUUM INTO refuses to overwrite).
 * Restore: stop the server, replace DATABASE_PATH with the backup
 * file, start again. See docs/DATABASE.md.
 */

export function backupDatabase(
  sourcePath: string,
  destinationPath: string,
): string {
  if (sourcePath === ":memory:") {
    throw new Error("Cannot back up an in-memory database");
  }
  mkdirSync(dirname(destinationPath), { recursive: true });
  const db = new DatabaseSync(sourcePath, { readOnly: true });
  try {
    // VACUUM INTO takes a string literal; escape single quotes.
    const literal = `'${destinationPath.replace(/'/g, "''")}'`;
    db.exec(`VACUUM INTO ${literal}`);
  } finally {
    db.close();
  }
  return destinationPath;
}

const isMain =
  process.argv[1] !== undefined &&
  import.meta.url === pathToFileURL(process.argv[1]).href;
if (isMain) {
  const source = process.env.DATABASE_PATH ?? "./data/logistics.db";
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const destination = process.argv[2] ?? `./data/backup-${stamp}.db`;
  try {
    backupDatabase(source, destination);
    console.log(`Backup written: ${destination} (source: ${source})`);
  } catch (error) {
    console.error(
      `Backup failed: ${error instanceof Error ? error.message : error}`,
    );
    process.exit(1);
  }
}
