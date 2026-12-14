#!/usr/bin/env node
/**
 * Wave 13 synthetic Pilot rehearsal (local, no dependencies).
 *
 * Simulates 14 days of one merchant with 3 drivers through the
 * REAL HTTP API against a throwaway SQLite database: order mix
 * (delivered / partial COD / failed / returns / customer requests /
 * offline-sync conflicts / idempotent replays), cash handovers with
 * discrepancies and disputes, customer debts collected and written
 * off, a daily close with reconciliation, a backup+restore mid-run
 * (server switches to the restored database), and one plain server
 * restart. A fake clock injected into the domain service makes the
 * 14 simulated days land on 14 distinct merchant-local dates.
 *
 * ALL DATA IS SYNTHETIC AND LABELED AS SUCH. This is a rehearsal,
 * NOT a real Pilot: it proves nothing about real users, real
 * networks, maps, notification delivery, or compliance. S-104
 * (real two-week Pilot) stays missing; the readiness gate stays
 * No-Go. See docs/pilot/REHEARSAL-REPORT.md.
 *
 * Daily invariants asserted (any breach = non-zero exit):
 * - money ledger verification healthy;
 * - audit hash chain + order-event chain valid;
 * - daily reconciliation difference exactly zero, all checks ok;
 * - no lost orders: cumulative list count == orders created.
 *
 * Usage:
 *   node scripts/pilot-rehearsal.mjs [--days 14] [--seed 13]
 *     [--report docs/pilot/REHEARSAL-REPORT.md] [--no-report]
 *     [--json]
 */
import { mkdtempSync, rmSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { createApp } from "../apps/api/src/server.ts";
import { runBackup } from "./backup.mjs";
import { restore } from "./restore.mjs";

/** Deterministic RNG so a rehearsal run is reproducible. */
function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a |= 0; a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const RATE_LIMITS = Object.fromEntries(
  ["login", "bootstrap", "track", "trackRequests", "deliver",
   "passwordReset", "authToken", "signup", "apiKey", "merchant",
   "user", "admin", "metrics", "proofPhoto", "mfa", "paymentWebhook",
   "analytics", "inbox"]
    .map((k) => [k, { limit: 100000, windowMs: 60000 }]),
);

export async function runRehearsal({
  days = 14,
  seed = 13,
  minOrdersPerDay = 14,
  maxOrdersPerDay = 22,
} = {}) {
  const startedAt = performance.now();
  const rng = mulberry32(seed);
  const dir = mkdtempSync(join(tmpdir(), "logistics-rehearsal-"));
  let dbPath = join(dir, "rehearsal.db");
  let proofsDir = join(dir, "proofs");
  // Simulated clock: day 1 = 2026-01-05, 08:00 Asia/Riyadh (UTC+3).
  let clockMs = Date.parse("2026-01-05T05:00:00.000Z");
  const nowIso = () => new Date(clockMs).toISOString();
  const dateOf = (dayIndex) =>
    new Date(Date.parse("2026-01-05T00:00:00.000Z") + dayIndex * 86400000)
      .toISOString().slice(0, 10);

  const breaches = [];
  const defects = [];
  const daily = [];
  const totals = {
    ordersCreated: 0, delivered: 0, partial: 0, failed: 0,
    returns: 0, returnsConfirmed: 0, customerRequests: 0,
    syncConflicts: 0, idempotentReplays: 0, handovers: 0,
    disputes: 0, discrepancies: 0, debtCollections: 0,
    debtWriteOffs: 0, codCollectedMinor: 0, codHandedOverMinor: 0,
    httpRequests: 0,
  };
  const check = (label, ok, detail = "") => {
    if (!ok) breaches.push(`${label}${detail ? `: ${detail}` : ""}`);
    return ok;
  };

  let app = null;
  let base = null;
  async function startServer() {
    app = createApp({
      databasePath: dbPath,
      proofsDir,
      rateLimits: RATE_LIMITS,
      serviceOptions: {
        now: nowIso,
        confirmationCodeGen: () => "123456",
      },
    });
    await new Promise((r) => app.server.listen(0, r));
    base = `http://127.0.0.1:${app.server.address().port}`;
  }
  async function stopServer() {
    if (app) await app.close();
    app = null;
  }

  async function call(method, path, { token, body, headers } = {}) {
    totals.httpRequests += 1;
    const res = await fetch(base + path, {
      method,
      headers: {
        "content-type": "application/json",
        ...(token ? { authorization: `Bearer ${token}` } : {}),
        ...(headers ?? {}),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await res.text();
    let data = {};
    try { data = JSON.parse(text); } catch { data = { text }; }
    return { status: res.status, data, text };
  }
  async function must(method, path, opts, expected, label) {
    const r = await call(method, path, opts);
    if (r.status !== expected) {
      throw new Error(
        `${label}: ${method} ${path} -> ${r.status} (want ${expected}) ${r.text.slice(0, 300)}`,
      );
    }
    return r.data;
  }

  let merchantId, managerToken;
  const drivers = []; // {id, token, name}
  const openDebts = []; // {orderId, outstandingMinor}
  const pendingReturns = []; // return ids to confirm next morning
  let backupInfo = null;
  let restartInfo = null;

  try {
    await startServer();
    // --- Setup: admin, merchant, manager, 3 drivers (synthetic). ---
    const boot = await must("POST", "/bootstrap", {
      body: { name: "مشرف بروفة اصطناعي", email: "rehearsal-admin@example.invalid" },
    }, 201, "bootstrap");
    const merchant = await must("POST", "/merchants", {
      token: boot.token, body: { name: "متجر بروفة اصطناعي (بيانات وهمية)" },
    }, 201, "create merchant");
    merchantId = merchant.merchant.id;
    const mgr = await must("POST", `/merchants/${merchantId}/users`, {
      token: boot.token,
      body: {
        name: "مدير بروفة اصطناعي",
        email: "rehearsal-manager@example.invalid",
        role: "merchant_manager",
      },
    }, 201, "create manager");
    managerToken = (await must("POST", "/login", {
      body: { accessKey: mgr.accessKey },
    }, 200, "manager login")).token;
    for (let i = 1; i <= 3; i++) {
      const d = await must("POST", `/merchants/${merchantId}/drivers`, {
        token: managerToken,
        body: {
          name: `مندوب بروفة اصطناعي ${i}`,
          email: `rehearsal-driver${i}@example.invalid`,
          phone: `050000000${i}`,
          vehicle: "مركبة وهمية",
        },
      }, 201, `create driver ${i}`);
      const login = await must("POST", "/login", {
        body: { userId: d.driver.userId, accessKey: d.accessKey },
      }, 200, `driver ${i} login`);
      drivers.push({ id: d.driver.id, token: login.token, name: d.driver.name });
    }
    const m = `/merchants/${merchantId}`;

    async function countAllOrders() {
      let count = 0;
      let cursor;
      for (let page = 0; page < 50; page++) {
        const q = cursor
          ? `?limit=100&cursor=${encodeURIComponent(cursor)}`
          : "?limit=100";
        const data = await must("GET", `${m}/orders${q}`,
          { token: managerToken }, 200, "list orders");
        const rows = data.orders ?? data.items ?? [];
        count += rows.length;
        cursor = data.nextCursor ?? data.cursor ?? null;
        if (!cursor || rows.length === 0) break;
      }
      return count;
    }

    for (let day = 0; day < days; day++) {
      const dayStarted = performance.now();
      const date = dateOf(day);
      clockMs = Date.parse(`${date}T05:00:00.000Z`); // 08:00 Riyadh
      const stats = {
        day: day + 1, date, created: 0, delivered: 0, partial: 0,
        failed: 0, returns: 0, customerRequests: 0, syncConflicts: 0,
        handovers: 0, discrepancies: 0, debtCollectedMinor: 0,
        reconciliationDifferenceMinor: null, checksOk: null,
        moneyHealthy: null, auditValid: null, orderEventsValid: null,
        ordersListed: null, ordersExpected: null, durationMs: null,
      };

      // Morning: confirm yesterday's pending returns; collect some
      // outstanding customer debt via drivers (cash enters driver hand).
      for (const returnId of pendingReturns.splice(0)) {
        await must("POST", `${m}/returns/${returnId}/confirm`,
          { token: managerToken, body: {} }, 200, "confirm return");
        totals.returnsConfirmed += 1;
      }
      for (const debt of openDebts) {
        if (debt.outstandingMinor <= 0 || rng() < 0.4) continue;
        const amount = Math.max(100,
          Math.floor(debt.outstandingMinor * (0.4 + rng() * 0.6) / 100) * 100);
        const pay = Math.min(amount, debt.outstandingMinor);
        const driver = drivers[Math.floor(rng() * drivers.length)];
        await must("POST", `${m}/orders/${debt.orderId}/debt-collections`, {
          token: managerToken,
          body: { amountMinor: pay, collectedBy: "driver", driverId: driver.id },
        }, 201, "debt collection");
        debt.outstandingMinor -= pay;
        totals.debtCollections += 1;
        stats.debtCollectedMinor += pay;
      }
      // Late in the rehearsal, write off stubborn small debts.
      if (day >= days - 2) {
        for (const debt of openDebts) {
          if (debt.outstandingMinor <= 0) continue;
          await must("POST", `${m}/orders/${debt.orderId}/debt-write-off`, {
            token: managerToken,
            body: {
              amountMinor: debt.outstandingMinor,
              reason: "شطب بروفة اصطناعي",
            },
          }, 201, "debt write-off");
          debt.outstandingMinor = 0;
          totals.debtWriteOffs += 1;
        }
      }

      const ordersToday = minOrdersPerDay +
        Math.floor(rng() * (maxOrdersPerDay - minOrdersPerDay + 1));
      for (let i = 0; i < ordersToday; i++) {
        clockMs += 9 * 60000; // 9 simulated minutes per order
        const driver = drivers[(day + i) % drivers.length];
        const cod = (40 + Math.floor(rng() * 36) * 5) * 100; // 40..215 SAR
        const kind = i % 10; // 0-5,9 delivered; 6 partial; 7 failed; 8 return
        const created = await must("POST", `${m}/orders`, {
          token: managerToken,
          body: {
            customerName: `عميل وهمي ${day + 1}-${i + 1}`,
            customerPhone: `055${String(1000000 + day * 100 + i)}`,
            pickupAddress: "مستودع وهمي",
            dropoffAddress: `حي وهمي ${1 + Math.floor(rng() * 9)}`,
            items: [{ description: "طرد وهمي", quantity: 1 + Math.floor(rng() * 3) }],
            codAmountMinor: cod,
            externalRef: `REHEARSAL-${day + 1}-${i + 1}`,
          },
        }, 201, "create order");
        const order = created.order;
        totals.ordersCreated += 1;
        stats.created += 1;
        const op = `${m}/orders/${order.id}`;

        // Customer self-service request on some orders, decided by manager.
        if (kind === 9 || (kind === 0 && day % 3 === 0)) {
          const req = await must("POST", `/track/${order.trackingToken}/requests`, {
            body: { type: "address_note", note: "ملاحظة عنوان وهمية من البروفة" },
          }, 201, "customer request");
          await must("POST",
            `${op}/customer-requests/${req.request.id}/decide`,
            { token: managerToken, body: { decision: "approved" } },
            200, "decide customer request");
          totals.customerRequests += 1;
          stats.customerRequests += 1;
        }

        await must("POST", `${op}/assign`,
          { token: managerToken, body: { driverId: driver.id } },
          200, "assign");

        // Offline-sync conflict once a day: driver device replays a
        // stale action after the server already moved on.
        if (i === 3) {
          await must("POST", `${op}/status`,
            { token: driver.token, body: { to: "picked_up" } },
            200, "pickup (conflict setup)");
          const stale = await call("POST", `${op}/status`, {
            token: driver.token,
            body: {
              to: "picked_up", expectedStatus: "assigned",
              clientActionId: `rehearsal-offline-${day + 1}`,
            },
          });
          check(`day ${day + 1} offline conflict surfaced`,
            stale.status === 409, `got ${stale.status}`);
          const conflicts = await must("GET",
            `${m}/sync-conflicts?status=open`,
            { token: managerToken }, 200, "list sync conflicts");
          check(`day ${day + 1} conflict listed`,
            (conflicts.conflicts ?? []).length >= 1);
          for (const c of conflicts.conflicts ?? []) {
            await must("POST", `${m}/sync-conflicts/${c.id}/resolve`,
              { token: managerToken, body: { resolution: "accept_server" } },
              200, "resolve sync conflict");
          }
          totals.syncConflicts += 1;
          stats.syncConflicts += 1;
          await must("POST", `${op}/status`,
            { token: driver.token, body: { to: "in_transit" } },
            200, "in transit (conflict order)");
        } else {
          // Idempotent replay once a day: same key + same body must
          // not double-apply the pickup.
          const headers = i === 5
            ? { "idempotency-key": `rehearsal-idem-${day + 1}` }
            : undefined;
          await must("POST", `${op}/status`,
            { token: driver.token, body: { to: "picked_up" }, headers },
            200, "pickup");
          if (i === 5) {
            const replay = await call("POST", `${op}/status`, {
              token: driver.token, body: { to: "picked_up" }, headers,
            });
            check(`day ${day + 1} idempotent replay ok`,
              replay.status === 200, `got ${replay.status}`);
            totals.idempotentReplays += 1;
          }
          await must("POST", `${op}/status`,
            { token: driver.token, body: { to: "in_transit" } },
            200, "in transit");
        }

        if (kind === 7) {
          await must("POST", `${op}/status`, {
            token: driver.token,
            body: { to: "failed", reasonCode: "customer_no_answer" },
          }, 200, "fail order");
          totals.failed += 1;
          stats.failed += 1;
        } else if (kind === 8) {
          const ret = await must("POST", `${op}/return`, {
            token: driver.token,
            body: { reasonCode: "customer_refused", note: "رفض وهمي" },
          }, 201, "return order");
          pendingReturns.push(ret.return.id);
          totals.returns += 1;
          stats.returns += 1;
        } else if (kind === 6) {
          const collected = Math.floor(cod * 0.6 / 100) * 100;
          const delivered = await must("POST", `${op}/deliver`, {
            token: driver.token,
            body: {
              proof: { type: "confirmation_code", code: "123456" },
              collectedMinor: collected, allowPartial: true,
            },
          }, 200, "partial deliver");
          check(`day ${day + 1} partial collected`,
            delivered.cod.collectedMinor === collected);
          openDebts.push({
            orderId: order.id, outstandingMinor: cod - collected,
          });
          totals.partial += 1;
          totals.delivered += 1;
          totals.codCollectedMinor += collected;
          stats.partial += 1;
          stats.delivered += 1;
        } else {
          const delivered = await must("POST", `${op}/deliver`, {
            token: driver.token,
            body: { proof: { type: "confirmation_code", code: "123456" } },
          }, 200, "deliver");
          check(`day ${day + 1} full COD collected`,
            delivered.cod.collectedMinor === cod);
          totals.delivered += 1;
          totals.codCollectedMinor += cod;
          stats.delivered += 1;
        }
      }

      // Evening cash close per driver: handover, acknowledge; on
      // some days a discrepancy (shortage) or a dispute+resolution.
      clockMs = Date.parse(`${date}T17:00:00.000Z`); // 20:00 Riyadh
      for (let di = 0; di < drivers.length; di++) {
        const driver = drivers[di];
        const summary = await must("GET",
          `${m}/drivers/${driver.id}/cod-summary`,
          { token: managerToken }, 200, "cod summary");
        let outstanding = summary.summary.outstandingMinor;
        if (outstanding <= 0) continue;
        if ((day + di) % 4 === 2 && outstanding > 1000) {
          const shortage = 500;
          await must("POST", `${m}/drivers/${driver.id}/cash-adjustments`, {
            token: managerToken,
            body: {
              kind: "discrepancy_shortage", amountMinor: shortage,
              reason: "نقص نقد وهمي في البروفة",
            },
          }, 201, "cash discrepancy");
          outstanding -= shortage;
          totals.discrepancies += 1;
          stats.discrepancies += 1;
        }
        const handover = await must("POST",
          `${m}/drivers/${driver.id}/handovers`,
          { token: managerToken, body: { amountMinor: outstanding } },
          201, "handover");
        totals.handovers += 1;
        totals.codHandedOverMinor += outstanding;
        stats.handovers += 1;
        if ((day + di) % 5 === 3) {
          await must("POST", `${m}/handovers/${handover.handover.id}/dispute`,
            { token: driver.token, body: { reason: "اعتراض وهمي في البروفة" } },
            200, "dispute handover");
          await must("POST",
            `${m}/handovers/${handover.handover.id}/resolve-dispute`,
            { token: managerToken, body: { resolutionNote: "حُسم في البروفة" } },
            200, "resolve dispute");
          totals.disputes += 1;
        } else {
          await must("POST",
            `${m}/handovers/${handover.handover.id}/acknowledge`,
            { token: driver.token, body: {} }, 200, "acknowledge handover");
        }
      }

      // Daily close: reconciliation + report + invariant verification.
      const recon = await must("GET",
        `${m}/operations/reconciliation?date=${date}`,
        { token: managerToken }, 200, "reconciliation");
      const r = recon.reconciliation;
      stats.reconciliationDifferenceMinor = r.equation.differenceMinor;
      stats.checksOk = r.balanced === true &&
        (r.checks ?? []).every((c) => c.ok);
      check(`day ${day + 1} reconciliation zero`,
        r.equation.differenceMinor === 0,
        `diff=${r.equation.differenceMinor}`);
      check(`day ${day + 1} reconciliation checks ok`, stats.checksOk,
        JSON.stringify((r.checks ?? []).filter((c) => !c.ok)));
      const report = await must("GET", `${m}/reports/daily?date=${date}`,
        { token: managerToken }, 200, "daily report");
      check(`day ${day + 1} daily report created count`,
        report.report.ordersCreated === stats.created,
        `${report.report.ordersCreated} != ${stats.created}`);
      const money = await must("GET", `${m}/money-ledger/verify`,
        { token: managerToken }, 200, "money verify");
      stats.moneyHealthy = money.verification.healthy;
      check(`day ${day + 1} money ledger healthy`,
        stats.moneyHealthy === true,
        JSON.stringify(money.verification).slice(0, 300));
      const audit = await must("GET", `${m}/audit/verify`,
        { token: managerToken }, 200, "audit verify");
      stats.auditValid = audit.verification.valid;
      stats.orderEventsValid = audit.orderEventVerification.valid;
      check(`day ${day + 1} audit chain valid`, stats.auditValid === true);
      check(`day ${day + 1} order-event chain valid`,
        stats.orderEventsValid === true);
      stats.ordersListed = await countAllOrders();
      stats.ordersExpected = totals.ordersCreated;
      check(`day ${day + 1} no lost orders`,
        stats.ordersListed === stats.ordersExpected,
        `${stats.ordersListed} != ${stats.ordersExpected}`);
      stats.durationMs = Math.round(performance.now() - dayStarted);
      daily.push(stats);

      // Mid-run backup + restore: switch to the restored database.
      if (day === Math.floor(days / 2) - 1) {
        const t0 = performance.now();
        const backup = runBackup({
          source: dbPath, dir: join(dir, "backups"), keep: 3,
          bundle: true, proofsDir,
        });
        const targetDir = join(dir, "restored");
        const restored = restore({
          bundleDir: backup.destination, targetDir,
        });
        await stopServer();
        dbPath = restored.databasePath;
        proofsDir = join(targetDir, "proofs");
        await startServer();
        const listed = await countAllOrders();
        check("orders survive backup+restore",
          listed === totals.ordersCreated, `${listed} != ${totals.ordersCreated}`);
        backupInfo = {
          afterDay: day + 1,
          bundleFiles: backup.manifest.files.length,
          verified: restored.verified,
          ordersAfterRestore: listed,
          durationMs: Math.round(performance.now() - t0),
        };
      }
      // One plain restart on the same database.
      if (day === days - 5 && days >= 7) {
        const t0 = performance.now();
        await stopServer();
        await startServer();
        const listed = await countAllOrders();
        check("orders survive restart",
          listed === totals.ordersCreated, `${listed} != ${totals.ordersCreated}`);
        restartInfo = {
          afterDay: day + 1, ordersAfterRestart: listed,
          durationMs: Math.round(performance.now() - t0),
        };
      }
    }
  } catch (error) {
    defects.push(error instanceof Error ? error.message : String(error));
  } finally {
    await stopServer().catch(() => {});
    rmSync(dir, { recursive: true, force: true });
  }

  return {
    synthetic: true,
    days, seed, totals, daily, breaches, defects,
    backup: backupInfo, restart: restartInfo,
    openDebtMinor: openDebts.reduce((s, d) => s + d.outstandingMinor, 0),
    durationMs: Math.round(performance.now() - startedAt),
    ok: breaches.length === 0 && defects.length === 0,
  };
}

const sar = (minor) => `${(minor / 100).toFixed(2)} ر.س`;

export function buildReport(summary) {
  const t = summary.totals;
  const rows = summary.daily.map((d) =>
    `| ${d.day} | ${d.date} | ${d.created} | ${d.delivered} | ${d.partial} | ${d.failed} | ${d.returns} | ${d.customerRequests} | ${d.syncConflicts} | ${d.handovers} | ${d.discrepancies} | ${d.reconciliationDifferenceMinor} | ${d.moneyHealthy ? "سليم" : "مخترق"} | ${d.auditValid && d.orderEventsValid ? "سليمة" : "مخترقة"} | ${d.ordersListed}/${d.ordersExpected} | ${d.durationMs} |`,
  ).join("\n");
  return `# تقرير بروفة Pilot اصطناعية (Wave 13)

> **بيانات اصطناعية بالكامل — ليست Pilot حقيقيًا.** كل الأسماء
> والعملاء والمناديب والمبالغ وهمية ومولّدة ببذرة ثابتة
> (${summary.seed})، والتشغيل محلي عبر واجهة HTTP الحقيقية على
> قاعدة SQLite مؤقتة بساعة محاكاة. بند S-104 «Pilot حقيقي
> أسبوعان» يبقى **مفقودًا**، وبوابة الجاهزية تبقى **No-Go**.

## الإعداد

- متجر وهمي واحد، مدير واحد، 3 مناديب وهميين، ${summary.days} يومًا محاكى
  (2026-01-05 إلى ${summary.daily.at(-1)?.date ?? "—"}، منطقة المتجر Asia/Riyadh).
- مزيج يومي: تسليم كامل، تحصيل جزئي يولّد دين عميل، فشل
  (لا رد)، مرتجع بانتظار تأكيد، طلب عميل ذاتي يُبتّ فيه،
  تعارض مزامنة دون اتصال يُحلّ، وإعادة idempotent لا تكرر.
- إغلاق نقدي مسائي لكل مندوب: تسليم وإقرار، مع نقص نقد
  (discrepancy) واعتراض/حسم في أيام متناوبة، وتحصيل ديون
  سابقة عبر المناديب وشطب متأخر.
- نسخ احتياطي + استعادة في منتصف التشغيل مع التبديل لقاعدة
  المستعادة، وإعادة تشغيل خادم مرة واحدة على نفس القاعدة.
- إغلاق يومي: مطابقة (فرق صفر) + تقرير يومي + تحقق دفتر
  المال + سلسلتا التدقيق وأحداث الطلب + عدّ الطلبات التراكمي.

## النتائج بالأرقام

- طلبات أُنشئت: ${t.ordersCreated} — سُلّمت ${t.delivered} (منها جزئي التحصيل ${t.partial})، فشلت ${t.failed}، مرتجعات ${t.returns} (أُكّدت ${t.returnsConfirmed}).
- طلبات عملاء ذاتية: ${t.customerRequests} — تعارضات مزامنة: ${t.syncConflicts} — إعادات idempotent: ${t.idempotentReplays}.
- تسليمات نقد: ${t.handovers} بمبلغ ${sar(t.codHandedOverMinor)} — فروق نقد: ${t.discrepancies} — اعتراضات حُسمت: ${t.disputes}.
- تحصيل COD عند التسليم: ${sar(t.codCollectedMinor)} — تحصيلات دين لاحقة: ${t.debtCollections} — شطب: ${t.debtWriteOffs} — دين متبقٍ عند النهاية: ${sar(summary.openDebtMinor)}.
- طلبات HTTP عبر الواجهة الحقيقية: ${t.httpRequests} — زمن التشغيل الكلي: ${summary.durationMs}ms.
- النسخ/الاستعادة: بعد اليوم ${summary.backup?.afterDay ?? "—"}، ملفات الحزمة ${summary.backup?.bundleFiles ?? "—"}، التحقق من البصمات ${summary.backup?.verified ? "ناجح" : "—"}، الطلبات بعد الاستعادة ${summary.backup?.ordersAfterRestore ?? "—"}، الزمن ${summary.backup?.durationMs ?? "—"}ms.
- إعادة التشغيل: بعد اليوم ${summary.restart?.afterDay ?? "—"}، الطلبات بعدها ${summary.restart?.ordersAfterRestart ?? "—"}، الزمن ${summary.restart?.durationMs ?? "—"}ms.
- اختراقات ثوابت: ${summary.breaches.length} — عيوب مكتشفة: ${summary.defects.length}.
${summary.breaches.length ? `\n### اختراقات\n${summary.breaches.map((b) => `- ${b}`).join("\n")}\n` : ""}${summary.defects.length ? `\n### عيوب\n${summary.defects.map((d) => `- ${d}`).join("\n")}\n` : ""}
## الأيام

| يوم | تاريخ | أُنشئ | سُلّم | جزئي | فشل | مرتجع | طلب عميل | تعارض | تسليم نقد | فرق | فرق مطابقة (هللة) | دفتر مال | سلاسل | طلبات مدرجة/متوقعة | زمن ms |
|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|
${rows}

## ما لا تثبته هذه البروفة

- مستخدمون حقيقيون: لا مدير ولا مندوب ولا عميل حقيقي لمس
  الواجهة؛ حكم الواجهة (G-34) باقٍ كما هو.
- شبكة حقيقية: لا انقطاعات اتصال فعلية ولا أجهزة ميدانية ولا
  زمن استجابة عبر الإنترنت؛ التعارضات محاكاة بطلبات HTTP محلية.
- خرائط وموقع: لا مزود خرائط ولا GPS حي (Q-006).
- إشعارات: لا قناة إرسال حقيقية وصلت لعميل (Q-005)؛ الصندوق
  الصادر لم يُسلّم لجهة خارجية.
- امتثال وقانون: C-01..C-10 كلها مفتوحة كما هي؛ لا ترخيص
  ولا PDPL ولا VAT/ZATCA أثبتتها البروفة.
- نشر وإنتاج: لا خادم ولا نطاق ولا PostgreSQL حي ولا نسخ
  خارج الخادم؛ الاستعادة محلية على نفس الجهاز.
- اقتصاديات: لا تسعير ولا عميل دافع ولا كلفة قناة؛ أرقام
  المبالغ وهمية ولا تصلح لأي قرار تجاري.
`;
}

const isMain =
  process.argv[1] !== undefined &&
  import.meta.url === pathToFileURL(process.argv[1]).href;
if (isMain) {
  const args = process.argv.slice(2);
  const opt = (name, fallback) => {
    const i = args.indexOf(name);
    return i >= 0 ? args[i + 1] : fallback;
  };
  const summary = await runRehearsal({
    days: Number(opt("--days", 14)),
    seed: Number(opt("--seed", 13)),
  });
  if (!args.includes("--no-report")) {
    const reportPath = opt("--report", "docs/pilot/REHEARSAL-REPORT.md");
    mkdirSync(dirname(reportPath), { recursive: true });
    writeFileSync(reportPath, buildReport(summary));
    console.log(`Report written: ${reportPath}`);
  }
  if (args.includes("--json")) {
    console.log(JSON.stringify(summary, null, 2));
  } else {
    console.log(JSON.stringify({
      ok: summary.ok, days: summary.days, totals: summary.totals,
      breaches: summary.breaches, defects: summary.defects,
      backup: summary.backup, restart: summary.restart,
      durationMs: summary.durationMs,
    }, null, 2));
  }
  process.exit(summary.ok ? 0 : 1);
}
