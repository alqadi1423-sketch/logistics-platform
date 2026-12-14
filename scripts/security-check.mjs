#!/usr/bin/env node
/**
 * Dependency-free SAST-ish security checker (wave 3).
 *
 *   node scripts/security-check.mjs [--json] [path ...]
 *
 * With no paths it scans apps/, packages/ and scripts/ under the repo
 * root (the parent of this script's directory). Path arguments may be
 * files or directories (walked recursively) and are resolved relative
 * to the current working directory, which is how the test suite points
 * it at a temp-dir fixture. Scanned extensions: .ts/.tsx/.js/.jsx/
 * .mjs/.cjs, plus .html/.htm for the text-level rules only.
 * node_modules/, .git/, dist/ and coverage/ are skipped, as is this
 * file itself (it necessarily contains every pattern it searches for).
 *
 * Exit code: 1 when any error-severity finding exists, 0 otherwise
 * (warnings never fail the run), 2 on usage errors (unknown flag,
 * nonexistent path).
 *
 * Rules (severity):
 *   no-eval                  error    eval( anywhere in code
 *   no-new-function          error    new Function(
 *   child-process-exec       error    exec/execSync imported from
 *                                     node:child_process (any call,
 *                                     interpolated or not), namespace
 *                                     cp.exec(, unknown-receiver
 *                                     .exec(`...${x}`), shell: true.
 *                                     execFile/spawn without a shell
 *                                     are the sanctioned alternative
 *                                     and are not flagged. db.exec /
 *                                     regex .exec( are not child
 *                                     processes and are not flagged
 *                                     here (see sql-interpolation).
 *   math-random              error    Math.random( in shipped code
 *                                     (test files excluded: port
 *                                     picking etc. is not a secret).
 *                                     Use crypto.randomBytes /
 *                                     crypto.randomUUID instead.
 *   innerhtml-interpolation  error    .innerHTML = `...${x}...`
 *   innerhtml-concat         warning  .innerHTML = "..." + x
 *                                     The web UI's established idiom
 *                                     is string concatenation with
 *                                     esc()/icon()/num() escaping
 *                                     helpers (apps/web/public/ui.js)
 *                                     and it uses no template
 *                                     literals at all, so concat is
 *                                     a review surface (warning, for
 *                                     visibility/ratcheting) while
 *                                     introducing template
 *                                     interpolation into innerHTML
 *                                     is an error.
 *   document-write           error    document.write/writeln(
 *   dangerously-set-inner-html error  dangerouslySetInnerHTML
 *   sql-interpolation        error    .prepare( / db-like .exec(
 *                                     whose argument is a template
 *                                     literal containing ${ or a
 *                                     string concatenation. Bind
 *                                     parameters (?) instead. SQL
 *                                     assembled in a variable first
 *                                     is out of scope for this
 *                                     checker.
 *   hardcoded-secret         error    password|secret|token|apiKey
 *                                     (identifier ENDING in one of
 *                                     those, so apiKeyScope and
 *                                     OneTimeTokenPurpose do not
 *                                     match) assigned a string
 *                                     literal of length >= 8.
 *                                     Test files and obvious
 *                                     placeholders (changeme,
 *                                     example, xxx, snake_case enum
 *                                     values, ${...} templates, ...)
 *                                     are excluded. The secret value
 *                                     is redacted from the output.
 *   http-url                 error    http://<host> in shipped code
 *                                     (test files excluded). Host
 *                                     must contain a dot, which
 *                                     keeps prose like
 *                                     "(http:// only with ...)" from
 *                                     matching; localhost, loopback
 *                                     IPs, *.example.* and w3.org
 *                                     are excluded. Single-label
 *                                     intranet hosts are therefore
 *                                     missed -- accepted trade-off.
 *   todo-fixme               warning  TODO/FIXME in shipped code.
 *
 * Suppression, in order of preference:
 *   1. Fix the code.
 *   2. Inline, on the finding line or the line above it:
 *        // security-check: allow <rule> <reason>
 *      A reason is required; an allow comment without one is ignored.
 *   3. The built-in ALLOWLIST below, for pre-existing false positives
 *      in files this checker must not edit. Entries are narrow:
 *      exact repo-relative path + rule + a snippet that must appear
 *      on the finding line + a written justification. Keep it short;
 *      every entry is a reviewed exception, not a pattern.
 *
 * How it scans: a small lexer produces two line-preserving masks of
 * each file -- comments blanked (strings intact) and comments +
 * string/regex/template-literal contents blanked (code inside ${}
 * kept). Code rules run on the second mask so patterns inside
 * strings, comments and regex literals do not fire; http-url and
 * hardcoded-secret run on the first. This is a heuristic checker,
 * not a parser: it favours catching the dangerous idiom over
 * proving data flow.
 */
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, extname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const SCRIPT_PATH = fileURLToPath(import.meta.url);
const REPO_ROOT = dirname(dirname(SCRIPT_PATH));
const DEFAULT_ROOTS = ["apps", "packages", "scripts"];
const CODE_EXTENSIONS = new Set([".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs"]);
const HTML_EXTENSIONS = new Set([".html", ".htm"]);
const SKIP_DIRS = new Set(["node_modules", ".git", "dist", "coverage"]);

/**
 * Reviewed false positives in the current tree. Narrow on purpose:
 * path suffix + rule + exact snippet on the line. See header.
 */
export const ALLOWLIST = [
  {
    file: "apps/api/src/backup.ts",
    rule: "sql-interpolation",
    snippet: "VACUUM INTO ${literal}",
    justification:
      "VACUUM INTO cannot bind a parameter; `literal` is the destination " +
      "path wrapped in single quotes with embedded quotes doubled " +
      "(SQL string-literal escaping) on the line above.",
  },
  {
    file: "apps/web/public/driver.js",
    rule: "math-random",
    snippet: "Math.random().toString(36)",
    justification:
      "Fallback idempotency-key suffix only when crypto.randomUUID is " +
      "unavailable; the key deduplicates offline-queue retries and is " +
      "not a credential or token. Prefer dropping the fallback when " +
      "the browser baseline guarantees randomUUID.",
  },
];

const RULE_SEVERITY = {
  "no-eval": "error",
  "no-new-function": "error",
  "child-process-exec": "error",
  "math-random": "error",
  "innerhtml-interpolation": "error",
  "innerhtml-concat": "warning",
  "document-write": "error",
  "dangerously-set-inner-html": "error",
  "sql-interpolation": "error",
  "hardcoded-secret": "error",
  "http-url": "error",
  "todo-fixme": "warning",
};

const RULE_MESSAGE = {
  "no-eval": "eval() executes arbitrary code; parse data instead",
  "no-new-function": "new Function() executes arbitrary code",
  "child-process-exec":
    "child_process exec/execSync runs through a shell; use execFile/spawn without shell",
  "math-random":
    "Math.random() is not cryptographic; use crypto.randomBytes/randomUUID",
  "innerhtml-interpolation":
    "template interpolation into innerHTML; escape via esc() or use textContent",
  "innerhtml-concat":
    "string concatenation into innerHTML; ensure every operand is esc()-escaped or a trusted helper",
  "document-write": "document.write() is an XSS footgun; build DOM nodes instead",
  "dangerously-set-inner-html": "dangerouslySetInnerHTML bypasses escaping",
  "sql-interpolation":
    "interpolated/concatenated SQL in prepare/exec; bind parameters (?) instead",
  "hardcoded-secret": "hardcoded secret-looking literal; load it from config/env",
  "http-url": "cleartext http:// URL in shipped code; use https://",
  "todo-fixme": "TODO/FIXME left in shipped code",
};

/* ------------------------------------------------------------------ */
/* Lexer: line-preserving masks                                        */
/* ------------------------------------------------------------------ */

/**
 * Returns `source` with comments blanked to spaces (newlines kept).
 * With blankStrings, string, regex and template-literal contents are
 * blanked too, but delimiters and code inside ${ } are kept, so
 * `${` remains visible as an interpolation marker.
 */
export function maskSource(source, { blankStrings = false } = {}) {
  const out = source.split("");
  const blank = (i) => {
    if (out[i] !== "\n") out[i] = " ";
  };
  // Stack frames: {kind:"code", braces, templateExpr} | {kind:"template"}
  const stack = [{ kind: "code", braces: 0, templateExpr: false }];
  let prevSignificant = ""; // last significant code char
  let prevWord = "";
  const regexAllowed = () =>
    prevSignificant === "" ||
    "(,=:[!&|?{};+-*%<>^~".includes(prevSignificant) ||
    [
      "return", "typeof", "case", "delete", "void", "in", "of", "new",
      "instanceof", "yield", "await", "else", "do",
    ].includes(prevWord);

  let i = 0;
  while (i < source.length) {
    const frame = stack[stack.length - 1];
    const ch = source[i];
    const next = source[i + 1] ?? "";

    if (frame.kind === "template") {
      if (ch === "\\") {
        if (blankStrings) { blank(i); blank(i + 1); }
        i += 2;
      } else if (ch === "`") {
        stack.pop();
        prevSignificant = "`";
        prevWord = "";
        i += 1;
      } else if (ch === "$" && next === "{") {
        stack.push({ kind: "code", braces: 0, templateExpr: true });
        prevSignificant = "{";
        prevWord = "";
        i += 2;
      } else {
        if (blankStrings) blank(i);
        i += 1;
      }
      continue;
    }

    // code frame
    if (ch === "/" && next === "/") {
      while (i < source.length && source[i] !== "\n") blank(i++);
      continue;
    }
    if (ch === "/" && next === "*") {
      blank(i); blank(i + 1); i += 2;
      while (i < source.length && !(source[i] === "*" && source[i + 1] === "/")) {
        blank(i++);
      }
      if (i < source.length) { blank(i); blank(i + 1); i += 2; }
      continue;
    }
    if (ch === '"' || ch === "'") {
      const quote = ch;
      i += 1;
      while (i < source.length && source[i] !== quote && source[i] !== "\n") {
        if (source[i] === "\\") {
          if (blankStrings) { blank(i); blank(i + 1); }
          i += 2;
        } else {
          if (blankStrings) blank(i);
          i += 1;
        }
      }
      i += 1; // closing quote (or newline/EOF)
      prevSignificant = quote;
      prevWord = "";
      continue;
    }
    if (ch === "`") {
      stack.push({ kind: "template" });
      i += 1;
      continue;
    }
    if (ch === "/" && regexAllowed()) {
      // Regex literal: consume to the closing /, honouring [classes].
      i += 1;
      let inClass = false;
      while (i < source.length && source[i] !== "\n") {
        const c = source[i];
        if (c === "\\") {
          if (blankStrings) { blank(i); blank(i + 1); }
          i += 2;
          continue;
        }
        if (c === "[") inClass = true;
        else if (c === "]") inClass = false;
        else if (c === "/" && !inClass) break;
        if (blankStrings) blank(i);
        i += 1;
      }
      i += 1; // closing /
      while (i < source.length && /[a-z]/i.test(source[i])) i += 1; // flags
      prevSignificant = "/";
      prevWord = "";
      continue;
    }
    if (ch === "{") {
      frame.braces += 1;
      prevSignificant = ch; prevWord = ""; i += 1;
      continue;
    }
    if (ch === "}") {
      if (frame.templateExpr && frame.braces === 0) {
        stack.pop(); // back to template literal
      } else {
        frame.braces = Math.max(0, frame.braces - 1);
      }
      prevSignificant = ch; prevWord = ""; i += 1;
      continue;
    }
    if (/[A-Za-z_$]/.test(ch)) {
      let j = i;
      while (j < source.length && /[\w$]/.test(source[j])) j += 1;
      prevWord = source.slice(i, j);
      prevSignificant = source[j - 1];
      i = j;
      continue;
    }
    if (!/\s/.test(ch)) {
      prevSignificant = ch;
      if (!/[\w$]/.test(ch)) prevWord = "";
    }
    i += 1;
  }
  return out.join("");
}

/* ------------------------------------------------------------------ */
/* Helpers                                                             */
/* ------------------------------------------------------------------ */

function lineStarts(source) {
  const starts = [0];
  for (let i = 0; i < source.length; i += 1) {
    if (source[i] === "\n") starts.push(i + 1);
  }
  return starts;
}

function lineOf(starts, index) {
  let lo = 0;
  let hi = starts.length - 1;
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    if (starts[mid] <= index) lo = mid;
    else hi = mid - 1;
  }
  return lo + 1; // 1-based
}

/** Text from `start` to the matching close paren (start is at "("). */
function captureCall(masked, start) {
  let depth = 0;
  for (let i = start; i < masked.length && i < start + 20000; i += 1) {
    if (masked[i] === "(") depth += 1;
    else if (masked[i] === ")") {
      depth -= 1;
      if (depth === 0) return masked.slice(start, i + 1);
    }
  }
  return masked.slice(start, start + 20000);
}

/** Text from `start` to the ";" ending the statement at depth 0. */
function captureStatement(masked, start) {
  let depth = 0;
  for (let i = start; i < masked.length && i < start + 20000; i += 1) {
    const ch = masked[i];
    if (ch === "(" || ch === "[" || ch === "{") depth += 1;
    else if (ch === ")" || ch === "]" || ch === "}") {
      if (depth === 0) return masked.slice(start, i);
      depth -= 1;
    } else if (ch === ";" && depth === 0) {
      return masked.slice(start, i);
    }
  }
  return masked.slice(start, start + 20000);
}

function isTestFile(relPath) {
  const p = relPath.split(sep).join("/");
  return (
    /(^|\/)(test|tests|__tests__|fixtures?)(\/|$)/.test(p) ||
    /\.(test|spec)\.[tj]sx?$/.test(p)
  );
}

function collectFiles(target, acc) {
  const stat = statSync(target);
  if (stat.isFile()) {
    acc.push(target);
    return;
  }
  for (const entry of readdirSync(target, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      if (!SKIP_DIRS.has(entry.name)) collectFiles(join(target, entry.name), acc);
    } else if (entry.isFile()) {
      const ext = extname(entry.name).toLowerCase();
      if (CODE_EXTENSIONS.has(ext) || HTML_EXTENSIONS.has(ext)) {
        acc.push(join(target, entry.name));
      }
    }
  }
}

/* ------------------------------------------------------------------ */
/* Per-file scan                                                       */
/* ------------------------------------------------------------------ */

const PLACEHOLDER =
  /^(changeme|change-me|example|placeholder|your[-_ ].*|x{3,}|\.{3,}|\*{3,}|test|dummy|sample|fake|redacted|none|null|undefined|password|letmein)$/i;

function scanFile(absPath, displayPath) {
  const raw = readFileSync(absPath, "utf8");
  const starts = lineStarts(raw);
  const rawLines = raw.split("\n");
  const ext = extname(absPath).toLowerCase();
  const isHtml = HTML_EXTENSIONS.has(ext);
  const testFile = isTestFile(displayPath);
  const findings = [];

  const add = (rule, index, snippetOverride) => {
    const line = lineOf(starts, index);
    const snippet = (snippetOverride ?? rawLines[line - 1] ?? "")
      .trim()
      .slice(0, 160);
    findings.push({
      file: displayPath,
      line,
      rule,
      severity: RULE_SEVERITY[rule],
      message: RULE_MESSAGE[rule],
      snippet,
    });
  };
  const scanRegex = (rule, regex, text, filter) => {
    for (const match of text.matchAll(regex)) {
      if (filter && !filter(match)) continue;
      add(rule, match.index);
    }
  };

  if (isHtml) {
    // Text-level only: inline scripts are not parsed (see header).
    scanRegex("no-eval", /\beval\s*\(/g, raw);
    scanRegex("document-write", /\bdocument\s*\.\s*write(?:ln)?\s*\(/g, raw);
    scanRegex("dangerously-set-inner-html", /\bdangerouslySetInnerHTML\b/g, raw);
  } else {
    const noComments = maskSource(raw);
    const code = maskSource(raw, { blankStrings: true });

    scanRegex("no-eval", /\beval\s*\(/g, code);
    scanRegex("no-new-function", /\bnew\s+Function\s*\(/g, code);
    scanRegex("document-write", /\bdocument\s*\.\s*write(?:ln)?\s*\(/g, code);
    scanRegex("dangerously-set-inner-html", /\bdangerouslySetInnerHTML\b/g, code);
    if (!testFile) scanRegex("math-random", /\bMath\s*\.\s*random\s*\(/g, code);

    /* child_process exec */
    const dangerousNames = new Set();
    const namespaceNames = new Set();
    for (const m of noComments.matchAll(
      /import\s*\{([^}]*)\}\s*from\s*["'](?:node:)?child_process["']/g,
    )) {
      for (const part of m[1].split(",")) {
        const [name, alias] = part.trim().split(/\s+as\s+/);
        if (name === "exec" || name === "execSync") {
          dangerousNames.add((alias ?? name).trim());
        }
      }
    }
    for (const m of noComments.matchAll(
      /import\s+(?:\*\s+as\s+)?([A-Za-z_$][\w$]*)\s+from\s*["'](?:node:)?child_process["']/g,
    )) {
      namespaceNames.add(m[1]);
    }
    for (const m of noComments.matchAll(
      /\{\s*([^}]*)\}\s*=\s*require\(\s*["'](?:node:)?child_process["']\s*\)/g,
    )) {
      for (const part of m[1].split(",")) {
        const [name, alias] = part.split(":").map((s) => s.trim());
        if (name === "exec" || name === "execSync") {
          dangerousNames.add(alias ?? name);
        }
      }
    }
    for (const name of dangerousNames) {
      scanRegex(
        "child-process-exec",
        new RegExp(`(?<![\\w$.])${name}\\s*\\(`, "g"),
        code,
      );
    }
    for (const ns of namespaceNames) {
      scanRegex(
        "child-process-exec",
        new RegExp(`\\b${ns}\\s*\\.\\s*(?:exec|execSync)\\s*\\(`, "g"),
        code,
      );
    }
    scanRegex("child-process-exec", /\bshell\s*:\s*true\b/g, code);

    /* SQL interpolation + unknown-receiver .exec(`...${}`) */
    for (const m of code.matchAll(
      /([A-Za-z_$][\w$]*)?\s*\.\s*(prepare|exec)\s*\(/g,
    )) {
      const receiver = m[1] ?? "";
      const method = m[2];
      const parenIndex = m.index + m[0].length - 1;
      const args = captureCall(code, parenIndex);
      const interpolated = args.includes("${");
      const concatenated = /["'`]\s*\+|\+\s*["'`]/.test(args);
      if (!interpolated && !concatenated) continue;
      const dbLike = /^(db|database|sqlite|conn|connection)$/i.test(receiver);
      if (method === "prepare" || dbLike) {
        add("sql-interpolation", m.index);
      } else if (interpolated) {
        // e.g. something.exec(`cmd ${x}`): not a known DB handle, so
        // treat as shell-exec-shaped. Regex .exec(plain) never lands
        // here because it has no interpolation/concatenation.
        add("child-process-exec", m.index);
      }
    }

    /* innerHTML assignments (statement may span many lines) */
    for (const m of code.matchAll(/\.innerHTML\s*(\+?=)(?!=)/g)) {
      const statement = captureStatement(code, m.index + m[0].length);
      if (statement.includes("${")) {
        add("innerhtml-interpolation", m.index);
      } else if (m[1] === "+=" || /(?<![+\-])\+(?![+=])/.test(statement)) {
        add("innerhtml-concat", m.index);
      }
    }

    /* hardcoded secrets (strings intact, comments blanked) */
    if (!testFile && !absPath.endsWith(".d.ts")) {
      const secretRe =
        /(?<![\w$])(["']?)([A-Za-z_$][\w$-]*)\1\s*[:=](?![=>])\s*(["'`])((?:(?!\3)[^\\]|\\.)*)\3/g;
      for (const m of noComments.matchAll(secretRe)) {
        const name = m[2].replace(/[_-]/g, "").toLowerCase();
        if (
          !/(password|passwd|secret|token|apikey|privatekey)$/.test(name)
        ) {
          continue;
        }
        const value = m[4];
        if (value.length < 8) continue;
        if (value.includes("${")) continue; // built at runtime
        if (PLACEHOLDER.test(value)) continue;
        if (/example|placeholder|changeme/i.test(value)) continue;
        if (/^<.*>$/.test(value)) continue;
        if (/^[a-z]+(_[a-z]+)+$/.test(value)) continue; // enum-like
        if (/^https?:\/\//.test(value)) continue; // a URL, not a secret
        const line = lineOf(starts, m.index);
        const redacted = (rawLines[line - 1] ?? "")
          .replace(m[3] + value + m[3], `${m[3]}<redacted>${m[3]}`)
          .trim()
          .slice(0, 160);
        add("hardcoded-secret", m.index, redacted);
      }
    }

    /* cleartext http URLs (strings intact, comments blanked) */
    if (!testFile) {
      for (const m of noComments.matchAll(/http:\/\/([A-Za-z0-9.-]+)/g)) {
        const host = m[1].toLowerCase().replace(/\.$/, "");
        if (!host.includes(".")) continue; // prose: "(http:// only ...)"
        if (
          host === "localhost" ||
          host === "127.0.0.1" ||
          host === "0.0.0.0" ||
          host === "::1" ||
          host === "w3.org" ||
          host.endsWith(".w3.org") ||
          host === "example.com" ||
          host === "example.org" ||
          host === "example.net" ||
          host.endsWith(".example.com") ||
          host.endsWith(".example.org") ||
          host.endsWith(".example.net") ||
          host.endsWith(".example")
        ) {
          continue;
        }
        add("http-url", m.index);
      }
    }
  }

  /* TODO/FIXME: raw text (they live in comments), shipped code only */
  if (!testFile) {
    scanRegex("todo-fixme", /\b(?:TODO|FIXME)\b/g, raw);
  }

  /* Suppression: inline allow comments + built-in allowlist */
  const allowByLine = new Map(); // line -> Set(rule)
  rawLines.forEach((text, idx) => {
    const m = text.match(
      /security-check:\s*allow\s+([a-z][a-z0-9-]*)\s+(\S.*)$/,
    );
    if (m && m[2].trim().length >= 3) {
      if (!allowByLine.has(idx + 1)) allowByLine.set(idx + 1, new Set());
      allowByLine.get(idx + 1).add(m[1]);
    }
  });
  const posixDisplay = displayPath.split(sep).join("/");
  let suppressed = 0;
  const kept = findings.filter((finding) => {
    const inline =
      allowByLine.get(finding.line)?.has(finding.rule) ||
      allowByLine.get(finding.line - 1)?.has(finding.rule);
    const listed = ALLOWLIST.some(
      (entry) =>
        entry.rule === finding.rule &&
        (posixDisplay === entry.file ||
          posixDisplay.endsWith(`/${entry.file}`)) &&
        (rawLines[finding.line - 1] ?? "").includes(entry.snippet),
    );
    if (inline || listed) {
      suppressed += 1;
      return false;
    }
    return true;
  });

  return { findings: kept, suppressed };
}

/* ------------------------------------------------------------------ */
/* Runner                                                              */
/* ------------------------------------------------------------------ */

export function runSecurityCheck(targets) {
  const files = [];
  for (const target of targets) collectFiles(target, files);
  const unique = [...new Set(files.map((f) => resolve(f)))].sort();
  const findings = [];
  let suppressed = 0;
  let scannedFiles = 0;
  for (const absPath of unique) {
    if (absPath === SCRIPT_PATH) continue; // see header
    const ext = extname(absPath).toLowerCase();
    if (!CODE_EXTENSIONS.has(ext) && !HTML_EXTENSIONS.has(ext)) continue;
    const rel = relative(REPO_ROOT, absPath);
    const displayPath =
      rel && !rel.startsWith(`..${sep}`) && rel !== ".." ? rel : absPath;
    const result = scanFile(absPath, displayPath);
    scannedFiles += 1;
    suppressed += result.suppressed;
    findings.push(...result.findings);
  }
  findings.sort(
    (a, b) =>
      a.file.localeCompare(b.file) || a.line - b.line || a.rule.localeCompare(b.rule),
  );
  const errors = findings.filter((f) => f.severity === "error").length;
  const warnings = findings.length - errors;
  return {
    ok: errors === 0,
    scannedFiles,
    errors,
    warnings,
    suppressed,
    findings,
  };
}

function main(argv) {
  let json = false;
  const paths = [];
  for (const arg of argv) {
    if (arg === "--json") json = true;
    else if (arg === "--") continue;
    else if (arg.startsWith("-")) {
      console.error(`security-check: unknown flag ${arg}`);
      console.error("usage: node scripts/security-check.mjs [--json] [path ...]");
      return 2;
    } else paths.push(arg);
  }
  const targets =
    paths.length > 0
      ? paths.map((p) => resolve(p))
      : DEFAULT_ROOTS.map((root) => join(REPO_ROOT, root));
  for (const target of targets) {
    if (!existsSync(target)) {
      console.error(`security-check: no such path: ${target}`);
      return 2;
    }
  }
  const result = runSecurityCheck(targets);
  if (json) {
    console.log(JSON.stringify(result, null, 2));
  } else {
    for (const f of result.findings) {
      console.log(`${f.file}:${f.line} [${f.severity}] ${f.rule} ${f.message}`);
    }
    console.log(
      `security-check: ${result.scannedFiles} files scanned, ` +
        `${result.errors} error(s), ${result.warnings} warning(s), ` +
        `${result.suppressed} suppressed (allowlist/inline)`,
    );
  }
  return result.ok ? 0 : 1;
}

const isMain =
  process.argv[1] !== undefined &&
  import.meta.url === pathToFileURL(process.argv[1]).href;
if (isMain) {
  process.exitCode = main(process.argv.slice(2));
}
