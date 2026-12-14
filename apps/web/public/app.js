"use strict";
/* Merchant operations workspace. One excellent daily workflow:
   see today -> assign -> handle exceptions -> close cash.
   Secondary features (billing, integrations, settings) stay quiet.
   Design: docs/UX.md. Shared primitives: /ui.js. */
const { $, esc, icon, money, num, when, dateOnly, ago, initials,
  STATUS_AR, chip, api, toast, openModal, closeModal, confirmDialog,
  promptDialog, secretDialog, emptyState, errorState, skeletonRows,
  wireRetry, busy, fieldError, clearFieldErrors } = window.UI;

const ROLE_AR = { platform_admin: "مشرف منصة", merchant_manager: "مدير متجر",
  merchant_staff: "موظف", driver: "مندوب" };
const ACTIVE = ["assigned", "picked_up", "in_transit"];
let me = null;
let orders = [];
let drivers = [];          // + summary, location
let pendingReturns = [];
let handovers = [];
let currentView = "orders";
let orderFilter = "all";
let orderSearch = "";
const selectedOrders = new Set();

const isManager = () => me && me.role === "merchant_manager";
const inMerchant = () => !!(me && me.merchantId);
const mp = (suffix) => "/merchants/" + encodeURIComponent(me.merchantId) + suffix;
const driverName = (id) => {
  const d = drivers.find((x) => x.id === id);
  return d ? d.name : "—";
};
const todayStr = () => new Date().toISOString().slice(0, 10);
const isToday = (iso) => String(iso || "").slice(0, 10) === todayStr();

/* ================= auth ================= */
document.querySelectorAll("[data-icon]").forEach((el) => {
  el.innerHTML = icon(el.getAttribute("data-icon"));
});
$("logoutBtn").innerHTML = icon("logout");

function setAuthTab(which) {
  $("tabLogin").classList.toggle("active", which === "login");
  $("tabSignup").classList.toggle("active", which === "signup");
  $("loginForm").classList.toggle("hidden", which !== "login");
  $("signupForm").classList.toggle("hidden", which !== "signup");
  $("authTitle").textContent = which === "login" ? "أهلًا بعودتك" : "ابدأ بمتجرك اليوم";
  $("authSub").textContent = which === "login"
    ? "سجّل الدخول لإدارة طلبات متجرك."
    : "حساب واحد وفترة تجريبية، دون بطاقة ائتمان.";
}
$("tabLogin").onclick = () => setAuthTab("login");
$("tabSignup").onclick = () => setAuthTab("signup");

async function afterLogin(user) {
  me = user;
  toast("أهلًا " + me.name + ".");
  await boot();
}
$("loginForm").onsubmit = async (e) => {
  e.preventDefault();
  clearFieldErrors($("loginForm"));
  const email = $("loginEmail").value.trim();
  if (!email) return fieldError("loginEmail", "أدخل بريدك الإلكتروني.");
  if (!$("loginPassword").value) return fieldError("loginPassword", "أدخل كلمة المرور.");
  await busy($("passwordLoginBtn"), async () => {
    try {
      const data = await api("POST", "/login",
        { email, password: $("loginPassword").value });
      await afterLogin(data.user);
    } catch (err) { toast(err.message, false); }
  });
};
$("loginBtn").onclick = async () => {
  const key = $("accessKey").value.trim();
  if (!key) return fieldError("accessKey", "الصق مفتاح الوصول.");
  await busy($("loginBtn"), async () => {
    try {
      const data = await api("POST", "/login", { accessKey: key });
      await afterLogin(data.user);
    } catch (err) { toast(err.message, false); }
  });
};
$("forgotBtn").onclick = async () => {
  const email = await promptDialog({
    title: "استعادة كلمة المرور",
    label: "بريدك الإلكتروني",
    placeholder: "name@store.sa",
    confirmText: "طلب رابط الاستعادة",
    initial: $("loginEmail").value.trim(),
  });
  if (!email) return;
  try {
    await api("POST", "/auth/password-reset/request", { email });
    toast("إذا كان البريد مسجلًا فسيصلك رابط الاستعادة.");
  } catch (err) { toast(err.message, false); }
};
$("bootstrapForm").onsubmit = async (e) => {
  e.preventDefault();
  clearFieldErrors($("bootstrapForm"));
  if (!$("bootName").value.trim()) return fieldError("bootName", "أدخل الاسم.");
  if (!$("bootEmail").value.trim()) return fieldError("bootEmail", "أدخل البريد.");
  if ($("bootPassword").value.length < 10) {
    return fieldError("bootPassword", "كلمة المرور ١٠ أحرف على الأقل.");
  }
  await busy($("bootstrapBtn"), async () => {
    try {
      const data = await api("POST", "/bootstrap", {
        name: $("bootName").value.trim(),
        email: $("bootEmail").value.trim(),
        password: $("bootPassword").value,
      });
      me = data.user;
      secretDialog({
        title: "أُنشئ مشرف المنصة",
        body: "هذا مفتاح وصولك. احفظه الآن في مكان آمن — لن يظهر مجددًا.",
        secret: data.accessKey,
      });
      await boot();
    } catch (err) { toast(err.message, false); }
  });
};
$("signupForm").onsubmit = async (e) => {
  e.preventDefault();
  clearFieldErrors($("signupForm"));
  if (!$("suMerchant").value.trim()) return fieldError("suMerchant", "أدخل اسم المتجر.");
  if (!$("suName").value.trim()) return fieldError("suName", "أدخل اسمك.");
  if (!$("suEmail").value.trim()) return fieldError("suEmail", "أدخل البريد.");
  if ($("suPassword").value.length < 10) {
    return fieldError("suPassword", "كلمة المرور ١٠ أحرف على الأقل.");
  }
  await busy($("signupBtn"), async () => {
    try {
      const data = await api("POST", "/signup", {
        merchantName: $("suMerchant").value.trim(),
        managerName: $("suName").value.trim(),
        email: $("suEmail").value.trim(),
        password: $("suPassword").value,
      });
      toast(data.messageAr || "تم إنشاء الحساب. أكّد بريدك ثم سجّل الدخول.");
      $("loginEmail").value = $("suEmail").value.trim();
      setAuthTab("login");
    } catch (err) { toast(err.message, false); }
  });
};
$("trackBtn").onclick = () => {
  const token = $("trackToken").value.trim();
  if (!token) return fieldError("trackToken", "الصق رمز التتبع.");
  location.href = "/track/" + encodeURIComponent(token);
};
async function loadPlans() {
  try {
    const plans = (await api("GET", "/plans")).plans;
    $("plansOut").innerHTML = '<div class="plan-grid">' + plans.map((p) =>
      '<div class="plan-card' + (p.isDefault ? " current" : "") + '">' +
      "<h3>" + esc(p.name) + "</h3>" +
      '<div class="price">' +
      (p.pricePlaceholder ? "السعر لم يُعتمد بعد"
        : money(p.monthlyPriceMinor) + ' <span class="muted">/ شهر</span>') +
      "</div><ul>" +
      "<li>مناديب: " + (p.limits.maxDrivers ?? "غير محدود") + "</li>" +
      "<li>طلبات شهريًا: " + (p.limits.maxOrdersPerMonth ?? "غير محدود") + "</li>" +
      "<li>مقاعد موظفين: " + (p.limits.maxStaffSeats ?? "غير محدود") + "</li>" +
      "</ul></div>").join("") + "</div>";
  } catch { $("plansOut").innerHTML = ""; }
}

/* ================= shell / navigation ================= */
const NAV = [
  { id: "orders", label: "الطلبات", icon: "box", main: true,
    show: () => inMerchant() },
  { id: "drivers", label: "المناديب", icon: "truck", main: true,
    show: () => inMerchant() && me.role !== "driver" },
  { id: "cash", label: "النقد والتسويات", icon: "cash", main: true,
    show: () => inMerchant() && me.role !== "driver" },
  { id: "reports", label: "التقارير", icon: "chart", main: true,
    show: () => inMerchant() && me.role !== "driver" },
  { id: "platform", label: "إعداد المنصة", icon: "building", main: true,
    show: () => me && me.role === "platform_admin" },
  { id: "billing", label: "الاشتراك والفواتير", icon: "card",
    show: () => isManager() },
  { id: "integrations", label: "التكامل", icon: "plug",
    show: () => isManager() },
  { id: "settings", label: "إعدادات المتجر", icon: "gear",
    show: () => isManager() },
  { id: "account", label: "حسابي", icon: "user", show: () => !!me },
];
const VIEW_TITLES = Object.fromEntries(NAV.map((n) => [n.id, n.label]));

function attentionCount() {
  return orders.filter((o) => o.status === "new").length;
}
function renderNav() {
  const items = NAV.filter((n) => n.show());
  const main = items.filter((n) => n.main);
  const secondary = items.filter((n) => !n.main);
  const itemHtml = (n) =>
    '<button class="nav-item' + (currentView === n.id ? " active" : "") +
    '" data-nav="' + n.id + '">' + icon(n.icon) + esc(n.label) +
    (n.id === "orders" && attentionCount()
      ? '<span class="count">' + num(attentionCount()) + "</span>" : "") +
    "</button>";
  $("sideNav").innerHTML =
    main.map(itemHtml).join("") +
    (secondary.length
      ? '<div class="nav-label">الإدارة</div>' + secondary.map(itemHtml).join("")
      : "");
  $("sideFoot").innerHTML =
    (me && me.role === "platform_admin"
      ? '<a class="nav-item" href="/admin">' + icon("shield") + "لوحة مشرف المنصة</a>"
      : "") +
    (me && me.role === "driver"
      ? '<a class="nav-item" href="/driver">' + icon("truck") + "واجهة مهام المندوب</a>"
      : "");
  const bottomItems = [...main, ...secondary.filter((n) => n.id === "account")].slice(0, 5);
  $("bottomNav").innerHTML = bottomItems.map((n) =>
    '<button class="' + (currentView === n.id ? "active" : "") +
    '" data-nav="' + n.id + '">' + icon(n.icon) + esc(n.label) +
    (n.id === "orders" && attentionCount()
      ? '<span class="count">' + num(attentionCount()) + "</span>" : "") +
    "</button>").join("");
  document.querySelectorAll("[data-nav]").forEach((b) => {
    b.onclick = () => go(b.getAttribute("data-nav"));
  });
  $("brandMerchant").textContent =
    (me && (me.merchantName || ROLE_AR[me.role])) || "—";
  $("userName").textContent = me ? me.name : "—";
  $("userRole").textContent = me ? (ROLE_AR[me.role] || me.role) : "—";
  $("userAvatar").textContent = me ? initials(me.name) : "؟";
  $("pageTitle").textContent = VIEW_TITLES[currentView] || "";
  $("topActions").innerHTML =
    inMerchant() && me.role !== "driver"
      ? '<button class="btn" id="topNewOrder">' + icon("plus") + "طلب جديد</button>"
      : me && me.role === "driver"
        ? '<a class="btn" href="/driver">' + icon("truck") + "مهامي اليوم</a>"
        : "";
  const nb = $("topNewOrder");
  if (nb) nb.onclick = () => openCreateOrder();
}
function go(view) {
  currentView = view;
  if (location.hash !== "#/" + view) {
    history.replaceState(null, "", "#/" + view);
  }
  renderNav();
  renderView();
  $("viewRoot").focus({ preventScroll: true });
  window.scrollTo({ top: 0 });
}
$("logoutBtn").onclick = async () => {
  try { await api("POST", "/logout", {}); } catch {}
  me = null; orders = []; drivers = []; pendingReturns = []; handovers = [];
  selectedOrders.clear();
  boot();
};

/* ================= data ================= */
async function loadCore() {
  if (!inMerchant()) return;
  const [ordersRes, driversRes, returnsRes] = await Promise.all([
    api("GET", mp("/orders")),
    // Drivers cannot list the merchant roster (least privilege).
    me.role === "driver"
      ? Promise.resolve({ drivers: [] })
      : api("GET", mp("/drivers")),
    api("GET", mp("/returns/pending")),
  ]);
  orders = ordersRes.orders;
  pendingReturns = returnsRes.returns;
  drivers = await Promise.all(driversRes.drivers.map(async (d) => {
    const out = { ...d, summary: null, location: null, locationAge: null,
      locationSharing: d.locationSharing === true };
    try {
      out.summary = (await api("GET",
        mp("/drivers/" + encodeURIComponent(d.id) + "/cod-summary"))).summary;
    } catch {}
    if (me.role !== "driver" || me.driverId === d.id) {
      try {
        const loc = await api("GET",
          mp("/drivers/" + encodeURIComponent(d.id) + "/location"));
        out.location = loc.location;
        out.locationAge = loc.ageSeconds;
        out.locationSharing = loc.locationSharing;
      } catch {}
    }
    return out;
  }));
  if (me.role !== "driver") {
    try { handovers = (await api("GET", mp("/handovers"))).handovers; }
    catch { handovers = []; }
  }
}
async function reload(rerender = true) {
  await loadCore();
  renderNav();
  if (rerender) renderView();
}
function viewError(err, retry) {
  $("viewRoot").innerHTML = errorState(err.message);
  wireRetry($("viewRoot"), retry);
}

/* ================= orders workspace ================= */
const FILTERS = [
  { id: "all", label: "الكل", match: () => true },
  { id: "new", label: "يحتاج إسنادًا", match: (o) => o.status === "new" },
  { id: "active", label: "قيد التوصيل", match: (o) => ACTIVE.includes(o.status) },
  { id: "decision", label: "يحتاج قرارًا",
    match: (o) => o.status === "failed" ||
      pendingReturns.some((r) => r.orderId === o.id) },
  { id: "delivered", label: "تم التسليم", match: (o) => o.status === "delivered" },
  { id: "closed", label: "مرتجع وملغي",
    match: (o) => ["returned", "cancelled"].includes(o.status) },
];
function kpiHtml() {
  const outstanding = drivers.reduce(
    (s, d) => s + (d.summary ? d.summary.outstandingMinor : 0), 0);
  const kpis = [
    { label: "بانتظار الإسناد", icon: "inbox", filter: "new",
      value: num(orders.filter((o) => o.status === "new").length),
      cls: attentionCount() ? "attention" : "" },
    { label: "قيد التوصيل الآن", icon: "truck", filter: "active",
      value: num(orders.filter((o) => ACTIVE.includes(o.status)).length) },
    { label: "سُلّم اليوم", icon: "check", filter: "delivered",
      value: num(orders.filter((o) =>
        o.status === "delivered" && isToday(o.updatedAt)).length) },
    { label: "يحتاج قرارًا", icon: "alert", filter: "decision",
      value: num(orders.filter(FILTERS[3].match).length),
      cls: orders.some(FILTERS[3].match) ? "problem" : "" },
    { label: "نقد بيد المناديب", icon: "cash", view: "cash",
      value: money(outstanding) },
  ];
  return '<div class="kpi-row">' + kpis.map((k) =>
    '<button class="kpi ' + (k.cls || "") + '" data-kpi="' +
    (k.filter || "") + '" data-kpi-view="' + (k.view || "") + '">' +
    '<span class="k-label">' + icon(k.icon) + esc(k.label) + "</span>" +
    '<span class="k-value u16">' + esc(k.value) + "</span>" +
    "</button>").join("") + "</div>";
}
function visibleOrders() {
  const filter = FILTERS.find((f) => f.id === orderFilter) || FILTERS[0];
  const q = orderSearch.trim().toLowerCase();
  return orders
    .filter(filter.match)
    .filter((o) => !q ||
      [o.customerName, o.customerPhone, o.dropoffAddress,
       o.externalRef || "", driverName(o.driverId)]
        .join(" ").toLowerCase().includes(q))
    .sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)));
}
function orderRow(o) {
  const canBulk = isManager() && o.status === "new";
  const quickAssign = isManager() && o.status === "new" && drivers.length
    ? '<span class="assign-inline"><select id="qa-' + esc(o.id) +
      '" aria-label="اختر مندوبًا">' +
      drivers.map((d) => '<option value="' + esc(d.id) + '">' +
        esc(d.name) + "</option>").join("") +
      '</select><button class="btn sm" data-quick-assign="' + esc(o.id) +
      '">إسناد</button></span>'
    : "";
  return '<tr class="clickable" data-order="' + esc(o.id) + '">' +
    (isManager()
      ? '<td>' + (canBulk
          ? '<input type="checkbox" data-select="' + esc(o.id) + '"' +
            (selectedOrders.has(o.id) ? " checked" : "") +
            ' aria-label="تحديد الطلب" class="u37">'
          : "") + "</td>"
      : "") +
    '<td><span class="cell-main">' + esc(o.customerName) + "</span>" +
    '<div class="cell-sub ltr">' + esc(o.customerPhone) + "</div>" +
    (o.externalRef
      ? '<div class="cell-sub ltr">' + esc(o.externalRef) + "</div>" : "") +
    "</td>" +
    "<td>" + esc(o.dropoffAddress) +
    '<div class="cell-sub">' + esc(o.items.map((i) =>
      i.description + " ×" + num(i.quantity)).join("، ")) + "</div></td>" +
    '<td class="td-status">' + chip(o.status) +
    '<div class="cell-sub">' + esc(ago(o.createdAt)) + "</div></td>" +
    "<td>" + (o.driverId ? esc(driverName(o.driverId))
      : '<span class="muted">غير مُسند</span>') + "</td>" +
    '<td class="money">' +
    (o.codAmountMinor > 0 ? money(o.codAmountMinor)
      : '<span class="muted">مدفوع</span>') + "</td>" +
    "<td>" + quickAssign + "</td></tr>";
}
function renderOrders() {
  const root = $("viewRoot");
  const list = visibleOrders();
  const bulkBar = isManager() && selectedOrders.size
    ? '<div class="banner info">' + icon("users") +
      "<div><b>" + num(selectedOrders.size) + " طلبًا محددًا.</b> أسندها كلها لمندوب واحد:</div>" +
      '<span class="spacer"></span>' +
      '<span class="assign-inline"><select id="bulkDriver" aria-label="مندوب الإسناد الجماعي">' +
      drivers.map((d) => '<option value="' + esc(d.id) + '">' +
        esc(d.name) + "</option>").join("") +
      '</select><button class="btn sm" id="bulkAssignBtn">إسناد الكل</button>' +
      '<button class="btn ghost sm" id="bulkClearBtn">إلغاء التحديد</button></span></div>'
    : "";
  root.innerHTML =
    (me.role === "driver"
      ? '<div class="banner info">' + icon("truck") +
        "<div>هذه طلباتك المسندة. العمل الميداني الكامل في واجهة المندوب.</div>" +
        '<span class="spacer"></span><a class="btn sm" href="/driver">فتح مهامي</a></div>'
      : "") +
    kpiHtml() + bulkBar +
    '<div class="toolbar"><div class="filter-tabs" role="tablist">' +
    FILTERS.map((f) =>
      '<button data-filter="' + f.id + '"' +
      (orderFilter === f.id ? ' class="active"' : "") + ">" +
      esc(f.label) + '<span class="n">' +
      num(orders.filter(f.match).length) + "</span></button>").join("") +
    '</div><div class="spacer"></div>' +
    '<div class="search-box u38">' + icon("search") +
    '<input id="orderSearch" placeholder="ابحث بالعميل أو الجوال أو العنوان" value="' +
    esc(orderSearch) + '" aria-label="بحث في الطلبات"></div>' +
    '<button class="btn secondary" id="refreshOrders">' + icon("refresh") +
    "تحديث</button></div>" +
    '<div class="card"><div class="table-wrap">' +
    (list.length
      ? '<table class="orders-table"><thead><tr>' +
        (isManager() ? "<th></th>" : "") +
        "<th>العميل</th><th>وجهة التسليم</th><th>الحالة</th><th>المندوب</th>" +
        "<th>التحصيل</th><th></th></tr></thead><tbody>" +
        list.map(orderRow).join("") + "</tbody></table>"
      : emptyState({
          title: orders.length ? "لا طلبات مطابقة" : "لا طلبات بعد",
          body: orders.length
            ? "جرّب تبويبًا آخر أو امسح البحث."
            : "أنشئ أول طلب وسيظهر هنا مع حالته ومندوبه ومبلغ تحصيله.",
          actionHtml: !orders.length && me.role !== "driver"
            ? '<button class="btn" id="emptyNewOrder">' + icon("plus") +
              "إنشاء أول طلب</button>" : "",
        })) +
    "</div></div>";
  root.querySelectorAll("[data-kpi]").forEach((b) => {
    b.onclick = () => {
      if (b.getAttribute("data-kpi-view")) return go(b.getAttribute("data-kpi-view"));
      orderFilter = b.getAttribute("data-kpi") || "all";
      renderOrders();
    };
  });
  root.querySelectorAll("[data-filter]").forEach((b) => {
    b.onclick = () => { orderFilter = b.getAttribute("data-filter"); renderOrders(); };
  });
  const search = $("orderSearch");
  search.oninput = () => {
    orderSearch = search.value;
    const pos = search.selectionStart;
    renderOrders();
    const again = $("orderSearch");
    again.focus();
    again.setSelectionRange(pos, pos);
  };
  $("refreshOrders").onclick = async (e) => {
    await busy(e.currentTarget, async () => {
      try { await reload(); toast("حُدّثت الطلبات."); }
      catch (err) { toast(err.message, false); }
    });
  };
  const emptyBtn = $("emptyNewOrder");
  if (emptyBtn) emptyBtn.onclick = () => openCreateOrder();
  root.querySelectorAll("[data-select]").forEach((cb) => {
    cb.onclick = (e) => e.stopPropagation();
    cb.onchange = () => {
      if (cb.checked) selectedOrders.add(cb.getAttribute("data-select"));
      else selectedOrders.delete(cb.getAttribute("data-select"));
      renderOrders();
    };
  });
  root.querySelectorAll("[data-quick-assign]").forEach((b) => {
    b.onclick = async (e) => {
      e.stopPropagation();
      const orderId = b.getAttribute("data-quick-assign");
      const driverId = $("qa-" + orderId).value;
      await busy(b, async () => {
        try {
          await api("POST", mp("/orders/" + encodeURIComponent(orderId) + "/assign"),
            { driverId });
          toast("أُسند الطلب إلى " + driverName(driverId) + ".");
          await reload();
        } catch (err) { toast(err.message, false); }
      });
    };
  });
  root.querySelectorAll("select[id^='qa-']").forEach((s) => {
    s.onclick = (e) => e.stopPropagation();
  });
  const bulkBtn = $("bulkAssignBtn");
  if (bulkBtn) bulkBtn.onclick = async () => {
    const driverId = $("bulkDriver").value;
    await busy(bulkBtn, async () => {
      let ok = 0;
      for (const orderId of [...selectedOrders]) {
        try {
          await api("POST", mp("/orders/" + encodeURIComponent(orderId) + "/assign"),
            { driverId });
          ok++;
        } catch {}
      }
      selectedOrders.clear();
      toast("أُسند " + num(ok) + " طلبًا إلى " + driverName(driverId) + ".",
        ok > 0);
      await reload();
    });
  };
  const bulkClear = $("bulkClearBtn");
  if (bulkClear) bulkClear.onclick = () => { selectedOrders.clear(); renderOrders(); };
  root.querySelectorAll("[data-order]").forEach((row) => {
    row.onclick = () => openOrderDrawer(row.getAttribute("data-order"));
  });
}

/* ================= order drawer ================= */
function closeDrawer() { $("drawerRoot").innerHTML = ""; }
async function openOrderDrawer(orderId) {
  const order = orders.find((o) => o.id === orderId);
  if (!order) return;
  $("drawerRoot").innerHTML =
    '<div class="drawer-wrap"><div class="drawer-backdrop" id="drawerBackdrop"></div>' +
    '<aside class="drawer" role="dialog" aria-modal="true" aria-label="تفاصيل الطلب">' +
    skeletonRows(6) + "</aside></div>";
  $("drawerBackdrop").onclick = closeDrawer;
  const onKey = (e) => {
    if (e.key === "Escape") {
      closeDrawer();
      document.removeEventListener("keydown", onKey);
    }
  };
  document.addEventListener("keydown", onKey);
  let detail = { order, events: [], proofs: [] };
  try {
    detail = await api("GET", mp("/orders/" + encodeURIComponent(orderId)));
  } catch (err) {
    toast(err.message, false);
  }
  renderDrawer(detail);
}
function renderDrawer({ order: o, events, proofs }) {
  const pending = pendingReturns.find((r) => r.orderId === o.id);
  const actions = [];
  if (isManager() && ["new", "assigned"].includes(o.status)) {
    actions.push(
      '<div class="field u35"><label for="drawerDriver">' +
      (o.status === "new" ? "إسناد إلى مندوب" : "إعادة الإسناد إلى") +
      '</label><span class="assign-inline u39">' +
      '<select id="drawerDriver" class="u30">' +
      drivers.map((d) => '<option value="' + esc(d.id) + '"' +
        (o.driverId === d.id ? " selected" : "") + ">" + esc(d.name) +
        "</option>").join("") +
      '</select><button class="btn" id="drawerAssign">' +
      (o.status === "new" ? "إسناد" : "نقل") + "</button></span></div>");
  }
  if (isManager() && o.status === "assigned") {
    actions.push('<button class="btn secondary block" id="drawerUnassign">فك الإسناد وإعادته جديدًا</button>');
  }
  if (isManager() && pending) {
    actions.push('<button class="btn block" id="drawerConfirmReturn">' +
      icon("check") + "تأكيد استلام المرتجع فعليًا</button>");
  }
  if (o.status === "delivered" && proofs.some((p) => p.type === "photo")) {
    actions.push('<button class="btn secondary block" id="drawerProof">' +
      icon("eye") + "عرض صورة إثبات التسليم</button>");
  }
  if (["picked_up", "in_transit", "failed"].includes(o.status) &&
      (isManager() || me.role === "driver")) {
    actions.push('<button class="btn danger-ghost block" id="drawerReturn">' +
      icon("undo") + "تسجيل مرتجع للمتجر</button>");
  }
  if (isManager() && ["new", "assigned"].includes(o.status)) {
    actions.push('<button class="btn danger-ghost block" id="drawerCancel">إلغاء الطلب</button>');
  }
  const timeline = events.length
    ? '<ul class="timeline">' + events.map((e, i) =>
        '<li class="done' + (i === events.length - 1 ? " current" : "") + '">' +
        '<div class="t-title">' + esc(STATUS_AR[e.toStatus] || e.toStatus) + "</div>" +
        '<div class="t-when">' + esc(when(e.at)) + " · " + esc(ago(e.at)) + "</div>" +
        (e.note ? '<div class="t-note">' + esc(e.note) + "</div>" : "") +
        "</li>").join("") + "</ul>"
    : '<p class="muted">لا أحداث مسجلة بعد.</p>';
  const proofText = proofs.length
    ? proofs.map((p) => (p.type === "photo" ? "صورة إثبات" : "رمز تأكيد العميل") +
        " — " + when(p.at)).join("، ")
    : "لا إثبات تسليم بعد";
  document.querySelector(".drawer").innerHTML =
    '<div class="drawer-head"><div>' +
    "<h2>" + esc(o.customerName) + "</h2>" +
    '<div class="u40">' + chip(o.status) +
    ' <span class="muted">أُنشئ ' + esc(ago(o.createdAt)) + "</span></div></div>" +
    '<div class="spacer"></div>' +
    '<button class="icon-btn" id="drawerClose" aria-label="إغلاق">' +
    icon("x") + "</button></div>" +
    (pending
      ? '<div class="banner warn u35">' + icon("alert") +
        "<div><b>مرتجع بانتظار تأكيد الاستلام.</b> السبب: " +
        esc(pending.reason) + "</div></div>"
      : "") +
    '<dl class="kv">' +
    "<dt>جوال العميل</dt><dd><a class='ltr' href='tel:" + esc(o.customerPhone) +
      "'>" + esc(o.customerPhone) + "</a></dd>" +
    "<dt>وجهة التسليم</dt><dd>" + esc(o.dropoffAddress) + "</dd>" +
    "<dt>نقطة الاستلام</dt><dd>" + esc(o.pickupAddress) + "</dd>" +
    "<dt>الأصناف</dt><dd>" + esc(o.items.map((i) =>
      i.description + " ×" + num(i.quantity)).join("، ")) + "</dd>" +
    "<dt>التحصيل</dt><dd class='money'>" +
      (o.codAmountMinor > 0 ? money(o.codAmountMinor) + " عند الاستلام"
        : "مدفوع مسبقًا") + "</dd>" +
    "<dt>المندوب</dt><dd>" +
      (o.driverId ? esc(driverName(o.driverId)) : "غير مُسند بعد") + "</dd>" +
    (o.externalRef
      ? "<dt>مرجع متجرك</dt><dd class='ltr'>" + esc(o.externalRef) + "</dd>" : "") +
    "<dt>إثبات التسليم</dt><dd>" + esc(proofText) + "</dd>" +
    "</dl>" +
    '<div class="u29">' + actions.join("") + "</div>" +
    '<div><h3 class="u41">سجل الحالة</h3>' + timeline + "</div>" +
    (o.trackingToken
      ? '<hr class="u35"><div>' +
        '<h3 class="u42">رابط تتبع العميل</h3>' +
        '<p class="muted u43">شاركه مع العميل ليرى حالة طلبه دون حساب.</p>' +
        '<div class="u7"><input readonly dir="ltr" id="drawerTrack" value="' +
        esc(location.origin + "/track/" + o.trackingToken) + '">' +
        '<button class="btn secondary" id="drawerCopyTrack" class="u8">نسخ</button></div></div>'
      : "");
  $("drawerClose").onclick = closeDrawer;
  if ($("drawerCopyTrack")) $("drawerCopyTrack").onclick = async () => {
    try {
      await navigator.clipboard.writeText($("drawerTrack").value);
      toast("نُسخ رابط التتبع.");
    } catch { $("drawerTrack").select(); toast("انسخ الرابط المحدد.", false); }
  };
  const act = async (fn, successText) => {
    try {
      await fn();
      toast(successText);
      closeDrawer();
      await reload();
    } catch (err) { toast(err.message, false); }
  };
  const assignBtn = $("drawerAssign");
  if (assignBtn) assignBtn.onclick = () => busy(assignBtn, () =>
    act(() => api("POST", mp("/orders/" + encodeURIComponent(o.id) + "/assign"),
      { driverId: $("drawerDriver").value }),
      "أُسند الطلب إلى " + driverName($("drawerDriver").value) + "."));
  const unassignBtn = $("drawerUnassign");
  if (unassignBtn) unassignBtn.onclick = async () => {
    if (!await confirmDialog({
      title: "فك إسناد الطلب؟",
      body: "سيعود الطلب «جديدًا» بانتظار إسناد آخر، ويختفي من مهام المندوب الحالي.",
      confirmText: "فك الإسناد",
    })) return;
    await act(() => api("POST",
      mp("/orders/" + encodeURIComponent(o.id) + "/unassign"), {}),
      "فُك الإسناد.");
  };
  const cancelBtn = $("drawerCancel");
  if (cancelBtn) cancelBtn.onclick = async () => {
    if (!await confirmDialog({
      title: "إلغاء هذا الطلب؟",
      body: "الإلغاء نهائي ويُسجل في سجل الطلب. لن يصل للعميل.",
      confirmText: "نعم، إلغاء الطلب", danger: true,
    })) return;
    await act(() => api("POST",
      mp("/orders/" + encodeURIComponent(o.id) + "/status"),
      { to: "cancelled", reasonCode: "merchant_cancelled" }),
      "أُلغي الطلب.");
  };
  const returnBtn = $("drawerReturn");
  if (returnBtn) returnBtn.onclick = async () => {
    const reason = await promptDialog({
      title: "تسجيل مرتجع",
      label: "سبب الإرجاع للمتجر",
      placeholder: "مثال: رفض العميل الاستلام",
      confirmText: "تسجيل المرتجع",
    });
    if (!reason) return;
    await act(() => api("POST",
      mp("/orders/" + encodeURIComponent(o.id) + "/return"),
      { reasonCode: "other", note: reason }),
      "سُجل المرتجع بانتظار تأكيد الاستلام.");
  };
  const confirmBtn = $("drawerConfirmReturn");
  if (confirmBtn) confirmBtn.onclick = () => busy(confirmBtn, () =>
    act(() => api("POST",
      mp("/returns/" + encodeURIComponent(pending.id) + "/confirm"), {}),
      "تأكد استلام المرتجع."));
  const proofBtn = $("drawerProof");
  if (proofBtn) proofBtn.onclick = async () => {
    await busy(proofBtn, async () => {
      try {
        const res = await fetch(
          mp("/orders/" + encodeURIComponent(o.id) + "/proof-photo"),
          { credentials: "same-origin" });
        if (!res.ok) throw new Error("تعذّر جلب صورة الإثبات.");
        const url = URL.createObjectURL(await res.blob());
        const wrap = openModal(
          "<h2>صورة إثبات التسليم</h2>" +
          '<img alt="صورة إثبات تسليم الطلب" class="u44">' +
          '<div class="modal-actions"><button class="btn secondary" id="proofClose">إغلاق</button></div>',
          { wide: true });
        wrap.querySelector("img").src = url;
        wrap.querySelector("#proofClose").onclick = () => {
          URL.revokeObjectURL(url);
          closeModal();
        };
      } catch (err) { toast(err.message, false); }
    });
  };
}

/* ================= create order ================= */
function openCreateOrder() {
  const wrap = openModal(
    "<h2>طلب جديد</h2>" +
    '<p class="muted u45">ثلاثة أقسام قصيرة. الحقول بلا نجمة اختيارية.</p>' +
    '<form id="createOrderForm" novalidate>' +
    '<div class="form-section"><h3>' + icon("user") + "العميل</h3>" +
    '<div class="form-grid">' +
    '<div class="field"><label for="coCustomer">اسم العميل *</label>' +
    '<input id="coCustomer" maxlength="120" autocomplete="off"></div>' +
    '<div class="field"><label for="coPhone">جوال العميل *</label>' +
    '<input id="coPhone" maxlength="20" dir="ltr" inputmode="tel" placeholder="05xxxxxxxx"></div>' +
    "</div></div>" +
    '<div class="form-section"><h3>' + icon("nav") + "الاستلام والتسليم</h3>" +
    '<div class="field"><label for="coPickup">عنوان الاستلام *</label>' +
    '<input id="coPickup" maxlength="500" placeholder="مستودع المتجر، الحي، الشارع"></div>' +
    '<div class="field"><label for="coDropoff">عنوان التسليم *</label>' +
    '<input id="coDropoff" maxlength="500" placeholder="الحي، الشارع، رقم المبنى أو علامة مميزة"></div>' +
    '<div class="form-grid">' +
    '<div class="field"><label for="coLat">خط عرض التسليم</label>' +
    '<input id="coLat" type="number" step="any" min="-90" max="90" dir="ltr" placeholder="24.7136">' +
    '<div class="hint">اختياري — يساعد المندوب على الملاحة.</div></div>' +
    '<div class="field"><label for="coLng">خط طول التسليم</label>' +
    '<input id="coLng" type="number" step="any" min="-180" max="180" dir="ltr" placeholder="46.6753"></div>' +
    "</div></div>" +
    '<div class="form-section"><h3>' + icon("box") + "الأصناف والتحصيل</h3>" +
    '<div class="form-grid">' +
    '<div class="field"><label for="coItem">وصف الأصناف *</label>' +
    '<input id="coItem" maxlength="300" placeholder="مثال: صندوقان — عطور"></div>' +
    '<div class="field"><label for="coQty">الكمية *</label>' +
    '<input id="coQty" type="number" min="1" value="1"></div>' +
    '<div class="field"><label for="coCod">التحصيل عند الاستلام (ريال)</label>' +
    '<input id="coCod" type="number" min="0" step="0.01" value="0">' +
    '<div class="hint">صفر يعني مدفوعًا مسبقًا.</div></div>' +
    '<div class="field"><label for="coExternalRef">مرجع الطلب في متجرك</label>' +
    '<input id="coExternalRef" maxlength="120" dir="ltr" placeholder="STORE-1001">' +
    '<div class="hint">اختياري وفريد — يمنع تكرار الطلب عند إعادة الإرسال.</div></div>' +
    "</div></div>" +
    '<div class="modal-actions">' +
    '<button class="btn lg" id="createOrderBtn" type="submit">إنشاء الطلب</button>' +
    '<button class="btn secondary lg" type="button" id="createOrderCancel">إلغاء</button>' +
    "</div></form>",
    { wide: true });
  wrap.querySelector("#createOrderCancel").onclick = closeModal;
  wrap.querySelector("#createOrderForm").onsubmit = async (e) => {
    e.preventDefault();
    clearFieldErrors(wrap);
    const required = [
      ["coCustomer", "أدخل اسم العميل."],
      ["coPhone", "أدخل جوال العميل."],
      ["coPickup", "أدخل عنوان الاستلام."],
      ["coDropoff", "أدخل عنوان التسليم."],
      ["coItem", "صف الأصناف باختصار."],
    ];
    for (const [id, msg] of required) {
      if (!$(id).value.trim()) return fieldError(id, msg);
    }
    const latRaw = $("coLat").value, lngRaw = $("coLng").value;
    if ((latRaw === "") !== (lngRaw === "")) {
      return fieldError(latRaw === "" ? "coLat" : "coLng",
        "أدخل الإحداثيين معًا أو اتركهما فارغين.");
    }
    const lat = parseFloat(latRaw), lng = parseFloat(lngRaw);
    await busy($("createOrderBtn"), async () => {
      try {
        const data = await api("POST", mp("/orders"), {
          customerName: $("coCustomer").value.trim(),
          customerPhone: $("coPhone").value.trim(),
          pickupAddress: $("coPickup").value.trim(),
          dropoffAddress: $("coDropoff").value.trim(),
          ...(Number.isFinite(lat) && Number.isFinite(lng)
            ? { dropoffLocation: { lat, lng } } : {}),
          items: [{ description: $("coItem").value.trim(),
            quantity: parseInt($("coQty").value, 10) || 1 }],
          codAmountMinor: Math.round(parseFloat($("coCod").value || "0") * 100),
          ...($("coExternalRef").value.trim()
            ? { externalRef: $("coExternalRef").value.trim() } : {}),
        });
        closeModal();
        toast("أُنشئ طلب " + data.order.customerName + ". أسنده لمندوب من القائمة.");
        orderFilter = "new";
        await reload();
      } catch (err) { toast(err.message, false); }
    });
  };
}

/* ================= drivers ================= */
function driverLoad(d) {
  const mine = orders.filter((o) => o.driverId === d.id);
  return {
    active: mine.filter((o) => ACTIVE.includes(o.status)).length,
    deliveredToday: mine.filter((o) =>
      o.status === "delivered" && isToday(o.updatedAt)).length,
  };
}
function locationCell(d) {
  if (d.location) {
    const age = d.locationAge == null ? ""
      : d.locationAge < 60 ? "الآن"
      : d.locationAge < 3600
        ? "قبل " + num(Math.round(d.locationAge / 60)) + " دقيقة"
        : "قبل " + num(Math.round(d.locationAge / 3600)) + " ساعة";
    return '<a target="_blank" rel="noopener" href="https://www.google.com/maps/dir/?api=1&destination=' +
      d.location.lat + "," + d.location.lng + '">على الخريطة</a>' +
      '<div class="cell-sub">' + esc(age) +
      (d.locationSharing ? "" : " · المشاركة متوقفة") + "</div>";
  }
  return '<span class="muted">' +
    (d.locationSharing ? "بانتظار أول موقع" : "المشاركة متوقفة") + "</span>";
}
function renderDrivers() {
  const root = $("viewRoot");
  root.innerHTML =
    '<div class="page-head"><div><h2>المناديب</h2>' +
    "<p>حمل كل مندوب اليوم، والنقد المستحق عليه، وآخر موقع معروف.</p></div>" +
    '<div class="spacer"></div>' +
    (isManager()
      ? '<button class="btn" id="addDriverBtn">' + icon("plus") + "مندوب جديد</button>"
      : "") + "</div>" +
    '<div class="card"><div class="table-wrap">' +
    (drivers.length
      ? "<table><thead><tr><th>المندوب</th><th>حمل اليوم</th>" +
        "<th>المستحق عليه</th><th>آخر موقع</th><th></th></tr></thead><tbody>" +
        drivers.map((d) => {
          const load = driverLoad(d);
          const outstanding = d.summary ? d.summary.outstandingMinor : 0;
          return "<tr><td><span class='cell-main'>" + esc(d.name) + "</span>" +
            '<div class="cell-sub"><span class="ltr">' + esc(d.phone) + "</span>" +
            (d.vehicle ? " · " + esc(d.vehicle) : "") + "</div></td>" +
            "<td>" + num(load.active) + " قيد التوصيل" +
            '<div class="cell-sub">' + num(load.deliveredToday) +
            " سُلّم اليوم</div></td>" +
            '<td class="money">' +
            (outstanding > 0 ? money(outstanding)
              : '<span class="muted">لا مستحق</span>') + "</td>" +
            "<td>" + locationCell(d) + "</td>" +
            "<td>" + (isManager() && outstanding > 0
              ? '<button class="btn secondary sm" data-handover="' +
                esc(d.id) + '">استلام نقد</button>' : "") + "</td></tr>";
        }).join("") + "</tbody></table>"
      : emptyState({
          icon: "truck", title: "لا مناديب بعد",
          body: "أضف أول مندوب ليبدأ استلام الطلبات من واجهته على الجوال.",
          actionHtml: isManager()
            ? '<button class="btn" id="emptyAddDriver">' + icon("plus") +
              "إضافة مندوب</button>" : "",
        })) +
    "</div></div>";
  const add = () => openAddDriver();
  if ($("addDriverBtn")) $("addDriverBtn").onclick = add;
  if ($("emptyAddDriver")) $("emptyAddDriver").onclick = add;
  root.querySelectorAll("[data-handover]").forEach((b) => {
    b.onclick = () => openHandover(b.getAttribute("data-handover"));
  });
}
function openAddDriver() {
  const wrap = openModal(
    "<h2>مندوب جديد</h2>" +
    '<p class="muted u45">سيحصل على مفتاح وصول يظهر مرة واحدة — سلّمه له بنفسك.</p>' +
    '<form id="addDriverForm" novalidate>' +
    '<div class="field"><label for="drName">الاسم *</label>' +
    '<input id="drName" maxlength="120"></div>' +
    '<div class="form-grid">' +
    '<div class="field"><label for="drEmail">البريد الإلكتروني *</label>' +
    '<input id="drEmail" dir="ltr" inputmode="email"></div>' +
    '<div class="field"><label for="drPhone">الجوال *</label>' +
    '<input id="drPhone" maxlength="20" dir="ltr" inputmode="tel" placeholder="05xxxxxxxx"></div>' +
    "</div>" +
    '<div class="field"><label for="drVehicle">المركبة</label>' +
    '<input id="drVehicle" maxlength="80" placeholder="مثال: دراجة نارية — لوحة أ ب ج 1234"></div>' +
    '<div class="modal-actions">' +
    '<button class="btn lg" type="submit" id="addDriverSubmit">إنشاء المندوب</button>' +
    '<button class="btn secondary lg" type="button" id="addDriverCancel">إلغاء</button>' +
    "</div></form>");
  wrap.querySelector("#addDriverCancel").onclick = closeModal;
  wrap.querySelector("#addDriverForm").onsubmit = async (e) => {
    e.preventDefault();
    clearFieldErrors(wrap);
    if (!$("drName").value.trim()) return fieldError("drName", "أدخل اسم المندوب.");
    if (!$("drEmail").value.trim()) return fieldError("drEmail", "أدخل البريد.");
    if (!$("drPhone").value.trim()) return fieldError("drPhone", "أدخل الجوال.");
    await busy($("addDriverSubmit"), async () => {
      try {
        const data = await api("POST", mp("/drivers"), {
          name: $("drName").value.trim(),
          email: $("drEmail").value.trim(),
          phone: $("drPhone").value.trim(),
          vehicle: $("drVehicle").value.trim() || null,
        });
        closeModal();
        secretDialog({
          title: "أُنشئ المندوب " + $("drName").value.trim(),
          body: "مفتاح وصوله لواجهة المهام على الجوال. سلّمه له الآن — لن يظهر مجددًا، ويمكنه تعيين كلمة مرور لاحقًا من حسابه.",
          secret: data.accessKey,
        });
        await reload(false);
        renderNav();
        if (currentView === "drivers") renderDrivers();
      } catch (err) { toast(err.message, false); }
    });
  };
}

/* ================= cash & settlements ================= */
function openHandover(driverId) {
  const d = drivers.find((x) => x.id === driverId);
  if (!d || !d.summary) return;
  const outstanding = d.summary.outstandingMinor;
  const wrap = openModal(
    "<h2>استلام نقد من " + esc(d.name) + "</h2>" +
    '<p class="muted u46">المستحق عليه الآن <b>' +
    money(outstanding) + "</b>. المبلغ مملوء كاملًا؛ عدّله إن استلمت جزءًا فقط.</p>" +
    '<form id="handoverForm" novalidate>' +
    '<div class="field"><label for="hoAmount">المبلغ المستلم فعليًا (ريال) *</label>' +
    '<input id="hoAmount" type="number" min="0" step="0.01" value="' +
    (outstanding / 100) + '"></div>' +
    '<div class="field"><label for="hoNote">ملاحظة</label>' +
    '<input id="hoNote" maxlength="300" placeholder="مثال: تسليم نهاية الوردية"></div>' +
    '<div class="modal-actions">' +
    '<button class="btn lg" type="submit" id="hoSubmit">تأكيد الاستلام</button>' +
    '<button class="btn secondary lg" type="button" id="hoCancel">إلغاء</button>' +
    "</div></form>");
  wrap.querySelector("#hoCancel").onclick = closeModal;
  wrap.querySelector("#handoverForm").onsubmit = async (e) => {
    e.preventDefault();
    const amountMinor = Math.round(parseFloat($("hoAmount").value || "0") * 100);
    if (!(amountMinor > 0)) {
      return fieldError("hoAmount", "أدخل مبلغًا أكبر من صفر.");
    }
    if (amountMinor > outstanding) {
      return fieldError("hoAmount",
        "المبلغ أكبر من المستحق على المندوب (" + money(outstanding) + ").");
    }
    const partial = amountMinor < outstanding;
    if (partial && !await confirmDialog({
      title: "استلام جزئي؟",
      body: "ستستلم " + money(amountMinor) + " ويبقى على " + d.name +
        " مبلغ " + money(outstanding - amountMinor) + " مستحقًا.",
      confirmText: "نعم، استلام جزئي",
    })) return;
    await busy($("hoSubmit"), async () => {
      try {
        await api("POST",
          mp("/drivers/" + encodeURIComponent(driverId) + "/handovers"),
          { amountMinor, note: $("hoNote").value.trim() || null });
        closeModal();
        toast("استُلم " + money(amountMinor) + " من " + d.name + ".");
        await reload();
      } catch (err) { toast(err.message, false); }
    });
  };
}
function renderCash() {
  const root = $("viewRoot");
  const totalOutstanding = drivers.reduce(
    (s, d) => s + (d.summary ? d.summary.outstandingMinor : 0), 0);
  const totalCollected = drivers.reduce(
    (s, d) => s + (d.summary ? d.summary.totalCollectedMinor : 0), 0);
  const totalHanded = drivers.reduce(
    (s, d) => s + (d.summary ? d.summary.totalHandedOverMinor : 0), 0);
  const sortedHandovers = [...handovers].sort((a, b) =>
    String(b.at).localeCompare(String(a.at)));
  root.innerHTML =
    '<div class="page-head"><div><h2>النقد والتسويات</h2>' +
    "<p>إغلاق اليوم: ما حصّله المناديب، ما سلّموه، وما تبقّى عليهم.</p></div></div>" +
    '<div class="kpi-row u47">' +
    '<div class="kpi"><span class="k-label">' + icon("cash") +
    'المستحق على المناديب الآن</span><span class="k-value u16">' +
    money(totalOutstanding) + "</span></div>" +
    '<div class="kpi"><span class="k-label">' + icon("check") +
    'إجمالي ما سُلّم للمتجر</span><span class="k-value u16">' +
    money(totalHanded) + "</span></div>" +
    '<div class="kpi"><span class="k-label">' + icon("box") +
    'إجمالي المحصّل من العملاء</span><span class="k-value u16">' +
    money(totalCollected) + "</span></div></div>" +
    '<div class="card"><div class="table-wrap">' +
    (drivers.length
      ? "<table><thead><tr><th>المندوب</th><th>حصّل</th><th>سلّم للمتجر</th>" +
        "<th>المستحق عليه</th><th></th></tr></thead><tbody>" +
        drivers.map((d) => {
          const s = d.summary || { totalCollectedMinor: 0,
            totalHandedOverMinor: 0, outstandingMinor: 0 };
          return "<tr><td><span class='cell-main'>" + esc(d.name) + "</span>" +
            '<div class="cell-sub ltr">' + esc(d.phone) + "</div></td>" +
            '<td class="num">' + money(s.totalCollectedMinor) + "</td>" +
            '<td class="num">' + money(s.totalHandedOverMinor) + "</td>" +
            '<td class="money">' + (s.outstandingMinor > 0
              ? money(s.outstandingMinor)
              : '<span class="muted">مسوّى</span>') + "</td>" +
            "<td>" + (isManager() && s.outstandingMinor > 0
              ? '<button class="btn sm" data-handover="' + esc(d.id) +
                '">استلام النقد</button>' : "") + "</td></tr>";
        }).join("") + "</tbody></table>"
      : emptyState({ icon: "users", title: "لا مناديب بعد",
          body: "عند إضافة مناديب ستظهر تسوياتهم هنا." })) +
    "</div></div>" +
    (pendingReturns.length
      ? '<div class="section-title"><h2>مرتجعات بانتظار تأكيد الاستلام</h2></div>' +
        '<div class="card"><div class="list-rows">' +
        pendingReturns.map((r) => {
          const o = orders.find((x) => x.id === r.orderId);
          return '<div class="list-row"><div><b>' +
            esc(o ? o.customerName : "طلب") + "</b>" +
            '<div class="cell-sub">السبب: ' + esc(r.reason) + " · " +
            esc(ago(r.createdAt)) + "</div></div>" +
            '<span class="spacer"></span>' +
            (isManager()
              ? '<button class="btn secondary sm" data-confirm-return="' +
                esc(r.id) + '">تأكيد استلام البضاعة</button>' : "") +
            "</div>";
        }).join("") + "</div></div>"
      : "") +
    '<div class="section-title"><h2>سجل تسليم النقد</h2><div class="spacer"></div>' +
    (isManager()
      ? '<button class="btn secondary sm" id="exportSettlements">' +
        icon("download") + "تصدير التسويات CSV</button>" : "") +
    "</div>" +
    '<div class="card"><div class="table-wrap">' +
    (sortedHandovers.length
      ? "<table><thead><tr><th>المندوب</th><th>المبلغ</th><th>الوقت</th>" +
        "<th>ملاحظة</th></tr></thead><tbody>" +
        sortedHandovers.slice(0, 50).map((h) =>
          "<tr><td>" + esc(driverName(h.driverId)) + "</td>" +
          '<td class="money">' + money(h.amountMinor) + "</td>" +
          "<td>" + esc(when(h.at)) + "</td>" +
          "<td>" + esc(h.note || "—") + "</td></tr>").join("") +
        "</tbody></table>"
      : emptyState({ icon: "cash", title: "لا تسليمات نقد بعد",
          body: "عند استلام نقد من مندوب سيُسجل هنا ولا يُعدَّل." })) +
    "</div></div>";
  root.querySelectorAll("[data-handover]").forEach((b) => {
    b.onclick = () => openHandover(b.getAttribute("data-handover"));
  });
  root.querySelectorAll("[data-confirm-return]").forEach((b) => {
    b.onclick = async () => {
      await busy(b, async () => {
        try {
          await api("POST", mp("/returns/" +
            encodeURIComponent(b.getAttribute("data-confirm-return")) + "/confirm"), {});
          toast("تأكد استلام المرتجع.");
          await reload();
        } catch (err) { toast(err.message, false); }
      });
    };
  });
  const exp = $("exportSettlements");
  if (exp) exp.onclick = () => downloadCsv("/export/settlements.csv", "settlements.csv");
}
async function downloadCsv(suffix, filename) {
  try {
    const res = await fetch(mp(suffix), { credentials: "same-origin" });
    if (!res.ok) throw new Error("تعذّر التصدير (" + res.status + ").");
    const url = URL.createObjectURL(await res.blob());
    const a = document.createElement("a");
    a.href = url;
    a.download = filename;
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 4000);
    toast("نُزّل ملف " + filename + ".");
  } catch (err) { toast(err.message, false); }
}

/* ================= reports ================= */
async function renderReports() {
  const root = $("viewRoot");
  root.innerHTML =
    '<div class="page-head"><div><h2>التقارير</h2>' +
    "<p>إغلاق اليوم بالأرقام، ومراجعة الأسبوع للمالك.</p></div>" +
    '<div class="spacer"></div>' +
    (isManager()
      ? '<button class="btn secondary" id="exportOrders">' + icon("download") +
        "تصدير الطلبات CSV</button>" +
        '<label class="btn secondary u48">' + icon("upload") +
        'استيراد طلبات CSV<input type="file" id="importFile" accept=".csv,text/csv" class="hidden"></label>'
      : "") + "</div>" +
    '<div class="card card-pad"><div class="toolbar u4">' +
    "<h3>تقرير اليوم</h3><div class='spacer'></div>" +
    '<input type="date" id="reportDate" value="' + todayStr() +
    '" class="u49" aria-label="تاريخ التقرير">' +
    '<button class="btn secondary" id="reportBtn">عرض</button></div>' +
    '<div id="reportOut">' + skeletonRows(3) + "</div></div>" +
    (isManager()
      ? '<div class="card card-pad u6">' +
        '<div class="toolbar u4"><h3>مراجعة الأسبوع</h3>' +
        "<div class='spacer'></div>" +
        '<input type="date" id="weekStart" class="u49" aria-label="بداية الأسبوع">' +
        '<button class="btn secondary" id="weeklyBtn">عرض</button></div>' +
        '<p class="muted u43">سبعة أيام من التاريخ المختار: ' +
        "نتائج التسليم، أزمنة التوصيل، النقد، وأسباب التعذر.</p>" +
        '<div id="weeklyOut">' + skeletonRows(3) + "</div></div>"
      : "");
  const loadDaily = async () => {
    const out = $("reportOut");
    out.innerHTML = skeletonRows(3);
    try {
      const date = $("reportDate").value;
      const r = (await api("GET",
        mp("/reports/daily") + (date ? "?date=" + date : ""))).report;
      const stat = (label, value, sub) =>
        '<div class="kpi"><span class="k-label">' + esc(label) + "</span>" +
        '<span class="k-value u50">' +
        esc(value) + "</span>" +
        (sub ? '<span class="k-sub">' + esc(sub) + "</span>" : "") + "</div>";
      out.innerHTML =
        '<div class="stat-grid">' +
        stat("طلبات أُنشئت", num(r.ordersCreated)) +
        stat("سُلّمت", num(r.delivered),
          "نسبة النجاح " + num(Math.round(r.deliverySuccessRate * 100)) + "٪") +
        stat("تعذّر تسليمها", num(r.failed)) +
        stat("مرتجعة", num(r.returned),
          r.pendingReturns ? num(r.pendingReturns) + " بانتظار تأكيد الاستلام" : "") +
        stat("حُصّل اليوم", money(r.codCollectedMinor)) +
        stat("سُلّم للمتجر اليوم", money(r.codHandedOverMinor)) +
        stat("المستحق على المناديب", money(r.codOutstandingMinor)) +
        "</div>" +
        (r.drivers.length
          ? "<table><thead><tr><th>المندوب</th><th>تسليمات اليوم</th>" +
            "<th>حصّل اليوم</th></tr></thead><tbody>" +
            r.drivers.map((d) => "<tr><td>" + esc(d.driverName) + "</td><td>" +
              num(d.deliveredCount) + '</td><td class="num">' +
              money(d.collectedMinor) + "</td></tr>").join("") +
            "</tbody></table>"
          : "");
    } catch (err) {
      out.innerHTML = errorState(err.message);
      wireRetry(out, loadDaily);
    }
  };
  $("reportBtn").onclick = loadDaily;
  loadDaily();
  if (isManager()) {
    const monday = new Date();
    monday.setUTCDate(monday.getUTCDate() - ((monday.getUTCDay() + 6) % 7));
    $("weekStart").value = monday.toISOString().slice(0, 10);
    const loadWeekly = async () => {
      const out = $("weeklyOut");
      out.innerHTML = skeletonRows(3);
      try {
        const r = (await api("GET", mp("/reports/weekly") +
          "?weekStart=" + $("weekStart").value)).report;
        const mins = (v) => v == null ? "—"
          : v < 60 ? num(Math.round(v)) + " دقيقة"
          : num(Math.round(v / 60 * 10) / 10) + " ساعة";
        const stat = (label, value, sub) =>
          '<div class="kpi"><span class="k-label">' + esc(label) + "</span>" +
          '<span class="k-value u50">' +
          esc(value) + "</span>" +
          (sub ? '<span class="k-sub">' + esc(sub) + "</span>" : "") + "</div>";
        const reasons = Object.entries(r.failureReasons || {});
        out.innerHTML =
          '<div class="stat-grid">' +
          stat("طلبات الأسبوع", num(r.ordersCreated)) +
          stat("سُلّمت", num(r.delivered),
            "نسبة النجاح " + num(Math.round(r.deliverySuccessRate * 100)) + "٪") +
          stat("تعذّر", num(r.failed)) +
          stat("مرتجعة", num(r.returned)) +
          stat("وسيط زمن التوصيل", mins(r.medianAssignedToDeliveredMinutes),
            "من الإسناد إلى التسليم") +
          stat("وسيط من الإنشاء", mins(r.medianCreatedToDeliveredMinutes)) +
          stat("حُصّل", money(r.codCollectedMinor)) +
          stat("المستحق نهاية الأسبوع", money(r.codOutstandingMinor)) +
          "</div>" +
          (reasons.length
            ? "<h3 class='u65'>أسباب التعذر</h3><p>" +
              reasons.map(([reason, n]) =>
                esc(reason === "unspecified" ? "غير محدد" : reason) +
                " (" + num(n) + ")").join(" · ") + "</p>"
            : "") +
          (r.drivers && r.drivers.length
            ? "<table class='u2'><thead><tr><th>المندوب</th>" +
              "<th>سُلّم</th><th>تعذّر</th><th>مرتجع</th><th>حصّل</th>" +
              "<th>المستحق</th></tr></thead><tbody>" +
              r.drivers.map((d) => "<tr><td>" + esc(d.driverName) + "</td><td>" +
                num(d.delivered) + "</td><td>" + num(d.failed) + "</td><td>" +
                num(d.returned) + '</td><td class="num">' +
                money(d.codCollectedMinor) + '</td><td class="num">' +
                money(d.codOutstandingMinor) + "</td></tr>").join("") +
              "</tbody></table>"
            : "");
      } catch (err) {
        out.innerHTML = errorState(err.message);
        wireRetry(out, loadWeekly);
      }
    };
    $("weeklyBtn").onclick = loadWeekly;
    loadWeekly();
    $("exportOrders").onclick = () =>
      downloadCsv("/export/orders.csv", "orders.csv");
    $("importFile").onchange = async (e) => {
      const file = e.target.files[0];
      e.target.value = "";
      if (!file) return;
      try {
        const text = await file.text();
        const res = await fetch(mp("/orders/import"), {
          method: "POST",
          credentials: "same-origin",
          headers: { "content-type": "text/csv",
            "x-csrf-token": window.UI.csrfToken() },
          body: text,
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok) {
          const errors = (data.errors || [])
            .map((x) => "السطر " + x.row + ": " + x.message).join("\n");
          openModal("<h2>لم يُستورد شيء</h2>" +
            '<p class="muted u51">الاستيراد كله أو لا شيء. ' +
            "صحّح الأسطر التالية وأعد المحاولة:</p>" +
            '<div class="secret-box u52">' +
            esc(errors || (data.error && data.error.message) || "خطأ في الملف") +
            "</div>" +
            '<div class="modal-actions"><button class="btn" id="impClose">فهمت</button></div>');
          $("impClose").onclick = closeModal;
          return;
        }
        toast("استُورد " + num(data.imported ?? data.count ?? 0) + " طلبًا.");
        await reload(false);
        renderNav();
        renderReports();
      } catch (err) { toast(err.message, false); }
    };
  }
}

/* ================= billing ================= */
const SUB_STATUS_AR = { trial: "فترة تجريبية", active: "نشط",
  past_due: "متأخر السداد", cancelled: "ملغي" };
const SUB_CLASS = { trial: "new", active: "done", past_due: "problem",
  cancelled: "neutral" };
const INVOICE_STATUS_AR = { draft: "مسودة", issued: "صادرة",
  paid: "مدفوعة", void: "ملغاة" };
async function renderBilling() {
  const root = $("viewRoot");
  root.innerHTML = skeletonRows(6);
  try {
    const [view, invoicesRes, plansRes] = await Promise.all([
      api("GET", mp("/subscription")),
      api("GET", mp("/invoices")),
      api("GET", "/plans"),
    ]);
    const { subscription: sub, plan, usage } = view.subscription;
    const invoices = invoicesRes.invoices;
    const usageRow = (label, used, limit) => {
      const pct = limit ? Math.min(100, Math.round(used / limit * 100)) : 0;
      return '<div class="u53"><div class="u54">' +
        "<span>" + esc(label) + "</span><b class='num'>" + num(used) + " / " +
        (limit == null ? "غير محدود" : num(limit)) + "</b></div>" +
        (limit != null
          ? '<div class="usage-bar"><i class="' + (pct >= 100 ? "full" : "") +
            ' w' + (Math.round(pct / 5) * 5) + '"></i></div>' : "") + "</div>";
    };
    root.innerHTML =
      '<div class="page-head"><div><h2>الاشتراك والفواتير</h2>' +
      "<p>باقتك الحالية واستخدامك وفواتيرك.</p></div></div>" +
      '<div class="grid-2">' +
      '<div class="card card-pad"><h3 class="u41">اشتراكك</h3>' +
      (sub
        ? "<p>الباقة <b>" + esc(plan ? plan.name : "—") + '</b> ' +
          '<span class="chip ' + (SUB_CLASS[sub.status] || "neutral") + '">' +
          esc(SUB_STATUS_AR[sub.status] || sub.status) + "</span></p>" +
          (sub.status === "trial" && sub.trialEndsAt
            ? '<p class="muted u55">تنتهي الفترة التجريبية في ' +
              esc(dateOnly(sub.trialEndsAt)) + ".</p>" : "") +
          (plan && plan.pricePlaceholder
            ? '<div class="banner info u56">' + icon("alert") +
              "<div>سعر الباقة لم يُعتمد بعد؛ لن تُطالب بأي مبلغ قبل إعلان التسعير.</div></div>"
            : "") +
          '<div class="u6">' +
          usageRow("طلبات هذا الشهر", usage.ordersThisPeriod,
            plan && plan.limits.maxOrdersPerMonth) +
          usageRow("مناديب نشطون", usage.activeDrivers,
            plan && plan.limits.maxDrivers) +
          usageRow("مقاعد موظفين", usage.staffSeats,
            plan && plan.limits.maxStaffSeats) +
          "</div>"
        : '<p class="muted">لا اشتراك بعد — حسابك مُهيأ من إدارة المنصة. ' +
          "تواصل مع المنصة لاختيار باقة.</p>") +
      "</div>" +
      '<div class="card card-pad"><h3 class="u4">الباقات</h3>' +
      '<div class="plan-grid u57">' +
      plansRes.plans.map((p) =>
        '<div class="plan-card' +
        (plan && plan.id === p.id ? " current" : "") + '">' +
        "<h3>" + esc(p.name) +
        (plan && plan.id === p.id
          ? ' <span class="chip done">باقتك الحالية</span>' : "") + "</h3>" +
        '<div class="price">' +
        (p.pricePlaceholder ? "السعر لم يُعتمد بعد"
          : money(p.monthlyPriceMinor) + ' <span class="muted">/ شهر</span>') +
        "</div><ul>" +
        "<li>مناديب: " + (p.limits.maxDrivers ?? "غير محدود") + "</li>" +
        "<li>طلبات شهريًا: " + (p.limits.maxOrdersPerMonth ?? "غير محدود") + "</li>" +
        "<li>موظفون: " + (p.limits.maxStaffSeats ?? "غير محدود") + "</li>" +
        "</ul></div>").join("") +
      "</div></div></div>" +
      '<div class="section-title"><h2>الفواتير</h2></div>' +
      '<div class="card"><div class="table-wrap">' +
      (invoices.length
        ? "<table><thead><tr><th>الفاتورة</th><th>الفترة</th><th>الإجمالي</th>" +
          "<th>الحالة</th><th></th></tr></thead><tbody>" +
          invoices.map((inv) =>
            "<tr><td class='ltr'>" + esc(inv.number) + "</td>" +
            "<td>" + esc(dateOnly(inv.periodStart)) + " ← " +
            esc(dateOnly(inv.periodEnd)) + "</td>" +
            '<td class="money">' + money(inv.totalMinor) + "</td>" +
            '<td><span class="chip plain ' +
            (inv.status === "paid" ? "done" : inv.status === "void"
              ? "neutral" : "new") + '">' +
            esc(INVOICE_STATUS_AR[inv.status] || inv.status) + "</span></td>" +
            '<td><a target="_blank" rel="noopener" href="' +
            mp("/invoices/" + encodeURIComponent(inv.id) + ".html") +
            '">عرض وطباعة</a></td></tr>').join("") +
          "</tbody></table>"
        : emptyState({ icon: "file", title: "لا فواتير بعد",
            body: "ستظهر فاتورتك الأولى عند نهاية فترة الاشتراك." })) +
      "</div></div>";
  } catch (err) {
    viewError(err, renderBilling);
  }
}

/* ================= integrations ================= */
const DELIVERY_STATUS_AR = { pending: "بانتظار الإرسال",
  delivered: "تم الإرسال", failed: "فشل" };
async function renderIntegrations() {
  const root = $("viewRoot");
  root.innerHTML = skeletonRows(6);
  try {
    const [keysRes, hooksRes, deliveriesRes] = await Promise.all([
      api("GET", mp("/api-keys")),
      api("GET", mp("/webhooks")),
      api("GET", mp("/webhook-deliveries?limit=10")),
    ]);
    const keys = keysRes.apiKeys;
    const hooks = hooksRes.webhooks;
    const deliveries = deliveriesRes.deliveries;
    root.innerHTML =
      '<div class="page-head"><div><h2>التكامل مع متجرك</h2>' +
      "<p>اربط متجرك الإلكتروني: أنشئ الطلبات آليًا واستقبل تحديثات حالتها.</p></div></div>" +
      '<div class="card card-pad"><div class="toolbar u4">' +
      "<h3>مفاتيح API</h3><div class='spacer'></div>" +
      '<button class="btn secondary sm" id="newKeyBtn">' + icon("plus") +
      "مفتاح جديد</button></div>" +
      '<p class="muted u41">المفتاح يظهر مرة واحدة عند إنشائه، ' +
      "وبصلاحيات محدودة تختارها. إلغاؤه يوقف أي نظام يستخدمه فورًا.</p>" +
      (keys.length
        ? '<div class="table-wrap"><table><thead><tr><th>الاسم</th><th>المفتاح</th>' +
          "<th>الصلاحيات</th><th>آخر استخدام</th><th>الحالة</th><th></th></tr></thead><tbody>" +
          keys.map((k) =>
            "<tr><td><b>" + esc(k.name) + "</b></td>" +
            "<td class='ltr'>" + esc(k.prefix) + "…</td>" +
            "<td class='ltr small-text'>" + esc(k.scopes.join(", ")) + "</td>" +
            "<td>" + (k.lastUsedAt ? esc(ago(k.lastUsedAt)) : "لم يُستخدم") + "</td>" +
            '<td><span class="chip plain ' +
            (k.revokedAt ? "neutral" : "done") + '">' +
            (k.revokedAt ? "ملغي" : "فعّال") + "</span></td>" +
            "<td>" + (k.revokedAt ? ""
              : '<button class="btn danger-ghost sm" data-revoke-key="' +
                esc(k.id) + '">إلغاء</button>') + "</td></tr>").join("") +
          "</tbody></table></div>"
        : emptyState({ icon: "key", title: "لا مفاتيح API بعد",
            body: "أنشئ مفتاحًا لربط متجرك الإلكتروني بالمنصة." })) +
      "</div>" +
      '<div class="card card-pad u6">' +
      '<div class="toolbar u4"><h3>Webhooks</h3>' +
      "<div class='spacer'></div>" +
      '<button class="btn secondary sm" id="newHookBtn">' + icon("plus") +
      "إضافة Webhook</button></div>" +
      '<p class="muted u41">إشعار موقّع يصل رابط HTTPS عندك ' +
      "عند إنشاء طلب أو تغيّر حالته أو تسليمه أو تعذّره أو تسليم النقد.</p>" +
      (hooks.length
        ? '<div class="table-wrap"><table><thead><tr><th>الرابط</th><th>الأحداث</th>' +
          "<th>الحالة</th><th></th></tr></thead><tbody>" +
          hooks.map((w) =>
            "<tr><td class='ltr small-text'>" + esc(w.url) + "</td>" +
            "<td class='ltr small-text'>" + esc(w.events.join(", ")) + "</td>" +
            '<td><span class="chip plain ' + (w.enabled ? "done" : "neutral") +
            '">' + (w.enabled ? "مفعّل" : "معطّل") + "</span>" +
            (w.disabledReason
              ? '<div class="cell-sub">' + esc(w.disabledReason) + "</div>" : "") +
            "</td><td><span class='row-actions'>" +
            '<button class="btn secondary sm" data-test-hook="' + esc(w.id) +
            '">اختبار</button>' +
            '<button class="btn ghost sm" data-toggle-hook="' + esc(w.id) +
            '" data-enabled="' + (w.enabled ? "0" : "1") + '">' +
            (w.enabled ? "تعطيل" : "تفعيل") + "</button>" +
            '<button class="btn danger-ghost sm" data-delete-hook="' +
            esc(w.id) + '">حذف</button></span></td></tr>').join("") +
          "</tbody></table></div>"
        : emptyState({ icon: "plug", title: "لا Webhooks بعد",
            body: "أضف رابطًا ليصلك تحديث كل طلب لحظة حدوثه." })) +
      (deliveries.length
        ? "<h3 class='u66'>آخر محاولات الإرسال</h3>" +
          '<div class="table-wrap"><table><thead><tr><th>الحدث</th><th>الحالة</th>' +
          "<th>المحاولات</th><th>آخر خطأ</th><th>الوقت</th></tr></thead><tbody>" +
          deliveries.map((d) =>
            "<tr><td class='ltr small-text'>" + esc(d.event) + "</td><td>" +
            esc(DELIVERY_STATUS_AR[d.status] || d.status) +
            (d.lastStatusCode ? " (HTTP " + d.lastStatusCode + ")" : "") +
            "</td><td>" + num(d.attempts) + "</td><td>" +
            esc(d.lastError || "—") + "</td><td>" + esc(ago(d.createdAt)) +
            "</td></tr>").join("") + "</tbody></table></div>"
        : "") +
      "</div>";
    $("newKeyBtn").onclick = openCreateApiKey;
    $("newHookBtn").onclick = openCreateWebhook;
    root.querySelectorAll("[data-revoke-key]").forEach((b) => {
      b.onclick = async () => {
        if (!await confirmDialog({
          title: "إلغاء هذا المفتاح نهائيًا؟",
          body: "سيتوقف أي نظام يستخدمه فورًا، ولا يمكن التراجع.",
          confirmText: "إلغاء المفتاح", danger: true,
        })) return;
        try {
          await api("POST", mp("/api-keys/" +
            encodeURIComponent(b.getAttribute("data-revoke-key")) + "/revoke"), {});
          toast("أُلغي المفتاح.");
          renderIntegrations();
        } catch (err) { toast(err.message, false); }
      };
    });
    root.querySelectorAll("[data-test-hook]").forEach((b) => {
      b.onclick = async () => {
        await busy(b, async () => {
          try {
            const d = (await api("POST", mp("/webhooks/" +
              encodeURIComponent(b.getAttribute("data-test-hook")) + "/test"), {})).delivery;
            toast("أُرسل الاختبار: " +
              (DELIVERY_STATUS_AR[d.status] || d.status) +
              (d.lastStatusCode ? " (HTTP " + d.lastStatusCode + ")" : "") +
              (d.lastError ? " — " + d.lastError : ""),
              d.status === "delivered");
            renderIntegrations();
          } catch (err) { toast(err.message, false); }
        });
      };
    });
    root.querySelectorAll("[data-toggle-hook]").forEach((b) => {
      b.onclick = async () => {
        try {
          await api("POST", mp("/webhooks/" +
            encodeURIComponent(b.getAttribute("data-toggle-hook"))),
            { enabled: b.getAttribute("data-enabled") === "1" });
          renderIntegrations();
        } catch (err) { toast(err.message, false); }
      };
    });
    root.querySelectorAll("[data-delete-hook]").forEach((b) => {
      b.onclick = async () => {
        if (!await confirmDialog({
          title: "حذف هذا الـ Webhook؟",
          body: "ستتوقف الإشعارات إلى هذا الرابط فورًا.",
          confirmText: "حذف", danger: true,
        })) return;
        try {
          await api("DELETE", mp("/webhooks/" +
            encodeURIComponent(b.getAttribute("data-delete-hook"))));
          toast("حُذف الـ Webhook.");
          renderIntegrations();
        } catch (err) { toast(err.message, false); }
      };
    });
  } catch (err) {
    viewError(err, renderIntegrations);
  }
}
function openCreateApiKey() {
  const wrap = openModal(
    "<h2>مفتاح API جديد</h2>" +
    '<p class="muted u45">اختر أقل صلاحيات يحتاجها نظامك.</p>' +
    '<form id="keyForm" novalidate>' +
    '<div class="field"><label for="akName">اسم المفتاح *</label>' +
    '<input id="akName" maxlength="80" placeholder="مثال: متجر سلة"></div>' +
    '<label class="check-row"><input type="checkbox" id="akScopeRead" checked>' +
    "<span>قراءة الطلبات <code>orders:read</code></span></label>" +
    '<label class="check-row"><input type="checkbox" id="akScopeWrite">' +
    "<span>إنشاء الطلبات <code>orders:write</code></span></label>" +
    '<label class="check-row"><input type="checkbox" id="akScopeReports">' +
    "<span>قراءة التقارير <code>reports:read</code></span></label>" +
    '<div class="modal-actions">' +
    '<button class="btn lg" type="submit" id="keySubmit">إنشاء المفتاح</button>' +
    '<button class="btn secondary lg" type="button" id="keyCancel">إلغاء</button>' +
    "</div></form>");
  wrap.querySelector("#keyCancel").onclick = closeModal;
  wrap.querySelector("#keyForm").onsubmit = async (e) => {
    e.preventDefault();
    if (!$("akName").value.trim()) return fieldError("akName", "سمِّ المفتاح.");
    const scopes = [];
    if ($("akScopeRead").checked) scopes.push("orders:read");
    if ($("akScopeWrite").checked) scopes.push("orders:write");
    if ($("akScopeReports").checked) scopes.push("reports:read");
    if (!scopes.length) return toast("اختر صلاحية واحدة على الأقل.", false);
    await busy($("keySubmit"), async () => {
      try {
        const data = await api("POST", mp("/api-keys"),
          { name: $("akName").value.trim(), scopes });
        closeModal();
        secretDialog({
          title: "أُنشئ مفتاح API",
          body: "انسخه الآن إلى نظامك — لن يظهر مجددًا، ولا تشاركه مع أحد.",
          secret: data.secret,
        });
        renderIntegrations();
      } catch (err) { toast(err.message, false); }
    });
  };
}
function openCreateWebhook() {
  const events = [
    ["whEvCreated", "order.created", "طلب جديد", true],
    ["whEvStatus", "order.status_changed", "تغيّر حالة الطلب", true],
    ["whEvDelivered", "order.delivered", "تم التسليم", false],
    ["whEvFailed", "order.failed", "تعذّر التسليم", false],
    ["whEvCod", "cod.handed_over", "تسليم النقد للمتجر", false],
  ];
  const wrap = openModal(
    "<h2>Webhook جديد</h2>" +
    '<p class="muted u45">سر التوقيع يظهر مرة واحدة عند الإنشاء.</p>' +
    '<form id="hookForm" novalidate>' +
    '<div class="field"><label for="whUrl">رابط الاستقبال (HTTPS) *</label>' +
    '<input id="whUrl" dir="ltr" placeholder="https://store.example.com/webhooks/logistics"></div>' +
    events.map(([id, code, label, checked]) =>
      '<label class="check-row"><input type="checkbox" id="' + id + '"' +
      (checked ? " checked" : "") + "><span>" + esc(label) +
      " <code>" + esc(code) + "</code></span></label>").join("") +
    '<div class="modal-actions">' +
    '<button class="btn lg" type="submit" id="hookSubmit">إضافة Webhook</button>' +
    '<button class="btn secondary lg" type="button" id="hookCancel">إلغاء</button>' +
    "</div></form>");
  wrap.querySelector("#hookCancel").onclick = closeModal;
  wrap.querySelector("#hookForm").onsubmit = async (e) => {
    e.preventDefault();
    const url = $("whUrl").value.trim();
    if (!url) return fieldError("whUrl", "أدخل رابط الاستقبال.");
    const chosen = events.filter(([id]) => $(id).checked).map(([, code]) => code);
    if (!chosen.length) return toast("اختر حدثًا واحدًا على الأقل.", false);
    await busy($("hookSubmit"), async () => {
      try {
        const data = await api("POST", mp("/webhooks"),
          { url, events: chosen });
        closeModal();
        secretDialog({
          title: "أُضيف الـ Webhook",
          body: "سر التوقيع للتحقق من أن الإشعارات منا فعلًا. انسخه الآن — لن يظهر مجددًا.",
          secret: data.secret,
        });
        renderIntegrations();
      } catch (err) { toast(err.message, false); }
    });
  };
}

/* ================= settings / account / platform ================= */
async function renderSettings() {
  const root = $("viewRoot");
  root.innerHTML = skeletonRows(5);
  try {
    const data = await api("GET", mp("/settings"));
    root.innerHTML =
      '<div class="page-head"><div><h2>إعدادات المتجر</h2>' +
      "<p>بيانات متجرك وتنبيهاته.</p></div></div>" +
      '<form id="settingsForm" novalidate><div class="card card-pad">' +
      '<div class="form-grid">' +
      '<div class="field"><label for="setName">اسم المتجر</label>' +
      '<input id="setName" maxlength="160" value="' + esc(data.merchant.name || "") + '"></div>' +
      '<div class="field"><label for="setPhone">جوال المتجر</label>' +
      '<input id="setPhone" maxlength="20" dir="ltr" value="' + esc(data.profile.phone || "") + '"></div>' +
      '<div class="field"><label for="setCity">المدينة</label>' +
      '<input id="setCity" maxlength="80" value="' + esc(data.profile.city || "") + '"></div>' +
      '<div class="field"><label for="setLogo">رابط الشعار (HTTPS)</label>' +
      '<input id="setLogo" dir="ltr" placeholder="https://…" value="' +
      esc(data.profile.logoUrl || "") + '"></div>' +
      "</div><hr>" +
      '<div class="toggle-row"><div><div class="t-title">تنبيهات حالة الطلب للعميل</div>' +
      '<div class="t-sub">رسالة عند كل تغيّر في حالة طلبه.</div></div>' +
      '<span class="switch"><input type="checkbox" id="setNotifyCustomer"' +
      (data.notificationPreferences.customerOrderUpdates ? " checked" : "") +
      ' aria-label="تنبيهات العميل"><span class="track"></span></span></div>' +
      '<div class="toggle-row"><div><div class="t-title">تنبيهات نتائج الطلبات للمتجر</div>' +
      '<div class="t-sub">تنبيه عند التسليم أو التعذر أو الإرجاع.</div></div>' +
      '<span class="switch"><input type="checkbox" id="setNotifyMerchant"' +
      (data.notificationPreferences.merchantOutcomeAlerts ? " checked" : "") +
      ' aria-label="تنبيهات المتجر"><span class="track"></span></span></div>' +
      '<div class="modal-actions"><button class="btn lg" type="submit" id="saveSettingsBtn">' +
      "حفظ الإعدادات</button></div>" +
      "</div></form>";
    $("settingsForm").onsubmit = async (e) => {
      e.preventDefault();
      await busy($("saveSettingsBtn"), async () => {
        try {
          await api("POST", mp("/settings"), {
            name: $("setName").value.trim(),
            phone: $("setPhone").value.trim() || null,
            city: $("setCity").value.trim() || null,
            logoUrl: $("setLogo").value.trim() || null,
            notificationPreferences: {
              customerOrderUpdates: $("setNotifyCustomer").checked,
              merchantOutcomeAlerts: $("setNotifyMerchant").checked,
            },
          });
          me.merchantName = $("setName").value.trim();
          renderNav();
          toast("حُفظت إعدادات المتجر.");
        } catch (err) { toast(err.message, false); }
      });
    };
  } catch (err) {
    viewError(err, renderSettings);
  }
}
function renderAccount() {
  const root = $("viewRoot");
  root.innerHTML =
    '<div class="page-head"><div><h2>حسابي</h2></div></div>' +
    '<div class="card card-pad u58">' +
    '<div class="user-chip u59">' +
    '<span class="avatar u60">' +
    esc(initials(me.name)) + "</span>" +
    '<span class="who"><b class="u61">' + esc(me.name) + "</b>" +
    "<span>" + esc(ROLE_AR[me.role] || me.role) +
    (me.merchantName ? " · " + esc(me.merchantName) : "") + "</span></span></div>" +
    '<dl class="kv"><dt>البريد</dt><dd class="ltr">' + esc(me.email) + "</dd>" +
    "<dt>تأكيد البريد</dt><dd>" +
    (me.emailVerified
      ? '<span class="chip done">مؤكد</span>'
      : '<span class="chip new">غير مؤكد بعد</span> ' +
        '<button class="btn secondary sm" id="verifyBtn">طلب رابط التأكيد</button>') +
    "</dd></dl><hr>" +
    '<form id="passwordForm" novalidate>' +
    "<h3 class='u41'>كلمة المرور</h3>" +
    '<div class="field"><label for="curPassword">كلمة المرور الحالية</label>' +
    '<input id="curPassword" type="password" dir="ltr" autocomplete="current-password">' +
    '<div class="hint">اتركها فارغة إن كنت تدخل بمفتاح وصول ولم تعيّن كلمة مرور بعد.</div></div>' +
    '<div class="field"><label for="newPassword">كلمة المرور الجديدة</label>' +
    '<input id="newPassword" type="password" dir="ltr" autocomplete="new-password">' +
    '<div class="hint">١٠ أحرف على الأقل. التغيير يلغي جلساتك الأخرى.</div></div>' +
    '<button class="btn" type="submit" id="passwordSubmit">حفظ كلمة المرور</button>' +
    "</form>" +
    (isManager()
      ? '<hr><h3 class="u43">إدارة المتجر</h3>' +
        '<div class="u29">' +
        '<button class="btn secondary block" data-account-nav="billing">' +
        icon("card") + "الاشتراك والفواتير</button>" +
        '<button class="btn secondary block" data-account-nav="integrations">' +
        icon("plug") + "التكامل مع متجرك</button>" +
        '<button class="btn secondary block" data-account-nav="settings">' +
        icon("gear") + "إعدادات المتجر</button></div>"
      : "") +
    "</div>";
  root.querySelectorAll("[data-account-nav]").forEach((b) => {
    b.onclick = () => go(b.getAttribute("data-account-nav"));
  });
  const verifyBtn = $("verifyBtn");
  if (verifyBtn) verifyBtn.onclick = async () => {
    await busy(verifyBtn, async () => {
      try {
        await api("POST", "/auth/email-verification/request", {});
        toast("طُلب تأكيد البريد؛ الرابط يصل إلى بريدك.");
      } catch (err) { toast(err.message, false); }
    });
  };
  $("passwordForm").onsubmit = async (e) => {
    e.preventDefault();
    clearFieldErrors($("passwordForm"));
    if ($("newPassword").value.length < 10) {
      return fieldError("newPassword", "كلمة المرور ١٠ أحرف على الأقل.");
    }
    await busy($("passwordSubmit"), async () => {
      try {
        if ($("curPassword").value) {
          await api("POST", "/auth/password/change", {
            currentPassword: $("curPassword").value,
            newPassword: $("newPassword").value,
          });
          toast("تم تغيير كلمة المرور وإلغاء جلساتك الأخرى.");
        } else {
          await api("POST", "/auth/password/set",
            { password: $("newPassword").value });
          toast("تم تعيين كلمة المرور؛ يمكنك الدخول ببريدك الآن.");
        }
        $("curPassword").value = "";
        $("newPassword").value = "";
      } catch (err) { toast(err.message, false); }
    });
  };
}
function renderPlatform() {
  const root = $("viewRoot");
  root.innerHTML =
    '<div class="page-head"><div><h2>إعداد المنصة</h2>' +
    "<p>أنشئ متجرًا ومديره الأول، ثم سلّم المدير مفتاح وصوله.</p></div>" +
    '<div class="spacer"></div>' +
    '<a class="btn secondary" href="/admin">' + icon("shield") +
    "لوحة مشرف المنصة</a></div>" +
    '<div class="grid-2">' +
    '<form class="card card-pad" id="merchantForm" novalidate>' +
    "<h3 class='u41'>١ · متجر جديد</h3>" +
    '<div class="field"><label for="merchantName">اسم المتجر أو شركة التوصيل</label>' +
    '<input id="merchantName" maxlength="160"></div>' +
    '<button class="btn" type="submit" id="createMerchantBtn">إنشاء المتجر</button>' +
    '<p class="muted" id="merchantCreated" class="u2"></p></form>' +
    '<form class="card card-pad" id="managerForm" novalidate>' +
    "<h3 class='u41'>٢ · مدير المتجر</h3>" +
    '<div class="field"><label for="mgrMerchantId">معرّف المتجر</label>' +
    '<input id="mgrMerchantId" dir="ltr"></div>' +
    '<div class="field"><label for="mgrName">اسم المدير</label>' +
    '<input id="mgrName" maxlength="120"></div>' +
    '<div class="field"><label for="mgrEmail">بريد المدير</label>' +
    '<input id="mgrEmail" dir="ltr" inputmode="email"></div>' +
    '<button class="btn" type="submit" id="createManagerBtn">إنشاء المدير</button>' +
    "</form></div>";
  $("merchantForm").onsubmit = async (e) => {
    e.preventDefault();
    if (!$("merchantName").value.trim()) {
      return fieldError("merchantName", "أدخل اسم المتجر.");
    }
    await busy($("createMerchantBtn"), async () => {
      try {
        const data = await api("POST", "/merchants",
          { name: $("merchantName").value.trim() });
        $("mgrMerchantId").value = data.merchant.id;
        $("merchantCreated").innerHTML =
          "أُنشئ «" + esc(data.merchant.name) + "». معرّفه: <code>" +
          esc(data.merchant.id) + "</code> — أكمل الخطوة الثانية.";
        toast("أُنشئ المتجر.");
      } catch (err) { toast(err.message, false); }
    });
  };
  $("managerForm").onsubmit = async (e) => {
    e.preventDefault();
    clearFieldErrors($("managerForm"));
    if (!$("mgrMerchantId").value.trim()) {
      return fieldError("mgrMerchantId", "أنشئ المتجر أولًا أو الصق معرّفه.");
    }
    if (!$("mgrName").value.trim()) return fieldError("mgrName", "أدخل اسم المدير.");
    if (!$("mgrEmail").value.trim()) return fieldError("mgrEmail", "أدخل بريد المدير.");
    await busy($("createManagerBtn"), async () => {
      try {
        const data = await api("POST",
          "/merchants/" + encodeURIComponent($("mgrMerchantId").value.trim()) + "/users",
          { name: $("mgrName").value.trim(),
            email: $("mgrEmail").value.trim(), role: "merchant_manager" });
        secretDialog({
          title: "أُنشئ مدير المتجر",
          body: "مفتاح وصول المدير. سلّمه له الآن عبر قناة آمنة — لن يظهر مجددًا.",
          secret: data.accessKey,
        });
      } catch (err) { toast(err.message, false); }
    });
  };
}

/* ================= boot ================= */
function renderView() {
  const views = {
    orders: renderOrders, drivers: renderDrivers, cash: renderCash,
    reports: renderReports, billing: renderBilling,
    integrations: renderIntegrations, settings: renderSettings,
    account: renderAccount, platform: renderPlatform,
  };
  (views[currentView] || renderOrders)();
}
async function boot() {
  if (!me) {
    try { me = (await api("GET", "/me")).user; } catch { me = null; }
  }
  $("authView").classList.toggle("hidden", !!me);
  $("appView").classList.toggle("hidden", !me);
  if (!me) { loadPlans(); return; }
  const hashView = location.hash.replace("#/", "");
  const allowed = NAV.filter((n) => n.show()).map((n) => n.id);
  currentView = allowed.includes(hashView) ? hashView
    : inMerchant() ? "orders" : "platform";
  $("viewRoot").innerHTML = skeletonRows(6);
  renderNav();
  try {
    await loadCore();
  } catch (err) {
    viewError(err, boot);
    return;
  }
  renderNav();
  renderView();
}
window.addEventListener("hashchange", () => {
  if (!me) return;
  const hashView = location.hash.replace("#/", "");
  if (hashView && hashView !== currentView &&
      NAV.some((n) => n.id === hashView && n.show())) {
    currentView = hashView;
    renderNav();
    renderView();
  }
});
boot();
