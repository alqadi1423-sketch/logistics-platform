"use strict";
/* Platform admin console — same design system as the merchant
   workspace, deliberately quiet: overview, merchants, invoices,
   plans. Design: docs/UX.md. */
const { $, esc, icon, money, num, dateOnly, initials, api, toast,
  confirmDialog, promptDialog, emptyState, errorState, skeletonRows,
  wireRetry, busy } = window.UI;
const SUB_STATUS_AR = { trial: "فترة تجريبية", active: "نشط",
  past_due: "متأخر السداد", cancelled: "ملغي" };
const SUB_CLASS = { trial: "new", active: "done", past_due: "problem",
  cancelled: "neutral" };
const INVOICE_STATUS_AR = { draft: "مسودة", issued: "صادرة",
  paid: "مدفوعة", void: "ملغاة" };
let me = null;
let plans = [];
let merchantViews = [];
let invoices = [];
let totals = null;
let currentView = "overview";

document.querySelectorAll("[data-icon]").forEach((el) => {
  el.innerHTML = icon(el.getAttribute("data-icon"));
});
$("logoutBtn").innerHTML = icon("logout");

const NAV = [
  { id: "overview", label: "نظرة عامة", icon: "chart" },
  { id: "merchants", label: "المتاجر", icon: "building" },
  { id: "invoices", label: "الفواتير", icon: "file" },
  { id: "plans", label: "الباقات", icon: "card" },
];
function renderNav() {
  const item = (n, cls) =>
    '<button class="' + cls + (currentView === n.id ? " active" : "") +
    '" data-nav="' + n.id + '"' +
    (currentView === n.id ? ' aria-current="page"' : "") + ">" +
    icon(n.icon) + esc(n.label) + "</button>";
  $("sideNav").innerHTML = NAV.map((n) => item(n, "nav-item")).join("");
  $("bottomNav").innerHTML = NAV.map((n) => item(n, "")).join("");
  document.querySelectorAll("[data-nav]").forEach((b) => {
    b.onclick = () => {
      currentView = b.getAttribute("data-nav");
      renderNav();
      renderView();
    };
  });
  $("pageTitle").textContent =
    (NAV.find((n) => n.id === currentView) || {}).label || "";
  $("userName").textContent = me ? me.name : "—";
  $("userRole").textContent = me
    ? (me.role === "platform_admin" ? "مشرف منصة" : "بلا صلاحية إدارة")
    : "سجّل الدخول أولًا";
  $("userAvatar").textContent = me ? initials(me.name) : "؟";
  $("logoutBtn").classList.toggle("hidden", !me);
}
async function loadAll() {
  [plans, merchantViews, invoices, totals] = await Promise.all([
    api("GET", "/admin/plans").then((d) => d.plans),
    api("GET", "/admin/merchants").then((d) => d.merchants),
    api("GET", "/admin/invoices").then((d) => d.invoices),
    api("GET", "/admin/totals").then((d) => d.totals),
  ]);
}
async function refresh() {
  try { me = (await api("GET", "/me")).user; } catch { me = null; }
  renderNav();
  if (!me || me.role !== "platform_admin") {
    $("viewRoot").innerHTML =
      '<div class="card">' + emptyState({
        icon: "shield",
        title: me ? "ليست لديك صلاحية إدارة المنصة"
          : "هذه الصفحة لمشرف المنصة",
        body: "سجّل الدخول من لوحة التحكم بحساب المشرف ثم عد إلى هنا.",
        actionHtml: '<a class="btn" href="/">الذهاب لتسجيل الدخول</a>',
      }) + "</div>";
    return;
  }
  $("viewRoot").innerHTML = skeletonRows(6);
  try {
    await loadAll();
    renderView();
  } catch (err) {
    $("viewRoot").innerHTML = errorState(err.message);
    wireRetry($("viewRoot"), refresh);
  }
}
function statCard(label, value, sub, ic) {
  return '<div class="kpi"><span class="k-label">' + icon(ic || "chart") +
    esc(label) + '</span><span class="k-value u16">' +
    esc(value) + "</span>" +
    (sub ? '<span class="k-sub">' + esc(sub) + "</span>" : "") + "</div>";
}
function renderOverview() {
  const t = totals;
  const subs = Object.entries(t.subscriptionsByStatus)
    .map(([k, v]) => (SUB_STATUS_AR[k] || k) + " " + num(v)).join(" · ")
    || "لا اشتراكات بعد";
  const invs = Object.entries(t.invoicesByStatus)
    .map(([k, v]) => (INVOICE_STATUS_AR[k] || k) + " " + num(v)).join(" · ")
    || "لا فواتير بعد";
  $("viewRoot").innerHTML =
    '<div class="page-head"><div><h2>نظرة عامة</h2>' +
    "<p>حالة المنصة في أرقام.</p></div><div class='spacer'></div>" +
    '<button class="btn secondary" id="sweepBtn">' + icon("refresh") +
    "فحص انتهاء التجارب والفترات</button></div>" +
    '<div class="stat-grid">' +
    statCard("متاجر نشطة", num(t.merchantsActive),
      num(t.merchantsSuspended) + " موقوفة من أصل " + num(t.merchantsTotal),
      "building") +
    statCard("مستخدمون", num(t.usersTotal),
      num(t.driversTotal) + " مندوبًا", "users") +
    statCard("طلبات المنصة", num(t.ordersTotal), "", "box") +
    statCard("إيراد شهري متكرر", money(t.monthlyRecurringMinor),
      "بأسعار الباقات الحالية", "cash") +
    statCard("فواتير مدفوعة", money(t.paidInvoicesMinor), invs, "file") +
    statCard("الاشتراكات", num(Object.values(t.subscriptionsByStatus)
      .reduce((a, b) => a + b, 0)), subs, "card") +
    "</div>" +
    '<div class="banner info">' + icon("alert") +
    "<div>فحص الانتهاء يحوّل التجارب والفترات المنتهية إلى «متأخر السداد» " +
    "ويصدر فاتورة الفترة الجديدة. يحدث أيضًا تلقائيًا عند إنشاء طلب أو مندوب.</div></div>";
  $("sweepBtn").onclick = async (e) => {
    await busy(e.currentTarget, async () => {
      try {
        const r = await api("POST", "/admin/subscriptions/sweep", {});
        toast("فُحص " + num(r.checked) + " اشتراكًا، تغيّر " + num(r.changed) + ".");
        await loadAll();
        renderView();
      } catch (err) { toast(err.message, false); }
    });
  };
}
function merchantRow(v) {
  const m = v.merchant, sub = v.subscription, u = v.usage;
  const actions = [];
  if (m.status === "suspended") {
    actions.push('<button class="btn sm" data-act="reactivate" data-id="' +
      esc(m.id) + '">إعادة تفعيل</button>');
  } else {
    actions.push('<button class="btn danger-ghost sm" data-act="suspend" data-id="' +
      esc(m.id) + '">إيقاف</button>');
  }
  actions.push('<button class="btn secondary sm" data-act="extend" data-id="' +
    esc(m.id) + '">تمديد تجربة ١٤ يومًا</button>');
  actions.push('<span class="assign-inline"><select id="plan-' + esc(m.id) +
    '" aria-label="باقة المتجر">' +
    plans.filter((p) => p.active).map((p) =>
      '<option value="' + esc(p.id) + '"' +
      (v.plan && v.plan.id === p.id ? " selected" : "") + ">" +
      esc(p.name) + "</option>").join("") +
    '</select><button class="btn secondary sm" data-act="plan" data-id="' +
    esc(m.id) + '">تعيين</button></span>');
  actions.push('<button class="btn ghost sm" data-act="invoice" data-id="' +
    esc(m.id) + '">فاتورة الفترة</button>');
  if (sub && sub.status !== "cancelled") {
    actions.push('<button class="btn danger-ghost sm" data-act="cancel-sub" data-id="' +
      esc(m.id) + '">إلغاء الاشتراك</button>');
  }
  return "<tr><td><span class='cell-main'>" + esc(m.name) + "</span>" +
    '<div class="cell-sub">' +
    (m.origin === "self_service" ? "تسجيل ذاتي" : "تهيئة إدارية") +
    " · " + num(v.usersCount) + " مستخدمًا · " + num(v.ordersTotal) +
    " طلبًا</div></td>" +
    '<td><span class="chip ' +
    (m.status === "suspended" ? "problem" : "done") + '">' +
    (m.status === "suspended" ? "موقوف" : "نشط") + "</span>" +
    (m.suspensionReason
      ? '<div class="cell-sub">' + esc(m.suspensionReason) + "</div>" : "") +
    "</td>" +
    "<td>" + (sub
      ? esc(v.plan ? v.plan.name : "—") +
        ' <span class="chip ' + (SUB_CLASS[sub.status] || "neutral") + '">' +
        esc(SUB_STATUS_AR[sub.status] || sub.status) + "</span>" +
        '<div class="cell-sub">' + esc(dateOnly(sub.currentPeriodStart)) +
        " ← " + esc(dateOnly(sub.currentPeriodEnd)) + "</div>"
      : '<span class="muted">لا اشتراك (تجريبي/إداري)</span>') + "</td>" +
    "<td class='num'>" + num(u.ordersThisPeriod) + " طلبًا · " +
    num(u.activeDrivers) + " مندوبًا · " + num(u.staffSeats) + " مقعدًا</td>" +
    '<td><span class="row-actions">' + actions.join("") + "</span></td></tr>";
}
function renderMerchants() {
  $("viewRoot").innerHTML =
    '<div class="page-head"><div><h2>المتاجر والاشتراكات</h2>' +
    "<p>كل متجر وحالته وباقته واستخدامه الحالي.</p></div></div>" +
    '<div class="card"><div class="table-wrap">' +
    (merchantViews.length
      ? "<table><thead><tr><th>المتجر</th><th>الحالة</th><th>الباقة والاشتراك</th>" +
        "<th>الاستخدام</th><th>إجراءات</th></tr></thead><tbody>" +
        merchantViews.map(merchantRow).join("") + "</tbody></table>"
      : emptyState({ icon: "building", title: "لا متاجر بعد",
          body: "أنشئ أول متجر من صفحة إعداد المنصة في لوحة التحكم." })) +
    "</div></div>";
  document.querySelectorAll("[data-act]").forEach((b) => {
    b.onclick = () => merchantAction(
      b.getAttribute("data-act"), b.getAttribute("data-id"), b);
  });
}
async function merchantAction(act, merchantId, btn) {
  const base = "/admin/merchants/" + encodeURIComponent(merchantId);
  const view = merchantViews.find((v) => v.merchant.id === merchantId);
  const name = view ? view.merchant.name : "المتجر";
  try {
    if (act === "suspend") {
      const reason = await promptDialog({
        title: "إيقاف " + name + "؟",
        label: "سبب الإيقاف (يظهر في سجل المنصة)",
        placeholder: "مثال: تأخر سداد متكرر",
        confirmText: "إيقاف المتجر",
        required: false,
      });
      if (reason === null) return;
      if (!await confirmDialog({
        title: "تأكيد الإيقاف",
        body: "لن يستطيع فريق المتجر تسجيل الدخول حتى إعادة التفعيل. البيانات محفوظة كما هي.",
        confirmText: "نعم، إيقاف", danger: true,
      })) return;
      await api("POST", base + "/suspend", { reason: reason || null });
      toast("أُوقف " + name + ".");
    } else if (act === "reactivate") {
      await api("POST", base + "/reactivate", {});
      toast("أُعيد تفعيل " + name + ".");
    } else if (act === "extend") {
      await api("POST", base + "/extend-trial", { days: 14 });
      toast("مُددت تجربة " + name + " ١٤ يومًا.");
    } else if (act === "plan") {
      await api("POST", base + "/change-plan",
        { planId: $("plan-" + merchantId).value });
      toast("عُيّنت باقة " + name + ".");
    } else if (act === "invoice") {
      await busy(btn, async () => {
        await api("POST", base + "/generate-invoice", {});
      });
      toast("أُصدرت فاتورة الفترة لـ" + name + ".");
    } else if (act === "cancel-sub") {
      if (!await confirmDialog({
        title: "إلغاء اشتراك " + name + "؟",
        body: "يستمر وصول المتجر حتى نهاية الفترة الحالية، ثم يتوقف إنشاء الطلبات والمناديب.",
        confirmText: "إلغاء الاشتراك", danger: true,
      })) return;
      await api("POST", base + "/cancel-subscription", {});
      toast("أُلغي اشتراك " + name + ".");
    }
    await loadAll();
    renderView();
  } catch (err) { toast(err.message, false); }
}
function renderInvoices() {
  const merchantName = (id) => {
    const v = merchantViews.find((x) => x.merchant.id === id);
    return v ? v.merchant.name : id;
  };
  $("viewRoot").innerHTML =
    '<div class="page-head"><div><h2>الفواتير</h2>' +
    "<p>الدفع يُسجَّل يدويًا (تحويل) حتى اعتماد بوابة دفع.</p></div></div>" +
    '<div class="card"><div class="table-wrap">' +
    (invoices.length
      ? "<table><thead><tr><th>الفاتورة</th><th>المتجر</th><th>الفترة</th>" +
        "<th>الإجمالي</th><th>الحالة</th><th>إجراءات</th></tr></thead><tbody>" +
        invoices.map((inv) => {
          const btns = [];
          if (inv.status === "draft") {
            btns.push('<button class="btn sm" data-inv="issue" data-id="' +
              esc(inv.id) + '">إصدار</button>');
          }
          if (inv.status === "issued") {
            btns.push('<button class="btn sm" data-inv="pay" data-id="' +
              esc(inv.id) + '">تسجيل دفع يدوي</button>');
          }
          if (inv.status === "draft" || inv.status === "issued") {
            btns.push('<button class="btn danger-ghost sm" data-inv="void" data-id="' +
              esc(inv.id) + '">إلغاء</button>');
          }
          btns.push('<a class="btn ghost sm" target="_blank" rel="noopener" href="/merchants/' +
            encodeURIComponent(inv.merchantId) + "/invoices/" +
            encodeURIComponent(inv.id) + '.html">عرض</a>');
          return "<tr><td class='ltr'>" + esc(inv.number) + "</td><td>" +
            esc(merchantName(inv.merchantId)) + "</td><td>" +
            esc(dateOnly(inv.periodStart)) + " ← " +
            esc(dateOnly(inv.periodEnd)) + "</td>" +
            '<td class="money">' + money(inv.totalMinor) + "</td>" +
            '<td><span class="chip plain ' +
            (inv.status === "paid" ? "done" : inv.status === "void"
              ? "neutral" : "new") + '">' +
            esc(INVOICE_STATUS_AR[inv.status] || inv.status) + "</span></td>" +
            '<td><span class="row-actions">' + btns.join("") + "</span></td></tr>";
        }).join("") + "</tbody></table>"
      : emptyState({ icon: "file", title: "لا فواتير بعد",
          body: "تُصدر الفواتير عند نهاية فترات الاشتراك أو يدويًا من صفحة المتاجر." })) +
    "</div></div>";
  document.querySelectorAll("[data-inv]").forEach((b) => {
    b.onclick = () => invoiceAction(
      b.getAttribute("data-inv"), b.getAttribute("data-id"), b);
  });
}
async function invoiceAction(act, invoiceId, btn) {
  const base = "/admin/invoices/" + encodeURIComponent(invoiceId);
  try {
    if (act === "issue") {
      await api("POST", base + "/issue", {});
      toast("أُصدرت الفاتورة.");
    } else if (act === "void") {
      if (!await confirmDialog({
        title: "إلغاء هذه الفاتورة؟",
        body: "الإلغاء نهائي ويُسجل في سجل التدقيق.",
        confirmText: "إلغاء الفاتورة", danger: true,
      })) return;
      await api("POST", base + "/void", {});
      toast("أُلغيت الفاتورة.");
    } else if (act === "pay") {
      const reference = await promptDialog({
        title: "تسجيل دفع يدوي",
        label: "مرجع التحويل أو الدفع",
        placeholder: "مثال: تحويل بنكي رقم …",
        confirmText: "تسجيل الدفع",
        required: false,
      });
      if (reference === null) return;
      await busy(btn, async () => {
        await api("POST", base + "/pay",
          { method: "manual_transfer", reference: reference || null });
      });
      toast("سُجل الدفع.");
    }
    await loadAll();
    renderView();
  } catch (err) { toast(err.message, false); }
}
function renderPlans() {
  $("viewRoot").innerHTML =
    '<div class="page-head"><div><h2>الباقات</h2>' +
    "<p>الأسعار صفر مؤقتًا بانتظار قرار التسعير من المالك.</p></div></div>" +
    '<div class="plan-grid">' +
    plans.map((p) =>
      '<div class="plan-card' + (p.isDefault ? " current" : "") + '">' +
      "<h3>" + esc(p.name) +
      (p.isDefault ? ' <span class="chip done">الافتراضية للتسجيل</span>' : "") +
      (p.active ? "" : ' <span class="chip neutral">متوقفة</span>') + "</h3>" +
      '<div class="price">' +
      (p.pricePlaceholder ? "السعر لم يُعتمد بعد"
        : money(p.monthlyPriceMinor) + ' <span class="muted">/ شهر</span>') +
      "</div><ul>" +
      "<li>مناديب: " + (p.limits.maxDrivers ?? "غير محدود") + "</li>" +
      "<li>طلبات شهريًا: " + (p.limits.maxOrdersPerMonth ?? "غير محدود") + "</li>" +
      "<li>مقاعد موظفين: " + (p.limits.maxStaffSeats ?? "غير محدود") + "</li>" +
      "</ul>" +
      '<p class="muted u36">المعرّف: <code>' +
      esc(p.slug) + "</code></p></div>").join("") +
    "</div>" +
    '<div class="banner info">' + icon("alert") +
    "<div>تعديل الأسعار والحدود متاح عبر الـ API " +
    "<code>POST /admin/plans/:id</code> حتى تُبنى واجهة تحرير كاملة بعد قرار التسعير.</div></div>";
}
function renderView() {
  const views = { overview: renderOverview, merchants: renderMerchants,
    invoices: renderInvoices, plans: renderPlans };
  (views[currentView] || renderOverview)();
}
$("logoutBtn").onclick = async () => {
  try { await api("POST", "/logout", {}); } catch {}
  me = null;
  refresh();
};
refresh();
