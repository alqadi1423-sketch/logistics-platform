import assert from "node:assert/strict";
import { createHmac, randomBytes } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";

import { loadConfig, ConfigError } from "../src/config.ts";
import {
  decryptSecret,
  encryptSecret,
  isEncryptedSecret,
  parseEncryptionKey,
} from "../src/crypto-box.ts";
import {
  buildEmailMessage,
  createEmailSender,
  SmtpEmailSender,
  type SmtpConnection,
} from "../src/email.ts";
import { createMetricsRegistry, normalizeRoute } from "../src/metrics.ts";
import {
  createNotificationProvider,
  HttpNotificationProvider,
} from "../src/notifications.ts";
import {
  createBackupBundle,
  restoreBackupBundle,
  verifyBackupBundle,
} from "../src/backup.ts";
import {
  DEFAULT_RATE_LIMITS,
  InMemoryRateLimitStore,
  RateLimiter,
  rateLimitKey,
  rateLimitRulesFromConfig,
} from "../src/rate-limit.ts";
import {
  createPinnedLookup,
  createWebhookSender,
  encryptWebhookSecret,
  generateWebhookSecret,
  isPrivateIp,
  resolveWebhookSecret,
  rotateWebhookSecret,
  signWebhookBody,
} from "../src/webhooks.ts";
// @ts-ignore plain .mjs scripts, no type declarations
import { pruneBackups, runBackup } from "../../../scripts/backup.mjs";
// @ts-ignore plain .mjs scripts, no type declarations
import { restore } from "../../../scripts/restore.mjs";
// @ts-ignore plain .mjs scripts, no type declarations
import {
  evaluateLoadStats,
  runPilotReadiness,
} from "../../../scripts/pilot-readiness.mjs";

const root = join(dirname(fileURLToPath(import.meta.url)), "../../..");
const KEY = randomBytes(32).toString("base64");

function tmp(t: any): string {
  const dir = mkdtempSync(join(tmpdir(), "wave2-infra-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function seedDb(path: string): void {
  const db = new DatabaseSync(path);
  db.exec("CREATE TABLE t (id INTEGER PRIMARY KEY, v TEXT)");
  db.prepare("INSERT INTO t (v) VALUES (?)").run("hello");
  db.close();
}

// ---------- config (G-16/G-17/G-18/G-19/G-25/G-26) ----------

test("config: http provider + smtp + keys validated, secrets not echoed", () => {
  const cfg = loadConfig({
    NOTIFICATION_PROVIDER: "http",
    NOTIFICATION_HTTP_URL: "https://hooks.example.com/notify",
    NOTIFICATION_HTTP_TOKEN: "tok-secret",
    SMTP_HOST: "smtp.example.com",
    SMTP_USER: "u@example.com",
    SMTP_PASS: "p-secret",
    SMTP_FROM: "no-reply@example.com",
    BACKUP_ENCRYPTION_KEY: KEY,
    WEBHOOK_SECRET_ENCRYPTION_KEY: KEY,
    METRICS_TOKEN: "m-secret",
    RATE_LIMIT_PER_MERCHANT_PER_MINUTE: "42",
  });
  assert.equal(cfg.notificationProvider, "http");
  assert.equal(cfg.smtp?.port, 587);
  assert.equal(cfg.smtp?.starttls, true);
  assert.equal(cfg.rateLimitPerMerchantPerMinute, 42);

  assert.throws(
    () => loadConfig({ NOTIFICATION_PROVIDER: "http" }),
    /NOTIFICATION_HTTP_URL is required/,
  );
  assert.throws(
    () =>
      loadConfig({
        NODE_ENV: "production",
        NOTIFICATION_PROVIDER: "http",
        NOTIFICATION_HTTP_URL: "http://hooks.example.com/x",
        NOTIFICATION_ALLOW_HTTP: "1",
      }),
    ConfigError,
  );
  // Bad key: error must not contain the supplied value.
  try {
    loadConfig({ BACKUP_ENCRYPTION_KEY: "c2hvcnQ=" });
    assert.fail("should throw");
  } catch (error) {
    assert.ok(!String(error).includes("c2hvcnQ="));
    assert.match(String(error), /BACKUP_ENCRYPTION_KEY must be a 32-byte/);
  }
  assert.throws(
    () => loadConfig({ SMTP_HOST: "smtp.example.com" }),
    /SMTP_FROM/,
  );
  assert.throws(
    () =>
      loadConfig({
        SMTP_HOST: "smtp.example.com",
        SMTP_FROM: "a@example.com",
        SMTP_USER: "u",
      }),
    /SMTP_USER and SMTP_PASS must be set together/,
  );
});

test("config: DATABASE_URL postgres refused with honest explanation", () => {
  assert.throws(
    () => loadConfig({ DATABASE_URL: "postgres://x/y" }),
    /001_schema\.sql.*no PostgreSQL driver/s,
  );
});

// ---------- crypto-box / webhook secrets (G-26) ----------

test("crypto-box: round-trip, AAD binding, tamper and wrong key fail", () => {
  const stored = encryptSecret("whsec_abc", KEY, "endpoint-1");
  assert.ok(isEncryptedSecret(stored));
  assert.ok(!stored.includes("whsec_abc"));
  assert.equal(decryptSecret(stored, KEY, "endpoint-1"), "whsec_abc");
  assert.throws(() => decryptSecret(stored, KEY, "endpoint-2"));
  assert.throws(() =>
    decryptSecret(stored, randomBytes(32).toString("base64"), "endpoint-1"),
  );
  assert.throws(() => parseEncryptionKey("aGk="), /32 bytes/);
});

test("webhook secret helpers: generate/encrypt/resolve/rotate", () => {
  const secret = generateWebhookSecret();
  assert.match(secret, /^whsec_/);
  const stored = encryptWebhookSecret(secret, KEY, "ep1");
  assert.equal(resolveWebhookSecret(stored, KEY, "ep1"), secret);
  // Legacy plaintext passes through; encrypted without key fails.
  assert.equal(resolveWebhookSecret(secret, null), secret);
  assert.throws(() => resolveWebhookSecret(stored, null, "ep1"), /not configured/);
  const rotated = rotateWebhookSecret(KEY, "ep1");
  assert.notEqual(rotated.secret, secret);
  assert.equal(resolveWebhookSecret(rotated.storedSecret, KEY, "ep1"), rotated.secret);
  // No key: stored is plaintext (documented legacy behavior).
  assert.equal(rotateWebhookSecret(null).storedSecret.startsWith("whsec_"), true);
});

test("webhook sender signs with decrypted secret", async () => {
  const secret = generateWebhookSecret();
  let seen: any = null;
  const sender = createWebhookSender({
    secretEncryptionKey: KEY,
    resolver: async () => ["93.184.216.34"],
    fetchImpl: (async (url: any, init: any) => {
      seen = { url: String(url), init };
      return new Response("ok", { status: 200 });
    }) as any,
    now: () => 1_700_000_000_000,
  });
  const status = await sender(
    { id: "d1", event: "order.delivered", payload: { id: "d1" } } as any,
    {
      id: "ep1",
      url: "https://hooks.example.com/x",
      secret: encryptWebhookSecret(secret, KEY, "ep1"),
    } as any,
  );
  assert.equal(status, 200);
  const expected = signWebhookBody(secret, 1_700_000_000, JSON.stringify({ id: "d1" }));
  assert.equal(seen.init.headers["x-webhook-signature"], expected);
  // Cross-check HMAC independently.
  const manual =
    "sha256=" +
    createHmac("sha256", secret)
      .update(`1700000000.${JSON.stringify({ id: "d1" })}`)
      .digest("hex");
  assert.equal(expected, manual);
});

test("DNS pinning lookup only returns validated addresses", async () => {
  const lookup = createPinnedLookup(["93.184.216.34", "2606:2800:220:1:248:1893:25c8:1946"]);
  const all = await new Promise<any>((resolve, reject) =>
    lookup("anything.example", { all: true }, (e: any, a: any) =>
      e ? reject(e) : resolve(a),
    ),
  );
  assert.deepEqual(
    all.map((r: any) => r.address),
    ["93.184.216.34", "2606:2800:220:1:248:1893:25c8:1946"],
  );
  const v4 = await new Promise<any>((resolve, reject) =>
    lookup("rebind.example", { family: 4 }, (e: any, a: any, f: any) =>
      e ? reject(e) : resolve({ a, f }),
    ),
  );
  assert.deepEqual(v4, { a: "93.184.216.34", f: 4 });
  assert.equal(isPrivateIp("169.254.169.254"), true);
  assert.equal(isPrivateIp("93.184.216.34"), false);
});

// ---------- notifications http + email (G-17) ----------

test("http notification provider: payload, bearer, non-2xx throws", async () => {
  let seen: any = null;
  const provider = new HttpNotificationProvider({
    endpoint: "https://hooks.example.com/notify",
    bearerToken: "tok",
    fetchImpl: (async (url: any, init: any) => {
      seen = { url: String(url), init };
      return new Response("{}", { status: 202 });
    }) as any,
  });
  await provider.send({
    notificationId: "n1",
    merchantId: "m1",
    orderId: "o1",
    recipientType: "customer",
    recipientPhone: "0500000000",
    templateKey: "order_new",
    text: "hello",
  });
  assert.equal(seen.init.headers.authorization, "Bearer tok");
  assert.equal(seen.init.headers["idempotency-key"], "n1");
  assert.equal(JSON.parse(seen.init.body).text, "hello");

  const failing = new HttpNotificationProvider({
    endpoint: "https://hooks.example.com/notify",
    fetchImpl: (async () => new Response("no", { status: 500 })) as any,
  });
  await assert.rejects(
    failing.send({
      notificationId: "n2", merchantId: "m", orderId: "o",
      recipientType: "merchant", recipientPhone: null,
      templateKey: "k", text: "t",
    }),
    /HTTP 500/,
  );
  assert.throws(
    () => new HttpNotificationProvider({ endpoint: "http://x.example.com" }),
    /https/,
  );
  assert.equal(createNotificationProvider({ notificationProvider: "none" }), null);
  assert.equal(
    createNotificationProvider({ notificationProvider: "log", logger: () => {} })?.name,
    "log",
  );
});

test("smtp sender: AUTH LOGIN + DATA against a fake server", async (t) => {
  const received: string[] = [];
  const server = createServer((socket) => {
    socket.setEncoding("utf8");
    socket.write("220 fake ESMTP\r\n");
    let inData = false;
    socket.on("data", (chunk: string) => {
      for (const line of chunk.split("\r\n")) {
        if (line === "") continue;
        received.push(line);
        if (inData) {
          if (line === ".") {
            inData = false;
            socket.write("250 queued\r\n");
          }
          continue;
        }
        if (line.startsWith("EHLO")) socket.write("250-fake\r\n250 AUTH LOGIN\r\n");
        else if (line === "AUTH LOGIN") socket.write("334 VXNlcm5hbWU6\r\n");
        else if (line === Buffer.from("u@example.com").toString("base64"))
          socket.write("334 UGFzc3dvcmQ6\r\n");
        else if (line === Buffer.from("p-secret").toString("base64"))
          socket.write("235 ok\r\n");
        else if (line.startsWith("MAIL FROM")) socket.write("250 ok\r\n");
        else if (line.startsWith("RCPT TO")) socket.write("250 ok\r\n");
        else if (line === "DATA") {
          inData = true;
          socket.write("354 go\r\n");
        } else if (line === "QUIT") socket.write("221 bye\r\n");
      }
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  t.after(() => server.close());
  const port = (server.address() as any).port;
  const sender = new SmtpEmailSender({
    host: "127.0.0.1",
    port,
    secure: false,
    starttls: false,
    user: "u@example.com",
    pass: "p-secret",
    from: "no-reply@example.com",
  });
  await sender.send({
    to: "customer@example.com",
    subject: "رمز التأكيد",
    text: "code 123456",
  });
  const wire = received.join("\n");
  assert.match(wire, /MAIL FROM:<no-reply@example\.com>/);
  assert.match(wire, /RCPT TO:<customer@example\.com>/);
  // Body is base64; subject is RFC2047 encoded-word.
  assert.ok(wire.includes(Buffer.from("code 123456").toString("base64")));
  assert.match(wire, /Subject: =\?UTF-8\?B\?/);
});

test("smtp STARTTLS upgrade path via injected connection", async () => {
  const sent: string[] = [];
  let upgraded = false;
  const replies = [
    { code: 220, text: "220 hi" },
    { code: 250, text: "250-STARTTLS\n250 AUTH LOGIN" },
    { code: 220, text: "220 go" },
    { code: 250, text: "250 AUTH LOGIN" },
    { code: 250, text: "250 ok" },
    { code: 250, text: "250 ok" },
    { code: 354, text: "354 go" },
    { code: 250, text: "250 queued" },
    { code: 221, text: "221 bye" },
  ];
  const conn: SmtpConnection = {
    write: (d) => sent.push(d),
    readReply: async () => replies.shift()!,
    upgradeTls: async () => {
      upgraded = true;
    },
    close: () => {},
  };
  const sender = new SmtpEmailSender(
    {
      host: "smtp.example.com", port: 587, secure: false, starttls: true,
      user: null, pass: null, from: "a@example.com",
    },
    async () => conn,
  );
  await sender.send({ to: "b@example.com", subject: "s", text: "t" });
  assert.equal(upgraded, true);
  assert.ok(sent.some((l) => l.startsWith("STARTTLS")));
  // buildEmailMessage rejects header injection.
  assert.throws(() =>
    buildEmailMessage(
      { to: "b@example.com\r\nBcc: x@y.z", subject: "s", text: "t" },
      "a@example.com",
    ),
  );
  assert.equal(createEmailSender(null, "production"), null);
  assert.equal(createEmailSender(null, "development")?.name, "log");
});

// ---------- metrics (G-18) ----------

test("metrics registry renders prometheus text with histogram + gauges", () => {
  const m = createMetricsRegistry();
  m.observeHttp({ method: "GET", route: "/merchants/abc123/orders", status: 200, durationMs: 42 });
  m.observeHttp({ method: "POST", route: "/login", status: 500, durationMs: 900 });
  m.setOutboxGauges("notifications", 7, 120);
  m.setBackupLastSuccess(1_700_000_000);
  m.incError("webhook_worker");
  const text = m.render();
  assert.match(text, /http_requests_total\{method="GET",route="\/merchants\/:id\/orders",status="200"\} 1/);
  assert.match(text, /http_errors_total\{[^}]*kind="5xx"[^}]*\} 1/);
  assert.match(text, /http_request_duration_seconds_bucket\{[^}]*le="\+Inf"[^}]*\} 1/);
  assert.match(text, /outbox_pending\{queue="notifications"\} 7/);
  assert.match(text, /backup_last_success_timestamp_seconds 1700000000/);
  assert.match(text, /process_uptime_seconds/);
  assert.equal(normalizeRoute("/track/AbCdEfGh12345678"), "/track/:id");
  assert.equal(normalizeRoute("/health"), "/health");
});

// ---------- rate limit (G-25) ----------

test("rate limiter: multi-dimension keys, checkMany, shared store", () => {
  const limiter = new RateLimiter(
    rateLimitRulesFromConfig({ rateLimitPerMerchantPerMinute: 2, rateLimitPerUserPerMinute: 100 }),
  );
  const now = 1_000_000;
  assert.equal(limiter.checkKey("merchant", rateLimitKey.merchant("m1"), now).allowed, true);
  assert.equal(limiter.checkKey("merchant", rateLimitKey.merchant("m1"), now).allowed, true);
  const blocked = limiter.checkKey("merchant", rateLimitKey.merchant("m1"), now);
  assert.equal(blocked.allowed, false);
  assert.ok(blocked.retryAfterSeconds > 0);
  // Other merchant unaffected; legacy IP check still works.
  assert.equal(limiter.checkKey("merchant", rateLimitKey.merchant("m2"), now).allowed, true);
  assert.equal(limiter.check("login", "1.2.3.4", now).allowed, true);
  // checkMany blocks when any dimension blocks.
  const many = limiter.checkMany(
    [
      { bucket: "user", key: rateLimitKey.user("u1") },
      { bucket: "merchant", key: rateLimitKey.merchant("m1") },
    ],
    now,
  );
  assert.equal(many.allowed, false);
  // Store is swappable.
  const store = new InMemoryRateLimitStore(3);
  const l2 = new RateLimiter(DEFAULT_RATE_LIMITS, store);
  l2.check("track", "9.9.9.9", now);
  assert.equal(store.size, 1);
  assert.ok(DEFAULT_RATE_LIMITS.merchant.limit > 0);
});

// ---------- backup bundle (G-19) ----------

test("backup bundle: encrypted round-trip with proofs + offsite hook", (t) => {
  const dir = tmp(t);
  const dbPath = join(dir, "app.db");
  seedDb(dbPath);
  const proofs = join(dir, "proofs");
  mkdirSync(join(proofs, "m1"), { recursive: true });
  writeFileSync(join(proofs, "m1", "photo.jpg"), Buffer.from([0xff, 0xd8, 1, 2, 3]));

  let offsiteArgs: string[] = [];
  const { bundleDir, manifest, offsiteRan } = createBackupBundle({
    sourceDbPath: dbPath,
    proofsDir: proofs,
    destinationDir: join(dir, "backups"),
    encryptionKey: KEY,
    offsiteCommand: "/usr/local/bin/offsite.sh --fast",
    execFileImpl: ((exe: string, args: string[]) => {
      offsiteArgs = [exe, ...args];
      return Buffer.alloc(0);
    }) as any,
  });
  assert.equal(manifest.encrypted, true);
  assert.equal(manifest.files.length, 2);
  assert.equal(offsiteRan, true);
  assert.equal(offsiteArgs[0], "/usr/local/bin/offsite.sh");
  assert.equal(offsiteArgs[offsiteArgs.length - 1], bundleDir);
  // No plaintext payload on disk.
  assert.equal(existsSync(join(bundleDir, "database.db")), false);
  assert.equal(existsSync(join(bundleDir, "database.db.enc")), true);

  assert.equal(verifyBackupBundle(bundleDir, KEY).files.length, 2);
  assert.throws(() => verifyBackupBundle(bundleDir, null), /encrypted/);
  assert.throws(
    () => verifyBackupBundle(bundleDir, randomBytes(32).toString("base64")),
    /decryption failed/,
  );

  const target = join(dir, "restored");
  const result = restoreBackupBundle({ bundleDir, targetDir: target, encryptionKey: KEY });
  assert.equal(result.filesRestored, 2);
  const db = new DatabaseSync(result.databasePath, { readOnly: true });
  assert.equal((db.prepare("SELECT v FROM t").get() as any).v, "hello");
  db.close();
  assert.deepEqual(
    [...readFileSync(join(target, "proofs", "m1", "photo.jpg"))],
    [0xff, 0xd8, 1, 2, 3],
  );
  // Refuses overwrite without force.
  assert.throws(
    () => restoreBackupBundle({ bundleDir, targetDir: target, encryptionKey: KEY }),
    /Refusing to overwrite/,
  );
});

test("backup bundle: tamper detected, restore writes nothing", (t) => {
  const dir = tmp(t);
  const dbPath = join(dir, "app.db");
  seedDb(dbPath);
  const { bundleDir } = createBackupBundle({
    sourceDbPath: dbPath,
    destinationDir: join(dir, "backups"),
  });
  writeFileSync(join(bundleDir, "database.db"), "tampered");
  assert.throws(() => verifyBackupBundle(bundleDir), /verification failed/);
  const target = join(dir, "restored");
  assert.throws(() => restore({ bundleDir, targetDir: target }));
  assert.equal(existsSync(join(target, "database.db")), false);
});

test("scripts: runBackup bundle mode + prune + legacy restore", (t) => {
  const dir = tmp(t);
  const dbPath = join(dir, "app.db");
  seedDb(dbPath);
  const backupDir = join(dir, "backups");
  for (let i = 0; i < 3; i++) {
    runBackup({
      source: dbPath,
      dir: backupDir,
      keep: 2,
      bundle: true,
      now: new Date(Date.UTC(2026, 0, 1, 0, 0, i)),
    });
  }
  assert.deepEqual(pruneBackups(join(dir, "missing"), 2), []);
  const bundles = readdirSync(backupDir).filter((n) =>
    n.startsWith("logistics-bundle-"),
  );
  assert.equal(bundles.length, 2);
  const legacy = runBackup({ source: dbPath, dir: backupDir, keep: 5 });
  const target = join(dir, "legacy-restore");
  const out = restore({ bundleDir: legacy.destination, targetDir: target });
  assert.equal(out.verified, false);
  assert.ok(existsSync(join(target, "database.db")));
});


// ---------- pilot readiness / load thresholds (G-20) ----------

test("load thresholds + pilot readiness checks", async (t) => {
  assert.equal(evaluateLoadStats({ p95Ms: 100, errorRate: 0 }).ok, true);
  assert.equal(evaluateLoadStats({ p95Ms: 900, errorRate: 0 }).ok, false);
  assert.equal(evaluateLoadStats({ p95Ms: 100, errorRate: 0.5 }).ok, false);

  const dir = tmp(t);
  const result = await runPilotReadiness(
    { NODE_ENV: "production", NOTIFICATION_PROVIDER: "log", BACKUP_DIR: join(dir, "none") },
    {},
  );
  assert.equal(result.ok, false);
  assert.ok(result.checks.some((c: any) => c.id === "notifications" && c.status === "fail"));
});

// ---------- postgres schema + openapi + deploy files (G-16/G-24/G-27) ----------

test("postgres schema mirrors tables with forced RLS", () => {
  const sql = readFileSync(join(root, "db/postgres/001_schema.sql"), "utf8");
  const tables = [
    "merchants", "users", "drivers", "orders", "order_events",
    "proofs_of_delivery", "cod_collections", "notifications",
    "cod_handovers", "order_returns", "audit_entries",
    "driver_locations", "plans", "subscriptions", "invoices",
    "api_keys", "webhook_endpoints", "webhook_deliveries",
    "cash_adjustments", "debt_collections", "debt_write_offs",
    "order_changes", "auth_credentials", "auth_sessions",
    "auth_passwords", "auth_tokens", "auth_email_outbox",
    "idempotency_keys", "schema_migrations",
  ];
  for (const table of tables) {
    assert.match(sql, new RegExp(`CREATE TABLE ${table} \\(`), table);
  }
  assert.equal((sql.match(/FORCE ROW LEVEL SECURITY/g) ?? []).length, 28);
  assert.match(sql, /current_setting\('app\.merchant_id', true\)/);
  assert.match(sql, /jsonb/);
  assert.match(sql, /REFERENCES merchants\(id\)/);
  assert.match(sql, /CREATE ROLE logistics_app/);
  const readme = readFileSync(join(root, "db/postgres/README.md"), "utf8");
  assert.match(readme, /forward-only/);
  assert.match(readme, /no PostgreSQL driver/i);
});

test("openapi covers admin/subscription/invoice/proof/planned paths", () => {
  const yaml = readFileSync(join(root, "docs/openapi.yaml"), "utf8");
  for (const path of [
    "/admin/merchants:", "/admin/invoices:", "/admin/audit:",
    "/merchants/{merchantId}/subscription:",
    "/merchants/{merchantId}/invoices:",
    "/merchants/{merchantId}/orders/{orderId}/proof-photo:",
    "/merchants/{merchantId}/audit:",
    "/metrics:",
    "/admin/retention-purge:",
    "/merchants/{merchantId}/webhooks/{webhookId}/rotate-secret:",
  ]) {
    assert.ok(yaml.includes(`  ${path}`), path);
  }
  assert.match(yaml, /x-implementation-status: planned/);
});

test("deploy files: alerts, compose postgres profile, CI jobs", () => {
  const alerts = readFileSync(join(root, "deploy/alerts.yml"), "utf8");
  for (const name of ["AppDown", "OutboxStale", "BackupStale", "High5xxRate"]) {
    assert.ok(alerts.includes(`alert: ${name}`), name);
  }
  const compose = readFileSync(join(root, "docker-compose.yml"), "utf8");
  assert.match(compose, /profiles: \["postgres"\]/);
  assert.match(compose, /001_schema\.sql:\/docker-entrypoint-initdb\.d\//);
  const ci = readFileSync(join(root, ".github/workflows/test.yml"), "utf8");
  assert.match(ci, /node --check/);
  assert.match(ci, /openapi/i);
  assert.match(ci, /docker build/);
  assert.match(ci, /load-smoke/);
});
