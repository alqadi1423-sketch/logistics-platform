import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import vm from "node:vm";

/**
 * Wave 7 i18n — static checks over apps/web/public: the ar/en
 * dictionary in i18n.js, bilingual tracking + driver pages, the
 * customer self-service request form, and dir switching.
 * The merchant dashboard stays Arabic and is not touched.
 * Endpoint behavior is covered by the API tests.
 */
const pub = (name: string) =>
  readFileSync(new URL(`../../web/public/${name}`, import.meta.url), "utf8");
const i18nSrc = pub("i18n.js");
const trackHtml = pub("track.html");
const trackJs = pub("track.js");
const driverHtml = pub("driver.html");
const driverJs = pub("driver.js");

/** Run i18n.js in a vm sandbox with browser stubs. */
function loadI18n({ search = "", stored = null as string | null } = {}) {
  const store = new Map<string, string>();
  if (stored) store.set("lang.v1", stored);
  const elements: Record<string, unknown[]> = {
    "[data-i18n]": [], "[data-i18n-aria]": [],
    "[data-i18n-placeholder]": [], "[data-i18n-title]": [],
  };
  const documentStub = {
    documentElement: { lang: "", dir: "" },
    readyState: "complete",
    querySelectorAll: (sel: string) => elements[sel] ?? [],
    addEventListener: () => {},
  };
  const sandbox: Record<string, unknown> = {
    window: {},
    document: documentStub,
    location: { search },
    localStorage: {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => store.set(k, v),
    },
    URLSearchParams,
    setTimeout,
  };
  vm.createContext(sandbox);
  vm.runInContext(i18nSrc, sandbox);
  const I18N = (sandbox.window as { I18N: never }).I18N as {
    t: (key: string, params?: Record<string, unknown>) => string;
    lang: () => string;
    setLang: (lang: string) => string;
    applyStatic: (root?: unknown) => void;
    dictionaries: Record<string, Record<string, string>>;
  };
  return { I18N, store, elements, documentStub };
}

const { I18N } = loadI18n();
const arKeys = Object.keys(I18N.dictionaries.ar).sort();
const enKeys = Object.keys(I18N.dictionaries.en).sort();

test("dictionaries: identical ar/en key sets, values, placeholders", () => {
  assert.deepEqual(enKeys, arKeys);
  assert.ok(arKeys.length >= 150, `key count ${arKeys.length}`);
  for (const key of arKeys) {
    for (const lang of ["ar", "en"]) {
      const value = I18N.dictionaries[lang][key];
      assert.equal(typeof value, "string", `${lang} ${key}`);
      assert.ok(value.trim().length > 0, `${lang} ${key} empty`);
    }
    const placeholders = (s: string) =>
      [...s.matchAll(/\{(\w+)\}/g)].map((m) => m[1]).sort();
    assert.deepEqual(
      placeholders(I18N.dictionaries.en[key]),
      placeholders(I18N.dictionaries.ar[key]),
      `placeholder mismatch: ${key}`);
  }
});

test("every key used by track/driver exists in both dictionaries", () => {
  const used = new Set<string>();
  for (const src of [trackJs, driverJs]) {
    // Literal t("...") calls; dynamic prefixes end with "." and
    // are covered by the family test below.
    for (const m of src.matchAll(/\bt\("([^"]+)"/g)) {
      if (!m[1].endsWith(".")) used.add(m[1]);
    }
    // Key-like string literals (e.g. the labelKeys map).
    for (const m of src.matchAll(/"([a-z]+(?:\.[a-zA-Z_]+)+)"/g)) {
      if (arKeys.includes(m[1])) used.add(m[1]);
    }
  }
  for (const src of [trackHtml, driverHtml]) {
    for (const m of src.matchAll(
      /data-i18n(?:-aria|-placeholder|-title)?="([^"]+)"/g)) {
      used.add(m[1]);
    }
  }
  assert.ok(used.size >= 140, `used keys ${used.size}`);
  for (const key of used) {
    assert.ok(key in I18N.dictionaries.ar, `missing ar key: ${key}`);
    assert.ok(key in I18N.dictionaries.en, `missing en key: ${key}`);
  }
  // No dead dictionary entries outside the dynamic families.
  const dynamic = /^(status|track\.status|reason|earn\.kind|ack)\./;
  for (const key of arKeys) {
    if (!dynamic.test(key)) {
      assert.ok(used.has(key), `unused dictionary key: ${key}`);
    }
  }
});

test("dynamic key families are complete in both languages", () => {
  const statuses = ["new", "assigned", "picked_up", "in_transit",
    "delivered", "failed", "returned", "cancelled"];
  for (const status of statuses) {
    for (const prefix of ["status.", "track.status."]) {
      assert.ok(prefix + status in I18N.dictionaries.ar,
        `ar ${prefix}${status}`);
      assert.ok(prefix + status in I18N.dictionaries.en,
        `en ${prefix}${status}`);
    }
  }
  // Canonical reason codes parsed from driver.js arrays.
  const reasonCodes = new Set<string>();
  for (const name of ["FAIL_REASONS", "RETURN_REASONS"]) {
    const block = driverJs.match(
      new RegExp(`const ${name} = \\[([^\\]]+)\\]`));
    assert.ok(block, `${name} array present`);
    for (const m of block[1].matchAll(/"([a-z_]+)"/g)) {
      reasonCodes.add(m[1]);
    }
  }
  assert.ok(reasonCodes.size >= 9, `reason codes ${reasonCodes.size}`);
  for (const code of reasonCodes) {
    assert.ok("reason." + code in I18N.dictionaries.ar, `ar reason.${code}`);
    assert.ok("reason." + code in I18N.dictionaries.en, `en reason.${code}`);
  }
  for (const kind of ["delivery", "failed_attempt", "return"]) {
    assert.ok("earn.kind." + kind in I18N.dictionaries.en, kind);
  }
  for (const ack of ["pending", "acknowledged", "disputed"]) {
    assert.ok("ack." + ack in I18N.dictionaries.en, ack);
  }
});

test("language resolution, dir switching, persistence, t() fallback", () => {
  // Default Arabic, RTL.
  const fresh = loadI18n();
  assert.equal(fresh.I18N.lang(), "ar");
  assert.equal(fresh.documentStub.documentElement.lang, "ar");
  assert.equal(fresh.documentStub.documentElement.dir, "rtl");
  // setLang flips dir/lang, persists, translates, interpolates.
  fresh.I18N.setLang("en");
  assert.equal(fresh.I18N.lang(), "en");
  assert.equal(fresh.documentStub.documentElement.lang, "en");
  assert.equal(fresh.documentStub.documentElement.dir, "ltr");
  assert.equal(fresh.store.get("lang.v1"), "en");
  assert.equal(fresh.I18N.t("track.orderFrom"), "Your order from");
  assert.equal(
    fresh.I18N.t("driver.tasksRemaining", { count: 3 }),
    "3 tasks remaining");
  fresh.I18N.setLang("ar");
  assert.equal(fresh.documentStub.documentElement.dir, "rtl");
  assert.equal(fresh.store.get("lang.v1"), "ar");
  // Unknown key falls back to the key itself; bad lang is ignored.
  assert.equal(fresh.I18N.t("no.such.key"), "no.such.key");
  assert.equal(fresh.I18N.setLang("fr"), "ar");
  // Stored language is honored; ?lang= overrides it.
  assert.equal(loadI18n({ stored: "en" }).I18N.lang(), "en");
  assert.equal(loadI18n({ stored: "en", search: "?lang=ar" }).I18N.lang(),
    "ar");
  assert.equal(loadI18n({ search: "?lang=en" }).I18N.lang(), "en");
  assert.equal(loadI18n({ search: "?lang=xx" }).I18N.lang(), "ar");
  // Source-level dir logic (rtl for ar, ltr otherwise).
  assert.match(i18nSrc, /dir = next === "ar" \? "rtl" : "ltr"/);
  assert.match(i18nSrc, /"lang\.v1"/);
});

test("applyStatic fills text, aria-label, placeholder, title", () => {
  const { I18N: i18n, elements } = loadI18n();
  const fakeEl = (attr: string, key: string) => {
    const el = {
      textContent: "",
      attrs: {} as Record<string, string>,
      getAttribute: (name: string) => (name === attr ? key : null),
      setAttribute(name: string, value: string) { el.attrs[name] = value; },
    };
    return el;
  };
  const text = fakeEl("data-i18n", "track.brandSub");
  const aria = fakeEl("data-i18n-aria", "common.themeToggle");
  const placeholder = fakeEl("data-i18n-placeholder", "track.req.notePlaceholder");
  const title = fakeEl("data-i18n-title", "driver.logout");
  elements["[data-i18n]"] = [text];
  elements["[data-i18n-aria]"] = [aria];
  elements["[data-i18n-placeholder]"] = [placeholder];
  elements["[data-i18n-title]"] = [title];
  i18n.setLang("en");
  assert.equal(text.textContent, "Order tracking");
  assert.equal(aria.attrs["aria-label"], "Toggle light/dark theme");
  assert.equal(placeholder.attrs.placeholder, "Write the details here…");
  assert.equal(title.attrs.title, "Sign out");
});

test("no hardcoded Arabic strings in track.js/driver.js", () => {
  const stripComments = (src: string) => src
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/^\s*\/\/.*$/gm, "");
  for (const [name, src] of [["track.js", trackJs],
    ["driver.js", driverJs]] as const) {
    const code = stripComments(src);
    assert.doesNotMatch(code, /[؀-ۿ]/,
      `${name}: Arabic outside the dictionary`);
    // Status labels come from i18n, not ui.js STATUS_AR.
    assert.doesNotMatch(code, /STATUS_AR/, `${name}: STATUS_AR`);
  }
  assert.match(driverJs, /statusChip\(order\.status\)/);
  assert.match(driverJs, /t\("status\." \+ status\)/);
  assert.match(trackJs, /t\("track\.status\." \+ status\)/);
});

test("pages load /i18n.js before their script and offer a toggle", () => {
  for (const [name, html, script] of [
    ["track.html", trackHtml, "/track.js"],
    ["driver.html", driverHtml, "/driver.js"],
  ] as const) {
    const i18nAt = html.indexOf('src="/i18n.js"');
    const scriptAt = html.indexOf(`src="${script}"`);
    assert.ok(i18nAt >= 0, `${name}: /i18n.js script tag`);
    assert.ok(scriptAt > i18nAt, `${name}: i18n before ${script}`);
    assert.match(html, /data-lang-toggle/, `${name}: language toggle`);
  }
  // Re-render dynamic surfaces on language change.
  assert.match(trackJs, /I18N\.onChange/);
  assert.match(driverJs, /I18N\.onChange/);
});

test("tracking self-service form: types, window, errors, gating", () => {
  assert.match(trackJs, /"\/track\/" \+ encodeURIComponent\(token\) \+ "\/requests"/);
  for (const type of ["reschedule", "address_note",
    "delivery_instructions"]) {
    assert.ok(trackJs.includes(`value="${type}"`), `type ${type}`);
  }
  assert.match(trackJs, /requestedWindowStart/);
  assert.match(trackJs, /requestedWindowEnd/);
  assert.match(trackJs, /type="datetime-local"/);
  // Window fields only for reschedule; note required otherwise.
  assert.match(trackJs, /type\.value !== "reschedule"/);
  assert.match(trackJs, /track\.req\.needNote/);
  // Success = pending merchant approval; 429 has its own message.
  assert.match(trackJs, /track\.req\.success/);
  assert.match(trackJs, /res\.status === 429/);
  assert.match(trackJs, /track\.req\.rateLimited/);
  assert.match(I18N.dictionaries.en["track.req.success"], /pending/);
  // Hidden once delivered/cancelled/returned.
  assert.match(trackJs,
    /REQUEST_CLOSED = \["delivered", "cancelled", "returned"\]/);
  assert.match(trackJs, /REQUEST_CLOSED\.includes\(tr\.status\)/);
});
