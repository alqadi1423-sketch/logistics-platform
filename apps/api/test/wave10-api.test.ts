import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { toCsv } from "../../../packages/domain/src/csv.ts";
import {
  createApp,
  resolveErrorLocale,
  sendCsvStream,
} from "../src/server.ts";

/**
 * Wave 10 API: generic inbox route, analytics route, mapped
 * import preview/commit, streaming CSV exports (equivalence +
 * chunked), English/Arabic error locale, driver PWA shell.
 */

const root = join(dirname(fileURLToPath(import.meta.url)), "../../..");

async function start(t: any) {
  const app = createApp({
    rateLimits: { login: { limit: 1000, windowMs: 60000 } },
    serviceOptions: { confirmationCodeGen: () => "123456" },
  });
  await new Promise<void>((r) => app.server.listen(0, r));
  t.after(() => app.close());
  return { app, base: `http://127.0.0.1:${app.server.address().port}` };
}

async function call(
  base: string, method: string, path: string,
  token?: string, body?: unknown, headers: Record<string, string> = {},
) {
  const res = await fetch(base + path, {
    method,
    headers: {
      "content-type": "application/json",
      ...(token ? { authorization: `Bearer ${token}` } : {}),
      ...headers,
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  let data: any = {};
  try { data = JSON.parse(text); } catch { data = { text }; }
  return { status: res.status, data, text, headers: res.headers };
}

async function setupMerchant(base: string) {
  const boot = await call(base, "POST", "/bootstrap", undefined, {
    name: "Admin", email: "admin@x.com",
  });
  assert.equal(boot.status, 201, boot.text);
  const admin = boot.data.token;
  const m = await call(base, "POST", "/merchants", admin, { name: "Store" });
  const merchantId = m.data.merchant.id;
  const mkUser = async (email: string, role: string) => {
    const res = await call(base, "POST", `/merchants/${merchantId}/users`, admin, {
      name: email, email, role,
    });
    assert.equal(res.status, 201, res.text);
    const login = await call(base, "POST", "/login", undefined, {
      accessKey: res.data.accessKey,
    });
    return login.data.token;
  };
  const manager = await mkUser("mgr@x.com", "merchant_manager");
  const staff = await mkUser("staff@x.com", "merchant_staff");
  return { admin, merchantId, manager, staff };
}

test("wave10 routes: generic inbox, analytics, mapped import", async (t) => {
  const { base } = await start(t);
  const { merchantId, manager, staff } = await setupMerchant(base);
  const mp = (path: string) => `/merchants/${merchantId}${path}`;

  // Generic inbox: 201 then duplicate 200; payment type refused.
  const event = {
    provider: "store-system", eventId: "evt-9",
    eventType: "store.order_updated", payload: { note: "hidden" },
  };
  const first = await call(base, "POST", mp("/consumer-inbox/events"), manager, event);
  assert.equal(first.status, 201, first.text);
  assert.equal(first.data.entry.status, "processed");
  assert.ok(!first.text.includes("hidden"));
  const dup = await call(base, "POST", mp("/consumer-inbox/events"), manager, event);
  assert.equal(dup.status, 200, dup.text);
  assert.equal(dup.data.duplicate, true);
  const payment = await call(base, "POST", mp("/consumer-inbox/events"), manager, {
    provider: "x", eventId: "e", eventType: "payment.succeeded",
  });
  assert.equal(payment.status, 400, payment.text);
  assert.equal(
    (await call(base, "POST", mp("/consumer-inbox/events"), staff, event)).status,
    403,
  );

  // Mapped import preview (no write) then commit.
  const csv = [
    "Order Number,Customer Name,Mobile,Shipping Address,Product,Total",
    "A-1,Sara,0551111111,Home Riyadh,Box,150.50",
  ].join("\n");
  const body = {
    csvText: csv,
    defaults: { pickupAddress: "Warehouse" },
    codAmountUnit: "major",
  };
  const preview = await call(base, "POST", mp("/orders/import/preview"), manager, body);
  assert.equal(preview.status, 200, preview.text);
  assert.equal(preview.data.preview.valid, true, preview.text);
  assert.equal(preview.data.preview.suggestedMapping.customerPhone, "Mobile");
  const ordersBefore = await call(base, "GET", mp("/orders"), manager);
  assert.equal(ordersBefore.data.orders.length, 0);
  const commit = await call(base, "POST", mp("/orders/import/commit"), manager, body);
  assert.equal(commit.status, 201, commit.text);
  assert.equal(commit.data.imported, 1);
  const ordersAfter = await call(base, "GET", mp("/orders"), manager);
  assert.equal(ordersAfter.data.orders[0].codAmountMinor, 15050);

  // Analytics shape + manager only.
  const analytics = await call(base, "GET", mp("/analytics"), manager);
  assert.equal(analytics.status, 200, analytics.text);
  assert.equal(analytics.data.analytics.scoreFormula.weightsAreProposal, true);
  assert.ok(Array.isArray(analytics.data.analytics.cohorts));
  assert.ok(Array.isArray(analytics.data.analytics.zoneHeat));
  assert.equal((await call(base, "GET", mp("/analytics"), staff)).status, 403);
});

test("streaming CSV: chunked, no content-length, byte-equivalent exports", async (t) => {
  const { app, base } = await start(t);
  const { merchantId, manager } = await setupMerchant(base);
  const mp = (path: string) => `/merchants/${merchantId}${path}`;
  for (let i = 0; i < 3; i += 1) {
    const res = await call(base, "POST", mp("/orders"), manager, {
      customerName: `Customer ${i}`, customerPhone: "0551111111",
      pickupAddress: "Store", dropoffAddress: "Home",
      items: [{ description: "Box", quantity: 1 }], codAmountMinor: 1000,
    });
    assert.equal(res.status, 201, res.text);
  }
  const exported = await fetch(base + mp("/export/orders.csv"), {
    headers: { authorization: `Bearer ${manager}` },
  });
  assert.equal(exported.status, 200);
  assert.match(exported.headers.get("content-type") ?? "", /text\/csv/);
  // Chunked streaming: Node sends no content-length for write()s.
  assert.equal(exported.headers.get("content-length"), null);
  // TextDecoder with ignoreBOM keeps the BOM for the assertion.
  const text = new TextDecoder("utf-8", { ignoreBOM: true })
    .decode(await exported.arrayBuffer());
  assert.ok(text.startsWith("\uFEFFid,createdAt"), text.slice(0, 40));
  assert.equal(text.trim().split("\r\n").length, 4);

  // Journal stream equals the domain journal.csv byte for byte.
  const journalJson = await call(
    base, "GET", mp("/operations/accounting-journal.csv?format=json"), manager,
  );
  const journalCsv = await fetch(base + mp("/operations/accounting-journal.csv"), {
    headers: { authorization: `Bearer ${manager}` },
  });
  assert.equal(
    new TextDecoder("utf-8", { ignoreBOM: true })
      .decode(await journalCsv.arrayBuffer()),
    "\uFEFF" + journalJson.data.journal.csv,
  );

  // Reconciliation CSV carries the same difference figure as JSON.
  const recon = await call(base, "GET", mp("/operations/reconciliation"), manager);
  const reconCsvRes = await fetch(
    base + mp("/operations/reconciliation?format=csv"),
    { headers: { authorization: `Bearer ${manager}` } },
  );
  assert.equal(reconCsvRes.headers.get("content-length"), null);
  const reconCsv = new TextDecoder("utf-8", { ignoreBOM: true })
    .decode(await reconCsvRes.arrayBuffer());
  assert.ok(reconCsv.startsWith("\uFEFFsection,key,amountMinor"));
  assert.ok(reconCsv.includes(
    `summary,differenceMinor,${recon.data.reconciliation.equation.differenceMinor}`,
  ));

  // Unit equivalence with a fake response + tiny chunks/backpressure.
  const chunks: string[] = [];
  const fakeRes: any = {
    writableEnded: false, destroyed: false,
    writeHead() {},
    write(chunk: string) { chunks.push(chunk); return false; },
    once(event: string, fn: () => void) {
      if (event === "drain") setImmediate(fn);
    },
    off() {},
    end() { this.writableEnded = true; },
  };
  const header = ["a", "b"];
  const rows = Array.from({ length: 250 }, (_, i) => [`row-${i}`, i]);
  await sendCsvStream(fakeRes, "x.csv", header, rows, 100);
  assert.ok(chunks.length >= 3, `expected chunked writes, got ${chunks.length}`);
  assert.equal(chunks.join(""), "\uFEFF" + toCsv(header, rows));
  void app;
});

test("error locale: English and Arabic messages by header/query", async (t) => {
  const { base } = await start(t);
  assert.equal(resolveErrorLocale("en", "ar"), "en");
  assert.equal(resolveErrorLocale(null, "en-US,en;q=0.9"), "en");
  assert.equal(resolveErrorLocale(null, "ar-EG,ar;q=0.9"), "ar");
  assert.equal(resolveErrorLocale(null, "fr-FR"), "ar");
  assert.equal(resolveErrorLocale(null, "en;q=0,ar;q=0.5"), "ar");

  const en = await call(base, "GET", "/merchants/nope/orders", undefined,
    undefined, { "accept-language": "en" });
  assert.equal(en.data.error.locale, "en");
  assert.equal(en.data.error.message, en.data.error.messageEn);
  assert.ok(/[A-Za-z]/.test(en.data.error.messageEn));
  assert.ok(/[\u0600-\u06FF]/.test(en.data.error.messageAr));
  assert.equal(en.headers.get("content-language"), "en");

  const ar = await call(base, "GET", "/merchants/nope/orders?lang=ar",
    undefined, undefined, { "accept-language": "en" });
  assert.equal(ar.data.error.locale, "ar");
  assert.ok(/[\u0600-\u06FF]/.test(ar.data.error.messageAr));
});

test("driver PWA shell: manifest, service worker, icons served; API never cached", async (t) => {
  const { base } = await start(t);
  const manifestRes = await fetch(base + "/manifest.webmanifest");
  assert.equal(manifestRes.status, 200);
  assert.match(manifestRes.headers.get("content-type") ?? "", /manifest\+json/);
  const manifest = await manifestRes.json() as any;
  assert.equal(manifest.start_url, "/driver");
  assert.equal(manifest.display, "standalone");
  assert.deepEqual(
    manifest.icons.map((icon: any) => icon.sizes), ["192x192", "512x512"],
  );

  const swRes = await fetch(base + "/service-worker.js");
  assert.equal(swRes.status, 200);
  assert.equal(swRes.headers.get("service-worker-allowed"), "/");
  assert.equal(swRes.headers.get("cache-control"), "no-cache");
  const sw = await swRes.text();
  assert.match(sw, /driver-shell-v1/);
  // Only the static allowlist is cached; API paths are excluded.
  assert.ok(!sw.includes("/merchants/"));
  assert.ok(!sw.includes("/login"));

  for (const size of [192, 512]) {
    const icon = await fetch(`${base}/driver-icon-${size}.png`);
    assert.equal(icon.status, 200);
    assert.equal(icon.headers.get("content-type"), "image/png");
    const bytes = Buffer.from(await icon.arrayBuffer());
    assert.deepEqual([...bytes.subarray(0, 4)], [0x89, 0x50, 0x4e, 0x47]);
    assert.equal(bytes.readUInt32BE(16), size);
    assert.equal(bytes.readUInt32BE(20), size);
  }

  const driverHtml = await (await fetch(base + "/driver")).text();
  assert.match(driverHtml, /rel="manifest" href="\/manifest\.webmanifest"/);
  assert.match(driverHtml, /id="installBtn"/);
});

test("wave10 UI static: en formatting, install prompt, analytics + wizard wiring", () => {
  const ui = readFileSync(join(root, "apps/web/public/ui.js"), "utf8");
  assert.match(ui, /"SAR "/);
  assert.match(ui, /en-SA/);
  assert.match(ui, /messageEn/);
  assert.match(ui, /accept-language/);
  const driver = readFileSync(join(root, "apps/web/public/driver.js"), "utf8");
  assert.match(driver, /serviceWorker.*register\("\/service-worker\.js"/s);
  assert.match(driver, /beforeinstallprompt/);
  assert.match(driver, /appinstalled/);
  const app = readFileSync(join(root, "apps/web/public/app.js"), "utf8");
  assert.match(app, /openMappedImportWizard/);
  assert.match(app, /\/orders\/import\/preview/);
  assert.match(app, /\/orders\/import\/commit/);
  assert.match(app, /loadAnalytics/);
  assert.match(app, /analyticsOut/);
  // No inline styles / alert-confirm introduced by wave 10 UI.
  for (const source of [ui, driver, app]) {
    assert.ok(!/(?<![\w.])(alert|confirm|prompt)\(/.test(source));
  }
});
