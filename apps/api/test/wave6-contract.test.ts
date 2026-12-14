import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { WEBHOOK_EVENT_TYPES } from "../../../packages/domain/src/entities.ts";

/**
 * Wave 6 part B: API contract drift + SDK.
 *
 * The router in apps/api/src/server.ts and docs/openapi.yaml must
 * describe exactly the same operations. The only routes allowed
 * outside OpenAPI are the static dashboard pages/assets and HEAD
 * health probes, allowlisted explicitly below with justification —
 * and the test proves each allowlisted path still exists in the
 * server source, so the allowlist cannot silently rot. Real API
 * routes are never allowlisted: fix drift by documenting them.
 */

const root = join(dirname(fileURLToPath(import.meta.url)), "../../..");
const serverSource = readFileSync(
  join(root, "apps/api/src/server.ts"),
  "utf8",
);
const openapi = readFileSync(join(root, "docs/openapi.yaml"), "utf8");

/** Router operations: "METHOD /path/{param}" from route patterns. */
function routerOperations(): string[] {
  const operations: string[] = [];
  const pattern =
    /method:\s*"(GET|POST|PUT|PATCH|DELETE)"\s*,\s*pattern:\s*(?:\n\s*)?\/\^((?:\\.|[^$\n])+)\$\//g;
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(serverSource)) !== null) {
    const path = match[2]
      .replace(/\\\//g, "/")
      .replace(/\\\./g, ".")
      .replace(/\(\?<([A-Za-z0-9_]+)>\[\^\/\]\+\)/g, "{$1}");
    operations.push(`${match[1]} ${path}`);
  }
  return operations;
}

/** OpenAPI operations + duplicate path keys, from the YAML text. */
function openApiOperations(): { operations: string[]; duplicatePaths: string[] } {
  const operations: string[] = [];
  const pathCounts = new Map<string, number>();
  let currentPath: string | null = null;
  let inPaths = false;
  for (const line of openapi.split("\n")) {
    if (/^paths:\s*$/.test(line)) {
      inPaths = true;
      continue;
    }
    if (/^[a-zA-Z]/.test(line)) {
      inPaths = false;
      currentPath = null;
      continue;
    }
    if (!inPaths) continue;
    const pathMatch = line.match(/^  (\/[^:]*):\s*$/);
    if (pathMatch) {
      currentPath = pathMatch[1];
      pathCounts.set(currentPath, (pathCounts.get(currentPath) ?? 0) + 1);
      continue;
    }
    const methodMatch = line.match(/^    (get|post|put|patch|delete):\s*$/);
    if (methodMatch && currentPath) {
      operations.push(`${methodMatch[1].toUpperCase()} ${currentPath}`);
    }
  }
  return {
    operations,
    duplicatePaths: [...pathCounts.entries()]
      .filter(([, count]) => count > 1)
      .map(([path]) => path),
  };
}

/**
 * Non-API routes served outside the router table. Justification:
 * dashboard HTML/JS/CSS assets and HEAD variants of the health
 * probes are not JSON API operations, so they do not belong in
 * OpenAPI (or the generated SDK). Everything else must be documented.
 */
const STATIC_ALLOWLIST: readonly string[] = [
  "GET /",
  "GET /index.html",
  "GET /driver",
  "GET /driver.html",
  "GET /admin",
  "GET /admin.html",
  "GET /ui.js",
  "GET /app.js",
  "GET /driver.js",
  "GET /track.js",
  "GET /i18n.js",
  "GET /admin.js",
  "GET /style.css",
  // Wave 10 driver PWA shell assets (static, not API operations).
  "GET /manifest.webmanifest",
  "GET /service-worker.js",
  "GET /driver-icon-192.png",
  "GET /driver-icon-512.png",
  "HEAD /health",
  "HEAD /ready",
];

test("contract drift: router and OpenAPI describe the same operations", () => {
  const router = routerOperations();
  const { operations: documented, duplicatePaths } = openApiOperations();

  assert.ok(router.length >= 150, `router parse found only ${router.length}`);
  assert.deepEqual(duplicatePaths, [], "duplicate path keys in openapi.yaml");
  assert.equal(
    new Set(router).size,
    router.length,
    "duplicate route registrations in server.ts",
  );
  assert.equal(
    new Set(documented).size,
    documented.length,
    "duplicate operations in openapi.yaml",
  );

  const documentedSet = new Set(documented);
  const routerSet = new Set(router);
  const undocumented = router.filter((op) => !documentedSet.has(op)).sort();
  const phantom = documented.filter((op) => !routerSet.has(op)).sort();
  assert.deepEqual(
    undocumented,
    [],
    `routes missing from docs/openapi.yaml (document them, do not allowlist): ${undocumented.join(", ")}`,
  );
  assert.deepEqual(
    phantom,
    [],
    `OpenAPI operations with no router route: ${phantom.join(", ")}`,
  );
});

test("contract drift: static allowlist is real and stays out of OpenAPI", () => {
  const { operations: documented } = openApiOperations();
  const documentedSet = new Set(documented);
  for (const entry of STATIC_ALLOWLIST) {
    const path = entry.split(" ")[1];
    assert.ok(
      serverSource.includes(`"${path}"`),
      `allowlisted static path ${path} no longer exists in server.ts — remove it from the allowlist`,
    );
    assert.equal(
      documentedSet.has(entry),
      false,
      `${entry} is allowlisted as static but also documented; pick one`,
    );
  }
});

test("contract drift: every $ref and security scheme resolves", () => {
  const refs = new Set(
    [...openapi.matchAll(/#\/components\/(parameters|schemas)\/([A-Za-z]+)/g)].map(
      (m) => `${m[1]}/${m[2]}`,
    ),
  );
  assert.ok(refs.size > 0);
  for (const ref of refs) {
    const [kind, name] = ref.split("/");
    const section = new RegExp(
      `^  ${kind}:\\n(?:.*\\n)*?^    ${name}:`,
      "m",
    );
    assert.match(openapi, section, `unresolved $ref #/components/${ref}`);
  }
  for (const scheme of ["bearerSession", "merchantApiKey"]) {
    assert.match(
      openapi,
      new RegExp(`^    ${scheme}:`, "m"),
      `security scheme ${scheme} is used but not defined`,
    );
  }
});

test("webhook catalogue: OpenAPI enum matches the domain event types", () => {
  const enumBlock = openapi.match(
    /    WebhookEvent:\n(?:.*\n)*?      enum:\n((?:          - .*\n)+)/,
  );
  assert.ok(enumBlock, "WebhookEvent enum not found in openapi.yaml");
  const documented = [...enumBlock[1].matchAll(/- ([a-z_.]+)/g)].map(
    (m) => m[1],
  );
  assert.deepEqual(documented, [...WEBHOOK_EVENT_TYPES]);
});

test("SDK: committed client is fresh and parses", () => {
  execFileSync("node", ["--check", join(root, "sdk/client.mjs")]);
  execFileSync("node", [join(root, "scripts/generate-sdk.mjs"), "--check"], {
    cwd: root,
  });
});

test("SDK smoke: mocked fetch, auth, path/query/body, errors", async () => {
  const { LogisticsClient, LogisticsApiError, WEBHOOK_EVENTS } =
    await import("../../../sdk/client.mjs");
  assert.deepEqual([...WEBHOOK_EVENTS], [...WEBHOOK_EVENT_TYPES]);

  const calls: any[] = [];
  const fetchImpl = async (url: any, init: any) => {
    calls.push({ url: String(url), init });
    if (String(url).includes("/reports/daily")) {
      return {
        ok: true,
        status: 200,
        text: async () => JSON.stringify({ ordersCreated: 3 }),
      };
    }
    if (String(url).includes("/orders") && init.method === "POST") {
      return {
        ok: true,
        status: 201,
        text: async () => JSON.stringify({ order: { id: "o1" } }),
      };
    }
    return {
      ok: false,
      status: 403,
      text: async () =>
        JSON.stringify({ error: { code: "FORBIDDEN", message: "nope" } }),
    };
  };

  const client = new LogisticsClient({
    baseUrl: "https://api.example.com/",
    apiKey: "lk_test",
    fetchImpl,
  });
  const created = await client.postMerchantsByMerchantIdOrders({
    merchantId: "m 1",
    body: { externalRef: "STORE-1" },
    headers: { "Idempotency-Key": "k-1" },
  });
  assert.equal(created.order.id, "o1");
  assert.equal(
    calls[0].url,
    "https://api.example.com/merchants/m%201/orders",
  );
  assert.equal(calls[0].init.method, "POST");
  assert.equal(calls[0].init.headers.authorization, "Bearer lk_test");
  assert.equal(calls[0].init.headers["Idempotency-Key"], "k-1");
  assert.equal(calls[0].init.headers["content-type"], "application/json");
  assert.deepEqual(JSON.parse(calls[0].init.body), { externalRef: "STORE-1" });

  const report = await client.getMerchantsByMerchantIdReportsDaily({
    merchantId: "m1",
    query: { date: "2026-12-14", branchId: undefined },
  });
  assert.equal(report.ordersCreated, 3);
  assert.equal(
    calls[1].url,
    "https://api.example.com/merchants/m1/reports/daily?date=2026-12-14",
  );
  assert.equal(calls[1].init.body, undefined);

  // Missing path parameter fails before any request.
  await assert.rejects(
    client.getMerchantsByMerchantIdOrders({}),
    /Missing required path parameter: merchantId/,
  );
  assert.equal(calls.length, 2);

  // Non-2xx throws the typed error with the envelope code.
  await assert.rejects(
    client.getMerchantsByMerchantIdOrders({ merchantId: "m1" }),
    (error: any) => {
      assert.ok(error instanceof LogisticsApiError);
      assert.equal(error.status, 403);
      assert.equal(error.code, "FORBIDDEN");
      return true;
    },
  );

  // apiKey + token together is a construction error; setters swap.
  assert.throws(
    () =>
      new LogisticsClient({
        baseUrl: "https://x.example.com",
        apiKey: "lk_a",
        token: "t",
        fetchImpl,
      }),
    /either apiKey or token/,
  );
  client.setToken("session-token");
  await client
    .getMerchantsByMerchantIdReportsDaily({ merchantId: "m1" })
    .catch(() => undefined);
  assert.equal(
    calls[calls.length - 1].init.headers.authorization,
    "Bearer session-token",
  );
});
