import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

/**
 * Wave 5 UI slice — static checks over apps/web/public only:
 * dark mode, accessibility basics, merchant inbox view.
 * No server needed; the inbox API contract is asserted as
 * referenced strings in app.js.
 */
const pub = (name: string) =>
  readFileSync(new URL(`../../web/public/${name}`, import.meta.url), "utf8");
const HTML = ["index.html", "driver.html", "admin.html", "track.html"];
const JS = ["ui.js", "app.js", "driver.js", "admin.js", "track.js"];
const css = pub("style.css");
const ui = pub("ui.js");
const app = pub("app.js");

test("CSP hygiene: no inline style attributes, no native dialogs", () => {
  for (const name of [...HTML, ...JS]) {
    const src = pub(name);
    assert.doesNotMatch(src, /\sstyle\s*=/, `${name}: inline style attribute`);
    assert.doesNotMatch(src, /(?<![\w.])(alert|confirm|prompt)\s*\(/,
      `${name}: native alert/confirm/prompt`);
  }
});

test("dark mode: data-theme tokens, system preference, persistence", () => {
  assert.match(css, /:root\[data-theme="dark"\]\s*\{/);
  assert.match(css, /@media\(prefers-color-scheme:dark\)/);
  assert.match(css, /color-scheme:dark/);
  // Dark block redefines surfaces/text/borders (inputs, tables and
  // chips all read these tokens).
  const dark = css.match(/:root\[data-theme="dark"\]\{([\s\S]*?)\n\}/)![1];
  for (const token of ["--bg", "--surface", "--surface-2", "--ink",
    "--ink-2", "--muted", "--line", "--line-strong", "--accent",
    "--amber-soft", "--blue-soft", "--green-soft", "--red-soft",
    "--gray-soft"]) {
    assert.match(dark, new RegExp(token + ":"), `dark token ${token}`);
  }
  assert.match(ui, /prefers-color-scheme: dark/);
  assert.match(ui, /localStorage\.setItem\(THEME_KEY/);
  assert.match(ui, /localStorage\.getItem\(THEME_KEY\)/);
  assert.match(ui, /setAttribute\("data-theme"/);
  // Toggle in merchant, driver and admin shells (and tracking).
  for (const name of HTML) {
    assert.match(pub(name), /data-theme-toggle/, `${name}: theme toggle`);
    assert.match(
      pub(name),
      /aria-label="التبديل إلى الوضع الداكن"|data-i18n-aria="common\.themeToggle"/,
      `${name}: toggle aria-label`,
    );
    assert.match(pub(name), /aria-pressed=/, `${name}: toggle aria-pressed`);
  }
});

test("accessibility: skip link, aria-live toasts, focus-visible, tabs", () => {
  for (const name of HTML) {
    const src = pub(name);
    assert.match(src, /class="skip-link" href="#/, `${name}: skip link`);
    assert.match(src, /تخطَّ إلى المحتوى|data-i18n="common\.skipToContent"/, `${name}: skip link text`);
    assert.match(src, /id="toasts" aria-live="polite"/,
      `${name}: aria-live toast region`);
  }
  assert.match(css, /\.skip-link:focus/);
  assert.match(css, /:focus-visible\{outline:3px solid var\(--accent\)/);
  assert.match(ui, /aria-live", "polite"/);
  // Dialog/drawer/sheet focus management + Escape.
  assert.match(ui, /function trapTab/);
  assert.match(ui, /function focusFirst/);
  assert.match(ui, /e\.key === "Escape"/);
  assert.match(app, /drawerPrevFocus/);
  assert.match(pub("driver.js"), /sheetPrevFocus/);
  // Arrow-key tab navigation (auth tabs + order filter tabs).
  assert.match(ui, /ArrowLeft/);
  assert.match(ui, /ArrowRight/);
  assert.match(app, /wireTabs\(document\.querySelector\("\.auth-tabs"\)/);
  assert.match(app, /wireTabs\(root\.querySelector\("\.filter-tabs"\)/);
  assert.match(pub("index.html"), /role="tab" aria-selected=/);
  assert.match(app, /role="tab" data-filter=/);
});

test("contrast: key text pairs pass 4.5:1 in both themes", () => {
  const vars = (block: string) => Object.fromEntries(
    [...block.matchAll(/(--[\w-]+):(#[0-9a-f]{6})/gi)]
      .map((m) => [m[1], m[2]]));
  const light = vars(css.match(/:root\{([\s\S]*?)\n\}/)![1]);
  const dark = { ...light,
    ...vars(css.match(/:root\[data-theme="dark"\]\{([\s\S]*?)\n\}/)![1]) };
  const lum = (hex: string) => {
    const [r, g, b] = [1, 3, 5].map((i) => {
      const c = parseInt(hex.slice(i, i + 2), 16) / 255;
      return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
    });
    return 0.2126 * r + 0.7152 * g + 0.0722 * b;
  };
  const ratio = (a: string, b: string) => {
    const [hi, lo] = [lum(a), lum(b)].sort((x, y) => y - x);
    return (hi + 0.05) / (lo + 0.05);
  };
  const pairs: [string, string][] = [
    ["--ink", "--surface"], ["--ink", "--bg"],
    ["--ink-2", "--surface"], ["--muted", "--surface"],
    ["--muted", "--bg"], ["--accent", "--surface"],
    ["--accent-ink", "--accent"], ["--amber", "--amber-soft"],
    ["--blue", "--blue-soft"], ["--green", "--green-soft"],
    ["--red", "--red-soft"], ["--ink-2", "--gray-soft"],
  ];
  for (const [theme, v] of [["light", light], ["dark", dark]] as const) {
    for (const [fg, bg] of pairs) {
      assert.ok(v[fg] && v[bg], `${theme}: ${fg}/${bg} defined`);
      assert.ok(ratio(v[fg], v[bg]) >= 4.5,
        `${theme}: ${fg} on ${bg} = ${ratio(v[fg], v[bg]).toFixed(2)} < 4.5`);
    }
  }
});

test("merchant inbox: nav, badge, endpoints, states, escaping", () => {
  assert.match(app, /id: "inbox", label: "التنبيهات", icon: "bell"/);
  assert.match(app, /inboxUnread/);
  assert.match(app, /api\("GET", mp\("\/inbox"\)\)/);
  assert.match(app, /"\/inbox\/" \+ encodeURIComponent\(b\.getAttribute\("data-alert-ack"\)\) \+ "\/ack"/);
  assert.match(app, /"\/inbox\/" \+ encodeURIComponent\(b\.getAttribute\("data-alert-snooze"\)\) \+ "\/snooze"/);
  assert.match(app, /\{ minutes: 60 \}/);
  // Loading / empty / error states.
  assert.match(app, /async function renderInbox\(\) \{\n  const root = \$\("viewRoot"\);\n  root\.innerHTML = skeletonRows/);
  assert.match(app, /title: "لا تنبيهات"/);
  assert.match(app, /errorState\(err\.message\);\n    wireRetry\(root, renderInbox\)/);
  // Server-provided alert fields are escaped before rendering.
  for (const field of ["a.title", "a.body", "a.kind", "a.id", "a.orderId"]) {
    assert.match(app, new RegExp("esc\\(" + field.replace(".", "\\.") + "\\)"),
      `esc(${field})`);
  }
  assert.match(css, /\.alert-card/);
});
