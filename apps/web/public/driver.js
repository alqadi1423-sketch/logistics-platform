"use strict";
/**
 * Driver field view — thumb-first, one primary action per state.
 * Offline model unchanged: every mutation carries a client
 * Idempotency-Key; offline actions queue in localStorage and replay
 * in order; server deduplication means no double delivery and no
 * double COD. Server rejections surface as conflicts, never vanish.
 * Last task list is cached for offline viewing, cleared on logout.
 * Design: docs/UX.md.
 */
const { $, esc, icon, money, num, ago, when, dateOnly, initials, chip, api,
  toast, emptyState, errorState, skeletonRows, wireRetry, busy, fieldError,
  clearFieldErrors, confirmDialog, promptDialog, trapTab } = window.UI;
const STATUS_AR = window.UI.STATUS_AR;
const QUEUE_KEY = "driverQueue.v1";
const CONFLICTS_KEY = "driverConflicts.v1";
const CACHE_KEY = "driverTodayCache.v1";
const ACTIVE = ["assigned", "picked_up", "in_transit", "failed"];
// Preset reasons carry the canonical reasonCode the API requires
// for failed/returned (G-10); free text becomes code "other".
const FAIL_REASONS = [
  { label: "العميل لا يرد", code: "customer_no_answer" },
  { label: "العميل غير موجود", code: "customer_unavailable" },
  { label: "العنوان غير مكتمل", code: "address_incomplete" },
  { label: "العنوان خاطئ", code: "address_incorrect" },
  { label: "تعذّر الوصول للعنوان", code: "access_blocked" },
  { label: "رفض العميل الدفع", code: "payment_refused" },
];
const RETURN_REASONS = [
  { label: "رفض العميل الاستلام", code: "customer_refused" },
  { label: "العميل غير موجود", code: "customer_unavailable" },
  { label: "العنوان خاطئ", code: "address_incorrect" },
  { label: "تلف أو نقص في الطلب", code: "damaged_goods" },
  { label: "صنف خاطئ", code: "wrong_item" },
];

let me = null;
let today = null; // {driver, location, cod, orders}
let watchId = null;
let fromCache = false;

document.querySelectorAll("[data-icon]").forEach((el) => {
  el.innerHTML = icon(el.getAttribute("data-icon"));
});
$("refreshBtn").innerHTML = icon("refresh");
$("logoutBtn").innerHTML = icon("logout");
document.querySelector('[data-kpi-label="tasks"]').innerHTML =
  icon("box") + "مهام متبقية اليوم";
document.querySelector('[data-kpi-label="cash"]').innerHTML =
  icon("cash") + "نقد بيدي الآن";

function newIdempotencyKey() {
  return crypto.randomUUID ? crypto.randomUUID()
    : "k-" + Date.now() + "-" + Math.random().toString(36).slice(2);
}

/* ================= offline queue ================= */
function loadJson(key, fallback) {
  try { return JSON.parse(localStorage.getItem(key)) ?? fallback; }
  catch { return fallback; }
}
function saveJson(key, value) {
  try { localStorage.setItem(key, JSON.stringify(value)); return true; }
  catch { return false; }
}
const loadQueue = () => loadJson(QUEUE_KEY, []);
const saveQueue = (q) => saveJson(QUEUE_KEY, q);

function renderQueueState() {
  const queue = loadQueue();
  const conflicts = loadJson(CONFLICTS_KEY, []);
  $("queueBanner").innerHTML = queue.length
    ? '<div class="banner warn">' + icon("sync") +
      "<div><b>" + num(queue.length) + " إجراء بانتظار المزامنة.</b> " +
      esc(queue.map((a) => a.label).join("، ")) +
      ". ستُرسل تلقائيًا عند عودة الاتصال.</div>" +
      '<span class="spacer"></span>' +
      '<button class="btn secondary sm" id="syncBtn">مزامنة الآن</button></div>'
    : "";
  const syncBtn = $("syncBtn");
  if (syncBtn) syncBtn.onclick = () => syncQueue();
  $("conflictBanner").innerHTML = conflicts.length
    ? '<div class="banner err">' + icon("alert") +
      "<div><b>إجراءات لم تُقبل عند المزامنة — تواصل مع مديرك:</b><br>" +
      conflicts.map((c) => "• " + esc(c.label) + " — " + esc(c.error)).join("<br>") +
      '</div><span class="spacer"></span>' +
      '<button class="btn ghost sm" id="clearConflicts">فهمت</button></div>'
    : "";
  const clearBtn = $("clearConflicts");
  if (clearBtn) clearBtn.onclick = () => {
    localStorage.removeItem(CONFLICTS_KEY);
    renderQueueState();
  };
  $("offlineBanner").innerHTML = fromCache
    ? '<div class="banner warn">' + icon("wifiOff") +
      "<div><b>أنت دون اتصال.</b> هذه آخر مهام محفوظة على جهازك؛ " +
      "إجراءاتك تُحفظ وتُزامن لاحقًا.</div></div>"
    : "";
}

/**
 * Sends a driver mutation now, or queues it when offline.
 * Returns "sent" | "queued". Definitive server rejections throw so
 * the driver sees the conflict immediately instead of queueing it.
 */
async function sendAction(label, path, body) {
  const action = { idempotencyKey: newIdempotencyKey(), path, body, label,
    queuedAt: new Date().toISOString() };
  try {
    await api("POST", path, body, { "idempotency-key": action.idempotencyKey });
    return "sent";
  } catch (error) {
    if (error.status !== undefined && error.status < 500) throw error;
    const queue = loadQueue();
    queue.push(action);
    if (!saveQueue(queue)) {
      throw new Error("تعذر حفظ الإجراء دون اتصال (مساحة الجهاز ممتلئة، " +
        "غالبًا بسبب صورة). ابقَ متصلًا وحاول مجددًا.");
    }
    renderQueueState();
    return "queued";
  }
}
let syncing = false;
async function syncQueue() {
  if (syncing || !me) return;
  syncing = true;
  try {
    let queue = loadQueue();
    while (queue.length) {
      const action = queue[0];
      try {
        await api("POST", action.path, action.body,
          { "idempotency-key": action.idempotencyKey });
      } catch (error) {
        if (error.status !== undefined && error.status < 500) {
          const conflicts = loadJson(CONFLICTS_KEY, []);
          conflicts.push({ label: action.label, error: error.message,
            at: new Date().toISOString() });
          saveJson(CONFLICTS_KEY, conflicts.slice(-20));
        } else {
          break; // still offline / server error: keep the queue
        }
      }
      queue = queue.slice(1);
      saveQueue(queue);
    }
  } finally {
    syncing = false;
    renderQueueState();
  }
  if (loadQueue().length === 0) await refreshToday(false);
}
window.addEventListener("online", () => { syncQueue(); });

/* ================= sheets ================= */
let sheetPrevFocus = null;
let sheetKeyHandler = null;
function closeSheet() {
  $("sheetRoot").innerHTML = "";
  if (sheetKeyHandler) {
    document.removeEventListener("keydown", sheetKeyHandler);
    sheetKeyHandler = null;
  }
  if (sheetPrevFocus && sheetPrevFocus.focus) sheetPrevFocus.focus();
  sheetPrevFocus = null;
}
function openSheet(html) {
  closeSheet();
  sheetPrevFocus = document.activeElement;
  $("sheetRoot").innerHTML =
    '<div class="sheet-wrap"><div class="sheet-backdrop" id="sheetBackdrop"></div>' +
    '<div class="sheet" role="dialog" aria-modal="true">' +
    '<div class="grab"></div>' + html + "</div></div>";
  $("sheetBackdrop").onclick = closeSheet;
  sheetKeyHandler = (e) => {
    if (e.key === "Escape") closeSheet();
    else trapTab(document.querySelector(".sheet"), e);
  };
  document.addEventListener("keydown", sheetKeyHandler);
  const first = document.querySelector(
    ".sheet button:not([disabled]), " +
    ".sheet input:not([type=file]):not([type=hidden]):not([disabled]), " +
    ".sheet select:not([disabled]), .sheet textarea:not([disabled])");
  if (first) first.focus();
  return document.querySelector(".sheet");
}
function reasonSheet({ title, sub, reasons, confirmText, danger }) {
  return new Promise((resolve) => {
    let selected = "";
    const sheet = openSheet(
      "<h2>" + esc(title) + "</h2>" +
      '<p class="muted u28">' + esc(sub) + "</p>" +
      '<div class="reason-grid">' +
      reasons.map((r) => '<button type="button" data-reason="' +
        esc(r.code) + '" data-label="' + esc(r.label) + '">' +
        esc(r.label) + "</button>").join("") +
      "</div>" +
      '<div class="field"><label for="reasonNote">سبب آخر أو ملاحظة</label>' +
      '<input id="reasonNote" maxlength="300" placeholder="اكتب هنا إن لم يناسبك أي سبب أعلاه"></div>' +
      '<div class="u29">' +
      '<button class="btn lg block' + (danger ? " danger" : "") +
      '" id="reasonConfirm" disabled>' + esc(confirmText) + "</button>" +
      '<button class="btn ghost block" id="reasonCancel">تراجع</button></div>');
    const confirmBtn = sheet.querySelector("#reasonConfirm");
    const note = sheet.querySelector("#reasonNote");
    const update = () => {
      confirmBtn.disabled = !(selected || note.value.trim());
    };
    sheet.querySelectorAll("[data-reason]").forEach((b) => {
      b.onclick = () => {
        selected = b.getAttribute("data-reason");
        sheet.querySelectorAll("[data-reason]").forEach((x) =>
          x.classList.toggle("selected", x === b));
        update();
      };
    });
    note.oninput = update;
    sheet.querySelector("#reasonCancel").onclick = () => {
      closeSheet(); resolve(null);
    };
    confirmBtn.onclick = () => {
      const text = note.value.trim();
      closeSheet();
      resolve(text
        ? { reasonCode: selected || "other", note: text }
        : { reasonCode: selected, note: null });
    };
  });
}

/* ================= task cards ================= */
function distanceText(order) {
  if (order.distanceMeters == null) return "";
  const km = order.distanceMeters / 1000;
  return " · على بعد " +
    (km < 1 ? num(order.distanceMeters) + " م" : num(Math.round(km * 10) / 10) + " كم");
}
function taskCard(order, isNext) {
  const items = order.items.map((i) =>
    esc(i.description) + " ×" + num(i.quantity)).join("، ");
  const callBtn = '<a class="btn secondary" href="tel:' +
    esc(order.customerPhone) + '">' + icon("phone") + "اتصال</a>";
  const navBtn = '<a class="btn secondary" target="_blank" rel="noopener" href="' +
    esc(order.navigationUrl) + '">' + icon("nav") + "ملاحة</a>";
  const pickupNavBtn = '<a class="btn secondary" target="_blank" rel="noopener" href="' +
    esc(order.pickupNavigationUrl) + '">' + icon("nav") + "ملاحة للاستلام</a>";
  let actions = "";
  if (order.status === "assigned") {
    actions = '<div class="pair">' + callBtn + pickupNavBtn + "</div>" +
      '<button class="btn primary-action" data-act="picked_up" data-id="' +
      esc(order.id) + '">استلمت الطلب من المتجر</button>';
  } else if (order.status === "picked_up") {
    actions = '<div class="pair">' + callBtn + navBtn + "</div>" +
      '<button class="btn primary-action" data-act="in_transit" data-id="' +
      esc(order.id) + '">بدأت التوصيل للعميل</button>';
  } else if (order.status === "in_transit") {
    actions = '<div class="pair">' + callBtn + navBtn + "</div>" +
      '<button class="btn primary-action" data-act="deliver" data-id="' +
      esc(order.id) + '">' + icon("check") + "تأكيد التسليم</button>" +
      '<div class="pair">' +
      '<button class="btn secondary" data-act="failed" data-id="' +
      esc(order.id) + '">تعذّر التسليم</button>' +
      '<button class="btn danger-ghost" data-act="return" data-id="' +
      esc(order.id) + '">إرجاع للمتجر</button></div>';
  } else if (order.status === "failed") {
    actions = '<div class="pair">' + callBtn + navBtn + "</div>" +
      '<button class="btn primary-action" data-act="in_transit" data-id="' +
      esc(order.id) + '">محاولة تسليم أخرى</button>' +
      '<button class="btn danger-ghost" data-act="return" data-id="' +
      esc(order.id) + '">إرجاع للمتجر</button>';
  }
  return '<article class="task-card' + (isNext ? " next" : "") + '">' +
    '<div class="task-head"><div>' +
    '<h3 class="u15">' + esc(order.customerName) + "</h3>" +
    '<div class="task-meta ltr">' + esc(order.customerPhone) + "</div></div>" +
    '<span class="u30"></span>' + chip(order.status) + "</div>" +
    '<div class="task-addr">' + esc(order.dropoffAddress) +
    '<span class="muted u31">' +
    esc(distanceText(order)) + "</span></div>" +
    '<div class="task-meta">' + items +
    (order.externalRef
      ? ' · مرجع المتجر <span class="ltr">' + esc(order.externalRef) + "</span>"
      : "") + "</div>" +
    (order.codAmountMinor > 0
      ? '<div class="task-cod"><span>حصّل من العميل</span>' +
        '<span class="amount">' + money(order.codAmountMinor) + "</span></div>"
      : '<div class="task-meta u19">مدفوع مسبقًا — لا تحصيل عند التسليم.</div>') +
    (actions ? '<div class="task-actions">' + actions + "</div>" : "") +
    "</article>";
}
function renderToday() {
  const loggedIn = !!me;
  $("loginView").classList.toggle("hidden", loggedIn);
  $("shiftView").classList.toggle("hidden", !loggedIn);
  if (!loggedIn) return;
  $("driverName").textContent = me.name;
  $("driverAvatar").textContent = initials(me.name);
  if (!today) {
    $("ordersList").innerHTML = skeletonRows(4);
    return;
  }
  const active = today.orders.filter((o) => ACTIVE.includes(o.status));
  const done = today.orders.filter((o) => !ACTIVE.includes(o.status));
  $("driverSub").textContent =
    (me.merchantName ? me.merchantName + " · " : "") +
    (active.length
      ? num(active.length) + " مهمة متبقية"
      : "أنجزت مهام اليوم") +
    (done.length ? " · " + num(done.length) + " انتهت" : "");
  $("kpiTasks").textContent = num(active.length);
  $("kpiCash").textContent = today.cod
    ? money(today.cod.outstandingMinor) : "—";
  $("sharingToggle").checked = today.driver.locationSharing === true;
  $("ordersList").innerHTML = active.length
    ? active.map((o, i) => taskCard(o, i === 0)).join("")
    : '<div class="card">' + emptyState({
        icon: "check", title: "لا مهام متبقية",
        body: done.length
          ? "أنجزت كل مهامك المسندة اليوم. أحسنت."
          : "لم تُسند إليك مهام بعد. ستظهر هنا فور إسنادها.",
      }) + "</div>";
  $("doneSection").innerHTML = done.length
    ? '<h3 class="u32">انتهت اليوم (' +
      num(done.length) + ')</h3><div class="done-list">' +
      done.map((o) => taskCard(o, false)).join("") + "</div>"
    : "";
  document.querySelectorAll("[data-act]").forEach((btn) => {
    btn.onclick = () =>
      orderAction(btn.getAttribute("data-act"), btn.getAttribute("data-id"), btn);
  });
  renderQueueState();
}
async function refreshToday(showErrors = true) {
  try {
    today = await api("GET", "/driver/today");
    fromCache = false;
    saveJson(CACHE_KEY, today);
    renderToday();
    loadDriverExtras();
    updateLocationSharing();
  } catch (error) {
    const cached = loadJson(CACHE_KEY, null);
    if (cached && error.status === undefined) {
      today = cached;
      fromCache = true;
      renderToday();
    } else if (showErrors) {
      toast(error.message, false);
    }
  }
}

/* ================= delivery sheet ================= */
function photoToBase64(file) {
  return new Promise((resolve, reject) => {
    const img = new Image();
    const url = URL.createObjectURL(file);
    img.onload = () => {
      URL.revokeObjectURL(url);
      const scale = Math.min(1, 1280 / Math.max(img.width, img.height));
      const canvas = document.createElement("canvas");
      canvas.width = Math.round(img.width * scale);
      canvas.height = Math.round(img.height * scale);
      canvas.getContext("2d").drawImage(img, 0, 0, canvas.width, canvas.height);
      const dataUrl = canvas.toDataURL("image/jpeg", 0.8);
      resolve({ photoBase64: dataUrl.split(",")[1],
        photoContentType: "image/jpeg" });
    };
    img.onerror = () => {
      URL.revokeObjectURL(url);
      reject(new Error("تعذّر قراءة الصورة. التقطها من جديد."));
    };
    img.src = url;
  });
}
function deliverSheet(order) {
  return new Promise((resolve) => {
    const sheet = openSheet(
      "<h2>تسليم طلب " + esc(order.customerName) + "</h2>" +
      '<p class="muted u28">' + esc(order.dropoffAddress) + "</p>" +
      '<div class="field u24">' +
      '<label for="deliverCode">رمز تأكيد العميل</label>' +
      '<input class="code-input" id="deliverCode" inputmode="numeric" dir="ltr" ' +
      'maxlength="32" placeholder="------" autocomplete="one-time-code">' +
      '<div class="hint">اطلبه من العميل عند الباب. أو صوّر إثبات التسليم بدلًا منه.</div></div>' +
      '<label class="photo-drop" id="photoDrop">' + icon("camera") +
      '<div class="u33" id="photoLabel">التقاط صورة إثبات</div>' +
      '<div class="muted">باب العميل أو الطلب بيد المستلم</div>' +
      '<input type="file" id="deliverPhoto" accept="image/*" capture="environment"></label>' +
      (order.codAmountMinor > 0
        ? '<div class="field u24">' +
          '<label for="deliverCod">المبلغ المحصّل فعليًا (ريال)</label>' +
          '<input id="deliverCod" type="number" min="0" step="0.01" value="' +
          (order.codAmountMinor / 100) + '">' +
          '<div class="hint">المطلوب تحصيله ' + money(order.codAmountMinor) +
          ". إن دفع العميل أقل، عدّل المبلغ وسيُسجل الباقي مستحقًا.</div></div>" +
          '<div id="partialWarn"></div>'
        : "") +
      '<div class="u34">' +
      '<button class="btn lg block" id="deliverConfirm">' + icon("check") +
      "تأكيد التسليم</button>" +
      '<button class="btn ghost block" id="deliverCancel">تراجع</button></div>');
    const photoInput = sheet.querySelector("#deliverPhoto");
    photoInput.onchange = () => {
      const has = photoInput.files.length > 0;
      sheet.querySelector("#photoDrop").classList.toggle("has-photo", has);
      sheet.querySelector("#photoLabel").textContent = has
        ? "أُلتقطت الصورة — اضغط لاستبدالها" : "التقاط صورة إثبات";
    };
    const codInput = sheet.querySelector("#deliverCod");
    const warnPartial = () => {
      if (!codInput) return;
      const collected = Math.round(parseFloat(codInput.value || "0") * 100);
      sheet.querySelector("#partialWarn").innerHTML =
        collected < order.codAmountMinor
          ? '<div class="banner warn u35">' + icon("alert") +
            "<div>تحصيل جزئي: سيبقى على العميل <b>" +
            money(order.codAmountMinor - collected) +
            "</b> مستحقًا مسجلًا. تأكد قبل المتابعة.</div></div>"
          : "";
    };
    if (codInput) codInput.oninput = warnPartial;
    sheet.querySelector("#deliverCancel").onclick = () => {
      closeSheet(); resolve(null);
    };
    sheet.querySelector("#deliverConfirm").onclick = async (e) => {
      const code = sheet.querySelector("#deliverCode").value.trim();
      const photoFile = photoInput.files[0];
      if (!code && !photoFile) {
        toast("أدخل رمز تأكيد العميل أو التقط صورة إثبات.", false);
        sheet.querySelector("#deliverCode").focus();
        return;
      }
      await busy(e.currentTarget, async () => {
        try {
          const proof = code
            ? { type: "confirmation_code", code }
            : { type: "photo", ...(await photoToBase64(photoFile)) };
          const body = { proof };
          if (order.codAmountMinor > 0) {
            const collected = Math.round(
              parseFloat(codInput.value || "0") * 100);
            body.collectedMinor = collected;
            if (collected < order.codAmountMinor) body.allowPartial = true;
          }
          closeSheet();
          resolve(body);
        } catch (err) { toast(err.message, false); }
      });
    };
  });
}

async function orderAction(act, orderId, btn) {
  const order = today.orders.find((o) => o.id === orderId);
  if (!order) return;
  const base = "/merchants/" + encodeURIComponent(today.driver.merchantId) +
    "/orders/" + encodeURIComponent(orderId);
  try {
    let result;
    if (act === "deliver") {
      const body = await deliverSheet(order);
      if (!body) return;
      result = await sendAction("تسليم — " + order.customerName,
        base + "/deliver", body);
    } else if (act === "failed") {
      const reason = await reasonSheet({
        title: "تعذّر تسليم طلب " + order.customerName,
        sub: "اختر السبب؛ سيصل مديرك فورًا ليقرر الخطوة التالية.",
        reasons: FAIL_REASONS,
        confirmText: "تسجيل التعذّر",
      });
      if (!reason) return;
      result = await sendAction("تعذّر تسليم — " + order.customerName,
        base + "/status",
        { to: "failed", reasonCode: reason.reasonCode, note: reason.note });
    } else if (act === "return") {
      const reason = await reasonSheet({
        title: "إرجاع طلب " + order.customerName + " للمتجر",
        sub: "أعد الطلب فعليًا للمتجر؛ سيؤكد المدير استلامه هناك.",
        reasons: RETURN_REASONS,
        confirmText: "تسجيل المرتجع",
        danger: true,
      });
      if (!reason) return;
      result = await sendAction("إرجاع — " + order.customerName,
        base + "/return",
        { reasonCode: reason.reasonCode, note: reason.note });
    } else {
      const labels = { picked_up: "استلام", in_transit: "بدء توصيل" };
      result = await busy(btn, () => sendAction(
        (labels[act] || act) + " — " + order.customerName,
        base + "/status", { to: act }));
    }
    toast(result === "queued"
      ? "حُفظ الإجراء وسيُزامن عند عودة الاتصال."
      : "تم تحديث الطلب.");
    await refreshToday(false);
  } catch (error) {
    toast(error.message, false);
  }
}

/* ================= earnings & handover acknowledgement ============ */
const EARN_KIND_AR = { delivery: "تسليم",
  failed_attempt: "محاولة تعذّرت", return: "إرجاع" };
const ACK_AR = { pending: "بانتظار إقرارك",
  acknowledged: "أقررت به", disputed: "اعترضت عليه" };
const ACK_CLASS = { pending: "new", acknowledged: "done",
  disputed: "problem" };
const dateStr = (d) => d.getFullYear() + "-" +
  String(d.getMonth() + 1).padStart(2, "0") + "-" +
  String(d.getDate()).padStart(2, "0");
let earnFrom = (() => {
  const d = new Date();
  return dateStr(new Date(d.getFullYear(), d.getMonth(), 1));
})();
let earnTo = dateStr(new Date());
const driverBase = () => "/merchants/" +
  encodeURIComponent(today.driver.merchantId);

function loadDriverExtras() {
  loadEarnings();
  loadDriverHandovers();
}

async function loadEarnings() {
  const el = $("earningsBody");
  if (!el || !today) return;
  el.innerHTML =
    '<div class="u7">' +
    '<input type="date" id="earnFrom" class="u49" aria-label="من تاريخ" value="' +
    esc(earnFrom) + '">' +
    '<input type="date" id="earnTo" class="u49" aria-label="إلى تاريخ" value="' +
    esc(earnTo) + '">' +
    '<button class="btn secondary" id="earnBtn">عرض</button></div>' +
    '<div id="earnOut" class="u6">' + skeletonRows(3) + "</div>";
  $("earnBtn").onclick = () => {
    earnFrom = $("earnFrom").value;
    earnTo = $("earnTo").value;
    loadEarnings();
  };
  const out = $("earnOut");
  if (!earnFrom || !earnTo || earnTo < earnFrom) {
    out.innerHTML = errorState("اختر فترة صحيحة: النهاية بعد البداية.");
    wireRetry(out, loadEarnings);
    return;
  }
  try {
    const from = new Date(earnFrom + "T00:00:00").toISOString();
    const to = new Date(
      new Date(earnTo + "T00:00:00").getTime() + 86400000).toISOString();
    const { statement: st } = await api("GET",
      driverBase() + "/drivers/" + encodeURIComponent(today.driver.id) +
      "/pay-statement?from=" + encodeURIComponent(from) +
      "&to=" + encodeURIComponent(to));
    const stat = (label, value) =>
      '<div class="kpi"><span class="k-label">' + esc(label) + "</span>" +
      '<span class="k-value u50">' + esc(value) + "</span></div>";
    out.innerHTML =
      '<div class="stat-grid">' +
      stat("إجمالي أجرك", money(st.totalPayMinor)) +
      stat("تسليمات (" + num(st.deliveries) + ")", money(st.deliveryPayMinor)) +
      stat("عمولة التحصيل", money(st.commissionMinor)) +
      stat("محاولات متعذرة (" + num(st.failedAttempts) + ")",
        money(st.failedAttemptPayMinor)) +
      stat("مرتجعات (" + num(st.returns) + ")", money(st.returnPayMinor)) +
      "</div>" +
      (st.lines.length
        ? '<div class="list-rows">' + st.lines.map((l) =>
            '<div class="list-row"><div><b>' +
            esc(EARN_KIND_AR[l.kind] || l.kind) + "</b>" +
            '<div class="cell-sub">' + esc(when(l.at)) +
            (l.commissionMinor
              ? " · منها عمولة " + money(l.commissionMinor) : "") +
            '</div></div><span class="spacer"></span>' +
            '<span class="money">' + money(l.amountMinor) +
            "</span></div>").join("") + "</div>"
        : emptyState({ icon: "cash", title: "لا أجور في هذه الفترة",
            body: "يُسجل أجرك عند كل تسليم أو محاولة متعذرة أو إرجاع " +
              "إذا فعّل متجرك سياسة التسعير." }));
  } catch (err) {
    out.innerHTML = errorState(err.message);
    wireRetry(out, loadEarnings);
  }
}

async function loadDriverHandovers() {
  const el = $("handoversBody");
  if (!el || !today) return;
  el.innerHTML = skeletonRows(3);
  try {
    const { handovers } = await api("GET", driverBase() + "/handovers");
    const sorted = [...handovers].sort((a, b) =>
      String(b.at).localeCompare(String(a.at)));
    el.innerHTML = sorted.length
      ? '<div class="list-rows">' + sorted.slice(0, 20).map((h) => {
          const status = h.ackStatus || "pending";
          return '<div class="list-row"><div>' +
            '<span class="money">' + money(h.amountMinor) + "</span> " +
            '<span class="chip ' + (ACK_CLASS[status] || "neutral") + '">' +
            esc(ACK_AR[status] || status) + "</span>" +
            '<div class="cell-sub">' + esc(when(h.at)) +
            (h.note ? " · " + esc(h.note) : "") + "</div>" +
            (status === "disputed" && h.disputeReason
              ? '<div class="cell-sub">سبب اعتراضك: ' +
                esc(h.disputeReason) + "</div>" : "") +
            (h.disputeResolutionNote
              ? '<div class="cell-sub">حلّ المدير: ' +
                esc(h.disputeResolutionNote) + "</div>" : "") +
            '</div><span class="spacer"></span>' +
            (status !== "acknowledged"
              ? '<span class="row-actions">' +
                '<button class="btn sm" data-ack="' + esc(h.id) + '">' +
                (status === "disputed" ? "سحب الاعتراض والإقرار" : "إقرار") +
                "</button>" +
                (status === "pending"
                  ? '<button class="btn danger-ghost sm" data-dispute="' +
                    esc(h.id) + '">اعتراض</button>' : "") +
                "</span>"
              : "") +
            "</div>";
        }).join("") + "</div>"
      : emptyState({ icon: "cash", title: "لا تسليمات نقد بعد",
          body: "حين يستلم المتجر نقدًا منك سيظهر هنا لتقرّ به." });
    el.querySelectorAll("[data-ack]").forEach((b) => {
      b.onclick = () => acknowledgeHandover(
        sorted.find((h) => h.id === b.getAttribute("data-ack")), b);
    });
    el.querySelectorAll("[data-dispute]").forEach((b) => {
      b.onclick = () => disputeHandover(
        sorted.find((h) => h.id === b.getAttribute("data-dispute")));
    });
  } catch (err) {
    el.innerHTML = errorState(err.message);
    wireRetry(el, loadDriverHandovers);
  }
}
async function acknowledgeHandover(handover, btn) {
  if (!handover) return;
  if (!await confirmDialog({
    title: "الإقرار بتسليم " + money(handover.amountMinor) + "؟",
    body: "تؤكد أنك سلّمت هذا المبلغ للمتجر بتاريخ " +
      dateOnly(handover.at) + ".",
    confirmText: "نعم، أقرّ بالتسليم",
  })) return;
  await busy(btn, async () => {
    try {
      await api("POST",
        driverBase() + "/handovers/" + encodeURIComponent(handover.id) +
        "/acknowledge", {});
      toast("أقررت بالتسليم.");
      loadDriverHandovers();
    } catch (err) { toast(err.message, false); }
  });
}
async function disputeHandover(handover) {
  if (!handover) return;
  const reason = await promptDialog({
    title: "الاعتراض على تسليم " + money(handover.amountMinor),
    label: "سبب الاعتراض (يصل مديرك)",
    placeholder: "مثال: سلّمت مبلغًا أكبر من المسجل",
    confirmText: "إرسال الاعتراض", multiline: true,
  });
  if (!reason) return;
  try {
    await api("POST",
      driverBase() + "/handovers/" + encodeURIComponent(handover.id) +
      "/dispute", { reason });
    toast("سُجل اعتراضك؛ سيراجعه مديرك.");
    loadDriverHandovers();
  } catch (err) { toast(err.message, false); }
}

/* ================= location sharing (opt-in) ================= */
function stopLocationWatch() {
  if (watchId !== null && navigator.geolocation) {
    navigator.geolocation.clearWatch(watchId);
  }
  watchId = null;
}
function updateLocationSharing() {
  const enabled = today && today.driver.locationSharing === true;
  if (!enabled) {
    stopLocationWatch();
    $("locationState").textContent = "مشاركة الموقع متوقفة.";
    return;
  }
  if (!navigator.geolocation) {
    $("locationState").textContent = "جهازك لا يدعم تحديد الموقع من المتصفح.";
    return;
  }
  $("locationState").textContent =
    "المشاركة مفعّلة أثناء فتح هذه الصفحة. آخر موقع فقط يُحفظ، لا سجل تنقّل.";
  let lastSent = 0;
  const send = (pos) => {
    const now = Date.now();
    if (now - lastSent < 25000) return;
    lastSent = now;
    api("POST", "/driver/location", {
      lat: pos.coords.latitude, lng: pos.coords.longitude,
    }).catch(() => { /* dropped offline; next fix retries */ });
  };
  stopLocationWatch();
  watchId = navigator.geolocation.watchPosition(send, (error) => {
    $("locationState").textContent = "تعذّر الحصول على الموقع: " + error.message;
  }, { enableHighAccuracy: false, maximumAge: 30000, timeout: 20000 });
}
$("sharingToggle").onchange = async (event) => {
  const enabled = event.target.checked;
  try {
    const data = await api("POST", "/driver/location-sharing", { enabled });
    if (today) today.driver.locationSharing = data.locationSharing;
    toast(enabled ? "فُعّلت مشاركة الموقع." : "أُوقفت مشاركة الموقع.");
    updateLocationSharing();
  } catch (error) {
    event.target.checked = !enabled;
    toast(error.message, false);
  }
};

/* ================= auth ================= */
async function refreshMe() {
  try { me = (await api("GET", "/me")).user; }
  catch { me = null; }
  if (me && me.role !== "driver") {
    toast("هذا الحساب ليس مندوبًا. استخدم لوحة التحكم الرئيسية.", false);
    me = null;
  }
  renderToday();
  if (me) { await refreshToday(); await syncQueue(); }
}
$("loginForm").onsubmit = async (e) => {
  e.preventDefault();
  clearFieldErrors($("loginForm"));
  if (!$("loginEmail").value.trim()) {
    return fieldError("loginEmail", "أدخل بريدك الإلكتروني.");
  }
  if (!$("loginPassword").value) {
    return fieldError("loginPassword", "أدخل كلمة المرور.");
  }
  await busy($("passwordLoginBtn"), async () => {
    try {
      me = (await api("POST", "/login", {
        email: $("loginEmail").value.trim(),
        password: $("loginPassword").value,
      })).user;
      toast("أهلًا " + me.name + ".");
      await refreshMe();
    } catch (err) { toast(err.message, false); }
  });
};
$("keyLoginBtn").onclick = async () => {
  if (!$("accessKey").value.trim()) {
    return fieldError("accessKey", "الصق مفتاح الوصول.");
  }
  await busy($("keyLoginBtn"), async () => {
    try {
      me = (await api("POST", "/login",
        { accessKey: $("accessKey").value.trim() })).user;
      toast("أهلًا " + me.name + ".");
      await refreshMe();
    } catch (err) { toast(err.message, false); }
  });
};
$("logoutBtn").onclick = async () => {
  try { await api("POST", "/logout", {}); } catch {}
  me = null; today = null; fromCache = false;
  $("earningsBody").innerHTML = "";
  $("handoversBody").innerHTML = "";
  stopLocationWatch();
  localStorage.removeItem(CACHE_KEY);
  renderToday();
};
$("refreshBtn").onclick = async (e) => {
  await busy(e.currentTarget, async () => {
    await refreshToday();
    await syncQueue();
  });
};
setInterval(() => { if (me && loadQueue().length) syncQueue(); }, 60000);
refreshMe();
