import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

/**
 * Wave 6 part A UI — static checks over apps/web/public and the
 * user manual: onboarding wizard, batch labels, driver route
 * sheet, end-of-day close wizard, print CSS, CSP hygiene.
 * Endpoint behavior is covered in wave6-api.test.ts.
 */
const pub = (name: string) =>
  readFileSync(new URL(`../../web/public/${name}`, import.meta.url), "utf8");
const manual = readFileSync(
  new URL("../../../docs/USER-MANUAL.md", import.meta.url), "utf8");
const css = pub("style.css");
const ui = pub("ui.js");
const app = pub("app.js");
const HTML = ["index.html", "driver.html", "admin.html", "track.html"];
const JS = ["ui.js", "app.js", "driver.js", "admin.js", "track.js"];

test("CSP hygiene: no inline styles/scripts, no native dialogs", () => {
  for (const name of [...HTML, ...JS]) {
    const src = pub(name);
    assert.doesNotMatch(src, /\sstyle\s*=/, `${name}: inline style attribute`);
    assert.doesNotMatch(src, /(?<![\w.])(alert|confirm|prompt)\s*\(/,
      `${name}: native alert/confirm/prompt`);
    assert.doesNotMatch(src, /<script(?![^>]*\bsrc=)/,
      `${name}: inline script`);
  }
});

test("onboarding wizard: steps, skippable, server-resumable, completion", () => {
  // Four optional steps wired to existing APIs only.
  for (const step of ["branch", "zone", "driver", "pricing"]) {
    assert.match(app, new RegExp(`id: "${step}"`), `step ${step}`);
  }
  assert.match(app, /api\("POST", mp\("\/branches"\)/);
  assert.match(app, /api\("POST", mp\("\/zones"\)/);
  assert.match(app, /api\("POST", mp\("\/drivers"\)/);
  assert.match(app, /api\("POST", mp\("\/pricing-policy"\)/);
  // Progress persists server-side, not localStorage.
  assert.match(app, /api\("GET", mp\("\/onboarding"\)\)/);
  assert.match(app, /api\("POST", mp\("\/onboarding"\), body\)/);
  assert.doesNotMatch(app, /localStorage[^\n]*onboarding/i);
  // Skippable, resumable banner, dismiss, completion + restart.
  assert.match(app, /id="obSkip">تخطّي هذه الخطوة/);
  assert.match(app, /\{ \[step\]: "skipped" \}/);
  assert.match(app, /function onboardingBanner\(\)/);
  assert.match(app, /\{ dismissed: true \}/);
  assert.match(app, /اكتملت التهيئة/);
  assert.match(app, /\{ reset: true \}/);
  assert.match(app, /onboarding: renderOnboarding/);
  // Pricing step preserves fields it does not edit.
  assert.match(app, /deliveryFee: \{ \.\.\.policy\.deliveryFee, baseFeeMinor \}/);
  assert.match(app, /\.\.\.policy\.driverPay,/);
  // Driver step surfaces the one-time access key.
  assert.match(app, /secret: data\.accessKey/);
});

test("batch labels: multi-select, label API, failures listed, cap", () => {
  assert.match(app, /id="bulkLabelsBtn"/);
  assert.match(app, /id="selectAllOrders"/);
  assert.match(app, /openLabelsSheet\(\[\.\.\.selectedOrders\]\)/);
  assert.match(app, /"\/orders\/" \+ encodeURIComponent\(orderId\) \+ "\/label"/);
  assert.match(app, /MAX_LABELS_PER_SHEET = 100/);
  assert.match(app, /label\.barcodeSvg/);
  assert.match(app, /لم تُطبع ملصقات/);
  // Single label from the order drawer.
  assert.match(app, /id="drawerLabel"/);
  // Selection is manager/staff (not driver); bulk assign stays
  // manager + all-new only.
  assert.match(app, /const canSelect = me\.role !== "driver"/);
  assert.match(app, /selectedList\.every\(\(o\) => o\.status === "new"\)/);
  // Server-provided label fields are escaped.
  for (const field of ["label.customerName", "label.dropoffAddress",
    "label.branchName"]) {
    assert.match(app, new RegExp("esc\\(" + field.replace(".", "\\.") + "\\)"),
      `esc(${field})`);
  }
});

test("driver route sheet: sequenced stops, unsequenced kept, totals", () => {
  assert.match(app, /data-route-sheet/);
  assert.match(app, /mp\("\/operations\/route-suggestion"\)/);
  assert.match(app, /\{ driverId, source: "driver" \}/);
  assert.match(app, /suggestion\.stops/);
  assert.match(app, /suggestion\.withoutCoordinates/);
  assert.match(app, /suggestion\.deferredOverCapacity/);
  assert.match(app, /إجمالي التحصيل المتوقع/);
  assert.match(app, /الترتيب مقترح/);
  assert.match(css, /\.route-table/);
  assert.match(css, /\.ship-label/);
  assert.match(css, /\.label-grid/);
});

test("print CSS: only the sheet reaches paper", () => {
  assert.match(css, /@media print\{/);
  assert.match(css, /body>\*:not\(#printRoot\)\{display:none!important\}/);
  assert.match(css, /#printRoot\{display:none\}/);
  assert.match(css, /@page\{margin:12mm\}/);
  assert.match(app, /window\.print\(\)/);
  assert.match(app, /id = "printRoot"/);
  assert.match(ui, /printer:/);
  assert.match(ui, /route:/);
});

test("end-of-day close wizard: reconciliation, handovers, debts, review", () => {
  assert.match(app, /id="dayCloseBtn"/);
  assert.match(app, /"day-close": renderDayClose/);
  for (const step of ["reconcile", "handovers", "debts", "review"]) {
    assert.match(app, new RegExp(`id: "${step}"`), `close step ${step}`);
  }
  assert.match(app, /mp\("\/operations\/reconciliation"\)/);
  assert.match(app, /RECON_CHECK_AR/);
  // Actions reuse the cash view's dialogs/endpoints.
  assert.match(app, /data-close-handover/);
  assert.match(app, /openHandover\(b\.getAttribute\("data-close-handover"\)\)/);
  assert.match(app, /data-close-resolve/);
  assert.match(app, /data-close-debt-collect/);
  assert.match(app, /openDebtCollect\(debts\[/);
  assert.match(app, /data-close-debt-writeoff/);
  // Honest scope: finishing does not lock a period.
  assert.match(app, /لا يقفل الفترة ماليًا/);
  assert.match(css, /\.wizard-steps/);
  assert.match(css, /\.check-row-item/);
});

test("user manual: TOC, every role and workflow, proposals marked", () => {
  assert.match(manual, /## فهرس المحتويات/);
  for (const heading of [
    "نظرة عامة والأدوار", "الدخول والحساب", "التهيئة الأولى",
    "الطلبات اليومية", "ملصقات الشحنات وورقة مسار المندوب",
    "النقد والتسويات وإغلاق اليوم", "التقارير والاستيراد والتصدير",
    "إعدادات المتجر والمناطق والتسعير", "الاشتراك والفواتير",
    "مفاتيح API", "المندوب: وردية العمل", "العميل: تتبع الطلب",
    "مشرف المنصة", "حالات الطلب ومعانيها", "أسئلة شائعة",
    "حدود معروفة وقرارات لم تُحسم",
  ]) {
    assert.ok(manual.includes(heading), `manual section: ${heading}`);
  }
  for (const role of ["مشرف المنصة", "مدير المتجر", "موظف",
    "المندوب", "العميل"]) {
    assert.ok(manual.includes(role), `manual role: ${role}`);
  }
  // New Wave 6 workflows documented.
  for (const term of ["معالج إغلاق اليوم", "طباعة الملصقات",
    "ورقة المسار", "للتخطي", "محفوظ على الخادم"]) {
    assert.ok(manual.includes(term), `manual term: ${term}`);
  }
  // Undecided/default behavior is explicitly marked, not promised.
  assert.ok((manual.match(/افتراضي\/مقترح/g) || []).length >= 5);
  assert.match(manual, /السعر لم يُعتمد بعد|لم تُعتمد بعد/);
});
