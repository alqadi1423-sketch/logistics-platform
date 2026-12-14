"use strict";
const $ = (id) => document.getElementById(id);
const SUB_STATUS_AR = { trial: "فترة تجريبية", active: "نشط", past_due: "متأخر السداد", cancelled: "ملغي" };
const INVOICE_STATUS_AR = { draft: "مسودة", issued: "صادرة", paid: "مدفوعة", void: "ملغاة" };
let me = null;
let plans = [];
let merchantNames = {};

function csrfToken() {
  const m = document.cookie.match(/(?:^|; )csrf=([^;]*)/);
  return m ? decodeURIComponent(m[1]) : "";
}
function esc(s) { return String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c])); }
function money(minor) { return (minor / 100).toFixed(2) + " ر.س"; }
function showMsg(text, ok) { const m = $("msg"); m.textContent = text; m.className = "msg " + (ok ? "ok" : "err"); }

async function api(method, path, body) {
  const res = await fetch(path, {
    method,
    credentials: "same-origin",
    headers: {
      "content-type": "application/json",
      ...(method !== "GET" ? { "x-csrf-token": csrfToken() } : {}),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error((data.error && (data.error.messageAr || data.error.message)) || ("خطأ " + res.status));
  return data;
}

async function refresh() {
  try { me = (await api("GET", "/me")).user; } catch { me = null; }
  const isAdmin = !!me && me.role === "platform_admin";
  $("loginSection").classList.toggle("hidden", isAdmin);
  for (const id of ["totalsSection", "merchantsSection", "invoicesSection", "plansSection"]) {
    $(id).classList.toggle("hidden", !isAdmin);
  }
  $("logoutBtn").classList.toggle("hidden", !me);
  $("dashLink").classList.toggle("hidden", !me);
  $("who").classList.toggle("hidden", !me);
  if (me) $("who").textContent = me.name + (isAdmin ? " — مشرف منصة" : " — ليست لديك صلاحية إدارة المنصة");
  if (!isAdmin) return;
  plans = (await api("GET", "/admin/plans")).plans;
  await refreshTotals();
  await refreshMerchants();
  await refreshInvoices();
  renderPlans();
}

async function refreshTotals() {
  const t = (await api("GET", "/admin/totals")).totals;
  const subs = Object.entries(t.subscriptionsByStatus)
    .map(([k, v]) => (SUB_STATUS_AR[k] || k) + ": " + v).join("، ") || "لا اشتراكات";
  const invs = Object.entries(t.invoicesByStatus)
    .map(([k, v]) => (INVOICE_STATUS_AR[k] || k) + ": " + v).join("، ") || "لا فواتير";
  $("totalsOut").innerHTML =
    "متاجر: <b>" + t.merchantsTotal + "</b> (نشطة " + t.merchantsActive +
    "، موقوفة " + t.merchantsSuspended + ") — مستخدمون " + t.usersTotal +
    " — مناديب " + t.driversTotal + " — طلبات " + t.ordersTotal +
    "<br>الاشتراكات: " + esc(subs) +
    "<br>الفواتير: " + esc(invs) + " — مدفوع إجمالًا " + money(t.paidInvoicesMinor) +
    "<br>إيراد شهري متكرر (بأسعار الباقات الحالية): " + money(t.monthlyRecurringMinor);
}

function merchantActions(view) {
  const m = view.merchant;
  const btns = [];
  if (m.status === "suspended") {
    btns.push('<button class="small" data-act="reactivate" data-id="' + esc(m.id) + '">إعادة تفعيل</button>');
  } else {
    btns.push('<button class="small danger" data-act="suspend" data-id="' + esc(m.id) + '">إيقاف</button>');
  }
  btns.push('<button class="small secondary" data-act="extend" data-id="' + esc(m.id) + '">تمديد تجربة +14 يوم</button>');
  const opts = plans.filter((p) => p.active).map((p) =>
    '<option value="' + esc(p.id) + '"' + (view.plan && view.plan.id === p.id ? " selected" : "") + ">" + esc(p.name) + "</option>").join("");
  btns.push('<select class="inline-select" id="plan-' + esc(m.id) + '">' + opts + "</select>");
  btns.push('<button class="small secondary" data-act="plan" data-id="' + esc(m.id) + '">تعيين الباقة</button>');
  btns.push('<button class="small secondary" data-act="invoice" data-id="' + esc(m.id) + '">إصدار فاتورة الفترة</button>');
  if (view.subscription && view.subscription.status !== "cancelled") {
    btns.push('<button class="small danger" data-act="cancel-sub" data-id="' + esc(m.id) + '">إلغاء الاشتراك</button>');
  }
  return btns.join(" ");
}

async function refreshMerchants() {
  const views = (await api("GET", "/admin/merchants")).merchants;
  merchantNames = {};
  for (const v of views) merchantNames[v.merchant.id] = v.merchant.name;
  $("merchantsEmpty").classList.toggle("hidden", views.length > 0);
  $("merchantsBody").innerHTML = views.map((v) => {
    const m = v.merchant, sub = v.subscription, u = v.usage;
    return "<tr><td><b>" + esc(m.name) + "</b><br><span class='muted'>" +
      (m.origin === "self_service" ? "تسجيل ذاتي" : "تهيئة إدارية") +
      " — مستخدمون " + v.usersCount + "، طلبات " + v.ordersTotal + "</span></td>" +
      "<td><span class='badge'>" + (m.status === "suspended" ? "موقوف" : "نشط") + "</span>" +
      (m.suspensionReason ? "<br><span class='muted'>" + esc(m.suspensionReason) + "</span>" : "") + "</td>" +
      "<td>" + (sub
        ? esc(v.plan ? v.plan.name : "—") + " — <span class='badge'>" + esc(SUB_STATUS_AR[sub.status] || sub.status) + "</span>" +
          "<br><span class='muted' dir='ltr'>" + esc(sub.currentPeriodStart.slice(0, 10)) + " ← " + esc(sub.currentPeriodEnd.slice(0, 10)) + "</span>"
        : "<span class='muted'>لا اشتراك (تجريبي/إداري)</span>") + "</td>" +
      "<td>طلبات " + u.ordersThisPeriod + "، مناديب " + u.activeDrivers + "، موظفون " + u.staffSeats + "</td>" +
      "<td>" + merchantActions(v) + "</td></tr>";
  }).join("");
  document.querySelectorAll("[data-act]").forEach((btn) =>
    btn.onclick = () => merchantAction(btn.getAttribute("data-act"), btn.getAttribute("data-id")));
}

async function merchantAction(act, merchantId) {
  const base = "/admin/merchants/" + encodeURIComponent(merchantId);
  try {
    if (act === "suspend") {
      const reason = prompt("سبب الإيقاف (اختياري):");
      if (reason === null) return;
      await api("POST", base + "/suspend", { reason: reason || null });
    } else if (act === "reactivate") await api("POST", base + "/reactivate", {});
    else if (act === "extend") await api("POST", base + "/extend-trial", { days: 14 });
    else if (act === "plan") await api("POST", base + "/change-plan", { planId: $("plan-" + merchantId).value });
    else if (act === "invoice") await api("POST", base + "/generate-invoice", {});
    else if (act === "cancel-sub") {
      if (!confirm("إلغاء الاشتراك؟ يستمر الوصول حتى نهاية الفترة الحالية.")) return;
      await api("POST", base + "/cancel-subscription", {});
    }
    showMsg("تم.", true);
    await refresh();
  } catch (e) { showMsg(e.message, false); }
}

async function refreshInvoices() {
  const invoices = (await api("GET", "/admin/invoices")).invoices;
  $("invoicesEmpty").classList.toggle("hidden", invoices.length > 0);
  $("invoicesBody").innerHTML = invoices.map((inv) => {
    const btns = [];
    if (inv.status === "draft") btns.push('<button class="small" data-inv="issue" data-id="' + esc(inv.id) + '">إصدار</button>');
    if (inv.status === "issued") btns.push('<button class="small" data-inv="pay" data-id="' + esc(inv.id) + '">تسجيل دفع يدوي</button>');
    if (inv.status === "draft" || inv.status === "issued") btns.push('<button class="small danger" data-inv="void" data-id="' + esc(inv.id) + '">إلغاء</button>');
    btns.push('<a target="_blank" rel="noopener" href="/merchants/' + encodeURIComponent(inv.merchantId) +
      "/invoices/" + encodeURIComponent(inv.id) + '.html">عرض</a>');
    return "<tr><td dir='ltr'>" + esc(inv.number) + "</td><td>" +
      esc(merchantNames[inv.merchantId] || inv.merchantId) + "</td>" +
      "<td dir='ltr'>" + esc(inv.periodStart.slice(0, 10)) + " ← " + esc(inv.periodEnd.slice(0, 10)) + "</td>" +
      "<td>" + money(inv.totalMinor) + "</td>" +
      "<td><span class='badge'>" + esc(INVOICE_STATUS_AR[inv.status] || inv.status) + "</span></td>" +
      "<td>" + btns.join(" ") + "</td></tr>";
  }).join("");
  document.querySelectorAll("[data-inv]").forEach((btn) =>
    btn.onclick = () => invoiceAction(btn.getAttribute("data-inv"), btn.getAttribute("data-id")));
}

async function invoiceAction(act, invoiceId) {
  const base = "/admin/invoices/" + encodeURIComponent(invoiceId);
  try {
    if (act === "issue") await api("POST", base + "/issue", {});
    else if (act === "void") {
      if (!confirm("إلغاء هذه الفاتورة؟")) return;
      await api("POST", base + "/void", {});
    } else if (act === "pay") {
      const reference = prompt("مرجع التحويل/الدفع (اختياري):");
      if (reference === null) return;
      await api("POST", base + "/pay", { method: "manual_transfer", reference: reference || null });
    }
    showMsg("تم.", true);
    await refresh();
  } catch (e) { showMsg(e.message, false); }
}

function renderPlans() {
  $("plansOut").innerHTML = plans.map((p) =>
    "<b>" + esc(p.name) + "</b> (<span dir='ltr'>" + esc(p.slug) + "</span>)" +
    (p.isDefault ? " — الافتراضية للتسجيل" : "") + (p.active ? "" : " — متوقفة") +
    ": " + (p.pricePlaceholder ? "السعر مؤقت صفر بانتظار قرار التسعير" : money(p.monthlyPriceMinor) + " شهريًا") +
    " — مناديب " + (p.limits.maxDrivers ?? "غير محدود") +
    "، طلبات/شهر " + (p.limits.maxOrdersPerMonth ?? "غير محدود") +
    "، موظفون " + (p.limits.maxStaffSeats ?? "غير محدود")
  ).join("<br>");
}

$("refreshBtn").onclick = () => refresh().catch((e) => showMsg(e.message, false));
$("sweepBtn").onclick = async () => {
  try {
    const r = await api("POST", "/admin/subscriptions/sweep", {});
    showMsg("فُحص " + r.checked + " اشتراكًا، تغيّر " + r.changed + ".", true);
    await refresh();
  } catch (e) { showMsg(e.message, false); }
};
$("logoutBtn").onclick = async () => {
  try { await api("POST", "/logout", {}); } catch {}
  me = null;
  await refresh();
};
refresh().catch((e) => showMsg(e.message, false));
