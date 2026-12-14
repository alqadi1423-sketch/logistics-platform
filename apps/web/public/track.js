"use strict";
/* Customer tracking: one link, one screen. Merchant, status in a
   human sentence, COD amount, timeline. Nothing else is exposed
   by the API. Design: docs/UX.md. */
const { esc, icon, money, when, emptyState } = window.UI;
document.querySelectorAll("[data-icon]").forEach((el) => {
  el.innerHTML = icon(el.getAttribute("data-icon"));
});
const STATUS_AR = {
  new: "استلمنا طلبك",
  assigned: "طلبك جاهز وبانتظار المندوب",
  picked_up: "استلم المندوب طلبك من المتجر",
  in_transit: "طلبك في الطريق إليك",
  delivered: "تم تسليم طلبك",
  failed: "تعذّر التسليم، وسنحاول مرة أخرى",
  returned: "أُرجع الطلب إلى المتجر",
  cancelled: "أُلغي الطلب",
};
const STEP_OF = { new: 1, assigned: 2, picked_up: 3, in_transit: 3,
  delivered: 4, failed: 3, returned: 4, cancelled: 4 };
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
    const step = STEP_OF[t.status] || 1;
    body.innerHTML =
      '<div class="muted">طلبك من <b class="u26">' +
      esc(t.merchantName) + "</b></div>" +
      '<div class="track-status">' + esc(STATUS_AR[t.status] || t.status) +
      "</div>" +
      (t.timeline[last]
        ? '<div class="muted">آخر تحديث ' + esc(when(t.timeline[last].at)) + "</div>"
        : "") +
      '<div class="progress-steps" aria-hidden="true">' +
      [1, 2, 3, 4].map((i) =>
        '<span class="' + (i <= step ? "done" : "") + '"></span>').join("") +
      "</div>" +
      (t.codAmountMinor > 0 && t.status !== "delivered"
        ? '<div class="track-cod"><span>جهّز مبلغ التحصيل عند الاستلام</span>' +
          '<span class="money u27">' +
          money(t.codAmountMinor) + "</span></div>"
        : t.codAmountMinor > 0
          ? '<div class="track-cod"><span>مبلغ التحصيل</span>' +
            '<span class="money">' + money(t.codAmountMinor) + "</span></div>"
          : '<div class="track-cod"><span>الدفع</span>' +
            "<b>مدفوع مسبقًا — لا مبلغ عند الاستلام</b></div>") +
      '<ul class="timeline">' +
      t.timeline.map((e, i) =>
        '<li class="done' + (i === last ? " current" : "") + '">' +
        '<div class="t-title">' + esc(STATUS_AR[e.status] || e.status) + "</div>" +
        '<div class="t-when">' + esc(when(e.at)) + "</div></li>").join("") +
      "</ul>";
  } catch {
    body.innerHTML = emptyState({
      icon: "search",
      title: "لم نجد هذا الطلب",
      body: "تأكد من رابط التتبع الذي وصلك من المتجر، أو تواصل مع المتجر مباشرة.",
    });
  }
}
load();
setInterval(load, 60000);
