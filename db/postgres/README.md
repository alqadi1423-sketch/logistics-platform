# PostgreSQL: schema, RLS, migration manifest (G-16/G-24)

**Honest status:** `001_schema.sql` + `002_wave9_tables.sql` +
`003_wave12.sql` + `004_wave14.sql` are
reviewed schema SQL, and `scripts/export-postgres.mjs` is a tested
SQLite→PG dump exporter — a migration *rehearsal*, not a running
PostgreSQL deployment. There is no PostgreSQL driver or repository
implementation yet (zero-dependency rule — adding a driver is an
owner decision), no live PostgreSQL has run these files or loaded
a dump in this environment, and `DATABASE_URL=postgres://...` is
refused at startup with an explanation. SQLite (`DATABASE_PATH`)
is the live store. Do not describe PostgreSQL/RLS as "done" until
the checklist and cutover runbook below pass on a real instance.

## What 001 + 002 + 003 + 004 contain

- Every live table mirrored: 001 covered the Wave-2 set (28
  tables); Waves 3–9 then added 25 more to SQLite and the schema
  drifted. `002_wave9_tables.sql` (Wave 9A) adds all of them —
  zones, credit notes, data requests, pricing policies, driver
  earnings, checkout sessions, payment events/refunds, feature
  flags, financial period closes, branches, customer addresses,
  recurring templates, driver shifts, vehicles, inbox alerts,
  saved filters, usage events, sync conflicts, geofence arrivals,
  driver location pings, consumer inbox, and the auth tables
  `auth_login_lockout`/`auth_mfa`/`auth_mfa_recovery` — plus
  `orders.order_number`/`orders.branch_id` and the Wave 6–8
  generated columns (SQLite VIRTUAL → PG `GENERATED ... STORED`
  over `payload->>'...'`) with their composite/source-key unique
  indexes. `003_wave12.sql` scopes consumer-inbox/payment-event
  uniqueness per merchant and adds `order_import_batches`.
  `004_wave14.sql` adds the WhatsApp adapter tables
  `whatsapp_daily_usage` (platform-global cap counter,
  `system_only`) and `whatsapp_deliveries` (merchant reads own
  matched rows, platform/system writes, like `payment_events`).
  Total: 56 live tables plus `schema_migrations`.
- Drift guard: `apps/api/test/wave9-postgres.test.ts` parses the
  SQLite DDL (CREATE TABLE + ALTER ADD COLUMN + generated
  columns) and `db/postgres/*.sql`, and fails if any SQLite
  table/column is missing in PG or any PG table lacks RLS
  enable+force+policy. Adding a SQLite table without a numbered
  PG migration now fails the test suite.
- Shape: real key/tenant columns + `payload jsonb` (full entity) +
  `seq` identity for insertion order — same contract as SQLite, so
  the future data migration copies payloads and FK/CHECK/unique
  constraints validate them (status enums, `tracking_token` and
  invoice `number` unique, partial unique
  `(merchant_id, external_ref)`, pending-outbox partial indexes).
- RLS **enabled + forced** on all 56 tables. Tenant policy:
  `merchant_id = current_setting('app.merchant_id', true)` OR
  platform context. Unset context = no rows (fail-closed).
  Special cases: `merchants` (self only), `users` (own row via
  `app.user_id`, for login), `audit_entries` (NULL merchant =
  platform only), `plans` (read all, write platform), auth tables
  (`app.system`/`app.platform_admin` only), `idempotency_keys`
  (own actor only). 002 adds: `payment_events`/`consumer_inbox`
  (merchant reads own matched rows, platform/system writes —
  provider ingestion), `feature_flags` (global config: any
  established context reads, platform writes), and the three new
  auth tables (`system_only`).
- Roles: `logistics_app` (NOLOGIN, DML only, subject to RLS) and
  `logistics_migrator`. The login user must be a member of
  `logistics_app` and must not own the tables.

Per-transaction context the future repository must set:

```sql
SET LOCAL app.merchant_id = '<merchant id>';   -- tenant work
-- or exactly one of:
SET LOCAL app.platform_admin = 'on';           -- admin surface
SET LOCAL app.system = 'on';                   -- auth store
SET LOCAL app.user_id = '<user id>';           -- login/idempotency
```

## Migration manifest (numbered, forward-only)

| # | File | Contents | Rollback |
|---|---|---|---|
| 001 | `001_schema.sql` | Wave-2 tables (28), FK/CHECK/unique, RLS + policies, roles, `schema_migrations` registry | Restore from backup (pre-001 there is no PG data) |
| 002 | `002_wave9_tables.sql` | Waves 3–9 tables (25), `orders.order_number`/`branch_id`, generated columns + indexes, RLS + policies, grants; records version 2 | Compensating migration or backup restore; forward-only, not idempotent — run once after 001 |
| 003 | `003_wave12.sql` | Per-merchant inbox/payment uniqueness, `order_import_batches` + RLS/grants; records version 3 | Compensating migration or backup restore; forward-only, run once after 002 |
| 004 | `004_wave14.sql` | WhatsApp `whatsapp_daily_usage` + `whatsapp_deliveries` + RLS/grants; records version 4 | Compensating migration or backup restore; forward-only, run once after 003 |

Rules for 002+:

1. One numbered file per migration, never edit an applied file;
   the runner records `version + name + checksum` in
   `schema_migrations` and refuses out-of-order/edited files.
2. Forward-only: rollback is a compensating migration or a backup
   restore, decided before applying — no down-migrations.
3. Expand → migrate → contract for column changes (add nullable,
   backfill, then constrain) so old/new code can overlap a deploy.
4. Every migration ships with the verification queries run and
   their output recorded in the change description.

SQLite interim migrations stay in code (idempotent
`CREATE ... IF NOT EXISTS` + PRAGMA column checks in
`sqlite-repository.ts` / `auth.ts`): `users.email` backfill,
`orders.external_ref`, `audit_entries.merchant_id` nullable,
`auth_sessions.csrf_hash`. They are the registry for SQLite; this
directory is the registry for PostgreSQL. When PG goes live, the
SQLite in-code migrations freeze (no new ones).

## First-run checklist (scratch database, before any real data)

```bash
createdb logistics_scratch
psql -v ON_ERROR_STOP=1 -d logistics_scratch -f db/postgres/001_schema.sql
psql -v ON_ERROR_STOP=1 -d logistics_scratch -f db/postgres/002_wave9_tables.sql
psql -d logistics_scratch -c "SELECT version, name FROM schema_migrations ORDER BY version;"
# expect versions 1 and 2
```

Then verify, as a non-owner login member of `logistics_app`:

1. Insert two merchants + orders under `app.platform_admin='on'`.
2. `SET LOCAL app.merchant_id='<A>'`: SELECT orders returns only
   A's; INSERT with merchant B is rejected by WITH CHECK.
3. No context set: SELECT orders returns 0 rows.
4. Auth tables return 0 rows without `app.system='on'`.
5. Duplicate `tracking_token` / `(merchant_id, external_ref)` /
   invoice `number` inserts fail; bad `status` fails CHECK.
6. `SELECT relname FROM pg_class WHERE relrowsecurity AND NOT
   relforcerowsecurity;` returns nothing.

Record the PostgreSQL version and outputs. Only then implement
the driver/repository (owner decision: first external dependency)
behind the existing `Repository` interface and run the repository
test suite against PG. The SQLite→PG data migration tooling now
exists for rehearsal (`scripts/export-postgres.mjs`, below); its
first live load is part of this checklist, not a substitute.


## Exporter (SQLite → PG dump, rehearsal)

```bash
npm run export:postgres -- --db ./data/logistics.db --out /secure/path/dump.sql
# options: omit --out for stdout; --strict makes any conflict abort
# the load instead of the default idempotent ON CONFLICT DO NOTHING
```

- Reads the SQLite file **read-only** in one snapshot transaction
  (`node:sqlite`, no dependencies); unknown SQLite tables abort
  the export (drift must be migrated, never silently dropped),
  known tables absent from an older database are noted in the
  dump header and skipped.
- **The dump is a secret**: it contains credential hashes
  (password/access-key/session/token/MFA/API-key) and webhook
  secrets inside payloads, exactly as stored. `--out` writes mode
  `0600`; never commit or paste it, delete it after use.
- Tables load in FK-safe order (merchants/plans/users/branches/
  drivers first, auth + idempotency last) in one transaction
  under `SET LOCAL app.platform_admin = 'on'`; the header
  documents the per-merchant `app.merchant_id` alternative for
  tenant-scoped partial loads. `seq` identity values are
  preserved (`OVERRIDING SYSTEM VALUE` + `setval`), generated
  columns are left for PG to recompute, payloads become `jsonb`,
  auth epoch-ms becomes `timestamptz` via `to_timestamp(ms/1000.0)`,
  `auth_mfa.enabled` 0/1 becomes boolean, strings use `E'...'`
  escaping (quotes/backslashes/control characters; NUL aborts).
- The dump ends with verification queries: per-table actual vs
  expected row counts (`ok` must be true for every table) and
  money totals (`cod_collected_minor`, `cod_handed_over_minor`,
  `invoice_total_minor`, summed from payloads).
- Default conflict semantics are rehearsal-idempotent
  (`ON CONFLICT DO NOTHING`): re-loading the same dump is a
  no-op, but re-loading a *changed* dump over old rows keeps the
  old rows. For cutover, load into a fresh schema or use
  `--strict`, then verify counts + money totals.

## Cutover runbook (when a real PG + driver exist; not yet)

Prerequisites: scratch checklist above passed on the target PG
version, PG repository implemented and its test suite green
against PG (owner decision: first external dependency), backup/
restore of PG itself tested. Then, in a maintenance window:

1. **Freeze writes**: stop the app (or read-only mode); confirm
   no writer holds the SQLite file. Note the freeze timestamp.
2. **Backup**: `npm run backup` (SQLite bundle) and keep it until
   the rollback window closes; record its SHA-256 manifest.
3. **Export**: `npm run export:postgres -- --db <frozen db>
   --out <secure dump> --strict`. Record per-table counts from
   the dump header comments.
4. **Apply schema**: on the fresh PG database,
   `psql -v ON_ERROR_STOP=1 -f db/postgres/001_schema.sql` then
   `-f db/postgres/002_wave9_tables.sql`; confirm
   `schema_migrations` has versions 1 and 2. The connecting login
   must be a member of `logistics_app` and must not own tables.
5. **Load**: `psql -v ON_ERROR_STOP=1 -f dump.sql` (single
   transaction, platform RLS context set by the dump). Any error
   aborts the whole load — fix the cause, re-export from the
   frozen source, reload into a fresh schema; never hand-edit
   the dump.
6. **Verify counts**: every `ok` in the dump's count query is
   true. **Verify money**: compare the three money totals with
   the same sums on the frozen SQLite, e.g.
   `SELECT SUM(json_extract(payload,'$.collectedMinor')) FROM
   cod_collections;` (likewise `amountMinor`/`totalMinor`).
   **Verify audit chain**: run the audit verification against the
   loaded data (hash chain + `seq` order preserved) before
   opening writes.
7. **RLS checklist** (as `logistics_app` login, non-owner):
   no context → 0 tenant rows; `app.merchant_id=A` → only A's
   rows and INSERT for B rejected; auth/MFA tables → 0 rows
   without `app.system='on'`; `feature_flags` readable with a
   tenant context, writable only as platform;
   `SELECT relname FROM pg_class WHERE relrowsecurity AND NOT
   relforcerowsecurity;` → empty.
8. **Switch**: point the app at PG, smoke-test login (password +
   MFA), one order lifecycle, COD collection/handover totals,
   then unfreeze. Delete the dump file (secret) once verified.
9. **Rollback**: before unfreeze, rollback is trivial — discard
   PG, restart on the frozen SQLite/backup. After unfreeze,
   rollback means restoring the pre-cutover backup and losing
   writes since the freeze, or a compensating forward migration;
   decide which before step 8, and keep the SQLite backup until
   that window closes. There are no down-migrations.

## Local trial (optional, not the default stack)

`docker compose --profile postgres up -d postgres` starts a
throwaway PostgreSQL with this schema mounted into
`/docker-entrypoint-initdb.d/`. The app does **not** connect to it
yet; it exists to run the checklist above. Default
`docker compose up` is unchanged (SQLite).
