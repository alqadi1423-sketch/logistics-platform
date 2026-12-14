"use strict";
/* Customer tracking: one link, one screen. Merchant, status in a
   human sentence, COD amount, timeline, and a self-service
   request form (reschedule / address note / delivery
   instructions) that the merchant must approve. Nothing else is
   exposed by the API. Bilingual via window.I18N (i18n.js);
   every user-visible string comes from the dictionary.
   Design: docs/UX.md. */
const { esc, icon, money, when, emptyState, toast, busy } = window.UI;
const { t } = window.I18N;
document.querySelectorAll("[data-icon]").forEach((el) => {
  el.innerHTML = icon(el.getAttribute("data-icon"));
});
const STEP_OF = { new: 1, assigned: 2, picked_up: 3, in_transit: 3,
  delivered: 4, failed: 3, returned: 4, cancelled: 4 };
/* Statuses where a change request no longer makes sense. */
const REQUEST_CLOSED = ["delivered", "cancelled", "returned"];
const token = decodeURIComponent(location.pathname.replace(/^\/track\//, ""));
const statusSentence = (status) =>
  window.I18N.dictionaries.ar["track.status." + status]
    ? t("track.status." + status) : status;

/* The 60s refresh and language switches re-render the card;
   keep whatever the customer typed in the request form. */
function captureRequestForm() {
  const form = document.getElementById("trackRequestForm");
  if (!form) return null;
  return {
    type: form.querySelector("#reqType").value,
    start: form.querySelector("#reqStart").value,
    end: form.querySelector("#reqEnd").value,
    note: form.querySelector("#reqNote").value,
    result: document.getElementById("reqResult")?.innerHTML || "",
  };
}
function requestFormHtml() {
  return '<form id="trackRequestForm" class="u24" novalidate>' +
    '<h2 class="u41">' + esc(t("track.req.title")) + "</h2>" +
    '<p class="muted">' + esc(t("track.req.intro")) + "</p>" +
    '<div class="field"><label for="reqType">' +
    esc(t("track.req.typeLabel")) + "</label>" +
    '<select id="reqType">' +
    '<option value="reschedule">' + esc(t("track.req.typeReschedule")) +
    "</option>" +
    '<option value="address_note">' + esc(t("track.req.typeAddressNote")) +
    "</option>" +
    '<option value="delivery_instructions">' +
    esc(t("track.req.typeInstructions")) + "</option>" +
    "</select></div>" +
    '<div id="reqWindow">' +
    '<div class="field"><label for="reqStart">' +
    esc(t("track.req.windowStart")) + "</label>" +
    '<input id="reqStart" type="datetime-local"></div>' +
    '<div class="field"><label for="reqEnd">' +
    esc(t("track.req.windowEnd")) + "</label>" +
    '<input id="reqEnd" type="datetime-local"></div></div>' +
    '<div class="field"><label for="reqNote">' +
    esc(t("track.req.noteLabel")) + "</label>" +
    '<textarea id="reqNote" maxlength="500" placeholder="' +
    esc(t("track.req.notePlaceholder")) + '"></textarea></div>' +
    '<div id="reqResult" aria-live="polite"></div>' +
    '<button class="btn block lg" id="reqSubmit" type="submit">' +
    esc(t("track.req.submit")) + "</button></form>";
}
function wireRequestForm(saved) {
  const form = document.getElementById("trackRequestForm");
  if (!form) return;
  const type = form.querySelector("#reqType");
  const start = form.querySelector("#reqStart");
  const end = form.querySelector("#reqEnd");
  const note = form.querySelector("#reqNote");
  const result = document.getElementById("reqResult");
  const syncWindow = () => {
    document.getElementById("reqWindow").classList
      .toggle("hidden", type.value !== "reschedule");
  };
  if (saved) {
    type.value = saved.type;
    start.value = saved.start;
    end.value = saved.end;
    note.value = saved.note;
    result.innerHTML = saved.result;
  }
  syncWindow();
  type.onchange = syncWindow;
  const showResult = (message, ok) => {
    result.innerHTML = '<div class="banner ' + (ok ? "info" : "err") +
      ' u43">' + icon(ok ? "check" : "alert") + "<div>" +
      esc(message) + "</div></div>";
    toast(message, ok);
  };
  form.onsubmit = async (e) => {
    e.preventDefault();
    const body = { type: type.value };
    if (type.value === "reschedule") {
      if (!start.value || !end.value) {
        return showResult(t("track.req.needWindow"), false);
      }
      const startAt = new Date(start.value);
      const endAt = new Date(end.value);
      if (Number.isNaN(startAt.getTime()) ||
          Number.isNaN(endAt.getTime()) || endAt <= startAt) {
        return showResult(t("track.req.badWindow"), false);
      }
      body.requestedWindowStart = startAt.toISOString();
      body.requestedWindowEnd = endAt.toISOString();
    } else if (!note.value.trim()) {
      return showResult(t("track.req.needNote"), false);
    }
    if (note.value.trim()) body.note = note.value.trim();
    await busy(form.querySelector("#reqSubmit"), async () => {
      try {
        const res = await fetch(
          "/track/" + encodeURIComponent(token) + "/requests", {
            method: "POST",
            headers: { "content-type": "application/json",
              accept: "application/json" },
            credentials: "same-origin",
            body: JSON.stringify(body),
          });
        await res.json().catch(() => ({}));
        if (res.status === 429) {
          return showResult(t("track.req.rateLimited"), false);
        }
        if (!res.ok) return showResult(t("track.req.error"), false);
        note.value = "";
        showResult(t("track.req.success"), true);
      } catch {
        showResult(t("track.req.error"), false);
      }
    });
  };
}
/* Embedded map (docs/MAPS.md): the API sends a driver marker
   only while sharing is on and the order is in transit; the map
   itself is off until the operator configures a tile service.
   Either way the customer sees a clear empty state, never a
   broken tile grid. Refresh follows the server interval. */
let refreshMs = 60000;
function mapAgeLabel(ageSeconds) {
  if (ageSeconds == null || ageSeconds < 60) return t("track.map.ageNow");
  if (ageSeconds < 3600) {
    return t("track.map.ageMinutes",
      { n: Math.round(ageSeconds / 60) });
  }
  return t("track.map.ageHours", { n: Math.round(ageSeconds / 3600) });
}
function mapSectionHtml() {
  return '<div class="track-map"><h2 class="u41">' +
    esc(t("track.map.title")) + "</h2>" +
    '<div id="trackMap" role="img" aria-label="' +
    esc(t("track.map.aria")) + '"></div></div>';
}
function wireMap(tr) {
  const host = document.getElementById("trackMap");
  if (!host || !window.LiveMap) return;
  const map = tr.map || { enabled: false, driver: null };
  if (map.refreshSeconds) {
    refreshMs = Math.max(10, map.refreshSeconds) * 1000;
  }
  const driver = map.driver;
  window.LiveMap.render(host, {
    tileUrl: map.tileUrl,
    attribution: map.attribution,
    maxZoom: map.maxZoom,
    markers: driver
      ? [{ lat: driver.lat, lng: driver.lng,
           label: t("track.map.marker"),
           sublabel: mapAgeLabel(driver.ageSeconds) }]
      : [],
    emptyTitle: map.enabled
      ? t("track.map.hiddenTitle") : t("track.map.offTitle"),
    emptyBody: map.enabled
      ? t("track.map.hiddenBody") : t("track.map.offBody"),
    zoomInLabel: t("track.map.zoomIn"),
    zoomOutLabel: t("track.map.zoomOut"),
  });
}
async function load() {
  const body = document.getElementById("trackBody");
  const savedForm = captureRequestForm();
  try {
    const res = await fetch("/track/" + encodeURIComponent(token), {
      headers: { accept: "application/json" },
      credentials: "same-origin",
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error("not found");
    const tr = data.tracking;
    const last = tr.timeline.length - 1;
    const step = STEP_OF[tr.status] || 1;
    body.innerHTML =
      '<div class="muted">' + esc(t("track.orderFrom")) +
      ' <b class="u26">' + esc(tr.merchantName) + "</b></div>" +
      '<div class="track-status">' + esc(statusSentence(tr.status)) +
      "</div>" +
      (tr.timeline[last]
        ? '<div class="muted">' +
          esc(t("track.lastUpdate", { when: when(tr.timeline[last].at) })) +
          "</div>"
        : "") +
      '<div class="progress-steps" aria-hidden="true">' +
      [1, 2, 3, 4].map((i) =>
        '<span class="' + (i <= step ? "done" : "") + '"></span>').join("") +
      "</div>" +
      (tr.codAmountMinor > 0 && tr.status !== "delivered"
        ? '<div class="track-cod"><span>' + esc(t("track.codPrepare")) +
          '</span><span class="money u27">' +
          money(tr.codAmountMinor) + "</span></div>"
        : tr.codAmountMinor > 0
          ? '<div class="track-cod"><span>' + esc(t("track.codAmount")) +
            '</span><span class="money">' + money(tr.codAmountMinor) +
            "</span></div>"
          : '<div class="track-cod"><span>' + esc(t("track.payment")) +
            "</span><b>" + esc(t("track.prepaid")) + "</b></div>") +
      mapSectionHtml() +
      '<ul class="timeline">' +
      tr.timeline.map((e, i) =>
        '<li class="done' + (i === last ? " current" : "") + '">' +
        '<div class="t-title">' + esc(statusSentence(e.status)) + "</div>" +
        '<div class="t-when">' + esc(when(e.at)) + "</div></li>").join("") +
      "</ul>" +
      (REQUEST_CLOSED.includes(tr.status) ? "" : requestFormHtml());
    wireMap(tr);
    wireRequestForm(savedForm);
  } catch {
    body.innerHTML = emptyState({
      icon: "search",
      title: t("track.notFoundTitle"),
      body: t("track.notFoundBody"),
    });
  }
}
window.I18N.onChange(() => load());
async function refreshLoop() {
  await load();
  setTimeout(refreshLoop, refreshMs);
}
refreshLoop();
