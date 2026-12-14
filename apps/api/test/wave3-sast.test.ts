import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

/**
 * Wave 3: scripts/security-check.mjs (dependency-free SAST-ish scan).
 *
 * The checker scans this file too, so the dangerous call in the
 * fixture below is assembled from pieces instead of written out --
 * otherwise this test would (correctly) fail its own scan.
 */

const repoRoot = join(
  dirname(fileURLToPath(import.meta.url)),
  "..",
  "..",
  "..",
);
const scriptPath = join(repoRoot, "scripts", "security-check.mjs");
const EVAL_CALL = ["ev", "al"].join("") + "(userInput);\n";

interface RunResult {
  code: number;
  stdout: string;
  stderr: string;
}

function runChecker(args: string[]): Promise<RunResult> {
  return new Promise((resolvePromise) => {
    execFile(
      process.execPath,
      [scriptPath, ...args],
      { cwd: repoRoot },
      (error, stdout, stderr) => {
        const code =
          error && typeof (error as { code?: unknown }).code === "number"
            ? ((error as { code: number }).code as number)
            : 0;
        resolvePromise({ code, stdout, stderr });
      },
    );
  });
}

test("security-check passes on the current repo with a stable JSON shape", async () => {
  const { code, stdout, stderr } = await runChecker(["--json"]);
  assert.equal(code, 0, `expected exit 0, stderr: ${stderr}`);
  const report = JSON.parse(stdout);
  assert.equal(report.ok, true);
  assert.equal(report.errors, 0);
  assert.equal(typeof report.warnings, "number");
  assert.equal(typeof report.suppressed, "number");
  assert.ok(
    Number.isInteger(report.scannedFiles) && report.scannedFiles > 0,
    "scannedFiles should count the repo sources",
  );
  assert.ok(Array.isArray(report.findings));
  assert.equal(
    report.warnings,
    report.findings.filter(
      (f: { severity: string }) => f.severity === "warning",
    ).length,
  );
  for (const finding of report.findings) {
    assert.equal(typeof finding.file, "string");
    assert.ok(Number.isInteger(finding.line) && finding.line >= 1);
    assert.equal(typeof finding.rule, "string");
    assert.ok(["error", "warning"].includes(finding.severity));
    assert.equal(typeof finding.message, "string");
    assert.equal(typeof finding.snippet, "string");
  }
});

test("security-check exits 1 and reports no-eval for a temp-dir fixture", async () => {
  const dir = mkdtempSync(join(tmpdir(), "security-check-fixture-"));
  try {
    writeFileSync(join(dir, "bad.js"), EVAL_CALL);
    const { code, stdout } = await runChecker(["--json", dir]);
    assert.equal(code, 1);
    const report = JSON.parse(stdout);
    assert.equal(report.ok, false);
    assert.equal(report.scannedFiles, 1);
    assert.equal(report.errors, 1);
    assert.equal(report.findings.length, 1);
    const [finding] = report.findings;
    assert.equal(finding.rule, "no-eval");
    assert.equal(finding.severity, "error");
    assert.equal(finding.line, 1);
    assert.ok(finding.file.endsWith("bad.js"));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("security-check honours an inline allow comment with a reason", async () => {
  const dir = mkdtempSync(join(tmpdir(), "security-check-allow-"));
  try {
    writeFileSync(
      join(dir, "allowed.js"),
      "// security-check: allow no-eval fixture proving suppression works\n" +
        EVAL_CALL,
    );
    const { code, stdout } = await runChecker(["--json", dir]);
    assert.equal(code, 0);
    const report = JSON.parse(stdout);
    assert.equal(report.ok, true);
    assert.equal(report.errors, 0);
    assert.equal(report.suppressed, 1);
    assert.deepEqual(report.findings, []);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
