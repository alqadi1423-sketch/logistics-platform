"use strict";
/* Merchant operations workspace. One excellent daily workflow:
   see today -> assign -> handle exceptions -> close cash.
   Secondary features (billing, integrations, settings) stay quiet.
   Design: docs/UX.md. Shared primitives: /ui.js. */
const { $, esc, icon, money, num, when, dateOnly, ago, initials,
  STATUS_AR, chip, api, toast, openModal, closeModal, confirmDialog,
  promptDialog, secretDialog, emptyState, errorState, skeletonRows,
  wireRetry, busy, fieldError, clearFieldErrors,
  wireTabs, trapTab } = window.UI;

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
let inboxUnread = 0;
let customerRequestPending = 0;
let aftersalesReqFilter = "pending";
let aftersalesReturnFilter = "all";
let webhookDeliveryFilter = "all";
let webhookEndpoints = [];
let onboardingProgress = null; // manager only; null = not loaded
let syncConflictOpen = 0; // manager only; nav badge
let conflictFilter = "open";
let usageResourceFilter = "all";
let driverMapTimer = null;   // live-map auto-refresh (drivers view)
let driverMapView = null;    // LiveMap handle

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
  for (const [id, on] of [["tabLogin", which === "login"],
    ["tabSignup", which === "signup"]]) {
    $(id).setAttribute("aria-selected", String(on));
    $(id).tabIndex = on ? 0 : -1;
  }
  $("loginForm").classList.toggle("hidden", which !== "login");
  $("signupForm").classList.toggle("hidden", which !== "signup");
  $("authTitle").textContent = which === "login" ? "أهلًا بعودتك" : "ابدأ بمتجرك اليوم";
  $("authSub").textContent = which === "login"
    ? "سجّل الدخول لإدارة طلبات متجرك."
    : "حساب واحد وفترة تجريبية، دون بطاقة ائتمان.";
}
$("tabLogin").onclick = () => setAuthTab("login");
$("tabSignup").onclick = () => setAuthTab("signup");
wireTabs(document.querySelector(".auth-tabs"), (tab) =>
  setAuthTab(tab.id === "tabSignup" ? "signup" : "login"));

/* Login, asking for the second factor when the account has MFA on
   (the server answers MFA_REQUIRED; the code may be a TOTP code or
   a one-time recovery code). */
async function loginWithMfa(body) {
  try {
    return await api("POST", "/login", body);
  } catch (err) {
    if (err.code !== "MFA_REQUIRED" && err.code !== "MFA_INVALID") throw err;
    const code = await promptDialog({
      title: "التحقق بخطوتين",
      label: "رمز تطبيق المصادقة (أو رمز استرداد)",
      placeholder: "123456",
      confirmText: "دخول",
    });
    if (!code) throw new Error("أُلغي الدخول؛ يلزم رمز التحقق بخطوتين.");
    return api("POST", "/login", { ...body, totpCode: code });
  }
}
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
      const data = await loginWithMfa(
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
      const data = await loginWithMfa({ accessKey: key });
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
  { id: "inbox", label: "التنبيهات", icon: "bell", main: true,
    show: () => inMerchant() && me.role !== "driver" },
  { id: "drivers", label: "المناديب", icon: "truck", main: true,
    show: () => inMerchant() && me.role !== "driver" },
  { id: "cash", label: "النقد والتسويات", icon: "cash", main: true,
    show: () => inMerchant() && me.role !== "driver" },
  { id: "reports", label: "التقارير", icon: "chart", main: true,
    show: () => inMerchant() && me.role !== "driver" },
  { id: "platform", label: "إعداد المنصة", icon: "building", main: true,
    show: () => me && me.role === "platform_admin" },
  { id: "aftersales", label: "طلبات ومرتجعات", icon: "undo",
    show: () => inMerchant() },
  { id: "billing", label: "الاشتراك والفواتير", icon: "card",
    show: () => isManager() },
  { id: "integrations", label: "التكامل", icon: "plug",
    show: () => isManager() },
  { id: "settings", label: "إعدادات المتجر", icon: "gear",
    show: () => isManager() },
  { id: "integrity", label: "سلامة التشغيل", icon: "shield",
    show: () => isManager() },
  { id: "account", label: "حسابي", icon: "user", show: () => !!me },
];
const VIEW_TITLES = Object.fromEntries(NAV.map((n) => [n.id, n.label]));
/* Full-page wizards reached from banners/buttons, not the nav:
   onboarding (new merchant) and end-of-day close (manager). */
VIEW_TITLES.onboarding = "تهيئة المتجر";
VIEW_TITLES["day-close"] = "إغلاق اليوم";
const EXTRA_VIEWS = ["onboarding", "day-close"];
const viewAllowed = (view) =>
  NAV.some((n) => n.id === view && n.show()) ||
  (EXTRA_VIEWS.includes(view) && isManager());

function attentionCount() {
  return orders.filter((o) => o.status === "new").length;
}
function renderNav() {
  const items = NAV.filter((n) => n.show());
  const main = items.filter((n) => n.main);
  const secondary = items.filter((n) => !n.main);
  const badgeOf = (n) => n.id === "orders" ? attentionCount()
    : n.id === "inbox" ? inboxUnread
    : n.id === "aftersales" ? customerRequestPending
    : n.id === "integrity" ? syncConflictOpen : 0;
  const itemHtml = (n) =>
    '<button class="nav-item' + (currentView === n.id ? " active" : "") +
    '" data-nav="' + n.id + '"' +
    (currentView === n.id ? ' aria-current="page"' : "") +
    (badgeOf(n) ? ' aria-label="' + esc(n.label) + "، " +
      num(badgeOf(n)) + ' بانتظار الانتباه"' : "") + ">" +
    icon(n.icon) + esc(n.label) +
    (badgeOf(n)
      ? '<span class="count" aria-hidden="true">' + num(badgeOf(n)) + "</span>" : "") +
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
  const bottomItems = [...main, ...secondary.filter((n) => n.id === "account")].slice(0, 6);
  $("bottomNav").innerHTML = bottomItems.map((n) =>
    '<button class="' + (currentView === n.id ? "active" : "") +
    '" data-nav="' + n.id + '"' +
    (currentView === n.id ? ' aria-current="page"' : "") +
    (badgeOf(n) ? ' aria-label="' + esc(n.label) + "، " +
      num(badgeOf(n)) + ' بانتظار الانتباه"' : "") + ">" +
    icon(n.icon) + esc(n.label) +
    (badgeOf(n)
      ? '<span class="count" aria-hidden="true">' + num(badgeOf(n)) + "</span>" : "") +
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
  inboxUnread = 0; customerRequestPending = 0; onboardingProgress = null;
  syncConflictOpen = 0;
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
    try {
      inboxUnread = (await api("GET", mp("/inbox"))).unread || 0;
    } catch { /* badge only; the inbox view surfaces the error */ }
    try {
      customerRequestPending = (await api("GET",
        mp("/customer-requests?status=pending"))).customerRequests.length;
    } catch { /* badge only; the aftersales view surfaces the error */ }
  }
  if (isManager()) {
    try {
      onboardingProgress =
        (await api("GET", mp("/onboarding"))).onboarding;
    } catch { onboardingProgress = null; }
    try {
      syncConflictOpen = (await api("GET",
        mp("/sync-conflicts?status=open"))).conflicts.length;
    } catch { /* badge only; the integrity view surfaces the error */ }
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
  /* Selection serves bulk assign (manager, new orders) and batch
     label printing (manager/staff, any status). */
  const canSelect = me.role !== "driver";
  const quickAssign = isManager() && o.status === "new" && drivers.length
    ? '<span class="assign-inline"><select id="qa-' + esc(o.id) +
      '" aria-label="اختر مندوبًا">' +
      drivers.map((d) => '<option value="' + esc(d.id) + '">' +
        esc(d.name) + "</option>").join("") +
      '</select><button class="btn sm" data-quick-assign="' + esc(o.id) +
      '">إسناد</button></span>'
    : "";
  return '<tr class="clickable" data-order="' + esc(o.id) + '">' +
    (canSelect
      ? '<td><input type="checkbox" data-select="' + esc(o.id) + '"' +
        (selectedOrders.has(o.id) ? " checked" : "") +
        ' aria-label="تحديد الطلب" class="u37"></td>'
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
function onboardingBanner() {
  if (!isManager() || !onboardingProgress ||
      onboardingProgress.completedAt || onboardingProgress.dismissedAt) {
    return "";
  }
  const settled = Object.values(onboardingProgress.steps)
    .filter((s) => s !== "pending").length;
  return '<div class="banner info">' + icon("flag") +
    "<div><b>أكمل تهيئة متجرك</b> — فرع ومنطقة ومندوب وتسعير، " +
    "كلها اختيارية. أنجزت " + num(settled) + " من " + num(4) +
    " خطوات، وتقدّمك محفوظ.</div>" +
    '<span class="spacer"></span>' +
    '<button class="btn sm" id="onboardingGo">' +
    (settled ? "متابعة التهيئة" : "بدء التهيئة") + "</button>" +
    '<button class="btn ghost sm" id="onboardingDismiss">إخفاء</button></div>';
}
function renderOrders() {
  const root = $("viewRoot");
  const list = visibleOrders();
  const selectedList = orders.filter((o) => selectedOrders.has(o.id));
  const canBulkAssign = isManager() && selectedList.length > 0 &&
    selectedList.every((o) => o.status === "new") && drivers.length > 0;
  const bulkBar = me.role !== "driver" && selectedOrders.size
    ? '<div class="banner info">' + icon("box") +
      "<div><b>" + num(selectedOrders.size) + " طلبًا محددًا.</b></div>" +
      '<span class="spacer"></span>' +
      '<span class="assign-inline">' +
      '<button class="btn secondary sm" id="bulkLabelsBtn">' +
      icon("printer") + "طباعة الملصقات</button>" +
      (canBulkAssign
        ? '<select id="bulkDriver" aria-label="مندوب الإسناد الجماعي">' +
          drivers.map((d) => '<option value="' + esc(d.id) + '">' +
            esc(d.name) + "</option>").join("") +
          '</select><button class="btn sm" id="bulkAssignBtn">إسناد الكل</button>'
        : "") +
      '<button class="btn ghost sm" id="bulkClearBtn">إلغاء التحديد</button></span></div>'
    : "";
  root.innerHTML =
    (me.role === "driver"
      ? '<div class="banner info">' + icon("truck") +
        "<div>هذه طلباتك المسندة. العمل الميداني الكامل في واجهة المندوب.</div>" +
        '<span class="spacer"></span><a class="btn sm" href="/driver">فتح مهامي</a></div>'
      : "") +
    onboardingBanner() + kpiHtml() + bulkBar +
    '<div class="toolbar"><div class="filter-tabs" role="tablist" aria-label="تصفية الطلبات">' +
    FILTERS.map((f) =>
      '<button role="tab" data-filter="' + f.id + '" aria-selected="' +
      String(orderFilter === f.id) + '" tabindex="' +
      (orderFilter === f.id ? "0" : "-1") + '"' +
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
        (me.role !== "driver"
          ? '<th><input type="checkbox" id="selectAllOrders" class="u37" ' +
            'aria-label="تحديد كل الطلبات الظاهرة"></th>'
          : "") +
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
  wireTabs(root.querySelector(".filter-tabs"), (tab) => {
    orderFilter = tab.getAttribute("data-filter");
    renderOrders();
    const again = root.querySelector(
      '[data-filter="' + orderFilter + '"]');
    if (again) again.focus();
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
  const bulkLabels = $("bulkLabelsBtn");
  if (bulkLabels) bulkLabels.onclick = () =>
    openLabelsSheet([...selectedOrders]);
  const selectAll = $("selectAllOrders");
  if (selectAll) {
    selectAll.checked = list.length > 0 &&
      list.every((o) => selectedOrders.has(o.id));
    selectAll.onchange = () => {
      for (const o of list) {
        if (selectAll.checked) selectedOrders.add(o.id);
        else selectedOrders.delete(o.id);
      }
      renderOrders();
    };
  }
  const obGo = $("onboardingGo");
  if (obGo) obGo.onclick = () => go("onboarding");
  const obDismiss = $("onboardingDismiss");
  if (obDismiss) obDismiss.onclick = async () => {
    await busy(obDismiss, async () => {
      try {
        onboardingProgress = (await api("POST", mp("/onboarding"),
          { dismissed: true })).onboarding;
        renderOrders();
        toast("أُخفي التذكير. التهيئة متاحة من إعدادات المتجر.");
      } catch (err) { toast(err.message, false); }
    });
  };
  root.querySelectorAll("[data-order]").forEach((row) => {
    row.onclick = () => openOrderDrawer(row.getAttribute("data-order"));
  });
}

/* ================= order drawer ================= */
let drawerPrevFocus = null;
let drawerKeyHandler = null;
function closeDrawer() {
  $("drawerRoot").innerHTML = "";
  if (drawerKeyHandler) {
    document.removeEventListener("keydown", drawerKeyHandler);
    drawerKeyHandler = null;
  }
  if (drawerPrevFocus && drawerPrevFocus.focus) drawerPrevFocus.focus();
  drawerPrevFocus = null;
}
async function openOrderDrawer(orderId) {
  const order = orders.find((o) => o.id === orderId);
  if (!order) return;
  drawerPrevFocus = document.activeElement;
  $("drawerRoot").innerHTML =
    '<div class="drawer-wrap"><div class="drawer-backdrop" id="drawerBackdrop"></div>' +
    '<aside class="drawer" role="dialog" aria-modal="true" aria-label="تفاصيل الطلب">' +
    skeletonRows(6) + "</aside></div>";
  $("drawerBackdrop").onclick = closeDrawer;
  drawerKeyHandler = (e) => {
    if (e.key === "Escape") closeDrawer();
    else trapTab(document.querySelector(".drawer"), e);
  };
  document.addEventListener("keydown", drawerKeyHandler);
  let detail = { order, events: [], proofs: [] };
  try {
    detail = await api("GET", mp("/orders/" + encodeURIComponent(orderId)));
  } catch (err) {
    toast(err.message, false);
  }
  renderDrawer(detail);
}

/* Wave 8: parcel measurements + partial item delivery (drawer). */
const ITEM_STATUS_AR = { pending: "بانتظار التسليم", delivered: "سُلّم",
  partially_delivered: "سُلّم جزئيًا", returned: "أُرجع", rejected: "رفضه العميل" };
const ITEM_STATUS_CLASS = { pending: "neutral", delivered: "done",
  partially_delivered: "new", returned: "problem", rejected: "problem" };
function parcelHtml(o) {
  const parcel = o.parcel || null;
  if (!parcel && !o.weightGrams) return "";
  const dims = parcel && [parcel.lengthCm, parcel.widthCm, parcel.heightCm]
    .some((v) => v !== null && v !== undefined)
    ? [parcel.lengthCm, parcel.widthCm, parcel.heightCm]
        .map((v) => v === null || v === undefined ? "؟" : num(v)).join(" × ") + " سم"
    : null;
  const rows = [
    dims ? ["الأبعاد (طول × عرض × ارتفاع)", dims] : null,
    o.weightGrams ? ["الوزن الفعلي", num(o.weightGrams) + " غرام"] : null,
    parcel && parcel.volumetricWeightGrams
      ? ["الوزن الحجمي", num(parcel.volumetricWeightGrams) + " غرام"] : null,
    parcel && parcel.declaredValueMinor !== null &&
      parcel.declaredValueMinor !== undefined
      ? ["القيمة المعلنة", money(parcel.declaredValueMinor)] : null,
    parcel && parcel.fragile ? ["قابل للكسر", "نعم — يُعامل بحذر"] : null,
  ].filter(Boolean);
  if (!rows.length) return "";
  return '<div class="w8-section"><h3 class="u41">بيانات الطرد</h3>' +
    '<dl class="kv">' + rows.map(([k, v]) =>
      "<dt>" + esc(k) + "</dt><dd>" + esc(v) + "</dd>").join("") +
    "</dl></div>";
}
function partialDeliveryHtml(o) {
  const items = Array.isArray(o.items) ? o.items : [];
  if (!items.length) return "";
  const priced = items.every((i) =>
    i.unitAmountMinor !== null && i.unitAmountMinor !== undefined);
  const deliveredOf = (i) => Math.min(i.quantity,
    Math.max(0, i.deliveredQuantity || 0));
  const anyDelivered = items.some((i) => deliveredOf(i) > 0 || i.status);
  const isPartial = items.some((i) => deliveredOf(i) < i.quantity) &&
    anyDelivered;
  if (!anyDelivered && !priced) return "";
  const adjustedCod = priced
    ? items.reduce((sum, i) => sum + deliveredOf(i) * i.unitAmountMinor, 0)
    : null;
  return '<div class="w8-section"><h3 class="u41">الأصناف والتسليم' +
    (isPartial ? " الجزئي" : "") + "</h3>" +
    (isPartial
      ? '<div class="banner warn u35">' + icon("alert") +
        "<div><b>سُلّم هذا الطلب جزئيًا.</b> الكميات المتبقية أدناه " +
        "لم تُسلَّم، والتحصيل المعدَّل يحسب المُسلَّم فقط.</div></div>"
      : "") +
    '<div class="table-wrap"><table><thead><tr><th>الصنف</th>' +
    "<th>المطلوب</th><th>المُسلَّم</th><th>المتبقي</th>" +
    (priced ? "<th>سعر الوحدة</th><th>قيمة المُسلَّم</th>" : "") +
    "<th>الحالة</th></tr></thead><tbody>" +
    items.map((i) => {
      const delivered = deliveredOf(i);
      const status = i.status || (delivered >= i.quantity ? "delivered"
        : delivered > 0 ? "partially_delivered" : "pending");
      return "<tr><td>" + esc(i.description) + "</td>" +
        "<td>" + num(i.quantity) + "</td>" +
        "<td>" + num(delivered) + "</td>" +
        "<td>" + num(i.quantity - delivered) + "</td>" +
        (priced
          ? '<td class="num">' + money(i.unitAmountMinor) + "</td>" +
            '<td class="num">' + money(delivered * i.unitAmountMinor) + "</td>"
          : "") +
        '<td><span class="chip plain ' +
        (ITEM_STATUS_CLASS[status] || "neutral") + '">' +
        esc(ITEM_STATUS_AR[status] || status) + "</span></td></tr>";
    }).join("") + "</tbody></table></div>" +
    (priced && anyDelivered
      ? '<dl class="kv w8-cod"><dt>التحصيل الأصلي</dt><dd class="money">' +
        money(o.codAmountMinor) + "</dd>" +
        "<dt>التحصيل المعدَّل</dt><dd class=\"money\">" +
        money(adjustedCod) + " (للمُسلَّم فقط)</dd>" +
        (adjustedCod !== o.codAmountMinor
          ? "<dt>قيمة غير المُسلَّم</dt><dd class=\"money\">" +
            money(o.codAmountMinor - adjustedCod) + "</dd>" : "") +
        "</dl>"
      : "") +
    "</div>";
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
  if (me.role !== "driver") {
    actions.push('<button class="btn secondary block" id="drawerLabel">' +
      icon("printer") + "طباعة ملصق الشحنة</button>");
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
  if (me.role !== "driver" && o.status === "delivered") {
    actions.push('<button class="btn secondary block" id="drawerReturnPickup">' +
      icon("undo") + "جدولة استلام مرتجع من العميل</button>");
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
    parcelHtml(o) + partialDeliveryHtml(o) +
    '<div class="u29">' + actions.join("") + "</div>" +
    '<div><h3 class="u41">سجل الحالة</h3>' + timeline + "</div>" +
    (o.trackingToken
      ? '<hr class="u35"><div>' +
        '<h3 class="u42">رابط تتبع العميل</h3>' +
        '<p class="muted u43">شاركه مع العميل ليرى حالة طلبه دون حساب.</p>' +
        '<div class="u7"><input readonly dir="ltr" id="drawerTrack" aria-label="رابط تتبع العميل" value="' +
        esc(location.origin + "/track/" + o.trackingToken) + '">' +
        '<button class="btn secondary" id="drawerCopyTrack" class="u8">نسخ</button></div></div>'
      : "");
  $("drawerClose").onclick = closeDrawer;
  $("drawerClose").focus();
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
  const pickupBtn = $("drawerReturnPickup");
  if (pickupBtn) pickupBtn.onclick = () => openCreateReturnPickup(o.id);
  const labelBtn = $("drawerLabel");
  if (labelBtn) labelBtn.onclick = () => openLabelsSheet([o.id]);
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


/* ================= merchant inbox (alerts) =================
   Contract: GET /merchants/:id/inbox -> {alerts, unread};
   POST .../inbox/:alertId/ack; POST .../inbox/:alertId/snooze
   {minutes:60}. Alert: id,kind,severity,title,body,orderId,
   status open|acknowledged|snoozed|resolved,createdAt,snoozedUntil. */
const ALERT_SEVERITY = {
  critical: ["problem", "حرجة"], high: ["problem", "مرتفعة"],
  warning: ["new", "تنبيه"], medium: ["new", "متوسطة"],
  info: ["progress", "معلومة"], low: ["neutral", "منخفضة"],
};
const ALERT_STATUS_AR = {
  open: "مفتوح", acknowledged: "تم الاطلاع عليه",
  snoozed: "مؤجل", resolved: "محلول",
};
function alertCard(a) {
  const [sevClass, sevLabel] = ALERT_SEVERITY[a.severity] ||
    ["neutral", a.severity || "—"];
  const canAct = a.status !== "resolved";
  return '<article class="alert-card sev-' + esc(a.severity || "info") +
    (a.status === "open" ? " is-open" : "") +
    (a.status === "resolved" ? " is-resolved" : "") + '">' +
    '<div class="alert-head"><h3 class="alert-title">' + esc(a.title) +
    '</h3><span class="spacer"></span>' +
    '<span class="chip ' + sevClass + '">' + esc(sevLabel) + "</span>" +
    '<span class="chip neutral plain">' +
    esc(ALERT_STATUS_AR[a.status] || a.status) + "</span></div>" +
    (a.body ? '<p class="alert-body">' + esc(a.body) + "</p>" : "") +
    '<div class="alert-meta"><span>' + esc(ago(a.createdAt)) +
    " · " + esc(when(a.createdAt)) + "</span>" +
    (a.kind ? "<span>" + esc(a.kind) + "</span>" : "") +
    (a.status === "snoozed" && a.snoozedUntil
      ? "<span>مؤجل حتى " + esc(when(a.snoozedUntil)) + "</span>" : "") +
    "</div>" +
    (canAct || a.orderId
      ? '<div class="alert-actions">' +
        (a.orderId
          ? '<button class="btn secondary sm" data-alert-order="' +
            esc(a.orderId) + '">' + icon("box") + "فتح الطلب</button>"
          : "") +
        (canAct && a.status !== "acknowledged"
          ? '<button class="btn sm" data-alert-ack="' + esc(a.id) + '">' +
            icon("check") + "تم الاطلاع</button>"
          : "") +
        (canAct
          ? '<button class="btn secondary sm" data-alert-snooze="' +
            esc(a.id) + '">' + icon("clock") + "تأجيل ساعة</button>"
          : "") +
        "</div>"
      : "") +
    "</article>";
}
async function renderInbox() {
  const root = $("viewRoot");
  root.innerHTML = skeletonRows(4);
  let data;
  try {
    data = await api("GET", mp("/inbox"));
  } catch (err) {
    root.innerHTML = errorState(err.message);
    wireRetry(root, renderInbox);
    return;
  }
  const alerts = Array.isArray(data.alerts) ? data.alerts : [];
  inboxUnread = data.unread || 0;
  renderNav();
  root.innerHTML =
    '<div class="page-head"><div><h2>التنبيهات</h2>' +
    "<p>" + (inboxUnread
      ? num(inboxUnread) + " تنبيه بانتظار اطلاعك."
      : "لا تنبيهات جديدة بانتظارك.") + "</p></div>" +
    '<span class="spacer"></span>' +
    '<button class="btn secondary" id="inboxRefresh">' + icon("refresh") +
    "تحديث</button></div>" +
    (alerts.length
      ? '<div class="alert-list">' + alerts.map(alertCard).join("") + "</div>"
      : '<div class="card">' + emptyState({
          icon: "bell",
          title: "لا تنبيهات",
          body: "عندما يحتاج شيء انتباهك — طلب متعثر أو نقد غير مسوّى — سيظهر هنا.",
        }) + "</div>");
  $("inboxRefresh").onclick = () => renderInbox();
  const act = async (btn, path, body, doneText) => {
    await busy(btn, async () => {
      try {
        await api("POST", path, body);
        toast(doneText);
        await renderInbox();
      } catch (err) { toast(err.message, false); }
    });
  };
  root.querySelectorAll("[data-alert-ack]").forEach((b) => {
    b.onclick = () => act(b,
      mp("/inbox/" + encodeURIComponent(b.getAttribute("data-alert-ack")) + "/ack"),
      {}, "سُجل اطلاعك على التنبيه.");
  });
  root.querySelectorAll("[data-alert-snooze]").forEach((b) => {
    b.onclick = () => act(b,
      mp("/inbox/" + encodeURIComponent(b.getAttribute("data-alert-snooze")) + "/snooze"),
      { minutes: 60 }, "أُجل التنبيه ساعة.");
  });
  root.querySelectorAll("[data-alert-order]").forEach((b) => {
    b.onclick = () => {
      const orderId = b.getAttribute("data-alert-order");
      if (orders.some((o) => o.id === orderId)) openOrderDrawer(orderId);
      else { go("orders"); toast("الطلب غير ظاهر في القائمة الحالية.", false); }
    };
  });
}

/* ================= aftersales: customer requests + return pickups ==
   Wave 8. Customer requests: GET /customer-requests?status= (manager/
   staff read; manager decides). Return pickups: GET /returns,
   POST /orders/:id/return-pickup, /returns/:id/assign-pickup|
   collect-pickup|cancel-pickup|inspect|confirm. Permissions mirror
   the domain: decide/cancel/inspect/confirm are manager-only,
   create/assign manager+staff, collect is the assigned driver only. */
const CUSTOMER_REQUEST_TYPE_AR = { reschedule: "إعادة جدولة التسليم",
  address_note: "ملاحظة على العنوان",
  delivery_instructions: "تعليمات تسليم" };
const CUSTOMER_REQUEST_STATUS_AR = { pending: "بانتظار قرارك",
  approved: "اعتُمد", rejected: "رُفض" };
const CUSTOMER_REQUEST_STATUS_CLASS = { pending: "new",
  approved: "done", rejected: "problem" };
const PICKUP_STATUS_AR = { scheduled: "مجدول — بانتظار مندوب",
  assigned: "أُسند لمندوب", picked_up: "استلمه المندوب من العميل",
  received: "وصل المتجر", inspected: "فُحص وأُقفل", cancelled: "أُلغي" };
const PICKUP_STATUS_CLASS = { scheduled: "new", assigned: "progress",
  picked_up: "progress", received: "done", inspected: "done",
  cancelled: "neutral" };
const INSPECTION_OUTCOME_AR = { restock: "سليم — يعود للمخزون",
  damaged: "تالف", dispose: "يُتلف", missing_items: "أصناف ناقصة",
  wrong_item: "صنف خاطئ" };
const RETURN_REASON_AR = { customer_refused: "رفض العميل / إرجاع منه",
  wrong_item: "صنف خاطئ", damaged_goods: "بضاعة تالفة",
  duplicate_order: "طلب مكرر", customer_cancelled: "ألغى العميل",
  merchant_recall: "استدعاء من المتجر", other: "سبب آخر" };
const orderLabel = (orderId, orderNumber) => {
  const order = orders.find((o) => o.id === orderId);
  const number = orderNumber ?? (order ? order.orderNumber : null);
  return (number ? "طلب #" + num(number) : "طلب") +
    (order ? " — " + order.customerName : "");
};
function renderAftersales() {
  const root = $("viewRoot");
  const reqTabs = [["pending", "بانتظار القرار"], ["approved", "معتمدة"],
    ["rejected", "مرفوضة"], ["all", "الكل"]];
  const returnTabs = [["all", "الكل"], ["scheduled", "مجدولة"],
    ["assigned", "مسندة"], ["picked_up", "بيد المندوب"],
    ["received", "وصلت المتجر"], ["inspected", "مفحوصة"],
    ["cancelled", "ملغاة"]];
  root.innerHTML =
    '<div class="page-head"><div><h2>طلبات العملاء ومرتجعات الاستلام</h2>' +
    "<p>طلبات يرسلها العميل من صفحة التتبع، واستلام بضاعة مرتجعة " +
    "من العميل بعد التسليم وفحصها عند وصولها.</p></div>" +
    '<span class="spacer"></span>' +
    '<button class="btn secondary" id="aftersalesRefresh">' +
    icon("refresh") + "تحديث</button></div>" +
    (me.role !== "driver"
      ? '<div class="card card-pad"><div class="toolbar">' +
        "<h3>طلبات العملاء</h3><span class='spacer'></span>" +
        '<div class="filter-tabs" role="group" aria-label="تصفية طلبات العملاء">' +
        reqTabs.map(([id, label]) =>
          '<button type="button" data-req-filter="' + id + '"' +
          (aftersalesReqFilter === id ? ' class="active"' : "") + ">" +
          esc(label) + "</button>").join("") + "</div></div>" +
        (isManager() ? ""
          : '<p class="muted u41">الاعتماد والرفض لمدير المتجر؛ ' +
            "يمكنك الاطلاع على الطلبات هنا.</p>") +
        '<div id="customerRequestsBody">' + skeletonRows(3) + "</div></div>"
      : "") +
    '<div class="card card-pad u6"><div class="toolbar">' +
    "<h3>مرتجعات الاستلام من العميل</h3><span class='spacer'></span>" +
    (me.role !== "driver"
      ? '<button class="btn secondary sm" id="newReturnPickupBtn">' +
        icon("plus") + "جدولة استلام مرتجع</button>" : "") +
    '<div class="filter-tabs" role="group" aria-label="تصفية المرتجعات">' +
    returnTabs.map(([id, label]) =>
      '<button type="button" data-return-filter="' + id + '"' +
      (aftersalesReturnFilter === id ? ' class="active"' : "") + ">" +
      esc(label) + "</button>").join("") + "</div></div>" +
    '<div id="returnPickupsBody">' + skeletonRows(3) + "</div></div>";
  $("aftersalesRefresh").onclick = () => renderAftersales();
  root.querySelectorAll("[data-req-filter]").forEach((b) => {
    b.onclick = () => {
      aftersalesReqFilter = b.getAttribute("data-req-filter");
      renderAftersales();
    };
  });
  root.querySelectorAll("[data-return-filter]").forEach((b) => {
    b.onclick = () => {
      aftersalesReturnFilter = b.getAttribute("data-return-filter");
      renderAftersales();
    };
  });
  const newBtn = $("newReturnPickupBtn");
  if (newBtn) newBtn.onclick = () => openCreateReturnPickup(null);
  if (me.role !== "driver") loadCustomerRequests();
  loadReturnPickups();
}
async function loadCustomerRequests() {
  const el = $("customerRequestsBody");
  if (!el) return;
  el.innerHTML = skeletonRows(3);
  try {
    const query = aftersalesReqFilter === "all"
      ? "" : "?status=" + encodeURIComponent(aftersalesReqFilter);
    const { customerRequests } = await api("GET",
      mp("/customer-requests" + query));
    if (aftersalesReqFilter === "pending") {
      customerRequestPending = customerRequests.length;
      renderNav();
    }
    el.innerHTML = customerRequests.length
      ? '<div class="w8-list">' + customerRequests.map((row, i) => {
          const r = row.request;
          return '<article class="alert-card"><div class="alert-head">' +
            '<h3 class="alert-title">' +
            esc(CUSTOMER_REQUEST_TYPE_AR[r.type] || r.type) + "</h3>" +
            '<span class="spacer"></span>' +
            '<span class="chip plain ' +
            (CUSTOMER_REQUEST_STATUS_CLASS[r.status] || "neutral") + '">' +
            esc(CUSTOMER_REQUEST_STATUS_AR[r.status] || r.status) +
            "</span></div>" +
            '<div class="w8-meta"><span>' +
            esc(orderLabel(row.orderId, row.orderNumber)) + "</span>" +
            "<span>وصل " + esc(ago(r.createdAt)) + " · " +
            esc(when(r.createdAt)) + "</span>" +
            (r.requestedWindowStart
              ? "<span>الموعد المطلوب: " + esc(when(r.requestedWindowStart)) +
                (r.requestedWindowEnd
                  ? " — " + esc(when(r.requestedWindowEnd)) : "") + "</span>"
              : "") + "</div>" +
            (r.note ? '<p class="alert-body">' + esc(r.note) + "</p>" : "") +
            (r.decisionNote
              ? '<p class="muted">ملاحظة القرار: ' + esc(r.decisionNote) +
                (r.decidedAt ? " · " + esc(when(r.decidedAt)) : "") + "</p>"
              : "") +
            '<div class="alert-actions">' +
            (orders.some((o) => o.id === row.orderId)
              ? '<button class="btn secondary sm" data-req-order="' + i +
                '">' + icon("box") + "فتح الطلب</button>" : "") +
            (isManager() && r.status === "pending"
              ? '<button class="btn sm" data-req-approve="' + i + '">' +
                icon("check") + "اعتماد</button>" +
                '<button class="btn danger-ghost sm" data-req-reject="' + i +
                '">رفض</button>' : "") +
            "</div></article>";
        }).join("") + "</div>"
      : emptyState({ icon: "bell", title: "لا طلبات عملاء هنا",
          body: "حين يطلب عميل إعادة جدولة أو يضيف ملاحظة من صفحة " +
            "التتبع، يظهر طلبه هنا بانتظار قرارك." });
    el.querySelectorAll("[data-req-order]").forEach((b) => {
      b.onclick = () => openOrderDrawer(
        customerRequests[Number(b.getAttribute("data-req-order"))].orderId);
    });
    el.querySelectorAll("[data-req-approve]").forEach((b) => {
      b.onclick = () => openDecideCustomerRequest(
        customerRequests[Number(b.getAttribute("data-req-approve"))],
        "approved");
    });
    el.querySelectorAll("[data-req-reject]").forEach((b) => {
      b.onclick = () => openDecideCustomerRequest(
        customerRequests[Number(b.getAttribute("data-req-reject"))],
        "rejected");
    });
  } catch (err) { sectionError(el, err, loadCustomerRequests); }
}
function openDecideCustomerRequest(row, decision) {
  const r = row.request;
  const approve = decision === "approved";
  const wrap = openModal(
    "<h2>" + (approve ? "اعتماد طلب العميل" : "رفض طلب العميل") + "</h2>" +
    '<p class="muted u45">' +
    esc(CUSTOMER_REQUEST_TYPE_AR[r.type] || r.type) + " · " +
    esc(orderLabel(row.orderId, row.orderNumber)) +
    (approve
      ? ". الاعتماد يطبّق الطلب على الطلب فورًا ويُسجَّل في سجله."
      : ". الرفض لا يغيّر الطلب، ويُسجَّل القرار في سجله.") + "</p>" +
    (r.note ? '<p class="alert-body">' + esc(r.note) + "</p>" : "") +
    '<form id="decideRequestForm" novalidate>' +
    '<div class="field"><label for="decideNote">ملاحظة القرار (اختيارية)</label>' +
    '<textarea id="decideNote" maxlength="500" rows="3" ' +
    'placeholder="مثال: سنتصل بالعميل للتأكيد"></textarea></div>' +
    '<div class="modal-actions">' +
    '<button class="btn lg' + (approve ? "" : " danger") +
    '" type="submit" id="decideSubmit">' +
    (approve ? "اعتماد الطلب" : "رفض الطلب") + "</button>" +
    '<button class="btn secondary lg" type="button" id="decideCancel">' +
    "إلغاء</button></div></form>");
  wrap.querySelector("#decideCancel").onclick = closeModal;
  wrap.querySelector("#decideRequestForm").onsubmit = async (e) => {
    e.preventDefault();
    await busy($("decideSubmit"), async () => {
      try {
        await api("POST", mp("/orders/" + encodeURIComponent(row.orderId) +
          "/customer-requests/" + encodeURIComponent(r.id) + "/decide"),
          { decision, note: $("decideNote").value.trim() || null });
        closeModal();
        toast(approve ? "اعتُمد طلب العميل وطُبّق على الطلب."
          : "رُفض طلب العميل.");
        await reload(false);
        renderAftersales();
      } catch (err) { toast(err.message, false); }
    });
  };
}
async function loadReturnPickups() {
  const el = $("returnPickupsBody");
  if (!el) return;
  el.innerHTML = skeletonRows(3);
  try {
    const { returns } = await api("GET", mp("/returns"));
    const pickups = returns.filter((r) => r.kind === "pickup_return");
    const visible = aftersalesReturnFilter === "all" ? pickups
      : pickups.filter((r) => r.pickupStatus === aftersalesReturnFilter);
    el.innerHTML = visible.length
      ? '<div class="table-wrap"><table><thead><tr><th>الطلب</th>' +
        "<th>الحالة</th><th>السبب</th><th>موعد الاستلام</th>" +
        "<th>المندوب</th><th>أُنشئ</th><th></th></tr></thead><tbody>" +
        visible.map((r) => {
          const i = returns.indexOf(r);
          const canAssign = me.role !== "driver" &&
            ["scheduled", "assigned"].includes(r.pickupStatus);
          const canCollect = me.role === "driver" &&
            r.pickupStatus === "assigned" && r.pickupDriverId === me.driverId;
          const canCancel = isManager() &&
            ["scheduled", "assigned"].includes(r.pickupStatus);
          const canConfirm = isManager() && r.status === "pending" &&
            r.pickupStatus === "picked_up";
          const canInspect = isManager() && r.status === "confirmed" &&
            !r.inspection;
          return "<tr><td><span class='cell-main'>" +
            esc(orderLabel(r.orderId, null)) + "</span>" +
            (r.inspection
              ? '<div class="cell-sub">الفحص: ' +
                esc(INSPECTION_OUTCOME_AR[r.inspection.outcome] ||
                  r.inspection.outcome) + "</div>" : "") +
            (r.cancelReason
              ? '<div class="cell-sub">سبب الإلغاء: ' +
                esc(r.cancelReason) + "</div>" : "") + "</td>" +
            '<td><span class="chip plain ' +
            (PICKUP_STATUS_CLASS[r.pickupStatus] || "neutral") + '">' +
            esc(PICKUP_STATUS_AR[r.pickupStatus] || r.pickupStatus || "—") +
            "</span></td>" +
            "<td>" + esc(RETURN_REASON_AR[r.reasonCode] || r.reason || "—") +
            (r.reason && RETURN_REASON_AR[r.reasonCode] &&
              r.reason !== r.reasonCode
              ? '<div class="cell-sub">' + esc(r.reason) + "</div>" : "") +
            "</td>" +
            "<td>" + (r.pickupWindowStart
              ? esc(when(r.pickupWindowStart)) +
                (r.pickupWindowEnd
                  ? '<div class="cell-sub">حتى ' +
                    esc(when(r.pickupWindowEnd)) + "</div>" : "")
              : "غير محدد") + "</td>" +
            "<td>" + esc(r.pickupDriverId
              ? driverName(r.pickupDriverId) : "غير مُسند") + "</td>" +
            "<td>" + esc(ago(r.createdAt)) + "</td>" +
            '<td><span class="row-actions">' +
            (canAssign
              ? '<button class="btn secondary sm" data-pickup-assign="' + i +
                '">' + (r.pickupStatus === "assigned"
                  ? "تغيير المندوب" : "إسناد مندوب") + "</button>" : "") +
            (canCollect
              ? '<button class="btn sm" data-pickup-collect="' + i + '">' +
                icon("check") + "استلمت البضاعة من العميل</button>" : "") +
            (canConfirm
              ? '<button class="btn sm" data-pickup-confirm="' + i + '">' +
                "تأكيد وصولها المتجر</button>" : "") +
            (canInspect
              ? '<button class="btn sm" data-pickup-inspect="' + i + '">' +
                "فحص البضاعة</button>" : "") +
            (canCancel
              ? '<button class="btn danger-ghost sm" data-pickup-cancel="' +
                i + '">إلغاء الاستلام</button>' : "") +
            "</span></td></tr>";
        }).join("") + "</tbody></table></div>"
      : emptyState({ icon: "undo", title: "لا مرتجعات استلام هنا",
          body: me.role === "driver"
            ? "حين يُسند إليك استلام بضاعة مرتجعة من عميل يظهر هنا."
            : "لطلب مُسلَّم يريد العميل إرجاع بضاعته، جدوِل استلامًا " +
              "من هنا أو من تفاصيل الطلب." });
    const wire = (attr, fn) => el.querySelectorAll("[" + attr + "]")
      .forEach((b) => b.onclick = () =>
        fn(returns[Number(b.getAttribute(attr))], b));
    wire("data-pickup-assign", (r) => openAssignReturnPickup(r));
    wire("data-pickup-collect", (r) => openCollectReturnPickup(r));
    wire("data-pickup-inspect", (r) => openInspectReturn(r));
    wire("data-pickup-cancel", async (r) => {
      const reason = await promptDialog({
        title: "إلغاء استلام المرتجع",
        label: "سبب الإلغاء *",
        placeholder: "مثال: غيّر العميل رأيه",
        confirmText: "إلغاء الاستلام",
      });
      if (!reason) return;
      try {
        await api("POST", mp("/returns/" + encodeURIComponent(r.id) +
          "/cancel-pickup"), { reason });
        toast("أُلغي استلام المرتجع.");
        await reload(false);
        renderAftersales();
      } catch (err) { toast(err.message, false); }
    });
    wire("data-pickup-confirm", async (r, b) => {
      if (!await confirmDialog({
        title: "تأكيد وصول البضاعة إلى المتجر؟",
        body: "يُقفل الاستلام ويصبح المرتجع جاهزًا لفحص المخزون.",
        confirmText: "تأكيد الوصول",
      })) return;
      await busy(b, async () => {
        try {
          await api("POST", mp("/returns/" + encodeURIComponent(r.id) +
            "/confirm"), {});
          toast("تأكد وصول المرتجع. افحصه الآن لتسجيل حالته.");
          await reload(false);
          renderAftersales();
        } catch (err) { toast(err.message, false); }
      });
    });
  } catch (err) { sectionError(el, err, loadReturnPickups); }
}
function openCreateReturnPickup(preselectedOrderId) {
  const delivered = orders.filter((o) => o.status === "delivered");
  if (!delivered.length) {
    toast("لا طلبات مُسلَّمة لجدولة استلام مرتجع منها.", false);
    return;
  }
  const wrap = openModal(
    "<h2>جدولة استلام مرتجع من العميل</h2>" +
    '<p class="muted u45">لطلب سبق تسليمه. يبقى الطلب «مُسلَّمًا»؛ ' +
    "الاستلام والفحص يُسجَّلان على المرتجع.</p>" +
    '<form id="returnPickupForm" novalidate>' +
    '<div class="field"><label for="rpOrder">الطلب المُسلَّم *</label>' +
    '<select id="rpOrder">' + delivered.map((o) =>
      '<option value="' + esc(o.id) + '"' +
      (o.id === preselectedOrderId ? " selected" : "") + ">" +
      esc(orderLabel(o.id, o.orderNumber)) + " · " +
      esc(o.dropoffAddress) + "</option>").join("") + "</select></div>" +
    '<div class="form-grid">' +
    '<div class="field"><label for="rpReasonCode">سبب الإرجاع *</label>' +
    '<select id="rpReasonCode">' +
    Object.entries(RETURN_REASON_AR).map(([code, label]) =>
      '<option value="' + code + '">' + esc(label) + "</option>").join("") +
    "</select></div>" +
    '<div class="field"><label for="rpDriver">المندوب</label>' +
    '<select id="rpDriver"><option value="">يُسند لاحقًا</option>' +
    drivers.map((d) => '<option value="' + esc(d.id) + '">' +
      esc(d.name) + "</option>").join("") + "</select></div>" +
    '<div class="field"><label for="rpWindowStart">بداية موعد الاستلام</label>' +
    '<input id="rpWindowStart" type="datetime-local"></div>' +
    '<div class="field"><label for="rpWindowEnd">نهاية موعد الاستلام</label>' +
    '<input id="rpWindowEnd" type="datetime-local"></div></div>' +
    '<div class="field"><label for="rpNote">ملاحظة</label>' +
    '<textarea id="rpNote" maxlength="500" rows="2" ' +
    'placeholder="مثال: البضاعة في علبتها الأصلية"></textarea></div>' +
    '<div class="modal-actions">' +
    '<button class="btn lg" type="submit" id="rpSubmit">جدولة الاستلام</button>' +
    '<button class="btn secondary lg" type="button" id="rpCancel">إلغاء</button>' +
    "</div></form>", { wide: true });
  wrap.querySelector("#rpCancel").onclick = closeModal;
  wrap.querySelector("#returnPickupForm").onsubmit = async (e) => {
    e.preventDefault();
    const start = $("rpWindowStart").value;
    const end = $("rpWindowEnd").value;
    if (start && end && new Date(end) <= new Date(start)) {
      return fieldError("rpWindowEnd", "نهاية الموعد بعد بدايته.");
    }
    await busy($("rpSubmit"), async () => {
      try {
        await api("POST", mp("/orders/" +
          encodeURIComponent($("rpOrder").value) + "/return-pickup"), {
          reasonCode: $("rpReasonCode").value,
          note: $("rpNote").value.trim() || null,
          pickupWindowStart: start ? new Date(start).toISOString() : null,
          pickupWindowEnd: end ? new Date(end).toISOString() : null,
          driverId: $("rpDriver").value || null,
        });
        closeModal();
        closeDrawer();
        toast("جُدول استلام المرتجع.");
        await reload(false);
        if (currentView === "aftersales") renderAftersales();
        else go("aftersales");
      } catch (err) { toast(err.message, false); }
    });
  };
}
function openAssignReturnPickup(r) {
  const wrap = openModal(
    "<h2>إسناد استلام المرتجع</h2>" +
    '<p class="muted u45">' + esc(orderLabel(r.orderId, null)) + "</p>" +
    '<form id="assignPickupForm" novalidate>' +
    '<div class="field"><label for="apDriver">المندوب *</label>' +
    '<select id="apDriver">' + drivers.map((d) =>
      '<option value="' + esc(d.id) + '"' +
      (r.pickupDriverId === d.id ? " selected" : "") + ">" +
      esc(d.name) + "</option>").join("") + "</select></div>" +
    '<div class="modal-actions">' +
    '<button class="btn lg" type="submit" id="apSubmit">إسناد</button>' +
    '<button class="btn secondary lg" type="button" id="apCancel">إلغاء</button>' +
    "</div></form>");
  wrap.querySelector("#apCancel").onclick = closeModal;
  wrap.querySelector("#assignPickupForm").onsubmit = async (e) => {
    e.preventDefault();
    if (!$("apDriver").value) return fieldError("apDriver", "اختر مندوبًا.");
    await busy($("apSubmit"), async () => {
      try {
        await api("POST", mp("/returns/" + encodeURIComponent(r.id) +
          "/assign-pickup"), { driverId: $("apDriver").value });
        closeModal();
        toast("أُسند الاستلام إلى " + driverName($("apDriver").value) + ".");
        await reload(false);
        renderAftersales();
      } catch (err) { toast(err.message, false); }
    });
  };
}
function openCollectReturnPickup(r) {
  const wrap = openModal(
    "<h2>استلام البضاعة من العميل</h2>" +
    '<p class="muted u45">' + esc(orderLabel(r.orderId, null)) +
    ". سجّل حالة البضاعة كما استلمتها.</p>" +
    '<form id="collectPickupForm" novalidate>' +
    '<div class="field"><label for="cpCondition">حالة البضاعة (اختيارية)</label>' +
    '<textarea id="cpCondition" maxlength="500" rows="3" ' +
    'placeholder="مثال: العلبة مفتوحة، الصنف سليم ظاهريًا"></textarea></div>' +
    '<div class="modal-actions">' +
    '<button class="btn lg" type="submit" id="cpSubmit">' +
    "تأكيد الاستلام من العميل</button>" +
    '<button class="btn secondary lg" type="button" id="cpCancel">إلغاء</button>' +
    "</div></form>");
  wrap.querySelector("#cpCancel").onclick = closeModal;
  wrap.querySelector("#collectPickupForm").onsubmit = async (e) => {
    e.preventDefault();
    await busy($("cpSubmit"), async () => {
      try {
        await api("POST", mp("/returns/" + encodeURIComponent(r.id) +
          "/collect-pickup"),
          { conditionNote: $("cpCondition").value.trim() || null });
        closeModal();
        toast("سُجل استلامك البضاعة. سلّمها للمتجر ليؤكد وصولها.");
        await reload(false);
        renderAftersales();
      } catch (err) { toast(err.message, false); }
    });
  };
}
function openInspectReturn(r) {
  const order = orders.find((o) => o.id === r.orderId);
  const items = order && Array.isArray(order.items) ? order.items : [];
  const wrap = openModal(
    "<h2>فحص البضاعة المرتجعة</h2>" +
    '<p class="muted u45">' + esc(orderLabel(r.orderId, null)) +
    ". الفحص يُسجَّل مرة واحدة ولا يُعدَّل.</p>" +
    '<form id="inspectReturnForm" novalidate>' +
    '<div class="field"><label for="irOutcome">نتيجة الفحص *</label>' +
    '<select id="irOutcome">' +
    Object.entries(INSPECTION_OUTCOME_AR).map(([code, label]) =>
      '<option value="' + code + '">' + esc(label) + "</option>").join("") +
    "</select></div>" +
    (items.length
      ? '<div class="field"><label>الكميات المستلمة فعليًا</label>' +
        items.map((item, i) =>
          '<div class="w8-inspect-row"><span>' + esc(item.description) +
          " (من " + num(item.quantity) + ')</span>' +
          '<input id="irQty' + i + '" type="number" min="0" max="' +
          item.quantity + '" value="' + item.quantity +
          '" aria-label="الكمية المستلمة من ' + esc(item.description) +
          '"></div>').join("") + "</div>"
      : "") +
    '<div class="field"><label for="irNote">ملاحظة الفحص (اختيارية)</label>' +
    '<textarea id="irNote" maxlength="500" rows="2"></textarea></div>' +
    '<div class="modal-actions">' +
    '<button class="btn lg" type="submit" id="irSubmit">تسجيل الفحص</button>' +
    '<button class="btn secondary lg" type="button" id="irCancel">إلغاء</button>' +
    "</div></form>", { wide: true });
  wrap.querySelector("#irCancel").onclick = closeModal;
  wrap.querySelector("#inspectReturnForm").onsubmit = async (e) => {
    e.preventDefault();
    const itemsReceived = [];
    for (let i = 0; i < items.length; i++) {
      const quantity = parseInt($("irQty" + i).value, 10);
      if (!Number.isInteger(quantity) || quantity < 0 ||
          quantity > items[i].quantity) {
        return fieldError("irQty" + i,
          "كمية بين صفر و" + num(items[i].quantity) + ".");
      }
      if (quantity > 0) {
        itemsReceived.push({ itemId: items[i].id || "item-" + (i + 1),
          quantity });
      }
    }
    await busy($("irSubmit"), async () => {
      try {
        await api("POST", mp("/returns/" + encodeURIComponent(r.id) +
          "/inspect"), { outcome: $("irOutcome").value,
            note: $("irNote").value.trim() || null, itemsReceived });
        closeModal();
        toast("سُجل فحص المرتجع وأُقفل.");
        await reload(false);
        renderAftersales();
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
    '<div class="field"><label for="coUnitAmount">سعر الوحدة (ريال)</label>' +
    '<input id="coUnitAmount" type="number" min="0" step="0.01" placeholder="اختياري">' +
    '<div class="hint">إن أدخلته صار التحصيل = السعر × الكمية، وأمكن ' +
    'التسليم الجزئي بدقة.</div></div>' +
    '<div class="field"><label for="coExternalRef">مرجع الطلب في متجرك</label>' +
    '<input id="coExternalRef" maxlength="120" dir="ltr" placeholder="STORE-1001">' +
    '<div class="hint">اختياري وفريد — يمنع تكرار الطلب عند إعادة الإرسال.</div></div>' +
    "</div></div>" +
    '<div class="form-section"><h3>' + icon("box") + "بيانات الطرد (اختيارية)</h3>" +
    '<div class="form-grid">' +
    '<div class="field"><label for="coLengthCm">الطول (سم)</label>' +
    '<input id="coLengthCm" type="number" min="0" step="0.1"></div>' +
    '<div class="field"><label for="coWidthCm">العرض (سم)</label>' +
    '<input id="coWidthCm" type="number" min="0" step="0.1"></div>' +
    '<div class="field"><label for="coHeightCm">الارتفاع (سم)</label>' +
    '<input id="coHeightCm" type="number" min="0" step="0.1"></div>' +
    '<div class="field"><label for="coWeightKg">الوزن (كجم)</label>' +
    '<input id="coWeightKg" type="number" min="0" step="0.01"></div>' +
    '<div class="field"><label for="coDeclaredValue">القيمة المعلنة (ريال)</label>' +
    '<input id="coDeclaredValue" type="number" min="0" step="0.01">' +
    '<div class="hint">للتأمين والمسؤولية عن البضاعة.</div></div>' +
    '<label class="check-row"><input type="checkbox" id="coFragile">' +
    "<span>قابل للكسر — يحتاج معاملة حذرة</span></label>" +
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
    const optNum = (id) => {
      const raw = $(id).value.trim();
      if (raw === "") return null;
      const value = parseFloat(raw);
      return Number.isFinite(value) && value >= 0 ? value : NaN;
    };
    const parcelNums = {};
    for (const [id, key] of [["coLengthCm", "lengthCm"],
        ["coWidthCm", "widthCm"], ["coHeightCm", "heightCm"],
        ["coWeightKg", "weightKg"], ["coDeclaredValue", "declaredValue"],
        ["coUnitAmount", "unitAmount"]]) {
      parcelNums[key] = optNum(id);
      if (Number.isNaN(parcelNums[key])) {
        return fieldError(id, "أدخل رقمًا غير سالب أو اتركه فارغًا.");
      }
    }
    const hasParcel = parcelNums.lengthCm !== null ||
      parcelNums.widthCm !== null || parcelNums.heightCm !== null ||
      parcelNums.declaredValue !== null || $("coFragile").checked;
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
            quantity: parseInt($("coQty").value, 10) || 1,
            ...(parcelNums.unitAmount !== null
              ? { unitAmountMinor: Math.round(parcelNums.unitAmount * 100) }
              : {}) }],
          // Priced items define the COD server-side; sending a
          // mismatching codAmountMinor would be rejected.
          ...(parcelNums.unitAmount === null
            ? { codAmountMinor:
                Math.round(parseFloat($("coCod").value || "0") * 100) }
            : {}),
          ...(parcelNums.weightKg !== null
            ? { weightGrams: Math.round(parcelNums.weightKg * 1000) } : {}),
          ...(hasParcel ? { parcel: {
            lengthCm: parcelNums.lengthCm,
            widthCm: parcelNums.widthCm,
            heightCm: parcelNums.heightCm,
            declaredValueMinor: parcelNums.declaredValue === null ? null
              : Math.round(parcelNums.declaredValue * 100),
            fragile: $("coFragile").checked,
          } } : {}),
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
function locationAgeAr(ageSeconds) {
  if (ageSeconds == null) return "";
  if (ageSeconds < 60) return "الآن";
  if (ageSeconds < 3600) {
    return "قبل " + num(Math.round(ageSeconds / 60)) + " دقيقة";
  }
  return "قبل " + num(Math.round(ageSeconds / 3600)) + " ساعة";
}
/* Embedded live map (docs/MAPS.md): manager only (matches the
   location-privacy rule). Auto-refreshes on the server-configured
   interval while the drivers view is open; markers carry the
   location age so a stale point never reads as live. With no
   tile service configured the card shows a clear Arabic empty
   state and loads no tiles. */
async function loadDriverMap(first) {
  const host = $("driverMap");
  const list = $("driverMapList");
  if (!host || currentView !== "drivers") return;
  try {
    const data = await api("GET", mp("/map"));
    if (!$("driverMap") || currentView !== "drivers") return;
    const markers = data.drivers
      .filter((d) => d.location)
      .map((d) => ({
        lat: d.location.lat, lng: d.location.lng, label: d.name,
        sublabel: locationAgeAr(d.ageSeconds),
      }));
    const empty = !data.map.enabled
      ? { emptyTitle: "الخريطة غير مفعّلة بعد",
          emptyBody: "لم تُهيّأ خدمة بلاطات خرائط لهذه المنصة " +
            "(MAP_TILE_URL). مواقع المناديب ما تزال ظاهرة في " +
            "الجدول أدناه مع عمر كل موقع." }
      : { emptyTitle: "لا مواقع ظاهرة الآن",
          emptyBody: "تظهر علامة المندوب هنا فقط عندما يفعّل " +
            "مشاركة موقعه بنفسه ويرسل أول موقع." };
    if (first || !driverMapView) {
      driverMapView = window.LiveMap.render(host, {
        tileUrl: data.map.tileUrl,
        attribution: data.map.attribution,
        maxZoom: data.map.maxZoom,
        markers,
        zoomInLabel: "تكبير الخريطة",
        zoomOutLabel: "تصغير الخريطة",
        ...empty,
      });
    } else {
      driverMapView.update(markers);
    }
    if (list) {
      list.innerHTML = data.drivers.map((d) =>
        '<div class="list-row"><span class="cell-main">' + esc(d.name) +
        '</span><div class="spacer"></div><span class="muted">' +
        (d.location
          ? "آخر موقع " + esc(locationAgeAr(d.ageSeconds))
          : d.locationSharing
            ? "المشاركة مفعّلة — بانتظار أول موقع"
            : "مشاركة الموقع متوقفة") +
        "</span></div>").join("");
    }
    if (driverMapTimer) clearInterval(driverMapTimer);
    driverMapTimer = setInterval(() => {
      if (currentView !== "drivers" || !$("driverMap")) {
        clearInterval(driverMapTimer);
        driverMapTimer = null;
        driverMapView = null;
        return;
      }
      loadDriverMap(false);
    }, Math.max(10, data.map.refreshSeconds || 30) * 1000);
  } catch (err) {
    if (host && first) {
      host.innerHTML = errorState(err.message);
      wireRetry(host, () => loadDriverMap(true));
    }
  }
}
function renderDrivers() {
  if (driverMapTimer) { clearInterval(driverMapTimer); driverMapTimer = null; }
  driverMapView = null;
  const root = $("viewRoot");
  root.innerHTML =
    '<div class="page-head"><div><h2>المناديب</h2>' +
    "<p>حمل كل مندوب اليوم، والنقد المستحق عليه، وآخر موقع معروف.</p></div>" +
    '<div class="spacer"></div>' +
    (isManager()
      ? '<button class="btn" id="addDriverBtn">' + icon("plus") + "مندوب جديد</button>"
      : "") + "</div>" +
    (isManager()
      ? '<div class="card card-pad u53"><div class="section-title">' +
        "<h2>خريطة المناديب المباشرة</h2>" +
        '<div class="spacer"></div><span class="muted">' +
        "تتحدث تلقائيًا · العلامة تعرض عمر آخر موقع</span></div>" +
        '<div id="driverMap" role="img" ' +
        'aria-label="خريطة مواقع المناديب"></div>' +
        '<div id="driverMapList" class="map-driver-list"></div></div>'
      : "") +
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
            '<td><span class="row-actions">' +
            (isManager()
              ? '<button class="btn secondary sm" data-route-sheet="' +
                esc(d.id) + '">' + icon("route") + "ورقة المسار</button>"
              : "") +
            (isManager() && outstanding > 0
              ? '<button class="btn secondary sm" data-handover="' +
                esc(d.id) + '">استلام نقد</button>' : "") +
            "</span></td></tr>";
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
  root.querySelectorAll("[data-route-sheet]").forEach((b) => {
    b.onclick = () => openRouteSheet(b.getAttribute("data-route-sheet"));
  });
  if (isManager()) loadDriverMap(true);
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
    const note = $("hoNote").value.trim() || null;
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
          { amountMinor, note });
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
    "<p>إغلاق اليوم: ما حصّله المناديب، ما سلّموه، وما تبقّى عليهم.</p></div>" +
    '<div class="spacer"></div>' +
    (isManager()
      ? '<button class="btn" id="dayCloseBtn">' + icon("clipboard") +
        "معالج إغلاق اليوم</button>"
      : "") + "</div>" +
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
    (!isManager()
      ? emptyState({ icon: "shield", title: "سجل التسليم للمدير فقط",
          body: "تفاصيل تسليمات النقد وإقرارات المناديب يراها مدير المتجر؛ " +
            "تظهر لك الإجماليات أعلاه وديون العملاء أدناه." })
      : sortedHandovers.length
      ? "<table><thead><tr><th>المندوب</th><th>المبلغ</th><th>الوقت</th>" +
        "<th>إقرار المندوب</th><th>ملاحظة</th><th></th></tr></thead><tbody>" +
        sortedHandovers.slice(0, 50).map((h) =>
          "<tr><td>" + esc(driverName(h.driverId)) + "</td>" +
          '<td class="money">' + money(h.amountMinor) + "</td>" +
          "<td>" + esc(when(h.at)) + "</td>" +
          "<td>" + ackChip(h) +
          (h.ackStatus === "disputed" && h.disputeReason
            ? '<div class="cell-sub">السبب: ' + esc(h.disputeReason) + "</div>"
            : "") +
          (h.disputeResolutionNote
            ? '<div class="cell-sub">حلّ النزاع: ' +
              esc(h.disputeResolutionNote) + "</div>" : "") +
          "</td>" +
          "<td>" + esc(h.note || "—") + "</td>" +
          '<td><span class="row-actions">' +
          (h.ackStatus === "disputed"
            ? '<button class="btn secondary sm" data-resolve-dispute="' +
              esc(h.id) + '">حلّ النزاع</button>' : "") +
          '<button class="btn ghost sm" data-reverse-handover="' +
          esc(h.id) + '">عكس</button></span></td></tr>').join("") +
        "</tbody></table>"
      : emptyState({ icon: "cash", title: "لا تسليمات نقد بعد",
          body: "عند استلام نقد من مندوب سيُسجل هنا ولا يُعدَّل، " +
            "وسيُطلب من المندوب الإقرار به أو الاعتراض عليه بسبب." })) +
    "</div></div>" +
    /* customer debts (manager/staff read; manager acts) */
    '<div class="section-title"><h2>ديون العملاء (تحصيل جزئي)</h2>' +
    '<div class="spacer"></div>' +
    '<label class="check-row"><input type="checkbox" id="debtsShowAll">' +
    "إظهار المسوّاة والمشطوبة</label></div>" +
    '<div class="card"><div class="table-wrap" id="debtsBody">' +
    skeletonRows(3) + "</div></div>" +
    (isManager()
      ? /* cash adjustments ledger */
        '<div class="section-title"><h2>قيود تسوية النقد</h2>' +
        '<div class="spacer"></div>' +
        '<button class="btn secondary sm" id="addAdjustmentBtn">' +
        icon("plus") + "قيد تسوية جديد</button></div>" +
        '<div class="card"><div class="table-wrap" id="adjustmentsBody">' +
        skeletonRows(3) + "</div></div>" +
        /* financial periods */
        '<div class="section-title"><h2>الفترات المالية</h2></div>' +
        '<div id="periodsBody">' + skeletonRows(3) + "</div>"
      : '<div class="banner info u6">' + icon("shield") +
        "<div>قيود تسوية النقد وإغلاق الفترات المالية من صلاحيات " +
        "مدير المتجر.</div></div>");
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
  root.querySelectorAll("[data-resolve-dispute]").forEach((b) => {
    b.onclick = () => resolveHandoverDispute(
      handovers.find((h) => h.id === b.getAttribute("data-resolve-dispute")));
  });
  root.querySelectorAll("[data-reverse-handover]").forEach((b) => {
    b.onclick = () => openHandoverReverse(
      handovers.find((h) => h.id === b.getAttribute("data-reverse-handover")));
  });
  const dayCloseBtn = $("dayCloseBtn");
  if (dayCloseBtn) dayCloseBtn.onclick = () => go("day-close");
  $("debtsShowAll").onchange = loadDebtsSection;
  loadDebtsSection();
  if (isManager()) {
    $("addAdjustmentBtn").onclick = () => openCashAdjustment();
    loadAdjustmentsSection();
    loadPeriodsSection();
  }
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

/* Wave 10: analytics panel + column-mapping import wizard. */
const IMPORT_FIELD_AR = {
  customerName: "اسم العميل", customerPhone: "جوال العميل",
  pickupAddress: "عنوان الاستلام", dropoffAddress: "عنوان التوصيل",
  itemDescription: "وصف المنتج", externalRef: "مرجع الطلب",
  itemQuantity: "الكمية", weightGrams: "الوزن",
  codAmountMinor: "مبلغ التحصيل", pickupLat: "خط عرض الاستلام",
  pickupLng: "خط طول الاستلام", dropoffLat: "خط عرض التوصيل",
  dropoffLng: "خط طول التوصيل", priority: "الأولوية", zoneId: "المنطقة",
};
async function openMappedImportWizard(csvText) {
  let preview;
  try {
    preview = (await api("POST", mp("/orders/import/preview"),
      { csvText })).preview;
  } catch (err) { toast(err.message, false); return; }
  const fields = Object.keys(IMPORT_FIELD_AR);
  const optionsFor = (selected) =>
    '<option value="">— غير معيّن —</option>' +
    preview.headers.map((h) =>
      '<option value="' + esc(h) + '"' +
      (h === selected ? " selected" : "") + ">" + esc(h) + "</option>",
    ).join("");
  const wrap = openModal(
    "<h2>استيراد بتعيين الأعمدة</h2>" +
    '<p class="muted u51">ملف من نظام متجر آخر: عيّن كل حقل لعموده، ' +
    "ثم جرّب جافًا قبل التنفيذ. الاستيراد كله أو لا شيء (" +
    num(preview.rowCount) + " سطرًا).</p>" +
    fields.map((field) =>
      '<div class="field"><label for="map-' + field + '">' +
      esc(IMPORT_FIELD_AR[field]) + '</label><select id="map-' + field +
      '">' + optionsFor(preview.mapping[field] || "") + "</select></div>",
    ).join("") +
    '<div class="field"><label for="mapDefaultPickup">عنوان استلام افتراضي (إن لم يوجد عمود)</label>' +
    '<input id="mapDefaultPickup" placeholder="مستودع المتجر"></div>' +
    '<div class="field"><label for="mapCodUnit">وحدة مبلغ التحصيل</label>' +
    '<select id="mapCodUnit"><option value="major">ريال (مثل 150.50)</option>' +
    '<option value="minor">هللة (مثل 15050)</option></select></div>' +
    '<div class="field"><label for="mapWeightUnit">وحدة الوزن</label>' +
    '<select id="mapWeightUnit"><option value="grams">غرام</option>' +
    '<option value="kilograms">كيلوغرام</option></select></div>' +
    '<div id="mapPreviewOut"></div>' +
    '<div class="modal-actions">' +
    '<button class="btn secondary" id="mapDryRun">تجريب جاف</button>' +
    '<button class="btn" id="mapCommit">تنفيذ الاستيراد</button>' +
    '<button class="btn secondary" id="mapCancel">إلغاء</button></div>',
    { wide: true });
  const collect = () => {
    const mapping = {};
    for (const field of fields) {
      const value = wrap.querySelector("#map-" + field).value;
      if (value) mapping[field] = value;
    }
    const pickup = wrap.querySelector("#mapDefaultPickup").value.trim();
    return {
      csvText,
      mapping,
      defaults: pickup ? { pickupAddress: pickup } : {},
      codAmountUnit: wrap.querySelector("#mapCodUnit").value,
      weightUnit: wrap.querySelector("#mapWeightUnit").value,
    };
  };
  const showErrors = (errors) => {
    wrap.querySelector("#mapPreviewOut").innerHTML = errors.length
      ? '<div class="error-box">' + icon("alert") + "<div>" +
        errors.map((x) => "السطر " + num(x.row) + ": " + esc(x.message))
          .join("<br>") + "</div></div>"
      : '<div class="banner info u56">' + icon("check") +
        "<div>التجريب الجاف سليم؛ جاهز للتنفيذ.</div></div>";
  };
  if (preview.errors.length) showErrors(preview.errors);
  wrap.querySelector("#mapCancel").onclick = closeModal;
  wrap.querySelector("#mapDryRun").onclick = async () => {
    try {
      const result = (await api("POST", mp("/orders/import/preview"),
        collect())).preview;
      showErrors(result.errors);
    } catch (err) { toast(err.message, false); }
  };
  wrap.querySelector("#mapCommit").onclick = async () => {
    try {
      const result = await api("POST", mp("/orders/import/commit"), collect());
      closeModal();
      toast("استُورد " + num(result.imported) + " طلبًا.");
      await reload(false);
      renderNav();
      renderReports();
    } catch (err) {
      const errors = err.data && err.data.errors;
      if (errors && errors.length) showErrors(errors);
      else toast(err.message, false);
    }
  };
}

async function loadAnalytics() {
  const out = $("analyticsOut");
  if (!out) return;
  out.innerHTML = skeletonRows(3);
  try {
    const a = (await api("GET", mp("/analytics"))).analytics;
    const mins = (v) => v == null ? "—"
      : num(Math.round(v * 10) / 10) + " دقيقة";
    const pct = (v) => v == null ? "—" : num(Math.round(v * 100)) + "٪";
    out.innerHTML =
      '<div class="stat-grid">' +
      '<div class="kpi"><span class="k-label">وسيط زمن التوصيل</span>' +
      '<span class="k-value u50">' + mins(a.deliveryDurations.p50Minutes) +
      "</span></div>" +
      '<div class="kpi"><span class="k-label">زمن التوصيل p90</span>' +
      '<span class="k-value u50">' + mins(a.deliveryDurations.p90Minutes) +
      "</span></div>" +
      '<div class="kpi"><span class="k-label">زمن التوصيل p95</span>' +
      '<span class="k-value u50">' + mins(a.deliveryDurations.p95Minutes) +
      "</span></div>" +
      '<div class="kpi"><span class="k-label">تسليمات مقاسة</span>' +
      '<span class="k-value u50">' + num(a.deliveryDurations.count) +
      "</span></div></div>" +
      (a.cohorts.length
        ? "<h3 class='u65'>احتفاظ العملاء حسب شهر أول طلب</h3>" +
          "<table><thead><tr><th>الشهر</th><th>عملاء جدد</th>" +
          "<th>عادوا بعد شهر</th><th>عادوا بعد شهرين</th></tr></thead><tbody>" +
          a.cohorts.map((c) => "<tr><td>" + esc(c.cohortMonth) +
            "</td><td>" + num(c.customers) + "</td><td>" +
            pct(c.retention[1] ? c.retention[1].rate : null) + "</td><td>" +
            pct(c.retention[2] ? c.retention[2].rate : null) +
            "</td></tr>").join("") + "</tbody></table>"
        : "") +
      (a.zoneHeat.length
        ? "<h3 class='u65'>الطلبات حسب المنطقة</h3>" +
          "<table><thead><tr><th>المنطقة</th><th>طلبات</th><th>سُلّم</th>" +
          "<th>الحصة</th></tr></thead><tbody>" +
          a.zoneHeat.map((z) => "<tr><td>" + esc(z.zoneName) +
            "</td><td>" + num(z.orders) + "</td><td>" + num(z.delivered) +
            "</td><td>" + pct(z.share) + "</td></tr>").join("") +
          "</tbody></table>"
        : "") +
      (a.driverScorecards.length
        ? "<h3 class='u65'>بطاقة أداء المناديب</h3>" +
          '<p class="muted u43">النتيجة = ٥٠٪ نسبة التسليم + ٣٠٪ الالتزام ' +
          "بالموعد + ٢٠٪ تحصيل كامل (أوزان مقترحة).</p>" +
          "<table><thead><tr><th>المندوب</th><th>النتيجة</th><th>سُلّم</th>" +
          "<th>نسبة التسليم</th><th>في الموعد</th><th>حصّل</th></tr></thead><tbody>" +
          a.driverScorecards.map((d) => "<tr><td>" + esc(d.driverName) +
            "</td><td>" + (d.score == null ? "—" : num(d.score)) +
            "</td><td>" + num(d.delivered) + "</td><td>" +
            pct(d.deliveryRate) + "</td><td>" + pct(d.onTimeRate) +
            '</td><td class="num">' + money(d.codCollectedMinor) +
            "</td></tr>").join("") + "</tbody></table>"
        : "");
  } catch (err) {
    out.innerHTML = errorState(err.message);
    wireRetry(out, loadAnalytics);
  }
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
        'استيراد طلبات CSV<input type="file" id="importFile" accept=".csv,text/csv" class="hidden"></label>' +
        '<label class="btn secondary u48">' + icon("upload") +
        'استيراد بتعيين أعمدة<input type="file" id="mappedImportFile" accept=".csv,text/csv" class="hidden"></label>'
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
        '<div id="weeklyOut">' + skeletonRows(3) + "</div></div>" +
        '<div class="card card-pad u6">' +
        '<div class="toolbar u4"><h3>تحليلات آخر ٩٠ يومًا</h3>' +
        "<div class='spacer'></div>" +
        '<button class="btn secondary" id="analyticsBtn">تحديث</button></div>' +
        '<p class="muted u43">احتفاظ العملاء، توزيع زمن التوصيل، ' +
        "الطلبات حسب المنطقة، وبطاقة أداء المناديب بصيغة معلنة.</p>" +
        '<div id="analyticsOut">' + skeletonRows(3) + "</div></div>" +
        '<div class="card card-pad u6">' +
        '<div class="toolbar u4"><h3>كشف أجور مندوب</h3>' +
        "<div class='spacer'></div>" +
        '<select id="payDriver" class="u49" aria-label="المندوب">' +
        drivers.map((d) => '<option value="' + esc(d.id) + '">' +
          esc(d.name) + "</option>").join("") + "</select>" +
        '<input type="date" id="payFrom" class="u49" aria-label="من تاريخ">' +
        '<input type="date" id="payTo" class="u49" aria-label="إلى تاريخ">' +
        '<button class="btn secondary" id="payBtn">عرض الكشف</button></div>' +
        '<p class="muted u43">أجر التسليم والعمولة والمحاولات المتعذرة ' +
        "والمرتجعات كما سُجلت لحظة حدوثها، بسياسة التسعير السارية وقتها.</p>" +
        '<div id="payOut">' + skeletonRows(3) + "</div></div>"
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
    $("analyticsBtn").onclick = loadAnalytics;
    loadAnalytics();
    $("mappedImportFile").onchange = async (e) => {
      const file = e.target.files[0];
      e.target.value = "";
      if (!file) return;
      openMappedImportWizard(await file.text());
    };
    wirePayStatement();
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
    const [keysRes, hooksRes] = await Promise.all([
      api("GET", mp("/api-keys")),
      api("GET", mp("/webhooks")),
    ]);
    const keys = keysRes.apiKeys;
    const hooks = hooksRes.webhooks;
    webhookEndpoints = hooks;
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
      "</div>" +
      '<div class="card card-pad u6"><div class="toolbar u4">' +
      "<h3>مراقبة إرسال الـ Webhooks</h3><span class='spacer'></span>" +
      '<div class="filter-tabs" role="group" ' +
      'aria-label="تصفية محاولات الإرسال">' +
      [["all", "الكل"], ["pending", "بانتظار الإرسال"],
       ["delivered", "تم الإرسال"], ["failed", "فشل"]].map(([id, label]) =>
        '<button type="button" data-delivery-filter="' + id + '"' +
        (webhookDeliveryFilter === id ? ' class="active"' : "") + ">" +
        esc(label) + "</button>").join("") + "</div>" +
      '<button class="btn secondary sm" id="deliveriesRefresh">' +
      icon("refresh") + "تحديث</button></div>" +
      '<p class="muted u41">كل محاولة إرسال: حالتها وعدد محاولاتها ' +
      "وزمن الاستجابة وآخر خطأ وموعد إعادة المحاولة. إعادة الإرسال " +
      "ترسل الحدث نفسه موقّعًا من جديد.</p>" +
      '<div id="webhookDeliveriesBody">' + skeletonRows(3) + "</div></div>";
    root.querySelectorAll("[data-delivery-filter]").forEach((b) => {
      b.onclick = () => {
        webhookDeliveryFilter = b.getAttribute("data-delivery-filter");
        renderIntegrations();
      };
    });
    $("deliveriesRefresh").onclick = () => loadWebhookDeliveries();
    loadWebhookDeliveries();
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

const DELIVERY_STATUS_CLASS = { pending: "new", delivered: "done",
  failed: "problem" };
async function loadWebhookDeliveries() {
  const el = $("webhookDeliveriesBody");
  if (!el) return;
  el.innerHTML = skeletonRows(3);
  try {
    const { deliveries } = await api("GET",
      mp("/webhook-deliveries?limit=50"));
    const visible = webhookDeliveryFilter === "all" ? deliveries
      : deliveries.filter((d) => d.status === webhookDeliveryFilter);
    const endpointLabel = (d) => {
      const hook = webhookEndpoints.find((w) => w.id === d.endpointId);
      return hook ? hook.url : (d.endpointId || "—");
    };
    el.innerHTML = visible.length
      ? '<div class="table-wrap"><table><thead><tr><th>الحدث</th>' +
        "<th>الرابط</th><th>الحالة</th><th>المحاولات</th>" +
        "<th>زمن الاستجابة</th><th>آخر محاولة</th>" +
        "<th>المحاولة التالية</th><th>آخر خطأ</th><th></th>" +
        "</tr></thead><tbody>" +
        visible.map((d) => {
          const i = deliveries.indexOf(d);
          return "<tr><td class='ltr small-text'>" + esc(d.event) +
            '<div class="cell-sub">' + esc(ago(d.createdAt)) + "</div></td>" +
            "<td class='ltr small-text'>" + esc(endpointLabel(d)) + "</td>" +
            '<td><span class="chip plain ' +
            (DELIVERY_STATUS_CLASS[d.status] || "neutral") + '">' +
            esc(DELIVERY_STATUS_AR[d.status] || d.status) + "</span>" +
            (d.lastStatusCode
              ? '<div class="cell-sub ltr">HTTP ' +
                esc(d.lastStatusCode) + "</div>" : "") + "</td>" +
            "<td>" + num(d.attempts) + "</td>" +
            "<td>" + (d.lastLatencyMs === null ||
                d.lastLatencyMs === undefined
              ? "—" : '<span class="ltr">' + num(d.lastLatencyMs) +
                " ms</span>") + "</td>" +
            "<td>" + (d.lastAttemptAt ? esc(when(d.lastAttemptAt)) : "—") +
            "</td>" +
            "<td>" + (d.nextAttemptAt ? esc(when(d.nextAttemptAt)) : "—") +
            "</td>" +
            "<td class='small-text'>" + esc(d.lastError || "—") + "</td>" +
            '<td><span class="row-actions">' +
            (d.status !== "delivered"
              ? '<button class="btn secondary sm" data-delivery-replay="' +
                i + '">' + icon("refresh") + "إعادة إرسال</button>" : "") +
            "</span></td></tr>";
        }).join("") + "</tbody></table></div>"
      : emptyState({ icon: "plug", title: "لا محاولات إرسال هنا",
          body: "حين تُرسل المنصة حدثًا إلى رابطك تظهر المحاولة هنا " +
            "بحالتها وزمن استجابتها وأي خطأ." });
    el.querySelectorAll("[data-delivery-replay]").forEach((b) => {
      b.onclick = async () => {
        const d = deliveries[Number(b.getAttribute("data-delivery-replay"))];
        if (!await confirmDialog({
          title: "إعادة إرسال هذا الحدث؟",
          body: "سيُرسل الحدث " + d.event + " موقّعًا من جديد إلى " +
            endpointLabel(d) + ". تأكد أن نظامك يتعامل مع تكرار " +
            "الحدث نفسه دون أثر مكرر.",
          confirmText: "إعادة الإرسال",
        })) return;
        await busy(b, async () => {
          try {
            const res = await api("POST", mp("/webhook-deliveries/" +
              encodeURIComponent(d.id) + "/replay"), {});
            const updated = res.delivery || {};
            toast("أُعيد إرسال الحدث" +
              (updated.status
                ? ": " + (DELIVERY_STATUS_AR[updated.status] ||
                    updated.status) : "") + ".",
              updated.status !== "failed");
            loadWebhookDeliveries();
          } catch (err) { toast(err.message, false); }
        });
      };
    });
  } catch (err) { sectionError(el, err, loadWebhookDeliveries); }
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
    ["whEv0", "order.created", "طلب جديد", true],
    ["whEv1", "order.status_changed", "تغيّر حالة الطلب", true],
    ["whEv2", "order.delivered", "تم التسليم", false],
    ["whEv3", "order.failed", "تعذّر التسليم", false],
    ["whEv4", "cod.handed_over", "تسليم النقد للمتجر", false],
    ["whEv5", "cod.handover_acknowledged", "cod.handover_acknowledged", false],
    ["whEv6", "cod.handover_disputed", "cod.handover_disputed", false],
    ["whEv7", "cod.handover_dispute_resolved", "cod.handover_dispute_resolved", false],
    ["whEv8", "cash_adjustment.recorded", "cash_adjustment.recorded", false],
    ["whEv9", "debt.collected", "debt.collected", false],
    ["whEv10", "debt.written_off", "debt.written_off", false],
    ["whEv11", "return.reported", "return.reported", false],
    ["whEv12", "return.confirmed", "return.confirmed", false],
    ["whEv13", "zone.created", "zone.created", false],
    ["whEv14", "zone.updated", "zone.updated", false],
    ["whEv15", "zone.deleted", "zone.deleted", false],
    ["whEv16", "branch.created", "branch.created", false],
    ["whEv17", "branch.updated", "branch.updated", false],
    ["whEv18", "branch.deleted", "branch.deleted", false],
    ["whEv19", "pricing_policy.updated", "pricing_policy.updated", false],
    ["whEv20", "driver_earning.recorded", "driver_earning.recorded", false],
    ["whEv21", "financial_period.closed", "financial_period.closed", false],
    ["whEv22", "financial_period.reopened", "financial_period.reopened", false],
    ["whEv23", "data_request.created", "data_request.created", false],
    ["whEv24", "data_request.status_changed", "data_request.status_changed", false],
    ["whEv25", "merchant.suspended", "merchant.suspended", false],
    ["whEv26", "merchant.reactivated", "merchant.reactivated", false],
    ["whEv27", "subscription.trial_extended", "subscription.trial_extended", false],
    ["whEv28", "subscription.plan_changed", "subscription.plan_changed", false],
    ["whEv29", "subscription.cancelled", "subscription.cancelled", false],
    ["whEv30", "subscription.reactivated", "subscription.reactivated", false],
    ["whEv31", "subscription.status_changed", "subscription.status_changed", false],
    ["whEv32", "invoice.generated", "invoice.generated", false],
    ["whEv33", "invoice.issued", "invoice.issued", false],
    ["whEv34", "invoice.payment_recorded", "invoice.payment_recorded", false],
    ["whEv35", "invoice.paid", "invoice.paid", false],
    ["whEv36", "invoice.voided", "invoice.voided", false],
    ["whEv37", "invoice.overdue", "invoice.overdue", false],
    ["whEv38", "invoice.credit_note_issued", "invoice.credit_note_issued", false],
    ["whEv39", "checkout_session.created", "checkout_session.created", false],
    ["whEv40", "checkout_session.cancelled", "checkout_session.cancelled", false],
    ["whEv41", "checkout_session.completed", "checkout_session.completed", false],
    ["whEv42", "checkout_session.expired", "checkout_session.expired", false],
    ["whEv43", "payment.succeeded", "payment.succeeded", false],
    ["whEv44", "payment.failed", "payment.failed", false],
    ["whEv45", "refund.requested", "refund.requested", false],
    ["whEv46", "refund.cancelled", "refund.cancelled", false],
    ["whEv47", "refund.succeeded", "refund.succeeded", false],
    ["whEv48", "refund.failed", "refund.failed", false],
    ["whEv49", "customer_address.created", "customer_address.created", false],
    ["whEv50", "customer_address.updated", "customer_address.updated", false],
    ["whEv51", "customer_address.deleted", "customer_address.deleted", false],
    ["whEv52", "recurring_template.created", "recurring_template.created", false],
    ["whEv53", "recurring_template.updated", "recurring_template.updated", false],
    ["whEv54", "recurring_template.deleted", "recurring_template.deleted", false],
    ["whEv55", "recurring_orders.generated", "recurring_orders.generated", false],
    ["whEv56", "vehicle.created", "vehicle.created", false],
    ["whEv57", "vehicle.updated", "vehicle.updated", false],
    ["whEv58", "vehicle.deleted", "vehicle.deleted", false],
    ["whEv59", "driver_shift.created", "driver_shift.created", false],
    ["whEv60", "driver_shift.updated", "driver_shift.updated", false],
    ["whEv61", "driver_shift.deleted", "driver_shift.deleted", false],
    ["whEv62", "inbox_alert.created", "inbox_alert.created", false],
    ["whEv63", "inbox_alert.status_changed", "inbox_alert.status_changed", false],
    ["whEv64", "config.imported", "config.imported", false],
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
      '<div class="banner info">' + icon("flag") +
      "<div><b>تهيئة المتجر</b> — معالج الفرع والمنطقة والمندوب " +
      "والتسعير، خطوات اختيارية وتقدّمها محفوظ على الخادم.</div>" +
      '<span class="spacer"></span>' +
      '<button class="btn secondary sm" id="settingsOnboardingBtn">' +
      "فتح معالج التهيئة</button></div>" +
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
      "</div></form>" +
      '<div class="section-title"><h2>مناطق التوصيل</h2>' +
      '<div class="spacer"></div>' +
      '<button class="btn secondary sm" id="addZoneBtn">' + icon("plus") +
      "منطقة جديدة</button></div>" +
      '<div class="card"><div class="table-wrap" id="zonesBody">' +
      skeletonRows(3) + "</div></div>" +
      '<div class="section-title"><h2>سياسة التسعير وأجور المناديب</h2></div>' +
      '<div id="pricingBody">' + skeletonRows(4) + "</div>" +
      '<div class="section-title"><h2>سجل التدقيق</h2></div>' +
      '<div id="auditBody"></div>';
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
    $("settingsOnboardingBtn").onclick = () => go("onboarding");
    $("addZoneBtn").onclick = () => openZoneDialog(null);
    loadZonesSection();
    loadPricingSection();
    renderAuditSection();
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
    "</div>" +
    '<div id="mfaSection" class="u6">' + skeletonRows(2) + "</div>";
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
  loadMfaSection();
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

/* ================= wave-3 wiring: zones, pricing, pay, cash
   adjustments, customer debts, periods, MFA, audit verify ======= */
const riyalsToMinor = (v) => Math.round(parseFloat(v || "0") * 100);
const minorToRiyals = (m) => (Number(m || 0) / 100).toFixed(2);
const dateStr = (d) => d.getFullYear() + "-" +
  String(d.getMonth() + 1).padStart(2, "0") + "-" +
  String(d.getDate()).padStart(2, "0");
const monthStartStr = () => {
  const d = new Date();
  return dateStr(new Date(d.getFullYear(), d.getMonth(), 1));
};
/* [from, to] picked dates -> API [from, to) timestamps, local days. */
const rangeIso = (from, to) => ({
  from: new Date(from + "T00:00:00").toISOString(),
  to: new Date(new Date(to + "T00:00:00").getTime() + 86400000).toISOString(),
});
function sectionError(el, err, retry) {
  el.innerHTML = errorState(err.message);
  wireRetry(el, retry);
}
const ACK_AR = { pending: "بانتظار إقرار المندوب",
  acknowledged: "أقرّها المندوب", disputed: "اعترض عليها المندوب" };
const ACK_CLASS = { pending: "new", acknowledged: "done",
  disputed: "problem" };
const ackChip = (h) => {
  const status = h.ackStatus || "pending";
  return '<span class="chip ' + (ACK_CLASS[status] || "neutral") + '">' +
    esc(ACK_AR[status] || status) + "</span>";
};
const ADJ_KIND_AR = {
  discrepancy_shortage: "عجز عند التسليم",
  discrepancy_overage: "زيادة عند التسليم",
  reversal: "عكس تسليم نقد",
  correction: "تصحيح قيد",
};
const EARN_KIND_AR = { delivery: "تسليم",
  failed_attempt: "محاولة تعذّرت", return: "إرجاع" };

/* ---------- customer debts ---------- */
async function loadDebtsSection() {
  const el = $("debtsBody");
  if (!el) return;
  el.innerHTML = skeletonRows(3);
  try {
    const showAll = $("debtsShowAll") && $("debtsShowAll").checked;
    const { debts } = await api("GET",
      mp("/customer-debts") + (showAll ? "?onlyOutstanding=false" : ""));
    el.innerHTML = debts.length
      ? "<table><thead><tr><th>العميل</th><th>المندوب</th>" +
        "<th>الدين الأصلي</th><th>حُصّل لاحقًا</th><th>شُطب</th>" +
        "<th>المتبقي</th><th>منذ</th><th></th></tr></thead><tbody>" +
        debts.map((d, i) =>
          "<tr><td><span class='cell-main'>" + esc(d.customerName) +
          "</span><div class='cell-sub ltr'>" + esc(d.customerPhone) +
          "</div></td>" +
          "<td>" + esc(driverName(d.driverId)) + "</td>" +
          '<td class="num">' + money(d.originalDebtMinor) + "</td>" +
          '<td class="num">' + money(d.debtCollectedMinor) + "</td>" +
          '<td class="num">' + money(d.writtenOffMinor) + "</td>" +
          '<td class="money">' + (d.outstandingMinor > 0
            ? money(d.outstandingMinor)
            : '<span class="muted">مسوّى</span>') + "</td>" +
          "<td>" + esc(dateOnly(d.at)) + "</td>" +
          '<td><span class="row-actions">' +
          (isManager() && d.outstandingMinor > 0
            ? '<button class="btn sm" data-debt-collect="' + i +
              '">تسجيل تحصيل</button>' +
              '<button class="btn ghost sm" data-debt-writeoff="' + i +
              '">شطب</button>' : "") +
          "</span></td></tr>").join("") + "</tbody></table>"
      : emptyState({ icon: "cash", title: "لا ديون عملاء",
          body: "حين يدفع عميل جزءًا فقط عند الاستلام يظهر الباقي هنا " +
            "مستحقًا حتى يُحصَّل أو يُشطب بسبب." });
    el.querySelectorAll("[data-debt-collect]").forEach((b) => {
      b.onclick = () =>
        openDebtCollect(debts[Number(b.getAttribute("data-debt-collect"))]);
    });
    el.querySelectorAll("[data-debt-writeoff]").forEach((b) => {
      b.onclick = () =>
        openDebtWriteOff(debts[Number(b.getAttribute("data-debt-writeoff"))]);
    });
  } catch (err) { sectionError(el, err, loadDebtsSection); }
}
function openDebtCollect(debt) {
  const wrap = openModal(
    "<h2>تحصيل دين " + esc(debt.customerName) + "</h2>" +
    '<p class="muted u46">المتبقي على العميل <b>' +
    money(debt.outstandingMinor) + "</b>.</p>" +
    '<form id="debtCollectForm" novalidate>' +
    '<div class="field"><label for="dcAmount">المبلغ المحصّل (ريال) *</label>' +
    '<input id="dcAmount" type="number" min="0" step="0.01" value="' +
    minorToRiyals(debt.outstandingMinor) + '"></div>' +
    '<div class="field"><label for="dcBy">من استلم النقد؟</label>' +
    '<select id="dcBy"><option value="manager">المتجر مباشرة</option>' +
    '<option value="driver">مندوب (يبقى النقد بيده حتى يسلّمه)</option>' +
    "</select></div>" +
    '<div class="field hidden" id="dcDriverField">' +
    '<label for="dcDriver">المندوب</label><select id="dcDriver">' +
    drivers.map((d) => '<option value="' + esc(d.id) + '"' +
      (d.id === debt.driverId ? " selected" : "") + ">" + esc(d.name) +
      "</option>").join("") + "</select></div>" +
    '<div class="field"><label for="dcNote">ملاحظة</label>' +
    '<input id="dcNote" maxlength="300"></div>' +
    '<div class="modal-actions">' +
    '<button class="btn lg" type="submit" id="dcSubmit">تسجيل التحصيل</button>' +
    '<button class="btn secondary lg" type="button" id="dcCancel">إلغاء</button>' +
    "</div></form>");
  $("dcBy").onchange = () =>
    $("dcDriverField").classList.toggle("hidden", $("dcBy").value !== "driver");
  wrap.querySelector("#dcCancel").onclick = closeModal;
  wrap.querySelector("#debtCollectForm").onsubmit = async (e) => {
    e.preventDefault();
    const amountMinor = riyalsToMinor($("dcAmount").value);
    if (!(amountMinor > 0)) {
      return fieldError("dcAmount", "أدخل مبلغًا أكبر من صفر.");
    }
    if (amountMinor > debt.outstandingMinor) {
      return fieldError("dcAmount",
        "المبلغ أكبر من المتبقي (" + money(debt.outstandingMinor) + ").");
    }
    const collectedBy = $("dcBy").value;
    await busy($("dcSubmit"), async () => {
      try {
        await api("POST",
          mp("/orders/" + encodeURIComponent(debt.orderId) + "/debt-collections"),
          { amountMinor, collectedBy,
            driverId: collectedBy === "driver" ? $("dcDriver").value : null,
            note: $("dcNote").value.trim() || null });
        closeModal();
        toast("سُجّل تحصيل " + money(amountMinor) + " من دين العميل.");
        await reload();
      } catch (err) { toast(err.message, false); }
    });
  };
}
function openDebtWriteOff(debt) {
  const wrap = openModal(
    "<h2>شطب دين " + esc(debt.customerName) + "</h2>" +
    '<p class="muted u46">المتبقي <b>' + money(debt.outstandingMinor) +
    "</b>. الشطب قيد نهائي لا يُعدَّل؛ يبقى ظاهرًا في سجل الدين.</p>" +
    '<form id="debtWriteOffForm" novalidate>' +
    '<div class="field"><label for="dwAmount">مبلغ الشطب (ريال) *</label>' +
    '<input id="dwAmount" type="number" min="0" step="0.01" value="' +
    minorToRiyals(debt.outstandingMinor) + '"></div>' +
    '<div class="field"><label for="dwReason">سبب الشطب *</label>' +
    '<input id="dwReason" maxlength="300" placeholder="مثال: تعذّر الوصول للعميل بعد محاولات"></div>' +
    '<div class="modal-actions">' +
    '<button class="btn danger lg" type="submit" id="dwSubmit">شطب المبلغ</button>' +
    '<button class="btn secondary lg" type="button" id="dwCancel">إلغاء</button>' +
    "</div></form>");
  wrap.querySelector("#dwCancel").onclick = closeModal;
  wrap.querySelector("#debtWriteOffForm").onsubmit = async (e) => {
    e.preventDefault();
    const amountMinor = riyalsToMinor($("dwAmount").value);
    if (!(amountMinor > 0)) {
      return fieldError("dwAmount", "أدخل مبلغًا أكبر من صفر.");
    }
    if (amountMinor > debt.outstandingMinor) {
      return fieldError("dwAmount",
        "المبلغ أكبر من المتبقي (" + money(debt.outstandingMinor) + ").");
    }
    const reason = $("dwReason").value.trim();
    if (!reason) {
      return fieldError("dwReason", "سبب الشطب مطلوب.");
    }
    if (!await confirmDialog({
      title: "تأكيد شطب " + money(amountMinor) + "؟",
      body: "سيُغلق هذا الجزء من دين " + debt.customerName +
        " نهائيًا بسبب: " + reason,
      confirmText: "نعم، اشطب", danger: true,
    })) return;
    await busy($("dwSubmit"), async () => {
      try {
        await api("POST",
          mp("/orders/" + encodeURIComponent(debt.orderId) + "/debt-write-off"),
          { amountMinor, reason });
        closeModal();
        toast("شُطب " + money(amountMinor) + " من دين العميل.");
        await reload();
      } catch (err) { toast(err.message, false); }
    });
  };
}

/* ---------- cash adjustments & handover dispute/reverse ---------- */
async function loadAdjustmentsSection() {
  const el = $("adjustmentsBody");
  if (!el) return;
  el.innerHTML = skeletonRows(3);
  try {
    const { adjustments } = await api("GET", mp("/cash-adjustments"));
    const sorted = [...adjustments].sort((a, b) =>
      String(b.at).localeCompare(String(a.at)));
    el.innerHTML = sorted.length
      ? "<table><thead><tr><th>المندوب</th><th>النوع</th>" +
        "<th>الأثر على المستحق</th><th>السبب</th><th>الوقت</th></tr></thead><tbody>" +
        sorted.slice(0, 50).map((a) =>
          "<tr><td>" + esc(driverName(a.driverId)) + "</td>" +
          "<td>" + esc(ADJ_KIND_AR[a.kind] || a.kind) + "</td>" +
          '<td class="money">' + (a.amountMinor > 0 ? "+" : "−") +
          money(Math.abs(a.amountMinor)) + "</td>" +
          "<td>" + esc(a.reason) +
          (a.note ? '<div class="cell-sub">' + esc(a.note) + "</div>" : "") +
          "</td><td>" + esc(when(a.at)) + "</td></tr>").join("") +
        "</tbody></table>"
      : emptyState({ icon: "file", title: "لا قيود تسوية بعد",
          body: "العجز أو الزيادة عند تسليم النقد، وعكس تسليم خاطئ، " +
            "تُسجل هنا قيودًا لا تُعدَّل بدل تعديل السجلات الأصلية." });
  } catch (err) { sectionError(el, err, loadAdjustmentsSection); }
}
function openCashAdjustment() {
  if (!drivers.length) {
    toast("أضف مندوبًا أولًا.", false);
    return;
  }
  const wrap = openModal(
    "<h2>قيد تسوية نقد</h2>" +
    '<p class="muted u46">قيد إضافي لا يعدّل السجلات الأصلية، ' +
    "ويغيّر المستحق على المندوب فورًا.</p>" +
    '<form id="adjForm" novalidate>' +
    '<div class="field"><label for="adjDriver">المندوب</label>' +
    '<select id="adjDriver">' +
    drivers.map((d) => '<option value="' + esc(d.id) + '">' +
      esc(d.name) + "</option>").join("") + "</select></div>" +
    '<div class="field"><label for="adjKind">نوع القيد</label>' +
    '<select id="adjKind">' +
    Object.entries(ADJ_KIND_AR).map(([k, label]) =>
      '<option value="' + k + '">' + esc(label) + "</option>").join("") +
    "</select>" +
    '<div class="hint" id="adjKindHint"></div></div>' +
    '<div class="field hidden" id="adjHandoverField">' +
    '<label for="adjHandover">تسليم النقد المعكوس</label>' +
    '<select id="adjHandover">' +
    handovers.map((h) => '<option value="' + esc(h.id) + '" data-driver="' +
      esc(h.driverId) + '">' + esc(driverName(h.driverId)) + " — " +
      money(h.amountMinor) + " — " + esc(dateOnly(h.at)) +
      "</option>").join("") + "</select></div>" +
    '<div class="field"><label for="adjAmount">المبلغ (ريال) *</label>' +
    '<input id="adjAmount" type="number" step="0.01" placeholder="0.00"></div>' +
    '<div class="field"><label for="adjReason">السبب *</label>' +
    '<input id="adjReason" maxlength="300" placeholder="مثال: عدّ النقد أظهر نقصًا عند التسليم"></div>' +
    '<div class="field"><label for="adjNote">ملاحظة</label>' +
    '<input id="adjNote" maxlength="300"></div>' +
    '<div class="modal-actions">' +
    '<button class="btn lg" type="submit" id="adjSubmit">تسجيل القيد</button>' +
    '<button class="btn secondary lg" type="button" id="adjCancel">إلغاء</button>' +
    "</div></form>");
  const HINTS = {
    discrepancy_shortage: "نقد ناقص عند التسليم: ينقص المستحق على المندوب بالمبلغ.",
    discrepancy_overage: "نقد زائد بيد المندوب: يزيد المستحق عليه حتى يسلّمه.",
    reversal: "يعكس تسليم نقد سُجل خطأً، كليًا أو جزئيًا، فيعود المبلغ مستحقًا على المندوب.",
    correction: "تصحيح خطأ تسجيل: مبلغ موجب يزيد المستحق، وسالب ينقصه.",
  };
  const syncKind = () => {
    const kind = $("adjKind").value;
    $("adjKindHint").textContent = HINTS[kind] || "";
    $("adjHandoverField").classList.toggle("hidden", kind !== "reversal");
    if (kind === "reversal") {
      const opt = $("adjHandover").selectedOptions[0];
      if (opt) $("adjDriver").value = opt.getAttribute("data-driver");
    }
  };
  $("adjKind").onchange = syncKind;
  $("adjHandover").onchange = syncKind;
  syncKind();
  wrap.querySelector("#adjCancel").onclick = closeModal;
  wrap.querySelector("#adjForm").onsubmit = async (e) => {
    e.preventDefault();
    const kind = $("adjKind").value;
    const amountMinor = riyalsToMinor($("adjAmount").value);
    if (!amountMinor) return fieldError("adjAmount", "أدخل مبلغًا غير صفري.");
    if (kind !== "correction" && amountMinor < 0) {
      return fieldError("adjAmount",
        "المبلغ موجب لهذا النوع؛ الاتجاه يحدده نوع القيد.");
    }
    if (!$("adjReason").value.trim()) {
      return fieldError("adjReason", "سبب القيد مطلوب.");
    }
    if (kind === "reversal" && !$("adjHandover").value) {
      return fieldError("adjHandover", "اختر تسليم النقد المراد عكسه.");
    }
    await busy($("adjSubmit"), async () => {
      try {
        await api("POST",
          mp("/drivers/" + encodeURIComponent($("adjDriver").value) +
            "/cash-adjustments"),
          { kind, amountMinor, reason: $("adjReason").value.trim(),
            note: $("adjNote").value.trim() || null,
            handoverId: kind === "reversal" ? $("adjHandover").value : null });
        closeModal();
        toast("سُجّل قيد التسوية.");
        await reload();
      } catch (err) { toast(err.message, false); }
    });
  };
}
async function resolveHandoverDispute(handover) {
  if (!handover) return;
  const note = await promptDialog({
    title: "حلّ نزاع تسليم " + money(handover.amountMinor),
    label: "ملاحظة الحل (تظهر في السجل)",
    placeholder: "مثال: راجعنا العدّ مع المندوب واتفقنا على المبلغ",
    confirmText: "حلّ النزاع", multiline: true,
  });
  if (!note) return;
  try {
    await api("POST",
      mp("/handovers/" + encodeURIComponent(handover.id) + "/resolve-dispute"),
      { resolutionNote: note });
    toast("حُلّ النزاع وسُجلت ملاحظته.");
    await reload();
  } catch (err) { toast(err.message, false); }
}
function openHandoverReverse(handover) {
  if (!handover) return;
  const wrap = openModal(
    "<h2>عكس تسليم نقد</h2>" +
    '<p class="muted u46">تسليم ' + esc(driverName(handover.driverId)) +
    " بمبلغ <b>" + money(handover.amountMinor) + "</b> بتاريخ " +
    esc(dateOnly(handover.at)) +
    ". العكس قيد جديد يعيد المبلغ مستحقًا على المندوب، ولا يمحو التسليم الأصلي.</p>" +
    '<form id="revForm" novalidate>' +
    '<div class="field"><label for="revAmount">مبلغ العكس (ريال) *</label>' +
    '<input id="revAmount" type="number" min="0" step="0.01" value="' +
    minorToRiyals(handover.amountMinor) + '"></div>' +
    '<div class="field"><label for="revReason">السبب *</label>' +
    '<input id="revReason" maxlength="300" placeholder="مثال: سُجل التسليم مرتين"></div>' +
    '<div class="modal-actions">' +
    '<button class="btn danger lg" type="submit" id="revSubmit">عكس المبلغ</button>' +
    '<button class="btn secondary lg" type="button" id="revCancel">إلغاء</button>' +
    "</div></form>");
  wrap.querySelector("#revCancel").onclick = closeModal;
  wrap.querySelector("#revForm").onsubmit = async (e) => {
    e.preventDefault();
    const amountMinor = riyalsToMinor($("revAmount").value);
    if (!(amountMinor > 0)) {
      return fieldError("revAmount", "أدخل مبلغًا أكبر من صفر.");
    }
    if (amountMinor > handover.amountMinor) {
      return fieldError("revAmount",
        "العكس أكبر من مبلغ التسليم (" + money(handover.amountMinor) + ").");
    }
    if (!$("revReason").value.trim()) {
      return fieldError("revReason", "سبب العكس مطلوب.");
    }
    await busy($("revSubmit"), async () => {
      try {
        await api("POST",
          mp("/handovers/" + encodeURIComponent(handover.id) + "/reverse"),
          { amountMinor, reason: $("revReason").value.trim() });
        closeModal();
        toast("عُكس " + money(amountMinor) + " من التسليم.");
        await reload();
      } catch (err) { toast(err.message, false); }
    });
  };
}

/* ---------- financial periods ---------- */
async function loadPeriodsSection() {
  const el = $("periodsBody");
  if (!el) return;
  el.innerHTML = skeletonRows(3);
  try {
    const { periods } = await api("GET", mp("/financial-periods"));
    const sorted = [...periods].sort((a, b) =>
      String(b.periodStart).localeCompare(String(a.periodStart)));
    el.innerHTML =
      '<div class="card card-pad">' +
      '<form id="periodCloseForm" novalidate><div class="form-grid">' +
      '<div class="field"><label for="perStart">إغلاق من تاريخ</label>' +
      '<input type="date" id="perStart" value="' + monthStartStr() + '"></div>' +
      '<div class="field"><label for="perEnd">إلى تاريخ (شامل)</label>' +
      '<input type="date" id="perEnd" value="' + dateStr(new Date()) + '"></div>' +
      '<div class="field"><label for="perNote">ملاحظة</label>' +
      '<input id="perNote" maxlength="300" placeholder="مثال: إغلاق شهر"></div>' +
      "</div>" +
      '<p class="muted u43">بعد الإغلاق تُرفض أي حركة نقد مؤرخة داخل ' +
      "الفترة؛ التصحيح يكون بقيد في فترة مفتوحة أو بإعادة فتح الفترة بسبب.</p>" +
      '<button class="btn" type="submit" id="perCloseBtn">إغلاق الفترة</button>' +
      "</form></div>" +
      '<div class="card u6"><div class="table-wrap">' +
      (sorted.length
        ? "<table><thead><tr><th>الفترة</th><th>الحالة</th><th>أُغلقت</th>" +
          "<th>ملاحظة</th><th></th></tr></thead><tbody>" +
          sorted.map((p, i) =>
            "<tr><td>" + esc(dateOnly(p.periodStart)) + " — " +
            esc(dateOnly(new Date(Date.parse(p.periodEnd) - 1).toISOString())) +
            "</td><td>" +
            (p.status === "closed"
              ? '<span class="chip neutral">مغلقة</span>'
              : '<span class="chip progress">أُعيد فتحها</span>') +
            (p.reopenReason
              ? '<div class="cell-sub">سبب الفتح: ' + esc(p.reopenReason) +
                "</div>" : "") +
            "</td><td>" + esc(when(p.closedAt)) + "</td>" +
            "<td>" + esc(p.note || "—") + "</td>" +
            "<td>" + (p.status === "closed"
              ? '<button class="btn ghost sm" data-reopen-period="' + i +
                '">إعادة فتح</button>' : "") + "</td></tr>").join("") +
          "</tbody></table>"
        : emptyState({ icon: "clock", title: "لا فترات مغلقة",
            body: "أغلق فترة بعد مراجعة نقدها لتجميد حركاتها." })) +
      "</div></div>";
    el.querySelectorAll("[data-reopen-period]").forEach((b) => {
      b.onclick = () =>
        reopenPeriod(sorted[Number(b.getAttribute("data-reopen-period"))]);
    });
    $("periodCloseForm").onsubmit = async (e) => {
      e.preventDefault();
      const start = $("perStart").value;
      const end = $("perEnd").value;
      if (!start) return fieldError("perStart", "اختر بداية الفترة.");
      if (!end || end < start) {
        return fieldError("perEnd", "نهاية الفترة قبل بدايتها.");
      }
      if (!await confirmDialog({
        title: "إغلاق الفترة؟",
        body: "من " + start + " إلى " + end +
          " شاملًا. لن تُقبل حركات نقد مؤرخة داخلها بعد الإغلاق.",
        confirmText: "إغلاق الفترة", danger: true,
      })) return;
      await busy($("perCloseBtn"), async () => {
        try {
          const range = rangeIso(start, end);
          await api("POST", mp("/financial-periods/close"), {
            periodStart: range.from, periodEnd: range.to,
            note: $("perNote").value.trim() || null,
          });
          toast("أُغلقت الفترة المالية.");
          loadPeriodsSection();
        } catch (err) { toast(err.message, false); }
      });
    };
  } catch (err) { sectionError(el, err, loadPeriodsSection); }
}
async function reopenPeriod(period) {
  const reason = await promptDialog({
    title: "إعادة فتح الفترة",
    label: "سبب إعادة الفتح (يُسجل في التدقيق)",
    placeholder: "مثال: قيد نقد سقط سهوًا من إغلاق الشهر",
    confirmText: "إعادة الفتح", multiline: true,
  });
  if (!reason) return;
  try {
    await api("POST",
      mp("/financial-periods/" + encodeURIComponent(period.id) + "/reopen"),
      { reason });
    toast("أُعيد فتح الفترة.");
    loadPeriodsSection();
  } catch (err) { toast(err.message, false); }
}

/* ---------- driver pay statement (merchant) ---------- */
function statementHtml(st) {
  const stat = (label, value) =>
    '<div class="kpi"><span class="k-label">' + esc(label) + "</span>" +
    '<span class="k-value u50">' + esc(value) + "</span></div>";
  return '<div class="stat-grid">' +
    stat("إجمالي الأجر", money(st.totalPayMinor)) +
    stat("أجر التسليمات (" + num(st.deliveries) + ")",
      money(st.deliveryPayMinor)) +
    stat("عمولة التحصيل", money(st.commissionMinor)) +
    stat("محاولات متعذرة (" + num(st.failedAttempts) + ")",
      money(st.failedAttemptPayMinor)) +
    stat("مرتجعات (" + num(st.returns) + ")", money(st.returnPayMinor)) +
    stat("نقد حصّله", money(st.codCollectedMinor)) +
    "</div>" +
    (st.lines.length
      ? "<table><thead><tr><th>النوع</th><th>الأجر</th><th>منه عمولة</th>" +
        "<th>الوقت</th></tr></thead><tbody>" +
        st.lines.map((l) =>
          "<tr><td>" + esc(EARN_KIND_AR[l.kind] || l.kind) + "</td>" +
          '<td class="money">' + money(l.amountMinor) + "</td>" +
          '<td class="num">' + money(l.commissionMinor) + "</td>" +
          "<td>" + esc(when(l.at)) + "</td></tr>").join("") +
        "</tbody></table>"
      : emptyState({ icon: "cash", title: "لا أجور في هذه الفترة",
          body: "تُسجل الأجور عند التسليم أو التعذر أو الإرجاع " +
            "إذا كانت سياسة التسعير مفعّلة." }));
}
function wirePayStatement() {
  $("payFrom").value = monthStartStr();
  $("payTo").value = dateStr(new Date());
  const load = async () => {
    const out = $("payOut");
    if (!$("payDriver").value) {
      out.innerHTML = emptyState({ icon: "truck", title: "لا مناديب بعد",
          body: "أضف مندوبًا ليظهر كشف أجوره هنا." });
      return;
    }
    if (!$("payFrom").value || !$("payTo").value ||
        $("payTo").value < $("payFrom").value) {
      out.innerHTML = errorState("اختر فترة صحيحة: النهاية بعد البداية.");
      wireRetry(out, load);
      return;
    }
    out.innerHTML = skeletonRows(3);
    try {
      const range = rangeIso($("payFrom").value, $("payTo").value);
      const { statement } = await api("GET",
        mp("/drivers/" + encodeURIComponent($("payDriver").value) +
          "/pay-statement") +
        "?from=" + encodeURIComponent(range.from) +
        "&to=" + encodeURIComponent(range.to));
      out.innerHTML = statementHtml(statement);
    } catch (err) { sectionError(out, err, load); }
  };
  $("payBtn").onclick = load;
  $("payDriver").onchange = load;
  load();
}

/* ---------- zones ---------- */
async function loadZonesSection() {
  const el = $("zonesBody");
  if (!el) return;
  el.innerHTML = skeletonRows(3);
  try {
    const { zones } = await api("GET", mp("/zones"));
    el.innerHTML = zones.length
      ? "<table><thead><tr><th>المنطقة</th><th>الوصف</th><th>الحالة</th>" +
        "<th></th></tr></thead><tbody>" +
        zones.map((z, i) =>
          "<tr><td><span class='cell-main'>" + esc(z.name) + "</span></td>" +
          "<td>" + esc(z.description || "—") + "</td>" +
          "<td>" + (z.active
            ? '<span class="chip done">مفعّلة</span>'
            : '<span class="chip neutral">معطّلة</span>') + "</td>" +
          '<td><span class="row-actions">' +
          '<button class="btn secondary sm" data-zone-edit="' + i +
          '">تعديل</button>' +
          '<button class="btn ghost sm" data-zone-delete="' + i +
          '">حذف</button></span></td></tr>').join("") +
        "</tbody></table>"
      : emptyState({ icon: "nav", title: "لا مناطق بعد",
          body: "المناطق تربط الطلبات والمناديب بأحياء أو مدن، " +
            "ويمكن تسعير كل منطقة على حدة في سياسة التسعير." });
    el.querySelectorAll("[data-zone-edit]").forEach((b) => {
      b.onclick = () =>
        openZoneDialog(zones[Number(b.getAttribute("data-zone-edit"))]);
    });
    el.querySelectorAll("[data-zone-delete]").forEach((b) => {
      b.onclick = () =>
        deleteZone(zones[Number(b.getAttribute("data-zone-delete"))]);
    });
  } catch (err) { sectionError(el, err, loadZonesSection); }
}
function openZoneDialog(zone) {
  const wrap = openModal(
    "<h2>" + (zone ? "تعديل منطقة" : "منطقة جديدة") + "</h2>" +
    '<form id="zoneForm" novalidate>' +
    '<div class="field"><label for="zoneName">اسم المنطقة *</label>' +
    '<input id="zoneName" maxlength="80" value="' +
    esc(zone ? zone.name : "") + '" placeholder="مثال: شمال الرياض"></div>' +
    '<div class="field"><label for="zoneDesc">الوصف</label>' +
    '<input id="zoneDesc" maxlength="300" value="' +
    esc(zone ? zone.description || "" : "") + '"></div>' +
    (zone
      ? '<div class="toggle-row"><div><div class="t-title">منطقة مفعّلة</div>' +
        '<div class="t-sub">تعطيلها يوقف استخدامها دون حذف سجلها.</div></div>' +
        '<span class="switch"><input type="checkbox" id="zoneActive"' +
        (zone.active ? " checked" : "") +
        ' aria-label="تفعيل المنطقة"><span class="track"></span></span></div>'
      : "") +
    '<div class="modal-actions">' +
    '<button class="btn lg" type="submit" id="zoneSubmit">' +
    (zone ? "حفظ التعديل" : "إنشاء المنطقة") + "</button>" +
    '<button class="btn secondary lg" type="button" id="zoneCancel">إلغاء</button>' +
    "</div></form>");
  wrap.querySelector("#zoneCancel").onclick = closeModal;
  wrap.querySelector("#zoneForm").onsubmit = async (e) => {
    e.preventDefault();
    if (!$("zoneName").value.trim()) {
      return fieldError("zoneName", "أدخل اسم المنطقة.");
    }
    await busy($("zoneSubmit"), async () => {
      try {
        const body = { name: $("zoneName").value.trim(),
          description: $("zoneDesc").value.trim() || null };
        if (zone) {
          body.active = $("zoneActive").checked;
          await api("POST", mp("/zones/" + encodeURIComponent(zone.id)), body);
          toast("حُفظت المنطقة.");
        } else {
          await api("POST", mp("/zones"), body);
          toast("أُنشئت المنطقة.");
        }
        closeModal();
        loadZonesSection();
        loadPricingSection();
      } catch (err) { toast(err.message, false); }
    });
  };
}
async function deleteZone(zone) {
  if (!await confirmDialog({
    title: "حذف منطقة «" + zone.name + "»؟",
    body: "الحذف نهائي، ويُرفض إن كانت مرتبطة بطلبات أو مناديب — " +
      "عطّلها بدلًا من حذفها في تلك الحالة.",
    confirmText: "حذف المنطقة", danger: true,
  })) return;
  try {
    await api("DELETE", mp("/zones/" + encodeURIComponent(zone.id)));
    toast("حُذفت المنطقة.");
    loadZonesSection();
    loadPricingSection();
  } catch (err) { toast(err.message, false); }
}

/* ---------- pricing policy ---------- */
async function loadPricingSection() {
  const el = $("pricingBody");
  if (!el) return;
  el.innerHTML = skeletonRows(4);
  try {
    const [{ policy }, { zones }] = await Promise.all([
      api("GET", mp("/pricing-policy")),
      api("GET", mp("/zones")),
    ]);
    const fee = policy.deliveryFee;
    const pay = policy.driverPay;
    const amountField = (id, label, minor, hint) =>
      '<div class="field"><label for="' + id + '">' + esc(label) +
      ' (ريال)</label><input id="' + id +
      '" type="number" min="0" step="0.01" value="' +
      (minor == null ? "" : minorToRiyals(minor)) + '">' +
      (hint ? '<div class="hint">' + esc(hint) + "</div>" : "") + "</div>";
    const overrideRows = (kind, overrides) => zones.length
      ? '<div class="form-grid">' + zones.map((z) =>
          '<div class="field"><label for="ov-' + kind + "-" + esc(z.id) +
          '">' + esc(z.name) + (z.active ? "" : " (معطّلة)") +
          '</label><input id="ov-' + kind + "-" + esc(z.id) +
          '" data-override="' + kind + '" data-zone="' + esc(z.id) +
          '" type="number" min="0" step="0.01" placeholder="كالأساسي" value="' +
          (overrides[z.id] == null ? "" : minorToRiyals(overrides[z.id])) +
          '"></div>').join("") + "</div>"
      : '<p class="muted">لا مناطق بعد؛ أنشئ منطقة أعلاه لتسعيرها على حدة.</p>';
    el.innerHTML =
      '<form id="pricingForm" novalidate><div class="card card-pad">' +
      '<div class="toggle-row"><div><div class="t-title">تفعيل التسعير</div>' +
      '<div class="t-sub">عند التفعيل تُحسب رسوم التوصيل على الطلبات ' +
      "الجديدة وتُسجل أجور المناديب عند كل نتيجة. الطلبات والأجور " +
      "السابقة لا تتغير بتعديل السياسة.</div></div>" +
      '<span class="switch"><input type="checkbox" id="prEnabled"' +
      (policy.enabled ? " checked" : "") +
      ' aria-label="تفعيل التسعير"><span class="track"></span></span></div>' +
      '<p class="muted u43">إصدار السياسة الحالي: ' + num(policy.version) +
      (policy.updatedAt ? " · آخر تحديث " + esc(when(policy.updatedAt)) : "") +
      "</p><hr>" +
      "<h3 class='u41'>رسوم التوصيل على العميل</h3>" +
      '<div class="form-grid">' +
      amountField("prBaseFee", "الرسوم الأساسية", fee.baseFeeMinor) +
      amountField("prPerKg", "لكل كيلوغرام يبدأ", fee.perStartedKgMinor) +
      amountField("prFreeAbove", "توصيل مجاني عند تحصيل لا يقل عن",
        fee.freeAboveCodMinor, "اتركه فارغًا لإلغاء قاعدة المجاني.") +
      '<div class="field"><label for="prCurrency">العملة (رمز ISO)</label>' +
      '<input id="prCurrency" dir="ltr" maxlength="3" value="' +
      esc(policy.currency || "SAR") + '"></div></div>' +
      "<h3 class='u41'>رسوم خاصة بمنطقة (بدل الأساسية)</h3>" +
      overrideRows("fee", fee.zoneFeeOverrides || {}) +
      "<hr><h3 class='u41'>أجور المناديب</h3>" +
      '<div class="form-grid">' +
      amountField("prPerDelivery", "أجر كل تسليم", pay.perDeliveryMinor) +
      '<div class="field"><label for="prCommission">عمولة التحصيل (٪)</label>' +
      '<input id="prCommission" type="number" min="0" max="100" step="0.01" value="' +
      (Number(pay.codCommissionBps || 0) / 100) + '">' +
      '<div class="hint">نسبة من النقد المحصّل عند التسليم.</div></div>' +
      amountField("prFailed", "أجر المحاولة المتعذرة", pay.failedAttemptMinor) +
      amountField("prReturn", "أجر الإرجاع للمتجر", pay.returnMinor) +
      "</div>" +
      "<h3 class='u41'>أجر تسليم خاص بمنطقة (بدل الأساسي)</h3>" +
      overrideRows("pay", pay.zonePayOverrides || {}) +
      '<div class="modal-actions">' +
      '<button class="btn lg" type="submit" id="prSubmit">حفظ سياسة التسعير</button>' +
      "</div></div></form>";
    $("pricingForm").onsubmit = async (e) => {
      e.preventDefault();
      const readAmount = (id, label) => {
        const v = riyalsToMinor($(id).value);
        if ($(id).value.trim() === "" || !(v >= 0)) {
          fieldError(id, "أدخل " + label + " مبلغًا غير سالب.");
          return null;
        }
        return v;
      };
      const baseFeeMinor = readAmount("prBaseFee", "الرسوم الأساسية");
      const perStartedKgMinor = readAmount("prPerKg", "رسوم الكيلوغرام");
      const perDeliveryMinor = readAmount("prPerDelivery", "أجر التسليم");
      const failedAttemptMinor = readAmount("prFailed", "أجر المحاولة");
      const returnMinor = readAmount("prReturn", "أجر الإرجاع");
      if ([baseFeeMinor, perStartedKgMinor, perDeliveryMinor,
           failedAttemptMinor, returnMinor].includes(null)) return;
      const freeRaw = $("prFreeAbove").value.trim();
      const freeAboveCodMinor = freeRaw === "" ? null : riyalsToMinor(freeRaw);
      if (freeAboveCodMinor !== null && !(freeAboveCodMinor >= 0)) {
        return fieldError("prFreeAbove", "أدخل مبلغًا غير سالب أو اتركه فارغًا.");
      }
      const commissionPct = parseFloat($("prCommission").value || "0");
      if (!(commissionPct >= 0 && commissionPct <= 100)) {
        return fieldError("prCommission", "العمولة بين ٠٪ و١٠٠٪.");
      }
      const currency = $("prCurrency").value.trim().toUpperCase();
      if (!/^[A-Z]{3}$/.test(currency)) {
        return fieldError("prCurrency", "رمز عملة من ثلاثة أحرف، مثل SAR.");
      }
      const collectOverrides = (kind) => {
        const out = {};
        let invalid = false;
        el.querySelectorAll('[data-override="' + kind + '"]').forEach((input) => {
          if (input.value.trim() === "") return;
          const v = riyalsToMinor(input.value);
          if (!(v >= 0)) { invalid = true; return; }
          out[input.getAttribute("data-zone")] = v;
        });
        return invalid ? null : out;
      };
      const zoneFeeOverrides = collectOverrides("fee");
      const zonePayOverrides = collectOverrides("pay");
      if (!zoneFeeOverrides || !zonePayOverrides) {
        toast("مبالغ المناطق يجب ألا تكون سالبة.", false);
        return;
      }
      const enabled = $("prEnabled").checked;
      if (!await confirmDialog({
        title: "حفظ سياسة التسعير؟",
        body: enabled
          ? "ستسري على الطلبات الجديدة ونتائج التسليم القادمة فقط."
          : "التسعير معطّل: لن تُحسب رسوم توصيل ولا أجور مناديب جديدة.",
        confirmText: "حفظ السياسة",
      })) return;
      await busy($("prSubmit"), async () => {
        try {
          await api("POST", mp("/pricing-policy"), {
            enabled, currency,
            deliveryFee: { baseFeeMinor, perStartedKgMinor,
              freeAboveCodMinor, zoneFeeOverrides },
            driverPay: { perDeliveryMinor, failedAttemptMinor, returnMinor,
              codCommissionBps: Math.round(commissionPct * 100),
              zonePayOverrides },
          });
          toast("حُفظت سياسة التسعير.");
          loadPricingSection();
        } catch (err) { toast(err.message, false); }
      });
    };
  } catch (err) { sectionError(el, err, loadPricingSection); }
}

/* ---------- audit chain verification ---------- */
function renderAuditSection() {
  const el = $("auditBody");
  if (!el) return;
  el.innerHTML =
    '<div class="card card-pad">' +
    '<p class="muted u43">كل حركة مهمة تُسجل في سجل تدقيق مترابط ' +
    "ببصمات متسلسلة؛ التحقق يعيد حساب السلسلة ويكشف أي عبث أو نقص.</p>" +
    '<button class="btn secondary" id="auditVerifyBtn">' + icon("shield") +
    "التحقق من سلامة السجل</button>" +
    '<div id="auditOut" class="u6"></div></div>';
  const run = async () => {
    const out = $("auditOut");
    out.innerHTML = skeletonRows(2);
    try {
      const { verification: v } = await api("GET", mp("/audit/verify"));
      out.innerHTML =
        (v.valid
          ? '<div class="banner info">' + icon("check") +
            "<div><b>السجل سليم.</b> السلسلة متصلة دون كسر.</div></div>"
          : '<div class="banner err">' + icon("alert") +
            "<div><b>السجل مكسور.</b> أول قيد لا يتحقق: <code>" +
            esc(v.brokenEntryId || "—") +
            "</code> — تواصل مع مشرف المنصة فورًا.</div></div>") +
        '<dl class="kv u6">' +
        "<dt>إجمالي القيود</dt><dd>" + num(v.totalEntries) + "</dd>" +
        "<dt>قيود موقعة بالبصمة</dt><dd>" + num(v.hashedEntries) + "</dd>" +
        "<dt>قيود قديمة قبل البصمات</dt><dd>" + num(v.legacyEntries) + "</dd>" +
        (v.headHash
          ? "<dt>بصمة آخر قيد</dt><dd><code>" +
            esc(String(v.headHash).slice(0, 16)) + "…</code></dd>" : "") +
        "</dl>";
    } catch (err) { sectionError(out, err, run); }
  };
  $("auditVerifyBtn").onclick = (e) => busy(e.currentTarget, run);
}

/* ---------- MFA (account) ---------- */
async function loadMfaSection() {
  const el = $("mfaSection");
  if (!el) return;
  const eligible = isManager() || (me && me.role === "platform_admin");
  if (!eligible) {
    el.innerHTML =
      '<div class="card card-pad u58"><h3 class="u41">التحقق بخطوتين</h3>' +
      '<p class="muted">متاح لمدير المتجر ومشرف المنصة؛ حسابك الحالي ' +
      "لا يمكنه تفعيله.</p></div>";
    return;
  }
  el.innerHTML = skeletonRows(2);
  try {
    const { mfa } = await api("GET", "/auth/mfa");
    el.innerHTML =
      '<div class="card card-pad u58"><h3 class="u41">التحقق بخطوتين</h3>' +
      (mfa.enabled
        ? '<p><span class="chip done">مفعّل</span></p>' +
          '<p class="muted u43">عند كل دخول سيُطلب رمز من تطبيق المصادقة. ' +
          "رموز الاسترداد المتبقية: " + num(mfa.recoveryCodesRemaining) + ".</p>" +
          '<form id="mfaDisableForm" novalidate>' +
          '<div class="field"><label for="mfaDisPassword">كلمة المرور</label>' +
          '<input id="mfaDisPassword" type="password" dir="ltr" autocomplete="current-password"></div>' +
          '<div class="field"><label for="mfaDisCode">رمز المصادقة أو رمز استرداد</label>' +
          '<input id="mfaDisCode" dir="ltr" inputmode="numeric" autocomplete="one-time-code"></div>' +
          '<button class="btn danger-ghost" type="submit" id="mfaDisableBtn">' +
          "تعطيل التحقق بخطوتين</button></form>"
        : '<p><span class="chip neutral">غير مفعّل</span></p>' +
          '<p class="muted u43">طبقة حماية إضافية لحسابك: رمز مؤقت من ' +
          "تطبيق مصادقة (مثل Google Authenticator) عند كل دخول، " +
          "مع رموز استرداد لمرة واحدة.</p>" +
          (mfa.pending
            ? '<p class="muted u43">بدأت إعدادًا ولم تؤكده؛ البدء من جديد ' +
              "يستبدل السر السابق.</p>" : "") +
          '<button class="btn" id="mfaEnrollBtn">' + icon("shield") +
          "تفعيل التحقق بخطوتين</button>") +
      "</div>";
    const enrollBtn = $("mfaEnrollBtn");
    if (enrollBtn) enrollBtn.onclick = () =>
      busy(enrollBtn, startMfaEnrollment);
    const disableForm = $("mfaDisableForm");
    if (disableForm) disableForm.onsubmit = async (e) => {
      e.preventDefault();
      if (!$("mfaDisCode").value.trim()) {
        return fieldError("mfaDisCode", "أدخل رمز المصادقة أو رمز استرداد.");
      }
      if (!await confirmDialog({
        title: "تعطيل التحقق بخطوتين؟",
        body: "سيعود الدخول بكلمة المرور أو مفتاح الوصول فقط.",
        confirmText: "تعطيل", danger: true,
      })) return;
      await busy($("mfaDisableBtn"), async () => {
        try {
          await api("POST", "/auth/mfa/disable", {
            password: $("mfaDisPassword").value,
            code: $("mfaDisCode").value.trim(),
          });
          toast("عُطّل التحقق بخطوتين.");
          loadMfaSection();
        } catch (err) { toast(err.message, false); }
      });
    };
  } catch (err) { sectionError(el, err, loadMfaSection); }
}
async function startMfaEnrollment() {
  let enrollment;
  try {
    enrollment = await api("POST", "/auth/mfa/enroll", {});
  } catch (err) {
    toast(err.message, false);
    return;
  }
  const wrap = openModal(
    "<h2>إعداد التحقق بخطوتين</h2>" +
    '<p class="muted u46">١ · أضف هذا السر إلى تطبيق المصادقة ' +
    "(أو افتح رابط الإعداد على جوالك).<br>" +
    "٢ · أدخل الرمز الذي يعرضه التطبيق لتأكيد التفعيل.</p>" +
    '<div class="secret-box" dir="ltr">' + esc(enrollment.secret) + "</div>" +
    '<p class="u6"><a href="' + esc(enrollment.otpauthUrl) +
    '">فتح رابط الإعداد في تطبيق المصادقة</a></p>' +
    '<form id="mfaConfirmForm" novalidate>' +
    '<div class="field"><label for="mfaCode">رمز التأكيد</label>' +
    '<input class="code-input" id="mfaCode" dir="ltr" inputmode="numeric" ' +
    'maxlength="10" placeholder="123456" autocomplete="one-time-code"></div>' +
    '<div class="modal-actions">' +
    '<button class="btn lg" type="submit" id="mfaConfirmBtn">تأكيد التفعيل</button>' +
    '<button class="btn secondary lg" type="button" id="mfaCancelBtn">إلغاء</button>' +
    "</div></form>");
  wrap.querySelector("#mfaCancelBtn").onclick = () => {
    closeModal();
    loadMfaSection();
  };
  wrap.querySelector("#mfaConfirmForm").onsubmit = async (e) => {
    e.preventDefault();
    if (!$("mfaCode").value.trim()) {
      return fieldError("mfaCode", "أدخل الرمز من تطبيق المصادقة.");
    }
    await busy($("mfaConfirmBtn"), async () => {
      try {
        const data = await api("POST", "/auth/mfa/confirm",
          { code: $("mfaCode").value.trim() });
        closeModal();
        secretDialog({
          title: "فُعّل التحقق بخطوتين — رموز الاسترداد",
          body: "احفظ هذه الرموز الآن في مكان آمن؛ كل رمز يعمل مرة " +
            "واحدة إن فقدت تطبيق المصادقة، ولن تظهر مجددًا. " +
            "جلساتك الأخرى أُلغيت.",
          secret: (data.recoveryCodes || []).join("\n"),
        });
        loadMfaSection();
      } catch (err) { toast(err.message, false); }
    });
  };
}

/* ================= printable sheets (Wave 6) =================
   Labels and the driver route sheet preview in a wide modal and
   print through #printRoot + @media print in style.css, so only
   the sheet reaches paper (no nav, no buttons). */
function printSheetHtml(title, sheetHtml) {
  const wrap = openModal(
    "<h2>" + esc(title) + "</h2>" +
    '<p class="muted u45">معاينة قبل الطباعة. زر الطباعة يطبع الورقة ' +
    "وحدها دون واجهة المنصة.</p>" +
    '<div class="print-preview">' + sheetHtml + "</div>" +
    '<div class="modal-actions">' +
    '<button class="btn lg" id="printSheetBtn">' + icon("printer") +
    "طباعة</button>" +
    '<button class="btn secondary lg" id="printSheetClose">إغلاق</button></div>',
    { wide: true });
  wrap.querySelector("#printSheetClose").onclick = closeModal;
  wrap.querySelector("#printSheetBtn").onclick = () => {
    let host = document.getElementById("printRoot");
    if (!host) {
      host = document.createElement("div");
      host.id = "printRoot";
      document.body.appendChild(host);
    }
    host.innerHTML = sheetHtml;
    const cleanup = () => { host.innerHTML = ""; };
    window.addEventListener("afterprint", cleanup, { once: true });
    window.print();
  };
}
const MAX_LABELS_PER_SHEET = 100;
/* Batch labels: one GET /orders/:id/label per selected order (the
   label endpoint is manager/staff). Orders the API refuses (e.g.
   legacy orders without an order number) are listed, not hidden,
   and the rest still print. */
async function openLabelsSheet(orderIds) {
  const ids = [...new Set(orderIds)];
  if (!ids.length) return toast("حدّد طلبًا واحدًا على الأقل.", false);
  if (ids.length > MAX_LABELS_PER_SHEET) {
    return toast("حدّد " + num(MAX_LABELS_PER_SHEET) +
      " طلبًا كحد أقصى في ورقة الملصقات الواحدة.", false);
  }
  const wrap = openModal(
    "<h2>ملصقات الشحنات</h2>" + skeletonRows(4), { wide: true });
  const labels = [];
  const failed = [];
  for (const orderId of ids) {
    try {
      const { label } = await api("GET",
        mp("/orders/" + encodeURIComponent(orderId) + "/label"));
      labels.push(label);
    } catch (err) {
      const order = orders.find((o) => o.id === orderId);
      failed.push({ order, message: err.message });
    }
  }
  if (!document.body.contains(wrap)) return; // closed while loading
  if (!labels.length) {
    closeModal();
    return toast("تعذّرت طباعة الملصقات: " +
      (failed[0] ? failed[0].message : "لا طلبات محددة."), false);
  }
  const labelHtml = (label) => {
    const order = orders.find((o) => o.id === label.orderId);
    return '<div class="ship-label">' +
      '<div class="label-top"><div>' +
      '<div class="label-order">طلب #' + num(label.orderNumber) + "</div>" +
      '<div class="label-sub">' +
      esc(me.merchantName || "منصة التوصيل") +
      (label.branchName ? " · فرع " + esc(label.branchName) : "") +
      "</div></div>" +
      '<div class="label-cod">' +
      (label.codAmountMinor > 0
        ? "تحصيل<br>" + money(label.codAmountMinor)
        : "مدفوع مسبقًا") + "</div></div>" +
      '<div class="label-name">' + esc(label.customerName) + "</div>" +
      (order
        ? '<div class="label-sub ltr">' + esc(order.customerPhone) + "</div>"
        : "") +
      '<div class="label-addr">' + esc(label.dropoffAddress) + "</div>" +
      (order
        ? '<div class="label-sub">' + esc(order.items.map((i) =>
            i.description + " ×" + num(i.quantity)).join("، ")) +
          (order.driverId
            ? " · المندوب: " + esc(driverName(order.driverId)) : "") +
          "</div>"
        : "") +
      /* barcodeSvg is generated server-side from the order number
         alone (Code 128); no user text reaches it unescaped. */
      '<div class="label-barcode">' + label.barcodeSvg + "</div></div>";
  };
  const sheetHtml = '<div class="print-sheet">' +
    "<h2>ملصقات الشحنات — " + esc(me.merchantName || "") + "</h2>" +
    '<div class="sheet-meta"><span>' + num(labels.length) +
    " ملصقًا</span><span>طُبعت " + esc(when(new Date().toISOString())) +
    "</span></div>" +
    '<div class="label-grid">' + labels.map(labelHtml).join("") + "</div>" +
    (failed.length
      ? '<p class="sheet-note">لم تُطبع ملصقات ' + num(failed.length) +
        " طلبًا: " + failed.map((f) =>
          esc(f.order ? f.order.customerName : "طلب") +
          " (" + esc(f.message) + ")").join("؛ ") + "</p>"
      : "") +
    "</div>";
  closeModal();
  printSheetHtml("ملصقات الشحنات (" + num(labels.length) + ")", sheetHtml);
}
/* Driver route sheet: sequenced stops from the route-suggestion
   API (manager only, suggestion only — nothing is assigned or
   reordered in the system). Orders without coordinates cannot be
   sequenced; they print after the sequenced stops so the driver
   still carries the full list. */
async function openRouteSheet(driverId) {
  const driver = drivers.find((d) => d.id === driverId);
  if (!driver) return;
  const wrap = openModal(
    "<h2>ورقة مسار " + esc(driver.name) + "</h2>" + skeletonRows(4),
    { wide: true });
  let suggestion;
  try {
    suggestion = (await api("POST", mp("/operations/route-suggestion"),
      { driverId, source: "driver" })).suggestion;
  } catch (err) {
    closeModal();
    return toast(err.message, false);
  }
  if (!document.body.contains(wrap)) return;
  const orderOf = (orderId) => orders.find((o) => o.id === orderId);
  const distance = (meters) => meters == null ? "—"
    : meters < 1000 ? num(Math.round(meters)) + " م"
    : num(Math.round(meters / 100) / 10) + " كم";
  const stopRow = (seq, order, legMeters) => {
    if (!order) return "";
    return "<tr><td class='seq'>" + esc(seq) + "</td>" +
      "<td><b>" + esc(order.customerName) + "</b>" +
      '<div class="label-sub ltr">' + esc(order.customerPhone) + "</div>" +
      (order.orderNumber != null
        ? '<div class="label-sub">طلب #' + num(order.orderNumber) + "</div>"
        : "") + "</td>" +
      "<td>" + esc(order.dropoffAddress) +
      '<div class="label-sub">' + esc(order.items.map((i) =>
        i.description + " ×" + num(i.quantity)).join("، ")) + "</div></td>" +
      "<td>" + (order.codAmountMinor > 0
        ? "<b>" + money(order.codAmountMinor) + "</b>" : "مدفوع") + "</td>" +
      "<td>" + esc(distance(legMeters)) + "</td>" +
      "<td class='sign'></td></tr>";
  };
  const sequenced = suggestion.stops
    .map((stop) => ({ stop, order: orderOf(stop.orderId) }))
    .filter((row) => row.order);
  const unsequenced = (suggestion.withoutCoordinates || [])
    .map((ref) => orderOf(ref.orderId)).filter(Boolean);
  const allStops = [...sequenced.map((r) => r.order), ...unsequenced];
  if (!allStops.length) {
    closeModal();
    return toast("لا طلبات نشطة مسندة إلى " + driver.name +
      " لطباعة ورقة مسار.", false);
  }
  const totalCod = allStops.reduce((s, o) => s + (o.codAmountMinor || 0), 0);
  const sheetHtml = '<div class="print-sheet">' +
    "<h2>ورقة مسار المندوب — " + esc(driver.name) + "</h2>" +
    '<div class="sheet-meta"><span>' + esc(me.merchantName || "") +
    "</span><span>" + esc(dateOnly(new Date().toISOString())) +
    "</span><span>" + num(allStops.length) + " محطة</span>" +
    (driver.phone
      ? '<span class="ltr">' + esc(driver.phone) + "</span>" : "") +
    "</div>" +
    '<table class="route-table"><thead><tr><th>#</th><th>العميل</th>' +
    "<th>عنوان التسليم والأصناف</th><th>التحصيل</th><th>المسافة</th>" +
    "<th>توقيع/ملاحظة</th></tr></thead><tbody>" +
    sequenced.map((row) =>
      stopRow(num(row.stop.sequence), row.order, row.stop.legDistanceMeters)
    ).join("") +
    unsequenced.map((order) => stopRow("—", order, null)).join("") +
    "</tbody></table>" +
    '<div class="sheet-totals"><span>إجمالي التحصيل المتوقع: <b>' +
    money(totalCod) + "</b></span>" +
    "<span>مسافة المسار المقترح: <b>" +
    esc(distance(suggestion.totalDistanceMeters)) + "</b></span></div>" +
    (unsequenced.length
      ? '<p class="sheet-note">' + num(unsequenced.length) +
        " محطة بلا إحداثيات تسليم، فلم تدخل ترتيب المسار وطُبعت " +
        "في نهاية الورقة — رتّبها يدويًا.</p>"
      : "") +
    ((suggestion.deferredOverCapacity || []).length
      ? '<p class="sheet-note">' +
        num(suggestion.deferredOverCapacity.length) +
        " محطة خارج سعة المندوب القصوى ولم تدخل الورقة.</p>"
      : "") +
    '<p class="sheet-note">الترتيب مقترح من النظام بناءً على ' +
    "إحداثيات التسليم، ولا يغيّر إسناد الطلبات.</p>" +
    '<div class="sheet-sign"><span>توقيع المندوب: ____________</span>' +
    "<span>توقيع المتجر: ____________</span></div></div>";
  closeModal();
  printSheetHtml("ورقة مسار " + driver.name, sheetHtml);
}

/* ================= onboarding wizard (Wave 6) =================
   New-merchant setup: branch, zone, driver, pricing — every step
   optional and skippable. Progress persists server-side
   (GET/POST /merchants/:id/onboarding) so the wizard resumes on
   any device; the forms write through the existing APIs only. */
const ONBOARDING_STEPS_UI = [
  { id: "branch", label: "الفرع", icon: "building" },
  { id: "zone", label: "منطقة التوصيل", icon: "nav" },
  { id: "driver", label: "المندوب", icon: "truck" },
  { id: "pricing", label: "التسعير", icon: "cash" },
];
let onboardingState = null; // {progress, branches, zones, policy, step}
async function saveOnboarding(body) {
  onboardingProgress = (await api("POST", mp("/onboarding"), body)).onboarding;
  if (onboardingState) onboardingState.progress = onboardingProgress;
  return onboardingProgress;
}
async function renderOnboarding() {
  const root = $("viewRoot");
  root.innerHTML = skeletonRows(6);
  let progress, branches, zones, policy;
  try {
    [progress, branches, zones, policy] = await Promise.all([
      api("GET", mp("/onboarding")).then((d) => d.onboarding),
      api("GET", mp("/branches")).then((d) => d.branches),
      api("GET", mp("/zones")).then((d) => d.zones),
      api("GET", mp("/pricing-policy")).then((d) => d.policy),
    ]);
  } catch (err) {
    viewError(err, renderOnboarding);
    return;
  }
  onboardingProgress = progress;
  const resume = progress.completedAt ? "done"
    : progress.currentStep ||
      (ONBOARDING_STEPS_UI.find((s) => progress.steps[s.id] === "pending") || {})
        .id || "done";
  onboardingState = { progress, branches, zones, policy, step: resume };
  renderOnboardingStep();
}
function onboardingStepsHtml(current) {
  const progress = onboardingState.progress;
  return '<ol class="wizard-steps">' + ONBOARDING_STEPS_UI.map((s, i) => {
    const status = progress.steps[s.id];
    const cls = s.id === current ? "current"
      : status === "done" ? "done"
      : status === "skipped" ? "skipped" : "";
    const dot = status === "done" ? icon("check") : num(i + 1);
    return '<li class="wizard-step ' + cls + '"' +
      (s.id === current ? ' aria-current="step"' : "") + ">" +
      '<span class="step-dot">' + dot + "</span>" + esc(s.label) +
      (status === "skipped" ? " (تُخطّيت)" : "") + "</li>";
  }).join("") + "</ol>";
}
function renderOnboardingStep() {
  const root = $("viewRoot");
  const { progress, step } = onboardingState;
  const head = '<div class="page-head"><div><h2>تهيئة المتجر</h2>' +
    "<p>أربع خطوات اختيارية تجهّز متجرك لأول طلب. تخطَّ ما لا " +
    "تحتاجه الآن، وتقدّمك محفوظ على الخادم لتكمل متى شئت.</p></div></div>" +
    onboardingStepsHtml(step);
  if (step === "done" || progress.completedAt) {
    const doneCount = ONBOARDING_STEPS_UI
      .filter((s) => progress.steps[s.id] === "done").length;
    const skippedCount = ONBOARDING_STEPS_UI
      .filter((s) => progress.steps[s.id] === "skipped").length;
    root.innerHTML = head +
      '<div class="card card-pad">' +
      emptyState({
        icon: "check",
        title: "اكتملت التهيئة",
        body: "أنجزت " + num(doneCount) + " خطوة" +
          (skippedCount ? " وتخطّيت " + num(skippedCount) : "") +
          ". يمكنك تعديل كل شيء لاحقًا من الإعدادات والمناديب، " +
          "أو إعادة فتح المعالج من هنا.",
        actionHtml: '<button class="btn lg" id="obFirstOrder">' +
          icon("plus") + "إنشاء أول طلب</button> " +
          '<button class="btn secondary lg" id="obGoOrders">الطلبات</button> ' +
          '<button class="btn ghost lg" id="obRestart">إعادة التهيئة</button>',
      }) + "</div>";
    $("obFirstOrder").onclick = () => { go("orders"); openCreateOrder(); };
    $("obGoOrders").onclick = () => go("orders");
    $("obRestart").onclick = async (e) => {
      await busy(e.currentTarget, async () => {
        try {
          await saveOnboarding({ reset: true });
          await renderOnboarding();
        } catch (err) { toast(err.message, false); }
      });
    };
    return;
  }
  const bodies = {
    branch: onboardingBranchHtml,
    zone: onboardingZoneHtml,
    driver: onboardingDriverHtml,
    pricing: onboardingPricingHtml,
  };
  root.innerHTML = head +
    '<div class="card card-pad">' + bodies[step]() +
    '<div class="wizard-actions">' +
    '<button class="btn secondary" id="obBack"' +
    (ONBOARDING_STEPS_UI[0].id === step ? " disabled" : "") +
    ">السابق</button>" +
    '<span class="spacer"></span>' +
    '<button class="btn ghost" id="obSkip">تخطّي هذه الخطوة</button>' +
    '<button class="btn ghost" id="obLater">إكمال لاحقًا</button>' +
    "</div></div>";
  const idx = ONBOARDING_STEPS_UI.findIndex((s) => s.id === step);
  $("obBack").onclick = () => {
    onboardingState.step = ONBOARDING_STEPS_UI[Math.max(0, idx - 1)].id;
    renderOnboardingStep();
  };
  $("obSkip").onclick = async (e) => {
    await busy(e.currentTarget, async () => {
      try {
        await saveOnboarding({ steps: { [step]: "skipped" } });
        await renderOnboarding();
      } catch (err) { toast(err.message, false); }
    });
  };
  $("obLater").onclick = () => go("orders");
  const wire = {
    branch: wireOnboardingBranch,
    zone: wireOnboardingZone,
    driver: wireOnboardingDriver,
    pricing: wireOnboardingPricing,
  };
  wire[step]();
}
/* Mark a step done on the server and move to the next pending one
   (renderOnboarding re-reads progress + existing data). */
async function onboardingStepDone(step) {
  await saveOnboarding({ steps: { [step]: "done" } });
  await renderOnboarding();
}
function onboardingBranchHtml() {
  const existing = onboardingState.branches;
  return "<h3 class='u41'>١ · فرعك الرئيسي</h3>" +
    "<p class='muted u43'>الفرع نقطة الاستلام التي تخرج منها " +
    "الطلبات. إن كان لديك موقع واحد فقط فهذا يكفي، ويمكنك إضافة " +
    "فروع لاحقًا.</p>" +
    (existing.length
      ? '<div class="wizard-existing">لديك ' + num(existing.length) +
        " فرعًا: " + existing.map((b) => esc(b.name)).join("، ") +
        '. <button class="btn sm" id="obBranchDone">تم، التالي</button></div>'
      : "") +
    '<form id="obBranchForm" novalidate><div class="form-grid">' +
    '<div class="field"><label for="obBranchName">اسم الفرع *</label>' +
    '<input id="obBranchName" maxlength="120" placeholder="مثال: الفرع الرئيسي"></div>' +
    '<div class="field"><label for="obBranchCity">المدينة</label>' +
    '<input id="obBranchCity" maxlength="80"></div>' +
    '<div class="field"><label for="obBranchAddress">العنوان</label>' +
    '<input id="obBranchAddress" maxlength="500" placeholder="الحي، الشارع"></div>' +
    '<div class="field"><label for="obBranchPhone">جوال الفرع</label>' +
    '<input id="obBranchPhone" maxlength="20" dir="ltr" inputmode="tel" placeholder="05xxxxxxxx"></div>' +
    "</div>" +
    '<button class="btn lg" type="submit" id="obBranchSubmit">' +
    "حفظ الفرع والمتابعة</button></form>";
}
function wireOnboardingBranch() {
  const doneBtn = $("obBranchDone");
  if (doneBtn) doneBtn.onclick = () =>
    busy(doneBtn, () => onboardingStepDone("branch"));
  $("obBranchForm").onsubmit = async (e) => {
    e.preventDefault();
    if (!$("obBranchName").value.trim()) {
      return fieldError("obBranchName", "أدخل اسم الفرع.");
    }
    await busy($("obBranchSubmit"), async () => {
      try {
        await api("POST", mp("/branches"), {
          name: $("obBranchName").value.trim(),
          city: $("obBranchCity").value.trim() || null,
          address: $("obBranchAddress").value.trim() || null,
          phone: $("obBranchPhone").value.trim() || null,
        });
        toast("أُنشئ الفرع.");
        await onboardingStepDone("branch");
      } catch (err) { toast(err.message, false); }
    });
  };
}
function onboardingZoneHtml() {
  const existing = onboardingState.zones;
  return "<h3 class='u41'>٢ · منطقة التوصيل</h3>" +
    "<p class='muted u43'>المناطق تربط الطلبات والمناديب بأحياء " +
    "أو مدن، ويمكن تسعير كل منطقة على حدة لاحقًا من إعدادات " +
    "المتجر.</p>" +
    (existing.length
      ? '<div class="wizard-existing">لديك ' + num(existing.length) +
        " منطقة: " + existing.map((z) => esc(z.name)).join("، ") +
        '. <button class="btn sm" id="obZoneDone">تم، التالي</button></div>'
      : "") +
    '<form id="obZoneForm" novalidate><div class="form-grid">' +
    '<div class="field"><label for="obZoneName">اسم المنطقة *</label>' +
    '<input id="obZoneName" maxlength="80" placeholder="مثال: شمال الرياض"></div>' +
    '<div class="field"><label for="obZoneDesc">الوصف</label>' +
    '<input id="obZoneDesc" maxlength="300" placeholder="الأحياء التي تغطيها"></div>' +
    "</div>" +
    '<button class="btn lg" type="submit" id="obZoneSubmit">' +
    "حفظ المنطقة والمتابعة</button></form>";
}
function wireOnboardingZone() {
  const doneBtn = $("obZoneDone");
  if (doneBtn) doneBtn.onclick = () =>
    busy(doneBtn, () => onboardingStepDone("zone"));
  $("obZoneForm").onsubmit = async (e) => {
    e.preventDefault();
    if (!$("obZoneName").value.trim()) {
      return fieldError("obZoneName", "أدخل اسم المنطقة.");
    }
    await busy($("obZoneSubmit"), async () => {
      try {
        await api("POST", mp("/zones"), {
          name: $("obZoneName").value.trim(),
          description: $("obZoneDesc").value.trim() || null,
        });
        toast("أُنشئت المنطقة.");
        await onboardingStepDone("zone");
      } catch (err) { toast(err.message, false); }
    });
  };
}
function onboardingDriverHtml() {
  return "<h3 class='u41'>٣ · أول مندوب</h3>" +
    "<p class='muted u43'>المندوب يستلم مهامه على جواله ويحصّل " +
    "النقد باسمك. سيحصل على مفتاح وصول يظهر مرة واحدة — سلّمه " +
    "له بنفسك.</p>" +
    (drivers.length
      ? '<div class="wizard-existing">لديك ' + num(drivers.length) +
        " مندوبًا: " + drivers.map((d) => esc(d.name)).join("، ") +
        '. <button class="btn sm" id="obDriverDone">تم، التالي</button></div>'
      : "") +
    '<form id="obDriverForm" novalidate>' +
    '<div class="field"><label for="obDriverName">الاسم *</label>' +
    '<input id="obDriverName" maxlength="120"></div>' +
    '<div class="form-grid">' +
    '<div class="field"><label for="obDriverEmail">البريد الإلكتروني *</label>' +
    '<input id="obDriverEmail" dir="ltr" inputmode="email"></div>' +
    '<div class="field"><label for="obDriverPhone">الجوال *</label>' +
    '<input id="obDriverPhone" maxlength="20" dir="ltr" inputmode="tel" placeholder="05xxxxxxxx"></div>' +
    "</div>" +
    '<div class="field"><label for="obDriverVehicle">المركبة</label>' +
    '<input id="obDriverVehicle" maxlength="80" placeholder="مثال: دراجة نارية — لوحة أ ب ج 1234"></div>' +
    '<button class="btn lg" type="submit" id="obDriverSubmit">' +
    "إنشاء المندوب والمتابعة</button></form>";
}
function wireOnboardingDriver() {
  const doneBtn = $("obDriverDone");
  if (doneBtn) doneBtn.onclick = () =>
    busy(doneBtn, () => onboardingStepDone("driver"));
  $("obDriverForm").onsubmit = async (e) => {
    e.preventDefault();
    if (!$("obDriverName").value.trim()) {
      return fieldError("obDriverName", "أدخل اسم المندوب.");
    }
    if (!$("obDriverEmail").value.trim()) {
      return fieldError("obDriverEmail", "أدخل البريد.");
    }
    if (!$("obDriverPhone").value.trim()) {
      return fieldError("obDriverPhone", "أدخل الجوال.");
    }
    await busy($("obDriverSubmit"), async () => {
      try {
        const name = $("obDriverName").value.trim();
        const data = await api("POST", mp("/drivers"), {
          name,
          email: $("obDriverEmail").value.trim(),
          phone: $("obDriverPhone").value.trim(),
          vehicle: $("obDriverVehicle").value.trim() || null,
        });
        await reload(false);
        secretDialog({
          title: "أُنشئ المندوب " + name,
          body: "مفتاح وصوله لواجهة المهام على الجوال. سلّمه له " +
            "الآن — لن يظهر مجددًا، ويمكنه تعيين كلمة مرور لاحقًا " +
            "من حسابه.",
          secret: data.accessKey,
        });
        await onboardingStepDone("driver");
      } catch (err) { toast(err.message, false); }
    });
  };
}
function onboardingPricingHtml() {
  const policy = onboardingState.policy;
  const fee = policy.deliveryFee, pay = policy.driverPay;
  return "<h3 class='u41'>٤ · رسوم التوصيل وأجر المندوب</h3>" +
    "<p class='muted u43'>عند التفعيل تُحسب رسوم التوصيل على " +
    "الطلبات الجديدة وتُسجل أجور المناديب عند كل نتيجة. التفاصيل " +
    "الكاملة (رسوم الوزن والمناطق والمحاولات) في إعدادات المتجر، " +
    "وتبقى كما هي عند الحفظ من هنا.</p>" +
    (policy.enabled
      ? '<div class="wizard-existing">التسعير مفعّل حاليًا: رسوم ' +
        money(fee.baseFeeMinor) + " وأجر تسليم " +
        money(pay.perDeliveryMinor) +
        '. <button class="btn sm" id="obPricingDone">تم، إنهاء</button></div>'
      : "") +
    '<form id="obPricingForm" novalidate>' +
    '<div class="toggle-row"><div><div class="t-title">تفعيل التسعير</div>' +
    '<div class="t-sub">يمكنك تركه معطّلًا وتفعيله لاحقًا.</div></div>' +
    '<span class="switch"><input type="checkbox" id="obPrEnabled"' +
    (policy.enabled ? " checked" : "") +
    ' aria-label="تفعيل التسعير"><span class="track"></span></span></div>' +
    '<div class="form-grid">' +
    '<div class="field"><label for="obPrBaseFee">رسوم التوصيل الأساسية (ريال)</label>' +
    '<input id="obPrBaseFee" type="number" min="0" step="0.01" value="' +
    minorToRiyals(fee.baseFeeMinor) + '"></div>' +
    '<div class="field"><label for="obPrPerDelivery">أجر المندوب لكل تسليم (ريال)</label>' +
    '<input id="obPrPerDelivery" type="number" min="0" step="0.01" value="' +
    minorToRiyals(pay.perDeliveryMinor) + '"></div>' +
    '<div class="field"><label for="obPrCommission">عمولة التحصيل (٪)</label>' +
    '<input id="obPrCommission" type="number" min="0" max="100" step="0.01" value="' +
    (Number(pay.codCommissionBps || 0) / 100) + '">' +
    '<div class="hint">نسبة من النقد المحصّل عند التسليم.</div></div>' +
    "</div>" +
    '<button class="btn lg" type="submit" id="obPricingSubmit">' +
    "حفظ التسعير وإنهاء التهيئة</button></form>";
}
function wireOnboardingPricing() {
  const doneBtn = $("obPricingDone");
  if (doneBtn) doneBtn.onclick = () =>
    busy(doneBtn, () => onboardingStepDone("pricing"));
  $("obPricingForm").onsubmit = async (e) => {
    e.preventDefault();
    const policy = onboardingState.policy;
    const baseFeeMinor = riyalsToMinor($("obPrBaseFee").value);
    const perDeliveryMinor = riyalsToMinor($("obPrPerDelivery").value);
    const commissionPct = parseFloat($("obPrCommission").value || "0");
    if (!($("obPrBaseFee").value.trim() !== "" && baseFeeMinor >= 0)) {
      return fieldError("obPrBaseFee", "أدخل رسومًا غير سالبة.");
    }
    if (!($("obPrPerDelivery").value.trim() !== "" && perDeliveryMinor >= 0)) {
      return fieldError("obPrPerDelivery", "أدخل أجرًا غير سالب.");
    }
    if (!(commissionPct >= 0 && commissionPct <= 100)) {
      return fieldError("obPrCommission", "العمولة بين ٠٪ و١٠٠٪.");
    }
    await busy($("obPricingSubmit"), async () => {
      try {
        /* Preserve every field the wizard does not edit (weight
           fee, free-above rule, zone overrides, attempt/return
           pay) exactly as the stored policy has them. */
        await api("POST", mp("/pricing-policy"), {
          enabled: $("obPrEnabled").checked,
          currency: policy.currency || "SAR",
          deliveryFee: { ...policy.deliveryFee, baseFeeMinor },
          driverPay: {
            ...policy.driverPay,
            perDeliveryMinor,
            codCommissionBps: Math.round(commissionPct * 100),
          },
        });
        toast("حُفظ التسعير.");
        await onboardingStepDone("pricing");
      } catch (err) { toast(err.message, false); }
    });
  };
}

/* ================= end-of-day close wizard (Wave 6) =================
   One guided pass over the existing money APIs: daily
   reconciliation -> driver handovers (incl. disputed) -> customer
   debts -> review. The wizard records nothing itself; every
   action writes through the same endpoints as the cash view, and
   closing a financial period stays an explicit act there. */
const CLOSE_STEPS_UI = [
  { id: "reconcile", label: "مطابقة اليوم" },
  { id: "handovers", label: "تسليمات المناديب" },
  { id: "debts", label: "ديون العملاء" },
  { id: "review", label: "مراجعة وإنهاء" },
];
const RECON_CHECK_AR = {
  driver_cash_equation: "معادلة نقد المناديب: الافتتاحي + المحصّل − المسلّم + التسويات = الختامي",
  collection_expected_identity: "المحصّل + الدين الناشئ من التحصيل الجزئي = المتوقع تحصيله",
  customer_debt_equation: "معادلة ديون العملاء: الافتتاحي + الناشئ − المحصّل − المشطوب = الختامي",
  adjustment_sign_consistency: "اتساق إشارات قيود تسوية النقد",
  closing_cash_non_negative: "النقد الختامي بيد المناديب غير سالب",
  closing_debt_non_negative: "ديون العملاء الختامية غير سالبة",
};
let closeState = null; // {step, date, reconciliation, debts}
async function renderDayClose() {
  if (!closeState) {
    closeState = { step: "reconcile", date: todayStr(),
      reconciliation: null, debts: null };
  }
  const root = $("viewRoot");
  root.innerHTML = skeletonRows(6);
  try {
    const [recon, debtsRes] = await Promise.all([
      api("GET", mp("/operations/reconciliation") +
        "?date=" + encodeURIComponent(closeState.date))
        .then((d) => d.reconciliation),
      api("GET", mp("/customer-debts")).then((d) => d.debts),
    ]);
    closeState.reconciliation = recon;
    closeState.debts = debtsRes;
  } catch (err) {
    viewError(err, renderDayClose);
    return;
  }
  renderCloseStep();
}
function closeStepsHtml(current) {
  const idx = CLOSE_STEPS_UI.findIndex((s) => s.id === current);
  return '<ol class="wizard-steps">' + CLOSE_STEPS_UI.map((s, i) =>
    '<li class="wizard-step ' +
    (s.id === current ? "current" : i < idx ? "done" : "") + '"' +
    (s.id === current ? ' aria-current="step"' : "") + ">" +
    '<span class="step-dot">' +
    (i < idx ? icon("check") : num(i + 1)) + "</span>" +
    esc(s.label) + "</li>").join("") + "</ol>";
}
function renderCloseStep() {
  const root = $("viewRoot");
  const step = closeState.step;
  const bodies = {
    reconcile: closeReconcileHtml,
    handovers: closeHandoversHtml,
    debts: closeDebtsHtml,
    review: closeReviewHtml,
  };
  const idx = CLOSE_STEPS_UI.findIndex((s) => s.id === step);
  root.innerHTML =
    '<div class="page-head"><div><h2>معالج إغلاق اليوم</h2>' +
    "<p>مطابقة النقد، ثم تسليمات المناديب، ثم ديون العملاء — " +
    "بترتيب واحد قبل أن تغلق يومك.</p></div>" +
    '<div class="spacer"></div>' +
    '<div class="field u35"><label for="closeDate">يوم الإغلاق</label>' +
    '<input type="date" id="closeDate" value="' + esc(closeState.date) +
    '"></div></div>' +
    closeStepsHtml(step) +
    '<div class="card card-pad">' + bodies[step]() +
    '<div class="wizard-actions">' +
    '<button class="btn secondary" id="closeBack"' +
    (idx === 0 ? " disabled" : "") + ">السابق</button>" +
    '<button class="btn ghost" id="closeExit">الخروج للنقد والتسويات</button>' +
    '<span class="spacer"></span>' +
    (idx < CLOSE_STEPS_UI.length - 1
      ? '<button class="btn lg" id="closeNext">التالي: ' +
        esc(CLOSE_STEPS_UI[idx + 1].label) + "</button>"
      : '<button class="btn lg" id="closeFinish">' + icon("check") +
        "إنهاء الإغلاق</button>") +
    "</div></div>";
  $("closeDate").onchange = () => {
    if (!$("closeDate").value) return;
    closeState.date = $("closeDate").value;
    renderDayClose();
  };
  $("closeBack").onclick = () => {
    closeState.step = CLOSE_STEPS_UI[Math.max(0, idx - 1)].id;
    renderCloseStep();
  };
  $("closeExit").onclick = () => go("cash");
  const next = $("closeNext");
  if (next) next.onclick = () => {
    closeState.step = CLOSE_STEPS_UI[idx + 1].id;
    renderCloseStep();
  };
  const finish = $("closeFinish");
  if (finish) finish.onclick = async () => {
    const r = closeState.reconciliation;
    const outstanding = drivers.reduce(
      (s, d) => s + (d.summary ? d.summary.outstandingMinor : 0), 0);
    const warnings = [];
    if (r && !r.balanced) warnings.push("مطابقة اليوم غير متوازنة");
    if (outstanding > 0) {
      warnings.push("ما زال بيد المناديب " + money(outstanding));
    }
    if (pendingReturns.length) {
      warnings.push(num(pendingReturns.length) +
        " مرتجع بانتظار تأكيد الاستلام");
    }
    if (warnings.length && !await confirmDialog({
      title: "إنهاء الإغلاق مع ملاحظات؟",
      body: warnings.join("؛ ") +
        ". الإنهاء هنا لا يقفل أي فترة ولا يغيّر أي سجل؛ " +
        "يمكنك العودة ومعالجة الملاحظات متى شئت.",
      confirmText: "إنهاء رغم الملاحظات",
    })) return;
    toast("أُغلق يوم " + closeState.date + " في المعالج. " +
      "لقفل الفترة ماليًا استخدم «الفترات المالية» في النقد والتسويات.");
    closeState = null;
    go("cash");
  };
  const wire = {
    reconcile: () => {},
    handovers: wireCloseHandovers,
    debts: wireCloseDebts,
    review: () => {},
  };
  wire[step]();
}
function closeReconcileHtml() {
  const r = closeState.reconciliation;
  if (!r) return skeletonRows(4);
  const stat = (label, value) =>
    '<div class="kpi"><span class="k-label">' + esc(label) + "</span>" +
    '<span class="k-value u50">' + esc(value) + "</span></div>";
  return "<h3 class='u41'>١ · مطابقة نقد " + esc(r.date) + "</h3>" +
    (r.balanced
      ? '<div class="banner info">' + icon("check") +
        "<div><b>اليوم متوازن.</b> كل معادلات النقد والديون " +
        "متطابقة دون فرق.</div></div>"
      : '<div class="banner err">' + icon("alert") +
        "<div><b>اليوم غير متوازن.</b> راجع الفحوص غير الناجحة " +
        "أدناه قبل استلام النقد؛ لا تُخفِ الفرق بقيد تسوية دون سبب.</div></div>") +
    '<div class="stat-grid">' +
    stat("نقد افتتاحي بيد المناديب", money(r.openingDriverCashMinor)) +
    stat("حُصّل اليوم", money(r.collectionsMinor)) +
    stat("سُلّم للمتجر اليوم", money(r.handoversMinor)) +
    stat("قيود تسوية اليوم", money(r.adjustmentsMinor)) +
    stat("نقد ختامي بيد المناديب", money(r.closingDriverCashMinor)) +
    stat("ديون عملاء ختامية", money(r.closingCustomerDebtMinor)) +
    "</div>" +
    '<div class="check-list">' + r.checks.map((c) =>
      '<div class="check-row-item ' + (c.ok ? "ok" : "bad") + '">' +
      icon(c.ok ? "check" : "alert") +
      "<div><b>" + esc(RECON_CHECK_AR[c.key] || c.key) + "</b>" +
      (c.ok ? "" : '<div class="cell-sub">الفرق: ' +
        money(c.differenceMinor) + "</div>") +
      "</div></div>").join("") + "</div>" +
    (r.drivers.length
      ? "<table><thead><tr><th>المندوب</th><th>افتتاحي</th>" +
        "<th>حصّل</th><th>سلّم</th><th>تسويات</th><th>ختامي</th>" +
        "</tr></thead><tbody>" +
        r.drivers.map((d) =>
          "<tr><td>" + esc(d.driverName) + "</td>" +
          '<td class="num">' + money(d.openingMinor) + "</td>" +
          '<td class="num">' + money(d.collectedMinor) + "</td>" +
          '<td class="num">' + money(d.handedOverMinor) + "</td>" +
          '<td class="num">' + money(d.adjustmentsMinor) + "</td>" +
          '<td class="money">' + money(d.closingMinor) + "</td></tr>"
        ).join("") + "</tbody></table>"
      : '<p class="muted">لا مناديب بعد.</p>');
}
function closeHandoversHtml() {
  const disputed = handovers.filter((h) => h.ackStatus === "disputed");
  const pendingAck = handovers.filter(
    (h) => (h.ackStatus || "pending") === "pending");
  return "<h3 class='u41'>٢ · تسليمات المناديب</h3>" +
    "<p class='muted u43'>استلم النقد الفعلي من كل مندوب وسجّله؛ " +
    "المبلغ مملوء بالمستحق كاملًا ويمكن تعديله للاستلام الجزئي. " +
    "كل تسليم يحتاج إقرار المندوب أو اعتراضه بسبب.</p>" +
    (disputed.length
      ? '<div class="banner err">' + icon("alert") + "<div><b>" +
        num(disputed.length) + " تسليم متنازع عليه.</b> حلّ النزاع " +
        "مع المندوب وسجّل ملاحظة الحل.</div></div>" +
        '<div class="list-rows">' + disputed.map((h) =>
          '<div class="list-row"><div><b>' + esc(driverName(h.driverId)) +
          "</b> — " + money(h.amountMinor) +
          '<div class="cell-sub">السبب: ' +
          esc(h.disputeReason || "—") + " · " + esc(when(h.at)) +
          '</div></div><span class="spacer"></span>' +
          '<button class="btn secondary sm" data-close-resolve="' +
          esc(h.id) + '">حلّ النزاع</button></div>').join("") + "</div>"
      : "") +
    (pendingAck.length
      ? '<p class="muted u43">' + num(pendingAck.length) +
        " تسليمًا بانتظار إقرار المندوب.</p>"
      : "") +
    (drivers.length
      ? "<table><thead><tr><th>المندوب</th><th>حصّل</th>" +
        "<th>سلّم للمتجر</th><th>المستحق عليه الآن</th><th></th>" +
        "</tr></thead><tbody>" +
        drivers.map((d) => {
          const s = d.summary || { totalCollectedMinor: 0,
            totalHandedOverMinor: 0, outstandingMinor: 0 };
          return "<tr><td><span class='cell-main'>" + esc(d.name) +
            "</span></td>" +
            '<td class="num">' + money(s.totalCollectedMinor) + "</td>" +
            '<td class="num">' + money(s.totalHandedOverMinor) + "</td>" +
            '<td class="money">' + (s.outstandingMinor > 0
              ? money(s.outstandingMinor)
              : '<span class="muted">مسوّى</span>') + "</td>" +
            "<td>" + (s.outstandingMinor > 0
              ? '<button class="btn sm" data-close-handover="' +
                esc(d.id) + '">استلام النقد</button>' : "") +
            "</td></tr>";
        }).join("") + "</tbody></table>"
      : emptyState({ icon: "users", title: "لا مناديب بعد",
          body: "عند إضافة مناديب ستظهر تسليماتهم هنا." }));
}
function wireCloseHandovers() {
  document.querySelectorAll("[data-close-handover]").forEach((b) => {
    b.onclick = () => openHandover(b.getAttribute("data-close-handover"));
  });
  document.querySelectorAll("[data-close-resolve]").forEach((b) => {
    b.onclick = () => resolveHandoverDispute(
      handovers.find((h) => h.id === b.getAttribute("data-close-resolve")));
  });
}
function closeDebtsHtml() {
  const debts = (closeState.debts || [])
    .filter((d) => d.outstandingMinor > 0);
  const total = debts.reduce((s, d) => s + d.outstandingMinor, 0);
  return "<h3 class='u41'>٣ · ديون العملاء (تحصيل جزئي)</h3>" +
    "<p class='muted u43'>باقي ما لم يدفعه العملاء كاملًا عند " +
    "الاستلام. سجّل أي تحصيل وصل اليوم، أو اشطب ما تعذّر تحصيله " +
    "بسبب موثق — الشطب قيد نهائي.</p>" +
    (debts.length
      ? '<div class="banner warn">' + icon("cash") + "<div>إجمالي " +
        "الديون المستحقة: <b>" + money(total) + "</b> على " +
        num(debts.length) + " عميلًا.</div></div>" +
        "<table><thead><tr><th>العميل</th><th>المندوب</th>" +
        "<th>الدين الأصلي</th><th>المتبقي</th><th>منذ</th><th></th>" +
        "</tr></thead><tbody>" +
        debts.map((d, i) =>
          "<tr><td><span class='cell-main'>" + esc(d.customerName) +
          "</span><div class='cell-sub ltr'>" + esc(d.customerPhone) +
          "</div></td><td>" + esc(driverName(d.driverId)) + "</td>" +
          '<td class="num">' + money(d.originalDebtMinor) + "</td>" +
          '<td class="money">' + money(d.outstandingMinor) + "</td>" +
          "<td>" + esc(dateOnly(d.at)) + "</td>" +
          '<td><span class="row-actions">' +
          '<button class="btn sm" data-close-debt-collect="' + i +
          '">تسجيل تحصيل</button>' +
          '<button class="btn ghost sm" data-close-debt-writeoff="' + i +
          '">شطب</button></span></td></tr>').join("") +
        "</tbody></table>"
      : emptyState({ icon: "check", title: "لا ديون مستحقة",
          body: "كل التحصيلات الجزئية مسوّاة." }));
}
function wireCloseDebts() {
  const debts = (closeState.debts || [])
    .filter((d) => d.outstandingMinor > 0);
  document.querySelectorAll("[data-close-debt-collect]").forEach((b) => {
    b.onclick = () =>
      openDebtCollect(debts[Number(b.getAttribute("data-close-debt-collect"))]);
  });
  document.querySelectorAll("[data-close-debt-writeoff]").forEach((b) => {
    b.onclick = () =>
      openDebtWriteOff(debts[Number(b.getAttribute("data-close-debt-writeoff"))]);
  });
}
function closeReviewHtml() {
  const r = closeState.reconciliation;
  const outstanding = drivers.reduce(
    (s, d) => s + (d.summary ? d.summary.outstandingMinor : 0), 0);
  const debtsTotal = (closeState.debts || [])
    .reduce((s, d) => s + (d.outstandingMinor || 0), 0);
  const disputed = handovers.filter((h) => h.ackStatus === "disputed").length;
  const item = (ok, title, body) =>
    '<div class="check-row-item ' + (ok ? "ok" : "bad") + '">' +
    icon(ok ? "check" : "alert") + "<div><b>" + esc(title) + "</b>" +
    '<div class="cell-sub">' + esc(body) + "</div></div></div>";
  return "<h3 class='u41'>٤ · مراجعة إغلاق " + esc(closeState.date) + "</h3>" +
    '<div class="check-list">' +
    item(!!r && r.balanced, "مطابقة اليوم",
      r && r.balanced ? "متوازنة دون فرق."
        : "غير متوازنة — راجع خطوة المطابقة.") +
    item(outstanding === 0, "نقد بيد المناديب",
      outstanding === 0 ? "لا مستحق على أي مندوب."
        : "ما زال مستحقًا " + money(outstanding) + ".") +
    item(disputed === 0, "نزاعات تسليم النقد",
      disputed === 0 ? "لا نزاعات مفتوحة."
        : num(disputed) + " نزاع بانتظار الحل.") +
    item(debtsTotal === 0, "ديون العملاء",
      debtsTotal === 0 ? "لا ديون مستحقة."
        : "مستحق على العملاء " + money(debtsTotal) + ".") +
    item(pendingReturns.length === 0, "مرتجعات بانتظار التأكيد",
      pendingReturns.length === 0
        ? "لا مرتجعات بانتظار تأكيد الاستلام."
        : num(pendingReturns.length) +
          " مرتجع — أكّد استلام البضاعة من النقد والتسويات.") +
    "</div>" +
    '<p class="muted">إنهاء المعالج لا يقفل الفترة ماليًا ولا ' +
    "يغيّر أي سجل. لقفل فترة (شهر مثلًا) ومنع حركات نقد مؤرخة " +
    "داخلها، استخدم «الفترات المالية» في النقد والتسويات.</p>";
}

/* ================= integrity (Wave 9) =================
   Manager-only (every endpoint here is manager/platform-admin on
   the server, so staff never see this view): offline sync
   conflicts, recomputable usage events, money-ledger derived
   balance verification, distance-provider status. */
const CONFLICT_ACTION_AR = { advance_status: "تقديم حالة الطلب",
  deliver_order: "تسليم الطلب", offline_action: "إجراء دون اتصال" };
const CONFLICT_RESOLUTION_AR = { accept_server: "اعتماد حالة الخادم",
  retry_action: "إعادة الإجراء على الحالة الحالية",
  dismiss: "رفض التعارض (ليس تعارضًا حقيقيًا)" };
const USAGE_RESOURCE_AR = { orders: "طلبات", drivers: "مناديب",
  staffSeats: "مقاعد موظفين" };
const USAGE_TYPE_AR = { order_created: "إنشاء طلب",
  driver_activated: "تفعيل مندوب", driver_deactivated: "تعطيل مندوب",
  staff_seat_created: "إنشاء مقعد موظف",
  staff_seat_reactivated: "إعادة تفعيل مقعد",
  staff_seat_deactivated: "تعطيل مقعد" };
const MOVEMENT_TYPE_AR = { cod_collection: "تحصيل عند الاستلام",
  cod_handover: "تسليم نقد للمتجر", cash_adjustment: "تسوية نقدية",
  debt_collection: "تحصيل دين", debt_write_off: "شطب دين",
  driver_earning: "أجر مندوب" };

function renderIntegrity() {
  const root = $("viewRoot");
  root.innerHTML =
    '<div class="page-head"><div><h2>سلامة التشغيل</h2>' +
    "<p>تعارضات المزامنة دون اتصال، أحداث الاستخدام القابلة " +
    "لإعادة الحساب، التحقق من دفتر النقد، وحالة مزود المسافات.</p>" +
    "</div></div>" +
    '<section class="card card-pad w9-section" id="syncConflictsSection">' +
    '<div class="toolbar u4"><h3>تعارضات المزامنة دون اتصال</h3>' +
    "<span class='spacer'></span>" +
    '<div class="filter-tabs" role="group" aria-label="تصفية التعارضات">' +
    [["open", "مفتوحة"], ["resolved", "محلولة"]].map(([id, label]) =>
      '<button type="button" data-conflict-filter="' + id + '"' +
      (conflictFilter === id ? ' class="active"' : "") + ">" +
      esc(label) + "</button>").join("") + "</div>" +
    '<button class="btn secondary sm" id="conflictsRefresh">' +
    icon("refresh") + "تحديث</button></div>" +
    '<p class="muted u41">إجراء مندوب دون اتصال رفضه الخادم لأن ' +
    "حالة الطلب تغيّرت قبله. لا يُطبَّق شيء تلقائيًا — القرار لك، " +
    "ويُسجَّل في سجل التدقيق.</p>" +
    '<div id="syncConflictsBody">' + skeletonRows(3) + "</div></section>" +
    '<section class="card card-pad w9-section" id="usageSection">' +
    '<div class="toolbar u4"><h3>أحداث الاستخدام</h3>' +
    "<span class='spacer'></span>" +
    '<button class="btn secondary sm" id="usageBackfillBtn">' +
    icon("refresh") + "استكمال الأحداث التاريخية</button></div>" +
    '<p class="muted u41">استهلاك باقتك كأحداث مؤرخة قابلة لإعادة ' +
    "الحساب لأي فترة، بدل عدّ الكيانات الموجودة الآن فقط.</p>" +
    '<div class="w9-filters">' +
    '<div class="field"><label for="usageResource">المورد</label>' +
    '<select id="usageResource">' +
    [["all", "الكل"], ["orders", "طلبات"], ["drivers", "مناديب"],
     ["staffSeats", "مقاعد موظفين"]].map(([id, label]) =>
      '<option value="' + id + '"' +
      (usageResourceFilter === id ? " selected" : "") + ">" +
      esc(label) + "</option>").join("") + "</select></div>" +
    '<div class="field"><label for="usageFrom">من تاريخ</label>' +
    '<input id="usageFrom" type="date"></div>' +
    '<div class="field"><label for="usageTo">إلى تاريخ (غير شامل)</label>' +
    '<input id="usageTo" type="date"></div>' +
    '<button class="btn secondary" id="usageApplyBtn">تطبيق</button>' +
    "</div>" +
    '<div id="usageSummaryBody">' + skeletonRows(2) + "</div>" +
    '<div id="usageEventsBody" class="u6">' + skeletonRows(3) +
    "</div></section>" +
    '<section class="card card-pad w9-section" id="moneyLedgerSection">' +
    '<div class="toolbar u4"><h3>التحقق من دفتر النقد</h3>' +
    "<span class='spacer'></span>" +
    '<button class="btn secondary sm" id="moneyLedgerVerifyBtn">' +
    icon("shield") + "تشغيل التحقق</button></div>" +
    '<p class="muted u41">يعيد حساب النقد المستحق على كل مندوب من ' +
    "حركات النقد نفسها (كل حركة مرة واحدة) ويقارنه بالمبلغ " +
    "المُبلَّغ في الملخصات، ويكشف أي حركة مكررة.</p>" +
    '<div id="moneyLedgerBody">' +
    emptyState({ icon: "cash", title: "لم يُشغَّل التحقق بعد",
      body: "اضغط «تشغيل التحقق» لإعادة حساب أرصدة المناديب " +
        "من حركات النقد ومقارنتها بالمُبلَّغ." }) +
    "</div></section>" +
    '<section class="card card-pad w9-section" id="distanceProviderSection">' +
    '<div class="toolbar u4"><h3>مزوّد حساب المسافات</h3></div>' +
    '<div id="distanceProviderBody">' + skeletonRows(2) +
    "</div></section>";
  root.querySelectorAll("[data-conflict-filter]").forEach((b) => {
    b.onclick = () => {
      conflictFilter = b.getAttribute("data-conflict-filter");
      renderIntegrity();
    };
  });
  $("conflictsRefresh").onclick = () => loadSyncConflicts();
  $("usageApplyBtn").onclick = () => {
    usageResourceFilter = $("usageResource").value;
    loadUsage();
  };
  $("usageBackfillBtn").onclick = openUsageBackfill;
  $("moneyLedgerVerifyBtn").onclick = (e) =>
    busy(e.currentTarget, loadMoneyLedgerVerify);
  loadSyncConflicts();
  loadUsage();
  loadDistanceProvider();
}

async function loadSyncConflicts() {
  const el = $("syncConflictsBody");
  if (!el) return;
  el.innerHTML = skeletonRows(3);
  try {
    const { conflicts } = await api("GET",
      mp("/sync-conflicts?status=" + conflictFilter));
    if (conflictFilter === "open") {
      syncConflictOpen = conflicts.length;
      renderNav();
    }
    const statusAr = (s) => s ? (STATUS_AR[s] || s) : "—";
    el.innerHTML = conflicts.length
      ? '<div class="w9-list">' + conflicts.map((c, i) =>
        '<article class="w9-item"><div class="toolbar">' +
        "<b>" + esc(CONFLICT_ACTION_AR[c.action] || c.action) + "</b>" +
        '<span class="chip plain ' +
        (c.status === "open" ? "problem" : "done") + '">' +
        (c.status === "open" ? "مفتوح" : "محلول") + "</span>" +
        "<span class='spacer'></span>" +
        (c.status === "open"
          ? '<button class="btn sm" data-conflict-resolve="' + i +
            '">حلّ التعارض</button>' : "") +
        "</div>" +
        '<div class="w9-meta">' +
        "<span>" + esc(c.orderId
          ? orderLabel(c.orderId, null) : "دون طلب مرتبط") + "</span>" +
        "<span>المندوب: " +
        esc(c.driverId ? driverName(c.driverId) : "—") + "</span>" +
        "<span>رُفض في " + esc(when(c.createdAt)) + "</span>" +
        (c.clientActionAt
          ? "<span>أُجري دون اتصال في " +
            esc(when(c.clientActionAt)) + "</span>" : "") +
        "</div>" +
        '<dl class="kv w9-kv">' +
        "<dt>حالة الخادم عند الرفض</dt><dd>" +
        esc(statusAr(c.serverStatus)) + "</dd>" +
        "<dt>الحالة التي ظنّها الجهاز</dt><dd>" +
        esc(statusAr(c.expectedStatus)) + "</dd>" +
        "<dt>الحالة التي حاولها المندوب</dt><dd>" +
        esc(statusAr(c.attemptedStatus)) + "</dd>" +
        "</dl>" +
        '<p class="w9-detail">' + esc(c.detail) + "</p>" +
        (c.status === "resolved"
          ? '<p class="muted">القرار: <b>' +
            esc(CONFLICT_RESOLUTION_AR[c.resolution] ||
              c.resolution || "—") + "</b>" +
            (c.resolvedAt ? " · " + esc(when(c.resolvedAt)) : "") +
            (c.resolutionNote
              ? "<br>ملاحظة: " + esc(c.resolutionNote) : "") + "</p>"
          : "") +
        "</article>").join("") + "</div>"
      : emptyState({ icon: "check",
          title: conflictFilter === "open"
            ? "لا تعارضات مفتوحة" : "لا تعارضات محلولة هنا",
          body: conflictFilter === "open"
            ? "كل إجراءات المناديب دون اتصال قُبلت أو حُلّت. " +
              "أي إجراء يُرفض لتعارضه مع حالة أحدث يظهر هنا لقرارك."
            : "التعارضات التي تحلّها تظهر هنا بقرارها وملاحظتها." });
    el.querySelectorAll("[data-conflict-resolve]").forEach((b) => {
      b.onclick = () => openResolveSyncConflict(
        conflicts[Number(b.getAttribute("data-conflict-resolve"))]);
    });
  } catch (err) { sectionError(el, err, loadSyncConflicts); }
}

function openResolveSyncConflict(c) {
  const choices = [
    ["accept_server", "اعتماد حالة الخادم",
      "تبقى حالة الخادم كما هي ويُترك إجراء المندوب. إن كان قد " +
      "حصّل نقدًا أو سلّم فعليًا فاذكر في الملاحظة كيف ستعالجه."],
    ["retry_action", "إعادة الإجراء على الحالة الحالية",
      "توجيه للمندوب ليعيد الإجراء على حالة الخادم الحالية؛ " +
      "لا يُعاد تشغيل أي شيء تلقائيًا هنا."],
    ["dismiss", "رفض التعارض",
      "ليس تعارضًا حقيقيًا. الملاحظة إلزامية هنا."],
  ];
  const wrap = openModal(
    "<h2>حلّ تعارض المزامنة</h2>" +
    '<p class="muted u45">' +
    esc(c.orderId ? orderLabel(c.orderId, null) : "دون طلب مرتبط") +
    " · " + esc(CONFLICT_ACTION_AR[c.action] || c.action) + "</p>" +
    '<p class="w9-detail">' + esc(c.detail) + "</p>" +
    '<form id="conflictResolveForm" novalidate>' +
    choices.map(([id, label, hint], i) =>
      '<label class="check-row"><input type="radio" ' +
      'name="conflictResolution" value="' + id + '"' +
      (i === 0 ? " checked" : "") + "><span><b>" + esc(label) +
      "</b><br>" + esc(hint) + "</span></label>").join("") +
    '<div class="field"><label for="conflictNote">ملاحظة</label>' +
    '<textarea id="conflictNote" maxlength="500" rows="3" ' +
    'placeholder="مثال: حصّل المندوب النقد فعليًا وسلّمه للمتجر"></textarea>' +
    '<div class="hint">إلزامية عند رفض التعارض.</div></div>' +
    '<div class="modal-actions">' +
    '<button class="btn lg" type="submit" id="conflictResolveSubmit">' +
    "حفظ القرار</button>" +
    '<button class="btn secondary lg" type="button" ' +
    'id="conflictResolveCancel">إلغاء</button></div></form>');
  wrap.querySelector("#conflictResolveCancel").onclick = closeModal;
  wrap.querySelector("#conflictResolveForm").onsubmit = async (e) => {
    e.preventDefault();
    const resolution = wrap.querySelector(
      'input[name="conflictResolution"]:checked').value;
    const note = $("conflictNote").value.trim() || null;
    if (resolution === "dismiss" && !note) {
      return fieldError("conflictNote",
        "رفض التعارض يتطلب ملاحظة تشرح السبب.");
    }
    await busy($("conflictResolveSubmit"), async () => {
      try {
        await api("POST", mp("/sync-conflicts/" +
          encodeURIComponent(c.id) + "/resolve"),
          { resolution, note });
        closeModal();
        toast("حُلّ التعارض: " +
          (CONFLICT_RESOLUTION_AR[resolution] || resolution) + ".");
        loadSyncConflicts();
      } catch (err) { toast(err.message, false); }
    });
  };
}

async function loadUsage() {
  const summaryEl = $("usageSummaryBody");
  const eventsEl = $("usageEventsBody");
  if (!summaryEl || !eventsEl) return;
  summaryEl.innerHTML = skeletonRows(2);
  eventsEl.innerHTML = skeletonRows(3);
  const from = $("usageFrom") && $("usageFrom").value;
  const to = $("usageTo") && $("usageTo").value;
  const params = new URLSearchParams();
  if (usageResourceFilter !== "all") {
    params.set("resource", usageResourceFilter);
  }
  if (from) params.set("from", from + "T00:00:00.000Z");
  if (to) params.set("to", to + "T00:00:00.000Z");
  const recomputeParams = new URLSearchParams();
  if (from && to) {
    recomputeParams.set("periodStart", from + "T00:00:00.000Z");
    recomputeParams.set("periodEnd", to + "T00:00:00.000Z");
  }
  try {
    const [eventsRes, recomputeRes, subRes] = await Promise.all([
      api("GET", mp("/usage-events" +
        (params.toString() ? "?" + params.toString() : ""))),
      api("GET", mp("/usage/recompute" +
        (recomputeParams.toString()
          ? "?" + recomputeParams.toString() : ""))),
      // Plan limits are context only; usage stands without them.
      api("GET", mp("/subscription")).catch(() => null),
    ]);
    const usage = recomputeRes.usage;
    const plan = subRes && subRes.subscription
      ? subRes.subscription.plan : null;
    const usageRow = (label, used, limit) => {
      const pct = limit
        ? Math.min(100, Math.round(used / limit * 100)) : 0;
      return '<div class="u53"><div class="u54"><span>' +
        esc(label) + "</span><b class='num'>" + num(used) + " / " +
        (limit == null ? "غير محدود" : num(limit)) + "</b></div>" +
        (limit != null
          ? '<div class="usage-bar"><i class="' +
            (pct >= 100 ? "full" : "") + " w" +
            (Math.round(pct / 5) * 5) + '"></i></div>' : "") +
        "</div>";
    };
    summaryEl.innerHTML =
      '<p class="muted">الفترة: ' + esc(dateOnly(usage.periodStart)) +
      " ← " + esc(dateOnly(usage.periodEnd)) + " · المصدر: " +
      (usage.source === "usage_events"
        ? "أحداث الاستخدام (" + num(usage.eventCount) + " حدث)"
        : "عدّ الكيانات (لا أحداث بعد)") + "</p>" +
      usageRow("طلبات الفترة", usage.ordersThisPeriod,
        plan && plan.limits.maxOrdersPerMonth) +
      usageRow("مناديب نشطون", usage.activeDrivers,
        plan && plan.limits.maxDrivers) +
      usageRow("مقاعد موظفين", usage.staffSeats,
        plan && plan.limits.maxStaffSeats) +
      (plan ? "" : '<p class="muted">لا باقة مرتبطة؛ تُعرض الأرقام ' +
        "دون حدود للمقارنة.</p>");
    const events = eventsRes.events;
    const shown = events.slice(-100).reverse();
    eventsEl.innerHTML = events.length
      ? '<p class="muted">' + num(events.length) + " حدث" +
        (events.length > shown.length
          ? " — يُعرض أحدث " + num(shown.length) : "") + "</p>" +
        '<div class="table-wrap"><table><thead><tr><th>الحدث</th>' +
        "<th>المورد</th><th>الكمية</th><th>المصدر</th><th>الوقت</th>" +
        "</tr></thead><tbody>" +
        shown.map((ev) =>
          "<tr><td>" + esc(USAGE_TYPE_AR[ev.type] || ev.type) +
          '<div class="cell-sub ltr">' + esc(ev.entityId) +
          "</div></td><td>" +
          esc(USAGE_RESOURCE_AR[ev.resource] || ev.resource) +
          "</td><td>" + num(ev.quantity) + "</td><td>" +
          (ev.origin === "backfill" ? "مستكمَل تاريخيًا" : "مباشر") +
          "</td><td>" + esc(when(ev.at)) + "</td></tr>").join("") +
        "</tbody></table></div>"
      : emptyState({ icon: "chart", title: "لا أحداث استخدام هنا",
          body: "جرّب فترة أو موردًا آخر، أو استكمل الأحداث " +
            "التاريخية من الزر أعلاه." });
  } catch (err) {
    summaryEl.innerHTML = "";
    sectionError(eventsEl, err, loadUsage);
  }
}

async function openUsageBackfill() {
  if (!await confirmDialog({
    title: "استكمال أحداث الاستخدام التاريخية؟",
    body: "يُنشئ أحداث استخدام للطلبات والمناديب والمقاعد التي " +
      "سبقت سجل الأحداث، حتى يصبح الاستخدام قابلًا لإعادة " +
      "الحساب. العملية آمنة عند التكرار: التشغيل الثاني لا " +
      "يضيف شيئًا.",
    confirmText: "بدء الاستكمال",
  })) return;
  await busy($("usageBackfillBtn"), async () => {
    try {
      const result = await api("POST",
        mp("/usage-events/backfill"), {});
      toast("اكتمل الاستكمال: أُضيف " + num(result.inserted) +
        " حدث، والإجمالي الآن " + num(result.totalEvents) + ".");
      loadUsage();
    } catch (err) { toast(err.message, false); }
  });
}

async function loadMoneyLedgerVerify() {
  const el = $("moneyLedgerBody");
  if (!el) return;
  el.innerHTML = skeletonRows(3);
  try {
    const { verification: v } = await api("GET",
      mp("/money-ledger/verify"));
    const auditBad = (v.auditChecks || []).filter((c) => !c.ok);
    el.innerHTML =
      (v.healthy && !auditBad.length
        ? '<div class="banner info">' + icon("check") +
          "<div><b>الدفتر متوازن.</b> الأرصدة المُعاد حسابها من " +
          "حركات النقد تطابق المُبلَّغ، ولا حركات مكررة.</div></div>"
        : '<div class="banner err">' + icon("alert") +
          "<div><b>يوجد اختلاف يستحق المراجعة.</b> راجع الفروق " +
          "والحركات المكررة أدناه قبل تسوية نقد اليوم.</div></div>") +
      '<p class="muted w9-checked">فُحص في ' + esc(when(v.checkedAt)) +
      (v.legacyDerivedSourceKeys
        ? " · حركات قديمة بمفاتيح مشتقة: " +
          num(v.legacyDerivedSourceKeys) : "") + "</p>" +
      (v.drivers && v.drivers.length
        ? '<div class="table-wrap"><table><thead><tr><th>المندوب</th>' +
          "<th>المُعاد حسابه</th><th>المُبلَّغ</th><th>الفرق</th>" +
          "</tr></thead><tbody>" +
          v.drivers.map((d) =>
            "<tr><td>" + esc(driverName(d.driverId)) + "</td>" +
            '<td class="money">' +
            money(d.derivedOutstandingMinor) + "</td>" +
            '<td class="money">' +
            money(d.reportedOutstandingMinor) + "</td>" +
            '<td class="money">' +
            (d.differenceMinor === 0
              ? '<span class="chip plain done">متطابق</span>'
              : '<span class="chip plain problem">' +
                money(d.differenceMinor) + "</span>") +
            "</td></tr>").join("") +
          "</tbody></table></div>"
        : emptyState({ icon: "cash", title: "لا أرصدة مناديب بعد",
            body: "حين يبدأ تحصيل النقد عند الاستلام تظهر هنا " +
              "أرصدة كل مندوب المُعاد حسابها." })) +
      (v.duplicateSourceKeys && v.duplicateSourceKeys.length
        ? '<h4 class="w9-subhead">حركات مكررة بمفتاح المصدر نفسه</h4>' +
          '<div class="w9-list">' +
          v.duplicateSourceKeys.map((dup) =>
            '<article class="w9-item"><b class="ltr">' +
            esc(dup.sourceKey) + "</b>" +
            '<div class="w9-meta"><span>تكررت ' + num(dup.count) +
            " مرة</span><span>" +
            esc(dup.movements.map((m) =>
              MOVEMENT_TYPE_AR[m.type] || m.type).join("، ")) +
            "</span></div></article>").join("") + "</div>"
        : "") +
      (auditBad.length
        ? '<h4 class="w9-subhead">اختلاف مجاميع الحركات عن سجل التدقيق</h4>' +
          '<div class="table-wrap"><table><thead><tr><th>النوع</th>' +
          "<th>مجموع الحركات</th><th>مجموع سجل التدقيق</th>" +
          "<th>الفرق</th></tr></thead><tbody>" +
          auditBad.map((c) =>
            "<tr><td>" + esc(MOVEMENT_TYPE_AR[c.type] || c.type) +
            '</td><td class="money">' + money(c.movementsMinor) +
            '</td><td class="money">' + money(c.auditMinor) +
            '</td><td class="money">' + money(c.differenceMinor) +
            "</td></tr>").join("") +
          "</tbody></table></div>"
        : "") +
      (v.movementCounts && Object.keys(v.movementCounts).length
        ? '<p class="muted w9-checked">الحركات المفحوصة: ' +
          esc(Object.entries(v.movementCounts).map(([type, n]) =>
            (MOVEMENT_TYPE_AR[type] || type) + " " + n).join(" · ")) +
          "</p>"
        : "");
  } catch (err) { sectionError(el, err, loadMoneyLedgerVerify); }
}

async function loadDistanceProvider() {
  const el = $("distanceProviderBody");
  const section = $("distanceProviderSection");
  if (!el || !section) return;
  el.innerHTML = skeletonRows(2);
  try {
    const status = await api("GET", mp("/distance-provider"));
    section.classList.remove("hidden");
    /* Read-only status: provider/configured/style only — never a
       URL or key, and no other field is rendered. */
    el.innerHTML = status.provider === "http-matrix"
      ? '<p><span class="chip plain ' +
        (status.configured ? "done" : "problem") + '">' +
        (status.configured
          ? "مصفوفة مسافات خارجية مهيأة"
          : "مصفوفة مسافات خارجية غير مهيأة") + "</span></p>" +
        '<p class="muted">تُحسب مسافات الطرق ومددها عبر مزوّد ' +
        "خارجي لاقتراح ترتيب المسار" +
        (status.style
          ? " (نمط الحساب: " + esc(status.style) + ")" : "") +
        ". الإعداد يتم من إدارة المنصة، ولا تُعرض هنا أي روابط " +
        "أو مفاتيح.</p>"
      : '<p><span class="chip plain neutral">' +
        "تقدير خط مستقيم (Haversine)</span></p>" +
        '<p class="muted">المسافات الحالية تقدير بخط مستقيم بين ' +
        "النقاط، يُستخدم لاقتراح ترتيب المسار فقط — ليس مسافة " +
        "طريق فعلية ولا مدة قيادة. عند تهيئة مزوّد مصفوفة مسافات " +
        "من إدارة المنصة يظهر هنا.</p>";
  } catch (err) {
    if (err.status === 404) {
      /* Endpoint not deployed yet: hide the whole card. */
      section.classList.add("hidden");
      return;
    }
    sectionError(el, err, loadDistanceProvider);
  }
}

/* ================= boot ================= */
function renderView() {
  const views = {
    orders: renderOrders, inbox: renderInbox,
    aftersales: renderAftersales,
    drivers: renderDrivers, cash: renderCash,
    reports: renderReports, billing: renderBilling,
    integrations: renderIntegrations, settings: renderSettings,
    integrity: renderIntegrity,
    account: renderAccount, platform: renderPlatform,
    onboarding: renderOnboarding, "day-close": renderDayClose,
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
  currentView = viewAllowed(hashView) ? hashView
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
  if (hashView && hashView !== currentView && viewAllowed(hashView)) {
    currentView = hashView;
    renderNav();
    renderView();
  }
});
boot();
