#!/usr/bin/env node
/**
 * Dependency-free consistency audit for the governance documents.
 *
 *   node scripts/consistency-audit.mjs [--root <dir>] [--tests <N>]
 *
 * Checks that the numbers the project claims about itself still match
 * the rows/files they claim to count, so registers cannot silently go
 * stale as waves land:
 *
 *   scope      docs/SCOPE-REGISTER.md S-### rows + status column vs
 *              the register's own summary line and the README claim;
 *              also the summary's "after wave N" vs the header wave.
 *   decisions  docs/DECISIONS.md D-### rows unique/sequential and
 *              vs its "المجموع" total claim when present.
 *   spec-br    docs/SPEC.md BR-### definition rows unique, distinct
 *              BR ids sequential with no gaps, README rule-count
 *              claim, and every BR id referenced from
 *              docs/GAP-ANALYSIS.md / docs/DECISIONS.md (including
 *              BR-091..096 and BR-076/078 shorthand) exists in SPEC.
 *   tests      README test-count claim. HONEST LIMIT: by default this
 *              counts `test(` declarations at line start in the test
 *              files, which is only an approximation of the runtime
 *              total — loop-generated tests register more cases than
 *              declarations, and helpers/subtests skew it further.
 *              So by default a mismatch is a WARN, and only a wild
 *              divergence (>25% and >25 tests) FAILs. Pass the real
 *              total from a test run as `--tests N` for an exact
 *              comparison that FAILs on any mismatch. This script
 *              deliberately does not run the suite itself (slow, and
 *              the audit must stay runnable inside the suite).
 *   openapi    docs/openapi.yaml operations vs the router table in
 *              apps/api/src/server.ts (same parsing approach as
 *              apps/api/test/wave6-contract.test.ts), plus any
 *              operation-count claim in docs/API.md / README.md.
 *   links      relative markdown links in README.md and docs/**.md
 *              resolve to existing files (http/mailto/anchor-only
 *              ignored, #anchors stripped, code fences/spans skipped).
 *   todo       TODO/FIXME/XXX inventory in shipped code (apps/,
 *              packages/, scripts/; test files and this script and
 *              scripts/security-check.mjs excluded, as they must
 *              name the markers). WARN only — a marker is a review
 *              surface, not an inconsistency.
 *   binaries   binary files anywhere in the tree outside data/
 *              (and node_modules/.git/dist/coverage). FAIL: the
 *              snapshot push cannot carry binaries, so a committed
 *              .png/.pdf/.zip would be silently missing from a fresh
 *              clone. Generate such assets from source instead.
 *
 * Output: one PASS/FAIL/WARN line per check (findings listed under
 * their check), then a summary. Exit 1 if any check FAILs, 0 if
 * only PASS/WARN, 2 on usage errors. --root points the audit at
 * another tree (used by the test suite with temp fixtures).
 */

import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, extname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

const results = [];
function report(status, id, message, details = []) {
  results.push({ status, id, message, details });
}
const pass = (id, msg, details) => report("PASS", id, msg, details);
const fail = (id, msg, details) => report("FAIL", id, msg, details);
const warn = (id, msg, details) => report("WARN", id, msg, details);

function read(root, rel) {
  const path = join(root, rel);
  return existsSync(path) ? readFileSync(path, "utf8") : null;
}

function walk(dir, { skipDirs = new Set(), exts = null } = {}) {
  const out = [];
  if (!existsSync(dir)) return out;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      if (!skipDirs.has(entry.name)) out.push(...walk(join(dir, entry.name), { skipDirs, exts }));
    } else if (entry.isFile() && (exts === null || exts.has(extname(entry.name).toLowerCase()))) {
      out.push(join(dir, entry.name));
    }
  }
  return out;
}

const rel = (root, path) => relative(root, path).split(sep).join("/");

function duplicates(ids) {
  const seen = new Set();
  const dup = new Set();
  for (const id of ids) (seen.has(id) ? dup : seen).add(id);
  return [...dup].sort();
}

function gaps(ids) {
  const nums = new Set(ids.map((id) => Number(id.split("-")[1])));
  if (nums.size === 0) return [];
  const missing = [];
  for (let n = 1; n <= Math.max(...nums); n++) if (!nums.has(n)) missing.push(n);
  return missing;
}

/** Expand BR-###, BR-###..### / BR-###..## and BR-###/### references. */
function brReferences(text) {
  const refs = new Set();
  const fmt = (n) => `BR-${String(n).padStart(3, "0")}`;
  for (const m of text.matchAll(/BR-(\d{3})\.\.(\d{2,3})/g)) {
    for (let n = Number(m[1]); n <= Number(m[2]); n++) refs.add(fmt(n));
  }
  for (const m of text.matchAll(/BR-(\d{3})\/(\d{3})/g)) {
    refs.add(fmt(Number(m[1])));
    refs.add(fmt(Number(m[2])));
  }
  for (const m of text.matchAll(/BR-\d{3}/g)) refs.add(m[0]);
  return refs;
}

// ---------------------------------------------------------------- scope
function checkScope(root) {
  const text = read(root, "docs/SCOPE-REGISTER.md");
  if (text === null) return fail("scope", "docs/SCOPE-REGISTER.md missing");
  const statusMap = new Map([
    ["مبني", "built"], ["جزئي", "partial"], ["مفقود", "missing"], ["مؤجل", "deferred"],
    ["built", "built"], ["partial", "partial"], ["missing", "missing"], ["deferred", "deferred"],
  ]);
  const rows = [...text.matchAll(/^\|\s*(S-\d+)\s*\|[^|]*\|\s*([^|]+?)\s*\|/gm)]
    .map((m) => ({ id: m[1], status: m[2].trim() }));
  const counts = { built: 0, partial: 0, missing: 0, deferred: 0 };
  const unknown = [];
  for (const row of rows) {
    const key = statusMap.get(row.status);
    if (key) counts[key]++;
    else unknown.push(`${row.id}: unknown status "${row.status}"`);
  }
  const problems = [...unknown];
  const dup = duplicates(rows.map((r) => r.id));
  if (dup.length) problems.push(`duplicate rows: ${dup.join(", ")}`);
  const missingNums = gaps(rows.map((r) => r.id));
  if (missingNums.length) problems.push(`gaps in S numbering: ${missingNums.join(", ")}`);

  const actual = { total: rows.length, ...counts };
  const describe = (c) =>
    `${c.total} total (built ${c.built}, partial ${c.partial}, missing ${c.missing}, deferred ${c.deferred})`;
  const compare = (label, claim) => {
    if (!claim) return problems.push(`${label}: no count claim found to verify`);
    for (const key of ["total", "built", "partial", "missing", "deferred"]) {
      if (claim[key] !== actual[key]) {
        problems.push(`${label} claims ${key}=${claim[key]}, rows say ${actual[key]}`);
      }
    }
  };

  // Register's own summary line: "**العدّ الصادق: 106 بندًا** — مبني 66، ..."
  const summaryLine = text.split("\n").find((l) => l.includes("العدّ الصادق") || (l.includes("مبني") && l.includes("مؤجل") && /بند/.test(l)));
  let summaryClaim = null;
  if (summaryLine) {
    const num = (label) => {
      const m = summaryLine.match(new RegExp(`${label}\\s*(\\d+)`));
      return m ? Number(m[1]) : null;
    };
    const total = summaryLine.match(/(\d+)\s*بند/);
    summaryClaim = {
      total: total ? Number(total[1]) : null,
      built: num("مبني"), partial: num("جزئي"), missing: num("مفقود"), deferred: num("مؤجل"),
    };
    if (Object.values(summaryClaim).some((v) => v === null)) summaryClaim = null;
  }
  compare("SCOPE-REGISTER summary", summaryClaim);

  // Wave label: header version row vs summary "(بعد موجة N".
  const headerWave = text.match(/موجة\s*(\d+)\s*منفذة/);
  const summaryWave = summaryLine?.match(/بعد موجة\s*(\d+)/);
  if (headerWave && summaryWave && headerWave[1] !== summaryWave[1]) {
    problems.push(
      `summary says "after wave ${summaryWave[1]}" but header says wave ${headerWave[1]} executed`,
    );
  }

  // README claim: "106 بنود (66 مبني، 33 جزئي، 5 مفقود، 2 مؤجل ...)"
  const readme = read(root, "README.md");
  let readmeClaim = null;
  if (readme) {
    const m = readme.replace(/\s+/g, " ").match(
      /(\d+)\s*بنود\s*\((\d+)\s*مبني،?\s*(\d+)\s*جزئي،?\s*(\d+)\s*مفقود،?\s*(\d+)\s*مؤجل/,
    );
    if (m) {
      readmeClaim = {
        total: Number(m[1]), built: Number(m[2]), partial: Number(m[3]),
        missing: Number(m[4]), deferred: Number(m[5]),
      };
    }
  }
  compare("README scope claim", readmeClaim);

  if (problems.length) fail("scope", `scope register inconsistent: rows = ${describe(actual)}`, problems);
  else pass("scope", `SCOPE-REGISTER rows = ${describe(actual)}; summary line and README agree`);
}

// ------------------------------------------------------------- decisions
function checkDecisions(root) {
  const text = read(root, "docs/DECISIONS.md");
  if (text === null) return fail("decisions", "docs/DECISIONS.md missing");
  const ids = [...text.matchAll(/^\|\s*(D-\d+)\s*\|/gm)].map((m) => m[1]);
  const problems = [];
  const dup = duplicates(ids);
  if (dup.length) problems.push(`duplicate rows: ${dup.join(", ")}`);
  const claim = text.match(/المجموع:\s*(\d+)\s*قرار/);
  if (claim && Number(claim[1]) !== ids.length) {
    problems.push(`total claim says ${claim[1]} decisions, rows say ${ids.length}`);
  }
  const missingNums = gaps(ids);
  if (problems.length) fail("decisions", `${ids.length} D- rows, inconsistent`, problems);
  else if (missingNums.length) {
    warn("decisions", `${ids.length} D- rows unique, but numbering has gaps: ${missingNums.join(", ")}`);
  } else {
    pass("decisions", `${ids.length} D- rows, unique and sequential${claim ? ", total claim agrees" : " (no total claim)"}`);
  }
}

// ---------------------------------------------------------------- spec BR
function checkSpecBr(root) {
  const spec = read(root, "docs/SPEC.md");
  if (spec === null) return fail("spec-br", "docs/SPEC.md missing");
  const definedRows = [...spec.matchAll(/^\|\s*(BR-\d+)\s*\|/gm)].map((m) => m[1]);
  const distinct = new Set([...spec.matchAll(/BR-\d{3}/g)].map((m) => m[0]));
  const problems = [];
  const dup = duplicates(definedRows);
  if (dup.length) problems.push(`duplicate BR definition rows: ${dup.join(", ")}`);
  const missingNums = gaps([...distinct]);
  if (missingNums.length) {
    problems.push(`gaps in distinct BR ids: ${missingNums.map((n) => `BR-${String(n).padStart(3, "0")}`).join(", ")}`);
  }
  const readme = read(root, "README.md");
  const claim = readme?.replace(/\s+/g, " ").match(/(\d+)\s*قواعد عمل/);
  if (claim && Number(claim[1]) !== distinct.size) {
    problems.push(`README claims ${claim[1]} business rules, SPEC has ${distinct.size} distinct BR ids`);
  }
  for (const file of ["docs/GAP-ANALYSIS.md", "docs/DECISIONS.md"]) {
    const text = read(root, file);
    if (text === null) {
      problems.push(`${file} missing`);
      continue;
    }
    const unknown = [...brReferences(text)].filter((id) => !distinct.has(id)).sort();
    if (unknown.length) problems.push(`${file} references BR ids not in SPEC: ${unknown.join(", ")}`);
  }
  if (problems.length) fail("spec-br", `SPEC BR ids inconsistent (${distinct.size} distinct)`, problems);
  else {
    pass(
      "spec-br",
      `${definedRows.length} BR definition rows unique; ${distinct.size} distinct BR ids sequential; ` +
        `GAP-ANALYSIS/DECISIONS references all resolve${claim ? "; README rule count agrees" : ""}`,
    );
  }
}

// ------------------------------------------------------------------ tests
function checkTests(root, exactTests) {
  const readme = read(root, "README.md");
  const claimMatch = readme?.match(/(\d+)\s*اختبارًا/);
  if (!claimMatch) return warn("tests", "no test-count claim (N اختبارًا) found in README to verify");
  const claim = Number(claimMatch[1]);
  if (exactTests !== null) {
    if (exactTests === claim) pass("tests", `README claims ${claim} tests; --tests ${exactTests} agrees exactly`);
    else fail("tests", `README claims ${claim} tests but --tests says ${exactTests} — update the README claim`);
    return;
  }
  let declarations = 0;
  for (const dir of ["packages/domain/test", "apps/api/test"]) {
    for (const file of walk(join(root, dir))) {
      if (!file.endsWith(".test.ts")) continue;
      declarations += [...readFileSync(file, "utf8").matchAll(/^[ \t]*test\(/gm)].length;
    }
  }
  const diff = Math.abs(claim - declarations);
  const note =
    `README claims ${claim} tests; ${declarations} test( declarations counted ` +
    `(approximation only: loop-generated tests register more cases than declarations; ` +
    `pass --tests N from a real run for an exact check)`;
  if (diff > 25 && diff > claim * 0.25) fail("tests", `${note} — divergence is wild, claim is likely stale`);
  else if (diff === 0) pass("tests", note);
  else warn("tests", note);
}

// ---------------------------------------------------------------- openapi
function checkOpenApi(root) {
  const server = read(root, "apps/api/src/server.ts");
  const openapi = read(root, "docs/openapi.yaml");
  if (server === null || openapi === null) {
    return fail("openapi", "apps/api/src/server.ts or docs/openapi.yaml missing");
  }
  // Same router-table parsing as apps/api/test/wave6-contract.test.ts.
  const router = [];
  const pattern =
    /method:\s*"(GET|POST|PUT|PATCH|DELETE)"\s*,\s*pattern:\s*(?:\n\s*)?\/\^((?:\\.|[^$\n])+)\$\//g;
  let m;
  while ((m = pattern.exec(server)) !== null) {
    const path = m[2]
      .replace(/\\\//g, "/")
      .replace(/\\\./g, ".")
      .replace(/\(\?<([A-Za-z0-9_]+)>\[\^\/\]\+\)/g, "{$1}");
    router.push(`${m[1]} ${path}`);
  }
  const documented = [];
  const pathCounts = new Map();
  let currentPath = null;
  let inPaths = false;
  for (const line of openapi.split("\n")) {
    if (/^paths:\s*$/.test(line)) { inPaths = true; continue; }
    if (/^[a-zA-Z]/.test(line)) { inPaths = false; currentPath = null; continue; }
    if (!inPaths) continue;
    const pathMatch = line.match(/^  (\/[^:]*):\s*$/);
    if (pathMatch) {
      currentPath = pathMatch[1];
      pathCounts.set(currentPath, (pathCounts.get(currentPath) ?? 0) + 1);
      continue;
    }
    const methodMatch = line.match(/^    (get|post|put|patch|delete):\s*$/);
    if (methodMatch && currentPath) documented.push(`${methodMatch[1].toUpperCase()} ${currentPath}`);
  }
  const problems = [];
  if (router.length === 0) problems.push("no router operations parsed from server.ts (pattern drift?)");
  for (const [path, count] of pathCounts) {
    if (count > 1) problems.push(`duplicate OpenAPI path key: ${path}`);
  }
  const docSet = new Set(documented);
  const routerSet = new Set(router);
  const undocumented = router.filter((op) => !docSet.has(op)).sort();
  const phantom = documented.filter((op) => !routerSet.has(op)).sort();
  if (undocumented.length) problems.push(`routes missing from openapi.yaml: ${undocumented.join(", ")}`);
  if (phantom.length) problems.push(`OpenAPI operations with no router route: ${phantom.join(", ")}`);

  let claimNote = "no operation-count claim in docs/API.md/README";
  for (const file of ["docs/API.md", "README.md"]) {
    const text = read(root, file);
    const claim = text?.replace(/\s+/g, " ").match(/(\d+)\s*(?:عملية|operations?\b)/);
    if (claim) {
      claimNote = `${file} claims ${claim[1]} operations`;
      if (Number(claim[1]) !== documented.length) {
        problems.push(`${claimNote}, openapi.yaml has ${documented.length}`);
      }
      break;
    }
  }
  if (problems.length) {
    fail("openapi", `router ${router.length} ops vs OpenAPI ${documented.length} ops / ${pathCounts.size} paths`, problems);
  } else {
    pass("openapi", `router and OpenAPI agree: ${documented.length} operations, ${pathCounts.size} paths; ${claimNote}`);
  }
}

// ------------------------------------------------------------------ links
function checkLinks(root) {
  const files = [
    ...(existsSync(join(root, "README.md")) ? [join(root, "README.md")] : []),
    ...walk(join(root, "docs"), { exts: new Set([".md"]) }),
  ].sort();
  const broken = [];
  let checked = 0;
  for (const file of files) {
    const text = readFileSync(file, "utf8")
      .replace(/```[\s\S]*?```/g, "")
      .replace(/`[^`\n]*`/g, "");
    for (const m of text.matchAll(/!?\[[^\]]*\]\(\s*(<[^>]+>|[^\s)]+)(?:\s+"[^"]*")?\s*\)/g)) {
      const url = m[1].replace(/^<|>$/g, "");
      if (/^(?:https?:|mailto:|tel:|data:|#|\/)/i.test(url)) continue;
      const target = decodeURIComponent(url.split("#")[0]);
      if (!target) continue;
      checked++;
      if (!existsSync(resolve(dirname(file), target))) {
        broken.push(`${rel(root, file)} -> ${url}`);
      }
    }
  }
  if (broken.length) fail("links", `${broken.length} broken relative markdown link(s)`, broken);
  else pass("links", `${checked} relative markdown links in README.md + docs/**.md all resolve`);
}

// ------------------------------------------------------------------- todo
function checkTodo(root) {
  const exts = new Set([".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs", ".css", ".html"]);
  const excluded = new Set(["scripts/consistency-audit.mjs", "scripts/security-check.mjs"]);
  const findings = [];
  for (const dir of ["apps", "packages", "scripts"]) {
    for (const file of walk(join(root, dir), { skipDirs: new Set(["node_modules"]), exts })) {
      const relPath = rel(root, file);
      if (excluded.has(relPath) || relPath.includes("/test/") || relPath.endsWith(".test.ts")) continue;
      const lines = readFileSync(file, "utf8").split("\n");
      lines.forEach((line, i) => {
        if (/\b(?:TODO|FIXME|XXX)\b/.test(line)) findings.push(`${relPath}:${i + 1}: ${line.trim().slice(0, 120)}`);
      });
    }
  }
  if (findings.length) {
    warn("todo", `${findings.length} TODO/FIXME/XXX marker(s) in shipped code`, findings.slice(0, 50));
  } else {
    pass("todo", "no TODO/FIXME/XXX markers in shipped code (apps/, packages/, scripts/)");
  }
}

// --------------------------------------------------------------- binaries
function checkBinaries(root) {
  const binaryExts = new Set([
    ".png", ".jpg", ".jpeg", ".gif", ".webp", ".ico", ".bmp", ".tiff",
    ".pdf", ".zip", ".tar", ".gz", ".bz2", ".xz", ".7z", ".rar",
    ".exe", ".dll", ".so", ".dylib", ".woff", ".woff2", ".ttf", ".otf", ".eot",
    ".mp3", ".mp4", ".mov", ".wav", ".db", ".sqlite",
  ]);
  const files = walk(root, {
    skipDirs: new Set(["data", "node_modules", ".git", "dist", "coverage"]),
    exts: binaryExts,
  }).map((f) => rel(root, f)).sort();
  if (files.length) {
    fail(
      "binaries",
      `${files.length} binary file(s) in repo tree outside data/ — snapshot push cannot carry them; generate from source instead`,
      files,
    );
  } else {
    pass("binaries", "no binary files in repo tree outside data/");
  }
}

// ------------------------------------------------------------------- main
function main(argv) {
  let root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
  let exactTests = null;
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--root" && argv[i + 1]) root = resolve(argv[++i]);
    else if (argv[i] === "--tests" && /^\d+$/.test(argv[i + 1] ?? "")) exactTests = Number(argv[++i]);
    else {
      console.error(`usage: consistency-audit.mjs [--root <dir>] [--tests <N>] (unknown arg: ${argv[i]})`);
      return 2;
    }
  }
  if (!existsSync(root) || !statSync(root).isDirectory()) {
    console.error(`--root is not a directory: ${root}`);
    return 2;
  }

  checkScope(root);
  checkDecisions(root);
  checkSpecBr(root);
  checkTests(root, exactTests);
  checkOpenApi(root);
  checkLinks(root);
  checkTodo(root);
  checkBinaries(root);

  let failures = 0;
  let warnings = 0;
  for (const r of results) {
    console.log(`${r.status} [${r.id}] ${r.message}`);
    for (const detail of r.details) console.log(`  - ${detail}`);
    if (r.status === "FAIL") failures++;
    if (r.status === "WARN") warnings++;
  }
  console.log(
    `consistency audit: ${results.length - failures - warnings} pass, ${warnings} warn, ${failures} fail`,
  );
  return failures > 0 ? 1 : 0;
}

process.exitCode = main(process.argv.slice(2));
