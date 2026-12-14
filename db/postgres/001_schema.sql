-- 001_schema.sql — PostgreSQL schema + RLS (G-16/G-24, Wave 2)
--
-- STATUS, honestly: this is the schema, NOT a running PostgreSQL
-- deployment. There is no PG driver/repository in the codebase yet
-- (zero-dependency rule; adding a driver is an owner decision) and
-- DATABASE_URL=postgres:// is refused at startup. SQLite remains
-- the live store. This file is reviewed SQL ready for that step;
-- it has NOT been executed against a live PostgreSQL in this
-- environment (none available) — first run must be on a scratch
-- database with the checks in db/postgres/README.md.
--
-- Shape mirrors the SQLite store exactly (packages/domain/src/
-- sqlite-repository.ts + apps/api/src/auth.ts + idempotency_keys):
-- key/tenant columns are real columns, the full entity is JSONB
-- payload, seq preserves insertion order. That makes the future
-- data migration a payload copy with FK/CHECK validation, and
-- keeps the Repository interface unchanged. Normalizing payload
-- fields into columns is a later, separate migration (002+).
--
-- Tenant isolation (BR-001) is enforced twice: service layer
-- (existing) + RLS here. The app sets per-transaction:
--   SET LOCAL app.merchant_id = '<merchant id>';
-- Platform/admin and auth-store work sets instead:
--   SET LOCAL app.platform_admin = 'on';   -- or app.system='on'
-- current_setting(..., true) returns NULL when unset, so a
-- connection that forgets to set context sees NO tenant rows
-- (fail-closed), never all rows.

BEGIN;

-- Migration registry (G-24): numbered, forward-only. The runner
-- (future) records name+checksum here and refuses out-of-order or
-- edited migrations. Rollback = compensating migration or restore
-- from backup; there are no down-migrations by policy (README).
CREATE TABLE schema_migrations (
  version     integer PRIMARY KEY,
  name        text NOT NULL,
  checksum    text,
  applied_at  timestamptz NOT NULL DEFAULT now()
);

-- Roles: app role is subject to RLS (no BYPASSRLS, not owner).
-- The connecting login user must be a member of logistics_app and
-- must NOT own the tables, or FORCE RLS is the only thing standing
-- between it and cross-tenant reads (FORCE is set below anyway).
DO $$
BEGIN
  IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'logistics_app') THEN
    CREATE ROLE logistics_app NOLOGIN;
  END IF;
  IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'logistics_migrator') THEN
    CREATE ROLE logistics_migrator NOLOGIN;
  END IF;
END
$$;

-- Merchants: the tenant root. id is the merchant_id everywhere.
CREATE TABLE merchants (
  seq     bigint GENERATED ALWAYS AS IDENTITY,
  id      text PRIMARY KEY,
  payload jsonb NOT NULL CHECK (jsonb_typeof(payload) = 'object')
);

CREATE TABLE plans (
  seq     bigint GENERATED ALWAYS AS IDENTITY,
  id      text PRIMARY KEY,
  slug    text NOT NULL UNIQUE,
  payload jsonb NOT NULL CHECK (jsonb_typeof(payload) = 'object')
);


CREATE TABLE users (
  seq     bigint GENERATED ALWAYS AS IDENTITY,
  id      text PRIMARY KEY,
  merchant_id text REFERENCES merchants(id), role text NOT NULL, email text,
  payload jsonb NOT NULL CHECK (jsonb_typeof(payload) = 'object'),
  CHECK (role IN ('platform_admin','merchant_manager','merchant_staff','driver'))
);
CREATE INDEX idx_users_merchant ON users (merchant_id);
CREATE INDEX idx_users_email ON users (email);
CREATE INDEX idx_users_role ON users (role);

CREATE TABLE drivers (
  seq     bigint GENERATED ALWAYS AS IDENTITY,
  id      text PRIMARY KEY,
  merchant_id text NOT NULL REFERENCES merchants(id), user_id text NOT NULL UNIQUE REFERENCES users(id),
  payload jsonb NOT NULL CHECK (jsonb_typeof(payload) = 'object')
);
CREATE INDEX idx_drivers_merchant ON drivers (merchant_id);

CREATE TABLE orders (
  seq     bigint GENERATED ALWAYS AS IDENTITY,
  id      text PRIMARY KEY,
  merchant_id text NOT NULL REFERENCES merchants(id), status text NOT NULL, tracking_token text NOT NULL UNIQUE, external_ref text,
  payload jsonb NOT NULL CHECK (jsonb_typeof(payload) = 'object'),
  CHECK (status IN ('new','assigned','picked_up','in_transit','delivered','failed','returned','cancelled'))
);
CREATE UNIQUE INDEX idx_orders_merchant_external_ref ON orders (merchant_id, external_ref) WHERE external_ref IS NOT NULL;
CREATE INDEX idx_orders_merchant_status ON orders (merchant_id, status);

CREATE TABLE order_events (
  seq     bigint GENERATED ALWAYS AS IDENTITY,
  id      text PRIMARY KEY,
  merchant_id text NOT NULL REFERENCES merchants(id), order_id text NOT NULL REFERENCES orders(id),
  payload jsonb NOT NULL CHECK (jsonb_typeof(payload) = 'object')
);
CREATE INDEX idx_order_events_order ON order_events (merchant_id, order_id);

CREATE TABLE proofs_of_delivery (
  seq     bigint GENERATED ALWAYS AS IDENTITY,
  id      text PRIMARY KEY,
  merchant_id text NOT NULL REFERENCES merchants(id), order_id text NOT NULL REFERENCES orders(id),
  payload jsonb NOT NULL CHECK (jsonb_typeof(payload) = 'object')
);
CREATE INDEX idx_proofs_order ON proofs_of_delivery (merchant_id, order_id);

CREATE TABLE cod_collections (
  seq     bigint GENERATED ALWAYS AS IDENTITY,
  id      text PRIMARY KEY,
  merchant_id text NOT NULL REFERENCES merchants(id), driver_id text NOT NULL REFERENCES drivers(id), order_id text NOT NULL REFERENCES orders(id),
  payload jsonb NOT NULL CHECK (jsonb_typeof(payload) = 'object')
);
CREATE INDEX idx_cod_collections_driver ON cod_collections (merchant_id, driver_id);

CREATE TABLE notifications (
  seq     bigint GENERATED ALWAYS AS IDENTITY,
  id      text PRIMARY KEY,
  merchant_id text NOT NULL REFERENCES merchants(id), status text NOT NULL,
  payload jsonb NOT NULL CHECK (jsonb_typeof(payload) = 'object'),
  CHECK (status IN ('pending','sent','failed'))
);
CREATE INDEX idx_notifications_merchant ON notifications (merchant_id, status);
CREATE INDEX idx_notifications_pending ON notifications (status) WHERE status = 'pending';

CREATE TABLE cod_handovers (
  seq     bigint GENERATED ALWAYS AS IDENTITY,
  id      text PRIMARY KEY,
  merchant_id text NOT NULL REFERENCES merchants(id), driver_id text NOT NULL REFERENCES drivers(id),
  payload jsonb NOT NULL CHECK (jsonb_typeof(payload) = 'object')
);
CREATE INDEX idx_cod_handovers_driver ON cod_handovers (merchant_id, driver_id);

CREATE TABLE order_returns (
  seq     bigint GENERATED ALWAYS AS IDENTITY,
  id      text PRIMARY KEY,
  merchant_id text NOT NULL REFERENCES merchants(id), order_id text NOT NULL REFERENCES orders(id), status text NOT NULL,
  payload jsonb NOT NULL CHECK (jsonb_typeof(payload) = 'object'),
  CHECK (status IN ('pending','confirmed'))
);
CREATE INDEX idx_order_returns_merchant ON order_returns (merchant_id);

CREATE TABLE audit_entries (
  seq     bigint GENERATED ALWAYS AS IDENTITY,
  id      text PRIMARY KEY,
  merchant_id text REFERENCES merchants(id),
  payload jsonb NOT NULL CHECK (jsonb_typeof(payload) = 'object')
);
CREATE INDEX idx_audit_entries_merchant ON audit_entries (merchant_id);

CREATE TABLE subscriptions (
  seq     bigint GENERATED ALWAYS AS IDENTITY,
  id      text PRIMARY KEY,
  merchant_id text NOT NULL UNIQUE REFERENCES merchants(id), status text NOT NULL,
  payload jsonb NOT NULL CHECK (jsonb_typeof(payload) = 'object'),
  CHECK (status IN ('trial','active','past_due','cancelled'))
);
CREATE INDEX idx_subscriptions_status ON subscriptions (status);

CREATE TABLE invoices (
  seq     bigint GENERATED ALWAYS AS IDENTITY,
  id      text PRIMARY KEY,
  merchant_id text NOT NULL REFERENCES merchants(id), status text NOT NULL, number text NOT NULL UNIQUE,
  payload jsonb NOT NULL CHECK (jsonb_typeof(payload) = 'object'),
  CHECK (status IN ('draft','issued','paid','void'))
);
CREATE INDEX idx_invoices_merchant ON invoices (merchant_id, status);

CREATE TABLE api_keys (
  seq     bigint GENERATED ALWAYS AS IDENTITY,
  id      text PRIMARY KEY,
  merchant_id text NOT NULL REFERENCES merchants(id), key_hash text NOT NULL UNIQUE,
  payload jsonb NOT NULL CHECK (jsonb_typeof(payload) = 'object')
);
CREATE INDEX idx_api_keys_merchant ON api_keys (merchant_id);

CREATE TABLE webhook_endpoints (
  seq     bigint GENERATED ALWAYS AS IDENTITY,
  id      text PRIMARY KEY,
  merchant_id text NOT NULL REFERENCES merchants(id),
  payload jsonb NOT NULL CHECK (jsonb_typeof(payload) = 'object')
);
CREATE INDEX idx_webhook_endpoints_merchant ON webhook_endpoints (merchant_id);

CREATE TABLE webhook_deliveries (
  seq     bigint GENERATED ALWAYS AS IDENTITY,
  id      text PRIMARY KEY,
  merchant_id text NOT NULL REFERENCES merchants(id), endpoint_id text NOT NULL REFERENCES webhook_endpoints(id), status text NOT NULL,
  payload jsonb NOT NULL CHECK (jsonb_typeof(payload) = 'object'),
  CHECK (status IN ('pending','delivered','failed'))
);
CREATE INDEX idx_webhook_deliveries_merchant ON webhook_deliveries (merchant_id);
CREATE INDEX idx_webhook_deliveries_pending ON webhook_deliveries (status) WHERE status = 'pending';

CREATE TABLE cash_adjustments (
  seq     bigint GENERATED ALWAYS AS IDENTITY,
  id      text PRIMARY KEY,
  merchant_id text NOT NULL REFERENCES merchants(id), driver_id text NOT NULL REFERENCES drivers(id),
  payload jsonb NOT NULL CHECK (jsonb_typeof(payload) = 'object')
);
CREATE INDEX idx_cash_adjustments_driver ON cash_adjustments (merchant_id, driver_id);

CREATE TABLE debt_collections (
  seq     bigint GENERATED ALWAYS AS IDENTITY,
  id      text PRIMARY KEY,
  merchant_id text NOT NULL REFERENCES merchants(id), order_id text NOT NULL REFERENCES orders(id),
  payload jsonb NOT NULL CHECK (jsonb_typeof(payload) = 'object')
);
CREATE INDEX idx_debt_collections_merchant ON debt_collections (merchant_id);

CREATE TABLE debt_write_offs (
  seq     bigint GENERATED ALWAYS AS IDENTITY,
  id      text PRIMARY KEY,
  merchant_id text NOT NULL REFERENCES merchants(id), order_id text NOT NULL REFERENCES orders(id),
  payload jsonb NOT NULL CHECK (jsonb_typeof(payload) = 'object')
);
CREATE INDEX idx_debt_write_offs_merchant ON debt_write_offs (merchant_id);

CREATE TABLE order_changes (
  seq     bigint GENERATED ALWAYS AS IDENTITY,
  id      text PRIMARY KEY,
  merchant_id text NOT NULL REFERENCES merchants(id), order_id text NOT NULL REFERENCES orders(id),
  payload jsonb NOT NULL CHECK (jsonb_typeof(payload) = 'object')
);
CREATE INDEX idx_order_changes_order ON order_changes (merchant_id, order_id);

-- Driver location: one row per driver (PK is driver_id, as SQLite).
CREATE TABLE driver_locations (
  driver_id   text PRIMARY KEY REFERENCES drivers(id),
  merchant_id text NOT NULL REFERENCES merchants(id),
  payload     jsonb NOT NULL CHECK (jsonb_typeof(payload) = 'object')
);
CREATE INDEX idx_driver_locations_merchant ON driver_locations (merchant_id);

-- Auth store (apps/api/src/auth.ts). Epoch-ms integers in SQLite
-- become timestamptz here; the future PG auth store converts.
-- Hashes only — no plaintext credential column exists.
CREATE TABLE auth_credentials (
  access_key_hash text PRIMARY KEY,
  user_id         text NOT NULL UNIQUE REFERENCES users(id),
  created_at      timestamptz,
  expires_at      timestamptz
);
CREATE TABLE auth_sessions (
  token_hash text PRIMARY KEY,
  user_id    text NOT NULL REFERENCES users(id),
  expires_at timestamptz NOT NULL,
  csrf_hash  text
);
CREATE INDEX idx_auth_sessions_user ON auth_sessions (user_id);
CREATE INDEX idx_auth_sessions_expiry ON auth_sessions (expires_at);
CREATE TABLE auth_passwords (
  user_id       text PRIMARY KEY REFERENCES users(id),
  password_hash text NOT NULL,
  updated_at    timestamptz NOT NULL
);
CREATE TABLE auth_tokens (
  token_hash text PRIMARY KEY,
  user_id    text NOT NULL REFERENCES users(id),
  purpose    text NOT NULL,
  expires_at timestamptz NOT NULL,
  used_at    timestamptz
);
CREATE INDEX idx_auth_tokens_user ON auth_tokens (user_id, purpose);
CREATE TABLE auth_email_outbox (
  id         bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  user_id    text NOT NULL REFERENCES users(id),
  purpose    text NOT NULL,
  status     text NOT NULL DEFAULT 'pending_provider',
  created_at timestamptz NOT NULL DEFAULT now()
);

-- Idempotency (server.ts): one stored response per actor+key.
CREATE TABLE idempotency_keys (
  actor_id     text NOT NULL,
  key          text NOT NULL,
  method       text NOT NULL,
  path         text NOT NULL,
  request_hash text NOT NULL,
  status       integer NOT NULL,
  response     jsonb NOT NULL,
  created_at   timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (actor_id, key)
);
CREATE INDEX idx_idempotency_created ON idempotency_keys (created_at);

-- ----------------------------------------------------------------
-- Row Level Security: enabled + FORCED on every tenant table.
-- Policy shape (tenant tables): row visible/writable iff
--   merchant_id = app.merchant_id  OR  app.platform_admin = 'on'
-- ----------------------------------------------------------------

ALTER TABLE users ENABLE ROW LEVEL SECURITY;
ALTER TABLE users FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON users
  USING (merchant_id = current_setting('app.merchant_id', true)
         OR id = current_setting('app.user_id', true)
         OR current_setting('app.platform_admin', true) = 'on'
         OR current_setting('app.system', true) = 'on')
  WITH CHECK (merchant_id = current_setting('app.merchant_id', true)
         OR current_setting('app.platform_admin', true) = 'on'
         OR current_setting('app.system', true) = 'on');
ALTER TABLE drivers ENABLE ROW LEVEL SECURITY;
ALTER TABLE drivers FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON drivers
  USING (merchant_id = current_setting('app.merchant_id', true)
         OR current_setting('app.platform_admin', true) = 'on')
  WITH CHECK (merchant_id = current_setting('app.merchant_id', true)
         OR current_setting('app.platform_admin', true) = 'on');
ALTER TABLE orders ENABLE ROW LEVEL SECURITY;
ALTER TABLE orders FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON orders
  USING (merchant_id = current_setting('app.merchant_id', true)
         OR current_setting('app.platform_admin', true) = 'on')
  WITH CHECK (merchant_id = current_setting('app.merchant_id', true)
         OR current_setting('app.platform_admin', true) = 'on');
ALTER TABLE order_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE order_events FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON order_events
  USING (merchant_id = current_setting('app.merchant_id', true)
         OR current_setting('app.platform_admin', true) = 'on')
  WITH CHECK (merchant_id = current_setting('app.merchant_id', true)
         OR current_setting('app.platform_admin', true) = 'on');
ALTER TABLE proofs_of_delivery ENABLE ROW LEVEL SECURITY;
ALTER TABLE proofs_of_delivery FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON proofs_of_delivery
  USING (merchant_id = current_setting('app.merchant_id', true)
         OR current_setting('app.platform_admin', true) = 'on')
  WITH CHECK (merchant_id = current_setting('app.merchant_id', true)
         OR current_setting('app.platform_admin', true) = 'on');
ALTER TABLE cod_collections ENABLE ROW LEVEL SECURITY;
ALTER TABLE cod_collections FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON cod_collections
  USING (merchant_id = current_setting('app.merchant_id', true)
         OR current_setting('app.platform_admin', true) = 'on')
  WITH CHECK (merchant_id = current_setting('app.merchant_id', true)
         OR current_setting('app.platform_admin', true) = 'on');
ALTER TABLE notifications ENABLE ROW LEVEL SECURITY;
ALTER TABLE notifications FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON notifications
  USING (merchant_id = current_setting('app.merchant_id', true)
         OR current_setting('app.platform_admin', true) = 'on')
  WITH CHECK (merchant_id = current_setting('app.merchant_id', true)
         OR current_setting('app.platform_admin', true) = 'on');
ALTER TABLE cod_handovers ENABLE ROW LEVEL SECURITY;
ALTER TABLE cod_handovers FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON cod_handovers
  USING (merchant_id = current_setting('app.merchant_id', true)
         OR current_setting('app.platform_admin', true) = 'on')
  WITH CHECK (merchant_id = current_setting('app.merchant_id', true)
         OR current_setting('app.platform_admin', true) = 'on');
ALTER TABLE order_returns ENABLE ROW LEVEL SECURITY;
ALTER TABLE order_returns FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON order_returns
  USING (merchant_id = current_setting('app.merchant_id', true)
         OR current_setting('app.platform_admin', true) = 'on')
  WITH CHECK (merchant_id = current_setting('app.merchant_id', true)
         OR current_setting('app.platform_admin', true) = 'on');
ALTER TABLE audit_entries ENABLE ROW LEVEL SECURITY;
ALTER TABLE audit_entries FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON audit_entries
  USING ((merchant_id IS NOT NULL
          AND merchant_id = current_setting('app.merchant_id', true))
         OR current_setting('app.platform_admin', true) = 'on')
  WITH CHECK ((merchant_id IS NOT NULL
          AND merchant_id = current_setting('app.merchant_id', true))
         OR current_setting('app.platform_admin', true) = 'on');
ALTER TABLE subscriptions ENABLE ROW LEVEL SECURITY;
ALTER TABLE subscriptions FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON subscriptions
  USING (merchant_id = current_setting('app.merchant_id', true)
         OR current_setting('app.platform_admin', true) = 'on')
  WITH CHECK (merchant_id = current_setting('app.merchant_id', true)
         OR current_setting('app.platform_admin', true) = 'on');
ALTER TABLE invoices ENABLE ROW LEVEL SECURITY;
ALTER TABLE invoices FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON invoices
  USING (merchant_id = current_setting('app.merchant_id', true)
         OR current_setting('app.platform_admin', true) = 'on')
  WITH CHECK (merchant_id = current_setting('app.merchant_id', true)
         OR current_setting('app.platform_admin', true) = 'on');
ALTER TABLE api_keys ENABLE ROW LEVEL SECURITY;
ALTER TABLE api_keys FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON api_keys
  USING (merchant_id = current_setting('app.merchant_id', true)
         OR current_setting('app.platform_admin', true) = 'on')
  WITH CHECK (merchant_id = current_setting('app.merchant_id', true)
         OR current_setting('app.platform_admin', true) = 'on');
ALTER TABLE webhook_endpoints ENABLE ROW LEVEL SECURITY;
ALTER TABLE webhook_endpoints FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON webhook_endpoints
  USING (merchant_id = current_setting('app.merchant_id', true)
         OR current_setting('app.platform_admin', true) = 'on')
  WITH CHECK (merchant_id = current_setting('app.merchant_id', true)
         OR current_setting('app.platform_admin', true) = 'on');
ALTER TABLE webhook_deliveries ENABLE ROW LEVEL SECURITY;
ALTER TABLE webhook_deliveries FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON webhook_deliveries
  USING (merchant_id = current_setting('app.merchant_id', true)
         OR current_setting('app.platform_admin', true) = 'on')
  WITH CHECK (merchant_id = current_setting('app.merchant_id', true)
         OR current_setting('app.platform_admin', true) = 'on');
ALTER TABLE cash_adjustments ENABLE ROW LEVEL SECURITY;
ALTER TABLE cash_adjustments FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON cash_adjustments
  USING (merchant_id = current_setting('app.merchant_id', true)
         OR current_setting('app.platform_admin', true) = 'on')
  WITH CHECK (merchant_id = current_setting('app.merchant_id', true)
         OR current_setting('app.platform_admin', true) = 'on');
ALTER TABLE debt_collections ENABLE ROW LEVEL SECURITY;
ALTER TABLE debt_collections FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON debt_collections
  USING (merchant_id = current_setting('app.merchant_id', true)
         OR current_setting('app.platform_admin', true) = 'on')
  WITH CHECK (merchant_id = current_setting('app.merchant_id', true)
         OR current_setting('app.platform_admin', true) = 'on');
ALTER TABLE debt_write_offs ENABLE ROW LEVEL SECURITY;
ALTER TABLE debt_write_offs FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON debt_write_offs
  USING (merchant_id = current_setting('app.merchant_id', true)
         OR current_setting('app.platform_admin', true) = 'on')
  WITH CHECK (merchant_id = current_setting('app.merchant_id', true)
         OR current_setting('app.platform_admin', true) = 'on');
ALTER TABLE order_changes ENABLE ROW LEVEL SECURITY;
ALTER TABLE order_changes FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON order_changes
  USING (merchant_id = current_setting('app.merchant_id', true)
         OR current_setting('app.platform_admin', true) = 'on')
  WITH CHECK (merchant_id = current_setting('app.merchant_id', true)
         OR current_setting('app.platform_admin', true) = 'on');
ALTER TABLE driver_locations ENABLE ROW LEVEL SECURITY;
ALTER TABLE driver_locations FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON driver_locations
  USING (merchant_id = current_setting('app.merchant_id', true)
         OR current_setting('app.platform_admin', true) = 'on')
  WITH CHECK (merchant_id = current_setting('app.merchant_id', true)
         OR current_setting('app.platform_admin', true) = 'on');

-- Merchants: a tenant sees only itself; platform sees all.
ALTER TABLE merchants ENABLE ROW LEVEL SECURITY;
ALTER TABLE merchants FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON merchants
  USING (id = current_setting('app.merchant_id', true)
         OR current_setting('app.platform_admin', true) = 'on'
         OR current_setting('app.system', true) = 'on')
  WITH CHECK (id = current_setting('app.merchant_id', true)
         OR current_setting('app.platform_admin', true) = 'on'
         OR current_setting('app.system', true) = 'on');

-- Plans: catalogue is world-readable to the app, writable only by
-- platform context.
ALTER TABLE plans ENABLE ROW LEVEL SECURITY;
ALTER TABLE plans FORCE ROW LEVEL SECURITY;
CREATE POLICY plans_read ON plans FOR SELECT USING (true);
CREATE POLICY plans_write ON plans FOR INSERT
  WITH CHECK (current_setting('app.platform_admin', true) = 'on');
CREATE POLICY plans_update ON plans FOR UPDATE
  USING (current_setting('app.platform_admin', true) = 'on')
  WITH CHECK (current_setting('app.platform_admin', true) = 'on');
CREATE POLICY plans_delete ON plans FOR DELETE
  USING (current_setting('app.platform_admin', true) = 'on');

-- Auth tables: no tenant column; only system/platform context
-- (the auth store runs before/without a merchant session).

ALTER TABLE auth_credentials ENABLE ROW LEVEL SECURITY;
ALTER TABLE auth_credentials FORCE ROW LEVEL SECURITY;
CREATE POLICY system_only ON auth_credentials
  USING (current_setting('app.system', true) = 'on'
         OR current_setting('app.platform_admin', true) = 'on')
  WITH CHECK (current_setting('app.system', true) = 'on'
         OR current_setting('app.platform_admin', true) = 'on');
ALTER TABLE auth_sessions ENABLE ROW LEVEL SECURITY;
ALTER TABLE auth_sessions FORCE ROW LEVEL SECURITY;
CREATE POLICY system_only ON auth_sessions
  USING (current_setting('app.system', true) = 'on'
         OR current_setting('app.platform_admin', true) = 'on')
  WITH CHECK (current_setting('app.system', true) = 'on'
         OR current_setting('app.platform_admin', true) = 'on');
ALTER TABLE auth_passwords ENABLE ROW LEVEL SECURITY;
ALTER TABLE auth_passwords FORCE ROW LEVEL SECURITY;
CREATE POLICY system_only ON auth_passwords
  USING (current_setting('app.system', true) = 'on'
         OR current_setting('app.platform_admin', true) = 'on')
  WITH CHECK (current_setting('app.system', true) = 'on'
         OR current_setting('app.platform_admin', true) = 'on');
ALTER TABLE auth_tokens ENABLE ROW LEVEL SECURITY;
ALTER TABLE auth_tokens FORCE ROW LEVEL SECURITY;
CREATE POLICY system_only ON auth_tokens
  USING (current_setting('app.system', true) = 'on'
         OR current_setting('app.platform_admin', true) = 'on')
  WITH CHECK (current_setting('app.system', true) = 'on'
         OR current_setting('app.platform_admin', true) = 'on');
ALTER TABLE auth_email_outbox ENABLE ROW LEVEL SECURITY;
ALTER TABLE auth_email_outbox FORCE ROW LEVEL SECURITY;
CREATE POLICY system_only ON auth_email_outbox
  USING (current_setting('app.system', true) = 'on'
         OR current_setting('app.platform_admin', true) = 'on')
  WITH CHECK (current_setting('app.system', true) = 'on'
         OR current_setting('app.platform_admin', true) = 'on');

-- Idempotency: an actor sees only its own stored responses.
ALTER TABLE idempotency_keys ENABLE ROW LEVEL SECURITY;
ALTER TABLE idempotency_keys FORCE ROW LEVEL SECURITY;
CREATE POLICY actor_isolation ON idempotency_keys
  USING (actor_id = current_setting('app.user_id', true)
         OR current_setting('app.platform_admin', true) = 'on'
         OR current_setting('app.system', true) = 'on')
  WITH CHECK (actor_id = current_setting('app.user_id', true)
         OR current_setting('app.platform_admin', true) = 'on'
         OR current_setting('app.system', true) = 'on');

-- Grants: app role gets DML only (no DDL, no ownership).
REVOKE ALL ON ALL TABLES IN SCHEMA public FROM PUBLIC;
GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public
  TO logistics_app;
GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO logistics_app;
-- schema_migrations is migrator territory; app may only read it.
REVOKE INSERT, UPDATE, DELETE ON schema_migrations FROM logistics_app;

INSERT INTO schema_migrations (version, name)
VALUES (1, '001_schema')
ON CONFLICT (version) DO NOTHING;

COMMIT;
