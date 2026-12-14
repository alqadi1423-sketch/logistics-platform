import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

/**
 * Wave 11: consistency audit (scripts/consistency-audit.mjs).
 * The real repo must audit clean (WARN allowed, FAIL not), and a
 * temp fixture proves the checks actually bite: stale register
 * summaries, unknown BR references, broken links and binary files
 * FAIL with a nonzero exit, while TODO markers only WARN.
 */

const root = join(dirname(fileURLToPath(import.meta.url)), "../../..");
const script = join(root, "scripts/consistency-audit.mjs");

function runAudit(args: string[]) {
  const result = spawnSync(process.execPath, [script, ...args], {
    cwd: root,
    encoding: "utf8",
  });
  return { status: result.status, stdout: result.stdout ?? "" };
}

/** Minimal internally-consistent tree the audit accepts. */
function makeFixture(): string {
  const dir = mkdtempSync(join(tmpdir(), "consistency-audit-"));
  const write = (rel: string, content: string | Buffer) => {
    mkdirSync(dirname(join(dir, rel)), { recursive: true });
    writeFileSync(join(dir, rel), content);
  };
  write(
    "README.md",
    [
      "# Fixture",
      "[SPEC](docs/SPEC.md) — 2 قواعد عمل؛ 4 بنود (1 مبني، 1 جزئي،",
      "1 مفقود، 1 مؤجل). مختبَر محليًا (3 اختبارًا).",
      "",
    ].join("\n"),
  );
  write(
    "docs/SCOPE-REGISTER.md",
    [
      "# سجل النطاق",
      "| الإصدار | 1.0 (موجة 1 منفذة) |",
      "**العدّ الصادق: 4 بندًا** — مبني 1، مفقود 1، جزئي 1، مؤجل 1 (بعد موجة 1).",
      "| S-001 | أ | مبني | x | — |",
      "| S-002 | ب | جزئي | x | 1 |",
      "| S-003 | ج | مفقود | x | 1 |",
      "| S-004 | د | مؤجل | x | — |",
      "",
    ].join("\n"),
  );
  write(
    "docs/DECISIONS.md",
    [
      "# القرارات",
      "| D-001 | قرار | مقترح | BR-001/002 |",
      "| D-002 | قرار آخر | مقترح | — |",
      "**المجموع: 2 قرارًا** — العدّ: صفوف D في هذا الملف.",
      "",
    ].join("\n"),
  );
  write(
    "docs/SPEC.md",
    ["# SPEC", "| BR-001 | قاعدة |", "| BR-002 | قاعدة أخرى |", ""].join("\n"),
  );
  write("docs/GAP-ANALYSIS.md", "# الفجوات\nBR-001..002\n");
  write("docs/API.md", "# API\nالمواصفة في [openapi.yaml](openapi.yaml) (1 عملية).\n");
  write(
    "docs/openapi.yaml",
    ["openapi: 3.0.0", "paths:", "  /health:", "    get:", "      summary: ok", ""].join("\n"),
  );
  write(
    "apps/api/src/server.ts",
    'export const routes = [{ method: "GET", pattern: /^\\/health$/ }];\n',
  );
  // Built by concatenation so this file's own declaration count in
  // the real-repo audit is not inflated by fixture contents.
  const decl = "test" + "('x', () => {});";
  write("apps/api/test/fixture.test.ts", [decl, decl, decl, ""].join("\n"));
  return dir;
}

test("audit: real repository passes with no FAIL lines", () => {
  const { status, stdout } = runAudit([]);
  assert.equal(status, 0, stdout);
  assert.doesNotMatch(stdout, /^FAIL /m, stdout);
  for (const id of ["scope", "decisions", "spec-br", "openapi", "links", "binaries"]) {
    assert.match(stdout, new RegExp(`^PASS \\[${id}\\]`, "m"), stdout);
  }
});

test("audit: consistent fixture passes via --root", () => {
  const dir = makeFixture();
  try {
    const { status, stdout } = runAudit(["--root", dir]);
    assert.equal(status, 0, stdout);
    assert.doesNotMatch(stdout, /^(FAIL|WARN) /m, stdout);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("audit: stale counts, unknown BR, broken link and binary FAIL", () => {
  const dir = makeFixture();
  try {
    // Stale scope summary (rows still say 1 built), unknown BR
    // reference, broken relative link, and a binary asset.
    writeFileSync(
      join(dir, "docs/SCOPE-REGISTER.md"),
      [
        "# سجل النطاق",
        "| الإصدار | 1.0 (موجة 2 منفذة) |",
        "**العدّ الصادق: 4 بندًا** — مبني 2، مفقود 1، جزئي 1، مؤجل 0 (بعد موجة 1).",
        "| S-001 | أ | مبني | x | — |",
        "| S-002 | ب | جزئي | x | 1 |",
        "| S-003 | ج | مفقود | x | 1 |",
        "| S-004 | د | مؤجل | x | — |",
        "",
      ].join("\n"),
    );
    writeFileSync(join(dir, "docs/GAP-ANALYSIS.md"), "# الفجوات\nBR-099\n");
    writeFileSync(join(dir, "docs/API.md"), "# API\n[missing](nope.md) (1 عملية).\n");
    writeFileSync(join(dir, "icon.png"), Buffer.from([0x89, 0x50, 0x4e, 0x47]));
    const { status, stdout } = runAudit(["--root", dir]);
    assert.equal(status, 1, stdout);
    for (const id of ["scope", "spec-br", "links", "binaries"]) {
      assert.match(stdout, new RegExp(`^FAIL \\[${id}\\]`, "m"), stdout);
    }
    assert.match(stdout, /BR-099/, stdout);
    assert.match(stdout, /icon\.png/, stdout);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("audit: --tests compares the README claim exactly", () => {
  const dir = makeFixture();
  try {
    const exact = runAudit(["--root", dir, "--tests", "3"]);
    assert.equal(exact.status, 0, exact.stdout);
    assert.match(exact.stdout, /^PASS \[tests\]/m, exact.stdout);
    const stale = runAudit(["--root", dir, "--tests", "9"]);
    assert.equal(stale.status, 1, stale.stdout);
    assert.match(stale.stdout, /^FAIL \[tests\]/m, stale.stdout);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("audit: TODO marker in shipped code WARNs without failing", () => {
  const dir = makeFixture();
  try {
    writeFileSync(join(dir, "apps/api/src/server.ts"),
      'export const routes = [{ method: "GET", pattern: /^\\/health$/ }];\n// ' +
        "TODO" + ": revisit\n");
    const { status, stdout } = runAudit(["--root", dir]);
    assert.equal(status, 0, stdout);
    assert.match(stdout, /^WARN \[todo\]/m, stdout);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
