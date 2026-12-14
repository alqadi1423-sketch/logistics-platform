import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createApp } from "../src/server.ts";
import { loadConfig, ConfigError } from "../src/config.ts";
import { backupDatabase } from "../src/backup.ts";
import { SqliteRepository } from "../../../packages/domain/src/index.ts";

async function start(t: any, options: Record<string, any> = {}): Promise<any> {
  const app = createApp(options);
  await new Promise<void>((resolve) => app.server.listen(0, resolve));
  t.after(async () => {
    await app.close();
  });
  return { app, base: `http://127.0.0.1:${app.server.address().port}` };
}

async function call(
  base: string,
  method: string,
  path: string,
  options: {
    token?: string;
    cookie?: string;
    csrf?: string;
    body?: unknown;
  } = {},
): Promise<{ status: number; data: any; headers: Headers }> {
  const res = await fetch(base + path, {
    method,
    headers: {
      "content-type": "application/json",
      ...(options.token ? { authorization: `Bearer ${options.token}` } : {}),
      ...(options.cookie ? { cookie: options.cookie } : {}),
      ...(options.csrf ? { "x-csrf-token": options.csrf } : {}),
    },
    body: options.body === undefined ? undefined : JSON.stringify(options.body),
  });
  return { status: res.status, data: await res.json().catch(() => ({})), headers: res.headers };
}

function cookiesFrom(headers: Headers): { cookie: string; csrf: string; raw: string[] } {
  const raw = headers.getSetCookie();
  const pairs = raw.map((c) => c.split(";")[0]);
  const csrf = pairs.find((p) => p.startsWith("csrf="))?.slice(5) ?? "";
  return { cookie: pairs.join("; "), csrf: decodeURIComponent(csrf), raw };
}

test("password login, wrong password, change revokes other sessions", async (t) => {
  const { base } = await start(t);
  const boot = await call(base, "POST", "/bootstrap", {
    body: { name: "Admin", email: "admin@example.com", password: "admin-password-1" },
  });
  assert.equal(boot.status, 201);

  const wrong = await call(base, "POST", "/login", {
    body: { email: "admin@example.com", password: "wrong-password" },
  });
  assert.equal(wrong.status, 401);
  const unknown = await call(base, "POST", "/login", {
    body: { email: "nobody@example.com", password: "whatever-123" },
  });
  assert.equal(unknown.status, 401);
  assert.equal(unknown.data.error.message, wrong.data.error.message);

  const login1 = await call(base, "POST", "/login", {
    body: { email: "Admin@Example.com", password: "admin-password-1" },
  });
  assert.equal(login1.status, 200);
  const login2 = await call(base, "POST", "/login", {
    body: { email: "admin@example.com", password: "admin-password-1" },
  });
  assert.equal(login2.status, 200);

  const change = await call(base, "POST", "/auth/password/change", {
    token: login1.data.token,
    body: { currentPassword: "admin-password-1", newPassword: "admin-password-2" },
  });
  assert.equal(change.status, 200);

  // The other session is revoked; the changing session survives.
  const meOther = await call(base, "GET", "/me", { token: login2.data.token });
  assert.equal(meOther.status, 401);
  const meSelf = await call(base, "GET", "/me", { token: login1.data.token });
  assert.equal(meSelf.status, 200);

  const oldPw = await call(base, "POST", "/login", {
    body: { email: "admin@example.com", password: "admin-password-1" },
  });
  assert.equal(oldPw.status, 401);
  const newPw = await call(base, "POST", "/login", {
    body: { email: "admin@example.com", password: "admin-password-2" },
  });
  assert.equal(newPw.status, 200);

  // Password change revokes the access key (G-12): it must not
  // survive as a parallel credential.
  const keyLogin = await call(base, "POST", "/login", {
    body: { accessKey: boot.data.accessKey },
  });
  assert.equal(keyLogin.status, 401);
});

test("set password for access-key user; short password rejected", async (t) => {
  const { base } = await start(t);
  const boot = await call(base, "POST", "/bootstrap", {
    body: { name: "Admin", email: "admin@example.com" },
  });
  const short = await call(base, "POST", "/auth/password/set", {
    token: boot.data.token,
    body: { password: "short" },
  });
  assert.equal(short.status, 400);
  const set = await call(base, "POST", "/auth/password/set", {
    token: boot.data.token,
    body: { password: "long-enough-1" },
  });
  assert.equal(set.status, 200);
  const again = await call(base, "POST", "/auth/password/set", {
    token: boot.data.token,
    body: { password: "long-enough-2" },
  });
  assert.equal(again.status, 409);
  const login = await call(base, "POST", "/login", {
    body: { email: "admin@example.com", password: "long-enough-1" },
  });
  assert.equal(login.status, 200);
});

test("cookie session + CSRF: mutation without token 403, with token ok", async (t) => {
  const { base } = await start(t);
  const boot = await call(base, "POST", "/bootstrap", {
    body: { name: "Admin", email: "admin@example.com", password: "admin-password-1" },
  });
  const { cookie, csrf, raw } = cookiesFrom(boot.headers);
  assert.ok(raw.some((c) => c.startsWith("session=") && c.includes("HttpOnly")));
  assert.ok(raw.some((c) => c.includes("SameSite=Lax")));
  assert.ok(csrf.length > 10);

  const me = await call(base, "GET", "/me", { cookie });
  assert.equal(me.status, 200);

  const noCsrf = await call(base, "POST", "/merchants", {
    cookie,
    body: { name: "Store" },
  });
  assert.equal(noCsrf.status, 403);
  assert.equal(noCsrf.data.error.code, "CSRF");

  const badCsrf = await call(base, "POST", "/merchants", {
    cookie,
    csrf: "csrf_forged",
    body: { name: "Store" },
  });
  assert.equal(badCsrf.status, 403);

  const ok = await call(base, "POST", "/merchants", {
    cookie,
    csrf,
    body: { name: "Store" },
  });
  assert.equal(ok.status, 201);

  // Bearer mutations need no CSRF token.
  const bearer = await call(base, "POST", "/merchants", {
    token: boot.data.token,
    body: { name: "Store2" },
  });
  assert.equal(bearer.status, 201);

  const logout = await call(base, "POST", "/logout", { cookie, csrf, body: {} });
  assert.equal(logout.status, 200);
  const meAfter = await call(base, "GET", "/me", { cookie });
  assert.equal(meAfter.status, 401);
});

test("password reset + email verification via dev tokens; single use", async (t) => {
  const { base } = await start(t, { devAuthTokens: true });
  const boot = await call(base, "POST", "/bootstrap", {
    body: { name: "Admin", email: "admin@example.com", password: "admin-password-1" },
  });
  assert.equal(boot.data.user.emailVerified, false);
  assert.ok(boot.data.devToken, "dev verification token surfaced");

  const verify = await call(base, "POST", "/auth/email-verification/confirm", {
    body: { token: boot.data.devToken },
  });
  assert.equal(verify.status, 200);
  assert.equal(verify.data.user.emailVerified, true);
  const verifyAgain = await call(base, "POST", "/auth/email-verification/confirm", {
    body: { token: boot.data.devToken },
  });
  assert.equal(verifyAgain.status, 400);

  // Unknown email: still 202, no token, indistinguishable shape.
  const ghost = await call(base, "POST", "/auth/password-reset/request", {
    body: { email: "ghost@example.com" },
  });
  assert.equal(ghost.status, 202);
  assert.equal(ghost.data.devToken, undefined);

  const req = await call(base, "POST", "/auth/password-reset/request", {
    body: { email: "admin@example.com" },
  });
  assert.equal(req.status, 202);
  assert.ok(req.data.devToken);

  const confirm = await call(base, "POST", "/auth/password-reset/confirm", {
    body: { token: req.data.devToken, newPassword: "reset-password-1" },
  });
  assert.equal(confirm.status, 200);
  // Reset revokes all sessions, including the bootstrap one.
  const me = await call(base, "GET", "/me", { token: boot.data.token });
  assert.equal(me.status, 401);
  const reuse = await call(base, "POST", "/auth/password-reset/confirm", {
    body: { token: req.data.devToken, newPassword: "reset-password-2" },
  });
  assert.equal(reuse.status, 400);
  const login = await call(base, "POST", "/login", {
    body: { email: "admin@example.com", password: "reset-password-1" },
  });
  assert.equal(login.status, 200);
});

test("without dev mode, reset tokens are never in responses", async (t) => {
  const { base } = await start(t);
  await call(base, "POST", "/bootstrap", {
    body: { name: "Admin", email: "admin@example.com", password: "admin-password-1" },
  });
  const req = await call(base, "POST", "/auth/password-reset/request", {
    body: { email: "admin@example.com" },
  });
  assert.equal(req.status, 202);
  assert.deepEqual(req.data, { ok: true });
});

test("wrong-password attempts are rate limited", async (t) => {
  const { base } = await start(t, {
    rateLimits: { login: { limit: 3, windowMs: 60_000 } },
  });
  await call(base, "POST", "/bootstrap", {
    body: { name: "Admin", email: "admin@example.com", password: "admin-password-1" },
  });
  let last = 0;
  for (let i = 0; i < 5; i++) {
    const res = await call(base, "POST", "/login", {
      body: { email: "admin@example.com", password: "wrong-password" },
    });
    last = res.status;
  }
  assert.equal(last, 429);
});

test("duplicate email rejected across merchants", async (t) => {
  const { base } = await start(t);
  const boot = await call(base, "POST", "/bootstrap", {
    body: { name: "Admin", email: "admin@example.com" },
  });
  const m = await call(base, "POST", "/merchants", {
    token: boot.data.token,
    body: { name: "Store" },
  });
  const dup = await call(base, "POST", `/merchants/${m.data.merchant.id}/users`, {
    token: boot.data.token,
    body: { name: "Copy", email: "ADMIN@example.com", role: "merchant_manager" },
  });
  assert.equal(dup.status, 400);
});

test("SQLite backup restores data into a fresh file", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "logistics-backup-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const dbPath = join(dir, "main.db");
  const backupPath = join(dir, "nested", "backup.db");

  const { base, app } = await start(t, { databasePath: dbPath });
  const boot = await call(base, "POST", "/bootstrap", {
    body: { name: "Admin", email: "admin@example.com", password: "admin-password-1" },
  });
  assert.equal(boot.status, 201);
  const merchant = await call(base, "POST", "/merchants", {
    token: boot.data.token,
    body: { name: "Store" },
  });
  assert.equal(merchant.status, 201);
  await app.close();

  backupDatabase(dbPath, backupPath);

  const restored = new SqliteRepository(backupPath);
  const admin = await restored.getUserByEmail("admin@example.com");
  assert.equal(admin?.role, "platform_admin");
  const store = await restored.getMerchant(merchant.data.merchant.id);
  assert.equal(store?.name, "Store");
  restored.close();

  // And the restored file boots as a working server with logins intact.
  const second = await start(t, { databasePath: backupPath });
  const login = await call(second.base, "POST", "/login", {
    body: { email: "admin@example.com", password: "admin-password-1" },
  });
  assert.equal(login.status, 200);
});

test("env config validation fails fast with all problems", () => {
  assert.throws(
    () =>
      loadConfig({
        NODE_ENV: "staging",
        PORT: "99999",
        TRUST_PROXY: "maybe",
        SESSION_TTL: "10",
        AUTH_DEV_TOKENS: "1",
      }),
    (error: any) =>
      error instanceof ConfigError && error.problems.length >= 4,
  );
  assert.throws(
    () => loadConfig({ NODE_ENV: "production", AUTH_DEV_TOKENS: "1" }),
    /AUTH_DEV_TOKENS/,
  );
  assert.throws(
    () => loadConfig({ DATABASE_URL: "postgres://x/y" }),
    /not implemented yet/,
  );
  const config = loadConfig({ PORT: "8080", SESSION_TTL: "3600" });
  assert.equal(config.port, 8080);
  assert.equal(config.sessionTtlMs, 3_600_000);
  assert.equal(config.nodeEnv, "development");
});
