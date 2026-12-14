"use strict";
/**
 * Driver field view (Phase D): today's assigned orders, one-tap
 * status, call/navigation, delivery by confirmation code or camera
 * photo, COD recording, failed-with-reason, opt-in location
 * sharing, and an offline action queue.
 *
 * Offline model: every mutation carries a client-generated
 * Idempotency-Key. If the network is down the action is queued in
 * localStorage and replayed in order when connectivity returns;
 * the server deduplicates by key, so a replay never double-delivers
 * or double-counts COD. A replay the server rejects (e.g. the order
 * was reassigned meanwhile) is reported as a conflict, not retried
 * forever. The last fetched task list is cached for offline viewing
 * and cleared on logout.
 */
const $ = (id) => document.getElementById(id);
const STATUS_AR = { new: "جديد", assigned: "مُسند إليك", picked_up: "استلمته", in_transit: "في الطريق", delivered: "تم التسليم", failed: "تعذر التسليم", returned: "مرتجع", cancelled: "ملغي" };
const QUEUE_KEY = "driverQueue.v1";
const CONFLICTS_KEY = "driverConflicts.v1";
const CACHE_KEY = "driverTodayCache.v1";

let me = null;
let today = null; // {driver, location, orders}
let locationTimer = null;
let watchId = null;

function esc(s) { return String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c])); }
function money(minor) { return (minor / 100).toFixed(2) + " ر.س"; }
function csrfToken() {
  const m = document.cookie.match(/(?:^|; )csrf=([^;]*)/);
  return m ? decodeURIComponent(m[1]) : "";
}
function showMsg(text, ok) {
  const m = $("msg");
  m.textContent = text;
  m.className = "msg " + (ok ? "ok" : "err");
  m.scrollIntoView({ behavior: "smooth", block: "nearest" });
}
function newIdempotencyKey() {
  return crypto.randomUUID ? crypto.randomUUID() : "k-" + Date.now() + "-" + Math.random().toString(36).slice(2);
}

async function api(method, path, body, idempotencyKey) {
  const res = await fetch(path, {
    method,
    credentials: "same-origin",
    headers: {
      "content-type": "application/json",
      ...(method !== "GET" ? { "x-csrf-token": csrfToken() } : {}),
      ...(idempotencyKey ? { "idempotency-key": idempotencyKey } : {}),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const error = new Error((data.error && data.error.message) || ("خطأ " + res.status));
    error.status = res.status;
    throw error;
  }
  return data;
}

// ---- offline queue -----------------------------------------------------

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
  $("queueBanner").classList.toggle("hidden", queue.length === 0);
  if (queue.length) {
    $("queueBanner").textContent =
      "عندك " + queue.length + " إجراء معلق بانتظار الاتصال: " +
      queue.map((a) => a.label).join("، ") + ". ستتم مزامنتها تلقائيًا.";
  }
  $("syncBtn").classList.toggle("hidden", queue.length === 0);
  $("conflictBanner").classList.toggle("hidden", conflicts.length === 0);
  if (conflicts.length) {
    $("conflictBanner").textContent =
      "إجراءات لم تُقبل عند المزامنة (تواصل مع مديرك):\n" +
      conflicts.map((c) => "• " + c.label + " — " + c.error).join("\n");
  }
}

/**
 * Sends a driver mutation now, or queues it when offline.
 * Returns "sent" | "queued". Server rejections (4xx) throw so the
 * driver sees the conflict immediately instead of queueing it.
 */
async function sendAction(label, path, body) {
  const action = {
    idempotencyKey: newIdempotencyKey(),
    path,
    body,
    label,
    queuedAt: new Date().toISOString(),
  };
  try {
    await api("POST", path, body, action.idempotencyKey);
    return "sent";
  } catch (error) {
    if (error.status !== undefined && error.status < 500) throw error;
    // Network failure or server error: queue for replay. The same
    // idempotency key makes the replay safe even if the original
    // request actually reached the server.
    const queue = loadQueue();
    queue.push(action);
    if (!saveQueue(queue)) {
      throw new Error("تعذر حفظ الإجراء دون اتصال (مساحة التخزين ممتلئة، غالبًا بسبب صورة). ابقَ متصلًا وحاول مجددًا.");
    }
    renderQueueState();
    return "queued";
  }
}

let syncing = false;
async function syncQueue() {
  if (syncing) return;
  syncing = true;
  try {
    let queue = loadQueue();
    while (queue.length) {
      const action = queue[0];
      try {
        await api("POST", action.path, action.body, action.idempotencyKey);
      } catch (error) {
        if (error.status !== undefined && error.status < 500) {
          // Definitive rejection: report as conflict, do not retry.
          const conflicts = loadJson(CONFLICTS_KEY, []);
          conflicts.push({ label: action.label, error: error.message, at: new Date().toISOString() });
          saveJson(CONFLICTS_KEY, conflicts.slice(-20));
        } else {
          break; // Still offline / server error: keep the queue.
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

// ---- rendering ----------------------------------------------------------

function distanceText(order) {
  if (order.distanceMeters == null) return "";
  const km = order.distanceMeters / 1000;
  return " · المسافة تقريبًا " + (km < 1 ? order.distanceMeters + " م" : km.toFixed(1) + " كم");
}

function orderCard(order) {
  const base = "/merchants/" + encodeURIComponent(today.driver.merchantId) +
    "/orders/" + encodeURIComponent(order.id);
  const items = order.items.map((i) => esc(i.description) + " ×" + i.quantity).join("، ");
  let actions = "";
  const callBtn = '<a class="big-btn" href="tel:' + esc(order.customerPhone) + '">اتصال بالعميل</a>';
  const navBtn = '<a class="big-btn" target="_blank" rel="noopener" href="' + esc(order.navigationUrl) + '">ملاحة للعنوان</a>';
  if (order.status === "assigned") {
    actions =
      '<div class="btn-row">' + callBtn +
      '<a class="big-btn" target="_blank" rel="noopener" href="' + esc(order.pickupNavigationUrl) + '">ملاحة للاستلام</a></div>' +
      '<button class="big-btn" data-act="picked_up" data-id="' + esc(order.id) + '">استلمت الطلب</button>';
  } else if (order.status === "picked_up") {
    actions = '<div class="btn-row">' + callBtn + navBtn + "</div>" +
      '<button class="big-btn" data-act="in_transit" data-id="' + esc(order.id) + '">بدأت التوصيل</button>';
  } else if (order.status === "failed") {
    actions = '<div class="btn-row">' + callBtn + navBtn + "</div>" +
      '<button class="big-btn" data-act="in_transit" data-id="' + esc(order.id) + '">محاولة تسليم أخرى</button>' +
      '<button class="big-btn danger" data-act="return" data-id="' + esc(order.id) + '">إرجاع للمتجر</button>';
  } else if (order.status === "in_transit") {
    actions =
      '<div class="btn-row">' + callBtn + navBtn + "</div>" +
      '<label>رمز تأكيد العميل</label>' +
      '<input class="code-input" inputmode="numeric" dir="ltr" maxlength="32" id="code-' + esc(order.id) + '" placeholder="------">' +
      '<label>أو صورة إثبات التسليم</label>' +
      '<input type="file" accept="image/*" capture="environment" id="photo-' + esc(order.id) + '">' +
      (order.codAmountMinor > 0
        ? '<label>المبلغ المحصّل فعليًا (ريال)</label>' +
          '<input type="number" min="0" step="0.01" id="cod-' + esc(order.id) + '" value="' + (order.codAmountMinor / 100) + '">'
        : "") +
      '<button class="big-btn" data-act="deliver" data-id="' + esc(order.id) + '">تأكيد التسليم</button>' +
      '<button class="big-btn secondary" data-act="failed" data-id="' + esc(order.id) + '">تعذر التسليم</button>' +
      '<button class="big-btn danger" data-act="return" data-id="' + esc(order.id) + '">إرجاع للمتجر</button>';
  }
  return '<section class="order-card">' +
    "<h3>" + esc(order.customerName) + ' <span class="badge">' + esc(STATUS_AR[order.status] || order.status) + "</span></h3>" +
    '<div class="addr">' + esc(order.dropoffAddress) + esc(distanceText(order)) + "</div>" +
    '<div class="meta">' + items + "</div>" +
    (order.codAmountMinor > 0
      ? '<div>التحصيل عند الاستلام: <span class="cod-amount">' + money(order.codAmountMinor) + "</span></div>"
      : '<div class="meta">مدفوع مسبقًا — لا تحصيل</div>') +
    actions + "</section>";
}

function renderToday(fromCache) {
  const loggedIn = !!me;
  $("loginSection").classList.toggle("hidden", loggedIn);
  $("shiftSection").classList.toggle("hidden", !loggedIn);
  $("logoutBtn").classList.toggle("hidden", !loggedIn);
  $("who").classList.toggle("hidden", !loggedIn);
  if (loggedIn) $("who").textContent = me.name;
  if (!today) { $("ordersList").innerHTML = ""; return; }
  $("sharingToggle").checked = today.driver.locationSharing === true;
  $("ordersEmpty").classList.toggle("hidden", today.orders.length > 0);
  $("ordersList").innerHTML =
    (fromCache ? '<p class="queue-banner">أنت دون اتصال — هذه آخر مهام محفوظة على جهازك.</p>' : "") +
    today.orders.map(orderCard).join("");
  document.querySelectorAll("[data-act]").forEach((btn) => {
    btn.onclick = () => orderAction(btn.getAttribute("data-act"), btn.getAttribute("data-id"));
  });
  renderQueueState();
}

async function refreshToday(showErrors = true) {
  try {
    today = await api("GET", "/driver/today");
    saveJson(CACHE_KEY, today);
    renderToday(false);
    updateLocationSharing();
  } catch (error) {
    const cached = loadJson(CACHE_KEY, null);
    if (cached && error.status === undefined) {
      today = cached;
      renderToday(true);
    } else if (showErrors) {
      showMsg(error.message, false);
    }
  }
}

// Downscale the camera photo before upload/queueing: max 1280px,
// JPEG. Keeps uploads small and offline queue within storage quota.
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
      resolve({ photoBase64: dataUrl.split(",")[1], photoContentType: "image/jpeg" });
    };
    img.onerror = () => { URL.revokeObjectURL(url); reject(new Error("تعذر قراءة الصورة")); };
    img.src = url;
  });
}

async function orderAction(act, orderId) {
  const order = today.orders.find((o) => o.id === orderId);
  const base = "/merchants/" + encodeURIComponent(today.driver.merchantId) +
    "/orders/" + encodeURIComponent(orderId);
  const label = (STATUS_AR[act] || act) + " — " + (order ? order.customerName : orderId.slice(0, 8));
  try {
    let result;
    if (act === "deliver") {
      const code = ($("code-" + orderId).value || "").trim();
      const photoFile = $("photo-" + orderId).files[0];
      let proof;
      if (code) proof = { type: "confirmation_code", code };
      else if (photoFile) proof = { type: "photo", ...(await photoToBase64(photoFile)) };
      else { showMsg("أدخل رمز تأكيد العميل أو التقط صورة إثبات.", false); return; }
      const body = { proof };
      if (order.codAmountMinor > 0) {
        const collected = Math.round(parseFloat($("cod-" + orderId).value || "0") * 100);
        body.collectedMinor = collected;
        if (collected < order.codAmountMinor) {
          if (!confirm("المحصّل أقل من مبلغ التحصيل. سيُسجل الباقي مستحقًا. متابعة؟")) return;
          body.allowPartial = true;
        }
      }
      result = await sendAction("تسليم — " + order.customerName, base + "/deliver", body);
    } else if (act === "failed") {
      const reason = prompt("سبب تعذر التسليم:");
      if (!reason) return;
      result = await sendAction("تعذر تسليم — " + order.customerName, base + "/status", { to: "failed", note: reason });
    } else if (act === "return") {
      const reason = prompt("سبب الإرجاع للمتجر:");
      if (!reason) return;
      result = await sendAction("إرجاع — " + order.customerName, base + "/return", { reason });
    } else {
      result = await sendAction(label, base + "/status", { to: act });
    }
    showMsg(result === "queued"
      ? "حُفظ الإجراء وسيُزامن عند عودة الاتصال."
      : "تم تحديث الطلب.", true);
    await refreshToday(false);
  } catch (error) {
    showMsg(error.message, false);
  }
}

// ---- location sharing (opt-in) -------------------------------------------

function stopLocationWatch() {
  if (watchId !== null && navigator.geolocation) navigator.geolocation.clearWatch(watchId);
  watchId = null;
  if (locationTimer) clearInterval(locationTimer);
  locationTimer = null;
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
  $("locationState").textContent = "مشاركة الموقع مفعّلة أثناء فتح هذه الصفحة.";
  let lastSent = 0;
  const send = (pos) => {
    const now = Date.now();
    if (now - lastSent < 25000) return; // at most every ~30s
    lastSent = now;
    api("POST", "/driver/location", {
      lat: pos.coords.latitude,
      lng: pos.coords.longitude,
    }).catch(() => { /* dropped while offline; next fix retries */ });
  };
  stopLocationWatch();
  watchId = navigator.geolocation.watchPosition(send, (error) => {
    $("locationState").textContent = "تعذر الحصول على الموقع: " + error.message;
  }, { enableHighAccuracy: false, maximumAge: 30000, timeout: 20000 });
}

$("sharingToggle").onchange = async (event) => {
  const enabled = event.target.checked;
  try {
    const data = await api("POST", "/driver/location-sharing", { enabled });
    if (today) today.driver.locationSharing = data.locationSharing;
    showMsg(enabled ? "فُعّلت مشاركة الموقع." : "أُوقفت مشاركة الموقع.", true);
    updateLocationSharing();
  } catch (error) {
    event.target.checked = !enabled;
    showMsg(error.message, false);
  }
};

// ---- auth -----------------------------------------------------------------

async function refreshMe() {
  try { me = (await api("GET", "/me")).user; }
  catch { me = null; }
  if (me && me.role !== "driver") {
    showMsg("هذا الحساب ليس مندوبًا. استخدم لوحة التحكم الرئيسية.", false);
    me = null;
  }
  renderToday(false);
  if (me) { await refreshToday(); await syncQueue(); }
}

$("passwordLoginBtn").onclick = async () => {
  try {
    me = (await api("POST", "/login", {
      email: $("loginEmail").value.trim(),
      password: $("loginPassword").value,
    })).user;
    showMsg("تم تسجيل الدخول.", true);
    await refreshMe();
  } catch (e) { showMsg(e.message, false); }
};
$("keyLoginBtn").onclick = async () => {
  try {
    me = (await api("POST", "/login", { accessKey: $("accessKey").value.trim() })).user;
    showMsg("تم تسجيل الدخول.", true);
    await refreshMe();
  } catch (e) { showMsg(e.message, false); }
};
$("logoutBtn").onclick = async () => {
  try { await api("POST", "/logout", {}); } catch {}
  me = null; today = null;
  stopLocationWatch();
  localStorage.removeItem(CACHE_KEY);
  renderToday(false);
};
$("refreshBtn").onclick = () => refreshToday();
$("syncBtn").onclick = () => syncQueue();
setInterval(() => { if (me && loadQueue().length) syncQueue(); }, 60000);
refreshMe();
