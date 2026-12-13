import assert from "node:assert/strict";
import { test } from "node:test";
import { summarizeSettlement } from "../src/settlement.ts";

test("summarizes collected, handed over, and outstanding", () => {
  const summary = summarizeSettlement([
    { orderId: "o1", collectedMinor: 15000, handedOverMinor: 15000 },
    { orderId: "o2", collectedMinor: 8000, handedOverMinor: 0 },
    { orderId: "o3", collectedMinor: 0, handedOverMinor: 0 },
  ]);
  assert.equal(summary.totalCollectedMinor, 23000);
  assert.equal(summary.totalHandedOverMinor, 15000);
  assert.equal(summary.outstandingMinor, 8000);
  assert.deepEqual(summary.ordersWithOutstanding, ["o2"]);
});

test("rejects float or negative amounts", () => {
  assert.throws(() =>
    summarizeSettlement([
      { orderId: "o1", collectedMinor: 10.5, handedOverMinor: 0 },
    ]),
  );
  assert.throws(() =>
    summarizeSettlement([
      { orderId: "o1", collectedMinor: -100, handedOverMinor: 0 },
    ]),
  );
});

test("rejects handing over more than collected", () => {
  assert.throws(() =>
    summarizeSettlement([
      { orderId: "o1", collectedMinor: 100, handedOverMinor: 200 },
    ]),
  );
});
