import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

/**
 * Wave 8 UI — static checks over apps/web/public/app.js + style.css:
 * customer-request queue, return-pickup management, parcel fields,
 * partial-delivery drawer view, webhook-delivery observability.
 * Endpoint behavior is covered by the API/domain suites.
 */
const pub = (name: string) =>
  readFileSync(new URL(`../../web/public/${name}`, import.meta.url), "utf8");
const app = pub("app.js");
const css = pub("style.css");
const index = pub("index.html");

test("CSP hygiene: no inline styles, no native dialogs", () => {
  for (const [name, src] of [["app.js", app], ["index.html", index]] as const) {
    assert.doesNotMatch(src, /\sstyle\s*=/, `${name}: inline style`);
    assert.doesNotMatch(src, /(?<![\w.])(alert|confirm|prompt)\s*\(/,
      `${name}: native alert/confirm/prompt`);
  }
  // Dialogs go through the design-system primitives.
  assert.match(app, /confirmDialog\(/);
  assert.match(app, /promptDialog\(/);
  assert.match(app, /openModal\(/);
});

test("aftersales view is routed and in the nav with a pending badge", () => {
  assert.match(app, /id: "aftersales", label: "طلبات ومرتجعات"/);
  assert.match(app, /aftersales: renderAftersales/);
  assert.match(app, /n\.id === "aftersales" \? customerRequestPending/);
  assert.match(app, /mp\("\/customer-requests\?status=pending"\)/);
});

test("customer-request queue: filter, approve/reject with note dialog", () => {
  assert.match(app, /function renderAftersales\(\)/);
  assert.match(app, /async function loadCustomerRequests\(\)/);
  assert.match(app, /mp\("\/customer-requests" \+ query\)/);
  assert.match(app, /data-req-filter/);
  for (const type of ["reschedule", "address_note",
    "delivery_instructions"]) {
    assert.ok(app.includes(`${type}:`), `request type ${type}`);
  }
  // Decide is manager-only in the domain; staff only read the queue.
  assert.match(app, /isManager\(\) && r\.status === "pending"/);
  assert.match(app, /function openDecideCustomerRequest\(row, decision\)/);
  assert.match(app, /id="decideNote"/);
  assert.match(app,
    /"\/customer-requests\/" \+ encodeURIComponent\(r\.id\) \+ "\/decide"/);
  assert.match(app, /\{ decision, note: \$\("decideNote"\)\.value\.trim\(\) \|\| null \}/);
  // Loading / empty / error-retry states.
  assert.match(app, /id="customerRequestsBody"/);
  assert.match(app, /sectionError\(el, err, loadCustomerRequests\)/);
  assert.match(app, /لا طلبات عملاء هنا/);
});

test("return pickups: list/filter, create, assign, collect, cancel, inspect", () => {
  assert.match(app, /async function loadReturnPickups\(\)/);
  assert.match(app, /api\("GET", mp\("\/returns"\)\)/);
  assert.match(app, /r\.kind === "pickup_return"/);
  assert.match(app, /data-return-filter/);
  for (const status of ["scheduled", "assigned", "picked_up", "received",
    "inspected", "cancelled"]) {
    assert.ok(app.includes(`${status}:`), `pickup status ${status}`);
  }
  // Create from a delivered order (list button + drawer button).
  assert.match(app, /function openCreateReturnPickup\(preselectedOrderId\)/);
  assert.match(app, /orders\.filter\(\(o\) => o\.status === "delivered"\)/);
  assert.match(app, /id="drawerReturnPickup"/);
  assert.match(app, /"\/return-pickup"/);
  for (const field of ["reasonCode", "pickupWindowStart",
    "pickupWindowEnd", "driverId"]) {
    assert.ok(app.includes(field), `create field ${field}`);
  }
  // Assign manager/staff, collect assigned driver only, cancel and
  // inspect manager-only — mirroring the domain permissions.
  assert.match(app, /"\/assign-pickup"/);
  assert.match(app, /me\.role === "driver" &&\s*\n?\s*r\.pickupStatus === "assigned" && r\.pickupDriverId === me\.driverId/);
  assert.match(app, /"\/collect-pickup"/);
  assert.match(app, /conditionNote: \$\("cpCondition"\)/);
  assert.match(app, /const canCancel = isManager\(\)/);
  assert.match(app, /"\/cancel-pickup"/);
  assert.match(app, /const canInspect = isManager\(\) && r\.status === "confirmed"/);
  assert.match(app, /"\/inspect"/);
  for (const outcome of ["restock", "damaged", "dispose",
    "missing_items", "wrong_item"]) {
    assert.ok(app.includes(`${outcome}:`), `inspection outcome ${outcome}`);
  }
  assert.match(app, /itemsReceived\.push\(\{ itemId:/);
  // Receipt confirmation bridges picked_up -> inspection.
  assert.match(app, /r\.pickupStatus === "picked_up"/);
  assert.match(app, /"\/confirm"/);
  assert.match(app, /sectionError\(el, err, loadReturnPickups\)/);
  assert.match(app, /لا مرتجعات استلام هنا/);
});

test("parcel fields in create-order dialog and detail drawer", () => {
  for (const id of ["coLengthCm", "coWidthCm", "coHeightCm",
    "coWeightKg", "coDeclaredValue", "coFragile", "coUnitAmount"]) {
    assert.ok(app.includes(`id="${id}"`), `field ${id}`);
  }
  for (const field of ["lengthCm", "widthCm", "heightCm",
    "declaredValueMinor", "fragile", "weightGrams", "unitAmountMinor"]) {
    assert.ok(app.includes(field), `payload field ${field}`);
  }
  // Priced items define COD server-side; no mismatching COD is sent.
  assert.match(app, /parcelNums\.unitAmount === null/);
  assert.match(app, /function parcelHtml\(o\)/);
  assert.match(app, /parcel\.volumetricWeightGrams/);
  assert.match(app, /parcelHtml\(o\) \+ partialDeliveryHtml\(o\)/);
});

test("partial delivery view: per-item quantities and adjusted COD", () => {
  assert.match(app, /function partialDeliveryHtml\(o\)/);
  assert.match(app, /i\.deliveredQuantity/);
  assert.match(app, /i\.quantity - delivered/);
  assert.match(app, /deliveredOf\(i\) \* i\.unitAmountMinor/);
  assert.match(app, /التحصيل المعدَّل/);
  assert.match(app, /سُلّم هذا الطلب جزئيًا/);
  for (const status of ["partially_delivered", "returned", "rejected"]) {
    assert.ok(app.includes(`${status}:`), `item status ${status}`);
  }
});

test("webhook deliveries observability: attempts/latency/status, replay", () => {
  assert.match(app, /مراقبة إرسال الـ Webhooks/);
  assert.match(app, /async function loadWebhookDeliveries\(\)/);
  assert.match(app, /mp\("\/webhook-deliveries\?limit=50"\)/);
  assert.match(app, /data-delivery-filter/);
  for (const field of ["d.attempts", "d.lastLatencyMs", "d.lastAttemptAt",
    "d.nextAttemptAt", "d.lastError", "d.endpointId", "d.status"]) {
    assert.ok(app.includes(field), `delivery field ${field}`);
  }
  // Replay is confirmed through the design-system dialog, then POSTed.
  assert.match(app, /data-delivery-replay/);
  assert.match(app, /title: "إعادة إرسال هذا الحدث؟"/);
  assert.match(app,
    /mp\("\/webhook-deliveries\/" \+\s*\n?\s*encodeURIComponent\(d\.id\) \+ "\/replay"\)/);
  assert.match(app, /sectionError\(el, err, loadWebhookDeliveries\)/);
  assert.match(app, /لا محاولات إرسال هنا/);
});

test("server-provided strings are escaped; wave-8 CSS exists", () => {
  for (const expr of ["esc(r.note)", "esc(r.reason)", "esc(d.event)",
    "esc(d.lastError || \"—\")", "esc(i.description)",
    "esc(orderLabel(r.orderId, null))"]) {
    assert.ok(app.includes(expr), `escaped: ${expr}`);
  }
  for (const cls of [".w8-list", ".w8-meta", ".w8-section",
    ".w8-inspect-row"]) {
    assert.ok(css.includes(cls), `css ${cls}`);
  }
});
