-- 002_wave9_tables.sql — PostgreSQL catch-up migration (Wave 9A)
--
-- STATUS, honestly: reviewed migration SQL for a REHEARSAL, NOT a
-- running PostgreSQL deployment and NOT executed against a live
-- PostgreSQL in this environment (none available). There is still
-- no PG driver/repository (zero-dependency rule; adding a driver is
-- an owner decision), DATABASE_URL=postgres:// is refused at
-- startup, and SQLite remains the live store. First run must be on
-- a scratch database following db/postgres/README.md (apply 001,
-- then this file, then a dump from scripts/export-postgres.mjs).
--
-- Why: 001 (Wave 2) mirrored 28 live tables. Waves 3-9 added 25
-- tables to SQLite (22 domain + 3 auth) plus orders.order_number /
-- orders.branch_id and Wave 6-8 generated columns, and the PG
-- schema drifted. This forward-only migration adds every missing
-- table/column in the 001 shape: seq identity, id text PK, real
-- key/tenant columns mirroring the SQLite DDL, payload jsonb with
-- object CHECK, FKs where the referenced table is unambiguous,
-- indexes mirroring SQLite, RLS enabled + forced with the 001
-- policy patterns. apps/api/test/wave9-postgres.test.ts is the
-- automated drift guard: it parses the SQLite CREATE TABLEs and
-- these files and fails if a table/column/RLS policy is missing.
--
-- Generated columns: SQLite derives them VIRTUAL from payload
-- (GENERATED_COLUMNS in sqlite-repository.ts); here they are
-- GENERATED ALWAYS ... STORED over payload->>'...'. The exporter
-- must NOT insert into them (PostgreSQL recomputes them); it
-- excludes them explicitly. payment_events.merchant_id is such a
-- generated column (nullable: an unmatched provider event belongs
-- to no merchant), so it carries no FK.
--
-- feature_flags is GLOBAL platform config (key unique, merchant
-- allowlist inside payload), not a tenant table: read requires a
-- tenant/platform/system context, writes are platform-only.
-- payment_events is provider-ingested: a merchant may read its
-- own events, only platform/system context may write.
-- auth_login_lockout / auth_mfa / auth_mfa_recovery are auth-store
-- tables: system_only, like the 001 auth tables. Epoch-ms integer
-- columns become timestamptz and auth_mfa.enabled becomes boolean;
-- scripts/export-postgres.mjs performs both conversions.
--
-- Forward-only, not idempotent: run once, after 001, on a database
-- where version 2 is absent from schema_migrations. Rollback is a
-- compensating migration or a backup restore (README policy).

BEGIN;

-- ----------------------------------------------------------------
-- New tenant tables (merchant_id NOT NULL REFERENCES merchants)
-- ----------------------------------------------------------------

CREATE TABLE merchant_branches (
  seq     bigint GENERATED ALWAYS AS IDENTITY,
  id      text PRIMARY KEY,
  merchant_id text NOT NULL REFERENCES merchants(id),
  payload jsonb NOT NULL CHECK (jsonb_typeof(payload) = 'object')
);
CREATE INDEX idx_merchant_branches_merchant ON merchant_branches (merchant_id);

CREATE TABLE zones (
  seq     bigint GENERATED ALWAYS AS IDENTITY,
  id      text PRIMARY KEY,
  merchant_id text NOT NULL REFERENCES merchants(id),
  payload jsonb NOT NULL CHECK (jsonb_typeof(payload) = 'object')
);
CREATE INDEX idx_zones_merchant ON zones (merchant_id);

CREATE TABLE credit_notes (
  seq     bigint GENERATED ALWAYS AS IDENTITY,
  id      text PRIMARY KEY,
  merchant_id text NOT NULL REFERENCES merchants(id), invoice_id text NOT NULL REFERENCES invoices(id), number text NOT NULL UNIQUE,
  payload jsonb NOT NULL CHECK (jsonb_typeof(payload) = 'object')
);
CREATE INDEX idx_credit_notes_merchant ON credit_notes (merchant_id);
CREATE INDEX idx_credit_notes_invoice ON credit_notes (merchant_id, invoice_id);

CREATE TABLE data_requests (
  seq     bigint GENERATED ALWAYS AS IDENTITY,
  id      text PRIMARY KEY,
  merchant_id text NOT NULL REFERENCES merchants(id), status text NOT NULL,
  payload jsonb NOT NULL CHECK (jsonb_typeof(payload) = 'object'),
  CHECK (status IN ('pending','in_review','completed','rejected'))
);
CREATE INDEX idx_data_requests_merchant ON data_requests (merchant_id, status);

-- One pricing policy per merchant (SQLite UNIQUE merchant_id).
CREATE TABLE pricing_policies (
  seq     bigint GENERATED ALWAYS AS IDENTITY,
  id      text PRIMARY KEY,
  merchant_id text NOT NULL UNIQUE REFERENCES merchants(id),
  payload jsonb NOT NULL CHECK (jsonb_typeof(payload) = 'object')
);

CREATE TABLE driver_earnings (
  seq     bigint GENERATED ALWAYS AS IDENTITY,
  id      text PRIMARY KEY,
  merchant_id text NOT NULL REFERENCES merchants(id), driver_id text NOT NULL REFERENCES drivers(id), order_id text NOT NULL REFERENCES orders(id),
  payload jsonb NOT NULL CHECK (jsonb_typeof(payload) = 'object'),
  earning_at text GENERATED ALWAYS AS (payload->>'at') STORED,
  source_key text GENERATED ALWAYS AS (COALESCE(payload->>'sourceKey', 'driver_earning:' || id)) STORED
);
CREATE INDEX idx_driver_earnings_merchant_driver ON driver_earnings (merchant_id, driver_id);

-- One checkout session per (merchant, idempotency key); NULL keys
-- stay distinct, matching SQLite UNIQUE semantics.
CREATE TABLE checkout_sessions (
  seq     bigint GENERATED ALWAYS AS IDENTITY,
  id      text PRIMARY KEY,
  merchant_id text NOT NULL REFERENCES merchants(id), invoice_id text NOT NULL REFERENCES invoices(id), idempotency_key text,
  payload jsonb NOT NULL CHECK (jsonb_typeof(payload) = 'object'),
  session_status text GENERATED ALWAYS AS (payload->>'status') STORED,
  expires_at text GENERATED ALWAYS AS (payload->>'expiresAt') STORED,
  UNIQUE (merchant_id, idempotency_key),
  CHECK (session_status IN ('open','completed','expired','cancelled','requires_provider'))
);
CREATE INDEX idx_checkout_sessions_merchant ON checkout_sessions (merchant_id);

CREATE TABLE payment_refunds (
  seq     bigint GENERATED ALWAYS AS IDENTITY,
  id      text PRIMARY KEY,
  merchant_id text NOT NULL REFERENCES merchants(id), invoice_id text NOT NULL REFERENCES invoices(id), status text NOT NULL,
  payload jsonb NOT NULL CHECK (jsonb_typeof(payload) = 'object'),
  CHECK (status IN ('requested','succeeded','failed','cancelled'))
);
CREATE INDEX idx_payment_refunds_merchant ON payment_refunds (merchant_id, status);
CREATE INDEX idx_payment_refunds_invoice ON payment_refunds (merchant_id, invoice_id);

CREATE TABLE financial_period_closes (
  seq     bigint GENERATED ALWAYS AS IDENTITY,
  id      text PRIMARY KEY,
  merchant_id text NOT NULL REFERENCES merchants(id), status text NOT NULL,
  payload jsonb NOT NULL CHECK (jsonb_typeof(payload) = 'object'),
  CHECK (status IN ('closed','reopened'))
);
CREATE INDEX idx_financial_period_closes_merchant ON financial_period_closes (merchant_id, status);

CREATE TABLE customer_addresses (
  seq     bigint GENERATED ALWAYS AS IDENTITY,
  id      text PRIMARY KEY,
  merchant_id text NOT NULL REFERENCES merchants(id),
  payload jsonb NOT NULL CHECK (jsonb_typeof(payload) = 'object')
);
CREATE INDEX idx_customer_addresses_merchant ON customer_addresses (merchant_id);

CREATE TABLE recurring_templates (
  seq     bigint GENERATED ALWAYS AS IDENTITY,
  id      text PRIMARY KEY,
  merchant_id text NOT NULL REFERENCES merchants(id),
  payload jsonb NOT NULL CHECK (jsonb_typeof(payload) = 'object')
);
CREATE INDEX idx_recurring_templates_merchant ON recurring_templates (merchant_id);

CREATE TABLE driver_shifts (
  seq     bigint GENERATED ALWAYS AS IDENTITY,
  id      text PRIMARY KEY,
  merchant_id text NOT NULL REFERENCES merchants(id),
  payload jsonb NOT NULL CHECK (jsonb_typeof(payload) = 'object')
);
CREATE INDEX idx_driver_shifts_merchant ON driver_shifts (merchant_id);

CREATE TABLE vehicles (
  seq     bigint GENERATED ALWAYS AS IDENTITY,
  id      text PRIMARY KEY,
  merchant_id text NOT NULL REFERENCES merchants(id),
  payload jsonb NOT NULL CHECK (jsonb_typeof(payload) = 'object')
);
CREATE INDEX idx_vehicles_merchant ON vehicles (merchant_id);

CREATE TABLE inbox_alerts (
  seq     bigint GENERATED ALWAYS AS IDENTITY,
  id      text PRIMARY KEY,
  merchant_id text NOT NULL REFERENCES merchants(id),
  payload jsonb NOT NULL CHECK (jsonb_typeof(payload) = 'object')
);
CREATE INDEX idx_inbox_alerts_merchant ON inbox_alerts (merchant_id);

CREATE TABLE saved_filters (
  seq     bigint GENERATED ALWAYS AS IDENTITY,
  id      text PRIMARY KEY,
  merchant_id text NOT NULL REFERENCES merchants(id),
  payload jsonb NOT NULL CHECK (jsonb_typeof(payload) = 'object')
);
CREATE INDEX idx_saved_filters_merchant ON saved_filters (merchant_id);

-- Recomputable usage ledger (Wave 8): one event per
-- (merchant, source_key), enforced here as in SQLite.
CREATE TABLE usage_events (
  seq     bigint GENERATED ALWAYS AS IDENTITY,
  id      text PRIMARY KEY,
  merchant_id text NOT NULL REFERENCES merchants(id), source_key text NOT NULL,
  payload jsonb NOT NULL CHECK (jsonb_typeof(payload) = 'object')
);
CREATE UNIQUE INDEX idx_usage_events_merchant_source ON usage_events (merchant_id, source_key);
CREATE INDEX idx_usage_events_merchant_seq ON usage_events (merchant_id, seq);

CREATE TABLE sync_conflicts (
  seq     bigint GENERATED ALWAYS AS IDENTITY,
  id      text PRIMARY KEY,
  merchant_id text NOT NULL REFERENCES merchants(id),
  payload jsonb NOT NULL CHECK (jsonb_typeof(payload) = 'object')
);
CREATE INDEX idx_sync_conflicts_merchant_seq ON sync_conflicts (merchant_id, seq);

-- Wave 9 (parallel parts): geofence arrival once per
-- (merchant, order); driver location ping history; consumer
-- inbox for inbound provider events (merchant nullable until the
-- event is matched, one canonical entry per (provider, event id)
-- with duplicate redeliveries exempt from uniqueness).
CREATE TABLE geofence_arrivals (
  seq     bigint GENERATED ALWAYS AS IDENTITY,
  id      text PRIMARY KEY,
  merchant_id text NOT NULL REFERENCES merchants(id), order_id text NOT NULL REFERENCES orders(id), driver_id text NOT NULL REFERENCES drivers(id),
  payload jsonb NOT NULL CHECK (jsonb_typeof(payload) = 'object'),
  UNIQUE (merchant_id, order_id)
);
CREATE INDEX idx_geofence_arrivals_merchant ON geofence_arrivals (merchant_id);

CREATE TABLE driver_location_pings (
  seq     bigint GENERATED ALWAYS AS IDENTITY,
  id      text PRIMARY KEY,
  merchant_id text NOT NULL REFERENCES merchants(id), driver_id text NOT NULL REFERENCES drivers(id),
  payload jsonb NOT NULL CHECK (jsonb_typeof(payload) = 'object')
);
CREATE INDEX idx_driver_location_pings_merchant_driver_seq
  ON driver_location_pings (merchant_id, driver_id, seq);

CREATE TABLE consumer_inbox (
  seq     bigint GENERATED ALWAYS AS IDENTITY,
  id      text PRIMARY KEY,
  merchant_id text REFERENCES merchants(id), provider text NOT NULL, event_id text NOT NULL, status text NOT NULL,
  payload jsonb NOT NULL CHECK (jsonb_typeof(payload) = 'object'),
  CHECK (status IN ('received','processed','duplicate','rejected'))
);
CREATE UNIQUE INDEX idx_consumer_inbox_canonical
  ON consumer_inbox (provider, event_id) WHERE status <> 'duplicate';
CREATE INDEX idx_consumer_inbox_merchant_seq ON consumer_inbox (merchant_id, seq);

-- ----------------------------------------------------------------
-- Provider / platform-global tables (no tenant column in SQLite)
-- ----------------------------------------------------------------

-- One payment event per (provider, provider_event_id): a replay
-- returns the stored outcome and never applies twice.
CREATE TABLE payment_events (
  seq     bigint GENERATED ALWAYS AS IDENTITY,
  id      text PRIMARY KEY,
  provider text NOT NULL, provider_event_id text NOT NULL,
  payload jsonb NOT NULL CHECK (jsonb_typeof(payload) = 'object'),
  merchant_id text GENERATED ALWAYS AS (payload->>'merchantId') STORED,
  received_at text GENERATED ALWAYS AS (payload->>'receivedAt') STORED,
  UNIQUE (provider, provider_event_id)
);

CREATE TABLE feature_flags (
  seq     bigint GENERATED ALWAYS AS IDENTITY,
  id      text PRIMARY KEY,
  key     text NOT NULL UNIQUE,
  payload jsonb NOT NULL CHECK (jsonb_typeof(payload) = 'object')
);

-- ----------------------------------------------------------------
-- Auth-store tables (apps/api/src/auth.ts): system_only RLS.
-- Epoch-ms integers in SQLite become timestamptz here.
-- ----------------------------------------------------------------

CREATE TABLE auth_login_lockout (
  user_id           text PRIMARY KEY REFERENCES users(id),
  failures          integer NOT NULL DEFAULT 0,
  window_started_at timestamptz NOT NULL,
  locked_until      timestamptz
);

-- secret_stored / pending_secret_stored hold the AES-256-GCM
-- ciphertext (or documented plain: form when no key configured);
-- never plaintext TOTP secrets beyond that documented form.
CREATE TABLE auth_mfa (
  user_id               text PRIMARY KEY REFERENCES users(id),
  secret_stored         text,
  pending_secret_stored text,
  enabled               boolean NOT NULL DEFAULT false,
  last_counter          bigint,
  created_at            timestamptz NOT NULL,
  enabled_at            timestamptz
);

-- Recovery codes are stored only as SHA-256 hashes, single-use.
CREATE TABLE auth_mfa_recovery (
  user_id   text NOT NULL REFERENCES users(id),
  code_hash text NOT NULL,
  used_at   timestamptz,
  PRIMARY KEY (user_id, code_hash)
);
CREATE INDEX idx_auth_mfa_recovery_user ON auth_mfa_recovery (user_id);

-- ----------------------------------------------------------------
-- Drift on existing 001 tables: orders columns added in Waves 2/4
-- (order_number human sequence, branch lookup) and the Wave 6-8
-- generated columns + composite indexes.
-- ----------------------------------------------------------------

ALTER TABLE orders ADD COLUMN order_number bigint;
ALTER TABLE orders ADD COLUMN branch_id text REFERENCES merchant_branches(id);
CREATE UNIQUE INDEX idx_orders_merchant_order_number
  ON orders (merchant_id, order_number) WHERE order_number IS NOT NULL;
CREATE INDEX idx_orders_merchant_branch ON orders (merchant_id, branch_id);

-- Generated columns (SQLite VIRTUAL -> PostgreSQL STORED).
ALTER TABLE orders ADD COLUMN driver_id text
  GENERATED ALWAYS AS (payload->>'driverId') STORED;
ALTER TABLE orders ADD COLUMN created_at text
  GENERATED ALWAYS AS (payload->>'createdAt') STORED;
ALTER TABLE orders ADD COLUMN sla_due_at text
  GENERATED ALWAYS AS (payload->>'slaDueAt') STORED;
ALTER TABLE orders ADD COLUMN zone_id text
  GENERATED ALWAYS AS (payload->>'zoneId') STORED;
ALTER TABLE order_events ADD COLUMN to_status text
  GENERATED ALWAYS AS (payload->>'toStatus') STORED;
ALTER TABLE order_events ADD COLUMN event_at text
  GENERATED ALWAYS AS (payload->>'at') STORED;
ALTER TABLE order_events ADD COLUMN actor_id text
  GENERATED ALWAYS AS (payload->>'actorId') STORED;
ALTER TABLE notifications ADD COLUMN order_id text
  GENERATED ALWAYS AS (payload->>'orderId') STORED;
ALTER TABLE notifications ADD COLUMN next_attempt_at text
  GENERATED ALWAYS AS (payload->>'nextAttemptAt') STORED;
ALTER TABLE notifications ADD COLUMN due_at text
  GENERATED ALWAYS AS (COALESCE(payload->>'nextAttemptAt', '1970-01-01T00:00:00.000Z')) STORED;
ALTER TABLE notifications ADD COLUMN created_at text
  GENERATED ALWAYS AS (payload->>'createdAt') STORED;
ALTER TABLE webhook_deliveries ADD COLUMN next_attempt_at text
  GENERATED ALWAYS AS (payload->>'nextAttemptAt') STORED;
ALTER TABLE webhook_deliveries ADD COLUMN due_at text
  GENERATED ALWAYS AS (COALESCE(payload->>'nextAttemptAt', '1970-01-01T00:00:00.000Z')) STORED;
ALTER TABLE webhook_deliveries ADD COLUMN created_at text
  GENERATED ALWAYS AS (payload->>'createdAt') STORED;
ALTER TABLE cod_handovers ADD COLUMN handover_at text
  GENERATED ALWAYS AS (payload->>'at') STORED;
ALTER TABLE cod_handovers ADD COLUMN ack_status text
  GENERATED ALWAYS AS (COALESCE(payload->>'ackStatus', 'pending')) STORED;
ALTER TABLE cod_handovers ADD COLUMN source_key text
  GENERATED ALWAYS AS (COALESCE(payload->>'sourceKey', 'cod_handover:' || id)) STORED;
ALTER TABLE cod_collections ADD COLUMN collection_at text
  GENERATED ALWAYS AS (payload->>'at') STORED;
ALTER TABLE cod_collections ADD COLUMN source_key text
  GENERATED ALWAYS AS (COALESCE(payload->>'sourceKey', 'cod_collection:' || id)) STORED;
ALTER TABLE audit_entries ADD COLUMN actor_id text
  GENERATED ALWAYS AS (payload->>'actorId') STORED;
ALTER TABLE audit_entries ADD COLUMN action text
  GENERATED ALWAYS AS (payload->>'action') STORED;
ALTER TABLE audit_entries ADD COLUMN order_id text
  GENERATED ALWAYS AS (payload->>'orderId') STORED;
ALTER TABLE audit_entries ADD COLUMN driver_id text
  GENERATED ALWAYS AS (payload->>'driverId') STORED;
ALTER TABLE audit_entries ADD COLUMN audit_at text
  GENERATED ALWAYS AS (payload->>'at') STORED;
ALTER TABLE invoices ADD COLUMN created_at text
  GENERATED ALWAYS AS (payload->>'createdAt') STORED;
ALTER TABLE invoices ADD COLUMN due_at text
  GENERATED ALWAYS AS (payload->>'dueAt') STORED;
ALTER TABLE order_returns ADD COLUMN driver_id text
  GENERATED ALWAYS AS (payload->>'driverId') STORED;
ALTER TABLE order_returns ADD COLUMN created_at text
  GENERATED ALWAYS AS (payload->>'createdAt') STORED;
ALTER TABLE order_returns ADD COLUMN received_back_at text
  GENERATED ALWAYS AS (payload->>'receivedBackAt') STORED;
ALTER TABLE cash_adjustments ADD COLUMN adjustment_at text
  GENERATED ALWAYS AS (payload->>'at') STORED;
ALTER TABLE cash_adjustments ADD COLUMN source_key text
  GENERATED ALWAYS AS (COALESCE(payload->>'sourceKey', 'cash_adjustment:' || id)) STORED;
ALTER TABLE debt_collections ADD COLUMN debt_at text
  GENERATED ALWAYS AS (payload->>'at') STORED;
ALTER TABLE debt_collections ADD COLUMN collected_by text
  GENERATED ALWAYS AS (payload->>'collectedBy') STORED;
ALTER TABLE debt_collections ADD COLUMN driver_id text
  GENERATED ALWAYS AS (payload->>'driverId') STORED;
ALTER TABLE debt_collections ADD COLUMN source_key text
  GENERATED ALWAYS AS (COALESCE(payload->>'sourceKey', 'debt_collection:' || id)) STORED;
ALTER TABLE debt_write_offs ADD COLUMN writeoff_at text
  GENERATED ALWAYS AS (payload->>'at') STORED;
ALTER TABLE debt_write_offs ADD COLUMN source_key text
  GENERATED ALWAYS AS (COALESCE(payload->>'sourceKey', 'debt_write_off:' || id)) STORED;

-- Wave 8 money source-key uniqueness per merchant (cross-table
-- uniqueness stays a service-layer check, as in SQLite).
CREATE UNIQUE INDEX idx_cod_collections_merchant_source
  ON cod_collections (merchant_id, source_key);
CREATE UNIQUE INDEX idx_cod_handovers_merchant_source
  ON cod_handovers (merchant_id, source_key);
CREATE UNIQUE INDEX idx_cash_adjustments_merchant_source
  ON cash_adjustments (merchant_id, source_key);
CREATE UNIQUE INDEX idx_debt_collections_merchant_source
  ON debt_collections (merchant_id, source_key);
CREATE UNIQUE INDEX idx_debt_write_offs_merchant_source
  ON debt_write_offs (merchant_id, source_key);
CREATE UNIQUE INDEX idx_driver_earnings_merchant_source
  ON driver_earnings (merchant_id, source_key);

-- Wave 6/7 composite hot-path indexes, mirroring SQLite names.
CREATE INDEX idx_orders_merchant_seq ON orders (merchant_id, seq);
CREATE INDEX idx_orders_merchant_status_seq ON orders (merchant_id, status, seq);
CREATE INDEX idx_orders_merchant_driver_seq ON orders (merchant_id, driver_id, seq);
CREATE INDEX idx_orders_merchant_driver_status_seq ON orders (merchant_id, driver_id, status, seq);
CREATE INDEX idx_orders_merchant_created_seq ON orders (merchant_id, created_at, seq);
CREATE INDEX idx_orders_merchant_status_created ON orders (merchant_id, status, created_at, seq);
CREATE INDEX idx_orders_status_sla ON orders (status, sla_due_at, seq);
CREATE INDEX idx_order_events_merchant_seq ON order_events (merchant_id, seq);
CREATE INDEX idx_order_events_order_seq ON order_events (merchant_id, order_id, seq);
CREATE INDEX idx_order_events_merchant_status_at ON order_events (merchant_id, to_status, event_at, seq);
CREATE INDEX idx_notifications_merchant_status_seq ON notifications (merchant_id, status, seq);
CREATE INDEX idx_notifications_pending_due ON notifications (status, due_at, seq);
CREATE INDEX idx_notifications_merchant_order_seq ON notifications (merchant_id, order_id, seq);
CREATE INDEX idx_webhook_deliveries_pending_due ON webhook_deliveries (status, due_at, seq);
CREATE INDEX idx_webhook_deliveries_merchant_seq ON webhook_deliveries (merchant_id, seq);
CREATE INDEX idx_webhook_deliveries_endpoint_status ON webhook_deliveries (endpoint_id, status, seq);
CREATE INDEX idx_cod_handovers_merchant_seq ON cod_handovers (merchant_id, seq);
CREATE INDEX idx_cod_handovers_driver_seq ON cod_handovers (merchant_id, driver_id, seq);
CREATE INDEX idx_cod_handovers_merchant_ack_seq ON cod_handovers (merchant_id, ack_status, seq);
CREATE INDEX idx_cod_collections_merchant_seq ON cod_collections (merchant_id, seq);
CREATE INDEX idx_cod_collections_driver_seq ON cod_collections (merchant_id, driver_id, seq);
CREATE INDEX idx_cod_collections_order_seq ON cod_collections (merchant_id, order_id, seq);
CREATE INDEX idx_audit_merchant_seq ON audit_entries (merchant_id, seq);
CREATE INDEX idx_audit_merchant_at_seq ON audit_entries (merchant_id, audit_at, seq);
CREATE INDEX idx_audit_merchant_action_seq ON audit_entries (merchant_id, action, seq);
CREATE INDEX idx_audit_order_seq ON audit_entries (merchant_id, order_id, seq);
CREATE INDEX idx_invoices_merchant_seq ON invoices (merchant_id, seq);
CREATE INDEX idx_invoices_merchant_status_seq ON invoices (merchant_id, status, seq);
CREATE INDEX idx_invoices_status_due ON invoices (status, due_at, seq);
CREATE INDEX idx_order_returns_merchant_seq ON order_returns (merchant_id, seq);
CREATE INDEX idx_order_returns_merchant_status_seq ON order_returns (merchant_id, status, seq);
CREATE INDEX idx_order_returns_order_seq ON order_returns (merchant_id, order_id, seq);
CREATE INDEX idx_driver_earnings_merchant_seq ON driver_earnings (merchant_id, seq);
CREATE INDEX idx_driver_earnings_driver_at ON driver_earnings (merchant_id, driver_id, earning_at, seq);
CREATE INDEX idx_checkout_sessions_merchant_invoice ON checkout_sessions (merchant_id, invoice_id, seq);
CREATE INDEX idx_checkout_sessions_status_expiry ON checkout_sessions (session_status, expires_at, seq);
CREATE INDEX idx_payment_events_merchant_received ON payment_events (merchant_id, received_at, seq);
CREATE INDEX idx_users_merchant_seq ON users (merchant_id, seq);
CREATE INDEX idx_drivers_merchant_seq ON drivers (merchant_id, seq);
CREATE INDEX idx_cod_collections_merchant_at ON cod_collections (merchant_id, collection_at, seq);
CREATE INDEX idx_cod_handovers_merchant_at ON cod_handovers (merchant_id, handover_at, seq);
CREATE INDEX idx_cash_adjustments_merchant_at ON cash_adjustments (merchant_id, adjustment_at, seq);
CREATE INDEX idx_debt_collections_merchant_at ON debt_collections (merchant_id, debt_at, seq);
CREATE INDEX idx_debt_write_offs_merchant_at ON debt_write_offs (merchant_id, writeoff_at, seq);
CREATE INDEX idx_order_returns_merchant_created ON order_returns (merchant_id, created_at, seq);

-- ----------------------------------------------------------------
-- Row Level Security: enabled + FORCED on every new table, same
-- patterns as 001 (tenant / system_only / platform-global).
-- ----------------------------------------------------------------
ALTER TABLE zones ENABLE ROW LEVEL SECURITY;
ALTER TABLE zones FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON zones
  USING (merchant_id = current_setting('app.merchant_id', true)
         OR current_setting('app.platform_admin', true) = 'on')
  WITH CHECK (merchant_id = current_setting('app.merchant_id', true)
         OR current_setting('app.platform_admin', true) = 'on');
ALTER TABLE credit_notes ENABLE ROW LEVEL SECURITY;
ALTER TABLE credit_notes FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON credit_notes
  USING (merchant_id = current_setting('app.merchant_id', true)
         OR current_setting('app.platform_admin', true) = 'on')
  WITH CHECK (merchant_id = current_setting('app.merchant_id', true)
         OR current_setting('app.platform_admin', true) = 'on');
ALTER TABLE data_requests ENABLE ROW LEVEL SECURITY;
ALTER TABLE data_requests FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON data_requests
  USING (merchant_id = current_setting('app.merchant_id', true)
         OR current_setting('app.platform_admin', true) = 'on')
  WITH CHECK (merchant_id = current_setting('app.merchant_id', true)
         OR current_setting('app.platform_admin', true) = 'on');
ALTER TABLE pricing_policies ENABLE ROW LEVEL SECURITY;
ALTER TABLE pricing_policies FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON pricing_policies
  USING (merchant_id = current_setting('app.merchant_id', true)
         OR current_setting('app.platform_admin', true) = 'on')
  WITH CHECK (merchant_id = current_setting('app.merchant_id', true)
         OR current_setting('app.platform_admin', true) = 'on');
ALTER TABLE driver_earnings ENABLE ROW LEVEL SECURITY;
ALTER TABLE driver_earnings FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON driver_earnings
  USING (merchant_id = current_setting('app.merchant_id', true)
         OR current_setting('app.platform_admin', true) = 'on')
  WITH CHECK (merchant_id = current_setting('app.merchant_id', true)
         OR current_setting('app.platform_admin', true) = 'on');
ALTER TABLE checkout_sessions ENABLE ROW LEVEL SECURITY;
ALTER TABLE checkout_sessions FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON checkout_sessions
  USING (merchant_id = current_setting('app.merchant_id', true)
         OR current_setting('app.platform_admin', true) = 'on')
  WITH CHECK (merchant_id = current_setting('app.merchant_id', true)
         OR current_setting('app.platform_admin', true) = 'on');
ALTER TABLE payment_refunds ENABLE ROW LEVEL SECURITY;
ALTER TABLE payment_refunds FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON payment_refunds
  USING (merchant_id = current_setting('app.merchant_id', true)
         OR current_setting('app.platform_admin', true) = 'on')
  WITH CHECK (merchant_id = current_setting('app.merchant_id', true)
         OR current_setting('app.platform_admin', true) = 'on');
ALTER TABLE financial_period_closes ENABLE ROW LEVEL SECURITY;
ALTER TABLE financial_period_closes FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON financial_period_closes
  USING (merchant_id = current_setting('app.merchant_id', true)
         OR current_setting('app.platform_admin', true) = 'on')
  WITH CHECK (merchant_id = current_setting('app.merchant_id', true)
         OR current_setting('app.platform_admin', true) = 'on');
ALTER TABLE merchant_branches ENABLE ROW LEVEL SECURITY;
ALTER TABLE merchant_branches FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON merchant_branches
  USING (merchant_id = current_setting('app.merchant_id', true)
         OR current_setting('app.platform_admin', true) = 'on')
  WITH CHECK (merchant_id = current_setting('app.merchant_id', true)
         OR current_setting('app.platform_admin', true) = 'on');
ALTER TABLE customer_addresses ENABLE ROW LEVEL SECURITY;
ALTER TABLE customer_addresses FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON customer_addresses
  USING (merchant_id = current_setting('app.merchant_id', true)
         OR current_setting('app.platform_admin', true) = 'on')
  WITH CHECK (merchant_id = current_setting('app.merchant_id', true)
         OR current_setting('app.platform_admin', true) = 'on');
ALTER TABLE recurring_templates ENABLE ROW LEVEL SECURITY;
ALTER TABLE recurring_templates FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON recurring_templates
  USING (merchant_id = current_setting('app.merchant_id', true)
         OR current_setting('app.platform_admin', true) = 'on')
  WITH CHECK (merchant_id = current_setting('app.merchant_id', true)
         OR current_setting('app.platform_admin', true) = 'on');
ALTER TABLE driver_shifts ENABLE ROW LEVEL SECURITY;
ALTER TABLE driver_shifts FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON driver_shifts
  USING (merchant_id = current_setting('app.merchant_id', true)
         OR current_setting('app.platform_admin', true) = 'on')
  WITH CHECK (merchant_id = current_setting('app.merchant_id', true)
         OR current_setting('app.platform_admin', true) = 'on');
ALTER TABLE vehicles ENABLE ROW LEVEL SECURITY;
ALTER TABLE vehicles FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON vehicles
  USING (merchant_id = current_setting('app.merchant_id', true)
         OR current_setting('app.platform_admin', true) = 'on')
  WITH CHECK (merchant_id = current_setting('app.merchant_id', true)
         OR current_setting('app.platform_admin', true) = 'on');
ALTER TABLE inbox_alerts ENABLE ROW LEVEL SECURITY;
ALTER TABLE inbox_alerts FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON inbox_alerts
  USING (merchant_id = current_setting('app.merchant_id', true)
         OR current_setting('app.platform_admin', true) = 'on')
  WITH CHECK (merchant_id = current_setting('app.merchant_id', true)
         OR current_setting('app.platform_admin', true) = 'on');
ALTER TABLE saved_filters ENABLE ROW LEVEL SECURITY;
ALTER TABLE saved_filters FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON saved_filters
  USING (merchant_id = current_setting('app.merchant_id', true)
         OR current_setting('app.platform_admin', true) = 'on')
  WITH CHECK (merchant_id = current_setting('app.merchant_id', true)
         OR current_setting('app.platform_admin', true) = 'on');
ALTER TABLE usage_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE usage_events FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON usage_events
  USING (merchant_id = current_setting('app.merchant_id', true)
         OR current_setting('app.platform_admin', true) = 'on')
  WITH CHECK (merchant_id = current_setting('app.merchant_id', true)
         OR current_setting('app.platform_admin', true) = 'on');
ALTER TABLE sync_conflicts ENABLE ROW LEVEL SECURITY;
ALTER TABLE sync_conflicts FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON sync_conflicts
  USING (merchant_id = current_setting('app.merchant_id', true)
         OR current_setting('app.platform_admin', true) = 'on')
  WITH CHECK (merchant_id = current_setting('app.merchant_id', true)
         OR current_setting('app.platform_admin', true) = 'on');
ALTER TABLE geofence_arrivals ENABLE ROW LEVEL SECURITY;
ALTER TABLE geofence_arrivals FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON geofence_arrivals
  USING (merchant_id = current_setting('app.merchant_id', true)
         OR current_setting('app.platform_admin', true) = 'on')
  WITH CHECK (merchant_id = current_setting('app.merchant_id', true)
         OR current_setting('app.platform_admin', true) = 'on');
ALTER TABLE driver_location_pings ENABLE ROW LEVEL SECURITY;
ALTER TABLE driver_location_pings FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON driver_location_pings
  USING (merchant_id = current_setting('app.merchant_id', true)
         OR current_setting('app.platform_admin', true) = 'on')
  WITH CHECK (merchant_id = current_setting('app.merchant_id', true)
         OR current_setting('app.platform_admin', true) = 'on');
-- Consumer inbox: merchant reads its matched entries (NULL
-- merchant = unmatched, platform/system only); only
-- platform/system (inbound consumer) writes.
ALTER TABLE consumer_inbox ENABLE ROW LEVEL SECURITY;
ALTER TABLE consumer_inbox FORCE ROW LEVEL SECURITY;
CREATE POLICY consumer_inbox_isolation ON consumer_inbox
  USING ((merchant_id IS NOT NULL
          AND merchant_id = current_setting('app.merchant_id', true))
         OR current_setting('app.platform_admin', true) = 'on'
         OR current_setting('app.system', true) = 'on')
  WITH CHECK (current_setting('app.platform_admin', true) = 'on'
         OR current_setting('app.system', true) = 'on');

-- Payment events: merchant reads its own (generated merchant_id;
-- NULL = unmatched, platform/system only), only platform/system
-- (provider ingestion) writes.
ALTER TABLE payment_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE payment_events FORCE ROW LEVEL SECURITY;
CREATE POLICY payment_events_isolation ON payment_events
  USING ((merchant_id IS NOT NULL
          AND merchant_id = current_setting('app.merchant_id', true))
         OR current_setting('app.platform_admin', true) = 'on'
         OR current_setting('app.system', true) = 'on')
  WITH CHECK (current_setting('app.platform_admin', true) = 'on'
         OR current_setting('app.system', true) = 'on');

-- Feature flags: global config. Any established context (tenant,
-- platform, or system) may read for evaluation; only platform
-- writes. No context = no rows (fail-closed), unlike plans.
ALTER TABLE feature_flags ENABLE ROW LEVEL SECURITY;
ALTER TABLE feature_flags FORCE ROW LEVEL SECURITY;
CREATE POLICY feature_flags_read ON feature_flags FOR SELECT
  USING (current_setting('app.merchant_id', true) IS NOT NULL
         OR current_setting('app.platform_admin', true) = 'on'
         OR current_setting('app.system', true) = 'on');
CREATE POLICY feature_flags_insert ON feature_flags FOR INSERT
  WITH CHECK (current_setting('app.platform_admin', true) = 'on');
CREATE POLICY feature_flags_update ON feature_flags FOR UPDATE
  USING (current_setting('app.platform_admin', true) = 'on')
  WITH CHECK (current_setting('app.platform_admin', true) = 'on');
CREATE POLICY feature_flags_delete ON feature_flags FOR DELETE
  USING (current_setting('app.platform_admin', true) = 'on');

ALTER TABLE auth_login_lockout ENABLE ROW LEVEL SECURITY;
ALTER TABLE auth_login_lockout FORCE ROW LEVEL SECURITY;
CREATE POLICY system_only ON auth_login_lockout
  USING (current_setting('app.system', true) = 'on'
         OR current_setting('app.platform_admin', true) = 'on')
  WITH CHECK (current_setting('app.system', true) = 'on'
         OR current_setting('app.platform_admin', true) = 'on');
ALTER TABLE auth_mfa ENABLE ROW LEVEL SECURITY;
ALTER TABLE auth_mfa FORCE ROW LEVEL SECURITY;
CREATE POLICY system_only ON auth_mfa
  USING (current_setting('app.system', true) = 'on'
         OR current_setting('app.platform_admin', true) = 'on')
  WITH CHECK (current_setting('app.system', true) = 'on'
         OR current_setting('app.platform_admin', true) = 'on');
ALTER TABLE auth_mfa_recovery ENABLE ROW LEVEL SECURITY;
ALTER TABLE auth_mfa_recovery FORCE ROW LEVEL SECURITY;
CREATE POLICY system_only ON auth_mfa_recovery
  USING (current_setting('app.system', true) = 'on'
         OR current_setting('app.platform_admin', true) = 'on')
  WITH CHECK (current_setting('app.system', true) = 'on'
         OR current_setting('app.platform_admin', true) = 'on');

-- Grants: app role gets DML only on the new tables (no DDL, no
-- ownership), matching 001. Sequences: identity seq columns.
REVOKE ALL ON zones, credit_notes, data_requests, pricing_policies, driver_earnings, checkout_sessions, payment_refunds, financial_period_closes, merchant_branches, customer_addresses, recurring_templates, driver_shifts, vehicles, inbox_alerts, saved_filters, usage_events, sync_conflicts, geofence_arrivals, driver_location_pings, consumer_inbox, payment_events, feature_flags, auth_login_lockout, auth_mfa, auth_mfa_recovery FROM PUBLIC;
GRANT SELECT, INSERT, UPDATE, DELETE ON zones, credit_notes, data_requests, pricing_policies, driver_earnings, checkout_sessions, payment_refunds, financial_period_closes, merchant_branches, customer_addresses, recurring_templates, driver_shifts, vehicles, inbox_alerts, saved_filters, usage_events, sync_conflicts, geofence_arrivals, driver_location_pings, consumer_inbox, payment_events, feature_flags, auth_login_lockout, auth_mfa, auth_mfa_recovery
  TO logistics_app;
GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO logistics_app;

INSERT INTO schema_migrations (version, name)
VALUES (2, '002_wave9_tables')
ON CONFLICT (version) DO NOTHING;

COMMIT;
