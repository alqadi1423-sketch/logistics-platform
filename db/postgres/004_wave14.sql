-- Wave 14: WhatsApp Cloud API adapter tables (daily-cap counter +
-- delivery-status records, created in apps/api/src/server.ts).
-- Forward-only; run once after 003.
-- Honest status: reviewed SQL only, no live PostgreSQL has run it.
--
-- Shape mirrors the SQLite DDL exactly (no payload/seq: these are
-- operational records, like the auth/idempotency tables in 001).
-- ISO-text timestamps in SQLite become timestamptz here;
-- scripts/export-postgres.mjs performs that conversion
-- (ISO_TIMESTAMPTZ_COLUMNS). The recipient number is stored only
-- as an HMAC hash; no message text, code, or secret column exists.
-- whatsapp_deliveries rows may be stubs from a status callback for
-- an unknown provider message id, so the merchant/order/
-- notification links are nullable.
BEGIN;

-- Platform-global daily send cap (one row per cap-timezone day,
-- YYYY-MM-DD); not a tenant table.
CREATE TABLE whatsapp_daily_usage (
  day            date PRIMARY KEY,
  count          integer NOT NULL DEFAULT 0 CHECK (count >= 0),
  cap_alerted_at timestamptz
);

CREATE TABLE whatsapp_deliveries (
  provider_message_id  text PRIMARY KEY,
  notification_id      text REFERENCES notifications(id),
  merchant_id          text REFERENCES merchants(id),
  order_id             text REFERENCES orders(id),
  recipient_phone_hash text,
  template_name        text,
  status               text NOT NULL
    CHECK (status IN ('sent','delivered','read','failed')),
  error_code           text,
  created_at           timestamptz NOT NULL,
  updated_at           timestamptz NOT NULL
);
CREATE INDEX idx_whatsapp_deliveries_merchant
  ON whatsapp_deliveries (merchant_id, created_at);
CREATE INDEX idx_whatsapp_deliveries_order
  ON whatsapp_deliveries (order_id);

-- RLS enabled + forced, 001/002 patterns: the cap counter is
-- system_only (notification worker); deliveries follow the
-- payment_events pattern (merchant reads its own matched rows,
-- only platform/system writes — provider ingestion + worker).
ALTER TABLE whatsapp_daily_usage ENABLE ROW LEVEL SECURITY;
ALTER TABLE whatsapp_daily_usage FORCE ROW LEVEL SECURITY;
CREATE POLICY system_only ON whatsapp_daily_usage
  USING (current_setting('app.system', true) = 'on'
         OR current_setting('app.platform_admin', true) = 'on')
  WITH CHECK (current_setting('app.system', true) = 'on'
         OR current_setting('app.platform_admin', true) = 'on');

ALTER TABLE whatsapp_deliveries ENABLE ROW LEVEL SECURITY;
ALTER TABLE whatsapp_deliveries FORCE ROW LEVEL SECURITY;
CREATE POLICY whatsapp_deliveries_isolation ON whatsapp_deliveries
  USING ((merchant_id IS NOT NULL
          AND merchant_id = current_setting('app.merchant_id', true))
         OR current_setting('app.platform_admin', true) = 'on'
         OR current_setting('app.system', true) = 'on')
  WITH CHECK (current_setting('app.platform_admin', true) = 'on'
         OR current_setting('app.system', true) = 'on');

REVOKE ALL ON whatsapp_daily_usage, whatsapp_deliveries FROM PUBLIC;
GRANT SELECT, INSERT, UPDATE, DELETE
  ON whatsapp_daily_usage, whatsapp_deliveries
  TO logistics_app;

INSERT INTO schema_migrations (version, name)
VALUES (4, '004_wave14')
ON CONFLICT (version) DO NOTHING;

COMMIT;
