# Performance & chaos hardening (Wave 6 part C)

Local-only work, no new dependencies (Node built-ins: `node:sqlite`,
`node:zlib`). This document records what was added, how to measure
it, the bugs chaos testing found, and the honest limits.

## Benchmark

```sh
npm run benchmark                                  # 10,000 orders (default)
node scripts/benchmark.mjs --orders 50000          # bigger
node scripts/benchmark.mjs --orders 200 --quick --json   # smoke (used by tests)
node scripts/benchmark.mjs --keep                  # keep the temp DB
```

`scripts/benchmark.mjs` seeds a throwaway WAL SQLite database in a
temp directory (10 merchants, 50 drivers, orders + 2 events/order +
audit + COD collections/handovers + pending notifications, half of
them backing off), then measures hot operations with warmup and
repeated samples, reporting p50/p95/p99. Seeding uses one
transaction (bulk path); measured inserts/updates are the normal
one-at-a-time autocommit path including WAL fsync. `npm test` runs
only the tiny `--orders 200 --quick` smoke (report shape), never
the full benchmark.

Actual run on the development VM (2026-12-14, 10,000 orders,
seeded in ~3.6s, DB ~21 MiB, total wall ~5s):

| operation | n | p50 | p95 | p99 |
|---|---|---|---|---|
| getOrderByTrackingToken | 200 | 0.028ms | 0.053ms | 0.076ms |
| getOrder (by id) | 200 | 0.026ms | 0.054ms | 0.130ms |
| listOrdersByMerchant (1,000 rows) | 50 | 10.3ms | 12.4ms | 14.0ms |
| listOrdersByMerchantStatus (delivered, ~300) | 50 | 1.29ms | 1.81ms | 2.86ms |
| listOrdersByDriver (active, ~120) | 50 | 0.54ms | 0.66ms | 1.01ms |
| listOrdersByMerchantCreatedBetween (1 day) | 50 | 0.68ms | 0.90ms | 1.20ms |
| listOrderEvents (one order) | 100 | 0.033ms | 0.051ms | 0.071ms |
| listAuditEntriesByMerchant (1,000 rows) | 50 | 2.60ms | 3.66ms | 33.3ms |
| listCodHandoversByDriver | 100 | 0.51ms | 0.86ms | 0.93ms |
| listCodCollectionsByDriver | 50 | 0.27ms | 0.34ms | 21.0ms |
| listPendingNotifications due (limit 50) | 100 | 0.35ms | 0.65ms | 0.92ms |
| insertOrder (autocommit, WAL) | 50 | 0.33ms | 0.54ms | 0.67ms |
| updateOrder status (autocommit) | 50 | 0.42ms | 0.70ms | 1.74ms |

Reading: point lookups are index seeks (~30µs). List cost is
dominated by JSON payload parsing of returned rows, not by finding
them — `listOrdersByMerchant` returning 1,000 orders costs ~10ms
where the status-filtered variant returning ~300 costs ~1.3ms.
Occasional p99/max spikes (15–33ms) are GC/scheduler noise on a
shared VM, not query plans. These numbers are for regression
spotting on one machine, not a capacity claim.

## SQLite indexes (packages/domain/src/sqlite-repository.ts)

Entities are JSON payloads with a few real key columns. The hot
filters that lived only inside the payload (order driver/date/SLA/
zone, outbox due time, audit actor/action/order, handover ack
state, invoice due date, …) are now **generated VIRTUAL columns**
(`json_extract(payload, '$.driverId')` etc.), added idempotently on
open so existing databases migrate in place with no backfill; the
payload stays canonical and SQLite maintains the columns on every
write. On top of them, composite indexes ending in `seq` serve
`WHERE merchant_id = ? … ORDER BY seq` in index order:

- orders: `(merchant_id, seq)`, `(merchant_id, status, seq)`,
  `(merchant_id, driver_id, seq)`,
  `(merchant_id, driver_id, status, seq)`,
  `(merchant_id, created_at, seq)`,
  `(merchant_id, status, created_at, seq)`, `(status, sla_due_at, seq)`
  (plus the pre-existing tracking-token / external-ref /
  order-number / branch indexes)
- order_events: `(merchant_id, seq)`, `(merchant_id, order_id, seq)`,
  `(merchant_id, to_status, event_at, seq)`
- notifications / webhook_deliveries: `(status, due_at, seq)` where
  `due_at` coalesces "no backoff" to the epoch so the due filter is
  one index range; `(merchant_id, status, seq)`,
  `(merchant_id, order_id, seq)`, `(endpoint_id, status, seq)`
- cod_handovers: `(merchant_id, seq)`, `(merchant_id, driver_id, seq)`,
  `(merchant_id, ack_status, seq)`; cod_collections likewise plus
  `(merchant_id, order_id, seq)`
- audit_entries: `(merchant_id, seq)`, `(merchant_id, audit_at, seq)`,
  `(merchant_id, action, seq)`, `(merchant_id, order_id, seq)`
- invoices, order_returns, driver_earnings, checkout_sessions,
  payment_events, users, drivers: merchant/status/date composites
  of the same shape.

Query-plan tests (`packages/domain/test/wave6-perf-chaos.test.ts`)
assert every hot query above is `SEARCH … USING INDEX`, never a
full table `SCAN`, and that the outbox due query uses the
`(status, due_at)` range specifically. New indexed helpers on
`SqliteRepository`: `listOrdersByMerchantStatus`,
`listOrdersByDriver(merchantId, driverId, statuses?)`,
`listOrdersByMerchantCreatedBetween` — all tenant-scoped.

**Limitation:** most service-layer reports still call
`listOrdersByMerchant` and filter in JS (correct, and ~10ms per
1,000 orders, but it grows linearly with merchant size). Wiring
the service to the indexed helpers is the next step; it was left
out here to keep this wave's blast radius small. Index maintenance
also adds write cost per insert (measured above: still sub-ms).

## Response compression (apps/api/src/server.ts)

gzip via `node:zlib` (level 6) for compressible text types
(`application/json`, `text/html`, `text/css`, `text/javascript`,
`text/csv`, `text/plain`, `image/svg+xml`) at or above 1 KiB, only
when `Accept-Encoding` allows it (q-values honoured, explicit
`gzip;q=0` beats `*`). Rules enforced and tested:

- `Content-Encoding: gzip` only when actually gzipped;
  `Vary: Accept-Encoding` on every compressible response;
  `Content-Length` is always the on-the-wire length; a body that
  does not shrink is sent plain.
- Small bodies (most API replies, every secret-issuing response)
  and binary bodies (proof photos `image/*`) are never compressed.
- Static assets get a distinct `-gzip` ETag variant; revalidating
  one variant against the other never yields a wrong 304.
- HEAD returns the GET headers (including gzipped length), no body.
- Applies to JSON, CSV exports, invoice/tracking/dashboard HTML,
  static JS/CSS and `/metrics` through one shared `sendBody` path.

**Limitation:** `gzipSync` is synchronous; a very large CSV export
blocks the event loop for the compression duration (milliseconds at
current sizes). Move to async/streaming gzip if exports grow.

## Chaos findings — bugs found and fixed

1. **Outbox head-of-line blocking (poison messages).**
   `listPendingNotifications`/`listPendingWebhookDeliveries`
   applied `LIMIT` before the dispatcher skipped not-yet-due
   (backing-off) records, so ≥limit poison messages starved every
   due message behind them. Fix: due filtering in SQL
   (`due_at <= ?`) before `LIMIT`, with the service passing its
   (injectable) clock; in-memory repository matches. Test: 60
   backing-off poison messages ahead of a fresh order — the fresh
   message sends; when poison comes due and keeps failing it
   dead-letters to `failed` at maxAttempts.
2. **Partial backup bundle counted as a valid backup.**
   `createBackupBundle` built directly in the final
   `logistics-bundle-*` directory, so a kill/disk-full mid-bundle
   left a partial directory that retention pruning counted as a
   backup (potentially pruning a valid older one) and that a
   same-timestamp retry collided with. Fix: build in a hidden
   `.…partial-…` staging directory, manifest via temp+rename,
   rename to the final name only when complete; failure cleans up.
   Same fix for single-file `backupDatabase` (partial sibling +
   rename; never clobbers an existing backup).
3. **Restore could leave a half-written database.**
   Files were written in manifest order (database first) directly
   under their real names. Fix: every file lands via temp+rename
   and `database.db` is restored **last**, as the commit point; a
   disk-full during restore leaves proof files but no
   bootable-looking partial database. (Verification of the
   SHA-256 manifest before writing anything already existed and
   is re-tested: truncated or manifest-less bundles restore
   nothing.)

Chaos tests also cover, with no production change needed:

- **Duplicate webhook storm:** 100 concurrent identical
  `payment.succeeded` events → exactly one applied, 99 duplicates,
  invoice paid once, one `payment_events` row.
- **Disk-full (SQLite quota):** `PRAGMA max_page_count` capped at
  current size → `SQLITE_FULL`, the multi-write transaction rolls
  back completely (no order without its event), prior data intact,
  `integrity_check` ok. Backup/restore disk-full is simulated via
  injected fs operations throwing `ENOSPC` after partial writes.
- **Clock skew:** `AuthStore` gained an injectable clock
  (`now?: () => number`, default `Date.now`; production leaves it
  unset). Forward jump past TTLs: sessions/access keys/one-time
  tokens all expire fail-closed and are dropped on sight, so
  winding the clock back does not resurrect them. Backward jump:
  lifetimes extend by exactly the skew, then still expire. Host
  NTP discipline remains an operational requirement — a backward
  skew of X extends every credential by X.

## Tests

- `packages/domain/test/wave6-perf-chaos.test.ts` — query plans,
  generated columns, indexed helpers, poison outbox, webhook
  storm, SQLite quota, benchmark smoke.
- `apps/api/test/wave6-chaos.test.ts` — gzip parsing/headers/
  ETag variants/HEAD, large JSON, proof-photo exclusion, backup
  interruption + ENOSPC injection + retention, corrupt bundle,
  restore ENOSPC, clock skew.

## Wave 7 closures
- Daily/weekly reports now read through indexed window queries
  (`getReportWindowData`): orders/events range scans plus money
  SUM/GROUP BY aggregates over generated-column indexes.
  Equivalence vs the previous in-JS computation is tested
  against a reference oracle; EXPLAIN plans assert SEARCH.
  Full-scan by nature (documented, unchanged): CSV exports,
  reconciliation, accounting journal.
- gzip is async (`zlib.gzip` promisified); no `gzipSync` call
  remains in the server. Wave 6 header/ETag/HEAD rules kept.
- Batch labels: `POST /merchants/{id}/orders/labels`, one
  request for up to 100 labels with per-order failures.

## Merchant analytics bounds (Wave 11)

`merchantAnalytics` (manager only, read-only) is **not** windowed
at the repository layer: it loads the merchant's full orders,
order events, and COD collections (`listOrdersByMerchant`,
`listOrderEventsByMerchant`, `listCodCollectionsByMerchant`) and
aggregates in JS. The 366-day cap bounds the *reported* window
(default 90 days), not the scan — cohort first-order months are
searched in full history before `to` by design, so cost grows
linearly with total merchant history, not window size:

- Complexity: O(orders + events + collections) time and memory
  per call, plus O(customers x cohort months) retention rows
  (offsets capped at 11). The Wave 11 grouping change removed the
  old O(drivers x events) scorecard filters, and `Intl`
  formatters are now cached per timezone instead of constructed
  per order; neither changes results.
- Measured on the development VM (2026-12-14) via the benchmark's
  new `merchantAnalytics` operation (`scripts/benchmark.mjs`;
  merchant m0 holds `orders/10`, so `--orders 100000` is the
  10,000-orders-per-merchant case): **1,000 orders** (2,000
  events, 300 collections) p50 34.0ms / p95 50.8ms (n=10);
  **10,000 orders** (20,000 events, 3,000 collections) p50
  322ms / p95 349ms (n=10), 90-day window. Dominated by JSON
  payload parsing of the full row sets, like
  `listOrdersByMerchant` above (~99ms for 10,000 rows alone).
- Hard bounds today: window at most 366 days (400 beyond),
  manager-of-that-merchant only (staff/driver/other tenant/admin
  refused), no phone identity in the output. Wave 12 added a
  dedicated analytics rate limit (proposal default 30/min/IP,
  `ANALYTICS_RATE_LIMIT_PER_MINUTE`) and a result cache (proposal
  TTL 60s, `ANALYTICS_CACHE_TTL_SECONDS`, 0=off) invalidated by
  that merchant's order events. Measured 2026-12-14, 1,000-order
  merchant: before p50 34.3ms; after cold p50 32.1ms, cached
  p50 0.11ms (n=10 each). The cold scan is unchanged. Acceptable
  at Pilot scale (one merchant,
  <=2,000 orders/day per SPEC 9.1 implies the scan reaches
  10,000 orders in the first week and ~700,000 in a year, where
  this design would cost seconds per call and must be replaced).
- Why not indexed now: windowed events/collections could reuse
  the Wave 7 report-window pattern, but cohorts need a
  full-history aggregate (first month + active months per
  normalized phone) that no existing index serves; doing only
  half would keep the orders scan while adding a second
  repository surface (in-memory + SQLite + PostgreSQL drift
  tests). The documented trigger to build it: a merchant
  approaching ~50,000 lifetime orders, or analytics polling
  becoming a product feature. Correctness/cap behaviour is
  asserted in `apps/api/test/wave11-abuse.test.ts`.

## Soak (Wave 9)

```sh
node scripts/soak.mjs                              # 30s default
node scripts/soak.mjs --duration-ms 60000          # longer soak
node scripts/soak.mjs --ops 500 --json             # bounded op count
SOAK_DURATION_MS=10000 SOAK_OPS=0 node scripts/soak.mjs
node scripts/soak.mjs --check-every 50 --memory-warn-mb 128
```

`scripts/soak.mjs` runs a sustained mixed workload against the
domain service in-process over a throwaway WAL SQLite database
(same pattern as the benchmark): create → assign → pick up → in
transit → deliver with COD → periodic full handover, plus daily
report / search / list reads, alternating across 2 merchants and
4 drivers. Whichever bound (duration, default 30s; or `--ops`) is
reached first stops the run after the current order cycle.

Every `--check-every` operations (default 100) and at the end it
checks invariants and exits non-zero on any breach: money-ledger
derived balances healthy with audit totals matching per merchant
(`verifyMoneyLedger`), audit hash chain valid, tenant isolation
(merchant A's manager cannot list merchant B's orders), and usage
recompute counting exactly the orders created per merchant.
Memory (`process.memoryUsage` rss + heapUsed) is sampled at start,
at each invariant check, and at the end; growth past
`--memory-warn-mb` (default 256) prints a warning rather than
failing, since GC timing makes a hard memory gate flaky. Output is
a human summary or `--json` (ops, cycles, per-op and overall
p50/p95/p99 latency, invariant checks, breaches/warnings, memory
samples and growth).

`npm test` runs only a tiny smoke (`--ops 60`) asserting the
summary shape and that invariants pass — never the full soak.
Like the benchmark, numbers are one machine, single process:
regression spotting, not a capacity claim. Sustained load against
the deployed HTTP server still belongs to the pilot environment
(see `scripts/load-smoke.mjs` for the HTTP smoke).
