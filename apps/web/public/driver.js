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
const { $, esc, icon, money, num, ago, when, dateOnly, initials, api,
  toast, emptyState, skeletonRows, wireRetry, busy, fieldError,
  clearFieldErrors, confirmDialog, promptDialog, trapTab } = window.UI;
/* Bilingual via window.I18N (i18n.js). Status labels come from
   the dictionary, not ui.js STATUS_AR (Arabic-only, shared with
   the merchant dashboard); money/number/date helpers stay. */
const { t } = window.I18N;
const STATUS_CLASS = window.UI.STATUS_CLASS;
const statusChip = (status) =>
  '<span class="chip ' + (STATUS_CLASS[status] || "neutral") + '">' +
  esc(window.I18N.dictionaries.ar["status." + status]
    ? t("status." + status) : status) + "</span>";
/* ui.js errorState/dialog chrome is Arabic-only; local versions
   keep every visible string in the dictionary. */
const errorState = (message) =>
  '<div class="error-box">' + icon("alert") +
  "<div><b>" + esc(t("common.loadFailed")) + "</b> " + esc(message) +
  '</div><button class="btn secondary sm" data-retry>' +
  esc(t("common.retry")) + "</button></div>";
function localizeDialog() {
  const cancel = document.getElementById("dlgNo");
  if (cancel) cancel.textContent = t("common.cancel");
  const err = document.getElementById("dlgError");
  if (err) err.textContent = t("common.requiredField");
}
const QUEUE_KEY = "driverQueue.v1";
const CONFLICTS_KEY = "driverConflicts.v1";
const CACHE_KEY = "driverTodayCache.v1";
const ACTIVE = ["assigned", "picked_up", "in_transit", "failed"];
// Preset reasons carry the canonical reasonCode the API requires
// for failed/returned (G-10); free text becomes code "other".
/* Canonical reason codes; labels via t("reason." + code). */
const FAIL_REASONS = ["customer_no_answer", "customer_unavailable",
  "address_incomplete", "address_incorrect", "access_blocked",
  "payment_refused"];
const RETURN_REASONS = ["customer_refused", "customer_unavailable",
  "address_incorrect", "damaged_goods", "wrong_item"];

let me = null;
let today = null; // {driver, location, cod, orders}
let watchId = null;
let fromCache = false;

document.querySelectorAll("[data-icon]").forEach((el) => {
  el.innerHTML = icon(el.getAttribute("data-icon"));
});
$("refreshBtn").innerHTML = icon("refresh");
$("logoutBtn").innerHTML = icon("logout");
function renderKpiLabels() {
  document.querySelector('[data-kpi-label="tasks"]').innerHTML =
    icon("box") + esc(t("driver.kpiTasks"));
  document.querySelector('[data-kpi-label="cash"]').innerHTML =
    icon("cash") + esc(t("driver.kpiCash"));
}
renderKpiLabels();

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
      "<div><b>" + esc(t("queue.pending", { count: num(queue.length) })) +
      "</b> " + esc(queue.map((a) => a.label).join(t("common.listSep"))) +
      ". " + esc(t("queue.willSend")) + "</div>" +
      '<span class="spacer"></span>' +
      '<button class="btn secondary sm" id="syncBtn">' +
      esc(t("queue.syncNow")) + "</button></div>"
    : "";
  const syncBtn = $("syncBtn");
  if (syncBtn) syncBtn.onclick = () => syncQueue();
  $("conflictBanner").innerHTML = conflicts.length
    ? '<div class="banner err">' + icon("alert") +
      "<div><b>" + esc(t("queue.conflictsTitle")) + "</b><br>" +
      conflicts.map((c) => "• " + esc(c.label) + " — " + esc(c.error)).join("<br>") +
      '</div><span class="spacer"></span>' +
      '<button class="btn ghost sm" id="clearConflicts">' +
      esc(t("common.understood")) + "</button></div>"
    : "";
  const clearBtn = $("clearConflicts");
  if (clearBtn) clearBtn.onclick = () => {
    localStorage.removeItem(CONFLICTS_KEY);
    renderQueueState();
  };
  $("offlineBanner").innerHTML = fromCache
    ? '<div class="banner warn">' + icon("wifiOff") +
      "<div><b>" + esc(t("offline.title")) + "</b> " +
      esc(t("offline.body")) + "</div></div>"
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
      throw new Error(t("queue.saveFailed"));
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
      reasons.map((code) => '<button type="button" data-reason="' +
        esc(code) + '">' + esc(t("reason." + code)) +
        "</button>").join("") +
      "</div>" +
      '<div class="field"><label for="reasonNote">' +
      esc(t("reason.otherLabel")) + "</label>" +
      '<input id="reasonNote" maxlength="300" placeholder="' +
      esc(t("reason.otherPlaceholder")) + '"></div>' +
      '<div class="u29">' +
      '<button class="btn lg block' + (danger ? " danger" : "") +
      '" id="reasonConfirm" disabled>' + esc(confirmText) + "</button>" +
      '<button class="btn ghost block" id="reasonCancel">' +
      esc(t("common.back")) + "</button></div>");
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
  return km < 1
    ? t("task.distanceM", { distance: num(order.distanceMeters) })
    : t("task.distanceKm", { distance: num(Math.round(km * 10) / 10) });
}
function taskCard(order, isNext) {
  const items = order.items.map((i) =>
    esc(i.description) + " ×" + num(i.quantity)).join(t("common.listSep"));
  const callBtn = '<a class="btn secondary" href="tel:' +
    esc(order.customerPhone) + '">' + icon("phone") +
    esc(t("task.call")) + "</a>";
  const navBtn = '<a class="btn secondary" target="_blank" rel="noopener" href="' +
    esc(order.navigationUrl) + '">' + icon("nav") +
    esc(t("task.navigate")) + "</a>";
  const pickupNavBtn = '<a class="btn secondary" target="_blank" rel="noopener" href="' +
    esc(order.pickupNavigationUrl) + '">' + icon("nav") +
    esc(t("task.navigatePickup")) + "</a>";
  let actions = "";
  if (order.status === "assigned") {
    actions = '<div class="pair">' + callBtn + pickupNavBtn + "</div>" +
      '<button class="btn primary-action" data-act="picked_up" data-id="' +
      esc(order.id) + '">' + esc(t("task.pickedUpBtn")) + "</button>";
  } else if (order.status === "picked_up") {
    actions = '<div class="pair">' + callBtn + navBtn + "</div>" +
      '<button class="btn primary-action" data-act="in_transit" data-id="' +
      esc(order.id) + '">' + esc(t("task.startDeliveryBtn")) + "</button>";
  } else if (order.status === "in_transit") {
    actions = '<div class="pair">' + callBtn + navBtn + "</div>" +
      '<button class="btn primary-action" data-act="deliver" data-id="' +
      esc(order.id) + '">' + icon("check") +
      esc(t("task.confirmDeliveryBtn")) + "</button>" +
      '<div class="pair">' +
      '<button class="btn secondary" data-act="failed" data-id="' +
      esc(order.id) + '">' + esc(t("task.failedBtn")) + "</button>" +
      '<button class="btn danger-ghost" data-act="return" data-id="' +
      esc(order.id) + '">' + esc(t("task.returnBtn")) + "</button></div>";
  } else if (order.status === "failed") {
    actions = '<div class="pair">' + callBtn + navBtn + "</div>" +
      '<button class="btn primary-action" data-act="in_transit" data-id="' +
      esc(order.id) + '">' + esc(t("task.retryBtn")) + "</button>" +
      '<button class="btn danger-ghost" data-act="return" data-id="' +
      esc(order.id) + '">' + esc(t("task.returnBtn")) + "</button>";
  }
  return '<article class="task-card' + (isNext ? " next" : "") + '">' +
    '<div class="task-head"><div>' +
    '<h3 class="u15">' + esc(order.customerName) + "</h3>" +
    '<div class="task-meta ltr">' + esc(order.customerPhone) + "</div></div>" +
    '<span class="u30"></span>' + statusChip(order.status) + "</div>" +
    '<div class="task-addr">' + esc(order.dropoffAddress) +
    '<span class="muted u31">' +
    esc(distanceText(order)) + "</span></div>" +
    '<div class="task-meta">' + items +
    (order.externalRef
      ? " · " + esc(t("task.storeRef")) +
        ' <span class="ltr">' + esc(order.externalRef) + "</span>"
      : "") + "</div>" +
    (order.codAmountMinor > 0
      ? '<div class="task-cod"><span>' + esc(t("task.collectFromCustomer")) +
        "</span>" +
        '<span class="amount">' + money(order.codAmountMinor) + "</span></div>"
      : '<div class="task-meta u19">' + esc(t("task.prepaidNoCollect")) +
        "</div>") +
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
      ? t("driver.tasksRemaining", { count: num(active.length) })
      : t("driver.dayDone")) +
    (done.length
      ? " · " + t("driver.doneCount", { count: num(done.length) }) : "");
  $("kpiTasks").textContent = num(active.length);
  $("kpiCash").textContent = today.cod
    ? money(today.cod.outstandingMinor) : "—";
  $("sharingToggle").checked = today.driver.locationSharing === true;
  $("ordersList").innerHTML = active.length
    ? active.map((o, i) => taskCard(o, i === 0)).join("")
    : '<div class="card">' + emptyState({
        icon: "check", title: t("driver.noTasksTitle"),
        body: done.length
          ? t("driver.noTasksDoneBody")
          : t("driver.noTasksNoneBody"),
      }) + "</div>";
  $("doneSection").innerHTML = done.length
    ? '<h3 class="u32">' +
      esc(t("driver.doneToday", { count: num(done.length) })) +
      '</h3><div class="done-list">' +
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
      reject(new Error(t("deliver.photoReadError")));
    };
    img.src = url;
  });
}
function deliverSheet(order) {
  return new Promise((resolve) => {
    const sheet = openSheet(
      "<h2>" + esc(t("deliver.title", { name: order.customerName })) +
      "</h2>" +
      '<p class="muted u28">' + esc(order.dropoffAddress) + "</p>" +
      '<div class="field u24">' +
      '<label for="deliverCode">' + esc(t("deliver.codeLabel")) +
      "</label>" +
      '<input class="code-input" id="deliverCode" inputmode="numeric" dir="ltr" ' +
      'maxlength="32" placeholder="------" autocomplete="one-time-code">' +
      '<div class="hint">' + esc(t("deliver.codeHint")) + "</div></div>" +
      '<label class="photo-drop" id="photoDrop">' + icon("camera") +
      '<div class="u33" id="photoLabel">' + esc(t("deliver.photoLabel")) +
      "</div>" +
      '<div class="muted">' + esc(t("deliver.photoHint")) + "</div>" +
      '<input type="file" id="deliverPhoto" accept="image/*" capture="environment"></label>' +
      (order.codAmountMinor > 0
        ? '<div class="field u24">' +
          '<label for="deliverCod">' + esc(t("deliver.codLabel")) +
          "</label>" +
          '<input id="deliverCod" type="number" min="0" step="0.01" value="' +
          (order.codAmountMinor / 100) + '">' +
          '<div class="hint">' +
          esc(t("deliver.codHint", { amount: money(order.codAmountMinor) })) +
          "</div></div>" +
          '<div id="partialWarn"></div>'
        : "") +
      '<div class="u34">' +
      '<button class="btn lg block" id="deliverConfirm">' + icon("check") +
      esc(t("deliver.confirmBtn")) + "</button>" +
      '<button class="btn ghost block" id="deliverCancel">' +
      esc(t("common.back")) + "</button></div>");
    const photoInput = sheet.querySelector("#deliverPhoto");
    photoInput.onchange = () => {
      const has = photoInput.files.length > 0;
      sheet.querySelector("#photoDrop").classList.toggle("has-photo", has);
      sheet.querySelector("#photoLabel").textContent = has
        ? t("deliver.photoTaken") : t("deliver.photoLabel");
    };
    const codInput = sheet.querySelector("#deliverCod");
    const warnPartial = () => {
      if (!codInput) return;
      const collected = Math.round(parseFloat(codInput.value || "0") * 100);
      sheet.querySelector("#partialWarn").innerHTML =
        collected < order.codAmountMinor
          ? '<div class="banner warn u35">' + icon("alert") +
            "<div>" + esc(t("deliver.partialWarn", {
              amount: money(order.codAmountMinor - collected) })) +
            "</div></div>"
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
        toast(t("deliver.needProof"), false);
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
      result = await sendAction(
        t("action.deliverLabel", { name: order.customerName }),
        base + "/deliver", body);
    } else if (act === "failed") {
      const reason = await reasonSheet({
        title: t("failed.title", { name: order.customerName }),
        sub: t("failed.sub"),
        reasons: FAIL_REASONS,
        confirmText: t("failed.confirm"),
      });
      if (!reason) return;
      result = await sendAction(
        t("action.failedLabel", { name: order.customerName }),
        base + "/status",
        { to: "failed", reasonCode: reason.reasonCode, note: reason.note });
    } else if (act === "return") {
      const reason = await reasonSheet({
        title: t("return.title", { name: order.customerName }),
        sub: t("return.sub"),
        reasons: RETURN_REASONS,
        confirmText: t("return.confirm"),
        danger: true,
      });
      if (!reason) return;
      result = await sendAction(
        t("action.returnLabel", { name: order.customerName }),
        base + "/return",
        { reasonCode: reason.reasonCode, note: reason.note });
    } else {
      const labelKeys = { picked_up: "action.pickupLabel",
        in_transit: "action.startLabel" };
      result = await busy(btn, () => sendAction(
        labelKeys[act]
          ? t(labelKeys[act], { name: order.customerName })
          : act + " — " + order.customerName,
        base + "/status", { to: act }));
    }
    toast(result === "queued"
      ? t("action.queuedToast") : t("action.updatedToast"));
    await refreshToday(false);
  } catch (error) {
    toast(error.message, false);
  }
}

/* ================= earnings & handover acknowledgement ============ */
const earnKindLabel = (kind) =>
  window.I18N.dictionaries.ar["earn.kind." + kind]
    ? t("earn.kind." + kind) : kind;
const ackLabel = (status) =>
  window.I18N.dictionaries.ar["ack." + status]
    ? t("ack." + status) : status;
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
    '<input type="date" id="earnFrom" class="u49" aria-label="' +
    esc(t("earn.fromDate")) + '" value="' + esc(earnFrom) + '">' +
    '<input type="date" id="earnTo" class="u49" aria-label="' +
    esc(t("earn.toDate")) + '" value="' + esc(earnTo) + '">' +
    '<button class="btn secondary" id="earnBtn">' + esc(t("earn.show")) +
    "</button></div>" +
    '<div id="earnOut" class="u6">' + skeletonRows(3) + "</div>";
  $("earnBtn").onclick = () => {
    earnFrom = $("earnFrom").value;
    earnTo = $("earnTo").value;
    loadEarnings();
  };
  const out = $("earnOut");
  if (!earnFrom || !earnTo || earnTo < earnFrom) {
    out.innerHTML = errorState(t("earn.badPeriod"));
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
      stat(t("earn.total"), money(st.totalPayMinor)) +
      stat(t("earn.deliveries", { count: num(st.deliveries) }),
        money(st.deliveryPayMinor)) +
      stat(t("earn.commission"), money(st.commissionMinor)) +
      stat(t("earn.failedAttempts", { count: num(st.failedAttempts) }),
        money(st.failedAttemptPayMinor)) +
      stat(t("earn.returns", { count: num(st.returns) }),
        money(st.returnPayMinor)) +
      "</div>" +
      (st.lines.length
        ? '<div class="list-rows">' + st.lines.map((l) =>
            '<div class="list-row"><div><b>' +
            esc(earnKindLabel(l.kind)) + "</b>" +
            '<div class="cell-sub">' + esc(when(l.at)) +
            (l.commissionMinor
              ? esc(t("earn.commissionIncluded",
                  { amount: money(l.commissionMinor) })) : "") +
            '</div></div><span class="spacer"></span>' +
            '<span class="money">' + money(l.amountMinor) +
            "</span></div>").join("") + "</div>"
        : emptyState({ icon: "cash", title: t("earn.emptyTitle"),
            body: t("earn.emptyBody") }));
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
            esc(ackLabel(status)) + "</span>" +
            '<div class="cell-sub">' + esc(when(h.at)) +
            (h.note ? " · " + esc(h.note) : "") + "</div>" +
            (status === "disputed" && h.disputeReason
              ? '<div class="cell-sub">' +
                esc(t("handover.disputeReason", { reason: h.disputeReason })) +
                "</div>" : "") +
            (h.disputeResolutionNote
              ? '<div class="cell-sub">' +
                esc(t("handover.managerResolution",
                  { note: h.disputeResolutionNote })) + "</div>" : "") +
            '</div><span class="spacer"></span>' +
            (status !== "acknowledged"
              ? '<span class="row-actions">' +
                '<button class="btn sm" data-ack="' + esc(h.id) + '">' +
                esc(status === "disputed"
                  ? t("handover.withdrawDisputeBtn") : t("handover.ackBtn")) +
                "</button>" +
                (status === "pending"
                  ? '<button class="btn danger-ghost sm" data-dispute="' +
                    esc(h.id) + '">' + esc(t("handover.disputeBtn")) +
                    "</button>" : "") +
                "</span>"
              : "") +
            "</div>";
        }).join("") + "</div>"
      : emptyState({ icon: "cash", title: t("handover.emptyTitle"),
          body: t("handover.emptyBody") });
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
  const confirmed = confirmDialog({
    title: t("handover.ackTitle", { amount: money(handover.amountMinor) }),
    body: t("handover.ackBody", { date: dateOnly(handover.at) }),
    confirmText: t("handover.ackConfirm"),
  });
  localizeDialog();
  if (!await confirmed) return;
  await busy(btn, async () => {
    try {
      await api("POST",
        driverBase() + "/handovers/" + encodeURIComponent(handover.id) +
        "/acknowledge", {});
      toast(t("handover.ackToast"));
      loadDriverHandovers();
    } catch (err) { toast(err.message, false); }
  });
}
async function disputeHandover(handover) {
  if (!handover) return;
  const reasonPromise = promptDialog({
    title: t("handover.disputeTitle",
      { amount: money(handover.amountMinor) }),
    label: t("handover.disputeLabel"),
    placeholder: t("handover.disputePlaceholder"),
    confirmText: t("handover.disputeConfirm"), multiline: true,
  });
  localizeDialog();
  const reason = await reasonPromise;
  if (!reason) return;
  try {
    await api("POST",
      driverBase() + "/handovers/" + encodeURIComponent(handover.id) +
      "/dispute", { reason });
    toast(t("handover.disputeToast"));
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
    $("locationState").textContent = t("location.off");
    return;
  }
  if (!navigator.geolocation) {
    $("locationState").textContent = t("location.unsupported");
    return;
  }
  $("locationState").textContent = t("location.on");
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
    $("locationState").textContent =
      t("location.error", { message: error.message });
  }, { enableHighAccuracy: false, maximumAge: 30000, timeout: 20000 });
}
$("sharingToggle").onchange = async (event) => {
  const enabled = event.target.checked;
  try {
    const data = await api("POST", "/driver/location-sharing", { enabled });
    if (today) today.driver.locationSharing = data.locationSharing;
    toast(enabled ? t("location.enabledToast") : t("location.disabledToast"));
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
    toast(t("auth.notDriver"), false);
    me = null;
  }
  renderToday();
  if (me) { await refreshToday(); await syncQueue(); }
}
$("loginForm").onsubmit = async (e) => {
  e.preventDefault();
  clearFieldErrors($("loginForm"));
  if (!$("loginEmail").value.trim()) {
    return fieldError("loginEmail", t("auth.enterEmail"));
  }
  if (!$("loginPassword").value) {
    return fieldError("loginPassword", t("auth.enterPassword"));
  }
  await busy($("passwordLoginBtn"), async () => {
    try {
      me = (await api("POST", "/login", {
        email: $("loginEmail").value.trim(),
        password: $("loginPassword").value,
      })).user;
      toast(t("auth.welcome", { name: me.name }));
      await refreshMe();
    } catch (err) { toast(err.message, false); }
  });
};
$("keyLoginBtn").onclick = async () => {
  if (!$("accessKey").value.trim()) {
    return fieldError("accessKey", t("auth.pasteKey"));
  }
  await busy($("keyLoginBtn"), async () => {
    try {
      me = (await api("POST", "/login",
        { accessKey: $("accessKey").value.trim() })).user;
      toast(t("auth.welcome", { name: me.name }));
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
window.I18N.onChange(() => {
  renderKpiLabels();
  renderToday();
  renderQueueState();
  if (me && today) {
    loadDriverExtras();
    updateLocationSharing();
  }
});
refreshMe();

/* ================= PWA preparation (Wave 10) =================
   Installable web app shell, not a native app. The service
   worker caches only static shell assets (see
   service-worker.js); API/data stay network-only and the offline
   queue above remains the sync mechanism. Registration is
   best-effort: unsupported/insecure contexts simply skip it. */
if ("serviceWorker" in navigator && window.isSecureContext) {
  window.addEventListener("load", () => {
    navigator.serviceWorker.register("/service-worker.js", { scope: "/" })
      .catch(() => { /* shell caching is an enhancement only */ });
  });
}
let deferredInstallPrompt = null;
window.addEventListener("beforeinstallprompt", (event) => {
  // Defer the browser prompt until the driver taps Install.
  event.preventDefault();
  deferredInstallPrompt = event;
  const btn = $("installBtn");
  if (btn) btn.classList.remove("hidden");
});
window.addEventListener("appinstalled", () => {
  deferredInstallPrompt = null;
  const btn = $("installBtn");
  if (btn) btn.classList.add("hidden");
});
{
  const btn = $("installBtn");
  if (btn) {
    btn.onclick = async () => {
      if (!deferredInstallPrompt) return;
      deferredInstallPrompt.prompt();
      try { await deferredInstallPrompt.userChoice; } catch {}
      deferredInstallPrompt = null;
      btn.classList.add("hidden");
    };
  }
}
