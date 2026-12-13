import assert from "node:assert/strict";
import { test } from "node:test";
import {
  assertTransition,
  canTransition,
  isTerminal,
} from "../src/order.ts";

test("happy path transitions are allowed", () => {
  assert.equal(canTransition("new", "assigned"), true);
  assert.equal(canTransition("assigned", "picked_up"), true);
  assert.equal(canTransition("picked_up", "in_transit"), true);
  assert.equal(canTransition("in_transit", "delivered"), true);
});

test("skipping states is rejected", () => {
  assert.equal(canTransition("new", "delivered"), false);
  assert.throws(() => assertTransition("new", "in_transit"));
});

test("terminal states have no outgoing transitions", () => {
  for (const status of ["delivered", "returned", "cancelled"] as const) {
    assert.equal(isTerminal(status), true);
  }
  assert.equal(isTerminal("in_transit"), false);
});

test("failed delivery can retry or return", () => {
  assert.equal(canTransition("in_transit", "failed"), true);
  assert.equal(canTransition("failed", "in_transit"), true);
  assert.equal(canTransition("failed", "returned"), true);
});
