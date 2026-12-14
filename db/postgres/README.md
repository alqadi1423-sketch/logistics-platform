# PostgreSQL: schema, RLS, migration manifest (G-16/G-24)

**Honest status:** `001_schema.sql` is reviewed schema SQL only.
There is no PostgreSQL driver or repository implementation yet
(zero-dependency rule — adding a driver is an owner decision), no
live PostgreSQL has run this file in this environment, and
`DATABASE_URL=postgres://...` is refused at startup with an
explanation. SQLite (`DATABASE_PATH`) is the live store. Do not
describe PostgreSQL/RLS as "done" until the checklist below passes
on a real instance.

## What 001 contains

- Every live table mirrored: 22 domain tables
  (`packages/domain/src/sqlite-repository.ts`), 5 auth tables
  (`apps/api/src/auth.ts`, incl. `auth_sessions.csrf_hash`), and
  `idempotency_keys` (`apps/api/src/server.ts`). 28 tables total
  plus `schema_migrations`.
- Shape: real key/tenant columns + `payload jsonb` (full entity) +
  `seq` identity for insertion order — same contract as SQLite, so
  the future data migration copies payloads and FK/CHECK/unique
  constraints validate them (status enums, `tracking_token` and
  invoice `number` unique, partial unique
  `(merchant_id, external_ref)`, pending-outbox partial indexes).
- RLS **enabled + forced** on all 28 tables. Tenant policy:
  `merchant_id = current_setting('app.merchant_id', true)` OR
  platform context. Unset context = no rows (fail-closed).
  Special cases: `merchants` (self only), `users` (own row via
  `app.user_id`, for login), `audit_entries` (NULL merchant =
  platform only), `plans` (read all, write platform), auth tables
  (`app.system`/`app.platform_admin` only), `idempotency_keys`
  (own actor only).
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
| 001 | `001_schema.sql` | All tables, FK/CHECK/unique, RLS + policies, roles, `schema_migrations` registry | Restore from backup (pre-001 there is no PG data) |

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
behind the existing `Repository` interface, run the repository
test suite against PG, and write the SQLite→PG data migration
with row-count + COD-total verification before cutover.

## Local trial (optional, not the default stack)

`docker compose --profile postgres up -d postgres` starts a
throwaway PostgreSQL with this schema mounted into
`/docker-entrypoint-initdb.d/`. The app does **not** connect to it
yet; it exists to run the checklist above. Default
`docker compose up` is unchanged (SQLite).
