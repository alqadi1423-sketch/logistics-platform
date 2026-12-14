import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { test } from "node:test";

/**
 * Wave 9 part C — merchant integrity UI (sync conflicts, usage
 * events, money-ledger verify, distance-provider status) static
 * checks over apps/web/public, plus a tiny soak-script smoke run.
 * Endpoint behavior is covered by the API/domain suites; no live
 * browser is available here, so rendering is checked statically.
 */
const pub = (name: string) =>
  readFileSync(new URL(`../../web/public/${name}`, import.meta.url), "utf8");
const app = pub("app.js");
const css = pub("style.css");
const index = pub("index.html");
const soak = readFileSync(
  new URL("../../../scripts/soak.mjs", import.meta.url), "utf8");

test("CSP hygiene: no inline styles, no native dialogs", () => {
  for (const [name, src] of [["app.js", app], ["index.html", index]] as const) {
    assert.doesNotMatch(src, /\sstyle\s*=/, `${name}: inline style`);
    assert.doesNotMatch(src, /(?<![\w.])(alert|confirm|prompt)\s*\(/,
      `${name}: native alert/confirm/prompt`);
  }
  assert.match(app, /confirmDialog\(/);
  assert.match(app, /openModal\(/);
});

test("integrity view is manager-only in nav and routed, with badge", () => {
  // Every endpoint in the view is manager/platform-admin server-side,
  // so staff and drivers never see it.
  assert.match(app, /id: "integrity", label: "سلامة التشغيل", icon: "shield",\s*\n\s*show: \(\) => isManager\(\)/);
  assert.match(app, /integrity: renderIntegrity/);
  assert.match(app, /n\.id === "integrity" \? syncConflictOpen/);
  assert.match(app, /mp\("\/sync-conflicts\?status=open"\)/);
  for (const id of ["syncConflictsSection", "syncConflictsBody",
    "usageSection", "usageSummaryBody", "usageEventsBody",
    "moneyLedgerSection", "moneyLedgerBody",
    "distanceProviderSection", "distanceProviderBody"]) {
    assert.ok(app.includes(`id="${id}"`), `section id ${id}`);
  }
});

test("sync conflicts: open/resolved queue, server-vs-client, resolve dialog", () => {
  assert.match(app, /async function loadSyncConflicts\(\)/);
  assert.match(app, /mp\("\/sync-conflicts\?status=" \+ conflictFilter\)/);
  assert.match(app, /data-conflict-filter/);
  for (const field of ["c.serverStatus", "c.expectedStatus",
    "c.attemptedStatus", "c.clientActionAt", "c.detail",
    "c.resolutionNote", "c.resolvedAt"]) {
    assert.ok(app.includes(field), `conflict field ${field}`);
  }
  for (const action of ["advance_status", "deliver_order",
    "offline_action"]) {
    assert.ok(app.includes(`${action}:`), `conflict action ${action}`);
  }
  // Resolve only on open rows, through a modal with the three
  // server resolutions; dismiss requires a note (mirrors domain).
  assert.match(app, /c\.status === "open"\s*\n?\s*\? '<button class="btn sm" data-conflict-resolve=/);
  assert.match(app, /function openResolveSyncConflict\(c\)/);
  for (const resolution of ["accept_server", "retry_action", "dismiss"]) {
    assert.ok(app.includes(`"${resolution}"`), `resolution ${resolution}`);
  }
  assert.match(app, /id="conflictNote"/);
  assert.match(app, /resolution === "dismiss" && !note/);
  assert.match(app,
    /mp\("\/sync-conflicts\/" \+\s*\n?\s*encodeURIComponent\(c\.id\) \+ "\/resolve"\)/);
  assert.match(app, /\{ resolution, note \}/);
  assert.match(app, /sectionError\(el, err, loadSyncConflicts\)/);
  assert.match(app, /لا تعارضات مفتوحة/);
});

test("usage events: filters, recompute vs plan limits, backfill confirm", () => {
  assert.match(app, /async function loadUsage\(\)/);
  assert.match(app, /mp\("\/usage-events"/);
  assert.match(app, /mp\("\/usage\/recompute"/);
  assert.match(app, /id="usageResource"/);
  assert.match(app, /id="usageFrom"/);
  assert.match(app, /id="usageTo"/);
  assert.match(app, /params\.set\("resource", usageResourceFilter\)/);
  assert.match(app, /recomputeParams\.set\("periodStart"/);
  for (const field of ["usage.ordersThisPeriod", "usage.activeDrivers",
    "usage.staffSeats", "usage.source", "usage.eventCount",
    "plan.limits.maxOrdersPerMonth", "plan.limits.maxDrivers",
    "plan.limits.maxStaffSeats", "ev.quantity", "ev.origin",
    "ev.entityId"]) {
    assert.ok(app.includes(field), `usage field ${field}`);
  }
  for (const resource of ["orders", "drivers", "staffSeats"]) {
    assert.ok(app.includes(`${resource}:`), `resource ${resource}`);
  }
  // Backfill is manager-only (whole view) behind a confirm dialog.
  assert.match(app, /id="usageBackfillBtn"/);
  assert.match(app, /title: "استكمال أحداث الاستخدام التاريخية؟"/);
  assert.match(app, /mp\("\/usage-events\/backfill"\)/);
  assert.match(app, /result\.inserted/);
  assert.match(app, /result\.totalEvents/);
  assert.match(app, /sectionError\(eventsEl, err, loadUsage\)/);
  assert.match(app, /لا أحداث استخدام هنا/);
});

test("money-ledger verify: run button, balanced/discrepancy, drivers", () => {
  assert.match(app, /id="moneyLedgerVerifyBtn"/);
  assert.match(app, /async function loadMoneyLedgerVerify\(\)/);
  assert.match(app, /mp\("\/money-ledger\/verify"\)/);
  assert.match(app, /v\.healthy && !auditBad\.length/);
  assert.match(app, /الدفتر متوازن/);
  assert.match(app, /يوجد اختلاف يستحق المراجعة/);
  for (const field of ["d.derivedOutstandingMinor",
    "d.reportedOutstandingMinor", "d.differenceMinor",
    "v.duplicateSourceKeys", "dup.sourceKey", "v.auditChecks",
    "c.movementsMinor", "c.auditMinor", "v.movementCounts",
    "v.legacyDerivedSourceKeys", "v.checkedAt"]) {
    assert.ok(app.includes(field), `ledger field ${field}`);
  }
  assert.match(app, /sectionError\(el, err, loadMoneyLedgerVerify\)/);
});

test("distance provider: read-only card, 404 hides, never URL/key", () => {
  assert.match(app, /async function loadDistanceProvider\(\)/);
  assert.match(app, /mp\("\/distance-provider"\)/);
  assert.match(app, /status\.provider === "http-matrix"/);
  assert.match(app, /status\.configured/);
  assert.match(app, /esc\(status\.style\)/);
  // Haversine is labelled a straight-line estimate for route
  // proposals, not road distance.
  assert.match(app, /تقدير خط مستقيم \(Haversine\)/);
  assert.match(app, /ليس مسافة/);
  // Missing endpoint (parallel rollout) hides the card silently.
  assert.match(app, /err\.status === 404/);
  assert.match(app, /section\.classList\.add\("hidden"\)/);
  assert.match(app, /sectionError\(el, err, loadDistanceProvider\)/);
  // The card renders provider/configured/style only.
  const block = app.slice(app.indexOf("async function loadDistanceProvider"),
    app.indexOf("/* ================= boot"));
  assert.doesNotMatch(block, /status\.(url|key|apiKey|endpoint|token)/);
});

test("server-provided strings are escaped; wave-9 CSS exists", () => {
  for (const expr of ["esc(c.detail)", "esc(c.resolutionNote)",
    "orderLabel(c.orderId, null)", "esc(ev.entityId)",
    "esc(dup.sourceKey)", "esc(status.style)",
    "esc(driverName(d.driverId))"]) {
    assert.ok(app.includes(expr), `escaped: ${expr}`);
  }
  for (const cls of [".w9-section", ".w9-list", ".w9-item",
    ".w9-meta", ".w9-detail", ".w9-filters"]) {
    assert.ok(css.includes(cls), `css ${cls}`);
  }
});

test("soak script: config, invariants, memory watch, exit contract", () => {
  for (const needle of ["runSoak", "SOAK_DURATION_MS", "SOAK_OPS",
    "--duration-ms", "--ops", "--check-every", "--memory-warn-mb",
    "verifyMoneyLedger", "verifyAuditChain", "recomputeUsage",
    "process.memoryUsage", "memoryWarnMb",
    "process.exit(report.ok ? 0 : 1)"]) {
    assert.ok(soak.includes(needle), `soak: ${needle}`);
  }
  // Default run is bounded at 30s (<= 60s local budget).
  assert.match(soak, /durationMs = 30_000/);
});

test("soak smoke: tiny run passes invariants with summary shape", () => {
  const out = execFileSync(process.execPath, [
    new URL("../../../scripts/soak.mjs", import.meta.url).pathname,
    "--ops", "60", "--duration-ms", "60000",
    "--check-every", "25", "--json",
  ], { encoding: "utf8", timeout: 120_000 });
  const report = JSON.parse(out);
  assert.equal(report.ok, true);
  assert.deepEqual(report.breaches, []);
  assert.ok(report.ops >= 60, `ops ${report.ops}`);
  assert.ok(report.cycles >= 10, `cycles ${report.cycles}`);
  assert.equal(report.merchants.length, 2);
  for (const m of report.merchants) {
    assert.ok(m.ordersCreated > 0 && m.ordersDelivered > 0);
  }
  for (const name of ["createOrder", "assignOrder", "advanceStatus",
    "deliverOrder", "recordCodHandover", "dailyReport",
    "searchMerchant"]) {
    assert.ok(report.opCounts[name] > 0, `op ${name}`);
    assert.ok(report.latency.byOp[name].p95Ms >= 0, `latency ${name}`);
  }
  assert.ok(report.latency.overall.p50Ms >= 0);
  assert.ok(report.invariantChecks >= 2);
  assert.ok(report.memory.samples.length >= 2);
  assert.equal(typeof report.memory.rssGrowthMb, "number");
  assert.equal(typeof report.memory.heapGrowthMb, "number");
  assert.ok(Array.isArray(report.warnings));
});
