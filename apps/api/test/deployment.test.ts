import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { createApp } from "../src/server.ts";
// @ts-ignore plain .mjs scripts, no type declarations
import { pruneBackups, runBackup } from "../../../scripts/backup.mjs";
// @ts-ignore plain .mjs scripts, no type declarations
import { computeStats, percentile } from "../../../scripts/load-smoke.mjs";

const root = join(dirname(fileURLToPath(import.meta.url)), "../../..");

async function startApp(t: any, options: Record<string, any> = {}) {
  const app = createApp(options);
  await new Promise<void>((resolve) => app.server.listen(0, resolve));
  t.after(() => app.close());
  return { app, base: `http://127.0.0.1:${app.server.address().port}` };
}

test("assets: dashboard split, tight CSP, cache + etag revalidation", async (t) => {
  const { base } = await startApp(t);

  const dash = await fetch(base + "/");
  assert.equal(dash.status, 200);
  const csp = dash.headers.get("content-security-policy") ?? "";
  assert.ok(!csp.includes("unsafe-inline"), csp);
  assert.match(csp, /script-src 'self'/);
  assert.match(csp, /style-src 'self'/);
  const html = await dash.text();
  assert.ok(html.includes('<link rel="stylesheet" href="/style.css">'));
  // ui.js loads synchronously in <head> (Wave 5) so the saved
  // theme applies before first paint; still external, CSP-clean.
  assert.ok(html.includes('<script src="/ui.js"></script>'));
  assert.ok(html.includes('<script src="/app.js" defer></script>'));
  assert.ok(!html.includes("<style"), "no inline style block");
  assert.ok(!/style="/.test(html), "no inline style attributes");
  // ui.js (head) + map.js + app.js, all external same-origin.
  assert.equal((html.match(/<script/g) ?? []).length, 3);

  for (const [path, type] of [
    ["/app.js", /text\/javascript/],
    ["/ui.js", /text\/javascript/],
    ["/style.css", /text\/css/],
  ] as const) {
    const res = await fetch(base + path);
    assert.equal(res.status, 200, path);
    assert.match(res.headers.get("content-type") ?? "", type);
    assert.match(
      res.headers.get("cache-control") ?? "",
      /public, max-age=300, must-revalidate/,
    );
    assert.ok(!(res.headers.get("content-security-policy") ?? "").includes("unsafe-inline"));
    const etag = res.headers.get("etag");
    assert.ok(etag, "etag present");
    const body = await res.text();
    assert.ok(body.length > 100);
    assert.ok(!/style="/.test(body), `${path} has no inline styles`);

    const revalidated = await fetch(base + path, {
      headers: { "if-none-match": etag as string },
    });
    assert.equal(revalidated.status, 304);
    assert.equal(await revalidated.text(), "");

    const head = await fetch(base + path, { method: "HEAD" });
    assert.equal(head.status, 200);
    assert.equal(await head.text(), "");
  }

  const wrongMethod = await fetch(base + "/app.js", { method: "POST" });
  assert.equal(wrongMethod.status, 404);
});

test("health vs ready: liveness has no DB, readiness checks DB", async (t) => {
  const { base } = await startApp(t);
  const health = await fetch(base + "/health");
  assert.equal(health.status, 200);
  assert.deepEqual(await health.json(), { ok: true, status: "ok" });

  const ready = await fetch(base + "/ready");
  assert.equal(ready.status, 200);
  assert.deepEqual(await ready.json(), { ok: true, status: "ready", db: "ok" });

  const readyHead = await fetch(base + "/ready", { method: "HEAD" });
  assert.equal(readyHead.status, 200);
});

test("shutdown: SIGTERM drains and exits 0, data survives restart", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "logistics-shutdown-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const dbPath = join(dir, "app.db");
  const port = 18700 + Math.floor(Math.random() * 500);
  const env = {
    ...process.env,
    NODE_ENV: "test",
    PORT: String(port),
    DATABASE_PATH: dbPath,
  };
  const child = spawn("node", ["apps/api/src/server.ts"], {
    cwd: root,
    env,
    stdio: ["ignore", "pipe", "pipe"],
  });
  let output = "";
  child.stdout.on("data", (d) => (output += d));
  child.stderr.on("data", (d) => (output += d));
  const exited = new Promise<number | null>((resolve) =>
    child.on("exit", (code) => resolve(code)),
  );

  // Wait until ready, write something, then SIGTERM.
  const deadline = Date.now() + 15_000;
  let ready = false;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`http://127.0.0.1:${port}/ready`);
      if (res.status === 200) {
        ready = true;
        break;
      }
    } catch {}
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  assert.ok(ready, `server never became ready; output: ${output}`);
  const boot = await fetch(`http://127.0.0.1:${port}/bootstrap`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ name: "Admin", email: "admin@example.com" }),
  });
  assert.equal(boot.status, 201);

  child.kill("SIGTERM");
  const code = await Promise.race([
    exited,
    new Promise<null>((resolve) => setTimeout(() => resolve(null), 15_000)),
  ]);
  assert.equal(code, 0, `expected clean exit 0, got ${code}; output: ${output}`);
  assert.match(output, /SIGTERM received/);
  assert.match(output, /Shutdown complete/);
  assert.ok(existsSync(dbPath));

  // Restart on the same DB: bootstrap is closed, data persisted.
  const app = createApp({ databasePath: dbPath });
  t.after(() => app.close());
  await new Promise<void>((resolve) => app.server.listen(0, resolve));
  const base = `http://127.0.0.1:${app.server.address().port}`;
  const again = await fetch(base + "/bootstrap", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ name: "Admin2", email: "a2@example.com" }),
  });
  assert.equal(again.status, 409);
});

test("backup retention: keeps newest N, prunes only matching files", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "logistics-backup-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const backupDir = join(dir, "backups");

  // Seed a real DB through the app, then back it up repeatedly.
  const dbPath = join(dir, "app.db");
  const app = createApp({ databasePath: dbPath });
  await new Promise<void>((resolve) => app.server.listen(0, resolve));
  await app.close();

  for (let i = 0; i < 4; i++) {
    const { destination } = runBackup({
      source: dbPath,
      dir: backupDir,
      keep: 2,
      now: new Date(Date.UTC(2026, 0, 1, 0, 0, i)),
    });
    assert.ok(existsSync(destination));
    // Deterministic mtimes for pruning order.
    const when = new Date(Date.UTC(2026, 0, 1, 0, 0, i));
    utimesSync(destination, when, when);
  }
  writeFileSync(join(backupDir, "keep-me.txt"), "not a backup");
  const remaining = readdirSync(backupDir).sort();
  assert.equal(remaining.filter((n) => n.endsWith(".db")).length, 2);
  assert.ok(remaining.includes("keep-me.txt"));

  assert.deepEqual(pruneBackups(join(dir, "missing"), 3), []);
  assert.throws(() => pruneBackups(backupDir, 0));
});

test("load smoke stats: percentiles and error rate", () => {
  const latencies = Array.from({ length: 100 }, (_, i) => i + 1);
  assert.equal(percentile(latencies, 50), 50);
  assert.equal(percentile(latencies, 95), 95);
  assert.equal(percentile([], 95), 0);
  const stats = computeStats(latencies, 5, 2000);
  assert.equal(stats.requests, 105);
  assert.equal(stats.errors, 5);
  assert.equal(stats.p50Ms, 50);
  assert.equal(stats.p95Ms, 95);
  assert.equal(stats.maxMs, 100);
});

test("deployment files: docker, compose, caddy are present and sane", () => {
  const dockerfile = readFileSync(join(root, "Dockerfile"), "utf8");
  assert.match(dockerfile, /FROM node:24/);
  assert.match(dockerfile, /USER node/);
  assert.match(dockerfile, /HEALTHCHECK/);
  assert.match(dockerfile, /VOLUME/);
  assert.ok(!/COPY \. \./.test(dockerfile), "no blanket copy");

  const compose = readFileSync(join(root, "docker-compose.yml"), "utf8");
  assert.match(compose, /caddy:2-alpine/);
  assert.match(compose, /DOMAIN/);
  assert.match(compose, /restart: unless-stopped/);
  assert.match(compose, /app-data:\/data/);
  assert.match(compose, /stop_grace_period/);
  // App port must not be published directly.
  assert.ok(!/^\s+- "3000:3000"/m.test(compose));

  const caddyfile = readFileSync(join(root, "deploy/Caddyfile"), "utf8");
  assert.match(caddyfile, /reverse_proxy app:3000/);
  assert.match(caddyfile, /health_uri \/ready/);

  const dockerignore = readFileSync(join(root, ".dockerignore"), "utf8");
  assert.match(dockerignore, /^\.env$/m);
  assert.match(dockerignore, /data/);
});
