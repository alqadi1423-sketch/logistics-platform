import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import vm from "node:vm";
import { loadConfig } from "../src/config.ts";
import { tileCspSource, tileUrlProblem } from "../src/maps.ts";
import { createApp } from "../src/server.ts";
import {
  capDayKey,
  createMemoryWhatsAppStore,
  normalizeWhatsAppPhone,
  parseWhatsAppStatusUpdates,
  verifyWhatsAppSignature,
  WhatsAppDailyCapError,
  WhatsAppNotificationProvider,
  whatsappTemplateFor,
  type WhatsAppConfig,
} from "../src/whatsapp.ts";

/**
 * WhatsApp official adapter + embedded live map.
 * All provider traffic is mocked (injected fetch); no network.
 */

const WA_ENV = {
  NOTIFICATION_PROVIDER: "whatsapp",
  WHATSAPP_ACCESS_TOKEN: "test-access-token-secret",
  WHATSAPP_PHONE_NUMBER_ID: "1234567890",
  WHATSAPP_APP_SECRET: "test-app-secret",
  WHATSAPP_WEBHOOK_VERIFY_TOKEN: "test-verify-token",
};

function waConfig(extra: Partial<WhatsAppConfig> = {}): WhatsAppConfig {
  return {
    accessToken: "test-access-token-secret",
    phoneNumberId: "1234567890",
    appSecret: "test-app-secret",
    webhookVerifyToken: "test-verify-token",
    apiVersion: "v21.0",
    templateLanguage: "ar",
    templatePrefix: "",
    dailyMessageCap: 2,
    capTimezone: "Asia/Riyadh",
    defaultCountryCode: "966",
    merchantPhone: null,
    timeoutMs: 5000,
    ...extra,
  };
}

function message(extra: Record<string, unknown> = {}): any {
  return {
    notificationId: "notif-1",
    merchantId: "m1",
    orderId: "order-12345678",
    recipientType: "customer",
    recipientPhone: "0511111111",
    templateKey: "order_in_transit",
    text: "…",
    merchantName: "متجر النور",
    status: "in_transit",
    ...extra,
  };
}

test("config: whatsapp + map off by default; enabling is explicit and validated", () => {
  const off = loadConfig({});
  assert.notEqual(off.notificationProvider, "whatsapp");
  assert.equal(off.whatsapp, null);
  assert.equal(off.map.tileUrl, null);

  // Partial WhatsApp config fails fast, naming vars, never values.
  assert.throws(
    () => loadConfig({ NOTIFICATION_PROVIDER: "whatsapp" }),
    /WHATSAPP_ACCESS_TOKEN is required/,
  );
  try {
    loadConfig({
      NOTIFICATION_PROVIDER: "whatsapp",
      WHATSAPP_ACCESS_TOKEN: "super-secret-value",
      WHATSAPP_PHONE_NUMBER_ID: "not-digits",
    });
    assert.fail("should throw");
  } catch (error) {
    assert.ok(!String(error).includes("super-secret-value"));
  }
  const on = loadConfig({ ...WA_ENV, WHATSAPP_DAILY_MESSAGE_CAP: "50" });
  assert.equal(on.notificationProvider, "whatsapp");
  assert.equal(on.whatsapp?.dailyMessageCap, 50);
  assert.equal(on.whatsapp?.capTimezone, "Asia/Riyadh");
  assert.throws(
    () => loadConfig({ ...WA_ENV, WHATSAPP_DAILY_MESSAGE_CAP: "0" }),
    /WHATSAPP_DAILY_MESSAGE_CAP/,
  );
  // Credentials staged but provider not whatsapp: warning, still off.
  const staged = loadConfig({ WHATSAPP_ACCESS_TOKEN: "x" });
  assert.equal(staged.whatsapp, null);
  assert.ok(staged.warnings.some((w) => w.includes("WhatsApp")));

  // Map: tile URL needs placeholders + attribution + https in prod.
  assert.throws(
    () => loadConfig({ MAP_TILE_URL: "https://tiles.example.com/{z}/{x}/{y}.png" }),
    /MAP_TILE_ATTRIBUTION is required/,
  );
  assert.throws(
    () =>
      loadConfig({
        MAP_TILE_URL: "https://tiles.example.com/static.png",
        MAP_TILE_ATTRIBUTION: "© Example",
      }),
    /must contain \{z\}/,
  );
  assert.throws(
    () =>
      loadConfig({
        NODE_ENV: "production",
        MAP_TILE_URL: "http://tiles.example.com/{z}/{x}/{y}.png",
        MAP_TILE_ATTRIBUTION: "© Example",
      }),
    /must be https/,
  );
  const mapOn = loadConfig({
    MAP_TILE_URL: "https://{s}.tiles.example.com/{z}/{x}/{y}.png",
    MAP_TILE_ATTRIBUTION: "© Example Tiles",
  });
  assert.equal(mapOn.map.refreshSeconds, 30);
  assert.equal(tileUrlProblem(mapOn.map.tileUrl!, true), null);
  assert.equal(
    tileCspSource(mapOn.map.tileUrl),
    "https://*.tiles.example.com",
  );
  assert.equal(tileCspSource(null), null);
});

test("whatsapp: template mapping, phone normalization, cap day", () => {
  assert.deepEqual(whatsappTemplateFor(message()), {
    name: "order_in_transit",
    parameters: ["متجر النور", "order-12", "في الطريق إليك"],
  });
  assert.equal(
    whatsappTemplateFor(
      message({ templateKey: "order_delivered", recipientType: "merchant", status: "delivered" }),
    )?.name,
    "merchant_order_delivered",
  );
  assert.equal(
    whatsappTemplateFor(message({ templateKey: "order_new", status: "new" }))
      ?.parameters.length,
    4,
  );
  assert.equal(whatsappTemplateFor(message({ templateKey: "nope" })), null);
  assert.equal(normalizeWhatsAppPhone("0511111111", "966"), "966511111111");
  assert.equal(normalizeWhatsAppPhone("+966 51 111 1111", "966"), "966511111111");
  assert.equal(normalizeWhatsAppPhone("00966511111111", "966"), "966511111111");
  assert.equal(normalizeWhatsAppPhone("123", "966"), null);
  assert.equal(normalizeWhatsAppPhone(null, "966"), null);
  // 22:30 UTC = 01:30 next day in Riyadh.
  assert.equal(
    capDayKey(new Date("2026-12-14T22:30:00Z"), "Asia/Riyadh"),
    "2026-12-15",
  );
});

test("whatsapp provider: Meta template payload via mock fetch, no secret in logs", async () => {
  const calls: any[] = [];
  const logs: string[] = [];
  const store = createMemoryWhatsAppStore();
  const provider = new WhatsAppNotificationProvider({
    config: waConfig(),
    store,
    logger: (line) => logs.push(line),
    fetchImpl: (async (url: string, init: any) => {
      calls.push({ url, init });
      return new Response(
        JSON.stringify({ messages: [{ id: "wamid.1" }] }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }) as any,
  });
  await provider.send(message());
  assert.equal(calls.length, 1);
  assert.equal(
    calls[0].url,
    "https://graph.facebook.com/v21.0/1234567890/messages",
  );
  assert.equal(
    calls[0].init.headers.authorization,
    "Bearer test-access-token-secret",
  );
  const body = JSON.parse(calls[0].init.body);
  assert.equal(body.messaging_product, "whatsapp");
  assert.equal(body.to, "966511111111");
  assert.equal(body.type, "template");
  assert.equal(body.template.name, "order_in_transit");
  assert.equal(body.template.language.code, "ar");
  assert.deepEqual(
    body.template.components[0].parameters.map((p: any) => p.text),
    ["متجر النور", "order-12", "في الطريق إليك"],
  );
  assert.equal(body.biz_opaque_callback_data, "notif-1");
  assert.equal(store.deliveries.get("wamid.1").status, "sent");
  assert.ok(!logs.join("").includes("test-access-token-secret"));
});

test("whatsapp provider: daily cap stops sending, alerts once, defers", async () => {
  let sent = 0;
  const logs: string[] = [];
  const store = createMemoryWhatsAppStore();
  const provider = new WhatsAppNotificationProvider({
    config: waConfig({ dailyMessageCap: 2 }),
    store,
    logger: (line) => logs.push(line),
    now: () => new Date("2026-12-14T10:00:00Z"),
    fetchImpl: (async () => {
      sent += 1;
      return new Response(
        JSON.stringify({ messages: [{ id: `wamid.${sent}` }] }),
        { status: 200 },
      );
    }) as any,
  });
  await provider.send(message({ notificationId: "n1" }));
  await provider.send(message({ notificationId: "n2" }));
  await assert.rejects(
    provider.send(message({ notificationId: "n3" })),
    (error: any) => {
      assert.ok(error instanceof WhatsAppDailyCapError);
      // Deferred to next Riyadh midnight = 21:00 UTC same day.
      assert.equal(
        new Date(error.deferUntilMs).toISOString(),
        "2026-12-14T21:00:00.000Z",
      );
      return true;
    },
  );
  assert.equal(sent, 2, "third message never reached the provider");
  await assert.rejects(provider.send(message({ notificationId: "n4" })));
  const alerts = logs.filter((l) => l.includes("whatsapp_daily_cap_reached"));
  assert.equal(alerts.length, 1, "one alert event per day");
});

test("whatsapp provider: Meta rejection releases cap slot, error hides body", async () => {
  const store = createMemoryWhatsAppStore();
  const provider = new WhatsAppNotificationProvider({
    config: waConfig({ dailyMessageCap: 1 }),
    store,
    fetchImpl: (async () =>
      new Response(
        JSON.stringify({
          error: { code: 131030, message: "recipient 966511111111 not allowed" },
        }),
        { status: 400 },
      )) as any,
  });
  await assert.rejects(provider.send(message()), (error: any) => {
    assert.match(error.message, /HTTP 400 \(Meta error 131030\)/);
    assert.ok(!error.message.includes("966511111111"));
    assert.ok(!error.message.includes("test-access-token"));
    return true;
  });
  const day = [...store.counts.keys()][0];
  assert.equal(store.counts.get(day), 0, "slot released after definite rejection");
  // Merchant alert without a configured destination fails loudly.
  await assert.rejects(
    provider.send(message({ recipientType: "merchant", recipientPhone: null, templateKey: "order_delivered", status: "delivered" })),
    /WHATSAPP_MERCHANT_PHONE/,
  );
});

test("whatsapp webhook: signature verification + status parsing", () => {
  const raw = JSON.stringify({ entry: [] });
  const signature =
    "sha256=" +
    createHmac("sha256", "test-app-secret").update(raw).digest("hex");
  assert.ok(verifyWhatsAppSignature("test-app-secret", raw, signature));
  assert.ok(!verifyWhatsAppSignature("test-app-secret", raw + " ", signature));
  assert.ok(!verifyWhatsAppSignature("test-app-secret", raw, "sha256=00"));
  assert.ok(!verifyWhatsAppSignature("test-app-secret", raw, undefined));

  const updates = parseWhatsAppStatusUpdates({
    entry: [{
      changes: [{
        value: {
          statuses: [
            { id: "wamid.1", status: "delivered", timestamp: "1765700000",
              recipient_id: "966511111111",
              biz_opaque_callback_data: "notif-1" },
            { id: "wamid.2", status: "failed", timestamp: "1765700060",
              errors: [{ code: 131047, title: "…" }] },
            { id: "wamid.3", status: "something-else" },
          ],
        },
      }],
    }],
  });
  assert.equal(updates.length, 2);
  assert.equal(updates[0].notificationId, "notif-1");
  assert.equal(updates[1].errorCode, "131047");
  assert.ok(!JSON.stringify(updates).includes("966511111111"));
  assert.deepEqual(parseWhatsAppStatusUpdates(null), []);
  assert.deepEqual(parseWhatsAppStatusUpdates({ entry: "x" }), []);
});

// ---------- HTTP integration ----------

async function startServer(t: any, options: any = {}): Promise<any> {
  const app = createApp({
    serviceOptions: { confirmationCodeGen: () => "123456" },
    ...options,
  });
  await new Promise<void>((resolve) => app.server.listen(0, resolve));
  t.after(() => app.close());
  return { app, base: `http://127.0.0.1:${app.server.address().port}` };
}

async function call(base: string, method: string, path: string, options: any = {}) {
  const res = await fetch(base + path, {
    method,
    headers: {
      "content-type": "application/json",
      ...(options.token ? { authorization: `Bearer ${options.token}` } : {}),
      ...(options.headers ?? {}),
    },
    body:
      options.rawBody ??
      (options.body === undefined ? undefined : JSON.stringify(options.body)),
  });
  const text = await res.text();
  let data: any = {};
  try { data = JSON.parse(text); } catch { /* plain text */ }
  return { status: res.status, data, text, headers: res.headers };
}

async function setupMerchant(base: string): Promise<any> {
  const boot = await call(base, "POST", "/bootstrap", {
    body: { name: "Admin", email: "admin@example.com" },
  });
  const adminToken = boot.data.token;
  const merchant = await call(base, "POST", "/merchants", {
    token: adminToken, body: { name: "متجر النور" },
  });
  const merchantId = merchant.data.merchant.id;
  const manager = await call(base, "POST", `/merchants/${merchantId}/users`, {
    token: adminToken,
    body: { name: "Manager", email: "manager@example.com", role: "merchant_manager" },
  });
  const managerToken = (
    await call(base, "POST", "/login", { body: { accessKey: manager.data.accessKey } })
  ).data.token;
  const staff = await call(base, "POST", `/merchants/${merchantId}/users`, {
    token: adminToken,
    body: { name: "Staff", email: "staff@example.com", role: "merchant_staff" },
  });
  const staffToken = (
    await call(base, "POST", "/login", { body: { accessKey: staff.data.accessKey } })
  ).data.token;
  const driverRes = await call(base, "POST", `/merchants/${merchantId}/drivers`, {
    token: managerToken,
    body: { name: "Driver One", email: "d1@example.com", phone: "0500000000" },
  });
  const driverToken = (
    await call(base, "POST", "/login", {
      body: { userId: driverRes.data.driver.userId, accessKey: driverRes.data.accessKey },
    })
  ).data.token;
  return {
    merchantId, managerToken, staffToken,
    driver: driverRes.data.driver, driverToken,
  };
}

test("http: whatsapp end-to-end (mock fetch) + webhook + cap deferral in outbox", async (t) => {
  const sentBodies: any[] = [];
  const config = loadConfig({
    ...WA_ENV,
    WHATSAPP_DAILY_MESSAGE_CAP: "1",
    PUBLIC_BASE_URL: "https://example.com",
  });
  const { app, base } = await startServer(t, {
    config,
    whatsappFetch: async (_url: string, init: any) => {
      sentBodies.push(JSON.parse(init.body));
      return new Response(
        JSON.stringify({ messages: [{ id: `wamid.${sentBodies.length}` }] }),
        { status: 200 },
      );
    },
  });
  const ctx = await setupMerchant(base);
  const order = (
    await call(base, "POST", `/merchants/${ctx.merchantId}/orders`, {
      token: ctx.managerToken,
      body: {
        customerName: "Customer", customerPhone: "0511111111",
        pickupAddress: "Warehouse", dropoffAddress: "Home",
        items: [{ description: "Box", quantity: 1 }], codAmountMinor: 15000,
      },
    })
  ).data.order;

  // Cap is 1: first drain sends order_new, second notification defers.
  const first = await app.notifications.drainOnce();
  assert.equal(first.sent, 1);
  assert.equal(sentBodies[0].template.name, "order_new");
  assert.ok(
    sentBodies[0].template.components[0].parameters[2].text.includes(
      `/track/${order.trackingToken}`,
    ),
  );
  assert.equal(
    sentBodies[0].template.components[0].parameters[3].text, "123456",
  );

  const path = `/merchants/${ctx.merchantId}/orders/${order.id}`;
  await call(base, "POST", `${path}/assign`, {
    token: ctx.managerToken, body: { driverId: ctx.driver.id },
  });
  const second = await app.notifications.drainOnce();
  assert.equal(second.sent, 0);
  assert.equal(second.retrying, 1);
  assert.equal(sentBodies.length, 1, "cap stopped the second send");
  const rows = await app.repo.listNotificationsByMerchant(ctx.merchantId);
  const deferred = rows.find((r: any) => r.templateKey === "order_assigned");
  assert.equal(deferred.status, "pending");
  assert.equal(deferred.attempts, 0, "cap deferral consumed no retry attempt");
  assert.ok(Date.parse(deferred.nextAttemptAt) > Date.now());
  const usage = app.db.prepare("SELECT * FROM whatsapp_daily_usage").all() as any[];
  assert.equal(usage[0].count, 1);
  assert.ok(usage[0].cap_alerted_at, "alert event recorded");

  // Webhook handshake: wrong token 403, right token echoes challenge.
  const bad = await call(
    base, "GET",
    "/webhooks/whatsapp?hub.mode=subscribe&hub.verify_token=nope&hub.challenge=abc123",
  );
  assert.equal(bad.status, 403);
  const good = await call(
    base, "GET",
    "/webhooks/whatsapp?hub.mode=subscribe&hub.verify_token=test-verify-token&hub.challenge=abc123",
  );
  assert.equal(good.status, 200);
  assert.equal(good.text, "abc123");

  // Status callback: bad signature 401, good signature updates row.
  const payload = JSON.stringify({
    entry: [{ changes: [{ value: { statuses: [
      { id: "wamid.1", status: "delivered", timestamp: "1765700000" },
    ] } }] }],
  });
  const unsigned = await call(base, "POST", "/webhooks/whatsapp", {
    rawBody: payload,
  });
  assert.equal(unsigned.status, 401);
  const signed = await call(base, "POST", "/webhooks/whatsapp", {
    rawBody: payload,
    headers: {
      "x-hub-signature-256":
        "sha256=" +
        createHmac("sha256", "test-app-secret").update(payload).digest("hex"),
    },
  });
  assert.equal(signed.status, 200);
  assert.deepEqual(signed.data, { ok: true, processed: 1, matched: 1 });
  const delivery = app.db
    .prepare("SELECT status, recipient_phone_hash FROM whatsapp_deliveries WHERE provider_message_id = 'wamid.1'")
    .get() as any;
  assert.equal(delivery.status, "delivered");
  assert.ok(!String(delivery.recipient_phone_hash).includes("966511111111"));
});

test("http: whatsapp webhook is 503 when provider is off (default)", async (t) => {
  const { base } = await startServer(t);
  const res = await call(
    base, "GET",
    "/webhooks/whatsapp?hub.mode=subscribe&hub.verify_token=x&hub.challenge=y",
  );
  assert.equal(res.status, 503);
});

test("http: merchant map + tracking map privacy + CSP", async (t) => {
  const config = loadConfig({
    MAP_TILE_URL: "https://tiles.example.com/{z}/{x}/{y}.png",
    MAP_TILE_ATTRIBUTION: "© Example Tiles",
    MAP_REFRESH_SECONDS: "15",
  });
  const { base } = await startServer(t, { config });
  const ctx = await setupMerchant(base);
  const order = (
    await call(base, "POST", `/merchants/${ctx.merchantId}/orders`, {
      token: ctx.managerToken,
      body: {
        customerName: "Customer", customerPhone: "0511111111",
        pickupAddress: "Warehouse", dropoffAddress: "Home",
        dropoffLocation: { lat: 24.72, lng: 46.68 },
        items: [{ description: "Box", quantity: 1 }], codAmountMinor: 0,
      },
    })
  ).data.order;
  const trackPath = `/track/${order.trackingToken}`;

  // Before transit / sharing: no driver marker, no coordinates.
  let tracking = (await call(base, "GET", trackPath)).data.tracking;
  assert.equal(tracking.map.enabled, true);
  assert.equal(tracking.map.driver, null);
  assert.ok(!JSON.stringify(tracking).includes("24.72"));

  // Sharing on + location, but order not in transit yet: still hidden.
  await call(base, "POST", "/driver/location-sharing", {
    token: ctx.driverToken, body: { enabled: true },
  });
  await call(base, "POST", "/driver/location", {
    token: ctx.driverToken, body: { lat: 24.7, lng: 46.66 },
  });
  const path = `/merchants/${ctx.merchantId}/orders/${order.id}`;
  await call(base, "POST", `${path}/assign`, {
    token: ctx.managerToken, body: { driverId: ctx.driver.id },
  });
  tracking = (await call(base, "GET", trackPath)).data.tracking;
  assert.equal(tracking.map.driver, null, "assigned is not in transit");

  // In transit + sharing: marker with age; no name/phone/address.
  for (const to of ["picked_up", "in_transit"]) {
    await call(base, "POST", `${path}/status`, {
      token: ctx.driverToken, body: { to },
    });
  }
  tracking = (await call(base, "GET", trackPath)).data.tracking;
  assert.equal(tracking.map.driver.lat, 24.7);
  assert.ok(tracking.map.driver.ageSeconds >= 0);
  assert.ok(!JSON.stringify(tracking).includes("Driver One"));
  assert.ok(!JSON.stringify(tracking).includes("0500000000"));

  // Sharing off again: marker disappears immediately.
  await call(base, "POST", "/driver/location-sharing", {
    token: ctx.driverToken, body: { enabled: false },
  });
  tracking = (await call(base, "GET", trackPath)).data.tracking;
  assert.equal(tracking.map.driver, null);

  // Merchant map: manager sees marker state; staff/driver refused.
  await call(base, "POST", "/driver/location-sharing", {
    token: ctx.driverToken, body: { enabled: true },
  });
  await call(base, "POST", "/driver/location", {
    token: ctx.driverToken, body: { lat: 24.71, lng: 46.67 },
  });
  const map = await call(base, "GET", `/merchants/${ctx.merchantId}/map`, {
    token: ctx.managerToken,
  });
  assert.equal(map.status, 200);
  assert.equal(map.data.map.tileUrl, "https://tiles.example.com/{z}/{x}/{y}.png");
  assert.equal(map.data.map.refreshSeconds, 15);
  assert.equal(map.data.drivers[0].location.lat, 24.71);
  assert.ok(map.data.drivers[0].ageSeconds >= 0);
  assert.equal(
    (await call(base, "GET", `/merchants/${ctx.merchantId}/map`, {
      token: ctx.staffToken,
    })).status,
    403,
  );
  assert.equal(
    (await call(base, "GET", `/merchants/${ctx.merchantId}/map`, {
      token: ctx.driverToken,
    })).status,
    403,
  );

  // CSP gains exactly the tile origin in img-src, nothing else.
  const page = await fetch(base + "/", { headers: { accept: "text/html" } });
  const csp = page.headers.get("content-security-policy") ?? "";
  assert.ok(csp.includes("img-src 'self' data: https://tiles.example.com;"));
  assert.ok(!csp.includes("unsafe-inline"));
  // Static map renderer is served.
  const mapJs = await call(base, "GET", "/map.js");
  assert.equal(mapJs.status, 200);
  assert.ok(mapJs.text.includes("LiveMap"));
});

test("http: map off by default — empty config, CSP unchanged", async (t) => {
  const { base } = await startServer(t);
  const ctx = await setupMerchant(base);
  const map = await call(base, "GET", `/merchants/${ctx.merchantId}/map`, {
    token: ctx.managerToken,
  });
  assert.equal(map.data.map.enabled, false);
  assert.equal(map.data.map.tileUrl, null);
  const page = await fetch(base + "/", { headers: { accept: "text/html" } });
  const csp = page.headers.get("content-security-policy") ?? "";
  assert.ok(csp.includes("img-src 'self' data:;"));
});

test("static: map renderer math + UI wiring (no live browser)", () => {
  const root = join(import.meta.dirname, "..", "..", "..");
  const pub = (name: string) =>
    readFileSync(join(root, "apps/web/public", name), "utf8");
  const sandbox: any = { window: {} };
  vm.createContext(sandbox);
  vm.runInContext(pub("map.js"), sandbox);
  const { project, unproject, tileUrl, fitZoom } = sandbox.window.LiveMap;
  const point = project(24.7136, 46.6753, 12);
  const back = unproject(point.x, point.y, 12);
  assert.ok(Math.abs(back.lat - 24.7136) < 1e-6);
  assert.ok(Math.abs(back.lng - 46.6753) < 1e-6);
  assert.equal(
    tileUrl("https://{s}.tiles.example.com/{z}/{x}/{y}.png", 12, 2531, 1690),
    "https://a.tiles.example.com/12/2531/1690.png",
  );
  assert.ok(
    fitZoom(
      [{ lat: 24.7, lng: 46.66 }, { lat: 24.72, lng: 46.68 }],
      800, 360, 18,
    ) >= 12,
  );

  // Merchant + tracking surfaces load the renderer and auto-refresh;
  // Arabic empty states exist for map-off.
  assert.ok(pub("index.html").includes('src="/map.js"'));
  assert.ok(pub("track.html").includes('src="/map.js"'));
  const app = pub("app.js");
  assert.ok(app.includes("الخريطة غير مفعّلة بعد"));
  assert.ok(app.includes("loadDriverMap"));
  assert.ok(app.includes("setInterval"));
  const track = pub("track.js");
  assert.ok(track.includes('t("track.map.offTitle")'));
  assert.ok(track.includes("refreshLoop"));
  assert.doesNotMatch(track, /[؀-ۿ]/);
  const i18n = pub("i18n.js");
  assert.ok(i18n.includes("الخريطة غير مفعّلة"));
  assert.ok(pub("style.css").includes(".live-map-marker"));
});
