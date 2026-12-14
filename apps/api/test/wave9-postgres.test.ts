import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

// Wave 9A: PostgreSQL migration rehearsal. Two guards:
//  1. Drift: every SQLite table/column (CREATE TABLE + ALTER ADD
//     COLUMN + Wave 6-8 generated columns) exists in
//     db/postgres/*.sql, and every PG table has RLS enable+force
//     and at least one policy. This is what stops the PG schema
//     silently drifting again like it did after 001 (28 -> 50).
//  2. Exporter: scripts/export-postgres.mjs against a temp SQLite
//     database with hostile strings (quotes, backslashes, Arabic,
//     newlines, JSON payloads), asserting escaping, FK-safe order,
//     type conversions, transaction/RLS context, and counts.
// Neither proves a live PostgreSQL load (none available here);
// that remains the scratch-database checklist in db/postgres/.

const execFileAsync = promisify(execFile);
const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");

const SQLITE_SOURCES = [
  "packages/domain/src/sqlite-repository.ts",
  "apps/api/src/auth.ts",
  "apps/api/src/server.ts",
];
// Temporary rename target of the audit_entries migration in
// sqlite-repository.ts; never a live table.
const SQLITE_EXCLUDED_TABLES = new Set(["audit_entries_new", "payment_events_new"]);
const CONSTRAINT_STARTERS = new Set([
  "primary",
  "unique",
  "check",
  "foreign",
  "constraint",
]);

/** Split a CREATE TABLE body on top-level commas only. */
function splitTopLevel(body: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let current = "";
  let inString = false;
  for (let i = 0; i < body.length; i++) {
    const ch = body[i];
    if (inString) {
      current += ch;
      if (ch === "'") {
        if (body[i + 1] === "'") current += body[++i];
        else inString = false;
      }
      continue;
    }
    if (ch === "'") inString = true;
    else if (ch === "(") depth++;
    else if (ch === ")") depth--;
    if (ch === "," && depth === 0) {
      parts.push(current);
      current = "";
    } else current += ch;
  }
  if (current.trim()) parts.push(current);
  return parts;
}

function columnsOfBody(body: string): string[] {
  const withoutComments = body
    .split("\n")
    .filter((line) => !line.trim().startsWith("--"))
    .join("\n");
  const columns: string[] = [];
  for (const part of splitTopLevel(withoutComments)) {
    const match = part.trim().match(/^"?([a-z_][a-z0-9_]*)"?\b/i);
    if (!match) continue;
    const name = match[1].toLowerCase();
    if (!CONSTRAINT_STARTERS.has(name)) columns.push(name);
  }
  return columns;
}

/** Parse CREATE TABLE statements (balanced parens) from SQL text. */
function parseCreateTables(sql: string): Map<string, Set<string>> {
  const tables = new Map<string, Set<string>>();
  const re = /CREATE TABLE (?:IF NOT EXISTS )?([a-z_][a-z0-9_]*)\s*\(/gi;
  let match: RegExpExecArray | null;
  while ((match = re.exec(sql)) !== null) {
    const name = match[1].toLowerCase();
    let depth = 1;
    let i = re.lastIndex;
    let inString = false;
    while (i < sql.length && depth > 0) {
      const ch = sql[i];
      if (inString) {
        if (ch === "'") {
          if (sql[i + 1] === "'") i++;
          else inString = false;
        }
      } else if (ch === "'") inString = true;
      else if (ch === "(") depth++;
      else if (ch === ")") depth--;
      i++;
    }
    const body = sql.slice(re.lastIndex, i - 1);
    if (!tables.has(name)) tables.set(name, new Set());
    for (const column of columnsOfBody(body)) tables.get(name)!.add(column);
    re.lastIndex = i;
  }
  return tables;
}

function sqliteSchema(): Map<string, Set<string>> {
  const tables = new Map<string, Set<string>>();
  const ensure = (table: string) => {
    if (!tables.has(table)) tables.set(table, new Set());
    return tables.get(table)!;
  };
  for (const rel of SQLITE_SOURCES) {
    const source = readFileSync(join(ROOT, rel), "utf8");
    for (const [table, columns] of parseCreateTables(source)) {
      if (SQLITE_EXCLUDED_TABLES.has(table)) continue;
      for (const column of columns) ensure(table).add(column);
    }
    // ALTER TABLE ... ADD COLUMN migrations (e.g. csrf_hash).
    for (const m of source.matchAll(
      /ALTER TABLE ([a-z_][a-z0-9_]*) ADD COLUMN ([a-z_][a-z0-9_]*)/gi,
    )) {
      ensure(m[1].toLowerCase()).add(m[2].toLowerCase());
    }
    // Wave 6-8 generated columns: ["table", "column", "expr"] rows
    // in GENERATED_COLUMNS (sqlite-repository.ts).
    for (const m of source.matchAll(
      /\[\s*"([a-z_][a-z0-9_]*)",\s*"([a-z_][a-z0-9_]*)",\s*"(?:json_extract|COALESCE)/g,
    )) {
      ensure(m[1]).add(m[2]);
    }
  }
  return tables;
}

function postgresSchema(): { tables: Map<string, Set<string>>; sql: string } {
  const dir = join(ROOT, "db", "postgres");
  const files = readdirSync(dir)
    .filter((f) => /^\d+_.*\.sql$/.test(f))
    .sort();
  assert.ok(files.length >= 2, "expected at least 001 and 002 migrations");
  const sql = files.map((f) => readFileSync(join(dir, f), "utf8")).join("\n");
  const tables = parseCreateTables(sql);
  for (const m of sql.matchAll(
    /ALTER TABLE ([a-z_][a-z0-9_]*) ADD COLUMN ([a-z_][a-z0-9_]*)/gi,
  )) {
    const table = m[1].toLowerCase();
    if (!tables.has(table)) tables.set(table, new Set());
    tables.get(table)!.add(m[2].toLowerCase());
  }
  return { tables, sql };
}

test("wave9 drift: every SQLite table and column exists in PostgreSQL schema", () => {
  const sqlite = sqliteSchema();
  const { tables: pg } = postgresSchema();
  // Sanity: the parser must actually see the known schema, or the
  // assertions below would pass vacuously.
  assert.ok(sqlite.size >= 50, `parsed only ${sqlite.size} SQLite tables`);
  assert.ok(sqlite.get("orders")!.has("branch_id"));
  assert.ok(sqlite.get("orders")!.has("driver_id"), "generated column parsed");
  assert.ok(sqlite.get("auth_sessions")!.has("csrf_hash"));
  assert.ok(sqlite.has("auth_mfa_recovery"));

  const missing: string[] = [];
  for (const [table, columns] of sqlite) {
    if (!pg.has(table)) {
      missing.push(`table ${table}`);
      continue;
    }
    for (const column of columns) {
      if (!pg.get(table)!.has(column)) missing.push(`${table}.${column}`);
    }
  }
  assert.deepEqual(
    missing,
    [],
    "SQLite schema drifted from db/postgres/*.sql; add a numbered " +
      "migration covering: " + missing.join(", "),
  );
});

test("wave9 drift: every PostgreSQL table has RLS enable + force + policy", () => {
  const { tables: pg, sql } = postgresSchema();
  for (const table of pg.keys()) {
    if (table === "schema_migrations") continue;
    assert.match(
      sql,
      new RegExp(`ALTER TABLE ${table} ENABLE ROW LEVEL SECURITY;`),
      `${table}: RLS not enabled`,
    );
    assert.match(
      sql,
      new RegExp(`ALTER TABLE ${table} FORCE ROW LEVEL SECURITY;`),
      `${table}: RLS not forced`,
    );
    assert.match(
      sql,
      new RegExp(`CREATE POLICY [a-z_]+ ON ${table}\\b`),
      `${table}: no RLS policy`,
    );
  }
  // Tenant tables must key their policy on the merchant context;
  // auth tables must be system_only (001 patterns).
  for (const table of ["zones", "usage_events", "sync_conflicts", "driver_earnings"]) {
    assert.match(
      sql,
      new RegExp(
        `CREATE POLICY tenant_isolation ON ${table}[\\s\\S]*?app\\.merchant_id`,
      ),
      `${table}: tenant policy missing merchant context`,
    );
  }
  for (const table of ["auth_login_lockout", "auth_mfa", "auth_mfa_recovery"]) {
    assert.match(
      sql,
      new RegExp(`CREATE POLICY system_only ON ${table}\\b`),
      `${table}: must be system_only`,
    );
  }
  const migration002 = readFileSync(
    join(ROOT, "db", "postgres", "002_wave9_tables.sql"),
    "utf8",
  );
  assert.match(migration002, /^BEGIN;/m);
  assert.match(migration002, /^COMMIT;/m);
  assert.match(migration002, /INSERT INTO schema_migrations \(version, name\)\s*\nVALUES \(2, '002_wave9_tables'\)/);
  assert.match(migration002, /NOT executed against a live/);
});

test("wave9 exporter: FK-safe order covers exactly the SQLite tables", async () => {
  const exporter = await import(
    join(ROOT, "scripts", "export-postgres.mjs")
  );
  const sqlite = sqliteSchema();
  assert.deepEqual(
    [...exporter.TABLE_ORDER].sort(),
    [...sqlite.keys()].sort(),
  );
  const order = exporter.TABLE_ORDER as string[];
  const before = (a: string, b: string) =>
    assert.ok(order.indexOf(a) < order.indexOf(b), `${a} must load before ${b}`);
  before("merchants", "users");
  before("users", "drivers");
  before("merchant_branches", "orders");
  before("drivers", "orders");
  before("orders", "cod_collections");
  before("invoices", "credit_notes");
  before("invoices", "checkout_sessions");
  before("webhook_endpoints", "webhook_deliveries");
  before("users", "auth_mfa");
  // Literal escaping units: quote doubled, backslash doubled.
  assert.equal(exporter.pgStringLiteral("a'b\\c"), "E'a''b\\\\c'");
  assert.equal(exporter.pgStringLiteral("x\ny"), "E'x\\ny'");
  assert.throws(() => exporter.pgStringLiteral("x\0y"), /NUL/);
});

test("wave9 exporter: tricky strings, conversions, counts, RLS context", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "wave9-pg-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const dbPath = join(dir, "source.db");
  const outPath = join(dir, "dump.sql");
  const tricky = "متجر O'Neil \\ فرع\nسطر\tثانٍ";
  const db = new DatabaseSync(dbPath);
  db.exec(`
    CREATE TABLE merchants (seq INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT NOT NULL UNIQUE, payload TEXT NOT NULL);
    CREATE TABLE users (seq INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT NOT NULL UNIQUE, merchant_id TEXT, role TEXT NOT NULL, email TEXT, payload TEXT NOT NULL);
    CREATE TABLE orders (seq INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT NOT NULL UNIQUE, merchant_id TEXT NOT NULL, status TEXT NOT NULL, tracking_token TEXT NOT NULL UNIQUE, external_ref TEXT, order_number INTEGER, branch_id TEXT, payload TEXT NOT NULL,
      driver_id TEXT GENERATED ALWAYS AS (json_extract(payload, '$.driverId')) VIRTUAL);
    CREATE TABLE cod_collections (seq INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT NOT NULL UNIQUE, merchant_id TEXT NOT NULL, driver_id TEXT NOT NULL, order_id TEXT NOT NULL, payload TEXT NOT NULL);
    CREATE TABLE cod_handovers (seq INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT NOT NULL UNIQUE, merchant_id TEXT NOT NULL, driver_id TEXT NOT NULL, payload TEXT NOT NULL);
    CREATE TABLE invoices (seq INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT NOT NULL UNIQUE, merchant_id TEXT NOT NULL, status TEXT NOT NULL, number TEXT NOT NULL UNIQUE, payload TEXT NOT NULL);
    CREATE TABLE feature_flags (seq INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT NOT NULL UNIQUE, key TEXT NOT NULL UNIQUE, payload TEXT NOT NULL);
    CREATE TABLE auth_sessions (token_hash TEXT PRIMARY KEY, user_id TEXT NOT NULL, expires_at INTEGER NOT NULL, csrf_hash TEXT);
    CREATE TABLE auth_mfa (user_id TEXT PRIMARY KEY, secret_stored TEXT, pending_secret_stored TEXT, enabled INTEGER NOT NULL DEFAULT 0, last_counter INTEGER, created_at INTEGER NOT NULL, enabled_at INTEGER);
    CREATE TABLE auth_email_outbox (id INTEGER PRIMARY KEY AUTOINCREMENT, user_id TEXT NOT NULL, purpose TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'pending_provider', created_at INTEGER NOT NULL);
    CREATE TABLE idempotency_keys (actor_id TEXT NOT NULL, key TEXT NOT NULL, method TEXT NOT NULL, path TEXT NOT NULL, request_hash TEXT NOT NULL, status INTEGER NOT NULL, response TEXT NOT NULL, created_at TEXT NOT NULL, PRIMARY KEY (actor_id, key));
  `);
  db.prepare("INSERT INTO merchants (id, payload) VALUES (?, ?)").run(
    "m-1",
    JSON.stringify({ id: "m-1", name: tricky }),
  );
  db.prepare(
    "INSERT INTO users (id, merchant_id, role, email, payload) VALUES (?, ?, ?, ?, ?)",
  ).run("u-1", "m-1", "merchant_manager", null, JSON.stringify({ id: "u-1", name: tricky }));
  db.prepare(
    "INSERT INTO orders (id, merchant_id, status, tracking_token, external_ref, order_number, branch_id, payload) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
  ).run(
    "o-1", "m-1", "new", "tok-1", null, 7, null,
    JSON.stringify({ id: "o-1", driverId: "d-1", note: tricky }),
  );
  db.prepare(
    "INSERT INTO cod_collections (id, merchant_id, driver_id, order_id, payload) VALUES (?, ?, ?, ?, ?)",
  ).run("c-1", "m-1", "d-1", "o-1", JSON.stringify({ id: "c-1", collectedMinor: 1250 }));
  db.prepare(
    "INSERT INTO cod_handovers (id, merchant_id, driver_id, payload) VALUES (?, ?, ?, ?)",
  ).run("h-1", "m-1", "d-1", JSON.stringify({ id: "h-1", amountMinor: 1250 }));
  db.prepare(
    "INSERT INTO invoices (id, merchant_id, status, number, payload) VALUES (?, ?, ?, ?, ?)",
  ).run("i-1", "m-1", "issued", "INV-1", JSON.stringify({ id: "i-1", totalMinor: 9900 }));
  db.prepare("INSERT INTO feature_flags (id, key, payload) VALUES (?, ?, ?)").run(
    "f-1", "new_ui", JSON.stringify({ id: "f-1", key: "new_ui", merchantIds: ["m-1"] }),
  );
  db.prepare(
    "INSERT INTO auth_sessions (token_hash, user_id, expires_at, csrf_hash) VALUES (?, ?, ?, ?)",
  ).run("hash-1", "u-1", 1767225600000, null);
  db.prepare(
    "INSERT INTO auth_mfa (user_id, secret_stored, pending_secret_stored, enabled, last_counter, created_at, enabled_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
  ).run("u-1", "enc:v1:abc", null, 1, 42, 1767225600000, 1767229200000);
  db.prepare(
    "INSERT INTO auth_email_outbox (user_id, purpose, status, created_at) VALUES (?, ?, ?, ?)",
  ).run("u-1", "email_verification", "pending_provider", 1767225600000);
  db.prepare(
    "INSERT INTO idempotency_keys (actor_id, key, method, path, request_hash, status, response, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
  ).run("u-1", "k-1", "POST", "/orders", "rh", 201, JSON.stringify({ ok: true }), "2026-01-01T00:00:00.000Z");
  db.close();

  const script = join(ROOT, "scripts", "export-postgres.mjs");
  await execFileAsync(process.execPath, [script, "--db", dbPath, "--out", outPath]);
  const dump = readFileSync(outPath, "utf8");

  // Header: secret warning, prerequisite, RLS context + alternative.
  assert.match(dump, /SECRET: contains credential hashes/);
  assert.match(dump, /001_schema\.sql and 002_wave9_tables\.sql/);
  assert.match(dump, /SET LOCAL app\.merchant_id = '<merchant id>';/);
  // Transaction wrapper with platform RLS context.
  assert.match(dump, /^BEGIN;\nSET LOCAL app\.platform_admin = 'on';/m);
  assert.ok(dump.trimEnd().endsWith("COMMIT;"));
  // FK-safe order in the emitted inserts.
  const insertAt = (table: string) => dump.indexOf(`INSERT INTO ${table} (`);
  assert.ok(insertAt("merchants") > -1 && insertAt("merchants") < insertAt("users"));
  assert.ok(insertAt("users") < insertAt("orders"));
  assert.ok(insertAt("orders") < insertAt("cod_collections"));
  assert.ok(insertAt("users") < insertAt("auth_mfa"));
  // Escaping: Arabic kept, quote doubled, backslash doubled,
  // newline/tab as E'' escapes (never raw control characters).
  // Inside the JSON payload the backslash/newline/tab are already
  // JSON-escaped; E'' escaping doubles each of those backslashes.
  assert.ok(
    dump.includes(String.raw`متجر O''Neil \\\\ فرع\\nسطر\\tثانٍ`),
    dump.slice(0, 2000),
  );
  assert.ok(!dump.includes("فرع\nسطر"), "raw newline inside literal");
  // Payload as jsonb, NULL preserved, numbers bare.
  assert.match(dump, /::jsonb/);
  assert.match(dump, /E'u-1'.*NULL/);
  assert.match(dump, /E'o-1'.* 7, NULL,/);
  // Generated column excluded from the orders insert column list.
  const ordersInsert = dump
    .split("\n")
    .find((line) => line.startsWith("INSERT INTO orders ("))!;
  assert.ok(!ordersInsert.includes("driver_id"), ordersInsert);
  // Identity preservation + sequence fix-up.
  assert.match(dump, /INSERT INTO merchants \(seq, id, payload\) OVERRIDING SYSTEM VALUE/);
  assert.match(dump, /SELECT setval\(pg_get_serial_sequence\('merchants', 'seq'\)/);
  assert.match(dump, /SELECT setval\(pg_get_serial_sequence\('auth_email_outbox', 'id'\)/);
  // Type conversions: epoch-ms, boolean, ISO timestamptz.
  assert.match(dump, /to_timestamp\(1767225600000 \/ 1000\.0\)/);
  assert.match(dump, /E'enc:v1:abc', NULL, true, 42,/);
  assert.match(dump, /E'2026-01-01T00:00:00\.000Z'::timestamptz/);
  assert.match(dump, /::jsonb, E'2026-01-01/);
  // Idempotent rehearsal semantics + verification counts + money.
  assert.match(dump, /ON CONFLICT DO NOTHING;/);
  assert.match(dump, /SELECT E'merchants' AS table_name, count\(\*\) AS actual, 1 AS expected, count\(\*\) = 1 AS ok FROM merchants/);
  assert.match(dump, /UNION ALL/);
  assert.match(dump, /ORDER BY table_name;/);
  assert.match(dump, /cod_collected_minor/);
  assert.match(dump, /invoice_total_minor/);
  // Absent known tables are noted, not silently forgotten.
  assert.match(dump, /Tables absent from source.*zones/);

  // --strict: conflicts abort instead of DO NOTHING.
  const strict = await execFileAsync(process.execPath, [
    script, "--db", dbPath, "--strict",
  ]);
  assert.ok(!strict.stdout.includes("ON CONFLICT DO NOTHING"));
  assert.match(strict.stdout, /Conflict semantics: STRICT/);

  // Unknown table = schema drift: export refuses rather than drop.
  const db2 = new DatabaseSync(dbPath);
  db2.exec("CREATE TABLE mystery_table (id TEXT)");
  db2.close();
  await assert.rejects(
    execFileAsync(process.execPath, [script, "--db", dbPath, "--out", outPath]),
    (err: any) => {
      assert.match(String(err.stderr), /unknown SQLite table.*mystery_table/);
      return true;
    },
  );
});
