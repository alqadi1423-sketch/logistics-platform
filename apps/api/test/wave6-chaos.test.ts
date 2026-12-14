import assert from "node:assert/strict";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { gunzipSync } from "node:zlib";
import { AuthStore } from "../src/auth.ts";
import {
  backupDatabase,
  createBackupBundle,
  restoreBackupBundle,
  verifyBackupBundle,
} from "../src/backup.ts";
import { acceptsGzip, createApp, GZIP_MIN_BYTES } from "../src/server.ts";
import { SqliteRepository } from "../../../packages/domain/src/sqlite-repository.ts";
// @ts-ignore plain .mjs script, no types
import { pruneBackups } from "../../../scripts/backup.mjs";

/**
 * Wave 6 part C (API side): gzip response compression, backup
 * interruption / disk-full chaos, clock-skew expiry behaviour.
 * Domain side (indexes, poison outbox, webhook storm, SQLite
 * quota) is in packages/domain/test/wave6-perf-chaos.test.ts.
 */

function raw(
  base: string,
  path: string,
  headers: Record<string, string> = {},
  method = "GET",
): Promise<{ status: number; headers: any; body: Buffer }> {
  const url = new URL(base + path);
  return new Promise((resolve, reject) => {
    const req = request(
      {
        hostname: url.hostname, port: url.port, path: url.pathname,
        method, headers,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c) => chunks.push(c));
        res.on("end", () =>
          resolve({ status: res.statusCode!, headers: res.headers, body: Buffer.concat(chunks) }),
        );
      },
    );
    req.on("error", reject);
    req.end();
  });
}

async function start(t: any, options: any = {}) {
  const app = createApp({
    rateLimits: { login: { limit: 1000, windowMs: 60000 } },
    ...options,
  });
  await new Promise<void>((r) => app.server.listen(0, r));
  t.after(() => app.close());
  return { app, base: `http://127.0.0.1:${app.server.address().port}` };
}

async function call(base: string, method: string, path: string, token?: string, body?: unknown) {
  const res = await fetch(base + path, {
    method,
    headers: {
      "content-type": "application/json",
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: res.status, data: await res.json().catch(() => ({})) };
}

test("gzip: Accept-Encoding parsing honours q=0 refusal and wildcard", () => {
  assert.equal(acceptsGzip("gzip"), true);
  assert.equal(acceptsGzip("br, gzip"), true);
  assert.equal(acceptsGzip("gzip;q=0"), false);
  assert.equal(acceptsGzip("gzip;q=0, *;q=1"), false);
  assert.equal(acceptsGzip("*;q=0.5"), true);
  assert.equal(acceptsGzip("br"), false);
  assert.equal(acceptsGzip("identity"), false);
  assert.equal(acceptsGzip(undefined), false);
  assert.equal(acceptsGzip(""), false);
});

test("gzip: large text compressed with correct headers; plain/q=0/small untouched", async (t) => {
  const { base } = await start(t);

  const plain = await raw(base, "/style.css");
  assert.equal(plain.status, 200);
  assert.equal(plain.headers["content-encoding"], undefined);
  assert.equal(plain.headers["vary"], "Accept-Encoding");
  assert.ok(plain.body.length >= GZIP_MIN_BYTES);
  const plainEtag = plain.headers.etag;
  assert.ok(plainEtag && !plainEtag.includes("-gzip"));

  const gz = await raw(base, "/style.css", { "accept-encoding": "gzip" });
  assert.equal(gz.headers["content-encoding"], "gzip");
  assert.equal(gz.headers["vary"], "Accept-Encoding");
  assert.equal(Number(gz.headers["content-length"]), gz.body.length);
  assert.ok(gz.body.length < plain.body.length, "actually smaller on the wire");
  assert.deepEqual(gunzipSync(gz.body), plain.body);
  assert.ok(String(gz.headers.etag).includes("-gzip"), "variant has its own ETag");

  // Revalidation: matching variant -> 304; the OTHER variant's ETag
  // must not produce a 304 for this representation.
  const reval = await raw(base, "/style.css", {
    "accept-encoding": "gzip", "if-none-match": gz.headers.etag,
  });
  assert.equal(reval.status, 304);
  const cross = await raw(base, "/style.css", {
    "accept-encoding": "gzip", "if-none-match": plainEtag,
  });
  assert.equal(cross.status, 200);

  const refused = await raw(base, "/style.css", { "accept-encoding": "gzip;q=0" });
  assert.equal(refused.headers["content-encoding"], undefined);
  assert.deepEqual(refused.body, plain.body);

  // Small JSON stays plain even when gzip is accepted.
  const health = await raw(base, "/health", { "accept-encoding": "gzip" });
  assert.equal(health.headers["content-encoding"], undefined);
  assert.ok(health.body.length < GZIP_MIN_BYTES);

  // HEAD: same headers as GET (incl. gzipped length), no body.
  const head = await raw(base, "/", { "accept-encoding": "gzip" }, "HEAD");
  const get = await raw(base, "/", { "accept-encoding": "gzip" });
  assert.equal(head.headers["content-encoding"], "gzip");
  assert.equal(head.headers["content-length"], get.headers["content-length"]);
  assert.equal(head.body.length, 0);
  assert.deepEqual(gunzipSync(get.body).subarray(0, 15).toString(), "<!DOCTYPE html>");
});

test("gzip: large JSON list compressed; proof photo (binary) never compressed", async (t) => {
  const { app, base } = await start(t);
  const boot = await call(base, "POST", "/bootstrap", undefined,
    { name: "Admin", email: "admin@x.com", password: "AdminPass123!" });
  const admin = boot.data.token;
  const m = await call(base, "POST", "/merchants", admin, { name: "Store" });
  const merchantId = m.data.merchant.id;
  await call(base, "POST", `/merchants/${merchantId}/users`, admin,
    { name: "Mgr", email: "mgr@x.com", role: "merchant_manager", password: "ManagerPass123!" });
  const manager = (await call(base, "POST", "/login", undefined,
    { email: "mgr@x.com", password: "ManagerPass123!" })).data.token;

  let orderId = "";
  for (let i = 0; i < 30; i++) {
    const created = await call(base, "POST", `/merchants/${merchantId}/orders`, manager, {
      customerName: `Customer number ${i} with a reasonably long name`,
      customerPhone: "0555555555", pickupAddress: "Warehouse district",
      dropoffAddress: "Al Yasmin district, Riyadh",
      items: [{ description: "Box of goods", quantity: 1 }], codAmountMinor: 10000,
    });
    assert.equal(created.status, 201, JSON.stringify(created.data));
    orderId = created.data.order.id;
  }
  const list = await raw(base, `/merchants/${merchantId}/orders`, {
    "accept-encoding": "gzip", authorization: `Bearer ${manager}`,
  });
  assert.equal(list.headers["content-encoding"], "gzip");
  const decoded = JSON.parse(gunzipSync(list.body).toString("utf8"));
  assert.equal(decoded.orders.length, 30);

  // A large binary proof photo: served byte-identical, no gzip,
  // even though it is well above the size threshold.
  const hash = "a".repeat(64);
  const photoBytes = Buffer.alloc(8192, 0x7f);
  writeFileSync(join(app.proofsDir, `${hash}.jpg`), photoBytes);
  await app.repo.insertProofOfDelivery({
    id: "proof-1", merchantId, orderId, driverId: "d1", type: "photo",
    photoRef: `proofs/${hash}.jpg`, confirmationCodeVerified: false,
    at: new Date().toISOString(),
  });
  const photo = await raw(
    base,
    `/merchants/${merchantId}/orders/${orderId}/proof-photo`,
    { "accept-encoding": "gzip", authorization: `Bearer ${manager}` },
  );
  assert.equal(photo.status, 200);
  assert.equal(photo.headers["content-type"], "image/jpeg");
  assert.equal(photo.headers["content-encoding"], undefined);
  assert.deepEqual(photo.body, photoBytes);
});

// ---- backup chaos ----------------------------------------------------

async function seedSourceDb(dir: string): Promise<string> {
  const dbPath = join(dir, "source.db");
  const repo = new SqliteRepository(dbPath);
  await repo.insertMerchant({ id: "m1", name: "Store", createdAt: "2026-12-14T00:00:00.000Z" } as any);
  repo.close();
  return dbPath;
}

test("chaos: interrupted/disk-full bundle leaves no partial bundle; retry succeeds; retention keeps valid", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "wave6-backup-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const sourceDbPath = await seedSourceDb(dir);
  const proofsDir = join(dir, "proofs");
  mkdirSync(proofsDir, { recursive: true });
  writeFileSync(join(proofsDir, "photo.jpg"), Buffer.alloc(4096, 1));
  const destinationDir = join(dir, "backups");
  const now = new Date("2026-12-14T10:00:00.000Z");

  // One valid bundle first.
  const good = createBackupBundle({
    sourceDbPath, proofsDir, destinationDir,
    now: new Date("2026-12-13T10:00:00.000Z"),
  });
  verifyBackupBundle(good.bundleDir);

  // Disk-full during proof copy: partial bytes written, then ENOSPC.
  const enospc = Object.assign(new Error("no space left on device"), { code: "ENOSPC" });
  assert.throws(
    () =>
      createBackupBundle({
        sourceDbPath, proofsDir, destinationDir, now,
        fsImpl: {
          copyFileSync: ((src: string, dest: string) => {
            writeFileSync(dest, Buffer.alloc(100, 2)); // torn copy
            throw enospc;
          }) as any,
          writeFileSync: writeFileSync as any,
        },
      }),
    /no space left/,
  );
  // No final bundle, no staging leftovers: only the valid bundle.
  assert.deepEqual(readdirSync(destinationDir), [
    "logistics-bundle-2026-12-13T10-00-00-000Z",
  ]);
  // Retention (keep=1) must not prune the valid bundle in favour
  // of a partial one — the original bug this fixes.
  assert.deepEqual(pruneBackups(destinationDir, 1), []);
  verifyBackupBundle(good.bundleDir);

  // Retry at the same timestamp succeeds (no collision with debris).
  const retry = createBackupBundle({ sourceDbPath, proofsDir, destinationDir, now });
  verifyBackupBundle(retry.bundleDir);

  // Disk-full while writing the manifest: same guarantees.
  assert.throws(
    () =>
      createBackupBundle({
        sourceDbPath, proofsDir, destinationDir,
        now: new Date("2026-12-15T10:00:00.000Z"),
        fsImpl: {
          copyFileSync: copyFileSync as any,
          writeFileSync: (() => { throw enospc; }) as any,
        },
      }),
    /no space left/,
  );
  assert.ok(!readdirSync(destinationDir).some((n) => n.includes("2026-12-15")));
  assert.ok(!readdirSync(destinationDir).some((n) => n.includes("partial")));
});

test("chaos: truncated/manifest-less bundle is rejected and restores nothing", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "wave6-corrupt-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const sourceDbPath = await seedSourceDb(dir);
  const { bundleDir } = createBackupBundle({
    sourceDbPath, destinationDir: join(dir, "backups"),
    now: new Date("2026-12-14T10:00:00.000Z"),
  });

  // Kill mid-copy simulation: database.db truncated after manifest.
  const dbFile = join(bundleDir, "database.db");
  const original = readFileSync(dbFile);
  writeFileSync(dbFile, original.subarray(0, Math.floor(original.length / 2)));
  assert.throws(() => verifyBackupBundle(bundleDir), /verification failed/);
  const target = join(dir, "restore-target");
  assert.throws(
    () => restoreBackupBundle({ bundleDir, targetDir: target }),
    /verification failed/,
  );
  assert.equal(existsSync(join(target, "database.db")), false);

  // Kill before manifest: bundle-shaped dir with no manifest.
  const noManifest = join(dir, "logistics-bundle-manifestless");
  mkdirSync(noManifest, { recursive: true });
  writeFileSync(join(noManifest, "database.db"), original);
  assert.throws(() => verifyBackupBundle(noManifest));
  assert.throws(() =>
    restoreBackupBundle({ bundleDir: noManifest, targetDir: join(dir, "t2") }),
  );
  assert.equal(existsSync(join(dir, "t2", "database.db")), false);
});

test("chaos: disk-full during restore leaves no half-written database; retry works", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "wave6-restore-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const sourceDbPath = await seedSourceDb(dir);
  const proofsDir = join(dir, "proofs");
  mkdirSync(proofsDir, { recursive: true });
  writeFileSync(join(proofsDir, "photo.jpg"), Buffer.alloc(2048, 3));
  const { bundleDir } = createBackupBundle({
    sourceDbPath, proofsDir, destinationDir: join(dir, "backups"),
    now: new Date("2026-12-14T10:00:00.000Z"),
  });

  const target = join(dir, "target");
  let writes = 0;
  const enospc = Object.assign(new Error("no space left on device"), { code: "ENOSPC" });
  assert.throws(
    () =>
      restoreBackupBundle({
        bundleDir, targetDir: target,
        fsImpl: {
          // database.db is restored last; fail on that write.
          writeFileSync: ((path: string, data: any) => {
            writes += 1;
            if (writes >= 2) throw enospc;
            return writeFileSync(path, data);
          }) as any,
        },
      }),
    /no space left/,
  );
  assert.equal(existsSync(join(target, "database.db")), false,
    "no bootable-looking partial database");
  assert.ok(!readdirSync(target).some((n) => n.includes("partial")));

  const restored = restoreBackupBundle({ bundleDir, targetDir: target });
  assert.equal(restored.filesRestored, 2);
  const repo = new SqliteRepository(restored.databasePath);
  assert.equal((await repo.getMerchant("m1"))?.name, "Store");
  repo.close();
});

test("chaos: single-file backup is atomic and never clobbers an existing backup", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "wave6-single-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const sourceDbPath = await seedSourceDb(dir);
  const dest = join(dir, "logistics-2026-12-14.db");
  backupDatabase(sourceDbPath, dest);
  const before = readFileSync(dest);
  assert.ok(before.length > 0);
  assert.throws(() => backupDatabase(sourceDbPath, dest), /already exists/);
  assert.deepEqual(readFileSync(dest), before);
  assert.ok(!readdirSync(dir).some((n) => n.includes("partial")));
});

// ---- clock skew ------------------------------------------------------

test("chaos: clock skew — forward jump expires fail-closed; backward jump extends by skew only", () => {
  let now = Date.parse("2026-12-14T08:00:00.000Z");
  const auth = new AuthStore(undefined, {
    now: () => now, sessionTtlMs: 60_000, accessKeyTtlMs: 120_000,
  });
  const session = auth.createSession("u1");
  const accessKey = auth.issueAccessKey("u1");
  const reset = auth.createOneTimeToken("u1", "password_reset", 60_000);
  assert.equal(auth.authenticate(session), "u1");
  assert.equal(auth.verifyAccessKey(accessKey), "u1");

  // Host clock jumps forward past every TTL: everything expires,
  // nothing is accepted "because it was valid when issued".
  now += 10 * 60_000;
  assert.equal(auth.authenticate(session), null);
  assert.equal(auth.verifyAccessKey(accessKey), null);
  assert.equal(auth.consumeOneTimeToken(reset, "password_reset"), null);
  // Expired rows are dropped on sight, so winding the clock back
  // does not resurrect them.
  now -= 10 * 60_000;
  assert.equal(auth.authenticate(session), null);
  assert.equal(auth.verifyAccessKey(accessKey), null);

  // Backward jump before expiry: lifetime extends by exactly the
  // skew (bounded, documented) and then still expires.
  const session2 = auth.createSession("u2"); // expires now+60s
  now -= 5 * 60_000; // clock set back 5 minutes
  now += 60_000 + 4 * 60_000; // 5 real minutes pass
  assert.equal(auth.authenticate(session2), "u2", "skew-extended, not yet expired");
  now += 61_000; // past expiry even with the skew
  assert.equal(auth.authenticate(session2), null);
  auth.close();
});
