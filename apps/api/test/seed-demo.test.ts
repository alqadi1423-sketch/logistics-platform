import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { seedDemo } from "../src/seed-demo.ts";
import { createApp } from "../src/server.ts";

test("demo seed creates a usable merchant and refuses to run twice", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "logistics-seed-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const databasePath = join(dir, "data", "demo.db");

  const seed = await seedDemo(databasePath);
  assert.equal(seed.orders.length, 8);
  assert.equal(seed.drivers.length, 2);
  const seededStatuses = new Set(seed.orders.map((order) => order.status));
  for (const status of [
    "new",
    "assigned",
    "in_transit",
    "delivered",
    "failed",
    "returned",
  ]) {
    assert.ok(seededStatuses.has(status), `missing demo status ${status}`);
  }
  assert.ok(seed.manager.accessKey.startsWith("ak_"));
  assert.ok(seed.trackingToken.length > 0);

  // The seeded database serves the real API: manager logs in with the
  // printed access key and lists the demo orders.
  const app = createApp({ databasePath });
  let appClosed = false;
  t.after(async () => {
    if (!appClosed) {
      await app.close();
    }
  });
  await new Promise<void>((resolve) => app.server.listen(0, resolve));
  const base = `http://127.0.0.1:${app.server.address().port}`;

  const login = await fetch(`${base}/login`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ accessKey: seed.manager.accessKey }),
  });
  assert.equal(login.status, 200);
  const { token } = (await login.json()) as any;

  const ordersRes = await fetch(
    `${base}/merchants/${seed.merchantId}/orders`,
    { headers: { authorization: `Bearer ${token}` } },
  );
  assert.equal(ordersRes.status, 200);
  const { orders } = (await ordersRes.json()) as any;
  assert.equal(orders.length, 8);
  const deliveredCod = orders.find(
    (order: any) => order.status === "delivered" && order.codAmountMinor > 0,
  );
  assert.ok(deliveredCod, "expected a delivered COD demo order");

  // Public tracking works for the printed in-transit token.
  const trackingRes = await fetch(`${base}/track/${seed.trackingToken}`);
  assert.equal(trackingRes.status, 200);
  const { tracking } = (await trackingRes.json()) as any;
  assert.equal(tracking.status, "in_transit");

  // Returned demo order is still pending manager confirmation.
  const pendingRes = await fetch(
    `${base}/merchants/${seed.merchantId}/returns/pending`,
    { headers: { authorization: `Bearer ${token}` } },
  );
  assert.equal(pendingRes.status, 200);
  const { returns } = (await pendingRes.json()) as any;
  assert.equal(returns.length, 1);
  assert.equal(returns[0].status, "pending");

  await app.close();
  appClosed = true;

  // Second run on the same database refuses: admin already exists.
  await assert.rejects(seedDemo(databasePath), /Refusing to seed demo data/);
});
