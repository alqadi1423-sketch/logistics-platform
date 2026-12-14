import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

/**
 * Wave 11 accessibility static checks (expands wave5-ui): every
 * form control in the HTML shells and JS string templates has an
 * accessible name (associated <label for>, wrapping <label>,
 * aria-label, aria-labelledby, or data-i18n-aria), every <img>
 * has alt, every <button> has an accessible name, no positive
 * tabindex, skip links + focus-visible exist, and the style.css
 * colour tokens meet WCAG contrast (4.5:1 text, 3:1 large/UI)
 * in light and dark themes.
 *
 * Static limits, stated honestly: this reads source text, not a
 * rendered DOM. Dynamic ids built by concatenation are matched by
 * normalizing the raw attribute text on both sides; a control
 * whose label is attached later via JS would be a false positive
 * here and must be fixed in source or the check revisited.
 */
const pub = (name: string) =>
  readFileSync(new URL(`../../web/public/${name}`, import.meta.url), "utf8");
const HTML = ["index.html", "driver.html", "admin.html", "track.html"];
const JS = ["ui.js", "app.js", "driver.js", "admin.js", "track.js", "i18n.js"];
const css = pub("style.css");

const lineOf = (src: string, index: number) =>
  src.slice(0, index).split("\n").length;

/** Raw attribute text with concatenation punctuation removed, so
 *  id="map-' + field + '" and for="map-' + field + '">' compare
 *  equal, as do the fully dynamic id="' + id + '" pair. */
const normalizeAttr = (raw: string) => raw.replace(/[\s'"<>+]/g, "");

function attrValue(tag: string, name: string): string | null {
  const match = new RegExp(`\\b${name}="([^"]*)"`).exec(tag);
  return match ? match[1] : null;
}

function openingTags(src: string, names: string[]) {
  const tags: { name: string; tag: string; index: number; end: number }[] = [];
  const pattern = new RegExp(`<(${names.join("|")})\\b`, "g");
  for (const match of src.matchAll(pattern)) {
    const end = src.indexOf(">", match.index);
    if (end === -1) continue;
    tags.push({
      name: match[1],
      tag: src.slice(match.index, end + 1),
      index: match.index,
      end,
    });
  }
  return tags;
}

test("a11y: every input/select/textarea has an accessible name", () => {
  const failures: string[] = [];
  let checked = 0;
  for (const name of [...HTML, ...JS]) {
    const src = pub(name);
    const labelFors = new Set(
      [...src.matchAll(/<label\b[^>]*\bfor="([^"]*)"/g)]
        .map((m) => normalizeAttr(m[1])),
    );
    for (const { name: tagName, tag, index } of
      openingTags(src, ["input", "select", "textarea"])) {
      if (/\btype="hidden"/.test(tag)) continue;
      checked += 1;
      const ariaLabel = attrValue(tag, "aria-label");
      if (ariaLabel !== null && normalizeAttr(ariaLabel).length > 0) continue;
      if (attrValue(tag, "aria-labelledby")) continue;
      if (attrValue(tag, "data-i18n-aria")) continue;
      const id = attrValue(tag, "id");
      if (id !== null && labelFors.has(normalizeAttr(id))) continue;
      // Wrapping <label> ... <input> ... </label> in the template.
      const before = src.slice(Math.max(0, index - 600), index);
      const labelStart = before.lastIndexOf("<label");
      if (labelStart !== -1 && !before.slice(labelStart).includes("</label>")) {
        continue;
      }
      failures.push(`${name}:${lineOf(src, index)} <${tagName}> ${tag.slice(0, 120)}`);
    }
  }
  assert.ok(checked > 100, `expected many controls, checked ${checked}`);
  assert.deepEqual(failures, [], `unlabelled controls:\n${failures.join("\n")}`);
});

test("a11y: every img has alt and every button has an accessible name", () => {
  const failures: string[] = [];
  let buttons = 0;
  let images = 0;
  for (const name of [...HTML, ...JS]) {
    const src = pub(name);
    for (const { tag, index } of openingTags(src, ["img"])) {
      images += 1;
      if (attrValue(tag, "alt") === null) {
        failures.push(`${name}:${lineOf(src, index)} <img> without alt: ${tag.slice(0, 120)}`);
      }
    }
    for (const { tag, index, end } of openingTags(src, ["button"])) {
      buttons += 1;
      const ariaLabel = attrValue(tag, "aria-label");
      if (ariaLabel !== null && normalizeAttr(ariaLabel).length > 0) continue;
      if (attrValue(tag, "aria-labelledby")) continue;
      if (attrValue(tag, "data-i18n-aria")) continue;
      if (attrValue(tag, "data-i18n")) continue;
      const close = src.indexOf("</button>", end);
      const content = close === -1 ? "" : src.slice(end + 1, close);
      // Dynamic label text (escaped) is a name; icon() alone is not.
      if (/\besc\(/.test(content)) continue;
      const withoutIcons = content.replace(/\bicon\([^)]*\)/g, " ");
      const quoted = [...withoutIcons.matchAll(/'([^']*)'|"([^"]*)"/g)]
        .map((m) => m[1] ?? m[2] ?? "")
        .join(" ");
      const bare = withoutIcons
        .replace(/<[^>]*>/g, " ")
        .replace(/'[^']*'|"[^"]*"/g, " ");
      const text = `${quoted} ${bare}`.replace(/[<>'"+]/g, " ").trim();
      if (/[\p{L}\p{N}]/u.test(text)) continue;
      failures.push(
        `${name}:${lineOf(src, index)} <button> without name: ${tag.slice(0, 120)}`,
      );
    }
  }
  assert.ok(buttons > 100, `expected many buttons, checked ${buttons}`);
  assert.ok(images >= 1, "expected at least the proof-photo img");
  assert.deepEqual(failures, [], `unnamed elements:\n${failures.join("\n")}`);
});

test("a11y: no positive tabindex; skip link and focus-visible present", () => {
  for (const name of [...HTML, ...JS]) {
    const src = pub(name);
    for (const match of src.matchAll(/\btabindex="(-?\d+)"/g)) {
      assert.ok(
        Number(match[1]) <= 0,
        `${name}:${lineOf(src, match.index)} positive tabindex=${match[1]}`,
      );
    }
    // Dynamic tabindex (roving tabs) may only yield 0 or -1.
    for (const match of src.matchAll(/\btabindex="'\s*\+([\s\S]{0,120}?)\+\s*'/g)) {
      const literals = [...match[1].matchAll(/"(-?\d+)"/g)]
        .map((m) => Number(m[1]));
      assert.ok(
        literals.every((v) => v <= 0),
        `${name}:${lineOf(src, match.index)} dynamic tabindex yields ${literals}`,
      );
    }
  }
  for (const name of HTML) {
    assert.match(pub(name), /class="skip-link" href="#/, `${name}: skip link`);
  }
  assert.match(css, /\.skip-link:focus\{/, "skip link visible on focus");
  assert.match(css, /:focus-visible\{outline:[23]px solid var\(--accent\)/,
    "focus-visible outline");
});

test("a11y contrast: text pairs >= 4.5 and UI pairs >= 3 in both themes", () => {
  const vars = (block: string) => Object.fromEntries(
    [...block.matchAll(/(--[\w-]+):(#[0-9a-f]{6})/gi)]
      .map((m) => [m[1], m[2]]),
  );
  const light = vars(css.match(/:root\{([\s\S]*?)\n\}/)![1]);
  const dark = {
    ...light,
    ...vars(css.match(/:root\[data-theme="dark"\]\{([\s\S]*?)\n\}/)![1]),
  };
  // The prefers-color-scheme block must carry the same dark tokens.
  const mediaDark = vars(
    css.match(/@media\(prefers-color-scheme:dark\)\{[\s\S]*?:root:not\(\[data-theme="light"\]\)\{([\s\S]*?)\n  \}/)![1],
  );
  for (const token of ["--bg", "--surface", "--ink", "--muted", "--accent"]) {
    assert.equal(mediaDark[token], dark[token],
      `media dark ${token} matches data-theme dark`);
  }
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
  // Normal text (WCAG AA 4.5:1): body/secondary/muted/placeholder,
  // link accent, and status colours on every surface they sit on,
  // plus filled-button and chip foreground/background pairs.
  const textPairs: [string, string][] = [];
  for (const fg of ["--ink", "--ink-2", "--muted", "--placeholder",
    "--accent", "--amber", "--blue", "--green", "--red"]) {
    for (const bg of ["--bg", "--surface", "--surface-2"]) {
      textPairs.push([fg, bg]);
    }
  }
  textPairs.push(
    ["--accent-ink", "--accent"], ["--red-ink", "--red"],
    ["--accent", "--accent-soft"], ["--amber", "--amber-soft"],
    ["--amber-ink", "--amber-soft"], ["--blue", "--blue-soft"],
    ["--green", "--green-soft"], ["--red", "--red-soft"],
    ["--ink-2", "--gray-soft"], ["--ink", "--accent-soft"],
  );
  // Large text / non-text UI (WCAG 3:1): focus outline (accent)
  // and the strong border that bounds inputs and secondary buttons.
  const uiPairs: [string, string][] = [
    ["--accent", "--bg"], ["--accent", "--surface"],
    ["--line-strong", "--bg"], ["--line-strong", "--surface"],
    ["--line-strong", "--surface-2"],
  ];
  for (const [theme, v] of [["light", light], ["dark", dark]] as const) {
    for (const [fg, bg] of textPairs) {
      assert.ok(v[fg] && v[bg], `${theme}: ${fg}/${bg} defined`);
      assert.ok(
        ratio(v[fg], v[bg]) >= 4.5,
        `${theme}: text ${fg} on ${bg} = ${ratio(v[fg], v[bg]).toFixed(2)} < 4.5`,
      );
    }
    for (const [fg, bg] of uiPairs) {
      assert.ok(v[fg] && v[bg], `${theme}: ${fg}/${bg} defined`);
      assert.ok(
        ratio(v[fg], v[bg]) >= 3,
        `${theme}: UI ${fg} on ${bg} = ${ratio(v[fg], v[bg]).toFixed(2)} < 3`,
      );
    }
  }
});
