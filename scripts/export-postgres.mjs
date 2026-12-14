#!/usr/bin/env node
/**
 * SQLite -> PostgreSQL dump exporter (Wave 9A migration rehearsal).
 *
 *   node scripts/export-postgres.mjs --db ./data/logistics.db [--out dump.sql] [--strict]
 *   npm run export:postgres -- --db ./data/logistics.db --out dump.sql
 *
 * Reads the SQLite file READ-ONLY (node:sqlite, no dependencies)
 * inside one read transaction (consistent snapshot) and emits a
 * PostgreSQL SQL dump for the schema in db/postgres/001_schema.sql
 * + 002_wave9_tables.sql + 003_wave12.sql + 004_wave14.sql. Apply those
 * first, then load the dump.
 *
 * Honest status: rehearsal tooling. The dump format is verified by
 * apps/api/test/wave9-postgres.test.ts (escaping, ordering,
 * conversions, counts), but it has NOT been loaded into a live
 * PostgreSQL in this environment (none available). First load must
 * be a scratch database per db/postgres/README.md.
 *
 * SECRET: the dump contains credential hashes (password, access
 * key, session/token, MFA secret material, API key hashes, webhook
 * secrets inside payloads) exactly as stored. Treat the output
 * file like the database file itself: --out writes mode 0600,
 * never commit it, never paste it into tickets/chat, delete it
 * after the rehearsal/cutover. This tool prints nothing from the
 * database except into the dump itself.
 *
 * Semantics:
 * - Tables in FK-safe order (merchants/plans/users/branches/
 *   drivers before orders and everything referencing them; auth
 *   and idempotency last). Unknown SQLite tables abort the export
 *   (schema drift must be migrated first, never silently dropped);
 *   known tables absent from an older database are skipped with a
 *   header note.
 * - `seq` (and auth_email_outbox.id) identity values are preserved
 *   with OVERRIDING SYSTEM VALUE, then sequences are setval'd past
 *   the loaded maximum, so insertion/audit order survives exactly.
 * - Generated columns (Wave 6-8, derived from payload) are NOT
 *   inserted: PostgreSQL recomputes them from payload.
 * - Type conversions mirror 001/002: payload/response text ->
 *   jsonb literal (validated JSON; payload must be an object),
 *   auth epoch-ms integers -> to_timestamp(ms / 1000.0),
 *   idempotency_keys.created_at ISO text -> timestamptz,
 *   auth_mfa.enabled 0/1 -> boolean.
 * - Strings use E'...' escaping (backslash doubled, quote doubled,
 *   control characters escaped), safe regardless of
 *   standard_conforming_strings. NUL bytes abort: PostgreSQL text
 *   cannot hold them, and silently truncating would corrupt data.
 * - Default conflict semantics are REHEARSAL-idempotent:
 *   ON CONFLICT DO NOTHING, so re-loading the same dump is a
 *   no-op and the verification counts at the end prove the result.
 *   That also means re-loading a CHANGED dump over old rows keeps
 *   the old rows (counts can match while content is stale): for a
 *   real cutover, load into a fresh/empty schema and compare the
 *   verification counts + money totals, or pass --strict to make
 *   any conflict abort the load transaction instead.
 * - The load runs as one transaction under
 *   SET LOCAL app.platform_admin = 'on' (RLS: platform context may
 *   write every table). The per-merchant alternative is documented
 *   in the dump header for partial/tenant-scoped loads.
 */
import { existsSync, writeFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";

/**
 * FK-safe load order for every live table (001 + 002 + 003 + 004). Parents
 * before children: merchants -> users -> branches/drivers ->
 * orders -> order children; invoices before credit notes /
 * checkout / refunds; webhook endpoints before deliveries; auth
 * (FK users) and idempotency last. The drift test asserts this
 * list covers exactly the tables the SQLite DDL defines.
 */
export const TABLE_ORDER = [
  "merchants",
  "plans",
  "users",
  "merchant_branches",
  "drivers",
  "driver_locations",
  "driver_location_pings",
  "zones",
  "orders",
  "order_events",
  "proofs_of_delivery",
  "cod_collections",
  "notifications",
  "whatsapp_daily_usage",
  "whatsapp_deliveries",
  "cod_handovers",
  "order_returns",
  "audit_entries",
  "subscriptions",
  "invoices",
  "credit_notes",
  "checkout_sessions",
  "geofence_arrivals",
  "payment_events",
  "consumer_inbox",
  "order_import_batches",
  "payment_refunds",
  "api_keys",
  "webhook_endpoints",
  "webhook_deliveries",
  "cash_adjustments",
  "debt_collections",
  "debt_write_offs",
  "order_changes",
  "data_requests",
  "pricing_policies",
  "driver_earnings",
  "feature_flags",
  "financial_period_closes",
  "customer_addresses",
  "recurring_templates",
  "driver_shifts",
  "vehicles",
  "inbox_alerts",
  "saved_filters",
  "usage_events",
  "sync_conflicts",
  "auth_credentials",
  "auth_sessions",
  "auth_passwords",
  "auth_tokens",
  "auth_login_lockout",
  "auth_mfa",
  "auth_mfa_recovery",
  "auth_email_outbox",
  "idempotency_keys",
];

/** Epoch-ms integer columns that are timestamptz in PostgreSQL. */
export const EPOCH_MS_COLUMNS = new Set([
  "auth_credentials.created_at",
  "auth_credentials.expires_at",
  "auth_sessions.expires_at",
  "auth_passwords.updated_at",
  "auth_tokens.expires_at",
  "auth_tokens.used_at",
  "auth_login_lockout.window_started_at",
  "auth_login_lockout.locked_until",
  "auth_mfa.created_at",
  "auth_mfa.enabled_at",
  "auth_mfa_recovery.used_at",
  "auth_email_outbox.created_at",
]);

/** ISO-text columns that are timestamptz in PostgreSQL. */
export const ISO_TIMESTAMPTZ_COLUMNS = new Set([
  "idempotency_keys.created_at",
  "whatsapp_daily_usage.cap_alerted_at",
  "whatsapp_deliveries.created_at",
  "whatsapp_deliveries.updated_at",
]);

/** 0/1 integer columns that are boolean in PostgreSQL. */
export const BOOLEAN_COLUMNS = new Set(["auth_mfa.enabled"]);

/**
 * Generated-from-payload columns (Wave 6-8). PostgreSQL recomputes
 * them; inserting into a GENERATED ALWAYS column is an error, so
 * the exporter always excludes these even if a source database
 * somehow stores them as regular columns.
 */
export const GENERATED_COLUMNS = new Set([
  "orders.driver_id",
  "orders.created_at",
  "orders.sla_due_at",
  "orders.zone_id",
  "order_events.to_status",
  "order_events.event_at",
  "order_events.actor_id",
  "notifications.order_id",
  "notifications.next_attempt_at",
  "notifications.due_at",
  "notifications.created_at",
  "webhook_deliveries.next_attempt_at",
  "webhook_deliveries.due_at",
  "webhook_deliveries.created_at",
  "cod_handovers.handover_at",
  "cod_handovers.ack_status",
  "cod_handovers.source_key",
  "cod_collections.collection_at",
  "cod_collections.source_key",
  "audit_entries.actor_id",
  "audit_entries.action",
  "audit_entries.order_id",
  "audit_entries.driver_id",
  "audit_entries.audit_at",
  "invoices.created_at",
  "invoices.due_at",
  "order_returns.driver_id",
  "order_returns.created_at",
  "order_returns.received_back_at",
  "checkout_sessions.session_status",
  "checkout_sessions.expires_at",
  "payment_events.merchant_id",
  "payment_events.received_at",
  "cash_adjustments.adjustment_at",
  "cash_adjustments.source_key",
  "debt_collections.debt_at",
  "debt_collections.collected_by",
  "debt_collections.driver_id",
  "debt_collections.source_key",
  "debt_write_offs.writeoff_at",
  "debt_write_offs.source_key",
  "driver_earnings.earning_at",
  "driver_earnings.source_key",
]);

/** Identity columns whose values are preserved on load. */
const IDENTITY_COLUMNS = new Map([
  ["auth_email_outbox", "id"],
]);

function identityColumn(table, columns) {
  if (IDENTITY_COLUMNS.has(table)) return IDENTITY_COLUMNS.get(table);
  return columns.includes("seq") ? "seq" : null;
}

/** E'...' string literal: unambiguous under any PG setting. */
export function pgStringLiteral(value) {
  let out = "E'";
  for (const ch of value) {
    const code = ch.codePointAt(0);
    if (ch === "'") out += "''";
    else if (ch === "\\") out += "\\\\";
    else if (ch === "\n") out += "\\n";
    else if (ch === "\r") out += "\\r";
    else if (ch === "\t") out += "\\t";
    else if (code === 0) {
      throw new Error(
        "value contains a NUL byte; PostgreSQL text cannot store it " +
          "(refusing to truncate silently)",
      );
    } else if (code < 0x20 || code === 0x7f) {
      out += "\\u" + code.toString(16).padStart(4, "0");
    } else out += ch;
  }
  return out + "'";
}

/** One SQLite value -> PostgreSQL literal, with type conversion. */
export function pgLiteral(table, column, value) {
  if (value === null || value === undefined) return "NULL";
  const key = table + "." + column;
  if (EPOCH_MS_COLUMNS.has(key)) {
    const ms = typeof value === "bigint" ? Number(value) : value;
    if (typeof ms !== "number" || !Number.isFinite(ms)) {
      throw new Error(key + ": expected epoch-ms integer, got " + typeof value);
    }
    return "to_timestamp(" + ms + " / 1000.0)";
  }
  if (BOOLEAN_COLUMNS.has(key)) {
    if (value === 1 || value === 1n || value === true) return "true";
    if (value === 0 || value === 0n || value === false) return "false";
    throw new Error(key + ": expected 0/1, got " + String(value));
  }
  if (typeof value === "bigint") return value.toString();
  if (typeof value === "number") {
    if (!Number.isFinite(value)) {
      throw new Error(key + ": non-finite number cannot be exported");
    }
    return String(value);
  }
  if (value instanceof Uint8Array) {
    // No BLOB columns exist today; export faithfully as bytea
    // rather than guessing an encoding.
    return "'\\x" + Buffer.from(value).toString("hex") + "'::bytea";
  }
  const text = String(value);
  if (column === "payload" || key === "idempotency_keys.response") {
    let parsed;
    try {
      parsed = JSON.parse(text);
    } catch {
      throw new Error(key + ": stored JSON does not parse; fix the source row first");
    }
    if (column === "payload" && (parsed === null || typeof parsed !== "object" || Array.isArray(parsed))) {
      throw new Error(key + ": payload is not a JSON object; the PG CHECK would reject it");
    }
    return pgStringLiteral(text) + "::jsonb";
  }
  if (ISO_TIMESTAMPTZ_COLUMNS.has(key)) {
    return pgStringLiteral(text) + "::timestamptz";
  }
  return pgStringLiteral(text);
}

function assertSafeIdent(name) {
  // Table/column names come from the static TABLE_ORDER allowlist
  // and PRAGMA output; validate before interpolating into SQL.
  if (!/^[a-z_][a-z0-9_]*$/.test(name)) {
    throw new Error("unsafe SQL identifier: " + name);
  }
  return name;
}

/**
 * Export an open (read-only) SQLite database to a PG dump string.
 * Returns { sql, counts } where counts maps table -> source rows.
 */
export function exportPostgres(db, { strict = false, sourceLabel = "sqlite" } = {}) {
  const present = new Set(
    db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'")
      .all()
      .map((row) => row.name),
  );
  const unknown = [...present].filter((t) => !TABLE_ORDER.includes(t));
  if (unknown.length > 0) {
    throw new Error(
      "unknown SQLite table(s) not in the PostgreSQL schema: " +
        unknown.sort().join(", ") +
        " — add a numbered migration in db/postgres/ and extend " +
        "TABLE_ORDER first; refusing to silently drop data",
    );
  }
  const missing = TABLE_ORDER.filter((t) => !present.has(t));
  const counts = {};
  const lines = [
    "-- PostgreSQL data dump exported from SQLite by scripts/export-postgres.mjs",
    "-- Source: " + sourceLabel + " (read-only snapshot)",
    "-- SECRET: contains credential hashes and webhook secrets as stored.",
    "-- Treat like the database file: do not commit, paste, or share;",
    "-- delete after the rehearsal/cutover.",
    "-- Prerequisite: db/postgres/001_schema.sql and 002_wave9_tables.sql",
    "-- and 003_wave12.sql and 004_wave14.sql applied",
    "-- (schema_migrations versions 1, 2, 3, 4).",
    "-- RLS load context: this dump sets app.platform_admin='on' for its",
    "-- transaction (platform context may write every table). Per-merchant",
    "-- alternative for a tenant-scoped partial load: replace that line with",
    "--   SET LOCAL app.merchant_id = '<merchant id>';",
    "-- and load only that merchant's rows (merchants/users/auth rows then",
    "-- need platform/system context; feature_flags/plans need platform).",
    strict
      ? "-- Conflict semantics: STRICT (any conflict aborts the load)."
      : "-- Conflict semantics: ON CONFLICT DO NOTHING (idempotent rehearsal",
    ...(strict
      ? []
      : [
          "-- re-load; for cutover load into a fresh schema or use --strict,",
          "-- then compare the verification counts below).",
        ]),
    ...(missing.length > 0
      ? ["-- Tables absent from source (older database), skipped: " + missing.join(", ")]
      : []),
    "",
    "BEGIN;",
    "SET LOCAL app.platform_admin = 'on';",
    "",
  ];

  for (const table of TABLE_ORDER) {
    if (!present.has(table)) continue;
    assertSafeIdent(table);
    // table_xinfo (unlike table_info) lists generated columns;
    // hidden flag 2/3 marks VIRTUAL/STORED generated columns.
    const xinfoSql = "PRAGMA table_xinfo(" + table + ")";
    const xinfo = db.prepare(xinfoSql).all();
    const columns = xinfo
      .filter((c) => Number(c.hidden) === 0)
      .map((c) => assertSafeIdent(c.name))
      .filter((c) => !GENERATED_COLUMNS.has(table + "." + c));
    const orderBy = columns.includes("seq")
      ? " ORDER BY seq"
      : table === "auth_email_outbox"
        ? " ORDER BY id"
        : "";
    const selectSql =
      "SELECT " + columns.join(", ") + " FROM " + table + orderBy;
    const rows = db.prepare(selectSql).all();
    counts[table] = rows.length;
    lines.push("-- " + table + ": " + rows.length + " row(s)");
    const identity = identityColumn(table, columns);
    for (const row of rows) {
      const values = columns.map((c) => pgLiteral(table, c, row[c]));
      lines.push(
        "INSERT INTO " +
          table +
          " (" +
          columns.join(", ") +
          ")" +
          (identity ? " OVERRIDING SYSTEM VALUE" : "") +
          " VALUES (" +
          values.join(", ") +
          ")" +
          (strict ? "" : " ON CONFLICT DO NOTHING") +
          ";",
      );
    }
    if (identity) {
      // Advance the identity sequence past the preserved values so
      // the next application insert cannot collide. Empty table:
      // setval(..., 1, false) leaves the next value at 1.
      lines.push(
        "SELECT setval(pg_get_serial_sequence('" +
          table +
          "', '" +
          identity +
          "'), COALESCE((SELECT MAX(" +
          identity +
          ") FROM " +
          table +
          "), 1), (SELECT MAX(" +
          identity +
          ") FROM " +
          table +
          ") IS NOT NULL);",
      );
    }
    lines.push("");
  }

  // Verification: actual vs expected row counts, one row per table.
  // Any ok=false after load means rows were skipped/rejected and
  // the cutover must stop (see db/postgres/README.md runbook).
  lines.push("-- Verification: every ok must be true after load.");
  const checks = Object.entries(counts).map(
    ([table, n]) =>
      "SELECT " +
      pgStringLiteral(table) +
      " AS table_name, count(*) AS actual, " +
      n +
      " AS expected, count(*) = " +
      n +
      " AS ok FROM " +
      table,
  );
  if (checks.length > 0) {
    lines.push(checks.join("\nUNION ALL\n") + "\nORDER BY table_name;");
    lines.push("");
    // Money totals cross-check (minor units, from payloads): the
    // operator compares these against the same sums on SQLite
    // before cutover; see README runbook for the SQLite queries.
    if (present.has("cod_collections") && present.has("invoices")) {
      lines.push(
        "-- Money totals (compare with SQLite before cutover):",
        "SELECT 'cod_collected_minor' AS total_name,",
        "  COALESCE(SUM((payload->>'collectedMinor')::bigint), 0) AS total",
        "  FROM cod_collections",
        "UNION ALL",
        "SELECT 'cod_handed_over_minor',",
        "  COALESCE(SUM((payload->>'amountMinor')::bigint), 0)",
        "  FROM cod_handovers",
        "UNION ALL",
        "SELECT 'invoice_total_minor',",
        "  COALESCE(SUM((payload->>'totalMinor')::bigint), 0)",
        "  FROM invoices;",
        "",
      );
    }
  }
  lines.push("COMMIT;", "");
  return { sql: lines.join("\n"), counts };
}

function parseArgs(argv) {
  const args = { db: null, out: null, strict: false };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--db") args.db = argv[++i];
    else if (arg === "--out") args.out = argv[++i];
    else if (arg === "--strict") args.strict = true;
    else if (arg === "--help" || arg === "-h") args.help = true;
    else throw new Error("unknown argument: " + arg);
  }
  return args;
}

const USAGE =
  "Usage: node scripts/export-postgres.mjs --db <sqlite-file> [--out <dump.sql>] [--strict]\n" +
  "Without --out the dump goes to stdout. The dump contains credential\n" +
  "hashes: treat it as a secret (see header of this script).";

function main() {
  let args;
  try {
    args = parseArgs(process.argv.slice(2));
  } catch (err) {
    console.error(String(err.message || err) + "\n" + USAGE);
    process.exit(2);
  }
  if (args.help || !args.db) {
    console.error(USAGE);
    process.exit(args.help ? 0 : 2);
  }
  if (!existsSync(args.db)) {
    console.error("SQLite database file not found: " + args.db);
    process.exit(2);
  }
  const db = new DatabaseSync(args.db, { readOnly: true });
  try {
    db.exec("BEGIN");
    let result;
    try {
      result = exportPostgres(db, {
        strict: args.strict,
        sourceLabel: args.db,
      });
      db.exec("COMMIT");
    } catch (err) {
      try {
        db.exec("ROLLBACK");
      } catch {
        // Read transaction already gone; original error stands.
      }
      throw err;
    }
    if (args.out) {
      writeFileSync(args.out, result.sql, { mode: 0o600 });
      const total = Object.values(result.counts).reduce((a, b) => a + b, 0);
      console.error(
        "Wrote " +
          args.out +
          " (" +
          Object.keys(result.counts).length +
          " tables, " +
          total +
          " rows). SECRET: contains credential hashes — protect and delete after use.",
      );
    } else {
      process.stdout.write(result.sql);
      console.error(
        "SECRET: dump on stdout contains credential hashes — do not share or commit it.",
      );
    }
  } catch (err) {
    console.error("export-postgres: " + String(err.message || err));
    process.exit(1);
  } finally {
    db.close();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main();
}
