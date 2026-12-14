-- Wave 12: per-merchant consumer-inbox / payment-event uniqueness,
-- mapped-import batches. Forward-only; run once after 002.
-- Honest status: reviewed SQL only, no live PostgreSQL has run it.
BEGIN;

DROP INDEX IF EXISTS idx_consumer_inbox_canonical;
CREATE UNIQUE INDEX idx_consumer_inbox_canonical
  ON consumer_inbox (COALESCE(merchant_id, ''), provider, event_id)
  WHERE status <> 'duplicate';

ALTER TABLE payment_events
  DROP CONSTRAINT IF EXISTS payment_events_provider_provider_event_id_key;
CREATE UNIQUE INDEX idx_payment_events_merchant_provider_event
  ON payment_events (COALESCE(merchant_id, ''), provider, provider_event_id);

CREATE TABLE order_import_batches (
  seq     bigint GENERATED ALWAYS AS IDENTITY,
  id      text PRIMARY KEY,
  merchant_id text NOT NULL REFERENCES merchants(id),
  batch_key text NOT NULL,
  content_hash text NOT NULL,
  payload jsonb NOT NULL CHECK (jsonb_typeof(payload) = 'object'),
  UNIQUE (merchant_id, batch_key),
  UNIQUE (merchant_id, content_hash)
);
CREATE INDEX idx_order_import_batches_merchant_seq
  ON order_import_batches (merchant_id, seq);

ALTER TABLE order_import_batches ENABLE ROW LEVEL SECURITY;
ALTER TABLE order_import_batches FORCE ROW LEVEL SECURITY;
CREATE POLICY order_import_batches_isolation ON order_import_batches
  USING (merchant_id = current_setting('app.merchant_id', true)
         OR current_setting('app.platform_admin', true) = 'on')
  WITH CHECK (merchant_id = current_setting('app.merchant_id', true)
         OR current_setting('app.platform_admin', true) = 'on');

REVOKE ALL ON order_import_batches FROM PUBLIC;
GRANT SELECT, INSERT, UPDATE, DELETE ON order_import_batches
  TO logistics_app;
GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO logistics_app;

INSERT INTO schema_migrations (version, name)
VALUES (3, '003_wave12')
ON CONFLICT (version) DO NOTHING;

COMMIT;
