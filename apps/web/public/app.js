"use strict";
const $ = (id) => document.getElementById(id);
const STATUS_AR = { new:"جديد", assigned:"مُسند", picked_up:"تم الاستلام", in_transit:"في الطريق", delivered:"تم التسليم", failed:"تعذر التسليم", returned:"مرتجع", cancelled:"ملغي" };
const ROLE_AR = { platform_admin:"مشرف منصة", merchant_manager:"مدير متجر", merchant_staff:"موظف", driver:"مندوب" };
// Session lives in an httpOnly cookie (Phase B); JS never sees it.
// The readable csrf cookie is echoed as a header on mutations.
let me = null;
function csrfToken() {
  const m = document.cookie.match(/(?:^|; )csrf=([^;]*)/);
  return m ? decodeURIComponent(m[1]) : "";
}
let drivers = [];

function esc(s) { return String(s ?? "").replace(/[&<>"']/g, (c) => ({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"}[c])); }
function money(minor) { return (minor / 100).toFixed(2) + " ر.س"; }
function showMsg(text, ok) { const m = $("msg"); m.textContent = text; m.className = "msg " + (ok ? "ok" : "err"); m.scrollIntoView({behavior:"smooth", block:"nearest"}); }

async function api(method, path, body) {
  const res = await fetch(path, {
    method,
    credentials: "same-origin",
    headers: { "content-type": "application/json",
      ...(method !== "GET" ? { "x-csrf-token": csrfToken() } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error((data.error && data.error.message) || ("خطأ " + res.status));
  return data;
}
const merchantPath = (suffix) => "/merchants/" + encodeURIComponent(me.merchantId) + suffix;

async function refreshMe() {
  try { me = (await api("GET", "/me")).user; }
  catch { me = null; }
  render();
  if (me && me.merchantId) { await refreshDrivers(); await refreshOrders(); await refreshReturns(); }
}

function render() {
  const loggedIn = !!me;
  $("authSection").classList.toggle("hidden", loggedIn);
  $("logoutBtn").classList.toggle("hidden", !loggedIn);
  $("who").classList.toggle("hidden", !loggedIn);
  if (loggedIn) {
    $("who").innerHTML = esc(me.name) + " — " + esc(ROLE_AR[me.role] || me.role) +
      (me.role === "driver" ? ' · <a href="/driver">واجهة مهام المندوب</a>' : "");
  }
  $("adminSection").classList.toggle("hidden", !(loggedIn && me.role === "platform_admin"));
  $("accountSection").classList.toggle("hidden", !loggedIn);
  if (loggedIn) {
    $("verifyState").textContent = me.emailVerified
      ? "بريدك مؤكد: " + me.email
      : "بريدك غير مؤكد بعد: " + me.email;
    $("verifyBtn").classList.toggle("hidden", !!me.emailVerified);
  }
  const inMerchant = loggedIn && !!me.merchantId;
  for (const id of ["ordersSection","driversSection","returnsSection"]) $(id).classList.toggle("hidden", !inMerchant);
  $("createOrderSection").classList.toggle("hidden", !(inMerchant && me.role !== "driver"));
  $("reportSection").classList.toggle("hidden", !(inMerchant && me.role !== "driver"));
  $("createDriverBox").classList.toggle("hidden", !(inMerchant && me.role === "merchant_manager"));
}

async function refreshDrivers() {
  drivers = (await api("GET", merchantPath("/drivers"))).drivers;
  const rows = [];
  for (const d of drivers) {
    let outstanding = "—";
    try { outstanding = money((await api("GET", merchantPath("/drivers/" + encodeURIComponent(d.id) + "/cod-summary"))).summary.outstandingMinor); } catch {}
    const handoverCell = me.role === "merchant_manager"
      ? '<input type="number" min="0" step="0.01" class="inline-input" id="ho-' + esc(d.id) + '"> ' +
        '<button class="small" data-handover="' + esc(d.id) + '">تسجيل التسليم</button>'
      : "—";
    // Last known location (Phase D): manager or the driver themself
    // only; sharing is the driver's opt-in, age shows staleness.
    let locationCell = "—";
    try {
      const loc = await api("GET", merchantPath("/drivers/" + encodeURIComponent(d.id) + "/location"));
      if (loc.location) {
        const age = loc.ageSeconds < 60 ? "الآن"
          : loc.ageSeconds < 3600 ? "قبل " + Math.round(loc.ageSeconds / 60) + " دقيقة"
          : "قبل " + Math.round(loc.ageSeconds / 3600) + " ساعة";
        locationCell = '<a target="_blank" rel="noopener" href="https://www.google.com/maps/dir/?api=1&destination=' +
          loc.location.lat + "," + loc.location.lng + '">على الخريطة</a> (' + age +
          (loc.locationSharing ? "" : "، المشاركة متوقفة") + ")";
      } else {
        locationCell = loc.locationSharing ? "بانتظار أول موقع" : "المشاركة متوقفة";
      }
    } catch {}
    rows.push("<tr><td>" + esc(d.name) + "</td><td dir='ltr'>" + esc(d.phone) + "</td><td>" + outstanding + "</td><td>" + locationCell + "</td><td>" + handoverCell + "</td></tr>");
  }
  $("driversBody").innerHTML = rows.join("");
  document.querySelectorAll("[data-handover]").forEach((btn) => btn.onclick = async () => {
    const driverId = btn.getAttribute("data-handover");
    const amount = Math.round(parseFloat($("ho-" + driverId).value || "0") * 100);
    try {
      await api("POST", merchantPath("/drivers/" + encodeURIComponent(driverId) + "/handovers"), { amountMinor: amount });
      showMsg("تم تسجيل تسليم النقد.", true); await refreshDrivers();
    } catch (e) { showMsg(e.message, false); }
  });
}

function orderActions(o) {
  const btns = [];
  const isManager = me.role === "merchant_manager";
  const isDriver = me.role === "driver";
  if (o.status === "new" && isManager) {
    const opts = drivers.map((d) => '<option value="' + esc(d.id) + '">' + esc(d.name) + "</option>").join("");
    btns.push('<select id="assign-' + esc(o.id) + '" class="inline-select">' + opts + "</select>");
    btns.push('<button class="small" data-act="assign" data-id="' + esc(o.id) + '">إسناد</button>');
    btns.push('<button class="small danger" data-act="cancel" data-id="' + esc(o.id) + '">إلغاء</button>');
  }
  if (o.status === "assigned" && isManager) btns.push('<button class="small secondary" data-act="unassign" data-id="' + esc(o.id) + '">فك الإسناد</button>');
  if (o.status === "assigned" && isDriver) btns.push('<button class="small" data-act="picked_up" data-id="' + esc(o.id) + '">استلمت الطلب</button>');
  if (o.status === "picked_up" && isDriver) btns.push('<button class="small" data-act="in_transit" data-id="' + esc(o.id) + '">بدأت التوصيل</button>');
  if (o.status === "failed" && isDriver) btns.push('<button class="small" data-act="in_transit" data-id="' + esc(o.id) + '">محاولة أخرى</button>');
  if (o.status === "in_transit" && isDriver) {
    btns.push('<input placeholder="رمز التأكيد" dir="ltr" class="inline-input" id="code-' + esc(o.id) + '">');
    btns.push('<button class="small" data-act="deliver" data-id="' + esc(o.id) + '">تسليم</button>');
    btns.push('<button class="small secondary" data-act="failed" data-id="' + esc(o.id) + '">تعذر التسليم</button>');
  }
  if (["picked_up","in_transit","failed"].includes(o.status) && (isDriver || isManager)) {
    btns.push('<button class="small danger" data-act="return" data-id="' + esc(o.id) + '">مرتجع</button>');
  }
  if (o.status === "delivered") {
    btns.push('<button class="small secondary" data-act="proof" data-id="' + esc(o.id) + '">صورة الإثبات</button>');
  }
  return btns.join(" ");
}

async function refreshOrders() {
  const orders = (await api("GET", merchantPath("/orders"))).orders;
  $("ordersEmpty").classList.toggle("hidden", orders.length > 0);
  const driverName = (id) => { const d = drivers.find((x) => x.id === id); return d ? d.name : "—"; };
  $("ordersBody").innerHTML = orders.map((o) =>
    "<tr><td>" + esc(o.customerName) + "<br><span class='muted' dir='ltr'>" + esc(o.customerPhone) + "</span></td>" +
    "<td>" + esc(o.dropoffAddress) + "</td><td>" + money(o.codAmountMinor) + "</td>" +
    "<td><span class='badge'>" + esc(STATUS_AR[o.status] || o.status) + "</span></td>" +
    "<td>" + esc(driverName(o.driverId)) + "</td><td>" + orderActions(o) + "</td></tr>"
  ).join("");
  document.querySelectorAll("[data-act]").forEach((btn) => btn.onclick = () => orderAction(btn.getAttribute("data-act"), btn.getAttribute("data-id")));
}

async function orderAction(act, orderId) {
  const base = merchantPath("/orders/" + encodeURIComponent(orderId));
  try {
    if (act === "assign") await api("POST", base + "/assign", { driverId: $("assign-" + orderId).value });
    else if (act === "unassign") await api("POST", base + "/unassign", {});
    else if (act === "deliver") await api("POST", base + "/deliver", { proof: { type: "confirmation_code", code: $("code-" + orderId).value.trim() } });
    else if (act === "return") {
      const reason = prompt("سبب الإرجاع:"); if (!reason) return;
      await api("POST", base + "/return", { reason });
    }
    else if (act === "proof") {
      const res = await fetch(base + "/proof-photo", { credentials: "same-origin" });
      if (!res.ok) throw new Error("لا صورة إثبات لهذا الطلب (قد يكون التسليم برمز التأكيد).");
      const url = URL.createObjectURL(await res.blob());
      window.open(url, "_blank");
      return;
    }
    else await api("POST", base + "/status", { to: act === "cancel" ? "cancelled" : act });
    showMsg("تم تحديث الطلب.", true);
    await refreshOrders(); await refreshDrivers(); await refreshReturns();
  } catch (e) { showMsg(e.message, false); }
}

async function refreshReturns() {
  const returns = (await api("GET", merchantPath("/returns/pending"))).returns;
  if (!returns.length) { $("returnsList").textContent = "لا مرتجعات معلقة."; return; }
  $("returnsList").innerHTML = returns.map((r) =>
    "<div>طلب <code>" + esc(r.orderId.slice(0, 8)) + "</code> — السبب: " + esc(r.reason) +
    (me.role === "merchant_manager" ? ' <button class="small" data-confirm-return="' + esc(r.id) + '">تأكيد استلام البضاعة</button>' : "") + "</div>"
  ).join("");
  document.querySelectorAll("[data-confirm-return]").forEach((btn) => btn.onclick = async () => {
    try {
      await api("POST", merchantPath("/returns/" + encodeURIComponent(btn.getAttribute("data-confirm-return")) + "/confirm"), {});
      showMsg("تم تأكيد استلام المرتجع.", true); await refreshReturns();
    } catch (e) { showMsg(e.message, false); }
  });
}

$("loginBtn").onclick = async () => {
  try {
    const data = await api("POST", "/login", { accessKey: $("accessKey").value.trim() });
    me = data.user;
    showMsg("تم تسجيل الدخول.", true); await refreshMe();
  } catch (e) { showMsg(e.message, false); }
};
$("bootstrapBtn").onclick = async () => {
  try {
    const data = await api("POST", "/bootstrap", { name: $("bootName").value, email: $("bootEmail").value,
      ...($("bootPassword").value ? { password: $("bootPassword").value } : {}) });
    me = data.user;
    showMsg("أُنشئ المشرف. مفتاح وصولك (احفظه الآن):\n" + data.accessKey, true); await refreshMe();
  } catch (e) { showMsg(e.message, false); }
};
$("logoutBtn").onclick = async () => {
  try { await api("POST", "/logout", {}); } catch {}
  me = null; render();
};
$("passwordLoginBtn").onclick = async () => {
  try {
    const data = await api("POST", "/login", { email: $("loginEmail").value.trim(), password: $("loginPassword").value });
    me = data.user;
    showMsg("تم تسجيل الدخول.", true); await refreshMe();
  } catch (e) { showMsg(e.message, false); }
};
$("resetBtn").onclick = async () => {
  try {
    await api("POST", "/auth/password-reset/request", { email: $("resetEmail").value.trim() });
    showMsg("إذا كان البريد مسجلًا فسيصلك رابط إعادة التعيين عند توفر مزود البريد.", true);
  } catch (e) { showMsg(e.message, false); }
};
$("verifyBtn").onclick = async () => {
  try {
    await api("POST", "/auth/email-verification/request", {});
    showMsg("طُلب تأكيد البريد؛ رابط التأكيد يصل بالبريد عند توفر المزود.", true);
  } catch (e) { showMsg(e.message, false); }
};
$("changePasswordBtn").onclick = async () => {
  try {
    await api("POST", "/auth/password/change",
      { currentPassword: $("curPassword").value, newPassword: $("newPassword").value });
    showMsg("تم تغيير كلمة المرور وإلغاء جلساتك الأخرى.", true);
  } catch (e) { showMsg(e.message, false); }
};
$("setPasswordBtn").onclick = async () => {
  try {
    await api("POST", "/auth/password/set", { password: $("newPassword").value });
    showMsg("تم تعيين كلمة المرور؛ يمكنك الدخول ببريدك الآن.", true);
  } catch (e) { showMsg(e.message, false); }
};
$("createMerchantBtn").onclick = async () => {
  try {
    const data = await api("POST", "/merchants", { name: $("merchantName").value });
    $("mgrMerchantId").value = data.merchant.id;
    showMsg("أُنشئ المتجر. معرّفه: " + data.merchant.id, true);
  } catch (e) { showMsg(e.message, false); }
};
$("createManagerBtn").onclick = async () => {
  try {
    const data = await api("POST", "/merchants/" + encodeURIComponent($("mgrMerchantId").value.trim()) + "/users",
      { name: $("mgrName").value, email: $("mgrEmail").value, role: "merchant_manager" });
    showMsg("أُنشئ المدير. مفتاح وصوله (سلّمه له الآن):\n" + data.accessKey, true);
  } catch (e) { showMsg(e.message, false); }
};
$("createOrderBtn").onclick = async () => {
  try {
    const lat = parseFloat($("coLat").value), lng = parseFloat($("coLng").value);
    const data = await api("POST", merchantPath("/orders"), {
      customerName: $("coCustomer").value, customerPhone: $("coPhone").value,
      pickupAddress: $("coPickup").value, dropoffAddress: $("coDropoff").value,
      ...(Number.isFinite(lat) && Number.isFinite(lng)
        ? { dropoffLocation: { lat, lng } } : {}),
      items: [{ description: $("coItem").value, quantity: parseInt($("coQty").value, 10) || 1 }],
      codAmountMinor: Math.round(parseFloat($("coCod").value || "0") * 100),
    });
    showMsg("أُنشئ الطلب. رمز تتبع العميل: " + data.order.trackingToken, true);
    await refreshOrders();
  } catch (e) { showMsg(e.message, false); }
};
$("createDriverBtn").onclick = async () => {
  try {
    const data = await api("POST", merchantPath("/drivers"), {
      name: $("drName").value, email: $("drEmail").value, phone: $("drPhone").value,
      vehicle: $("drVehicle").value || null,
    });
    showMsg("أُنشئ المندوب. مفتاح وصوله (سلّمه له الآن):\n" + data.accessKey, true);
    await refreshDrivers(); await refreshOrders();
  } catch (e) { showMsg(e.message, false); }
};
$("refreshOrdersBtn").onclick = () => refreshOrders().catch((e) => showMsg(e.message, false));
$("refreshReturnsBtn").onclick = () => refreshReturns().catch((e) => showMsg(e.message, false));
$("reportBtn").onclick = async () => {
  try {
    const date = $("reportDate").value;
    const r = (await api("GET", merchantPath("/reports/daily") + (date ? "?date=" + date : ""))).report;
    $("reportOut").innerHTML =
      "<table><tr><th>طلبات أُنشئت</th><td>" + r.ordersCreated + "</td><th>سُلّمت</th><td>" + r.delivered + "</td></tr>" +
      "<tr><th>تعذر</th><td>" + r.failed + "</td><th>مرتجع</th><td>" + r.returned + "</td></tr>" +
      "<tr><th>نسبة نجاح التسليم</th><td>" + Math.round(r.deliverySuccessRate * 100) + "%</td><th>مرتجعات معلقة</th><td>" + r.pendingReturns + "</td></tr>" +
      "<tr><th>حُصّل اليوم</th><td>" + money(r.codCollectedMinor) + "</td><th>سُلّم للمتجر اليوم</th><td>" + money(r.codHandedOverMinor) + "</td></tr>" +
      "<tr><th>المستحق على المناديب</th><td colspan='3'>" + money(r.codOutstandingMinor) + "</td></tr></table>" +
      (r.drivers.length ? "<p class='muted'>" + r.drivers.map((d) => esc(d.driverName) + ": " + d.deliveredCount + " تسليم، حصّل " + money(d.collectedMinor)).join(" — ") + "</p>" : "");
  } catch (e) { showMsg(e.message, false); }
};
$("trackBtn").onclick = async () => {
  try {
    const t = (await api("GET", "/track/" + encodeURIComponent($("trackToken").value.trim()))).tracking;
    $("trackOut").innerHTML = "<p>المتجر: <b>" + esc(t.merchantName) + "</b> — الحالة: <span class='badge'>" +
      esc(STATUS_AR[t.status] || t.status) + "</span> — مبلغ التحصيل: " + money(t.codAmountMinor) + "</p>" +
      "<ul>" + t.timeline.map((e) => "<li>" + esc(STATUS_AR[e.status] || e.status) + " — <span dir='ltr'>" + esc(e.at) + "</span></li>").join("") + "</ul>";
  } catch (e) { showMsg(e.message, false); }
};
$("reportDate").value = new Date().toISOString().slice(0, 10);
refreshMe();
