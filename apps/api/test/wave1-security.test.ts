import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { createApp } from "../src/server.ts";
import { AuthStore } from "../src/auth.ts";
import { loadConfig } from "../src/config.ts";
import { stripProofPhotoMetadata } from "../src/proof-photo.ts";

/**
 * Wave 1 part B (security/field/API integration): G-07..G-15 and
 * the HTTP surface for Part A money/field services.
 */

async function startServer(t: any, options: any = {}): Promise<any> {
  const app = createApp({
    serviceOptions: { confirmationCodeGen: () => "123456" },
    rateLimits: {
      login: { limit: 1000, windowMs: 60_000 },
      deliver: { limit: 1000, windowMs: 60_000 },
      passwordReset: { limit: 1000, windowMs: 60_000 },
      authToken: { limit: 1000, windowMs: 60_000 },
    },
    webhookResolver: async () => ["93.184.216.34"],
    ...options,
  });
  await new Promise<void>((resolve) => app.server.listen(0, resolve));
  t.after(() => app.close());
  return { app, base: `http://127.0.0.1:${app.server.address().port}` };
}

async function call(
  base: string,
  method: string,
  path: string,
  options: {
    token?: string;
    body?: unknown;
    headers?: Record<string, string>;
  } = {},
): Promise<{ status: number; data: any; headers: Headers }> {
  const res = await fetch(base + path, {
    method,
    headers: {
      "content-type": "application/json",
      ...(options.token ? { authorization: `Bearer ${options.token}` } : {}),
      ...(options.headers ?? {}),
    },
    body: options.body === undefined ? undefined : JSON.stringify(options.body),
  });
  const data = await res.json().catch(() => ({}));
  return { status: res.status, data, headers: res.headers };
}

async function setupMerchant(base: string): Promise<any> {
  const boot = await call(base, "POST", "/bootstrap", {
    body: { name: "Admin", email: "admin@example.com" },
  });
  const adminToken = boot.data.token;
  const merchant = await call(base, "POST", "/merchants", {
    token: adminToken,
    body: { name: "Store" },
  });
  const merchantId = merchant.data.merchant.id;
  const mkUser = async (email: string, role: string, password?: string) => {
    const res = await call(base, "POST", `/merchants/${merchantId}/users`, {
      token: adminToken,
      body: { name: email, email, role, ...(password ? { password } : {}) },
    });
    assert.equal(res.status, 201, JSON.stringify(res.data));
    const login = await call(base, "POST", "/login", {
      body: { accessKey: res.data.accessKey },
    });
    return {
      user: res.data.user,
      accessKey: res.data.accessKey,
      token: login.data.token,
    };
  };
  const manager = await mkUser("manager@example.com", "merchant_manager");
  const staff = await mkUser("staff@example.com", "merchant_staff", "staff-password-1");
  const mkDriver = async (email: string) => {
    const res = await call(base, "POST", `/merchants/${merchantId}/drivers`, {
      token: manager.token,
      body: { name: email, email, phone: "0500000000" },
    });
    assert.equal(res.status, 201, JSON.stringify(res.data));
    const login = await call(base, "POST", "/login", {
      body: { accessKey: res.data.accessKey },
    });
    return {
      driver: res.data.driver,
      accessKey: res.data.accessKey,
      token: login.data.token,
    };
  };
  const driver1 = await mkDriver("driver1@example.com");
  const driver2 = await mkDriver("driver2@example.com");
  return { merchantId, adminToken, manager, staff, driver1, driver2 };
}

async function createOrder(
  base: string,
  ctx: any,
  token: string = ctx.manager.token,
  extra: Record<string, unknown> = {},
): Promise<any> {
  const res = await call(base, "POST", `/merchants/${ctx.merchantId}/orders`, {
    token,
    body: {
      customerName: "Customer",
      customerPhone: "0511111111",
      pickupAddress: "Warehouse",
      dropoffAddress: "Home",
      items: [{ description: "Box", quantity: 1 }],
      codAmountMinor: 10000,
      ...extra,
    },
  });
  assert.equal(res.status, 201, JSON.stringify(res.data));
  return res.data.order;
}

async function driveToInTransit(base: string, ctx: any, order: any, who = ctx.driver1) {
  const path = `/merchants/${ctx.merchantId}/orders/${order.id}`;
  const assigned = await call(base, "POST", `${path}/assign`, {
    token: ctx.manager.token,
    body: { driverId: who.driver.id },
  });
  assert.equal(assigned.status, 200, JSON.stringify(assigned.data));
  for (const to of ["picked_up", "in_transit"]) {
    const res = await call(base, "POST", `${path}/status`, {
      token: who.token,
      body: { to },
    });
    assert.equal(res.status, 200, JSON.stringify(res.data));
  }
  return path;
}

const PNG_1PX =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8Xw8AAwMCAO+ip1sAAAAASUVORK5CYII=";

function jpegSegment(marker: number, payload: Buffer): Buffer {
  const length = Buffer.alloc(2);
  length.writeUInt16BE(payload.length + 2);
  return Buffer.concat([Buffer.from([0xff, marker]), length, payload]);
}

function craftedJpegWithExif(): Buffer {
  const sosHeader = jpegSegment(
    0xda,
    Buffer.from([1, 1, 0, 0, 63, 0]),
  );
  const scan = Buffer.from([0x11, 0x22, 0xff, 0x00, 0x33, 0x44]);
  return Buffer.concat([
    Buffer.from([0xff, 0xd8]),
    jpegSegment(0xe0, Buffer.from("JFIF\0\x01\x01", "latin1")),
    jpegSegment(0xe1, Buffer.from("Exif\0\0GPS-SECRET-LOCATION", "latin1")),
    jpegSegment(0xfe, Buffer.from("secret comment", "latin1")),
    jpegSegment(0xdb, Buffer.alloc(16, 7)), // DQT-ish, kept
    sosHeader,
    scan,
    Buffer.from([0xff, 0xd9]),
    Buffer.from("TRAILING-EXIF", "latin1"),
  ]);
}

function pngChunk(type: string, data: Buffer): Buffer {
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length);
  // CRC is not verified by the stripper; zeros keep the fixture small.
  return Buffer.concat([length, Buffer.from(type, "ascii"), data, Buffer.alloc(4)]);
}

test("G-07 idempotency: stored responses never contain secrets; replay redacted", async (t) => {
  const { app, base } = await startServer(t, { devAuthTokens: true });
  const ctx = await setupMerchant(base);
  const storedResponses = () =>
    (app.db.prepare("SELECT response FROM idempotency_keys").all() as any[])
      .map((r) => r.response)
      .join("\n");

  // User creation (accessKey + devToken in the live response).
  const userBody = {
    name: "New Staff",
    email: "new-staff@example.com",
    role: "merchant_staff",
  };
  const userHeaders = { "idempotency-key": "create-user-0001" };
  const created = await call(base, "POST", `/merchants/${ctx.merchantId}/users`, {
    token: ctx.manager.token,
    body: userBody,
    headers: userHeaders,
  });
  assert.equal(created.status, 201);
  assert.ok(created.data.accessKey.startsWith("ak_"));
  assert.ok(created.data.devToken);
  const replay = await call(base, "POST", `/merchants/${ctx.merchantId}/users`, {
    token: ctx.manager.token,
    body: userBody,
    headers: userHeaders,
  });
  assert.equal(replay.status, 201);
  assert.equal(replay.headers.get("idempotent-replay"), "true");
  assert.equal(replay.data.user.id, created.data.user.id);
  assert.equal(replay.data.accessKey, "[redacted]");
  assert.equal(replay.data.devToken, "[redacted]");
  assert.ok(!storedResponses().includes(created.data.accessKey));
  assert.ok(!storedResponses().includes(created.data.devToken));

  // Merchant API key creation (secret shown once).
  const keyBody = { name: "store", scopes: ["orders:read"] };
  const keyHeaders = { "idempotency-key": "create-apikey-01" };
  const keyCreated = await call(base, "POST", `/merchants/${ctx.merchantId}/api-keys`, {
    token: ctx.manager.token,
    body: keyBody,
    headers: keyHeaders,
  });
  assert.equal(keyCreated.status, 201);
  const keyReplay = await call(base, "POST", `/merchants/${ctx.merchantId}/api-keys`, {
    token: ctx.manager.token,
    body: keyBody,
    headers: keyHeaders,
  });
  assert.equal(keyReplay.data.apiKey.id, keyCreated.data.apiKey.id);
  assert.equal(keyReplay.data.secret, "[redacted]");
  assert.ok(!storedResponses().includes(keyCreated.data.secret));
  const keys = await call(base, "GET", `/merchants/${ctx.merchantId}/api-keys`, {
    token: ctx.manager.token,
  });
  assert.equal(keys.data.apiKeys.length, 1, "replay created no second key");

  // Webhook creation (signing secret shown once).
  const hookBody = { url: "https://example.com/hook", events: ["order.created"] };
  const hookHeaders = { "idempotency-key": "create-webhook-1" };
  const hookCreated = await call(base, "POST", `/merchants/${ctx.merchantId}/webhooks`, {
    token: ctx.manager.token,
    body: hookBody,
    headers: hookHeaders,
  });
  assert.equal(hookCreated.status, 201, JSON.stringify(hookCreated.data));
  const hookReplay = await call(base, "POST", `/merchants/${ctx.merchantId}/webhooks`, {
    token: ctx.manager.token,
    body: hookBody,
    headers: hookHeaders,
  });
  assert.equal(hookReplay.data.secret, "[redacted]");
  assert.ok(!storedResponses().includes(hookCreated.data.secret));

  // Ordinary order creation: manager view carries the tracking
  // token live, but the stored/replayed copy is redacted.
  const orderBody = {
    customerName: "Customer",
    customerPhone: "0511111111",
    pickupAddress: "Warehouse",
    dropoffAddress: "Home",
    items: [{ description: "Box", quantity: 1 }],
    codAmountMinor: 100,
  };
  const orderHeaders = { "idempotency-key": "create-order-001" };
  const orderCreated = await call(base, "POST", `/merchants/${ctx.merchantId}/orders`, {
    token: ctx.manager.token,
    body: orderBody,
    headers: orderHeaders,
  });
  assert.equal(orderCreated.status, 201);
  assert.ok(orderCreated.data.order.trackingToken);
  const orderReplay = await call(base, "POST", `/merchants/${ctx.merchantId}/orders`, {
    token: ctx.manager.token,
    body: orderBody,
    headers: orderHeaders,
  });
  assert.equal(orderReplay.data.order.id, orderCreated.data.order.id);
  assert.equal(orderReplay.data.order.trackingToken, "[redacted]");
  assert.ok(!storedResponses().includes(orderCreated.data.order.trackingToken));
});

test("G-07 legacy idempotency rows are scrubbed on startup", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "logistics-idem-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const dbPath = join(dir, "app.db");
  const first = await startServer(t, { databasePath: dbPath });
  first.app.db
    .prepare(
      `INSERT INTO idempotency_keys
         (actor_id, key, method, path, request_hash, status, response, created_at)
       VALUES (?, ?, 'POST', '/merchants/x/users', 'h', 201, ?, ?)`,
    )
    .run(
      "actor-1",
      "legacy-key-0001",
      JSON.stringify({ accessKey: "ak_LEGACYSECRET", user: { id: "u1" } }),
      new Date().toISOString(),
    );
  await first.app.close();
  const second = await startServer(t, { databasePath: dbPath });
  const row = second.app.db
    .prepare("SELECT response FROM idempotency_keys WHERE key = ?")
    .get("legacy-key-0001") as any;
  assert.ok(row);
  assert.ok(!row.response.includes("ak_LEGACYSECRET"));
  assert.ok(row.response.includes("[redacted]"));
});

test("G-08 HTTP: code lockout, manager reset, tracking rotation", async (t) => {
  const codes = ["111111", "222222"];
  const { base } = await startServer(t, {
    serviceOptions: { confirmationCodeGen: () => codes.shift() ?? "333333" },
  });
  const ctx = await setupMerchant(base);
  const order = await createOrder(base, ctx);
  const path = await driveToInTransit(base, ctx, order);
  const oldToken = order.trackingToken;

  for (let i = 0; i < 5; i += 1) {
    const res = await call(base, "POST", `${path}/deliver`, {
      token: ctx.driver1.token,
      body: { proof: { type: "confirmation_code", code: "999999" } },
    });
    assert.equal(res.status, i < 4 ? 400 : 423, JSON.stringify(res.data));
  }
  const correctButLocked = await call(base, "POST", `${path}/deliver`, {
    token: ctx.driver1.token,
    body: { proof: { type: "confirmation_code", code: "111111" } },
  });
  assert.equal(correctButLocked.status, 423);
  assert.equal(correctButLocked.data.error.code, "CONFIRMATION_CODE_LOCKED");

  // Staff cannot reset; manager resets (code goes to customer only).
  const staffReset = await call(base, "POST", `${path}/confirmation-code/reset`, {
    token: ctx.staff.token,
    body: {},
  });
  assert.equal(staffReset.status, 403);
  const reset = await call(base, "POST", `${path}/confirmation-code/reset`, {
    token: ctx.manager.token,
    body: {},
  });
  assert.equal(reset.status, 200);
  assert.ok(!JSON.stringify(reset.data).includes("222222"));

  const oldCode = await call(base, "POST", `${path}/deliver`, {
    token: ctx.driver1.token,
    body: { proof: { type: "confirmation_code", code: "111111" } },
  });
  assert.equal(oldCode.status, 400);
  const delivered = await call(base, "POST", `${path}/deliver`, {
    token: ctx.driver1.token,
    body: { proof: { type: "confirmation_code", code: "222222" } },
  });
  assert.equal(delivered.status, 200, JSON.stringify(delivered.data));

  // Tracking rotation: old link dies, new link works.
  const rotate = await call(base, "POST", `${path}/tracking-token/rotate`, {
    token: ctx.manager.token,
    body: {},
  });
  assert.equal(rotate.status, 200);
  assert.notEqual(rotate.data.trackingToken, oldToken);
  const oldTrack = await call(base, "GET", `/track/${oldToken}`);
  assert.equal(oldTrack.status, 404);
  const newTrack = await call(base, "GET", `/track/${rotate.data.trackingToken}`);
  assert.equal(newTrack.status, 200);
  assert.equal(newTrack.data.tracking.status, "delivered");
});

test("G-09 metadata stripping: JPEG/PNG/WebP crafted payloads", async (t) => {
  // JPEG: APP1 EXIF + COM + trailing junk removed, scan intact.
  const jpeg = craftedJpegWithExif();
  const strippedJpeg = stripProofPhotoMetadata(jpeg, "image/jpeg");
  assert.ok(!strippedJpeg.includes("GPS-SECRET-LOCATION"));
  assert.ok(!strippedJpeg.includes("secret comment"));
  assert.ok(!strippedJpeg.includes("TRAILING-EXIF"));
  assert.ok(strippedJpeg.includes("JFIF"));
  assert.equal(strippedJpeg[0], 0xff);
  assert.equal(strippedJpeg[1], 0xd8);
  assert.equal(strippedJpeg[strippedJpeg.length - 2], 0xff);
  assert.equal(strippedJpeg[strippedJpeg.length - 1], 0xd9);
  assert.ok(strippedJpeg.includes(Buffer.from([0x11, 0x22, 0xff, 0x00, 0x33])));

  // PNG: tEXt/eXIf removed, image chunks intact.
  const png = Buffer.from(PNG_1PX, "base64");
  const ihdrEnd = 8 + 12 + png.readUInt32BE(8);
  const pngWithMeta = Buffer.concat([
    png.subarray(0, ihdrEnd),
    pngChunk("tEXt", Buffer.from("Comment\0GPS-SECRET", "latin1")),
    pngChunk("eXIf", Buffer.from("II*\0GPS-SECRET", "latin1")),
    png.subarray(ihdrEnd),
    Buffer.from("TRAILING", "latin1"),
  ]);
  const strippedPng = stripProofPhotoMetadata(pngWithMeta, "image/png");
  assert.ok(!strippedPng.includes("GPS-SECRET"));
  assert.ok(strippedPng.includes("IDAT"));
  assert.ok(strippedPng.includes("IEND"));
  assert.ok(!strippedPng.includes("TRAILING"));

  // WebP: EXIF/XMP chunks removed, VP8X flags cleared, size fixed.
  const webpChunk = (type: string, data: Buffer) => {
    const header = Buffer.alloc(8);
    header.write(type, 0, "ascii");
    header.writeUInt32LE(data.length, 4);
    return Buffer.concat([
      header,
      data,
      ...(data.length % 2 ? [Buffer.alloc(1)] : []),
    ]);
  };
  const vp8x = Buffer.alloc(10);
  vp8x[0] = 0x0c; // EXIF + XMP flags
  const webpBody = Buffer.concat([
    webpChunk("VP8X", vp8x),
    webpChunk("VP8L", Buffer.from([0x2f, 0, 0, 0, 0])),
    webpChunk("EXIF", Buffer.from("GPS-SECRET", "latin1")),
    webpChunk("XMP ", Buffer.from("<xmp>GPS</xmp>", "latin1")),
  ]);
  const webpHeader = Buffer.alloc(12);
  webpHeader.write("RIFF", 0, "ascii");
  webpHeader.writeUInt32LE(4 + webpBody.length, 4);
  webpHeader.write("WEBP", 8, "ascii");
  const strippedWebp = stripProofPhotoMetadata(
    Buffer.concat([webpHeader, webpBody]),
    "image/webp",
  );
  assert.ok(!strippedWebp.includes("GPS"));
  assert.ok(strippedWebp.includes("VP8L"));
  assert.equal(strippedWebp.readUInt32LE(4), strippedWebp.length - 8);
  const vp8xAt = strippedWebp.indexOf("VP8X");
  assert.equal(strippedWebp[vp8xAt + 8], 0, "VP8X EXIF/XMP flags cleared");

  // Malformed structure is rejected, not stored unstripped.
  assert.throws(
    () =>
      stripProofPhotoMetadata(
        Buffer.from([0xff, 0xd8, 0xff, 0xe1, 0, 4, 1, 2]),
        "image/jpeg",
      ),
    /no image data|invalid/,
  );

  // Integration: uploaded EXIF JPEG is stored stripped; a bare
  // photoRef over HTTP is refused even in stored-proof shape.
  const { base } = await startServer(t);
  const ctx = await setupMerchant(base);
  const order = await createOrder(base, ctx);
  const path = await driveToInTransit(base, ctx, order);
  const bareRef = await call(base, "POST", `${path}/deliver`, {
    token: ctx.driver1.token,
    body: {
      proof: { type: "photo", photoRef: `proofs/${"a".repeat(64)}.jpg` },
    },
  });
  assert.equal(bareRef.status, 400);
  const delivered = await call(base, "POST", `${path}/deliver`, {
    token: ctx.driver1.token,
    body: {
      proof: {
        type: "photo",
        photoBase64: jpeg.toString("base64"),
        photoContentType: "image/jpeg",
      },
    },
  });
  assert.equal(delivered.status, 200, JSON.stringify(delivered.data));
  assert.match(delivered.data.proof.photoRef, /^proofs\/[a-f0-9]{64}\.jpg$/);
  const photo = await fetch(`${base}${path}/proof-photo`, {
    headers: { authorization: `Bearer ${ctx.manager.token}` },
  });
  assert.equal(photo.status, 200);
  const photoBytes = Buffer.from(await photo.arrayBuffer());
  assert.ok(!photoBytes.includes("GPS-SECRET-LOCATION"));
  assert.equal(photoBytes[0], 0xff);
  assert.equal(photoBytes[1], 0xd8);
});

test("G-10 edit, reason codes, approve-retry, stuck orders over HTTP", async (t) => {
  const { base } = await startServer(t);
  const ctx = await setupMerchant(base);
  const order = await createOrder(base, ctx);
  const path = `/merchants/${ctx.merchantId}/orders/${order.id}`;

  // Edit before pickup (staff), change log visible, token stripped.
  const edited = await call(base, "POST", `${path}/edit`, {
    token: ctx.staff.token,
    body: { dropoffAddress: "New Home", codAmountMinor: 12000, note: "customer moved" },
  });
  assert.equal(edited.status, 200, JSON.stringify(edited.data));
  assert.equal(edited.data.order.dropoffAddress, "New Home");
  assert.equal(edited.data.order.trackingToken, undefined);
  const changes = await call(base, "GET", `${path}/changes`, {
    token: ctx.manager.token,
  });
  assert.equal(changes.data.changes.length, 1);
  assert.ok(
    changes.data.changes[0].changes.some((c: any) => c.field === "dropoffAddress"),
  );
  const unknownField = await call(base, "POST", `${path}/edit`, {
    token: ctx.manager.token,
    body: { status: "delivered" },
  });
  assert.equal(unknownField.status, 400);

  // Cancel requires a canonical code.
  const cancelNoCode = await call(base, "POST", `${path}/status`, {
    token: ctx.manager.token,
    body: { to: "cancelled" },
  });
  assert.equal(cancelNoCode.status, 400);
  const toCancel = await createOrder(base, ctx);
  const cancelled = await call(
    base,
    "POST",
    `/merchants/${ctx.merchantId}/orders/${toCancel.id}/status`,
    {
      token: ctx.manager.token,
      body: { to: "cancelled", reasonCode: "customer_cancelled" },
    },
  );
  assert.equal(cancelled.status, 200);

  // Failed requires a valid-for-failed code; retry cap + approval.
  await driveToInTransit(base, ctx, order);
  const failNoCode = await call(base, "POST", `${path}/status`, {
    token: ctx.driver1.token,
    body: { to: "failed", note: "no answer" },
  });
  assert.equal(failNoCode.status, 400);
  const failWrongCode = await call(base, "POST", `${path}/status`, {
    token: ctx.driver1.token,
    body: { to: "failed", reasonCode: "customer_refused" },
  });
  assert.equal(failWrongCode.status, 400);
  for (let attempt = 1; attempt <= 3; attempt += 1) {
    const failed = await call(base, "POST", `${path}/status`, {
      token: ctx.driver1.token,
      body: { to: "failed", reasonCode: "customer_no_answer" },
    });
    assert.equal(failed.status, 200, JSON.stringify(failed.data));
    if (attempt < 3) {
      const retry = await call(base, "POST", `${path}/status`, {
        token: ctx.driver1.token,
        body: { to: "in_transit" },
      });
      assert.equal(retry.status, 200);
    }
  }
  const blockedRetry = await call(base, "POST", `${path}/status`, {
    token: ctx.driver1.token,
    body: { to: "in_transit" },
  });
  assert.equal(blockedRetry.status, 409);
  // Edit after pickup is refused.
  const lateEdit = await call(base, "POST", `${path}/edit`, {
    token: ctx.manager.token,
    body: { dropoffAddress: "Too Late" },
  });
  assert.equal(lateEdit.status, 400);
  // Stuck list shows it awaiting a manager decision.
  const stuck = await call(
    base,
    "GET",
    `/merchants/${ctx.merchantId}/orders/stuck?thresholdHours=0.000001`,
    { token: ctx.staff.token },
  );
  assert.equal(stuck.status, 200, JSON.stringify(stuck.data));
  const stuckEntry = stuck.data.stuckOrders.find(
    (e: any) => e.order.id === order.id,
  );
  assert.ok(stuckEntry);
  assert.equal(stuckEntry.awaitingManagerDecision, true);
  assert.equal(stuckEntry.order.trackingToken, undefined);
  // Manager approves one retry; driver can go again.
  const approve = await call(base, "POST", `${path}/approve-retry`, {
    token: ctx.manager.token,
    body: { note: "customer confirmed" },
  });
  assert.equal(approve.status, 200);
  const retry = await call(base, "POST", `${path}/status`, {
    token: ctx.driver1.token,
    body: { to: "in_transit" },
  });
  assert.equal(retry.status, 200);
  // Detail timeline carries the reason code.
  const detail = await call(base, "GET", path, { token: ctx.manager.token });
  assert.ok(
    detail.data.events.some((e: any) => e.reasonCode === "customer_no_answer"),
  );

  // Return requires a code too.
  const returnNoCode = await call(base, "POST", `${path}/return`, {
    token: ctx.driver1.token,
    body: { reason: "refused" },
  });
  assert.equal(returnNoCode.status, 400);
  const returned = await call(base, "POST", `${path}/return`, {
    token: ctx.driver1.token,
    body: { reasonCode: "customer_refused", note: "refused at door" },
  });
  assert.equal(returned.status, 201);
  assert.equal(returned.data.return.reasonCode, "customer_refused");
});

test("G-11 disable/enable/role/driver-active over HTTP", async (t) => {
  const { base } = await startServer(t);
  const ctx = await setupMerchant(base);
  const m = `/merchants/${ctx.merchantId}`;

  // Last-manager protection surfaces as a clear 400.
  const disableSelf = await call(
    base,
    "POST",
    `${m}/users/${ctx.manager.user.id}/disable`,
    { token: ctx.manager.token, body: { reason: "test" } },
  );
  assert.equal(disableSelf.status, 400);
  assert.match(disableSelf.data.error.message, /last active merchant manager/);
  const demoteSelf = await call(
    base,
    "POST",
    `${m}/users/${ctx.manager.user.id}/role`,
    { token: ctx.manager.token, body: { role: "merchant_staff" } },
  );
  assert.equal(demoteSelf.status, 400);

  // Staff cannot disable anyone.
  const staffDisable = await call(
    base,
    "POST",
    `${m}/users/${ctx.driver1.driver.userId}/disable`,
    { token: ctx.staff.token, body: {} },
  );
  assert.equal(staffDisable.status, 403);

  // Disable staff: live session, access key, and password all refused.
  const disabled = await call(base, "POST", `${m}/users/${ctx.staff.user.id}/disable`, {
    token: ctx.manager.token,
    body: { reason: "left the company" },
  });
  assert.equal(disabled.status, 200);
  assert.equal(disabled.data.user.active, false);
  const meAfter = await call(base, "GET", "/me", { token: ctx.staff.token });
  // Sessions are revoked on disable, so the old token is dead.
  assert.equal(meAfter.status, 401);
  const keyLogin = await call(base, "POST", "/login", {
    body: { accessKey: ctx.staff.accessKey },
  });
  assert.equal(keyLogin.status, 403);
  const pwLogin = await call(base, "POST", "/login", {
    body: { email: "staff@example.com", password: "staff-password-1" },
  });
  assert.equal(pwLogin.status, 403);

  // Enable restores access-key login (key was refused, not revoked).
  const enabled = await call(base, "POST", `${m}/users/${ctx.staff.user.id}/enable`, {
    token: ctx.manager.token,
    body: {},
  });
  assert.equal(enabled.status, 200);
  const relogin = await call(base, "POST", "/login", {
    body: { accessKey: ctx.staff.accessKey },
  });
  assert.equal(relogin.status, 200);
  ctx.staff.token = relogin.data.token;

  // Role change: promote staff, then the old manager can be demoted.
  const promoted = await call(base, "POST", `${m}/users/${ctx.staff.user.id}/role`, {
    token: ctx.manager.token,
    body: { role: "merchant_manager" },
  });
  assert.equal(promoted.status, 200);
  assert.equal(promoted.data.user.role, "merchant_manager");
  const badRole = await call(base, "POST", `${m}/users/${ctx.staff.user.id}/role`, {
    token: ctx.manager.token,
    body: { role: "driver" },
  });
  assert.equal(badRole.status, 400);

  // Driver deactivation blocks assignment and the field view.
  const order = await createOrder(base, ctx);
  const deactivated = await call(
    base,
    "POST",
    `${m}/drivers/${ctx.driver1.driver.id}/active`,
    { token: ctx.manager.token, body: { active: false, reason: "vehicle" } },
  );
  assert.equal(deactivated.status, 200);
  assert.equal(deactivated.data.driver.active, false);
  const assign = await call(base, "POST", `${m}/orders/${order.id}/assign`, {
    token: ctx.manager.token,
    body: { driverId: ctx.driver1.driver.id },
  });
  assert.equal(assign.status, 400);
  const today = await call(base, "GET", "/driver/today", {
    token: ctx.driver1.token,
  });
  assert.equal(today.status, 403);
  const reactivated = await call(
    base,
    "POST",
    `${m}/drivers/${ctx.driver1.driver.id}/active`,
    { token: ctx.manager.token, body: { active: true } },
  );
  assert.equal(reactivated.status, 200);
  const assign2 = await call(base, "POST", `${m}/orders/${order.id}/assign`, {
    token: ctx.manager.token,
    body: { driverId: ctx.driver1.driver.id },
  });
  assert.equal(assign2.status, 200);
});

test("G-12 access keys: expiry, revocation, reissue, reset revokes, migration", async (t) => {
  const { app, base } = await startServer(t, { devAuthTokens: true });
  const ctx = await setupMerchant(base);
  const m = `/merchants/${ctx.merchantId}`;

  // Default expiry ~90 days, visible as metadata only.
  const info = await call(base, "GET", "/auth/access-key", {
    token: ctx.staff.token,
  });
  assert.equal(info.status, 200);
  const days =
    (Date.parse(info.data.accessKey.expiresAt) -
      Date.parse(info.data.accessKey.createdAt)) /
    86_400_000;
  assert.ok(Math.abs(days - 90) < 0.01, `expiry days=${days}`);
  assert.equal(info.data.accessKey.expired, false);
  assert.equal(loadConfig({ ACCESS_KEY_TTL_DAYS: "30" }).accessKeyTtlDays, 30);
  assert.equal(loadConfig({}).accessKeyTtlDays, 90);

  // Self-revoke kills the key; session survives; self-reissue works.
  const revoked = await call(base, "POST", "/auth/access-key/revoke", {
    token: ctx.staff.token,
    body: {},
  });
  assert.deepEqual(revoked.data, { ok: true, revoked: true });
  const deadLogin = await call(base, "POST", "/login", {
    body: { accessKey: ctx.staff.accessKey },
  });
  assert.equal(deadLogin.status, 401);
  const reissued = await call(base, "POST", "/auth/access-key/reissue", {
    token: ctx.staff.token,
    body: {},
  });
  assert.equal(reissued.status, 200);
  assert.notEqual(reissued.data.accessKey, ctx.staff.accessKey);
  const newLogin = await call(base, "POST", "/login", {
    body: { accessKey: reissued.data.accessKey },
  });
  assert.equal(newLogin.status, 200);
  ctx.staff.accessKey = reissued.data.accessKey;

  // Manager revokes a member's key; staff cannot.
  const staffRevoke = await call(
    base,
    "POST",
    `${m}/users/${ctx.driver1.driver.userId}/access-key/revoke`,
    { token: ctx.staff.token, body: {} },
  );
  assert.equal(staffRevoke.status, 403);
  const managerRevoke = await call(
    base,
    "POST",
    `${m}/users/${ctx.driver1.driver.userId}/access-key/revoke`,
    { token: ctx.manager.token, body: {} },
  );
  assert.deepEqual(managerRevoke.data, { ok: true, revoked: true });
  const driverDead = await call(base, "POST", "/login", {
    body: { accessKey: ctx.driver1.accessKey },
  });
  assert.equal(driverDead.status, 401);
  const managerReissue = await call(
    base,
    "POST",
    `${m}/users/${ctx.driver1.driver.userId}/access-key/reissue`,
    { token: ctx.manager.token, body: {} },
  );
  assert.equal(managerReissue.status, 200);
  const driverBack = await call(base, "POST", "/login", {
    body: { accessKey: managerReissue.data.accessKey },
  });
  assert.equal(driverBack.status, 200);

  // Expired keys never authenticate.
  app.db
    .prepare("UPDATE auth_credentials SET expires_at = ? WHERE user_id = ?")
    .run(Date.now() - 1000, ctx.staff.user.id);
  const expiredLogin = await call(base, "POST", "/login", {
    body: { accessKey: ctx.staff.accessKey },
  });
  assert.equal(expiredLogin.status, 401);

  // Password reset revokes the access key.
  const resetReq = await call(base, "POST", "/auth/password-reset/request", {
    body: { email: "driver2@example.com" },
  });
  assert.ok(resetReq.data.devToken);
  const resetConfirm = await call(base, "POST", "/auth/password-reset/confirm", {
    body: { token: resetReq.data.devToken, newPassword: "driver2-password-1" },
  });
  assert.equal(resetConfirm.status, 200);
  const driver2KeyLogin = await call(base, "POST", "/login", {
    body: { accessKey: ctx.driver2.accessKey },
  });
  assert.equal(driver2KeyLogin.status, 401);

  // Migration: a pre-G-12 credentials table gains created/expires
  // backfilled to migration time + TTL, and the key still verifies.
  const dir = mkdtempSync(join(tmpdir(), "logistics-auth-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const legacyDb = new DatabaseSync(join(dir, "legacy.db"));
  legacyDb.exec(`
    CREATE TABLE auth_credentials (
      access_key_hash TEXT PRIMARY KEY,
      user_id TEXT NOT NULL UNIQUE
    );`);
  const { createHash } = await import("node:crypto");
  legacyDb
    .prepare("INSERT INTO auth_credentials VALUES (?, ?)")
    .run(
      createHash("sha256").update("ak_legacykey").digest("hex"),
      "user-legacy",
    );
  const migrated = new AuthStore(legacyDb);
  const legacyInfo = migrated.accessKeyInfo("user-legacy");
  assert.ok(legacyInfo?.expiresAt);
  const legacyDays =
    (Date.parse(legacyInfo.expiresAt) - Date.now()) / 86_400_000;
  assert.ok(legacyDays > 89 && legacyDays <= 90, `legacy days=${legacyDays}`);
  assert.equal(migrated.verifyAccessKey("ak_legacykey"), "user-legacy");
  legacyDb.close();
});

test("G-13 location sharing off deletes location (API)", async (t) => {
  const { base } = await startServer(t);
  const ctx = await setupMerchant(base);
  await call(base, "POST", "/driver/location-sharing", {
    token: ctx.driver1.token,
    body: { enabled: true },
  });
  await call(base, "POST", "/driver/location", {
    token: ctx.driver1.token,
    body: { lat: 24.7136, lng: 46.6753 },
  });
  const locPath = `/merchants/${ctx.merchantId}/drivers/${ctx.driver1.driver.id}/location`;
  const byManager = await call(base, "GET", locPath, {
    token: ctx.manager.token,
  });
  assert.equal(byManager.data.location.lat, 24.7136);
  await call(base, "POST", "/driver/location-sharing", {
    token: ctx.driver1.token,
    body: { enabled: false },
  });
  const after = await call(base, "GET", locPath, { token: ctx.manager.token });
  assert.equal(after.status, 200);
  assert.equal(after.data.location, null);
  assert.equal(after.data.locationSharing, false);
  const today = await call(base, "GET", "/driver/today", {
    token: ctx.driver1.token,
  });
  assert.equal(today.data.location, null);
});

test("G-15 least privilege over HTTP: outbox, rosters, order secrets", async (t) => {
  const { base } = await startServer(t);
  const ctx = await setupMerchant(base);
  const m = `/merchants/${ctx.merchantId}`;
  const order = await createOrder(base, ctx);
  await driveToInTransit(base, ctx, order);

  // Outbox: staff/driver 403; manager redacted.
  for (const token of [ctx.staff.token, ctx.driver1.token]) {
    const res = await call(base, "GET", `${m}/notifications`, { token });
    assert.equal(res.status, 403);
  }
  const outbox = await call(base, "GET", `${m}/notifications`, {
    token: ctx.manager.token,
  });
  assert.equal(outbox.status, 200);
  const outboxText = JSON.stringify(outbox.data);
  assert.ok(!outboxText.includes(order.trackingToken));
  assert.ok(!outboxText.includes('"123456"'));
  assert.ok(outboxText.includes("[redacted]"));

  // Rosters: driver neither, staff drivers only, manager both.
  assert.equal(
    (await call(base, "GET", `${m}/users`, { token: ctx.driver1.token })).status,
    403,
  );
  assert.equal(
    (await call(base, "GET", `${m}/drivers`, { token: ctx.driver1.token })).status,
    403,
  );
  assert.equal(
    (await call(base, "GET", `${m}/users`, { token: ctx.staff.token })).status,
    403,
  );
  assert.equal(
    (await call(base, "GET", `${m}/drivers`, { token: ctx.staff.token })).status,
    200,
  );
  assert.equal(
    (await call(base, "GET", `${m}/users`, { token: ctx.manager.token })).status,
    200,
  );

  // Order secrets: manager sees the token; staff/driver/API key do not.
  const managerDetail = await call(base, "GET", `${m}/orders/${order.id}`, {
    token: ctx.manager.token,
  });
  assert.equal(managerDetail.data.order.trackingToken, order.trackingToken);
  for (const token of [ctx.staff.token, ctx.driver1.token]) {
    const detail = await call(base, "GET", `${m}/orders/${order.id}`, { token });
    assert.equal(detail.status, 200);
    assert.equal(detail.data.order.trackingToken, undefined);
    assert.equal(detail.data.order.confirmationCodeHash, undefined);
    assert.equal(detail.data.order.confirmationCodeAttempts, undefined);
    const list = await call(base, "GET", `${m}/orders`, { token });
    assert.ok(
      list.data.orders.every((o: any) => o.trackingToken === undefined),
    );
  }
  const keyRes = await call(base, "POST", `${m}/api-keys`, {
    token: ctx.manager.token,
    body: { name: "store", scopes: ["orders:read", "orders:write"] },
  });
  const apiKey = keyRes.data.secret;
  const keyList = await call(base, "GET", `${m}/orders`, { token: apiKey });
  assert.equal(keyList.status, 200);
  assert.ok(keyList.data.orders.every((o: any) => o.trackingToken === undefined));
  const keyDetail = await call(base, "GET", `${m}/orders/${order.id}`, {
    token: apiKey,
  });
  assert.equal(keyDetail.data.order.trackingToken, undefined);
  const keyCreated = await call(base, "POST", `${m}/orders`, {
    token: apiKey,
    body: {
      customerName: "API Customer",
      customerPhone: "0511111111",
      pickupAddress: "Warehouse",
      dropoffAddress: "Home",
      items: [{ description: "Box", quantity: 1 }],
    },
  });
  assert.equal(keyCreated.status, 201);
  assert.equal(keyCreated.data.order.trackingToken, undefined);

  // Money lists: staff excluded from handovers/cod-summary/audit.
  assert.equal(
    (await call(base, "GET", `${m}/handovers`, { token: ctx.staff.token })).status,
    403,
  );
  assert.equal(
    (
      await call(base, "GET", `${m}/drivers/${ctx.driver1.driver.id}/cod-summary`, {
        token: ctx.staff.token,
      })
    ).status,
    403,
  );
  assert.equal(
    (await call(base, "GET", `${m}/audit`, { token: ctx.staff.token })).status,
    403,
  );
  assert.equal(
    (await call(base, "GET", `${m}/audit`, { token: ctx.manager.token })).status,
    200,
  );
});

test("Part A integration: cash ledger, handover ack/dispute, debts, local daily report", async (t) => {
  const { base } = await startServer(t);
  const ctx = await setupMerchant(base);
  const m = `/merchants/${ctx.merchantId}`;

  // Full delivery, handover, dispute by own driver only, resolve,
  // reverse part, adjustment ledger.
  const order = await createOrder(base, ctx);
  const path = await driveToInTransit(base, ctx, order);
  const delivered = await call(base, "POST", `${path}/deliver`, {
    token: ctx.driver1.token,
    body: { proof: { type: "confirmation_code", code: "123456" } },
  });
  assert.equal(delivered.status, 200);
  const handover = await call(
    base,
    "POST",
    `${m}/drivers/${ctx.driver1.driver.id}/handovers`,
    { token: ctx.manager.token, body: { amountMinor: 10000 } },
  );
  assert.equal(handover.status, 201);
  const handoverId = handover.data.handover.id;
  const otherAck = await call(
    base,
    "POST",
    `${m}/handovers/${handoverId}/acknowledge`,
    { token: ctx.driver2.token, body: {} },
  );
  assert.equal(otherAck.status, 403);
  const dispute = await call(base, "POST", `${m}/handovers/${handoverId}/dispute`, {
    token: ctx.driver1.token,
    body: { reason: "سلمت ١٠٠٠٠ كاملة" },
  });
  assert.equal(dispute.status, 200);
  assert.equal(dispute.data.handover.ackStatus, "disputed");
  const resolved = await call(
    base,
    "POST",
    `${m}/handovers/${handoverId}/resolve-dispute`,
    { token: ctx.manager.token, body: { resolutionNote: "تمت المراجعة" } },
  );
  assert.equal(resolved.data.handover.ackStatus, "acknowledged");
  const reversed = await call(base, "POST", `${m}/handovers/${handoverId}/reverse`, {
    token: ctx.manager.token,
    body: { amountMinor: 2000, reason: "سُجل مبلغ زائد" },
  });
  assert.equal(reversed.status, 201, JSON.stringify(reversed.data));
  assert.equal(reversed.data.adjustment.kind, "reversal");
  const shortage = await call(
    base,
    "POST",
    `${m}/drivers/${ctx.driver1.driver.id}/cash-adjustments`,
    {
      token: ctx.manager.token,
      body: { kind: "discrepancy_shortage", amountMinor: 500, reason: "نقص" },
    },
  );
  assert.equal(shortage.status, 201);
  assert.equal(shortage.data.adjustment.amountMinor, -500);
  const adjustments = await call(base, "GET", `${m}/cash-adjustments`, {
    token: ctx.driver1.token,
  });
  assert.equal(adjustments.data.adjustments.length, 2);
  const staffAdjustments = await call(base, "GET", `${m}/cash-adjustments`, {
    token: ctx.staff.token,
  });
  assert.equal(staffAdjustments.status, 403);
  // Acknowledge a fresh handover (outstanding is now 1500).
  const handover2 = await call(
    base,
    "POST",
    `${m}/drivers/${ctx.driver1.driver.id}/handovers`,
    { token: ctx.manager.token, body: { amountMinor: 1500 } },
  );
  assert.equal(handover2.status, 201, JSON.stringify(handover2.data));
  const ack = await call(
    base,
    "POST",
    `${m}/handovers/${handover2.data.handover.id}/acknowledge`,
    { token: ctx.driver1.token, body: {} },
  );
  assert.equal(ack.data.handover.ackStatus, "acknowledged");

  // Customer debt: partial delivery, later collection, write-off.
  const partial = await createOrder(base, ctx);
  const partialPath = await driveToInTransit(base, ctx, partial);
  const partialDelivered = await call(base, "POST", `${partialPath}/deliver`, {
    token: ctx.driver1.token,
    body: {
      proof: { type: "confirmation_code", code: "123456" },
      collectedMinor: 4000,
      allowPartial: true,
    },
  });
  assert.equal(partialDelivered.status, 200);
  const debts = await call(base, "GET", `${m}/customer-debts`, {
    token: ctx.manager.token,
  });
  assert.equal(debts.data.debts.length, 1);
  assert.equal(debts.data.debts[0].outstandingMinor, 6000);
  const collected = await call(
    base,
    "POST",
    `${m}/orders/${partial.id}/debt-collections`,
    {
      token: ctx.manager.token,
      body: { amountMinor: 3000, collectedBy: "driver" },
    },
  );
  assert.equal(collected.status, 201, JSON.stringify(collected.data));
  const writtenOff = await call(
    base,
    "POST",
    `${m}/orders/${partial.id}/debt-write-off`,
    {
      token: ctx.manager.token,
      body: { amountMinor: 1000, reason: "عميل متعثر" },
    },
  );
  assert.equal(writtenOff.status, 201);
  const debt = await call(base, "GET", `${m}/orders/${partial.id}/customer-debt`, {
    token: ctx.manager.token,
  });
  assert.equal(debt.data.debt.outstandingMinor, 2000);

  // Daily report default date = merchant-local today.
  const settings = await call(base, "POST", `${m}/settings`, {
    token: ctx.manager.token,
    body: { timezone: "Pacific/Kiritimati" },
  });
  assert.equal(settings.status, 200, JSON.stringify(settings.data));
  const badTimezone = await call(base, "POST", `${m}/settings`, {
    token: ctx.manager.token,
    body: { timezone: "Not/AZone" },
  });
  assert.equal(badTimezone.status, 400);
  const expectedToday = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Pacific/Kiritimati",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(new Date());
  const report = await call(base, "GET", `${m}/reports/daily`, {
    token: ctx.manager.token,
  });
  assert.equal(report.status, 200);
  assert.equal(report.data.report.timezone, "Pacific/Kiritimati");
  assert.equal(report.data.report.date, expectedToday);
});
