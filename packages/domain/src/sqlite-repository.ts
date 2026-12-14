import { DatabaseSync } from "node:sqlite";
import type {
  ApiKey,
  AuditEntry,
  CashAdjustment,
  CheckoutSession,
  DriverEarning,
  FeatureFlag,
  FinancialPeriodClose,
  MerchantPricingPolicy,
  PaymentEventRecord,
  PaymentRefund,
  CodCollection,
  CodHandover,
  CreditNote,
  DataRequest,
  DebtCollection,
  DebtWriteOff,
  Driver,
  DriverLocation,
  Invoice,
  Merchant,
  MerchantBranch,
  Plan,
  Subscription,
  Notification,
  WebhookDelivery,
  WebhookEndpoint,
  NotificationStatus,
  Order,
  OrderChange,
  OrderReturn,
  OrderStatusEvent,
  ProofOfDelivery,
  Role,
  User,
  Zone,
  CustomerAddress,
  RecurringOrderTemplate,
  DriverShift,
  Vehicle,
  InboxAlert,
  SavedFilter,
  SyncConflict,
  UsageEvent,
  ConsumerInboxEntry,
  OrderImportBatch,
  DriverLocationPing,
  GeofenceArrival,
} from "./entities.ts";
import { DomainError } from "./errors.ts";
import {
  effectiveMoneySourceKey,
  type MoneyMovementType,
} from "./entities.ts";
import {
  duplicateSourceKeyError,
  RepositoryTransactionRunner,
  type ReportWindowData,
  type Repository,
} from "./repository.ts";

/**
 * Interim persistent Repository on Node's built-in SQLite
 * (node:sqlite, no external dependencies). It replaces the in-memory
 * repository so state survives restarts, and is itself replaced by
 * PostgreSQL/Prisma later — the Repository interface is the boundary.
 *
 * Each entity is one row: key columns (id, merchant_id, status,
 * tracking_token, ...) are real indexed columns for lookup and tenant
 * scoping; the full entity is stored as a JSON payload. `seq` is an
 * autoincrement insertion order so list results are stable and
 * append-only records (events, collections, audit) keep their order.
 *
 * Schema creation is idempotent (CREATE ... IF NOT EXISTS) and runs
 * on open, so opening an existing database file is the migration.
 */

const SCHEMA = `
CREATE TABLE IF NOT EXISTS merchants (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  id TEXT NOT NULL UNIQUE,
  payload TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS users (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  id TEXT NOT NULL UNIQUE,
  merchant_id TEXT,
  role TEXT NOT NULL,
  email TEXT,
  payload TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_users_merchant ON users (merchant_id);
CREATE INDEX IF NOT EXISTS idx_users_email ON users (email);
CREATE INDEX IF NOT EXISTS idx_users_role ON users (role);
CREATE TABLE IF NOT EXISTS drivers (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  id TEXT NOT NULL UNIQUE,
  merchant_id TEXT NOT NULL,
  user_id TEXT NOT NULL UNIQUE,
  payload TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_drivers_merchant ON drivers (merchant_id);
CREATE TABLE IF NOT EXISTS orders (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  id TEXT NOT NULL UNIQUE,
  merchant_id TEXT NOT NULL,
  status TEXT NOT NULL,
  tracking_token TEXT NOT NULL UNIQUE,
  external_ref TEXT,
  order_number INTEGER,
  branch_id TEXT,
  payload TEXT NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_orders_merchant_external_ref
  ON orders (merchant_id, external_ref) WHERE external_ref IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_orders_merchant ON orders (merchant_id);
CREATE INDEX IF NOT EXISTS idx_orders_merchant_status
  ON orders (merchant_id, status);
CREATE TABLE IF NOT EXISTS order_events (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  id TEXT NOT NULL UNIQUE,
  merchant_id TEXT NOT NULL,
  order_id TEXT NOT NULL,
  payload TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_order_events_order
  ON order_events (merchant_id, order_id);
CREATE TABLE IF NOT EXISTS proofs_of_delivery (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  id TEXT NOT NULL UNIQUE,
  merchant_id TEXT NOT NULL,
  order_id TEXT NOT NULL,
  payload TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_proofs_order
  ON proofs_of_delivery (merchant_id, order_id);
CREATE TABLE IF NOT EXISTS cod_collections (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  id TEXT NOT NULL UNIQUE,
  merchant_id TEXT NOT NULL,
  driver_id TEXT NOT NULL,
  order_id TEXT NOT NULL,
  payload TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_cod_collections_merchant
  ON cod_collections (merchant_id);
CREATE INDEX IF NOT EXISTS idx_cod_collections_driver
  ON cod_collections (merchant_id, driver_id);
CREATE TABLE IF NOT EXISTS notifications (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  id TEXT NOT NULL UNIQUE,
  merchant_id TEXT NOT NULL,
  status TEXT NOT NULL,
  payload TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_notifications_merchant
  ON notifications (merchant_id, status);
CREATE INDEX IF NOT EXISTS idx_notifications_status
  ON notifications (status);
CREATE TABLE IF NOT EXISTS cod_handovers (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  id TEXT NOT NULL UNIQUE,
  merchant_id TEXT NOT NULL,
  driver_id TEXT NOT NULL,
  payload TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_cod_handovers_merchant
  ON cod_handovers (merchant_id);
CREATE INDEX IF NOT EXISTS idx_cod_handovers_driver
  ON cod_handovers (merchant_id, driver_id);
CREATE TABLE IF NOT EXISTS order_returns (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  id TEXT NOT NULL UNIQUE,
  merchant_id TEXT NOT NULL,
  order_id TEXT NOT NULL,
  status TEXT NOT NULL,
  payload TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_order_returns_merchant
  ON order_returns (merchant_id);
CREATE TABLE IF NOT EXISTS audit_entries (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  id TEXT NOT NULL UNIQUE,
  -- Nullable since Phase F: platform-level admin actions (plan
  -- catalogue edits) belong to no merchant.
  merchant_id TEXT,
  payload TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_audit_entries_merchant
  ON audit_entries (merchant_id);
CREATE TABLE IF NOT EXISTS driver_locations (
  driver_id TEXT PRIMARY KEY,
  merchant_id TEXT NOT NULL,
  payload TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_driver_locations_merchant
  ON driver_locations (merchant_id);
CREATE TABLE IF NOT EXISTS plans (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  id TEXT NOT NULL UNIQUE,
  slug TEXT NOT NULL UNIQUE,
  payload TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS subscriptions (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  id TEXT NOT NULL UNIQUE,
  merchant_id TEXT NOT NULL UNIQUE,
  status TEXT NOT NULL,
  payload TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_subscriptions_status
  ON subscriptions (status);
CREATE TABLE IF NOT EXISTS invoices (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  id TEXT NOT NULL UNIQUE,
  merchant_id TEXT NOT NULL,
  status TEXT NOT NULL,
  number TEXT NOT NULL UNIQUE,
  payload TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_invoices_merchant
  ON invoices (merchant_id, status);
CREATE TABLE IF NOT EXISTS api_keys (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  id TEXT NOT NULL UNIQUE,
  merchant_id TEXT NOT NULL,
  key_hash TEXT NOT NULL UNIQUE,
  payload TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_api_keys_merchant
  ON api_keys (merchant_id);
CREATE TABLE IF NOT EXISTS webhook_endpoints (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  id TEXT NOT NULL UNIQUE,
  merchant_id TEXT NOT NULL,
  payload TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_webhook_endpoints_merchant
  ON webhook_endpoints (merchant_id);
CREATE TABLE IF NOT EXISTS webhook_deliveries (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  id TEXT NOT NULL UNIQUE,
  merchant_id TEXT NOT NULL,
  endpoint_id TEXT NOT NULL,
  status TEXT NOT NULL,
  payload TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_webhook_deliveries_merchant
  ON webhook_deliveries (merchant_id);
CREATE INDEX IF NOT EXISTS idx_webhook_deliveries_status
  ON webhook_deliveries (status);
CREATE TABLE IF NOT EXISTS cash_adjustments (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  id TEXT NOT NULL UNIQUE,
  merchant_id TEXT NOT NULL,
  driver_id TEXT NOT NULL,
  payload TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_cash_adjustments_merchant
  ON cash_adjustments (merchant_id);
CREATE INDEX IF NOT EXISTS idx_cash_adjustments_driver
  ON cash_adjustments (merchant_id, driver_id);
CREATE TABLE IF NOT EXISTS debt_collections (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  id TEXT NOT NULL UNIQUE,
  merchant_id TEXT NOT NULL,
  order_id TEXT NOT NULL,
  payload TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_debt_collections_merchant
  ON debt_collections (merchant_id);
CREATE TABLE IF NOT EXISTS debt_write_offs (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  id TEXT NOT NULL UNIQUE,
  merchant_id TEXT NOT NULL,
  order_id TEXT NOT NULL,
  payload TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_debt_write_offs_merchant
  ON debt_write_offs (merchant_id);
CREATE TABLE IF NOT EXISTS order_changes (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  id TEXT NOT NULL UNIQUE,
  merchant_id TEXT NOT NULL,
  order_id TEXT NOT NULL,
  payload TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_order_changes_order
  ON order_changes (merchant_id, order_id);
CREATE TABLE IF NOT EXISTS zones (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  id TEXT NOT NULL UNIQUE,
  merchant_id TEXT NOT NULL,
  payload TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_zones_merchant ON zones (merchant_id);
CREATE TABLE IF NOT EXISTS credit_notes (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  id TEXT NOT NULL UNIQUE,
  merchant_id TEXT NOT NULL,
  invoice_id TEXT NOT NULL,
  number TEXT NOT NULL UNIQUE,
  payload TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_credit_notes_merchant
  ON credit_notes (merchant_id);
CREATE TABLE IF NOT EXISTS data_requests (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  id TEXT NOT NULL UNIQUE,
  merchant_id TEXT NOT NULL,
  status TEXT NOT NULL,
  payload TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_data_requests_merchant
  ON data_requests (merchant_id, status);

-- Wave 3 tables (G-31/G-33, S-052/S-095). Same payload pattern;
-- uniqueness that money safety depends on is a real constraint:
-- one pricing policy per merchant, one checkout session per
-- (merchant, idempotency key), one payment event per
-- (provider, provider event id), one flag per key.
CREATE TABLE IF NOT EXISTS pricing_policies (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  id TEXT NOT NULL UNIQUE,
  merchant_id TEXT NOT NULL UNIQUE,
  payload TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS driver_earnings (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  id TEXT NOT NULL UNIQUE,
  merchant_id TEXT NOT NULL,
  driver_id TEXT NOT NULL,
  order_id TEXT NOT NULL,
  payload TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_driver_earnings_merchant_driver
  ON driver_earnings (merchant_id, driver_id);
CREATE TABLE IF NOT EXISTS checkout_sessions (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  id TEXT NOT NULL UNIQUE,
  merchant_id TEXT NOT NULL,
  invoice_id TEXT NOT NULL,
  idempotency_key TEXT,
  payload TEXT NOT NULL,
  UNIQUE (merchant_id, idempotency_key)
);
CREATE TABLE IF NOT EXISTS payment_events (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  id TEXT NOT NULL UNIQUE,
  provider TEXT NOT NULL,
  provider_event_id TEXT NOT NULL,
  payload TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS payment_refunds (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  id TEXT NOT NULL UNIQUE,
  merchant_id TEXT NOT NULL,
  invoice_id TEXT NOT NULL,
  status TEXT NOT NULL,
  payload TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS feature_flags (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  id TEXT NOT NULL UNIQUE,
  key TEXT NOT NULL UNIQUE,
  payload TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS financial_period_closes (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  id TEXT NOT NULL UNIQUE,
  merchant_id TEXT NOT NULL,
  status TEXT NOT NULL,
  payload TEXT NOT NULL
);
-- Wave 4: merchant branches (same payload pattern).
CREATE TABLE IF NOT EXISTS merchant_branches (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  id TEXT NOT NULL UNIQUE,
  merchant_id TEXT NOT NULL,
  payload TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_merchant_branches_merchant
  ON merchant_branches (merchant_id);
-- Wave 5: customer_addresses (same payload pattern).
CREATE TABLE IF NOT EXISTS customer_addresses (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  id TEXT NOT NULL UNIQUE,
  merchant_id TEXT NOT NULL,
  payload TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_customer_addresses_merchant ON customer_addresses (merchant_id);
-- Wave 5: recurring_templates (same payload pattern).
CREATE TABLE IF NOT EXISTS recurring_templates (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  id TEXT NOT NULL UNIQUE,
  merchant_id TEXT NOT NULL,
  payload TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_recurring_templates_merchant ON recurring_templates (merchant_id);
-- Wave 5: driver_shifts (same payload pattern).
CREATE TABLE IF NOT EXISTS driver_shifts (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  id TEXT NOT NULL UNIQUE,
  merchant_id TEXT NOT NULL,
  payload TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_driver_shifts_merchant ON driver_shifts (merchant_id);
-- Wave 5: vehicles (same payload pattern).
CREATE TABLE IF NOT EXISTS vehicles (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  id TEXT NOT NULL UNIQUE,
  merchant_id TEXT NOT NULL,
  payload TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_vehicles_merchant ON vehicles (merchant_id);
-- Wave 5: inbox_alerts (same payload pattern).
CREATE TABLE IF NOT EXISTS inbox_alerts (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  id TEXT NOT NULL UNIQUE,
  merchant_id TEXT NOT NULL,
  payload TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_inbox_alerts_merchant ON inbox_alerts (merchant_id);
-- Wave 5: saved_filters (same payload pattern).
CREATE TABLE IF NOT EXISTS saved_filters (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  id TEXT NOT NULL UNIQUE,
  merchant_id TEXT NOT NULL,
  payload TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_saved_filters_merchant ON saved_filters (merchant_id);
-- Wave 12: mapped-import batches, unique per merchant on key+hash.
CREATE TABLE IF NOT EXISTS order_import_batches (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  id TEXT NOT NULL UNIQUE,
  merchant_id TEXT NOT NULL,
  batch_key TEXT NOT NULL,
  content_hash TEXT NOT NULL,
  payload TEXT NOT NULL,
  UNIQUE (merchant_id, batch_key),
  UNIQUE (merchant_id, content_hash)
);
CREATE TABLE IF NOT EXISTS usage_events (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  id TEXT NOT NULL UNIQUE,
  merchant_id TEXT NOT NULL,
  source_key TEXT NOT NULL,
  payload TEXT NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_usage_events_merchant_source
  ON usage_events (merchant_id, source_key);
CREATE INDEX IF NOT EXISTS idx_usage_events_merchant_seq
  ON usage_events (merchant_id, seq);
CREATE TABLE IF NOT EXISTS sync_conflicts (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  id TEXT NOT NULL UNIQUE,
  merchant_id TEXT NOT NULL,
  payload TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_sync_conflicts_merchant_seq
  ON sync_conflicts (merchant_id, seq);
-- Wave 9 (patterns 13/3 + inbox): same payload pattern; uniqueness
-- that the invariants depend on is a real constraint: one geofence
-- arrival per (merchant, order), one canonical consumer-inbox entry
-- per (provider, event id) with duplicate redeliveries exempt.
CREATE TABLE IF NOT EXISTS geofence_arrivals (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  id TEXT NOT NULL UNIQUE,
  merchant_id TEXT NOT NULL,
  order_id TEXT NOT NULL,
  driver_id TEXT NOT NULL,
  payload TEXT NOT NULL,
  UNIQUE (merchant_id, order_id)
);
CREATE TABLE IF NOT EXISTS driver_location_pings (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  id TEXT NOT NULL UNIQUE,
  merchant_id TEXT NOT NULL,
  driver_id TEXT NOT NULL,
  payload TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_driver_location_pings_merchant_driver_seq
  ON driver_location_pings (merchant_id, driver_id, seq);
CREATE TABLE IF NOT EXISTS consumer_inbox (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  id TEXT NOT NULL UNIQUE,
  merchant_id TEXT,
  provider TEXT NOT NULL,
  event_id TEXT NOT NULL,
  status TEXT NOT NULL,
  payload TEXT NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_consumer_inbox_canonical
  ON consumer_inbox (COALESCE(merchant_id, ''), provider, event_id)
  WHERE status != 'duplicate';
CREATE INDEX IF NOT EXISTS idx_consumer_inbox_merchant_seq
  ON consumer_inbox (merchant_id, seq);
`;


/**
 * Wave 6 (performance): generated columns + composite indexes for
 * the hot filters that previously lived only inside the JSON
 * payload (order driver/date, outbox due time, audit actor/action,
 * handover ack state, ...). Generated VIRTUAL columns are derived
 * from the payload by SQLite itself, so the payload stays canonical,
 * existing databases migrate in place on open with no backfill, and
 * every insert/update maintains them automatically. Composite
 * indexes end in `seq` so `WHERE merchant_id = ? ... ORDER BY seq`
 * is served in index order with no separate sort and no full scan.
 */
const GENERATED_COLUMNS: Array<[string, string, string]> = [
  // [table, column, expression over payload]
  ["orders", "driver_id", "json_extract(payload, '$.driverId')"],
  ["orders", "created_at", "json_extract(payload, '$.createdAt')"],
  ["orders", "sla_due_at", "json_extract(payload, '$.slaDueAt')"],
  ["orders", "zone_id", "json_extract(payload, '$.zoneId')"],
  ["order_events", "to_status", "json_extract(payload, '$.toStatus')"],
  ["order_events", "event_at", "json_extract(payload, '$.at')"],
  ["order_events", "actor_id", "json_extract(payload, '$.actorId')"],
  ["notifications", "order_id", "json_extract(payload, '$.orderId')"],
  ["notifications", "next_attempt_at", "json_extract(payload, '$.nextAttemptAt')"],
  // due_at coalesces "no backoff" to the epoch so the due filter is
  // a single index range instead of `IS NULL OR <= ?` (which can
  // only scan the whole pending set).
  ["notifications", "due_at", "COALESCE(json_extract(payload, '$.nextAttemptAt'), '1970-01-01T00:00:00.000Z')"],
  ["notifications", "created_at", "json_extract(payload, '$.createdAt')"],
  ["webhook_deliveries", "next_attempt_at", "json_extract(payload, '$.nextAttemptAt')"],
  ["webhook_deliveries", "due_at", "COALESCE(json_extract(payload, '$.nextAttemptAt'), '1970-01-01T00:00:00.000Z')"],
  ["webhook_deliveries", "created_at", "json_extract(payload, '$.createdAt')"],
  ["cod_handovers", "handover_at", "json_extract(payload, '$.at')"],
  ["cod_handovers", "ack_status", "COALESCE(json_extract(payload, '$.ackStatus'), 'pending')"],
  ["cod_collections", "collection_at", "json_extract(payload, '$.at')"],
  ["audit_entries", "actor_id", "json_extract(payload, '$.actorId')"],
  ["audit_entries", "action", "json_extract(payload, '$.action')"],
  ["audit_entries", "order_id", "json_extract(payload, '$.orderId')"],
  ["audit_entries", "driver_id", "json_extract(payload, '$.driverId')"],
  ["audit_entries", "audit_at", "json_extract(payload, '$.at')"],
  ["invoices", "created_at", "json_extract(payload, '$.createdAt')"],
  ["invoices", "due_at", "json_extract(payload, '$.dueAt')"],
  ["order_returns", "driver_id", "json_extract(payload, '$.driverId')"],
  ["order_returns", "created_at", "json_extract(payload, '$.createdAt')"],
  ["driver_earnings", "earning_at", "json_extract(payload, '$.at')"],
  ["checkout_sessions", "session_status", "json_extract(payload, '$.status')"],
  ["checkout_sessions", "expires_at", "json_extract(payload, '$.expiresAt')"],
  ["payment_events", "merchant_id", "json_extract(payload, '$.merchantId')"],
  ["payment_events", "received_at", "json_extract(payload, '$.receivedAt')"],
  // Wave 7 report window: money timestamps + debt attribution.
  ["cash_adjustments", "adjustment_at", "json_extract(payload, '$.at')"],
  ["debt_collections", "debt_at", "json_extract(payload, '$.at')"],
  ["debt_collections", "collected_by", "json_extract(payload, '$.collectedBy')"],
  ["debt_collections", "driver_id", "json_extract(payload, '$.driverId')"],
  ["debt_write_offs", "writeoff_at", "json_extract(payload, '$.at')"],
  ["order_returns", "received_back_at", "json_extract(payload, '$.receivedBackAt')"],
  // Wave 8 (patterns 11/9): money source key; legacy payloads
  // without one derive `<type>:<id>`, so uniqueness covers them too.
  ["cod_collections", "source_key", "COALESCE(json_extract(payload, '$.sourceKey'), 'cod_collection:' || id)"],
  ["cod_handovers", "source_key", "COALESCE(json_extract(payload, '$.sourceKey'), 'cod_handover:' || id)"],
  ["cash_adjustments", "source_key", "COALESCE(json_extract(payload, '$.sourceKey'), 'cash_adjustment:' || id)"],
  ["debt_collections", "source_key", "COALESCE(json_extract(payload, '$.sourceKey'), 'debt_collection:' || id)"],
  ["debt_write_offs", "source_key", "COALESCE(json_extract(payload, '$.sourceKey'), 'debt_write_off:' || id)"],
  ["driver_earnings", "source_key", "COALESCE(json_extract(payload, '$.sourceKey'), 'driver_earning:' || id)"],
];

const WAVE6_INDEXES = `
CREATE INDEX IF NOT EXISTS idx_orders_merchant_seq ON orders (merchant_id, seq);
CREATE INDEX IF NOT EXISTS idx_orders_merchant_status_seq ON orders (merchant_id, status, seq);
CREATE INDEX IF NOT EXISTS idx_orders_merchant_driver_seq ON orders (merchant_id, driver_id, seq);
CREATE INDEX IF NOT EXISTS idx_orders_merchant_driver_status_seq ON orders (merchant_id, driver_id, status, seq);
CREATE INDEX IF NOT EXISTS idx_orders_merchant_created_seq ON orders (merchant_id, created_at, seq);
CREATE INDEX IF NOT EXISTS idx_orders_merchant_status_created ON orders (merchant_id, status, created_at, seq);
CREATE INDEX IF NOT EXISTS idx_orders_status_sla ON orders (status, sla_due_at, seq);
CREATE INDEX IF NOT EXISTS idx_order_events_merchant_seq ON order_events (merchant_id, seq);
CREATE INDEX IF NOT EXISTS idx_order_events_order_seq ON order_events (merchant_id, order_id, seq);
CREATE INDEX IF NOT EXISTS idx_order_events_merchant_status_at ON order_events (merchant_id, to_status, event_at, seq);
CREATE INDEX IF NOT EXISTS idx_notifications_merchant_status_seq ON notifications (merchant_id, status, seq);
CREATE INDEX IF NOT EXISTS idx_notifications_pending_due ON notifications (status, due_at, seq);
CREATE INDEX IF NOT EXISTS idx_notifications_merchant_order_seq ON notifications (merchant_id, order_id, seq);
CREATE INDEX IF NOT EXISTS idx_webhook_deliveries_pending_due ON webhook_deliveries (status, due_at, seq);
CREATE INDEX IF NOT EXISTS idx_webhook_deliveries_merchant_seq ON webhook_deliveries (merchant_id, seq);
CREATE INDEX IF NOT EXISTS idx_webhook_deliveries_endpoint_status ON webhook_deliveries (endpoint_id, status, seq);
CREATE INDEX IF NOT EXISTS idx_cod_handovers_merchant_seq ON cod_handovers (merchant_id, seq);
CREATE INDEX IF NOT EXISTS idx_cod_handovers_driver_seq ON cod_handovers (merchant_id, driver_id, seq);
CREATE INDEX IF NOT EXISTS idx_cod_handovers_merchant_ack_seq ON cod_handovers (merchant_id, ack_status, seq);
CREATE INDEX IF NOT EXISTS idx_cod_collections_merchant_seq ON cod_collections (merchant_id, seq);
CREATE INDEX IF NOT EXISTS idx_cod_collections_driver_seq ON cod_collections (merchant_id, driver_id, seq);
CREATE INDEX IF NOT EXISTS idx_cod_collections_order_seq ON cod_collections (merchant_id, order_id, seq);
CREATE INDEX IF NOT EXISTS idx_audit_merchant_seq ON audit_entries (merchant_id, seq);
CREATE INDEX IF NOT EXISTS idx_audit_merchant_at_seq ON audit_entries (merchant_id, audit_at, seq);
CREATE INDEX IF NOT EXISTS idx_audit_merchant_action_seq ON audit_entries (merchant_id, action, seq);
CREATE INDEX IF NOT EXISTS idx_audit_order_seq ON audit_entries (merchant_id, order_id, seq);
CREATE INDEX IF NOT EXISTS idx_invoices_merchant_seq ON invoices (merchant_id, seq);
CREATE INDEX IF NOT EXISTS idx_invoices_merchant_status_seq ON invoices (merchant_id, status, seq);
CREATE INDEX IF NOT EXISTS idx_invoices_status_due ON invoices (status, due_at, seq);
CREATE INDEX IF NOT EXISTS idx_order_returns_merchant_seq ON order_returns (merchant_id, seq);
CREATE INDEX IF NOT EXISTS idx_order_returns_merchant_status_seq ON order_returns (merchant_id, status, seq);
CREATE INDEX IF NOT EXISTS idx_order_returns_order_seq ON order_returns (merchant_id, order_id, seq);
CREATE INDEX IF NOT EXISTS idx_driver_earnings_merchant_seq ON driver_earnings (merchant_id, seq);
CREATE INDEX IF NOT EXISTS idx_driver_earnings_driver_at ON driver_earnings (merchant_id, driver_id, earning_at, seq);
CREATE INDEX IF NOT EXISTS idx_checkout_sessions_merchant_invoice ON checkout_sessions (merchant_id, invoice_id, seq);
CREATE INDEX IF NOT EXISTS idx_checkout_sessions_status_expiry ON checkout_sessions (session_status, expires_at, seq);
CREATE INDEX IF NOT EXISTS idx_payment_events_merchant_received ON payment_events (merchant_id, received_at, seq);
CREATE INDEX IF NOT EXISTS idx_users_merchant_seq ON users (merchant_id, seq);
CREATE INDEX IF NOT EXISTS idx_drivers_merchant_seq ON drivers (merchant_id, seq);
CREATE INDEX IF NOT EXISTS idx_cod_collections_merchant_at ON cod_collections (merchant_id, collection_at, seq);
CREATE INDEX IF NOT EXISTS idx_cod_handovers_merchant_at ON cod_handovers (merchant_id, handover_at, seq);
CREATE INDEX IF NOT EXISTS idx_cash_adjustments_merchant_at ON cash_adjustments (merchant_id, adjustment_at, seq);
CREATE INDEX IF NOT EXISTS idx_debt_collections_merchant_at ON debt_collections (merchant_id, debt_at, seq);
CREATE INDEX IF NOT EXISTS idx_debt_write_offs_merchant_at ON debt_write_offs (merchant_id, writeoff_at, seq);
CREATE INDEX IF NOT EXISTS idx_order_returns_merchant_created ON order_returns (merchant_id, created_at, seq);
`;

function applyWave6Indexes(db: DatabaseSync): void {
  for (const [table, column, expression] of GENERATED_COLUMNS) {
    // table_xinfo (unlike table_info) also lists generated columns,
    // so re-opening a migrated database is a no-op.
    // security-check: allow sql-interpolation table/column/expression are static GENERATED_COLUMNS constants, never user input
    const columns = db.prepare(`PRAGMA table_xinfo(${table})`).all() as any[];
    if (!columns.some((c) => c.name === column)) {
      // security-check: allow sql-interpolation DDL from static GENERATED_COLUMNS constants, never user input
      db.exec(
        `ALTER TABLE ${table} ADD COLUMN ${column} TEXT ` +
          `GENERATED ALWAYS AS (${expression}) VIRTUAL`,
      );
    }
  }
  db.exec(WAVE6_INDEXES);
}

function payloadOf(entity: unknown): string {
  return JSON.stringify(entity);
}

function parse<T>(row: any): T | null {
  return row ? (JSON.parse(row.payload) as T) : null;
}

function parseAll<T>(rows: any[]): T[] {
  return rows.map((row) => JSON.parse(row.payload) as T);
}

export class SqliteRepository implements Repository {
  db: DatabaseSync;
  ownsDb: boolean;
  private transactions = new RepositoryTransactionRunner();

  /**
   * Accepts a database file path (or ":memory:") or an already-open
   * DatabaseSync, so the API layer can share one database file with
   * the auth store. close() only closes a database this instance
   * opened itself.
   */
  constructor(pathOrDb: string | DatabaseSync = ":memory:") {
    if (typeof pathOrDb === "string") {
      this.db = new DatabaseSync(pathOrDb);
      this.ownsDb = true;
      if (pathOrDb !== ":memory:") {
        this.db.exec("PRAGMA journal_mode = WAL;");
      }
    } else {
      this.db = pathOrDb;
      this.ownsDb = false;
    }
    this.db.exec("PRAGMA busy_timeout = 5000;");
    this.db.exec(SCHEMA);
    // Idempotent migration for pre-Phase-F databases: audit_entries
    // merchant_id was NOT NULL; platform-level admin audit entries
    // need it nullable. Recreate the table preserving rows/order.
    const auditColumns = this.db
      .prepare("PRAGMA table_info(audit_entries)")
      .all() as any[];
    const auditMerchant = auditColumns.find((c) => c.name === "merchant_id");
    if (auditMerchant && Number(auditMerchant.notnull) === 1) {
      this.db.exec(`
        CREATE TABLE audit_entries_new (
          seq INTEGER PRIMARY KEY AUTOINCREMENT,
          id TEXT NOT NULL UNIQUE,
          merchant_id TEXT,
          payload TEXT NOT NULL
        );
        INSERT INTO audit_entries_new (seq, id, merchant_id, payload)
          SELECT seq, id, merchant_id, payload FROM audit_entries;
        DROP TABLE audit_entries;
        ALTER TABLE audit_entries_new RENAME TO audit_entries;
        CREATE INDEX IF NOT EXISTS idx_audit_entries_merchant
          ON audit_entries (merchant_id);
      `);
    }
    // Idempotent migration for databases created before Phase B:
    // users.email is the login lookup column (payload stays canonical).
    const userColumns = this.db
      .prepare("PRAGMA table_info(users)")
      .all() as any[];
    if (!userColumns.some((c) => c.name === "email")) {
      this.db.exec("ALTER TABLE users ADD COLUMN email TEXT");
      this.db.exec(
        "CREATE INDEX IF NOT EXISTS idx_users_email ON users (email)",
      );
      // Backfill from payloads so login works for pre-Phase-B users.
      const rows = this.db
        .prepare("SELECT id, payload FROM users WHERE email IS NULL")
        .all() as any[];
      const update = this.db.prepare(
        "UPDATE users SET email = ? WHERE id = ?",
      );
      for (const row of rows) {
        try {
          update.run(JSON.parse(row.payload).email ?? null, row.id);
        } catch {
          // Corrupt payload: leave email null; payload remains canonical.
        }
      }
    }
    // Idempotent migration for pre-integrations databases:
    // orders.external_ref is the store lookup column (payload stays
    // canonical), unique per merchant when present.
    const orderColumns = this.db
      .prepare("PRAGMA table_info(orders)")
      .all() as any[];
    if (!orderColumns.some((c) => c.name === "external_ref")) {
      this.db.exec("ALTER TABLE orders ADD COLUMN external_ref TEXT");
      const rows = this.db
        .prepare("SELECT id, payload FROM orders WHERE external_ref IS NULL")
        .all() as any[];
      const update = this.db.prepare(
        "UPDATE orders SET external_ref = ? WHERE id = ?",
      );
      for (const row of rows) {
        try {
          update.run(JSON.parse(row.payload).externalRef ?? null, row.id);
        } catch {
          // Corrupt payload: leave null; payload remains canonical.
        }
      }
    }
    this.db.exec(
      `CREATE UNIQUE INDEX IF NOT EXISTS idx_orders_merchant_external_ref
       ON orders (merchant_id, external_ref) WHERE external_ref IS NOT NULL`,
    );
    // Wave 2 (G-28): orders.order_number is the per-merchant human
    // sequence (payload stays canonical); unique per merchant when
    // present so a duplicate assignment fails at the database too.
    if (!orderColumns.some((c) => c.name === "order_number")) {
      this.db.exec("ALTER TABLE orders ADD COLUMN order_number INTEGER");
      const rows = this.db
        .prepare("SELECT id, payload FROM orders WHERE order_number IS NULL")
        .all() as any[];
      const update = this.db.prepare(
        "UPDATE orders SET order_number = ? WHERE id = ?",
      );
      for (const row of rows) {
        try {
          update.run(JSON.parse(row.payload).orderNumber ?? null, row.id);
        } catch {
          // Corrupt payload: leave null; payload remains canonical.
        }
      }
    }
    this.db.exec(
      `CREATE UNIQUE INDEX IF NOT EXISTS idx_orders_merchant_order_number
       ON orders (merchant_id, order_number) WHERE order_number IS NOT NULL`,
    );
    // Wave 4: orders.branch_id is the branch lookup column (payload
    // stays canonical); absent on pre-Wave-4 orders = no branch.
    if (!orderColumns.some((c) => c.name === "branch_id")) {
      this.db.exec("ALTER TABLE orders ADD COLUMN branch_id TEXT");
      const rows = this.db
        .prepare("SELECT id, payload FROM orders WHERE branch_id IS NULL")
        .all() as any[];
      const update = this.db.prepare(
        "UPDATE orders SET branch_id = ? WHERE id = ?",
      );
      for (const row of rows) {
        try {
          update.run(JSON.parse(row.payload).branchId ?? null, row.id);
        } catch {
          // Corrupt payload: leave null; payload remains canonical.
        }
      }
    }
    this.db.exec(
      `CREATE INDEX IF NOT EXISTS idx_orders_merchant_branch
       ON orders (merchant_id, branch_id)`,
    );
    // Wave 12: consumer-inbox / payment-event uniqueness is scoped
    // per merchant. Legacy databases carry a global unique index
    // (consumer_inbox) and a table-level UNIQUE (payment_events);
    // drop/rebuild preserving every row and seq. Unattributed rows
    // (merchant_id NULL) form their own scope via COALESCE.
    const inboxIndex = this.db.prepare(
      "SELECT sql FROM sqlite_master WHERE type='index' AND name='idx_consumer_inbox_canonical'",
    ).get() as any;
    if (inboxIndex?.sql && !String(inboxIndex.sql).includes("COALESCE")) {
      this.db.exec(`
        DROP INDEX idx_consumer_inbox_canonical;
        CREATE UNIQUE INDEX idx_consumer_inbox_canonical
          ON consumer_inbox (COALESCE(merchant_id, ''), provider, event_id)
          WHERE status != 'duplicate';`);
    }
    const paymentTable = this.db.prepare(
      "SELECT sql FROM sqlite_master WHERE type='table' AND name='payment_events'",
    ).get() as any;
    if (paymentTable?.sql && /UNIQUE\s*\(\s*provider\s*,\s*provider_event_id\s*\)/i.test(String(paymentTable.sql))) {
      this.db.exec(`
        CREATE TABLE payment_events_new (
          seq INTEGER PRIMARY KEY AUTOINCREMENT,
          id TEXT NOT NULL UNIQUE,
          provider TEXT NOT NULL,
          provider_event_id TEXT NOT NULL,
          payload TEXT NOT NULL
        );
        INSERT INTO payment_events_new (seq, id, provider, provider_event_id, payload)
          SELECT seq, id, provider, provider_event_id, payload FROM payment_events;
        DROP TABLE payment_events;
        ALTER TABLE payment_events_new RENAME TO payment_events;`);
    }
    // Wave 6: generated columns + hot-path composite indexes.
    applyWave6Indexes(this.db);
    this.db.exec(`
      CREATE UNIQUE INDEX IF NOT EXISTS idx_payment_events_merchant_provider_event
        ON payment_events (COALESCE(merchant_id, ''), provider, provider_event_id);`);
    // Wave 8: per-merchant money source-key uniqueness at the
    // database layer too (cross-table uniqueness is checked in
    // assertSourceKeyFree before insert).
    this.db.exec(`
      CREATE UNIQUE INDEX IF NOT EXISTS idx_cod_collections_merchant_source
        ON cod_collections (merchant_id, source_key);
      CREATE UNIQUE INDEX IF NOT EXISTS idx_cod_handovers_merchant_source
        ON cod_handovers (merchant_id, source_key);
      CREATE UNIQUE INDEX IF NOT EXISTS idx_cash_adjustments_merchant_source
        ON cash_adjustments (merchant_id, source_key);
      CREATE UNIQUE INDEX IF NOT EXISTS idx_debt_collections_merchant_source
        ON debt_collections (merchant_id, source_key);
      CREATE UNIQUE INDEX IF NOT EXISTS idx_debt_write_offs_merchant_source
        ON debt_write_offs (merchant_id, source_key);
      CREATE UNIQUE INDEX IF NOT EXISTS idx_driver_earnings_merchant_source
        ON driver_earnings (merchant_id, source_key);
    `);
  }

  close(): void {
    if (this.ownsDb) {
      this.db.close();
    }
  }

  /**
   * Real database transaction (G-02): BEGIN IMMEDIATE takes the
   * write lock up front so a multi-write flow cannot fail halfway
   * on lock upgrade; nested calls join the outer transaction.
   */
  async transaction<T>(fn: (repo: Repository) => Promise<T>): Promise<T> {
    return this.transactions.run(
      {
        begin: () => {
          this.db.exec("BEGIN IMMEDIATE");
        },
        commit: () => {
          this.db.exec("COMMIT");
        },
        rollback: () => {
          this.db.exec("ROLLBACK");
        },
      },
      () => fn(this),
    );
  }

  async insertMerchant(merchant: Merchant): Promise<void> {
    this.db
      .prepare(
        `INSERT INTO merchants (id, payload) VALUES (?, ?)
         ON CONFLICT(id) DO UPDATE SET payload = excluded.payload`,
      )
      .run(merchant.id, payloadOf(merchant));
  }

  async updateMerchant(merchant: Merchant): Promise<void> {
    await this.insertMerchant(merchant);
  }

  async getMerchant(id: string): Promise<Merchant | null> {
    return parse<Merchant>(
      this.db.prepare("SELECT payload FROM merchants WHERE id = ?").get(id),
    );
  }

  async listMerchants(): Promise<Merchant[]> {
    return parseAll<Merchant>(
      this.db.prepare("SELECT payload FROM merchants ORDER BY seq").all(),
    );
  }

  async insertPlan(plan: Plan): Promise<void> {
    this.upsertPlan(plan);
  }

  async updatePlan(plan: Plan): Promise<void> {
    this.upsertPlan(plan);
  }

  upsertPlan(plan: Plan): void {
    this.db
      .prepare(
        `INSERT INTO plans (id, slug, payload) VALUES (?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           slug = excluded.slug,
           payload = excluded.payload`,
      )
      .run(plan.id, plan.slug, payloadOf(plan));
  }

  async getPlan(id: string): Promise<Plan | null> {
    return parse<Plan>(
      this.db.prepare("SELECT payload FROM plans WHERE id = ?").get(id),
    );
  }

  async listPlans(): Promise<Plan[]> {
    return parseAll<Plan>(
      this.db.prepare("SELECT payload FROM plans ORDER BY seq").all(),
    );
  }

  async insertSubscription(subscription: Subscription): Promise<void> {
    this.upsertSubscription(subscription);
  }

  async updateSubscription(subscription: Subscription): Promise<void> {
    this.upsertSubscription(subscription);
  }

  upsertSubscription(subscription: Subscription): void {
    this.db
      .prepare(
        `INSERT INTO subscriptions (id, merchant_id, status, payload)
         VALUES (?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           merchant_id = excluded.merchant_id,
           status = excluded.status,
           payload = excluded.payload`,
      )
      .run(
        subscription.id,
        subscription.merchantId,
        subscription.status,
        payloadOf(subscription),
      );
  }

  async getSubscriptionByMerchant(
    merchantId: string,
  ): Promise<Subscription | null> {
    return parse<Subscription>(
      this.db
        .prepare("SELECT payload FROM subscriptions WHERE merchant_id = ?")
        .get(merchantId),
    );
  }

  async listSubscriptions(): Promise<Subscription[]> {
    return parseAll<Subscription>(
      this.db.prepare("SELECT payload FROM subscriptions ORDER BY seq").all(),
    );
  }

  async insertInvoice(invoice: Invoice): Promise<void> {
    this.upsertInvoice(invoice);
  }

  async updateInvoice(invoice: Invoice): Promise<void> {
    this.upsertInvoice(invoice);
  }

  upsertInvoice(invoice: Invoice): void {
    this.db
      .prepare(
        `INSERT INTO invoices (id, merchant_id, status, number, payload)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           merchant_id = excluded.merchant_id,
           status = excluded.status,
           number = excluded.number,
           payload = excluded.payload`,
      )
      .run(
        invoice.id,
        invoice.merchantId,
        invoice.status,
        invoice.number,
        payloadOf(invoice),
      );
  }

  async getInvoice(id: string): Promise<Invoice | null> {
    return parse<Invoice>(
      this.db.prepare("SELECT payload FROM invoices WHERE id = ?").get(id),
    );
  }

  async listInvoicesByMerchant(merchantId: string): Promise<Invoice[]> {
    return parseAll<Invoice>(
      this.db
        .prepare(
          "SELECT payload FROM invoices WHERE merchant_id = ? ORDER BY seq",
        )
        .all(merchantId),
    );
  }

  async listInvoices(): Promise<Invoice[]> {
    return parseAll<Invoice>(
      this.db.prepare("SELECT payload FROM invoices ORDER BY seq").all(),
    );
  }

  async insertUser(user: User): Promise<void> {
    this.db
      .prepare(
        `INSERT INTO users (id, merchant_id, role, email, payload)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           merchant_id = excluded.merchant_id,
           role = excluded.role,
           email = excluded.email,
           payload = excluded.payload`,
      )
      .run(user.id, user.merchantId, user.role, user.email, payloadOf(user));
  }

  async getUser(id: string): Promise<User | null> {
    return parse<User>(
      this.db.prepare("SELECT payload FROM users WHERE id = ?").get(id),
    );
  }

  async getUserByEmail(email: string): Promise<User | null> {
    return parse<User>(
      this.db
        .prepare("SELECT payload FROM users WHERE email = ? ORDER BY seq LIMIT 1")
        .get(email.toLowerCase()),
    );
  }

  async updateUser(user: User): Promise<void> {
    await this.insertUser(user);
  }

  async listUsersByMerchant(merchantId: string): Promise<User[]> {
    return parseAll<User>(
      this.db
        .prepare(
          "SELECT payload FROM users WHERE merchant_id = ? ORDER BY seq",
        )
        .all(merchantId),
    );
  }

  async countUsersByRole(role: Role): Promise<number> {
    const row: any = this.db
      .prepare("SELECT COUNT(*) AS n FROM users WHERE role = ?")
      .get(role);
    return Number(row.n);
  }

  async insertDriver(driver: Driver): Promise<void> {
    this.db
      .prepare(
        `INSERT INTO drivers (id, merchant_id, user_id, payload)
         VALUES (?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           merchant_id = excluded.merchant_id,
           user_id = excluded.user_id,
           payload = excluded.payload`,
      )
      .run(driver.id, driver.merchantId, driver.userId, payloadOf(driver));
  }

  async updateDriver(driver: Driver): Promise<void> {
    await this.insertDriver(driver);
  }

  async getDriver(id: string): Promise<Driver | null> {
    return parse<Driver>(
      this.db.prepare("SELECT payload FROM drivers WHERE id = ?").get(id),
    );
  }

  async getDriverByUserId(userId: string): Promise<Driver | null> {
    return parse<Driver>(
      this.db
        .prepare("SELECT payload FROM drivers WHERE user_id = ?")
        .get(userId),
    );
  }

  async listDriversByMerchant(merchantId: string): Promise<Driver[]> {
    return parseAll<Driver>(
      this.db
        .prepare(
          "SELECT payload FROM drivers WHERE merchant_id = ? ORDER BY seq",
        )
        .all(merchantId),
    );
  }

  async insertOrder(order: Order): Promise<void> {
    this.upsertOrder(order);
  }

  async getOrder(id: string): Promise<Order | null> {
    return parse<Order>(
      this.db.prepare("SELECT payload FROM orders WHERE id = ?").get(id),
    );
  }

  async updateOrder(order: Order): Promise<void> {
    this.upsertOrder(order);
  }

  upsertOrder(order: Order): void {
    this.db
      .prepare(
        `INSERT INTO orders
           (id, merchant_id, status, tracking_token, external_ref,
            order_number, branch_id, payload)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           merchant_id = excluded.merchant_id,
           status = excluded.status,
           order_number = excluded.order_number,
           branch_id = excluded.branch_id,
           tracking_token = excluded.tracking_token,
           external_ref = excluded.external_ref,
           payload = excluded.payload`,
      )
      .run(
        order.id,
        order.merchantId,
        order.status,
        order.trackingToken,
        order.externalRef ?? null,
        order.orderNumber ?? null,
        order.branchId ?? null,
        payloadOf(order),
      );
  }

  async listOrdersByMerchant(merchantId: string): Promise<Order[]> {
    return parseAll<Order>(
      this.db
        .prepare(
          "SELECT payload FROM orders WHERE merchant_id = ? ORDER BY seq",
        )
        .all(merchantId),
    );
  }

  // ---- Wave 6 indexed hot-path queries ---------------------------
  // These use the generated columns + composite indexes above so
  // merchant/status/driver/date filtering happens in SQLite
  // instead of loading every merchant order and filtering in JS.
  // Tenant scoping (merchant_id) is part of every query.

  async listOrdersByMerchantStatus(
    merchantId: string,
    status: string,
  ): Promise<Order[]> {
    return parseAll<Order>(
      this.db
        .prepare(
          `SELECT payload FROM orders
           WHERE merchant_id = ? AND status = ? ORDER BY seq`,
        )
        .all(merchantId, status),
    );
  }

  async listOrdersByDriver(
    merchantId: string,
    driverId: string,
    statuses?: string[],
  ): Promise<Order[]> {
    if (!statuses || statuses.length === 0) {
      return parseAll<Order>(
        this.db
          .prepare(
            `SELECT payload FROM orders
             WHERE merchant_id = ? AND driver_id = ? ORDER BY seq`,
          )
          .all(merchantId, driverId),
      );
    }
    const placeholders = statuses.map(() => "?").join(", ");
    return parseAll<Order>(
      // security-check: allow sql-interpolation only the count of ? placeholders is interpolated; values are bound
      this.db.prepare(
        `SELECT payload FROM orders
           WHERE merchant_id = ? AND driver_id = ?
             AND status IN (${placeholders}) ORDER BY seq`,
        )
        .all(merchantId, driverId, ...statuses),
    );
  }

  /** Orders created in [fromIso, toIso), oldest first. */
  async listOrdersByMerchantCreatedBetween(
    merchantId: string,
    fromIso: string,
    toIso: string,
  ): Promise<Order[]> {
    return parseAll<Order>(
      this.db
        .prepare(
          `SELECT payload FROM orders
           WHERE merchant_id = ? AND created_at >= ? AND created_at < ?
           ORDER BY seq`,
        )
        .all(merchantId, fromIso, toIso),
    );
  }


  // ---- Wave 7 indexed report window ------------------------------
  // Daily/weekly reports no longer load the merchant's whole
  // history: orders/events are range scans on the Wave 6
  // generated-column indexes and money is SQL SUM aggregates
  // (per-driver GROUP BY returns one row per driver, not per
  // record). Shape/semantics identical to buildReportWindowData
  // (repository.ts), proven by equivalence tests; query plans are
  // exposed for tests via explainReportWindowQueries.

  private reportWindowQueries(
    merchantId: string,
    startIso: string,
    endIso: string,
    branchId?: string,
  ): { name: string; sql: string; params: unknown[] }[] {
    const branch = branchId !== undefined;
    const orderBranch = branch ? "AND o.branch_id = ?" : "";
    const joinBranch = (alias: string) =>
      branch
        ? `JOIN orders o ON o.id = ${alias}.order_id AND o.branch_id = ?`
        : "";
    const bp = branch ? [branchId] : [];
    const outcomes = "('delivered','failed','returned','cancelled')";
    return [
      {
        name: "orders",
        sql:
          `SELECT o.payload FROM orders o
           WHERE o.merchant_id = ? ${orderBranch}
             AND o.created_at >= ? AND o.created_at < ?
           UNION
           SELECT o.payload FROM orders o
           JOIN order_events e ON e.order_id = o.id
             AND e.merchant_id = o.merchant_id
           WHERE o.merchant_id = ? ${orderBranch}
             AND e.to_status IN ${outcomes}
             AND e.event_at >= ? AND e.event_at < ?`,
        params: [
          merchantId, ...bp, startIso, endIso,
          merchantId, ...bp, startIso, endIso,
        ],
      },
      {
        name: "events",
        sql:
          `SELECT e.payload FROM order_events e
           ${branch ? "JOIN orders o ON o.id = e.order_id AND o.branch_id = ?" : ""}
           WHERE e.merchant_id = ?
             AND e.to_status IN ${outcomes}
             AND e.event_at >= ? AND e.event_at < ?
           UNION
           SELECT e.payload FROM order_events e
           ${branch ? "JOIN orders o ON o.id = e.order_id AND o.branch_id = ?" : ""}
           WHERE e.merchant_id = ? AND e.to_status = 'assigned'
             AND e.event_at < ?
             AND e.order_id IN (
               SELECT order_id FROM order_events
               WHERE merchant_id = ? AND to_status = 'delivered'
                 AND event_at >= ? AND event_at < ?)`,
        params: branch
          ? [branchId, merchantId, startIso, endIso,
             branchId, merchantId, endIso, merchantId, startIso, endIso]
          : [merchantId, startIso, endIso,
             merchantId, endIso, merchantId, startIso, endIso],
      },
      {
        name: "collections",
        sql:
          `SELECT
             COALESCE(SUM(CASE WHEN c.collection_at >= ? THEN
               json_extract(c.payload,'$.collectedMinor') ELSE 0 END),0) AS in_minor,
             COALESCE(SUM(json_extract(c.payload,'$.collectedMinor')),0) AS through_minor,
             COALESCE(SUM(json_extract(c.payload,'$.outstandingMinor')),0) AS outstanding_through
           FROM cod_collections c ${joinBranch("c")}
           WHERE c.merchant_id = ? AND c.collection_at < ?`,
        params: [startIso, ...bp, merchantId, endIso],
      },
      {
        name: "collectionsByDriver",
        sql:
          `SELECT c.driver_id AS driver_id,
             COALESCE(SUM(CASE WHEN c.collection_at >= ? THEN
               json_extract(c.payload,'$.collectedMinor') ELSE 0 END),0) AS in_minor,
             COALESCE(SUM(json_extract(c.payload,'$.collectedMinor')),0) AS through_minor
           FROM cod_collections c ${joinBranch("c")}
           WHERE c.merchant_id = ? AND c.collection_at < ?
           GROUP BY c.driver_id`,
        params: [startIso, ...bp, merchantId, endIso],
      },
      {
        name: "debt",
        sql:
          `SELECT
             COALESCE(SUM(CASE WHEN d.debt_at >= ? THEN
               json_extract(d.payload,'$.amountMinor') ELSE 0 END),0) AS in_minor,
             COALESCE(SUM(json_extract(d.payload,'$.amountMinor')),0) AS through_minor,
             COALESCE(SUM(CASE WHEN d.debt_at >= ? AND d.collected_by = 'driver' THEN
               json_extract(d.payload,'$.amountMinor') ELSE 0 END),0) AS by_driver_in,
             COALESCE(SUM(CASE WHEN d.collected_by = 'driver' THEN
               json_extract(d.payload,'$.amountMinor') ELSE 0 END),0) AS by_driver_through,
             COALESCE(SUM(CASE WHEN d.debt_at >= ? AND d.collected_by = 'manager' THEN
               json_extract(d.payload,'$.amountMinor') ELSE 0 END),0) AS direct_in
           FROM debt_collections d ${joinBranch("d")}
           WHERE d.merchant_id = ? AND d.debt_at < ?`,
        params: [startIso, startIso, startIso, ...bp, merchantId, endIso],
      },
      {
        name: "debtByDriver",
        sql:
          `SELECT d.driver_id AS driver_id,
             COALESCE(SUM(CASE WHEN d.debt_at >= ? THEN
               json_extract(d.payload,'$.amountMinor') ELSE 0 END),0) AS in_minor,
             COALESCE(SUM(json_extract(d.payload,'$.amountMinor')),0) AS through_minor
           FROM debt_collections d ${joinBranch("d")}
           WHERE d.merchant_id = ? AND d.debt_at < ?
             AND d.collected_by = 'driver' AND d.driver_id IS NOT NULL
           GROUP BY d.driver_id`,
        params: [startIso, ...bp, merchantId, endIso],
      },
      {
        name: "writeOffs",
        sql:
          `SELECT
             COALESCE(SUM(CASE WHEN w.writeoff_at >= ? THEN
               json_extract(w.payload,'$.amountMinor') ELSE 0 END),0) AS in_minor,
             COALESCE(SUM(json_extract(w.payload,'$.amountMinor')),0) AS through_minor
           FROM debt_write_offs w ${joinBranch("w")}
           WHERE w.merchant_id = ? AND w.writeoff_at < ?`,
        params: [startIso, ...bp, merchantId, endIso],
      },
      {
        name: "handovers",
        sql:
          `SELECT
             COALESCE(SUM(CASE WHEN h.handover_at >= ? THEN
               json_extract(h.payload,'$.amountMinor') ELSE 0 END),0) AS in_minor,
             COALESCE(SUM(json_extract(h.payload,'$.amountMinor')),0) AS through_minor,
             COALESCE(SUM(CASE WHEN h.ack_status = 'disputed' THEN 1 ELSE 0 END),0) AS disputed_count,
             COALESCE(SUM(CASE WHEN h.ack_status = 'disputed' THEN
               json_extract(h.payload,'$.amountMinor') ELSE 0 END),0) AS disputed_minor
           FROM cod_handovers h
           WHERE h.merchant_id = ? AND h.handover_at < ?`,
        params: [startIso, merchantId, endIso],
      },
      {
        name: "handoversByDriver",
        sql:
          `SELECT h.driver_id AS driver_id,
             COALESCE(SUM(CASE WHEN h.handover_at >= ? THEN
               json_extract(h.payload,'$.amountMinor') ELSE 0 END),0) AS in_minor,
             COALESCE(SUM(json_extract(h.payload,'$.amountMinor')),0) AS through_minor,
             COALESCE(SUM(CASE WHEN h.ack_status = 'disputed' THEN 1 ELSE 0 END),0) AS disputed_count
           FROM cod_handovers h
           WHERE h.merchant_id = ? AND h.handover_at < ?
           GROUP BY h.driver_id`,
        params: [startIso, merchantId, endIso],
      },
      {
        name: "adjustments",
        sql:
          `SELECT
             COALESCE(SUM(CASE WHEN a.adjustment_at >= ? THEN
               json_extract(a.payload,'$.amountMinor') ELSE 0 END),0) AS in_minor,
             COALESCE(SUM(json_extract(a.payload,'$.amountMinor')),0) AS through_minor
           FROM cash_adjustments a
           WHERE a.merchant_id = ? AND a.adjustment_at < ?`,
        params: [startIso, merchantId, endIso],
      },
      {
        name: "adjustmentsByDriver",
        sql:
          `SELECT a.driver_id AS driver_id,
             COALESCE(SUM(CASE WHEN a.adjustment_at >= ? THEN
               json_extract(a.payload,'$.amountMinor') ELSE 0 END),0) AS in_minor,
             COALESCE(SUM(json_extract(a.payload,'$.amountMinor')),0) AS through_minor
           FROM cash_adjustments a
           WHERE a.merchant_id = ? AND a.adjustment_at < ?
           GROUP BY a.driver_id`,
        params: [startIso, merchantId, endIso],
      },
      {
        name: "pendingReturns",
        sql:
          `SELECT COUNT(*) AS pending
           FROM order_returns r ${joinBranch("r")}
           WHERE r.merchant_id = ? AND r.created_at < ?
             AND ((r.received_back_at IS NOT NULL AND r.received_back_at >= ?)
               OR (r.received_back_at IS NULL AND r.status = 'pending'))`,
        params: [...bp, merchantId, endIso, endIso],
      },
    ];
  }

  /** EXPLAIN QUERY PLAN lines per report query (tests/ops). */
  explainReportWindowQueries(
    merchantId: string,
    startIso: string,
    endIso: string,
    branchId?: string,
  ): { name: string; plan: string[] }[] {
    return this.reportWindowQueries(merchantId, startIso, endIso, branchId)
      .map((query) => ({
        name: query.name,
        plan: (
          // security-check: allow sql-interpolation query.sql is built only from static fragments in reportWindowQueries; values are bound
          this.db.prepare(`EXPLAIN QUERY PLAN ${query.sql}`)
            .all(...(query.params as any[])) as any[]
        ).map((row) => String(row.detail)),
      }));
  }

  async getReportWindowData(
    merchantId: string,
    startIso: string,
    endIso: string,
    branchId?: string,
  ): Promise<ReportWindowData> {
    const queries = new Map(
      this.reportWindowQueries(merchantId, startIso, endIso, branchId)
        .map((query) => [query.name, query]),
    );
    const run = (name: string): any[] => {
      const query = queries.get(name)!;
      // security-check: allow sql-interpolation query.sql is built only from static fragments in reportWindowQueries; values are bound
      return this.db
        .prepare(query.sql)
        .all(...(query.params as any[])) as any[];
    };
    const one = (name: string): any => run(name)[0] ?? {};
    const branch = branchId !== undefined;
    const orders = parseAll<Order>(run("orders"));
    const events = parseAll<OrderStatusEvent>(run("events"));
    const collections = one("collections");
    const debt = one("debt");
    const writeOffs = one("writeOffs");
    const handovers = branch
      ? { in_minor: 0, through_minor: 0, disputed_count: 0, disputed_minor: 0 }
      : one("handovers");
    const adjustments = branch
      ? { in_minor: 0, through_minor: 0 }
      : one("adjustments");
    const perDriver = new Map<string, ReportWindowData["perDriver"][number]>();
    const driverRow = (driverId: string) => {
      let row = perDriver.get(driverId);
      if (!row) {
        row = {
          driverId,
          collectedInMinor: 0,
          handedOverInMinor: 0,
          adjustmentsInMinor: 0,
          disputedCount: 0,
          outstandingThroughMinor: 0,
        };
        perDriver.set(driverId, row);
      }
      return row;
    };
    for (const row of run("collectionsByDriver")) {
      const entry = driverRow(row.driver_id);
      entry.collectedInMinor += Number(row.in_minor);
      entry.outstandingThroughMinor += Number(row.through_minor);
    }
    for (const row of run("debtByDriver")) {
      const entry = driverRow(row.driver_id);
      entry.collectedInMinor += Number(row.in_minor);
      entry.outstandingThroughMinor += Number(row.through_minor);
    }
    if (!branch) {
      for (const row of run("handoversByDriver")) {
        const entry = driverRow(row.driver_id);
        entry.handedOverInMinor += Number(row.in_minor);
        entry.disputedCount += Number(row.disputed_count);
        entry.outstandingThroughMinor -= Number(row.through_minor);
      }
      for (const row of run("adjustmentsByDriver")) {
        const entry = driverRow(row.driver_id);
        entry.adjustmentsInMinor += Number(row.in_minor);
        entry.outstandingThroughMinor += Number(row.through_minor);
      }
    }
    return {
      orders,
      events,
      collectionsInMinor: Number(collections.in_minor ?? 0),
      collectionsThroughMinor: Number(collections.through_minor ?? 0),
      collectionsOutstandingThroughMinor: Number(
        collections.outstanding_through ?? 0,
      ),
      debtByDriverInMinor: Number(debt.by_driver_in ?? 0),
      debtByDriverThroughMinor: Number(debt.by_driver_through ?? 0),
      debtInMinor: Number(debt.in_minor ?? 0),
      debtThroughMinor: Number(debt.through_minor ?? 0),
      debtDirectInMinor: Number(debt.direct_in ?? 0),
      writeOffInMinor: Number(writeOffs.in_minor ?? 0),
      writeOffThroughMinor: Number(writeOffs.through_minor ?? 0),
      handoversInMinor: Number(handovers.in_minor ?? 0),
      handoversThroughMinor: Number(handovers.through_minor ?? 0),
      adjustmentsInMinor: Number(adjustments.in_minor ?? 0),
      adjustmentsThroughMinor: Number(adjustments.through_minor ?? 0),
      disputedCount: Number(handovers.disputed_count ?? 0),
      disputedMinor: Number(handovers.disputed_minor ?? 0),
      pendingReturns: Number(one("pendingReturns").pending ?? 0),
      perDriver: [...perDriver.values()].sort((a, b) =>
        a.driverId.localeCompare(b.driverId),
      ),
    };
  }

  async insertOrderEvent(event: OrderStatusEvent): Promise<void> {
    this.db
      .prepare(
        `INSERT INTO order_events (id, merchant_id, order_id, payload)
         VALUES (?, ?, ?, ?)`,
      )
      .run(event.id, event.merchantId, event.orderId, payloadOf(event));
  }

  async listOrderEvents(
    merchantId: string,
    orderId: string,
  ): Promise<OrderStatusEvent[]> {
    return parseAll<OrderStatusEvent>(
      this.db
        .prepare(
          `SELECT payload FROM order_events
           WHERE merchant_id = ? AND order_id = ? ORDER BY seq`,
        )
        .all(merchantId, orderId),
    );
  }

  async getOrderByTrackingToken(token: string): Promise<Order | null> {
    return parse<Order>(
      this.db
        .prepare("SELECT payload FROM orders WHERE tracking_token = ?")
        .get(token),
    );
  }

  async insertProofOfDelivery(proof: ProofOfDelivery): Promise<void> {
    this.db
      .prepare(
        `INSERT INTO proofs_of_delivery (id, merchant_id, order_id, payload)
         VALUES (?, ?, ?, ?)`,
      )
      .run(proof.id, proof.merchantId, proof.orderId, payloadOf(proof));
  }

  async listProofsByOrder(
    merchantId: string,
    orderId: string,
  ): Promise<ProofOfDelivery[]> {
    return parseAll<ProofOfDelivery>(
      this.db
        .prepare(
          `SELECT payload FROM proofs_of_delivery
           WHERE merchant_id = ? AND order_id = ? ORDER BY seq`,
        )
        .all(merchantId, orderId),
    );
  }

  async insertCodCollection(collection: CodCollection): Promise<void> {
    this.assertSourceKeyFree("cod_collection", collection);
    this.db
      .prepare(
        `INSERT INTO cod_collections
           (id, merchant_id, driver_id, order_id, payload)
         VALUES (?, ?, ?, ?, ?)`,
      )
      .run(
        collection.id,
        collection.merchantId,
        collection.driverId,
        collection.orderId,
        payloadOf(collection),
      );
  }

  async listCodCollectionsByMerchant(
    merchantId: string,
  ): Promise<CodCollection[]> {
    return parseAll<CodCollection>(
      this.db
        .prepare(
          `SELECT payload FROM cod_collections
           WHERE merchant_id = ? ORDER BY seq`,
        )
        .all(merchantId),
    );
  }

  async listCodCollectionsByDriver(
    merchantId: string,
    driverId: string,
  ): Promise<CodCollection[]> {
    return parseAll<CodCollection>(
      this.db
        .prepare(
          `SELECT payload FROM cod_collections
           WHERE merchant_id = ? AND driver_id = ? ORDER BY seq`,
        )
        .all(merchantId, driverId),
    );
  }

  async insertNotification(notification: Notification): Promise<void> {
    this.upsertNotification(notification);
  }

  async updateNotification(notification: Notification): Promise<void> {
    this.upsertNotification(notification);
  }

  upsertNotification(notification: Notification): void {
    this.db
      .prepare(
        `INSERT INTO notifications (id, merchant_id, status, payload)
         VALUES (?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           merchant_id = excluded.merchant_id,
           status = excluded.status,
           payload = excluded.payload`,
      )
      .run(
        notification.id,
        notification.merchantId,
        notification.status,
        payloadOf(notification),
      );
  }

  async listNotificationsByMerchant(
    merchantId: string,
    status?: NotificationStatus,
  ): Promise<Notification[]> {
    if (status === undefined) {
      return parseAll<Notification>(
        this.db
          .prepare(
            `SELECT payload FROM notifications
             WHERE merchant_id = ? ORDER BY seq`,
          )
          .all(merchantId),
      );
    }
    return parseAll<Notification>(
      this.db
        .prepare(
          `SELECT payload FROM notifications
           WHERE merchant_id = ? AND status = ? ORDER BY seq`,
        )
        .all(merchantId, status),
    );
  }

  /**
   * Pending notifications, oldest first. When `dueBeforeIso` is
   * given, records still backing off (next_attempt_at in the
   * future) are excluded IN SQL, before LIMIT (Wave 6 chaos fix):
   * previously they consumed limit slots and a head of poison /
   * backing-off messages could starve every due message behind
   * them. ISO-8601 UTC strings compare lexicographically.
   */
  async listPendingNotifications(
    limit: number,
    dueBeforeIso?: string,
  ): Promise<Notification[]> {
    if (dueBeforeIso === undefined) {
      return parseAll<Notification>(
        this.db
          .prepare(
            `SELECT payload FROM notifications
             WHERE status = 'pending' ORDER BY seq LIMIT ?`,
          )
          .all(limit),
      );
    }
    return parseAll<Notification>(
      this.db
        .prepare(
          `SELECT payload FROM notifications
           WHERE status = 'pending' AND due_at <= ?
           ORDER BY seq LIMIT ?`,
        )
        .all(dueBeforeIso, limit),
    );
  }

  async insertCodHandover(handover: CodHandover): Promise<void> {
    this.assertSourceKeyFree("cod_handover", handover);
    this.db
      .prepare(
        `INSERT INTO cod_handovers (id, merchant_id, driver_id, payload)
         VALUES (?, ?, ?, ?)`,
      )
      .run(
        handover.id,
        handover.merchantId,
        handover.driverId,
        payloadOf(handover),
      );
  }

  async listCodHandoversByMerchant(
    merchantId: string,
  ): Promise<CodHandover[]> {
    return parseAll<CodHandover>(
      this.db
        .prepare(
          `SELECT payload FROM cod_handovers
           WHERE merchant_id = ? ORDER BY seq`,
        )
        .all(merchantId),
    );
  }

  async listCodHandoversByDriver(
    merchantId: string,
    driverId: string,
  ): Promise<CodHandover[]> {
    return parseAll<CodHandover>(
      this.db
        .prepare(
          `SELECT payload FROM cod_handovers
           WHERE merchant_id = ? AND driver_id = ? ORDER BY seq`,
        )
        .all(merchantId, driverId),
    );
  }

  async updateCodHandover(handover: CodHandover): Promise<void> {
    this.db
      .prepare(
        `INSERT INTO cod_handovers (id, merchant_id, driver_id, payload)
         VALUES (?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET payload = excluded.payload`,
      )
      .run(
        handover.id,
        handover.merchantId,
        handover.driverId,
        payloadOf(handover),
      );
  }

  async getCodHandover(id: string): Promise<CodHandover | null> {
    return parse<CodHandover>(
      this.db
        .prepare("SELECT payload FROM cod_handovers WHERE id = ?")
        .get(id),
    );
  }

  async insertCashAdjustment(adjustment: CashAdjustment): Promise<void> {
    this.assertSourceKeyFree("cash_adjustment", adjustment);
    this.db
      .prepare(
        `INSERT INTO cash_adjustments (id, merchant_id, driver_id, payload)
         VALUES (?, ?, ?, ?)`,
      )
      .run(
        adjustment.id,
        adjustment.merchantId,
        adjustment.driverId,
        payloadOf(adjustment),
      );
  }

  async listCashAdjustmentsByMerchant(
    merchantId: string,
  ): Promise<CashAdjustment[]> {
    return parseAll<CashAdjustment>(
      this.db
        .prepare(
          `SELECT payload FROM cash_adjustments
           WHERE merchant_id = ? ORDER BY seq`,
        )
        .all(merchantId),
    );
  }

  async listCashAdjustmentsByDriver(
    merchantId: string,
    driverId: string,
  ): Promise<CashAdjustment[]> {
    return parseAll<CashAdjustment>(
      this.db
        .prepare(
          `SELECT payload FROM cash_adjustments
           WHERE merchant_id = ? AND driver_id = ? ORDER BY seq`,
        )
        .all(merchantId, driverId),
    );
  }

  async insertDebtCollection(collection: DebtCollection): Promise<void> {
    this.assertSourceKeyFree("debt_collection", collection);
    this.db
      .prepare(
        `INSERT INTO debt_collections (id, merchant_id, order_id, payload)
         VALUES (?, ?, ?, ?)`,
      )
      .run(
        collection.id,
        collection.merchantId,
        collection.orderId,
        payloadOf(collection),
      );
  }

  async listDebtCollectionsByMerchant(
    merchantId: string,
  ): Promise<DebtCollection[]> {
    return parseAll<DebtCollection>(
      this.db
        .prepare(
          `SELECT payload FROM debt_collections
           WHERE merchant_id = ? ORDER BY seq`,
        )
        .all(merchantId),
    );
  }

  async insertDebtWriteOff(writeOff: DebtWriteOff): Promise<void> {
    this.assertSourceKeyFree("debt_write_off", writeOff);
    this.db
      .prepare(
        `INSERT INTO debt_write_offs (id, merchant_id, order_id, payload)
         VALUES (?, ?, ?, ?)`,
      )
      .run(
        writeOff.id,
        writeOff.merchantId,
        writeOff.orderId,
        payloadOf(writeOff),
      );
  }

  async listDebtWriteOffsByMerchant(
    merchantId: string,
  ): Promise<DebtWriteOff[]> {
    return parseAll<DebtWriteOff>(
      this.db
        .prepare(
          `SELECT payload FROM debt_write_offs
           WHERE merchant_id = ? ORDER BY seq`,
        )
        .all(merchantId),
    );
  }

  async insertOrderChange(change: OrderChange): Promise<void> {
    this.db
      .prepare(
        `INSERT INTO order_changes (id, merchant_id, order_id, payload)
         VALUES (?, ?, ?, ?)`,
      )
      .run(change.id, change.merchantId, change.orderId, payloadOf(change));
  }

  async listOrderChanges(
    merchantId: string,
    orderId: string,
  ): Promise<OrderChange[]> {
    return parseAll<OrderChange>(
      this.db
        .prepare(
          `SELECT payload FROM order_changes
           WHERE merchant_id = ? AND order_id = ? ORDER BY seq`,
        )
        .all(merchantId, orderId),
    );
  }

  async insertOrderReturn(orderReturn: OrderReturn): Promise<void> {
    this.upsertOrderReturn(orderReturn);
  }

  async updateOrderReturn(orderReturn: OrderReturn): Promise<void> {
    this.upsertOrderReturn(orderReturn);
  }

  upsertOrderReturn(orderReturn: OrderReturn): void {
    this.db
      .prepare(
        `INSERT INTO order_returns
           (id, merchant_id, order_id, status, payload)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           merchant_id = excluded.merchant_id,
           order_id = excluded.order_id,
           status = excluded.status,
           payload = excluded.payload`,
      )
      .run(
        orderReturn.id,
        orderReturn.merchantId,
        orderReturn.orderId,
        orderReturn.status,
        payloadOf(orderReturn),
      );
  }

  async getOrderReturn(id: string): Promise<OrderReturn | null> {
    return parse<OrderReturn>(
      this.db
        .prepare("SELECT payload FROM order_returns WHERE id = ?")
        .get(id),
    );
  }

  async listOrderReturnsByMerchant(
    merchantId: string,
  ): Promise<OrderReturn[]> {
    return parseAll<OrderReturn>(
      this.db
        .prepare(
          `SELECT payload FROM order_returns
           WHERE merchant_id = ? ORDER BY seq`,
        )
        .all(merchantId),
    );
  }

  async insertAuditEntry(entry: AuditEntry): Promise<void> {
    this.db
      .prepare(
        `INSERT INTO audit_entries (id, merchant_id, payload)
         VALUES (?, ?, ?)`,
      )
      .run(entry.id, entry.merchantId, payloadOf(entry));
  }

  async listAuditEntriesByMerchant(
    merchantId: string,
  ): Promise<AuditEntry[]> {
    return parseAll<AuditEntry>(
      this.db
        .prepare(
          `SELECT payload FROM audit_entries
           WHERE merchant_id = ? ORDER BY seq`,
        )
        .all(merchantId),
    );
  }

  async listAuditEntries(): Promise<AuditEntry[]> {
    return parseAll<AuditEntry>(
      this.db
        .prepare("SELECT payload FROM audit_entries ORDER BY seq")
        .all(),
    );
  }

  async listOrderEventsByMerchant(
    merchantId: string,
  ): Promise<OrderStatusEvent[]> {
    return parseAll<OrderStatusEvent>(
      this.db
        .prepare(
          `SELECT payload FROM order_events
           WHERE merchant_id = ? ORDER BY seq`,
        )
        .all(merchantId),
    );
  }

  async getLastOrderEventByMerchant(
    merchantId: string,
  ): Promise<OrderStatusEvent | null> {
    return parse<OrderStatusEvent>(
      this.db
        .prepare(
          `SELECT payload FROM order_events
           WHERE merchant_id = ? ORDER BY seq DESC LIMIT 1`,
        )
        .get(merchantId),
    );
  }

  async upsertDriverLocation(location: DriverLocation): Promise<void> {
    this.db
      .prepare(
        `INSERT INTO driver_locations (driver_id, merchant_id, payload)
         VALUES (?, ?, ?)
         ON CONFLICT(driver_id) DO UPDATE SET
           merchant_id = excluded.merchant_id,
           payload = excluded.payload`,
      )
      .run(location.driverId, location.merchantId, payloadOf(location));
  }

  async getDriverLocation(driverId: string): Promise<DriverLocation | null> {
    return parse<DriverLocation>(
      this.db
        .prepare("SELECT payload FROM driver_locations WHERE driver_id = ?")
        .get(driverId),
    );
  }

  async deleteDriverLocation(driverId: string): Promise<void> {
    this.db
      .prepare("DELETE FROM driver_locations WHERE driver_id = ?")
      .run(driverId);
  }

  async getOrderByExternalRef(
    merchantId: string,
    externalRef: string,
  ): Promise<Order | null> {
    return parse<Order>(
      this.db
        .prepare(
          `SELECT payload FROM orders
           WHERE merchant_id = ? AND external_ref = ?`,
        )
        .get(merchantId, externalRef),
    );
  }

  async insertApiKey(apiKey: ApiKey): Promise<void> {
    this.upsertApiKey(apiKey);
  }

  async updateApiKey(apiKey: ApiKey): Promise<void> {
    this.upsertApiKey(apiKey);
  }

  upsertApiKey(apiKey: ApiKey): void {
    this.db
      .prepare(
        `INSERT INTO api_keys (id, merchant_id, key_hash, payload)
         VALUES (?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           merchant_id = excluded.merchant_id,
           key_hash = excluded.key_hash,
           payload = excluded.payload`,
      )
      .run(apiKey.id, apiKey.merchantId, apiKey.keyHash, payloadOf(apiKey));
  }

  async getApiKey(id: string): Promise<ApiKey | null> {
    return parse<ApiKey>(
      this.db.prepare("SELECT payload FROM api_keys WHERE id = ?").get(id),
    );
  }

  async getApiKeyByHash(keyHash: string): Promise<ApiKey | null> {
    return parse<ApiKey>(
      this.db
        .prepare("SELECT payload FROM api_keys WHERE key_hash = ?")
        .get(keyHash),
    );
  }

  async listApiKeysByMerchant(merchantId: string): Promise<ApiKey[]> {
    return parseAll<ApiKey>(
      this.db
        .prepare(
          "SELECT payload FROM api_keys WHERE merchant_id = ? ORDER BY seq",
        )
        .all(merchantId),
    );
  }

  async insertWebhookEndpoint(endpoint: WebhookEndpoint): Promise<void> {
    this.upsertWebhookEndpoint(endpoint);
  }

  async updateWebhookEndpoint(endpoint: WebhookEndpoint): Promise<void> {
    this.upsertWebhookEndpoint(endpoint);
  }

  upsertWebhookEndpoint(endpoint: WebhookEndpoint): void {
    this.db
      .prepare(
        `INSERT INTO webhook_endpoints (id, merchant_id, payload)
         VALUES (?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           merchant_id = excluded.merchant_id,
           payload = excluded.payload`,
      )
      .run(endpoint.id, endpoint.merchantId, payloadOf(endpoint));
  }

  async deleteWebhookEndpoint(id: string): Promise<void> {
    this.db.prepare("DELETE FROM webhook_endpoints WHERE id = ?").run(id);
  }

  async getWebhookEndpoint(id: string): Promise<WebhookEndpoint | null> {
    return parse<WebhookEndpoint>(
      this.db
        .prepare("SELECT payload FROM webhook_endpoints WHERE id = ?")
        .get(id),
    );
  }

  async listWebhookEndpointsByMerchant(
    merchantId: string,
  ): Promise<WebhookEndpoint[]> {
    return parseAll<WebhookEndpoint>(
      this.db
        .prepare(
          `SELECT payload FROM webhook_endpoints
           WHERE merchant_id = ? ORDER BY seq`,
        )
        .all(merchantId),
    );
  }

  async insertWebhookDelivery(delivery: WebhookDelivery): Promise<void> {
    this.upsertWebhookDelivery(delivery);
  }

  async updateWebhookDelivery(delivery: WebhookDelivery): Promise<void> {
    this.upsertWebhookDelivery(delivery);
  }

  upsertWebhookDelivery(delivery: WebhookDelivery): void {
    this.db
      .prepare(
        `INSERT INTO webhook_deliveries
           (id, merchant_id, endpoint_id, status, payload)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           merchant_id = excluded.merchant_id,
           endpoint_id = excluded.endpoint_id,
           status = excluded.status,
           payload = excluded.payload`,
      )
      .run(
        delivery.id,
        delivery.merchantId,
        delivery.endpointId,
        delivery.status,
        payloadOf(delivery),
      );
  }

  async listWebhookDeliveriesByMerchant(
    merchantId: string,
    limit: number,
  ): Promise<WebhookDelivery[]> {
    return parseAll<WebhookDelivery>(
      this.db
        .prepare(
          `SELECT payload FROM webhook_deliveries
           WHERE merchant_id = ? ORDER BY seq DESC LIMIT ?`,
        )
        .all(merchantId, limit),
    );
  }

  /** Same due-before-LIMIT rule as listPendingNotifications. */
  async listPendingWebhookDeliveries(
    limit: number,
    dueBeforeIso?: string,
  ): Promise<WebhookDelivery[]> {
    if (dueBeforeIso === undefined) {
      return parseAll<WebhookDelivery>(
        this.db
          .prepare(
            `SELECT payload FROM webhook_deliveries
             WHERE status = 'pending' ORDER BY seq LIMIT ?`,
          )
          .all(limit),
      );
    }
    return parseAll<WebhookDelivery>(
      this.db
        .prepare(
          `SELECT payload FROM webhook_deliveries
           WHERE status = 'pending' AND due_at <= ?
           ORDER BY seq LIMIT ?`,
        )
        .all(dueBeforeIso, limit),
    );
  }

  async deletePendingWebhookDeliveries(endpointId: string): Promise<void> {
    this.db
      .prepare(
        `DELETE FROM webhook_deliveries
         WHERE endpoint_id = ? AND status = 'pending'`,
      )
      .run(endpointId);
  }

  // ---- Wave 2 -------------------------------------------------------
  async insertZone(zone: Zone): Promise<void> {
    this.upsertZone(zone);
  }
  async updateZone(zone: Zone): Promise<void> {
    this.upsertZone(zone);
  }
  upsertZone(zone: Zone): void {
    this.db
      .prepare(
        `INSERT INTO zones (id, merchant_id, payload) VALUES (?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           merchant_id = excluded.merchant_id,
           payload = excluded.payload`,
      )
      .run(zone.id, zone.merchantId, payloadOf(zone));
  }
  async deleteZone(id: string): Promise<void> {
    this.db.prepare("DELETE FROM zones WHERE id = ?").run(id);
  }
  async getZone(id: string): Promise<Zone | null> {
    return parse<Zone>(
      this.db.prepare("SELECT payload FROM zones WHERE id = ?").get(id),
    );
  }
  async listZonesByMerchant(merchantId: string): Promise<Zone[]> {
    return parseAll<Zone>(
      this.db
        .prepare("SELECT payload FROM zones WHERE merchant_id = ? ORDER BY seq")
        .all(merchantId),
    );
  }
  async insertCreditNote(note: CreditNote): Promise<void> {
    this.db
      .prepare(
        `INSERT INTO credit_notes (id, merchant_id, invoice_id, number, payload)
         VALUES (?, ?, ?, ?, ?)`,
      )
      .run(note.id, note.merchantId, note.invoiceId, note.number, payloadOf(note));
  }
  async getCreditNote(id: string): Promise<CreditNote | null> {
    return parse<CreditNote>(
      this.db.prepare("SELECT payload FROM credit_notes WHERE id = ?").get(id),
    );
  }
  async listCreditNotesByMerchant(merchantId: string): Promise<CreditNote[]> {
    return parseAll<CreditNote>(
      this.db
        .prepare(
          "SELECT payload FROM credit_notes WHERE merchant_id = ? ORDER BY seq",
        )
        .all(merchantId),
    );
  }
  async listCreditNotes(): Promise<CreditNote[]> {
    return parseAll<CreditNote>(
      this.db.prepare("SELECT payload FROM credit_notes ORDER BY seq").all(),
    );
  }
  async insertDataRequest(request: DataRequest): Promise<void> {
    this.upsertDataRequest(request);
  }
  async updateDataRequest(request: DataRequest): Promise<void> {
    this.upsertDataRequest(request);
  }
  upsertDataRequest(request: DataRequest): void {
    this.db
      .prepare(
        `INSERT INTO data_requests (id, merchant_id, status, payload)
         VALUES (?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           merchant_id = excluded.merchant_id,
           status = excluded.status,
           payload = excluded.payload`,
      )
      .run(request.id, request.merchantId, request.status, payloadOf(request));
  }
  async getDataRequest(id: string): Promise<DataRequest | null> {
    return parse<DataRequest>(
      this.db.prepare("SELECT payload FROM data_requests WHERE id = ?").get(id),
    );
  }
  async listDataRequestsByMerchant(
    merchantId: string,
  ): Promise<DataRequest[]> {
    return parseAll<DataRequest>(
      this.db
        .prepare(
          "SELECT payload FROM data_requests WHERE merchant_id = ? ORDER BY seq",
        )
        .all(merchantId),
    );
  }
  async deleteNotification(id: string): Promise<void> {
    this.db.prepare("DELETE FROM notifications WHERE id = ?").run(id);
  }
  async listNotifications(): Promise<Notification[]> {
    return parseAll<Notification>(
      this.db.prepare("SELECT payload FROM notifications ORDER BY seq").all(),
    );
  }
  async deleteWebhookDelivery(id: string): Promise<void> {
    this.db.prepare("DELETE FROM webhook_deliveries WHERE id = ?").run(id);
  }
  async listWebhookDeliveries(): Promise<WebhookDelivery[]> {
    return parseAll<WebhookDelivery>(
      this.db
        .prepare("SELECT payload FROM webhook_deliveries ORDER BY seq")
        .all(),
    );
  }
  async listDriverLocations(merchantId?: string): Promise<DriverLocation[]> {
    if (merchantId === undefined) {
      return parseAll<DriverLocation>(
        this.db.prepare("SELECT payload FROM driver_locations").all(),
      );
    }
    return parseAll<DriverLocation>(
      this.db
        .prepare("SELECT payload FROM driver_locations WHERE merchant_id = ?")
        .all(merchantId),
    );
  }

  // ---- Wave 3 -------------------------------------------------------
  async upsertPricingPolicy(policy: MerchantPricingPolicy): Promise<void> {
    this.db
      .prepare(
        `INSERT INTO pricing_policies (id, merchant_id, payload)
         VALUES (?, ?, ?)
         ON CONFLICT(merchant_id) DO UPDATE SET payload = excluded.payload`,
      )
      .run(policy.id, policy.merchantId, payloadOf(policy));
  }
  async getPricingPolicyByMerchant(
    merchantId: string,
  ): Promise<MerchantPricingPolicy | null> {
    return parse<MerchantPricingPolicy>(
      this.db
        .prepare("SELECT payload FROM pricing_policies WHERE merchant_id = ?")
        .get(merchantId),
    );
  }
  async insertDriverEarning(earning: DriverEarning): Promise<void> {
    this.assertSourceKeyFree("driver_earning", earning);
    this.db
      .prepare(
        `INSERT INTO driver_earnings
           (id, merchant_id, driver_id, order_id, payload)
         VALUES (?, ?, ?, ?, ?)`,
      )
      .run(
        earning.id,
        earning.merchantId,
        earning.driverId,
        earning.orderId,
        payloadOf(earning),
      );
  }
  async listDriverEarningsByMerchant(
    merchantId: string,
  ): Promise<DriverEarning[]> {
    return parseAll<DriverEarning>(
      this.db
        .prepare(
          "SELECT payload FROM driver_earnings WHERE merchant_id = ? ORDER BY seq",
        )
        .all(merchantId),
    );
  }
  async insertCheckoutSession(session: CheckoutSession): Promise<void> {
    this.upsertCheckoutSession(session);
  }
  async updateCheckoutSession(session: CheckoutSession): Promise<void> {
    this.upsertCheckoutSession(session);
  }
  upsertCheckoutSession(session: CheckoutSession): void {
    this.db
      .prepare(
        `INSERT INTO checkout_sessions
           (id, merchant_id, invoice_id, idempotency_key, payload)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET payload = excluded.payload`,
      )
      .run(
        session.id,
        session.merchantId,
        session.invoiceId,
        session.idempotencyKey,
        payloadOf(session),
      );
  }
  async getCheckoutSession(id: string): Promise<CheckoutSession | null> {
    return parse<CheckoutSession>(
      this.db
        .prepare("SELECT payload FROM checkout_sessions WHERE id = ?")
        .get(id),
    );
  }
  async getCheckoutSessionByIdempotencyKey(
    merchantId: string,
    idempotencyKey: string,
  ): Promise<CheckoutSession | null> {
    return parse<CheckoutSession>(
      this.db
        .prepare(
          `SELECT payload FROM checkout_sessions
           WHERE merchant_id = ? AND idempotency_key = ?`,
        )
        .get(merchantId, idempotencyKey),
    );
  }
  async listCheckoutSessionsByMerchant(
    merchantId: string,
  ): Promise<CheckoutSession[]> {
    return parseAll<CheckoutSession>(
      this.db
        .prepare(
          "SELECT payload FROM checkout_sessions WHERE merchant_id = ? ORDER BY seq",
        )
        .all(merchantId),
    );
  }
  async insertPaymentEvent(event: PaymentEventRecord): Promise<void> {
    this.db
      .prepare(
        `INSERT INTO payment_events
           (id, provider, provider_event_id, payload)
         VALUES (?, ?, ?, ?)`,
      )
      .run(event.id, event.provider, event.providerEventId, payloadOf(event));
  }
  async updatePaymentEvent(event: PaymentEventRecord): Promise<void> {
    this.db
      .prepare("UPDATE payment_events SET payload = ? WHERE id = ?")
      .run(payloadOf(event), event.id);
  }
  async getPaymentEventByProviderId(
    provider: string,
    providerEventId: string,
    merchantId?: string | null,
  ): Promise<PaymentEventRecord | null> {
    if (merchantId === undefined) {
      return parse<PaymentEventRecord>(
        this.db
          .prepare(
            `SELECT payload FROM payment_events
             WHERE provider = ? AND provider_event_id = ? ORDER BY seq LIMIT 1`,
          )
          .get(provider, providerEventId),
      );
    }
    return parse<PaymentEventRecord>(
      this.db
        .prepare(
          `SELECT payload FROM payment_events
           WHERE COALESCE(merchant_id, '') = ?
             AND provider = ? AND provider_event_id = ?`,
        )
        .get(merchantId ?? "", provider, providerEventId),
    );
  }
  async listPaymentEvents(): Promise<PaymentEventRecord[]> {
    return parseAll<PaymentEventRecord>(
      this.db.prepare("SELECT payload FROM payment_events ORDER BY seq").all(),
    );
  }
  async insertPaymentRefund(refund: PaymentRefund): Promise<void> {
    this.upsertPaymentRefund(refund);
  }
  async updatePaymentRefund(refund: PaymentRefund): Promise<void> {
    this.upsertPaymentRefund(refund);
  }
  upsertPaymentRefund(refund: PaymentRefund): void {
    this.db
      .prepare(
        `INSERT INTO payment_refunds
           (id, merchant_id, invoice_id, status, payload)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           status = excluded.status,
           payload = excluded.payload`,
      )
      .run(
        refund.id,
        refund.merchantId,
        refund.invoiceId,
        refund.status,
        payloadOf(refund),
      );
  }
  async getPaymentRefund(id: string): Promise<PaymentRefund | null> {
    return parse<PaymentRefund>(
      this.db.prepare("SELECT payload FROM payment_refunds WHERE id = ?").get(id),
    );
  }
  async listPaymentRefundsByMerchant(
    merchantId: string,
  ): Promise<PaymentRefund[]> {
    return parseAll<PaymentRefund>(
      this.db
        .prepare(
          "SELECT payload FROM payment_refunds WHERE merchant_id = ? ORDER BY seq",
        )
        .all(merchantId),
    );
  }
  async listPaymentRefunds(): Promise<PaymentRefund[]> {
    return parseAll<PaymentRefund>(
      this.db.prepare("SELECT payload FROM payment_refunds ORDER BY seq").all(),
    );
  }
  async upsertFeatureFlag(flag: FeatureFlag): Promise<void> {
    this.db
      .prepare(
        `INSERT INTO feature_flags (id, key, payload) VALUES (?, ?, ?)
         ON CONFLICT(key) DO UPDATE SET payload = excluded.payload`,
      )
      .run(flag.id, flag.key, payloadOf(flag));
  }
  async getFeatureFlagByKey(key: string): Promise<FeatureFlag | null> {
    return parse<FeatureFlag>(
      this.db.prepare("SELECT payload FROM feature_flags WHERE key = ?").get(key),
    );
  }
  async listFeatureFlags(): Promise<FeatureFlag[]> {
    return parseAll<FeatureFlag>(
      this.db.prepare("SELECT payload FROM feature_flags ORDER BY seq").all(),
    );
  }
  async insertFinancialPeriodClose(
    close: FinancialPeriodClose,
  ): Promise<void> {
    this.upsertFinancialPeriodClose(close);
  }
  async updateFinancialPeriodClose(
    close: FinancialPeriodClose,
  ): Promise<void> {
    this.upsertFinancialPeriodClose(close);
  }
  upsertFinancialPeriodClose(close: FinancialPeriodClose): void {
    this.db
      .prepare(
        `INSERT INTO financial_period_closes
           (id, merchant_id, status, payload)
         VALUES (?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           status = excluded.status,
           payload = excluded.payload`,
      )
      .run(close.id, close.merchantId, close.status, payloadOf(close));
  }
  async getFinancialPeriodClose(
    id: string,
  ): Promise<FinancialPeriodClose | null> {
    return parse<FinancialPeriodClose>(
      this.db
        .prepare("SELECT payload FROM financial_period_closes WHERE id = ?")
        .get(id),
    );
  }
  async listFinancialPeriodClosesByMerchant(
    merchantId: string,
  ): Promise<FinancialPeriodClose[]> {
    return parseAll<FinancialPeriodClose>(
      this.db
        .prepare(
          `SELECT payload FROM financial_period_closes
           WHERE merchant_id = ? ORDER BY seq`,
        )
        .all(merchantId),
    );
  }

  // ---- Wave 4: merchant branches ------------------------------------
  async insertBranch(branch: MerchantBranch): Promise<void> {
    this.upsertBranch(branch);
  }
  async updateBranch(branch: MerchantBranch): Promise<void> {
    this.upsertBranch(branch);
  }
  upsertBranch(branch: MerchantBranch): void {
    this.db
      .prepare(
        `INSERT INTO merchant_branches (id, merchant_id, payload)
         VALUES (?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           merchant_id = excluded.merchant_id,
           payload = excluded.payload`,
      )
      .run(branch.id, branch.merchantId, payloadOf(branch));
  }
  async deleteBranch(id: string): Promise<void> {
    this.db.prepare("DELETE FROM merchant_branches WHERE id = ?").run(id);
  }
  async getBranch(id: string): Promise<MerchantBranch | null> {
    return parse<MerchantBranch>(
      this.db
        .prepare("SELECT payload FROM merchant_branches WHERE id = ?")
        .get(id),
    );
  }
  async listBranchesByMerchant(
    merchantId: string,
  ): Promise<MerchantBranch[]> {
    return parseAll<MerchantBranch>(
      this.db
        .prepare(
          "SELECT payload FROM merchant_branches WHERE merchant_id = ? ORDER BY seq",
        )
        .all(merchantId),
    );
  }

  // ---- Wave 5 collections -------------------------------------------
  async insertCustomerAddress(entity: CustomerAddress): Promise<void> { this.upsertCustomerAddress(entity); }
  async updateCustomerAddress(entity: CustomerAddress): Promise<void> { this.upsertCustomerAddress(entity); }
  async deleteCustomerAddress(id: string): Promise<void> { this.db.prepare("DELETE FROM customer_addresses WHERE id = ?").run(id); }
  async getCustomerAddress(id: string): Promise<CustomerAddress | null> {
    return parse<CustomerAddress>(this.db.prepare("SELECT payload FROM customer_addresses WHERE id = ?").get(id));
  }
  async listCustomerAddressesByMerchant(merchantId: string): Promise<CustomerAddress[]> {
    return parseAll<CustomerAddress>(this.db.prepare("SELECT payload FROM customer_addresses WHERE merchant_id = ? ORDER BY seq").all(merchantId));
  }
  async insertRecurringTemplate(entity: RecurringOrderTemplate): Promise<void> { this.upsertRecurringTemplate(entity); }
  async updateRecurringTemplate(entity: RecurringOrderTemplate): Promise<void> { this.upsertRecurringTemplate(entity); }
  async deleteRecurringTemplate(id: string): Promise<void> { this.db.prepare("DELETE FROM recurring_templates WHERE id = ?").run(id); }
  async getRecurringTemplate(id: string): Promise<RecurringOrderTemplate | null> {
    return parse<RecurringOrderTemplate>(this.db.prepare("SELECT payload FROM recurring_templates WHERE id = ?").get(id));
  }
  async listRecurringTemplatesByMerchant(merchantId: string): Promise<RecurringOrderTemplate[]> {
    return parseAll<RecurringOrderTemplate>(this.db.prepare("SELECT payload FROM recurring_templates WHERE merchant_id = ? ORDER BY seq").all(merchantId));
  }
  async insertDriverShift(entity: DriverShift): Promise<void> { this.upsertDriverShift(entity); }
  async updateDriverShift(entity: DriverShift): Promise<void> { this.upsertDriverShift(entity); }
  async deleteDriverShift(id: string): Promise<void> { this.db.prepare("DELETE FROM driver_shifts WHERE id = ?").run(id); }
  async getDriverShift(id: string): Promise<DriverShift | null> {
    return parse<DriverShift>(this.db.prepare("SELECT payload FROM driver_shifts WHERE id = ?").get(id));
  }
  async listDriverShiftsByMerchant(merchantId: string): Promise<DriverShift[]> {
    return parseAll<DriverShift>(this.db.prepare("SELECT payload FROM driver_shifts WHERE merchant_id = ? ORDER BY seq").all(merchantId));
  }
  async insertVehicle(entity: Vehicle): Promise<void> { this.upsertVehicle(entity); }
  async updateVehicle(entity: Vehicle): Promise<void> { this.upsertVehicle(entity); }
  async deleteVehicle(id: string): Promise<void> { this.db.prepare("DELETE FROM vehicles WHERE id = ?").run(id); }
  async getVehicle(id: string): Promise<Vehicle | null> {
    return parse<Vehicle>(this.db.prepare("SELECT payload FROM vehicles WHERE id = ?").get(id));
  }
  async listVehiclesByMerchant(merchantId: string): Promise<Vehicle[]> {
    return parseAll<Vehicle>(this.db.prepare("SELECT payload FROM vehicles WHERE merchant_id = ? ORDER BY seq").all(merchantId));
  }
  async insertInboxAlert(entity: InboxAlert): Promise<void> { this.upsertInboxAlert(entity); }
  async updateInboxAlert(entity: InboxAlert): Promise<void> { this.upsertInboxAlert(entity); }
  async deleteInboxAlert(id: string): Promise<void> { this.db.prepare("DELETE FROM inbox_alerts WHERE id = ?").run(id); }
  async getInboxAlert(id: string): Promise<InboxAlert | null> {
    return parse<InboxAlert>(this.db.prepare("SELECT payload FROM inbox_alerts WHERE id = ?").get(id));
  }
  async listInboxAlertsByMerchant(merchantId: string): Promise<InboxAlert[]> {
    return parseAll<InboxAlert>(this.db.prepare("SELECT payload FROM inbox_alerts WHERE merchant_id = ? ORDER BY seq").all(merchantId));
  }
  async insertSavedFilter(entity: SavedFilter): Promise<void> { this.upsertSavedFilter(entity); }
  async updateSavedFilter(entity: SavedFilter): Promise<void> { this.upsertSavedFilter(entity); }
  async deleteSavedFilter(id: string): Promise<void> { this.db.prepare("DELETE FROM saved_filters WHERE id = ?").run(id); }
  async getSavedFilter(id: string): Promise<SavedFilter | null> {
    return parse<SavedFilter>(this.db.prepare("SELECT payload FROM saved_filters WHERE id = ?").get(id));
  }
  async listSavedFiltersByMerchant(merchantId: string): Promise<SavedFilter[]> {
    return parseAll<SavedFilter>(this.db.prepare("SELECT payload FROM saved_filters WHERE merchant_id = ? ORDER BY seq").all(merchantId));
  }
  /**
   * Wave 8 (patterns 11/9): a money source key must be unique per
   * merchant across ALL movement tables. The per-table unique
   * indexes are the backstop; this check produces the domain error
   * and covers the cross-table case.
   */
  private assertSourceKeyFree(
    type: MoneyMovementType,
    movement: { id: string; merchantId: string; sourceKey?: string | null },
  ): void {
    const sourceKey = effectiveMoneySourceKey(type, movement);
    const tables = [
      "cod_collections",
      "cod_handovers",
      "cash_adjustments",
      "debt_collections",
      "debt_write_offs",
      "driver_earnings",
    ] as const;
    for (const table of tables) {
      // security-check: allow sql-interpolation table is a static literal list, never user input
      const existing = this.db
        .prepare(
          `SELECT id FROM ${table} WHERE merchant_id = ? AND source_key = ? LIMIT 1`,
        )
        .get(movement.merchantId, sourceKey);
      if (existing) {
        throw duplicateSourceKeyError(movement.merchantId, sourceKey);
      }
    }
  }

  async insertUsageEvent(event: UsageEvent): Promise<void> {
    const existing = this.db
      .prepare(
        "SELECT id FROM usage_events WHERE merchant_id = ? AND source_key = ? LIMIT 1",
      )
      .get(event.merchantId, event.sourceKey);
    if (existing) {
      throw duplicateSourceKeyError(event.merchantId, event.sourceKey);
    }
    this.db
      .prepare(
        `INSERT INTO usage_events (id, merchant_id, source_key, payload)
         VALUES (?, ?, ?, ?)`,
      )
      .run(event.id, event.merchantId, event.sourceKey, payloadOf(event));
  }
  async listUsageEventsByMerchant(
    merchantId: string,
  ): Promise<UsageEvent[]> {
    return parseAll<UsageEvent>(
      this.db
        .prepare(
          "SELECT payload FROM usage_events WHERE merchant_id = ? ORDER BY seq",
        )
        .all(merchantId),
    );
  }
  async insertSyncConflict(conflict: SyncConflict): Promise<void> {
    this.db
      .prepare(
        `INSERT INTO sync_conflicts (id, merchant_id, payload)
         VALUES (?, ?, ?)`,
      )
      .run(conflict.id, conflict.merchantId, payloadOf(conflict));
  }
  async updateSyncConflict(conflict: SyncConflict): Promise<void> {
    this.db
      .prepare(
        `INSERT INTO sync_conflicts (id, merchant_id, payload)
         VALUES (?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           merchant_id = excluded.merchant_id,
           payload = excluded.payload`,
      )
      .run(conflict.id, conflict.merchantId, payloadOf(conflict));
  }
  async getSyncConflict(id: string): Promise<SyncConflict | null> {
    return parse<SyncConflict>(
      this.db
        .prepare("SELECT payload FROM sync_conflicts WHERE id = ?")
        .get(id),
    );
  }
  async listSyncConflictsByMerchant(
    merchantId: string,
  ): Promise<SyncConflict[]> {
    return parseAll<SyncConflict>(
      this.db
        .prepare(
          "SELECT payload FROM sync_conflicts WHERE merchant_id = ? ORDER BY seq",
        )
        .all(merchantId),
    );
  }
  async insertGeofenceArrival(arrival: GeofenceArrival): Promise<void> {
    const existing = this.db
      .prepare(
        "SELECT id FROM geofence_arrivals WHERE merchant_id = ? AND order_id = ? LIMIT 1",
      )
      .get(arrival.merchantId, arrival.orderId);
    if (existing) {
      throw new DomainError(
        "DUPLICATE_GEOFENCE_ARRIVAL",
        `Geofence arrival already recorded for order ${arrival.orderId}`,
      );
    }
    this.db
      .prepare(
        `INSERT INTO geofence_arrivals (id, merchant_id, order_id, driver_id, payload)
         VALUES (?, ?, ?, ?, ?)`,
      )
      .run(arrival.id, arrival.merchantId, arrival.orderId, arrival.driverId, payloadOf(arrival));
  }
  async listGeofenceArrivals(
    merchantId: string,
    orderId: string,
  ): Promise<GeofenceArrival[]> {
    return parseAll<GeofenceArrival>(
      this.db
        .prepare(
          "SELECT payload FROM geofence_arrivals WHERE merchant_id = ? AND order_id = ? ORDER BY seq",
        )
        .all(merchantId, orderId),
    );
  }
  async insertDriverLocationPing(ping: DriverLocationPing): Promise<void> {
    this.db
      .prepare(
        `INSERT INTO driver_location_pings (id, merchant_id, driver_id, payload)
         VALUES (?, ?, ?, ?)`,
      )
      .run(ping.id, ping.merchantId, ping.driverId, payloadOf(ping));
  }
  async listDriverLocationPings(
    merchantId: string,
    driverId: string,
    limit?: number,
  ): Promise<DriverLocationPing[]> {
    if (limit === undefined) {
      return parseAll<DriverLocationPing>(
        this.db
          .prepare(
            "SELECT payload FROM driver_location_pings WHERE merchant_id = ? AND driver_id = ? ORDER BY seq",
          )
          .all(merchantId, driverId),
      );
    }
    // Most recent `limit`, returned chronologically.
    return parseAll<DriverLocationPing>(
      this.db
        .prepare(
          `SELECT payload FROM driver_location_pings
           WHERE merchant_id = ? AND driver_id = ?
           ORDER BY seq DESC LIMIT ?`,
        )
        .all(merchantId, driverId, limit),
    ).reverse();
  }
  async listDriverLocationPingsByMerchant(
    merchantId?: string,
  ): Promise<DriverLocationPing[]> {
    return merchantId === undefined
      ? parseAll<DriverLocationPing>(
          this.db
            .prepare("SELECT payload FROM driver_location_pings ORDER BY seq")
            .all(),
        )
      : parseAll<DriverLocationPing>(
          this.db
            .prepare(
              "SELECT payload FROM driver_location_pings WHERE merchant_id = ? ORDER BY seq",
            )
            .all(merchantId),
        );
  }
  async deleteDriverLocationPing(id: string): Promise<void> {
    this.db.prepare("DELETE FROM driver_location_pings WHERE id = ?").run(id);
  }
  async trimDriverLocationHistory(
    driverId: string,
    max: number,
  ): Promise<number> {
    const result = this.db
      .prepare(
        `DELETE FROM driver_location_pings
         WHERE driver_id = ? AND seq NOT IN (
           SELECT seq FROM driver_location_pings
           WHERE driver_id = ? ORDER BY seq DESC LIMIT ?
         )`,
      )
      .run(driverId, driverId, max) as any;
    return Number(result.changes ?? 0);
  }
  async insertConsumerInboxEntry(entry: ConsumerInboxEntry): Promise<void> {
    if (entry.status !== "duplicate") {
      const existing = await this.getConsumerInboxEntryByProviderEvent(
        entry.provider,
        entry.eventId,
        entry.merchantId ?? null,
      );
      if (existing) {
        throw new DomainError(
          "DUPLICATE_INBOX_EVENT",
          `Consumer inbox already has ${entry.provider}/${entry.eventId}`,
        );
      }
    }
    this.db
      .prepare(
        `INSERT INTO consumer_inbox (id, merchant_id, provider, event_id, status, payload)
         VALUES (?, ?, ?, ?, ?, ?)`,
      )
      .run(entry.id, entry.merchantId, entry.provider, entry.eventId, entry.status, payloadOf(entry));
  }
  async updateConsumerInboxEntry(entry: ConsumerInboxEntry): Promise<void> {
    this.db
      .prepare(
        `INSERT INTO consumer_inbox (id, merchant_id, provider, event_id, status, payload)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           merchant_id = excluded.merchant_id,
           status = excluded.status,
           payload = excluded.payload`,
      )
      .run(entry.id, entry.merchantId, entry.provider, entry.eventId, entry.status, payloadOf(entry));
  }
  async getConsumerInboxEntryByProviderEvent(
    provider: string,
    eventId: string,
    merchantId?: string | null,
  ): Promise<ConsumerInboxEntry | null> {
    if (merchantId === undefined) {
      return parse<ConsumerInboxEntry>(
        this.db
          .prepare(
            "SELECT payload FROM consumer_inbox WHERE provider = ? AND event_id = ? AND status != 'duplicate' ORDER BY seq LIMIT 1",
          )
          .get(provider, eventId),
      );
    }
    return parse<ConsumerInboxEntry>(
      this.db
        .prepare(
          "SELECT payload FROM consumer_inbox WHERE COALESCE(merchant_id, '') = ? AND provider = ? AND event_id = ? AND status != 'duplicate' LIMIT 1",
        )
        .get(merchantId ?? "", provider, eventId),
    );
  }
  async listConsumerInboxEntriesByMerchant(
    merchantId: string,
  ): Promise<ConsumerInboxEntry[]> {
    return parseAll<ConsumerInboxEntry>(
      this.db
        .prepare(
          "SELECT payload FROM consumer_inbox WHERE merchant_id = ? ORDER BY seq",
        )
        .all(merchantId),
    );
  }
  async insertOrderImportBatch(batch: OrderImportBatch): Promise<void> {
    try {
      this.db
        .prepare(
          `INSERT INTO order_import_batches
             (id, merchant_id, batch_key, content_hash, payload)
           VALUES (?, ?, ?, ?, ?)`,
        )
        .run(batch.id, batch.merchantId, batch.batchKey, batch.contentHash, payloadOf(batch));
    } catch {
      throw new DomainError(
        "DUPLICATE_IMPORT_BATCH",
        "This import batch was already committed for this merchant",
      );
    }
  }
  async getOrderImportBatchByKey(
    merchantId: string,
    batchKey: string,
  ): Promise<OrderImportBatch | null> {
    return parse<OrderImportBatch>(
      this.db
        .prepare(
          "SELECT payload FROM order_import_batches WHERE merchant_id = ? AND batch_key = ?",
        )
        .get(merchantId, batchKey),
    );
  }
  async getOrderImportBatchByContentHash(
    merchantId: string,
    contentHash: string,
  ): Promise<OrderImportBatch | null> {
    return parse<OrderImportBatch>(
      this.db
        .prepare(
          "SELECT payload FROM order_import_batches WHERE merchant_id = ? AND content_hash = ?",
        )
        .get(merchantId, contentHash),
    );
  }
  private upsertCustomerAddress(entity: { id: string; merchantId: string }): void {
    this.db.prepare(
      `INSERT INTO customer_addresses (id, merchant_id, payload) VALUES (?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET merchant_id = excluded.merchant_id, payload = excluded.payload`,
    ).run(entity.id, entity.merchantId, payloadOf(entity));
  }
  private upsertRecurringTemplate(entity: { id: string; merchantId: string }): void {
    this.db.prepare(
      `INSERT INTO recurring_templates (id, merchant_id, payload) VALUES (?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET merchant_id = excluded.merchant_id, payload = excluded.payload`,
    ).run(entity.id, entity.merchantId, payloadOf(entity));
  }
  private upsertDriverShift(entity: { id: string; merchantId: string }): void {
    this.db.prepare(
      `INSERT INTO driver_shifts (id, merchant_id, payload) VALUES (?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET merchant_id = excluded.merchant_id, payload = excluded.payload`,
    ).run(entity.id, entity.merchantId, payloadOf(entity));
  }
  private upsertVehicle(entity: { id: string; merchantId: string }): void {
    this.db.prepare(
      `INSERT INTO vehicles (id, merchant_id, payload) VALUES (?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET merchant_id = excluded.merchant_id, payload = excluded.payload`,
    ).run(entity.id, entity.merchantId, payloadOf(entity));
  }
  private upsertInboxAlert(entity: { id: string; merchantId: string }): void {
    this.db.prepare(
      `INSERT INTO inbox_alerts (id, merchant_id, payload) VALUES (?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET merchant_id = excluded.merchant_id, payload = excluded.payload`,
    ).run(entity.id, entity.merchantId, payloadOf(entity));
  }
  private upsertSavedFilter(entity: { id: string; merchantId: string }): void {
    this.db.prepare(
      `INSERT INTO saved_filters (id, merchant_id, payload) VALUES (?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET merchant_id = excluded.merchant_id, payload = excluded.payload`,
    ).run(entity.id, entity.merchantId, payloadOf(entity));
  }
}
