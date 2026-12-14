"use strict";
/* Shared UI primitives for all four surfaces (merchant, driver,
   tracking, admin). One design language: icons, toasts, dialogs,
   status chips, formatting. No framework, no external assets.
   See docs/UX.md. */
window.UI = (() => {
  const $ = (id) => document.getElementById(id);
  const esc = (s) => String(s ?? "").replace(/[&<>"']/g,
    (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

  /* Inline SVG icons (stroke style, 24 viewBox). No emoji icons. */
  const ICONS = {
    box: '<path d="M21 8l-9-5-9 5v8l9 5 9-5V8z"/><path d="M3 8l9 5 9-5"/><path d="M12 13v8"/>',
    truck: '<path d="M1 8h13v9H1z"/><path d="M14 11h4l3 3v3h-7z"/><circle cx="6" cy="19" r="2"/><circle cx="17" cy="19" r="2"/>',
    cash: '<rect x="2" y="6" width="20" height="12" rx="2"/><circle cx="12" cy="12" r="3"/><path d="M6 12h.01M18 12h.01"/>',
    chart: '<path d="M4 20V10"/><path d="M10 20V4"/><path d="M16 20v-7"/><path d="M22 20H2"/>',
    users: '<circle cx="9" cy="8" r="3.5"/><path d="M2.5 20c.8-3.2 3.4-5 6.5-5s5.7 1.8 6.5 5"/><path d="M16 5.2a3.5 3.5 0 0 1 0 5.9M17.8 15.3c2 .7 3.3 2.3 3.7 4.7"/>',
    plug: '<path d="M9 2v6M15 2v6"/><path d="M6 8h12v3a6 6 0 0 1-12 0V8z"/><path d="M12 17v5"/>',
    gear: '<circle cx="12" cy="12" r="3.2"/><path d="M12 2.8v3M12 18.2v3M2.8 12h3M18.2 12h3M5.5 5.5l2.1 2.1M16.4 16.4l2.1 2.1M18.5 5.5l-2.1 2.1M7.6 16.4l-2.1 2.1"/>',
    card: '<rect x="2" y="5" width="20" height="14" rx="2"/><path d="M2 10h20"/>',
    user: '<circle cx="12" cy="8" r="4"/><path d="M4 21c.9-3.8 4-6 8-6s7.1 2.2 8 6"/>',
    search: '<circle cx="11" cy="11" r="7"/><path d="M21 21l-4.3-4.3"/>',
    plus: '<path d="M12 5v14M5 12h14"/>',
    phone: '<path d="M5 4h4l2 5-2.5 1.5a12 12 0 0 0 5 5L15 13l5 2v4a2 2 0 0 1-2 2A16 16 0 0 1 3 6a2 2 0 0 1 2-2z"/>',
    nav: '<path d="M12 21s-7-5.6-7-11a7 7 0 0 1 14 0c0 5.4-7 11-7 11z"/><circle cx="12" cy="10" r="2.8"/>',
    check: '<path d="M4 12.5l5 5L20 6.5"/>',
    x: '<path d="M6 6l12 12M18 6L6 18"/>',
    alert: '<path d="M12 3L2 20h20L12 3z"/><path d="M12 10v4M12 17.5h.01"/>',
    refresh: '<path d="M20 12a8 8 0 1 1-2.3-5.6"/><path d="M20 3v5h-5"/>',
    camera: '<path d="M4 8h3l2-3h6l2 3h3v11H4z"/><circle cx="12" cy="13" r="3.5"/>',
    clock: '<circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/>',
    logout: '<path d="M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4"/><path d="M16 17l5-5-5-5M21 12H9"/>',
    inbox: '<path d="M3 13l3-8h12l3 8v6H3v-6z"/><path d="M3 13h6l2 3h2l2-3h6"/>',
    building: '<path d="M4 21V5a2 2 0 0 1 2-2h8a2 2 0 0 1 2 2v16"/><path d="M16 9h3a1 1 0 0 1 1 1v11"/><path d="M2 21h20"/><path d="M8 7h2M8 11h2M8 15h2M12 7h0M12 11h0"/>',
    file: '<path d="M6 2h8l5 5v15H6z"/><path d="M14 2v5h5"/>',
    key: '<circle cx="8" cy="15" r="5"/><path d="M11.5 11.5L21 2M16 7l3 3"/>',
    shield: '<path d="M12 3l8 3v6c0 4.5-3.2 7.7-8 9-4.8-1.3-8-4.5-8-9V6l8-3z"/><path d="M9 12l2 2 4-4"/>',
    wifiOff: '<path d="M2 2l20 20"/><path d="M8.5 16.5a5 5 0 0 1 7 0M5 12.9a10 10 0 0 1 3.6-2.2M19 12.9a10 10 0 0 0-8.6-2.9M12 20h.01"/>',
    sync: '<path d="M20 12a8 8 0 0 1-14.2 5.2M4 12a8 8 0 0 1 14.2-5.2"/><path d="M18.5 3v4h-4M5.5 21v-4h4"/>',
    chev: '<path d="M9 6l6 6-6 6"/>',
    undo: '<path d="M9 14L4 9l5-5"/><path d="M4 9h10a6 6 0 0 1 0 12h-3"/>',
    eye: '<path d="M2 12s3.5-6.5 10-6.5S22 12 22 12s-3.5 6.5-10 6.5S2 12 2 12z"/><circle cx="12" cy="12" r="3"/>',
    moon: '<path d="M20 13.5A8.5 8.5 0 1 1 10.5 4a7 7 0 0 0 9.5 9.5z"/>',
    sun: '<circle cx="12" cy="12" r="4"/><path d="M12 2v2M12 20v2M2 12h2M20 12h2M4.5 4.5l1.4 1.4M18.1 18.1l1.4 1.4M19.5 4.5l-1.4 1.4M5.9 18.1l-1.4 1.4"/>',
    bell: '<path d="M18 9a6 6 0 1 0-12 0c0 6-2.5 7-2.5 7h17S18 15 18 9z"/><path d="M10 20a2.2 2.2 0 0 0 4 0"/>',
    download: '<path d="M12 3v12M6 10l6 6 6-6"/><path d="M4 21h16"/>',
    upload: '<path d="M12 15V3M6 8l6-6 6 6"/><path d="M4 21h16"/>',
    printer: '<path d="M6 9V3h12v6"/><path d="M6 18H4a2 2 0 0 1-2-2v-5a2 2 0 0 1 2-2h16a2 2 0 0 1 2 2v5a2 2 0 0 1-2 2h-2"/><rect x="6" y="14" width="12" height="8"/>',
    route: '<circle cx="6" cy="19" r="3"/><circle cx="18" cy="5" r="3"/><path d="M9 19h6a3 3 0 0 0 0-6H9a3 3 0 0 1 0-6h1"/>',
    clipboard: '<rect x="5" y="4" width="14" height="18" rx="2"/><path d="M9 4a3 3 0 0 1 6 0"/><path d="M9 12l2 2 4-4"/>',
    flag: '<path d="M5 21V4"/><path d="M5 4h12l-2.5 4L17 12H5"/>',
  };
  const icon = (name) =>
    '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" ' +
    'stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' +
    (ICONS[name] || "") + "</svg>";

  /* ---------- theme (dark mode) ----------
     ui.js loads in <head> (no defer) so the stored choice is on
     <html data-theme> before first paint; with no stored choice
     the OS prefers-color-scheme decides (CSS media query too,
     so the tracking page themes even before this runs). */
  const THEME_KEY = "logistics.theme.v1";
  const systemDark = () =>
    window.matchMedia("(prefers-color-scheme: dark)").matches;
  function storedTheme() {
    try {
      const v = localStorage.getItem(THEME_KEY);
      return v === "dark" || v === "light" ? v : null;
    } catch { return null; }
  }
  const currentTheme = () =>
    document.documentElement.getAttribute("data-theme") ||
    (systemDark() ? "dark" : "light");
  function applyTheme(theme, persist) {
    document.documentElement.setAttribute("data-theme", theme);
    if (persist) {
      try { localStorage.setItem(THEME_KEY, theme); } catch {}
    }
    const meta = document.querySelector('meta[name="theme-color"]');
    if (meta) meta.setAttribute("content",
      theme === "dark" ? "#0f141b" : "#f6f7f9");
    document.querySelectorAll("[data-theme-toggle]").forEach((btn) => {
      const dark = theme === "dark";
      btn.innerHTML = icon(dark ? "sun" : "moon");
      btn.setAttribute("aria-pressed", String(dark));
      btn.setAttribute("aria-label",
        dark ? "التبديل إلى الوضع الفاتح" : "التبديل إلى الوضع الداكن");
      btn.title = dark ? "الوضع الفاتح" : "الوضع الداكن";
    });
  }
  applyTheme(storedTheme() || (systemDark() ? "dark" : "light"), false);
  window.matchMedia("(prefers-color-scheme: dark)")
    .addEventListener("change", (e) => {
      if (!storedTheme()) applyTheme(e.matches ? "dark" : "light", false);
    });
  function wireThemeToggles() {
    document.querySelectorAll("[data-theme-toggle]").forEach((btn) => {
      if (btn._themeWired) return;
      btn._themeWired = true;
      btn.onclick = () =>
        applyTheme(currentTheme() === "dark" ? "light" : "dark", true);
    });
    applyTheme(currentTheme(), false);
  }

  /* ---------- focus helpers (dialogs, drawer, sheets) ---------- */
  const FOCUSABLE = "a[href],button:not([disabled])," +
    "input:not([type=hidden]):not([disabled])," +
    "select:not([disabled]),textarea:not([disabled])," +
    "[tabindex]:not([tabindex='-1'])";
  function focusFirst(container) {
    const first = container.querySelector(
      "input:not([type=hidden]):not([type=checkbox]):not([type=file])," +
      "select,textarea") ||
      container.querySelector("button.btn.secondary") ||
      container.querySelector(FOCUSABLE);
    if (first) first.focus();
    return first;
  }
  /* Keep Tab inside an open dialog/drawer/sheet. */
  function trapTab(container, e) {
    if (e.key !== "Tab") return;
    const items = [...container.querySelectorAll(FOCUSABLE)]
      .filter((el) => el.offsetParent !== null || el === document.activeElement);
    if (!items.length) { e.preventDefault(); return; }
    const first = items[0], last = items[items.length - 1];
    if (e.shiftKey && document.activeElement === first) {
      e.preventDefault(); last.focus();
    } else if (!e.shiftKey && document.activeElement === last) {
      e.preventDefault(); first.focus();
    }
  }
  /* Arrow-key navigation for tablists (RTL-aware), Home/End,
     roving tabindex; activate(tab) runs on selection. */
  function wireTabs(container, activate) {
    if (!container) return;
    const tabs = [...container.querySelectorAll("[role='tab']")];
    const sync = () => tabs.forEach((t) => {
      const active = t.classList.contains("active");
      t.setAttribute("aria-selected", String(active));
      t.tabIndex = active ? 0 : -1;
    });
    sync();
    container.addEventListener("keydown", (e) => {
      const i = tabs.indexOf(document.activeElement);
      if (i < 0) return;
      const rtl = document.documentElement.dir === "rtl";
      const nextKey = rtl ? "ArrowLeft" : "ArrowRight";
      const prevKey = rtl ? "ArrowRight" : "ArrowLeft";
      let j = null;
      if (e.key === nextKey) j = (i + 1) % tabs.length;
      else if (e.key === prevKey) j = (i - 1 + tabs.length) % tabs.length;
      else if (e.key === "Home") j = 0;
      else if (e.key === "End") j = tabs.length - 1;
      if (j === null) return;
      e.preventDefault();
      tabs[j].focus();
      activate(tabs[j]);
      sync();
    });
  }
  /* Skip-to-content: focus the first visible <main>. */
  function wireSkipLinks() {
    document.querySelectorAll(".skip-link").forEach((link) => {
      link.addEventListener("click", (e) => {
        const main = [...document.querySelectorAll("main")]
          .find((m) => !m.closest(".hidden") && m.offsetParent !== null) ||
          document.querySelector("main");
        if (!main) return;
        e.preventDefault();
        if (!main.hasAttribute("tabindex")) main.setAttribute("tabindex", "-1");
        main.focus({ preventScroll: false });
        main.scrollIntoView();
      });
    });
  }
  document.addEventListener("DOMContentLoaded", () => {
    wireThemeToggles();
    wireSkipLinks();
  });

  /* ---------- formatting ---------- */
  /* Wave 10: formatting follows the page language (driver/track
     can switch to English; merchant/admin stay Arabic). Language
     is read live so a toggle re-renders with matching money,
     numbers, and dates instead of Arabic formatting in en mode. */
  const uiLang = () =>
    document.documentElement.lang === "en" ? "en" : "ar";
  const uiLocale = () => (uiLang() === "en" ? "en-SA" : "ar-SA");
  const money = (minor) =>
    uiLang() === "en"
      ? "SAR " + (Number(minor || 0) / 100).toLocaleString("en-SA", {
          minimumFractionDigits: 2, maximumFractionDigits: 2,
        })
      : (Number(minor || 0) / 100).toLocaleString("ar-SA", {
          minimumFractionDigits: 2, maximumFractionDigits: 2,
        }) + " ر.س";
  const num = (n) => Number(n || 0).toLocaleString(uiLocale());
  function when(iso) {
    const d = new Date(iso);
    return Number.isNaN(d.getTime()) ? String(iso ?? "")
      : d.toLocaleString(uiLocale(), { dateStyle: "medium", timeStyle: "short" });
  }
  function dateOnly(iso) {
    const d = new Date(iso);
    return Number.isNaN(d.getTime()) ? String(iso ?? "")
      : d.toLocaleDateString(uiLocale(), { dateStyle: "medium" });
  }
  function ago(iso) {
    const t = new Date(iso).getTime();
    if (Number.isNaN(t)) return "";
    const s = Math.max(0, Math.round((Date.now() - t) / 1000));
    if (uiLang() === "en") {
      if (s < 60) return "now";
      if (s < 3600) return num(Math.round(s / 60)) + " min ago";
      if (s < 86400) return num(Math.round(s / 3600)) + " h ago";
      return num(Math.round(s / 86400)) + " d ago";
    }
    if (s < 60) return "الآن";
    if (s < 3600) return "قبل " + num(Math.round(s / 60)) + " دقيقة";
    if (s < 86400) return "قبل " + num(Math.round(s / 3600)) + " ساعة";
    return "قبل " + num(Math.round(s / 86400)) + " يوم";
  }
  const initials = (name) =>
    String(name || "؟").trim().split(/\s+/).slice(0, 2)
      .map((w) => w[0]).join("");

  /* ---------- order status ---------- */
  const STATUS_AR = {
    new: "جديد", assigned: "مُسند", picked_up: "استلمه المندوب",
    in_transit: "في الطريق", delivered: "تم التسليم",
    failed: "تعذّر التسليم", returned: "مرتجع", cancelled: "ملغي",
  };
  const STATUS_CLASS = {
    new: "new", assigned: "progress", picked_up: "progress",
    in_transit: "progress", delivered: "done", failed: "problem",
    returned: "problem", cancelled: "neutral",
  };
  const chip = (status) =>
    '<span class="chip ' + (STATUS_CLASS[status] || "neutral") + '">' +
    esc(STATUS_AR[status] || status) + "</span>";

  /* ---------- api ---------- */
  function csrfToken() {
    const m = document.cookie.match(/(?:^|; )csrf=([^;]*)/);
    return m ? decodeURIComponent(m[1]) : "";
  }
  async function api(method, path, body, extraHeaders) {
    const res = await fetch(path, {
      method,
      credentials: "same-origin",
      headers: {
        "content-type": "application/json",
        "accept-language": uiLang(),
        ...(method !== "GET" ? { "x-csrf-token": csrfToken() } : {}),
        ...(extraHeaders || {}),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      const error = new Error(
        (data.error &&
          (uiLang() === "en"
            ? (data.error.messageEn || data.error.message)
            : (data.error.messageAr || data.error.message))) ||
        (uiLang() === "en"
          ? "Something went wrong (" + res.status + ")"
          : "حدث خطأ (" + res.status + ")"));
      error.status = res.status;
      error.code = data.error && data.error.code;
      error.data = data;
      throw error;
    }
    return data;
  }

  /* ---------- toast ---------- */
  function toast(text, ok = true) {
    let host = $("toasts");
    if (!host) {
      host = document.createElement("div");
      host.id = "toasts";
      document.body.appendChild(host);
    }
    host.setAttribute("aria-live", "polite");
    host.setAttribute("aria-atomic", "false");
    const el = document.createElement("div");
    el.className = "toast " + (ok ? "ok" : "err");
    el.setAttribute("role", ok ? "status" : "alert");
    el.innerHTML = icon(ok ? "check" : "alert") +
      '<div class="toast-body"></div>';
    el.querySelector(".toast-body").textContent = text;
    host.appendChild(el);
    setTimeout(() => el.remove(), ok ? 4200 : 7000);
  }

  /* ---------- modal dialog (confirm / prompt / secret) ---------- */
  function openModal(html, { wide = false } = {}) {
    closeModal();
    const wrap = document.createElement("div");
    wrap.className = "overlay";
    wrap.id = "modalWrap";
    wrap.innerHTML = '<div class="modal' + (wide ? " wide" : "") +
      '" role="dialog" aria-modal="true">' + html + "</div>";
    const heading = wrap.querySelector("h2");
    if (heading) {
      if (!heading.id) heading.id = "dlgTitle";
      wrap.querySelector(".modal")
        .setAttribute("aria-labelledby", heading.id);
    }
    document.body.appendChild(wrap);
    const prevFocus = document.activeElement;
    wrap.addEventListener("mousedown", (e) => {
      if (e.target === wrap) closeModal();
    });
    const onKey = (e) => {
      if (e.key === "Escape") closeModal();
      else trapTab(wrap, e);
    };
    document.addEventListener("keydown", onKey);
    wrap._cleanup = () => {
      document.removeEventListener("keydown", onKey);
      if (prevFocus && prevFocus.focus) prevFocus.focus();
    };
    focusFirst(wrap);
    return wrap;
  }
  function closeModal() {
    const wrap = $("modalWrap");
    if (wrap) { if (wrap._cleanup) wrap._cleanup(); wrap.remove(); }
  }
  /* Confirm a consequential action. Resolves true/false. */
  function confirmDialog({ title, body, confirmText = "تأكيد", danger = false }) {
    return new Promise((resolve) => {
      const wrap = openModal(
        "<h2>" + esc(title) + "</h2>" +
        (body ? '<p class="muted u40">' + esc(body) + "</p>" : "") +
        '<div class="modal-actions">' +
        '<button class="btn ' + (danger ? "danger" : "") + '" id="dlgYes">' +
        esc(confirmText) + "</button>" +
        '<button class="btn secondary" id="dlgNo">إلغاء</button></div>');
      wrap.querySelector("#dlgYes").onclick = () => { closeModal(); resolve(true); };
      wrap.querySelector("#dlgNo").onclick = () => { closeModal(); resolve(false); };
    });
  }
  /* One-field prompt. Resolves the string, or null when cancelled.
     required=false allows an empty string. */
  function promptDialog({ title, label, placeholder = "", confirmText = "حفظ",
    required = true, multiline = false, initial = "" }) {
    return new Promise((resolve) => {
      const field = multiline
        ? '<textarea id="dlgInput" placeholder="' + esc(placeholder) + '">' +
          esc(initial) + "</textarea>"
        : '<input id="dlgInput" placeholder="' + esc(placeholder) +
          '" value="' + esc(initial) + '">';
      const wrap = openModal(
        "<h2>" + esc(title) + "</h2>" +
        '<div class="field u6"><label for="dlgInput">' +
        esc(label) + "</label>" + field +
        '<div class="error hidden" id="dlgError">هذا الحقل مطلوب.</div></div>' +
        '<div class="modal-actions">' +
        '<button class="btn" id="dlgYes">' + esc(confirmText) + "</button>" +
        '<button class="btn secondary" id="dlgNo">إلغاء</button></div>');
      const input = wrap.querySelector("#dlgInput");
      const submit = () => {
        const value = input.value.trim();
        if (required && !value) {
          wrap.querySelector("#dlgError").classList.remove("hidden");
          input.setAttribute("aria-invalid", "true");
          input.focus();
          return;
        }
        closeModal(); resolve(value);
      };
      wrap.querySelector("#dlgYes").onclick = submit;
      wrap.querySelector("#dlgNo").onclick = () => { closeModal(); resolve(null); };
      input.addEventListener("keydown", (e) => {
        if (e.key === "Enter" && !multiline) submit();
      });
    });
  }
  /* Show a one-time secret with a copy button. */
  function secretDialog({ title, body, secret }) {
    const wrap = openModal(
      "<h2>" + esc(title) + "</h2>" +
      '<p class="muted u62">' + esc(body) + "</p>" +
      '<div class="secret-box" id="dlgSecret">' + esc(secret) + "</div>" +
      '<div class="modal-actions">' +
      '<button class="btn" id="dlgCopy">نسخ</button>' +
      '<button class="btn secondary" id="dlgClose">حفظته، إغلاق</button></div>');
    wrap.querySelector("#dlgCopy").onclick = async () => {
      try {
        await navigator.clipboard.writeText(secret);
        toast("نُسخ إلى الحافظة.");
      } catch {
        const range = document.createRange();
        range.selectNodeContents(wrap.querySelector("#dlgSecret"));
        const sel = getSelection();
        sel.removeAllRanges(); sel.addRange(range);
        toast("حدّد النص وانسخه يدويًا.", false);
      }
    };
    wrap.querySelector("#dlgClose").onclick = closeModal;
  }

  /* ---------- states ---------- */
  const emptyState = ({ icon: ic = "inbox", title, body, actionHtml = "" }) =>
    '<div class="empty">' + icon(ic) + "<h3>" + esc(title) + "</h3>" +
    (body ? "<p>" + esc(body) + "</p>" : "") + actionHtml + "</div>";
  const errorState = (message) =>
    '<div class="error-box">' + icon("alert") +
    "<div><b>تعذّر التحميل.</b> " + esc(message) + "</div>" +
    '<button class="btn secondary sm" data-retry>إعادة المحاولة</button></div>';
  const skeletonRows = (n = 5) =>
    '<div class="u63">' +
    Array.from({ length: n }, () =>
      '<div class="skeleton u64"></div>').join("") + "</div>";
  /* Wire [data-retry] inside a container to a reload callback. */
  function wireRetry(container, fn) {
    container.querySelectorAll("[data-retry]").forEach((b) => {
      b.onclick = fn;
    });
  }
  /* Disable a button while its async action runs. */
  async function busy(btn, fn) {
    if (!btn) return fn();
    const original = btn.innerHTML;
    btn.disabled = true;
    try { return await fn(); }
    finally { btn.disabled = false; btn.innerHTML = original; }
  }
  /* Inline field error helper for forms. */
  function fieldError(inputId, message) {
    const input = $(inputId);
    if (!input) return;
    input.setAttribute("aria-invalid", "true");
    let err = input.parentElement.querySelector(".error");
    if (!err) {
      err = document.createElement("div");
      err.className = "error";
      input.parentElement.appendChild(err);
    }
    err.textContent = message;
    input.focus();
  }
  function clearFieldErrors(scope) {
    (scope || document).querySelectorAll("[aria-invalid]").forEach((el) =>
      el.removeAttribute("aria-invalid"));
    (scope || document).querySelectorAll(".field .error").forEach((el) =>
      el.remove());
  }

  return {
    $, esc, icon, money, num, when, dateOnly, ago, initials,
    STATUS_AR, STATUS_CLASS, chip, api, csrfToken, toast,
    openModal, closeModal, confirmDialog, promptDialog, secretDialog,
    emptyState, errorState, skeletonRows, wireRetry, busy,
    fieldError, clearFieldErrors,
    applyTheme, currentTheme, wireThemeToggles,
    focusFirst, trapTab, wireTabs, wireSkipLinks,
  };
})();
