import assert from "node:assert/strict";
import { test } from "node:test";
// @ts-ignore -- plain .mjs script, no types
import { runRehearsal, buildReport } from "../../../scripts/pilot-rehearsal.mjs";

/**
 * Wave 13: synthetic Pilot rehearsal stays honest and green.
 * Small run (3 days) for suite speed; the full 14-day run is
 * `node scripts/pilot-rehearsal.mjs` -> docs/pilot/REHEARSAL-REPORT.md.
 * Synthetic data only — this never proves a real Pilot (S-104).
 */
test("synthetic pilot rehearsal: invariants hold, report is labeled", async () => {
  const summary = await runRehearsal({
    days: 3, seed: 13, minOrdersPerDay: 10, maxOrdersPerDay: 10,
  });
  assert.equal(summary.synthetic, true);
  assert.equal(summary.ok, true,
    JSON.stringify({ breaches: summary.breaches, defects: summary.defects }));
  assert.equal(summary.totals.ordersCreated, 30);
  assert.ok(summary.totals.partial > 0, "partial COD exercised");
  assert.ok(summary.totals.failed > 0, "failures exercised");
  assert.ok(summary.totals.returns > 0, "returns exercised");
  assert.ok(summary.totals.customerRequests > 0);
  assert.ok(summary.totals.syncConflicts > 0);
  assert.ok(summary.backup?.verified, "backup+restore mid-run verified");
  for (const day of summary.daily) {
    assert.equal(day.reconciliationDifferenceMinor, 0);
    assert.equal(day.moneyHealthy, true);
    assert.equal(day.auditValid, true);
    assert.equal(day.orderEventsValid, true);
    assert.equal(day.ordersListed, day.ordersExpected);
  }
  const report = buildReport(summary);
  assert.match(report, /بيانات اصطناعية بالكامل — ليست Pilot حقيقيًا/);
  assert.match(report, /S-104/);
  assert.match(report, /ما لا تثبته هذه البروفة/);
});
