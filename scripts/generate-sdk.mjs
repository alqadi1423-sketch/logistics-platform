#!/usr/bin/env node
/**
 * Generates the dependency-free JavaScript SDK client from
 * docs/openapi.yaml (Wave 6).
 *
 *   node scripts/generate-sdk.mjs           # write sdk/client.mjs
 *   node scripts/generate-sdk.mjs --check   # fail if sdk/client.mjs is stale
 *   node scripts/generate-sdk.mjs --input <openapi.yaml> --output <client.mjs>
 *
 * No YAML dependency: this parses the subset of YAML our OpenAPI
 * document uses (paths, operations, summaries, path/query
 * parameters incl. the MerchantId/OrderId $refs, requestBody
 * presence, and the WebhookEvent enum). It is deliberately strict:
 * an operation it cannot understand fails generation instead of
 * silently producing a wrong client. The router/OpenAPI drift test
 * (apps/api/test/wave6-contract.test.ts) guards the input document.
 */
import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const args = process.argv.slice(2);
const checkOnly = args.includes("--check");
function argValue(flag, fallback) {
  const index = args.indexOf(flag);
  return index >= 0 && args[index + 1] ? args[index + 1] : fallback;
}
const inputPath = resolve(root, argValue("--input", "docs/openapi.yaml"));
const outputPath = resolve(root, argValue("--output", "sdk/client.mjs"));

const METHODS = ["get", "post", "put", "patch", "delete"];
/** $ref parameter components used by the document -> parameter name. */
const PARAMETER_REFS = {
  "#/components/parameters/MerchantId": "merchantId",
  "#/components/parameters/OrderId": "orderId",
};

function unquote(value) {
  const trimmed = value.trim();
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"')) ||
    (trimmed.startsWith("'") && trimmed.endsWith("'"))
  ) {
    return trimmed.slice(1, -1);
  }
  return trimmed;
}

/**
 * Parses operations + the WebhookEvent enum from the OpenAPI YAML.
 * Returns [{ method, path, summary, pathParams, queryParams, hasBody }].
 */
function parseOpenApi(yaml) {
  const operations = [];
  const webhookEvents = [];
  let section = null; // "paths" | "components" | other
  let currentPath = null;
  let pathParams = [];
  let currentOp = null;
  let paramTarget = null; // array receiving parameter entries
  let pendingParam = null;
  let inWebhookEnum = false;

  const flushParam = () => {
    if (pendingParam && paramTarget) {
      if (!pendingParam.name || !pendingParam.in) {
        throw new Error(
          `Parameter without name/in near ${currentPath}: ${JSON.stringify(pendingParam)}`,
        );
      }
      if (!paramTarget.some((p) => p.name === pendingParam.name)) {
        paramTarget.push(pendingParam);
      }
    }
    pendingParam = null;
  };

  for (const rawLine of yaml.split("\n")) {
    if (!rawLine.trim() || rawLine.trim().startsWith("#")) continue;
    const indent = rawLine.length - rawLine.trimStart().length;
    const line = rawLine.trim();

    if (indent === 0) {
      flushParam();
      section = line.replace(/:$/, "");
      currentPath = null;
      currentOp = null;
      inWebhookEnum = false;
      continue;
    }

    if (section === "components") {
      if (line === "WebhookEvent:") inWebhookEnum = true;
      else if (indent <= 4 && line.endsWith(":") && line !== "enum:") {
        if (line !== "WebhookEvent:") inWebhookEnum = false;
      }
      if (inWebhookEnum && line.startsWith("- ")) {
        webhookEvents.push(unquote(line.slice(2)));
      }
      continue;
    }
    if (section !== "paths") continue;

    if (indent === 2 && line.startsWith("/")) {
      flushParam();
      currentPath = line.replace(/:$/, "");
      pathParams = [];
      currentOp = null;
      paramTarget = null;
      continue;
    }
    if (!currentPath) continue;

    if (indent === 4) {
      flushParam();
      const key = line.replace(/:$/, "");
      if (METHODS.includes(key)) {
        currentOp = {
          method: key,
          path: currentPath,
          summary: "",
          pathParams: [...pathParams],
          queryParams: [],
          hasBody: false,
        };
        operations.push(currentOp);
        paramTarget = null;
      } else if (key === "parameters") {
        currentOp = null;
        paramTarget = pathParams;
      } else {
        throw new Error(`Unexpected path-level key "${key}" at ${currentPath}`);
      }
      continue;
    }

    if (indent === 6) {
      if (line === "parameters:") {
        flushParam();
        // Operation parameters route into the op's path/query lists.
        paramTarget = currentOp
          ? {
              some: (fn) =>
                [...currentOp.pathParams, ...currentOp.queryParams].some(fn),
              push: (param) =>
                (param.in === "query"
                  ? currentOp.queryParams
                  : currentOp.pathParams
                ).push(param),
            }
          : pathParams;
        continue;
      }
      if (line === "requestBody:" && currentOp) {
        currentOp.hasBody = true;
        paramTarget = null;
        continue;
      }
      if (line.startsWith("summary:") && currentOp) {
        currentOp.summary = unquote(line.slice("summary:".length));
        continue;
      }
      // Any other operation key ends parameter collection.
      if (/^[a-zA-Z-]+:/.test(line) && !line.startsWith("- ")) {
        flushParam();
        paramTarget = null;
      }
      continue;
    }

    // Parameter entries: "- name: x" / "- $ref: ..." at indent 6
    // (path-level) or 8 (operation-level), fields two deeper.
    if (line.startsWith("- ")) {
      flushParam();
      const entry = line.slice(2);
      if (entry.startsWith("$ref:")) {
        const ref = unquote(entry.slice("$ref:".length));
        const name = PARAMETER_REFS[ref];
        if (!name) throw new Error(`Unknown parameter $ref: ${ref}`);
        pendingParam = { name, in: "path" };
        flushParam();
      } else if (entry.startsWith("name:")) {
        pendingParam = { name: unquote(entry.slice("name:".length)), in: null };
      }
      continue;
    }
    if (pendingParam && line.startsWith("in:")) {
      pendingParam.in = unquote(line.slice("in:".length));
      continue;
    }
  }
  flushParam();

  // Route operation parameters into path/query lists, and make sure
  // every {placeholder} in the path is a declared path parameter.
  for (const op of operations) {
    const placeholders = [...op.path.matchAll(/\{([^}]+)\}/g)].map((m) => m[1]);
    for (const name of placeholders) {
      if (!op.pathParams.some((p) => p.name === name)) {
        op.pathParams.push({ name, in: "path" });
      }
    }
    op.pathParams = placeholders.map((name) => ({ name, in: "path" }));
    op.queryParams = op.queryParams.filter(
      (p) => !placeholders.includes(p.name),
    );
  }
  return { operations, webhookEvents };
}

function camel(segment) {
  return segment
    .split(/[^a-zA-Z0-9]+/)
    .filter(Boolean)
    .map((part, i) =>
      i === 0
        ? part.charAt(0).toLowerCase() + part.slice(1)
        : part.charAt(0).toUpperCase() + part.slice(1),
    )
    .join("");
}

function pascal(segment) {
  const c = camel(segment);
  return c.charAt(0).toUpperCase() + c.slice(1);
}

/** Deterministic method name, e.g. getMerchantsByMerchantIdOrders. */
function operationName(op, taken) {
  let name = op.method;
  for (const segment of op.path.split("/").filter(Boolean)) {
    if (segment.startsWith("{")) {
      name += `By${pascal(segment.slice(1, -1))}`;
    } else {
      name += pascal(segment.replace(/\.(csv|html)$/, ""));
    }
  }
  let candidate = name;
  let suffix = 2;
  while (taken.has(candidate)) candidate = `${name}${suffix++}`;
  taken.add(candidate);
  return candidate;
}

function jsString(value) {
  return JSON.stringify(value);
}

function generateClient({ operations, webhookEvents }) {
  const taken = new Set();
  const methods = operations.map((op) => ({
    ...op,
    name: operationName(op, taken),
  }));

  const lines = [];
  lines.push(`// GENERATED by scripts/generate-sdk.mjs from docs/openapi.yaml — DO NOT EDIT.`);
  lines.push(`// Regenerate: npm run sdk:generate   Verify: npm run sdk:check`);
  lines.push(`// ${methods.length} operations. Dependency-free; requires fetch (Node >= 18 / browsers).`);
  lines.push(``);
  lines.push(`/**`);
  lines.push(` * @typedef {object} LogisticsClientOptions`);
  lines.push(` * @property {string} baseUrl - API origin, e.g. "https://api.example.com" (no trailing path).`);
  lines.push(` * @property {string} [apiKey] - Merchant API key (lk_...); sent as Bearer. Mutually exclusive with token.`);
  lines.push(` * @property {string} [token] - User session token from POST /login; sent as Bearer. Mutually exclusive with apiKey.`);
  lines.push(` * @property {typeof fetch} [fetchImpl] - Fetch implementation (tests inject a mock).`);
  lines.push(` * @property {Record<string, string>} [headers] - Extra headers sent on every request.`);
  lines.push(` */`);
  lines.push(``);
  lines.push(`/** Error thrown for non-2xx responses; carries the API error envelope. */`);
  lines.push(`export class LogisticsApiError extends Error {`);
  lines.push(`  /**`);
  lines.push(`   * @param {number} status - HTTP status code.`);
  lines.push(`   * @param {unknown} data - Parsed response body (error envelope when present).`);
  lines.push(`   */`);
  lines.push(`  constructor(status, data) {`);
  lines.push(`    const envelope = data && typeof data === "object" ? data.error : null;`);
  lines.push(`    super(envelope?.message ?? \`Request failed with HTTP \${status}\`);`);
  lines.push(`    this.name = "LogisticsApiError";`);
  lines.push(`    this.status = status;`);
  lines.push(`    this.code = envelope?.code ?? null;`);
  lines.push(`    this.data = data;`);
  lines.push(`  }`);
  lines.push(`}`);
  lines.push(``);
  lines.push(`/** Subscribable webhook event names (see docs/API.md for payloads). */`);
  lines.push(`export const WEBHOOK_EVENTS = Object.freeze([`);
  for (const event of webhookEvents) lines.push(`  ${jsString(event)},`);
  lines.push(`]);`);
  lines.push(``);
  lines.push(`export class LogisticsClient {`);
  lines.push(`  /** @param {LogisticsClientOptions} options */`);
  lines.push(`  constructor(options = {}) {`);
  lines.push(`    if (!options.baseUrl) throw new TypeError("baseUrl is required");`);
  lines.push(`    if (options.apiKey && options.token) {`);
  lines.push(`      throw new TypeError("Pass either apiKey or token, not both");`);
  lines.push(`    }`);
  lines.push(`    this.baseUrl = String(options.baseUrl).replace(/\\/+$/, "");`);
  lines.push(`    this.apiKey = options.apiKey ?? null;`);
  lines.push(`    this.token = options.token ?? null;`);
  lines.push(`    this.fetchImpl = options.fetchImpl ?? globalThis.fetch;`);
  lines.push(`    if (typeof this.fetchImpl !== "function") {`);
  lines.push(`      throw new TypeError("No fetch implementation available; pass fetchImpl");`);
  lines.push(`    }`);
  lines.push(`    this.defaultHeaders = options.headers ?? {};`);
  lines.push(`  }`);
  lines.push(``);
  lines.push(`  /** Sets the session token (clears any API key). @param {string|null} token */`);
  lines.push(`  setToken(token) { this.token = token; if (token) this.apiKey = null; }`);
  lines.push(``);
  lines.push(`  /** Sets the merchant API key (clears any session token). @param {string|null} apiKey */`);
  lines.push(`  setApiKey(apiKey) { this.apiKey = apiKey; if (apiKey) this.token = null; }`);
  lines.push(``);
  lines.push(`  /**`);
  lines.push(`   * Low-level request used by every generated method.`);
  lines.push(`   * @param {string} method`);
  lines.push(`   * @param {string} path - Path beginning with "/".`);
  lines.push(`   * @param {{query?: Record<string, unknown>, body?: unknown, headers?: Record<string, string>}} [options]`);
  lines.push(`   * @returns {Promise<any>} Parsed JSON body (or text for non-JSON responses).`);
  lines.push(`   * @throws {LogisticsApiError} On any non-2xx response.`);
  lines.push(`   */`);
  lines.push(`  async request(method, path, options = {}) {`);
  lines.push(`    const url = new URL(this.baseUrl + path);`);
  lines.push(`    for (const [key, value] of Object.entries(options.query ?? {})) {`);
  lines.push(`      if (value === undefined || value === null) continue;`);
  lines.push(`      if (Array.isArray(value)) {`);
  lines.push(`        for (const entry of value) url.searchParams.append(key, String(entry));`);
  lines.push(`      } else {`);
  lines.push(`        url.searchParams.set(key, String(value));`);
  lines.push(`      }`);
  lines.push(`    }`);
  lines.push(`    const headers = { accept: "application/json", ...this.defaultHeaders, ...(options.headers ?? {}) };`);
  lines.push(`    const credential = this.apiKey ?? this.token;`);
  lines.push(`    if (credential && !headers.authorization && !headers.Authorization) {`);
  lines.push(`      headers.authorization = \`Bearer \${credential}\`;`);
  lines.push(`    }`);
  lines.push(`    let body;`);
  lines.push(`    if (options.body !== undefined) {`);
  lines.push(`      if (typeof options.body === "string") {`);
  lines.push(`        body = options.body; // raw body, e.g. CSV import`);
  lines.push(`      } else {`);
  lines.push(`        body = JSON.stringify(options.body);`);
  lines.push(`        if (!headers["content-type"] && !headers["Content-Type"]) {`);
  lines.push(`          headers["content-type"] = "application/json";`);
  lines.push(`        }`);
  lines.push(`      }`);
  lines.push(`    }`);
  lines.push(`    const response = await this.fetchImpl(url, { method, headers, body });`);
  lines.push(`    const text = await response.text();`);
  lines.push(`    let data = null;`);
  lines.push(`    if (text) {`);
  lines.push(`      try { data = JSON.parse(text); } catch { data = text; }`);
  lines.push(`    }`);
  lines.push(`    if (!response.ok) throw new LogisticsApiError(response.status, data);`);
  lines.push(`    return data;`);
  lines.push(`  }`);

  for (const op of methods) {
    lines.push(``);
    lines.push(`  /**`);
    lines.push(`   * ${op.method.toUpperCase()} ${op.path}${op.summary ? ` — ${op.summary.replace(/\*\//g, "* /")}` : ""}`);
    const argNames = op.pathParams.map((p) => p.name);
    if (argNames.length || op.queryParams.length || op.hasBody) {
      lines.push(`   * @param {object} [args]`);
      for (const param of op.pathParams) {
        lines.push(`   * @param {string} args.${param.name} - Path parameter.`);
      }
      if (op.queryParams.length) {
        const names = op.queryParams.map((p) => p.name).join(", ");
        lines.push(`   * @param {Record<string, unknown>} [args.query] - Query parameters (${names}).`);
      } else {
        lines.push(`   * @param {Record<string, unknown>} [args.query] - Query parameters.`);
      }
      if (op.hasBody) {
        lines.push(`   * @param {object|string} [args.body] - JSON request body (string for raw bodies such as CSV).`);
      }
      lines.push(`   * @param {Record<string, string>} [args.headers] - Extra headers (e.g. Idempotency-Key).`);
    }
    lines.push(`   * @returns {Promise<any>}`);
    lines.push(`   */`);
    const pathExpr = op.path.replace(/\{([^}]+)\}/g, (_, name) =>
      `\${encodeURIComponent(requirePathParam(args, ${jsString(name)}))}`,
    );
    lines.push(`  async ${op.name}(args = {}) {`);
    lines.push(`    return this.request(${jsString(op.method.toUpperCase())}, \`${pathExpr}\`, {`);
    lines.push(`      query: args.query,`);
    if (op.hasBody) lines.push(`      body: args.body,`);
    lines.push(`      headers: args.headers,`);
    lines.push(`    });`);
    lines.push(`  }`);
  }

  lines.push(`}`);
  lines.push(``);
  lines.push(`function requirePathParam(args, name) {`);
  lines.push(`  const value = args?.[name];`);
  lines.push(`  if (value === undefined || value === null || value === "") {`);
  lines.push(`    throw new TypeError(\`Missing required path parameter: \${name}\`);`);
  lines.push(`  }`);
  lines.push(`  return String(value);`);
  lines.push(`}`);
  lines.push(``);
  lines.push(`export default LogisticsClient;`);
  lines.push(``);
  return lines.join("\n");
}

const yaml = readFileSync(inputPath, "utf8");
const parsed = parseOpenApi(yaml);
if (parsed.operations.length === 0) {
  throw new Error(`No operations parsed from ${inputPath}`);
}
const generated = generateClient(parsed);

if (checkOnly) {
  let existing = null;
  try {
    existing = readFileSync(outputPath, "utf8");
  } catch {
    existing = null;
  }
  if (existing !== generated) {
    console.error(
      `SDK client is stale: ${outputPath} does not match ${inputPath}. Run: npm run sdk:generate`,
    );
    process.exit(1);
  }
  console.log(`SDK client up to date (${parsed.operations.length} operations).`);
} else {
  mkdirSync(dirname(outputPath), { recursive: true });
  writeFileSync(outputPath, generated);
  console.log(
    `Generated ${outputPath} (${parsed.operations.length} operations, ${parsed.webhookEvents.length} webhook events).`,
  );
}
