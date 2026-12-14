"use strict";
// Customer tracking page (Phase D). The token is the path segment;
// data comes from the same /track/:token endpoint as JSON. The view
// shows merchant, status timeline, and COD only — nothing else is
// exposed by the API.
const STATUS_AR = {
  new: "تم استلام طلبك",
  assigned: "تم إسناد الطلب لمندوب",
  picked_up: "استلم المندوب طلبك من المتجر",
  in_transit: "طلبك في الطريق إليك",
  delivered: "تم التسليم",
  failed: "تعذر التسليم، سنحاول مرة أخرى",
  returned: "تم إرجاع الطلب للمتجر",
  cancelled: "تم إلغاء الطلب",
};
function esc(s) {
  return String(s ?? "").replace(/[&<>"']/g, (c) =>
    ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
}
function money(minor) { return (minor / 100).toFixed(2) + " ر.س"; }
function when(iso) {
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? iso : d.toLocaleString("ar-SA");
}

async function load() {
  const body = document.getElementById("trackBody");
  const token = decodeURIComponent(location.pathname.replace(/^\/track\//, ""));
  try {
    const res = await fetch("/track/" + encodeURIComponent(token), {
      headers: { accept: "application/json" },
      credentials: "same-origin",
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error("not found");
    const t = data.tracking;
    const last = t.timeline.length - 1;
    body.innerHTML =
      '<div class="track-hero"><div class="muted">طلبك من ' + esc(t.merchantName) + "</div>" +
      '<div class="status-big">' + esc(STATUS_AR[t.status] || t.status) + "</div>" +
      (t.codAmountMinor > 0
        ? '<p>مبلغ التحصيل عند الاستلام: <span class="cod-amount">' + money(t.codAmountMinor) + "</span></p>"
        : '<p class="muted">لا مبلغ تحصيل عند الاستلام.</p>') +
      "</div><hr><ul class='timeline'>" +
      t.timeline.map((e, i) =>
        "<li class='done" + (i === last ? " current" : "") + "'>" +
        esc(STATUS_AR[e.status] || e.status) +
        "<br><span class='when'>" + esc(when(e.at)) + "</span></li>",
      ).join("") +
      "</ul>";
  } catch {
    body.innerHTML =
      "<p><b>لم نجد هذا الطلب.</b></p><p class='muted'>تأكد من رابط التتبع الذي وصلك من المتجر، أو تواصل مع المتجر مباشرة.</p>";
  }
}
load();
setInterval(load, 60000);
