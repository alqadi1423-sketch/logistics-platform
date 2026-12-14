import assert from "node:assert/strict";
import { test } from "node:test";
import { DomainError } from "../src/errors.ts";
import { InMemoryRepository } from "../src/repository.ts";
import { LogisticsService } from "../src/services.ts";

/**
 * Wave 4 hardening: property-based style invariant tests.
 *
 * A seeded PRNG (mulberry32, no dependencies) drives random operation
 * sequences across TWO merchants. Operations are biased toward legal
 * progress (so money actually moves) but deliberately include invalid
 * ones: over-collection, partial COD without allowPartial, handovers
 * and adjustments beyond outstanding, debt over-collection, wrong
 * actors, duplicate externalRefs, and explicit cross-tenant probes
 * (which MUST reject — a success there is an isolation bug).
 *
 * A shadow ledger, updated only from successful operations and the
 * values those operations returned, independently tracks every
 * driver's cash position and every merchant total. After each
 * sequence the shadow is reconciled against the public service
 * surface only: driverCodSummary, dailyReport, exportSettlements,
 * listCustomerDebts, listCodHandovers, listCashAdjustments,
 * listOrders/listOrderEvents/listOrderProofs, listReturns,
 * listDrivers, and verifyAuditChain.
 *
 * Invariants asserted per sequence:
 *  - tenant isolation: no cross-merchant visibility in any list,
 *    export, debt, return, or summary; cross-tenant getOrder and
 *    driverCodSummary reject for every order/driver.
 *  - driver outstanding = collections (delivery + debt-by-driver)
 *    - handovers + signed adjustments, exactly, per driver; the
 *    handover/adjustment ledgers sum to the same totals.
 *  - outstanding is never negative (adjustment semantics: a
 *    negative-signed adjustment may not drive it below zero).
 *  - customer debt per order = original partial remainder
 *    - debt collections - write-offs, never negative.
 *  - order status matches the shadow; the event chain is continuous
 *    and only uses legal transitions; terminal orders reject further
 *    mutation; delivered <=> exactly one proof + one collection row;
 *    returned <=> exactly one return record.
 *  - daily report reconciles with the shadow totals and with the
 *    sum of per-driver summaries.
 *  - audit hash chain verifies.
 *
 * Deterministic: fixed seeds, fixed clock, sequential idGen, photo
 * proof only (no confirmation-code scrypt verification; order
 * creation still hashes a code, so order counts are capped to keep
 * runtime in single-digit seconds).
 */

const PHOTO_REF =
  "proofs/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa.jpg";
const REPORT_DATE = "2026-12-14"; // clock is 11:00 Asia/Riyadh that day
const OPS_PER_SEQUENCE = 100;
const MAX_ORDERS_PER_MERCHANT = 12;
const SEEDS = [
  1, 7, 42, 555, 2024, 31337, 424242, 271828, 8675309, 987654321,
  20261214, 0x5eed,
];

/** mulberry32: small deterministic PRNG, identical across runs/platforms. */
function mulberry32(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

type Rng = () => number;
const int = (rng: Rng, min: number, max: number) =>
  min + Math.floor(rng() * (max - min + 1));
const pick = <T,>(rng: Rng, items: readonly T[]): T =>
  items[Math.floor(rng() * items.length)];
const chance = (rng: Rng, p: number) => rng() < p;

const TERMINAL = new Set(["delivered", "returned", "cancelled"]);
/** Legal transitions, restated independently of src/order.ts. */
const LEGAL: Record<string, readonly string[]> = {
  new: ["assigned", "cancelled"],
  assigned: ["picked_up", "new", "cancelled"],
  picked_up: ["in_transit", "returned"],
  in_transit: ["delivered", "failed", "returned"],
  failed: ["in_transit", "returned", "cancelled"],
  delivered: [],
  returned: [],
  cancelled: [],
};

interface OrderShadow {
  id: string;
  codMinor: number;
  status: string;
  driverId: string | null;
  deliveredByDriverId: string | null;
  deliveredCollectedMinor: number | null;
  originalDebtMinor: number;
  debtRemainingMinor: number;
}

interface DriverShadow {
  driver: any;
  collectedMinor: number; // delivery collections + debt collected by driver
  handedOverMinor: number;
  adjustmentsMinor: number; // signed
  debtCollectedMinor: number;
  deliveredCount: number;
}
const outstandingOf = (d: DriverShadow) =>
  d.collectedMinor - d.handedOverMinor + d.adjustmentsMinor;

interface MerchantCtx {
  merchant: any;
  manager: any;
  drivers: DriverShadow[];
  orders: Map<string, OrderShadow>;
  handovers: { id: string; driverId: string; amountMinor: number; reversedMinor: number }[];
  pendingReturns: { id: string; orderId: string }[];
  returnRecordCount: number;
  deliveryCollectedMinor: number;
  debtByDriverMinor: number;
  debtDirectMinor: number;
  debtWrittenOffMinor: number;
  failedEver: Set<string>;
  returnedEver: Set<string>;
  cancelledEver: Set<string>;
  externalRefsUsed: string[];
}

interface World {
  service: LogisticsService;
  merchants: [MerchantCtx, MerchantCtx];
  trace: string[];
  stats: Record<string, number>;
}

async function setupWorld(): Promise<World> {
  let seq = 0;
  const service = new LogisticsService(new InMemoryRepository(), {
    idGen: () => `id-${++seq}`,
    now: () => "2026-12-14T08:00:00.000Z",
    trackingTokenGen: () => `token-${++seq}-unguessable`,
    confirmationCodeGen: () => "123456",
  });
  const admin = await service.bootstrapPlatformAdmin({
    name: "Admin",
    email: "admin@example.com",
  });
  const merchants: MerchantCtx[] = [];
  for (const label of ["A", "B"]) {
    const merchant = await service.createMerchant(admin.id, {
      name: `Store ${label}`,
    });
    const manager = await service.createUser(admin.id, merchant.id, {
      name: `Manager ${label}`,
      email: `manager-${label.toLowerCase()}@example.com`,
      role: "merchant_manager",
    });
    const drivers: DriverShadow[] = [];
    for (const n of [1, 2]) {
      const driver = await service.createDriver(manager.id, merchant.id, {
        name: `Driver ${label}${n}`,
        email: `driver-${label.toLowerCase()}${n}@example.com`,
        phone: `05000000${label === "A" ? "1" : "2"}${n}`,
      });
      drivers.push({
        driver,
        collectedMinor: 0,
        handedOverMinor: 0,
        adjustmentsMinor: 0,
        debtCollectedMinor: 0,
        deliveredCount: 0,
      });
    }
    merchants.push({
      merchant,
      manager,
      drivers,
      orders: new Map(),
      handovers: [],
      pendingReturns: [],
      returnRecordCount: 0,
      deliveryCollectedMinor: 0,
      debtByDriverMinor: 0,
      debtDirectMinor: 0,
      debtWrittenOffMinor: 0,
      failedEver: new Set(),
      returnedEver: new Set(),
      cancelledEver: new Set(),
      externalRefsUsed: [],
    });
  }
  const world: World = {
    service,
    merchants: merchants as [MerchantCtx, MerchantCtx],
    trace: [],
    stats: {},
  };
  // Seed each merchant with orders already in transit so delivery,
  // partial-COD, debt, handover, and adjustment operations have
  // something to act on from the first random step; purely random
  // creation rarely drives enough orders down the full lifecycle.
  for (const [index, ctx] of world.merchants.entries()) {
    for (const [n, codMinor] of [10000, 15000, 7777].entries()) {
      const order = await service.createOrder(ctx.manager.id, ctx.merchant.id, {
        customerName: "Seed Customer",
        customerPhone: "0555555555",
        pickupAddress: "Store, Riyadh",
        dropoffAddress: "Home, Riyadh",
        items: [{ description: "Box", quantity: 1 }],
        codAmountMinor: codMinor,
      });
      const driver = ctx.drivers[n % ctx.drivers.length];
      await service.assignOrder(
        ctx.manager.id,
        ctx.merchant.id,
        order.id,
        driver.driver.id,
      );
      await service.advanceOrderStatus(
        driver.driver.userId,
        ctx.merchant.id,
        order.id,
        "picked_up",
      );
      await service.advanceOrderStatus(
        driver.driver.userId,
        ctx.merchant.id,
        order.id,
        "in_transit",
      );
      ctx.orders.set(order.id, {
        id: order.id,
        codMinor,
        status: "in_transit",
        driverId: driver.driver.id,
        deliveredByDriverId: null,
        deliveredCollectedMinor: null,
        originalDebtMinor: 0,
        debtRemainingMinor: 0,
      });
      world.trace.push(`seed m${index} in_transit order=${order.id} cod=${codMinor}`);
    }
  }
  return world;
}

/**
 * Runs one operation. Domain rejections are expected (invalid ops are
 * part of the sequence); anything else is a bug and is rethrown.
 */
async function attempt<T>(
  world: World,
  label: string,
  fn: () => Promise<T>,
): Promise<{ ok: true; value: T } | { ok: false }> {
  try {
    const value = await fn();
    world.trace.push(`${label} -> ok`);
    world.stats[`${label.split(" ")[0]}:ok`] =
      (world.stats[`${label.split(" ")[0]}:ok`] ?? 0) + 1;
    return { ok: true, value };
  } catch (error) {
    if (!(error instanceof DomainError)) {
      throw new Error(
        `non-domain error during "${label}": ${String(error)}\n` +
          `trace:\n${world.trace.join("\n")}`,
        { cause: error },
      );
    }
    world.trace.push(`${label} -> rejected (${error.code}: ${error.message})`);
    world.stats[`${label.split(" ")[0]}:rejected`] =
      (world.stats[`${label.split(" ")[0]}:rejected`] ?? 0) + 1;
    return { ok: false };
  }
}

function pickOrder(
  rng: Rng,
  ctx: MerchantCtx,
  preferredStatuses?: readonly string[],
): OrderShadow | null {
  const all = [...ctx.orders.values()];
  if (all.length === 0) return null;
  if (preferredStatuses) {
    // Staged preference: preferredStatuses is ordered most-advanced
    // first, so sequences actually drive orders down the lifecycle
    // instead of diluting progress across every open order. A
    // minority of picks still hit arbitrary (usually illegal) states.
    const roll = rng();
    if (roll < 0.7) {
      for (const status of preferredStatuses) {
        const group = all.filter((o) => o.status === status);
        if (group.length > 0) return pick(rng, group);
      }
    } else if (roll < 0.92) {
      const preferred = all.filter((o) =>
        preferredStatuses.includes(o.status),
      );
      if (preferred.length > 0) return pick(rng, preferred);
    }
  }
  return pick(rng, all);
}

function driverShadow(ctx: MerchantCtx, driverId: string): DriverShadow {
  const found = ctx.drivers.find((d) => d.driver.id === driverId);
  assert.ok(found, `shadow driver ${driverId} exists`);
  return found;
}

/** Actor userId for an order's field work: usually its driver, sometimes not. */
function fieldActor(rng: Rng, ctx: MerchantCtx, order: OrderShadow): string {
  if (order.driverId && chance(rng, 0.9)) {
    return driverShadow(ctx, order.driverId).driver.userId;
  }
  return chance(rng, 0.5)
    ? pick(rng, ctx.drivers).driver.userId
    : ctx.manager.id;
}

async function runSequence(seed: number, opCount: number): Promise<World> {
  const rng = mulberry32(seed);
  const world = await setupWorld();
  const { service } = world;

  const weightedOps: [string, number][] = [
    ["create", 10],
    ["assign", 12],
    ["advance", 22],
    ["deliver", 14],
    ["fail", 4],
    ["return", 4],
    ["handover", 8],
    ["adjustment", 7],
    ["debtCollect", 6],
    ["writeOff", 4],
    ["confirmReturn", 2],
    ["crossTenant", 4],
    ["unassign", 2],
    ["approveRetry", 1],
  ];
  const totalWeight = weightedOps.reduce((sum, [, w]) => sum + w, 0);
  const nextOp = (): string => {
    let roll = rng() * totalWeight;
    for (const [name, weight] of weightedOps) {
      roll -= weight;
      if (roll <= 0) return name;
    }
    return "create";
  };

  for (let step = 0; step < opCount; step += 1) {
    const ctxIndex = chance(rng, 0.5) ? 0 : 1;
    const ctx = world.merchants[ctxIndex];
    const other = world.merchants[1 - ctxIndex];
    const tag = `m${ctxIndex}`;
    let op = nextOp();
    if (op === "create" && ctx.orders.size >= MAX_ORDERS_PER_MERCHANT) {
      op = "advance"; // cap scrypt-heavy order creation
    }
    if (op !== "create" && ctx.orders.size === 0) op = "create";

    switch (op) {
      case "create": {
        const codMinor = chance(rng, 0.05)
          ? pick(rng, [-100, 10.5])
          : pick(rng, [0, 500, 1000, 2500, 5000, 7777, 10000, 15000, 20000]);
        // Occasionally replay an externalRef: the retry must not
        // double-create the order.
        const reuseRef =
          ctx.externalRefsUsed.length > 0 && chance(rng, 0.1);
        const externalRef = reuseRef
          ? pick(rng, ctx.externalRefsUsed)
          : chance(rng, 0.5)
            ? `ext-${ctxIndex}-${ctx.externalRefsUsed.length}`
            : null;
        const result = await attempt(
          world,
          `create ${tag} cod=${codMinor} ref=${externalRef}`,
          () =>
            service.createOrder(ctx.manager.id, ctx.merchant.id, {
              customerName: "Customer",
              customerPhone: "0555555555",
              pickupAddress: "Store, Riyadh",
              dropoffAddress: "Home, Riyadh",
              items: [{ description: "Box", quantity: 1 }],
              codAmountMinor: codMinor,
              externalRef,
            }),
        );
        if (result.ok) {
          assert.equal(result.value.merchantId, ctx.merchant.id);
          assert.equal(result.value.codAmountMinor, codMinor);
          assert.equal(result.value.status, "new");
          ctx.orders.set(result.value.id, {
            id: result.value.id,
            codMinor,
            status: "new",
            driverId: null,
            deliveredByDriverId: null,
            deliveredCollectedMinor: null,
            originalDebtMinor: 0,
            debtRemainingMinor: 0,
          });
          if (externalRef && !reuseRef) ctx.externalRefsUsed.push(externalRef);
        }
        break;
      }

      case "assign": {
        const order = pickOrder(rng, ctx, ["new"])!;
        const target = pick(rng, ctx.drivers);
        const result = await attempt(
          world,
          `assign ${tag} order=${order.id}(${order.status}) driver=${target.driver.id}`,
          () =>
            service.assignOrder(
              ctx.manager.id,
              ctx.merchant.id,
              order.id,
              target.driver.id,
            ),
        );
        if (result.ok) {
          assert.equal(result.value.status, "assigned");
          assert.equal(result.value.driverId, target.driver.id);
          order.status = "assigned";
          order.driverId = target.driver.id;
        }
        break;
      }

      case "unassign": {
        const order = pickOrder(rng, ctx, ["assigned"])!;
        const result = await attempt(
          world,
          `unassign ${tag} order=${order.id}(${order.status})`,
          () => service.unassignOrder(ctx.manager.id, ctx.merchant.id, order.id),
        );
        if (result.ok) {
          order.status = "new";
          order.driverId = null;
        }
        break;
      }

      case "advance": {
        const order = pickOrder(rng, ctx, [
          "picked_up",
          "failed",
          "assigned",
          "new",
        ])!;
        // Mostly the legal next step for the order's status,
        // sometimes a random (usually illegal) target.
        const legalNext: Record<string, readonly string[]> = {
          new: ["cancelled"],
          assigned: ["picked_up", "picked_up", "picked_up", "cancelled"],
          picked_up: ["in_transit"],
          failed: ["in_transit"],
          in_transit: ["picked_up"],
        };
        const to = (
          chance(rng, 0.8) && legalNext[order.status]
            ? pick(rng, legalNext[order.status])
            : pick(rng, ["picked_up", "in_transit", "cancelled"] as const)
        ) as "picked_up" | "in_transit" | "cancelled";
        const actorId =
          to === "cancelled" && chance(rng, 0.8)
            ? ctx.manager.id
            : fieldActor(rng, ctx, order);
        const result = await attempt(
          world,
          `advance ${tag} order=${order.id} ${order.status}->${to}`,
          () =>
            service.advanceOrderStatus(
              actorId,
              ctx.merchant.id,
              order.id,
              to,
              // A reason code is only meaningful for outcome
              // transitions; sending one otherwise is itself invalid.
              to === "cancelled"
                ? { reasonCode: "merchant_cancelled" as const }
                : undefined,
            ),
        );
        if (result.ok) {
          assert.equal(result.value.status, to);
          order.status = to;
          if (to === "cancelled") ctx.cancelledEver.add(order.id);
        }
        break;
      }

      case "fail": {
        const order = pickOrder(rng, ctx, ["in_transit"])!;
        const result = await attempt(
          world,
          `fail ${tag} order=${order.id}(${order.status})`,
          () =>
            service.advanceOrderStatus(
              fieldActor(rng, ctx, order),
              ctx.merchant.id,
              order.id,
              "failed",
              { reasonCode: "customer_unavailable" },
            ),
        );
        if (result.ok) {
          order.status = "failed";
          ctx.failedEver.add(order.id);
        }
        break;
      }

      case "approveRetry": {
        const order = pickOrder(rng, ctx, ["failed"])!;
        await attempt(
          world,
          `approveRetry ${tag} order=${order.id}(${order.status})`,
          () =>
            service.approveDeliveryRetry(
              ctx.manager.id,
              ctx.merchant.id,
              order.id,
              {},
            ),
        );
        break;
      }

      case "deliver": {
        const order = pickOrder(rng, ctx, ["in_transit"])!;
        const roll = rng();
        let collectedMinor: number;
        let allowPartial = false;
        if (roll < 0.45 || order.codMinor === 0) {
          collectedMinor = order.codMinor; // full
        } else if (roll < 0.85) {
          collectedMinor = int(rng, 0, order.codMinor - 1); // partial
          allowPartial = true;
        } else if (roll < 0.92) {
          collectedMinor = int(rng, 0, order.codMinor - 1); // partial, not allowed
        } else {
          collectedMinor = order.codMinor + int(rng, 1, 5000); // over-collect
          allowPartial = true;
        }
        const proof = chance(rng, 0.05)
          ? { type: "photo" as const, photoRef: "not-a-stored-proof.jpg" }
          : { type: "photo" as const, photoRef: PHOTO_REF };
        const result = await attempt(
          world,
          `deliver ${tag} order=${order.id}(${order.status}) cod=${order.codMinor} collected=${collectedMinor} partial=${allowPartial}`,
          () =>
            service.deliverOrder(
              fieldActor(rng, ctx, order),
              ctx.merchant.id,
              order.id,
              { proof, collectedMinor, allowPartial },
            ),
        );
        if (result.ok) {
          const { order: delivered, cod } = result.value;
          assert.equal(delivered.status, "delivered");
          assert.equal(cod.expectedMinor, order.codMinor);
          assert.equal(cod.collectedMinor, collectedMinor);
          assert.equal(cod.collectedMinor + cod.outstandingMinor, order.codMinor);
          assert.equal(cod.partial, cod.outstandingMinor > 0);
          assert.equal(cod.driverId, order.driverId);
          const driver = driverShadow(ctx, cod.driverId);
          driver.collectedMinor += cod.collectedMinor;
          driver.deliveredCount += 1;
          ctx.deliveryCollectedMinor += cod.collectedMinor;
          order.status = "delivered";
          order.deliveredByDriverId = cod.driverId;
          order.deliveredCollectedMinor = cod.collectedMinor;
          order.originalDebtMinor = cod.outstandingMinor;
          order.debtRemainingMinor = cod.outstandingMinor;
        }
        break;
      }

      case "return": {
        const order = pickOrder(rng, ctx, ["in_transit", "picked_up", "failed"])!;
        const result = await attempt(
          world,
          `return ${tag} order=${order.id}(${order.status})`,
          () =>
            service.markOrderReturned(
              fieldActor(rng, ctx, order),
              ctx.merchant.id,
              order.id,
              { reasonCode: "customer_refused" },
            ),
        );
        if (result.ok) {
          assert.equal(result.value.orderId, order.id);
          assert.equal(result.value.merchantId, ctx.merchant.id);
          order.status = "returned";
          ctx.returnedEver.add(order.id);
          ctx.returnRecordCount += 1;
          ctx.pendingReturns.push({ id: result.value.id, orderId: order.id });
        }
        break;
      }

      case "confirmReturn": {
        const target =
          ctx.pendingReturns.length > 0 && chance(rng, 0.8)
            ? pick(rng, ctx.pendingReturns)
            : null;
        const returnId = target?.id ?? `missing-${int(rng, 1, 999)}`;
        const result = await attempt(
          world,
          `confirmReturn ${tag} return=${returnId}`,
          () =>
            service.confirmReturnReceipt(
              ctx.manager.id,
              ctx.merchant.id,
              returnId,
              { disposition: "restock" },
            ),
        );
        if (result.ok && target) {
          ctx.pendingReturns = ctx.pendingReturns.filter(
            (r) => r.id !== target.id,
          );
        }
        break;
      }

      case "handover": {
        const withCash = ctx.drivers.filter((d) => outstandingOf(d) > 0);
        const target =
          withCash.length > 0 && chance(rng, 0.8)
            ? pick(rng, withCash)
            : pick(rng, ctx.drivers);
        const outstanding = outstandingOf(target);
        const amountMinor =
          outstanding > 0 && chance(rng, 0.7)
            ? int(rng, 1, outstanding)
            : int(rng, 1, Math.max(outstanding, 0) + 5000);
        const result = await attempt(
          world,
          `handover ${tag} driver=${target.driver.id} amount=${amountMinor} outstanding=${outstanding}`,
          () =>
            service.recordCodHandover(
              ctx.manager.id,
              ctx.merchant.id,
              target.driver.id,
              { amountMinor },
            ),
        );
        if (result.ok) {
          assert.equal(result.value.amountMinor, amountMinor);
          assert.equal(result.value.driverId, target.driver.id);
          target.handedOverMinor += amountMinor;
          ctx.handovers.push({
            id: result.value.id,
            driverId: target.driver.id,
            amountMinor,
            reversedMinor: 0,
          });
        }
        break;
      }

      case "adjustment": {
        const target = pick(rng, ctx.drivers);
        const kind = pick(rng, [
          "discrepancy_shortage",
          "discrepancy_overage",
          "correction",
          "reversal",
        ] as const);
        if (kind === "reversal") {
          const candidates = ctx.handovers.filter(
            (h) => h.driverId === target.driver.id,
          );
          const handover =
            candidates.length > 0 ? pick(rng, candidates) : null;
          const remainder = handover
            ? handover.amountMinor - handover.reversedMinor
            : 0;
          const amountMinor =
            remainder > 0 && chance(rng, 0.7)
              ? int(rng, 1, remainder)
              : int(rng, 1, remainder + 3000);
          const viaReverseApi = chance(rng, 0.5);
          const result = await attempt(
            world,
            `adjustment ${tag} reversal driver=${target.driver.id} handover=${handover?.id ?? "none"} amount=${amountMinor} via=${viaReverseApi ? "reverseCodHandover" : "recordCashAdjustment"}`,
            () =>
              handover === null
                ? service.recordCashAdjustment(
                    ctx.manager.id,
                    ctx.merchant.id,
                    target.driver.id,
                    {
                      kind: "reversal",
                      amountMinor,
                      reason: "property reversal without handover",
                    },
                  )
                : viaReverseApi
                  ? service.reverseCodHandover(
                      ctx.manager.id,
                      ctx.merchant.id,
                      handover.id,
                      { amountMinor, reason: "property reversal" },
                    )
                  : service.recordCashAdjustment(
                      ctx.manager.id,
                      ctx.merchant.id,
                      target.driver.id,
                      {
                        kind: "reversal",
                        amountMinor,
                        reason: "property reversal",
                        handoverId: handover.id,
                      },
                    ),
          );
          if (result.ok) {
            assert.ok(handover, "reversal succeeded only with a handover");
            assert.equal(result.value.kind, "reversal");
            assert.equal(result.value.amountMinor, amountMinor);
            target.adjustmentsMinor += amountMinor;
            handover.reversedMinor += amountMinor;
          }
        } else {
          const magnitude = int(rng, 1, 3000);
          const amountMinor =
            kind === "correction"
              ? chance(rng, 0.5)
                ? magnitude
                : -magnitude
              : magnitude;
          const expectedSigned =
            kind === "discrepancy_shortage" ? -magnitude : amountMinor;
          const result = await attempt(
            world,
            `adjustment ${tag} ${kind} driver=${target.driver.id} amount=${amountMinor} outstanding=${outstandingOf(target)}`,
            () =>
              service.recordCashAdjustment(
                ctx.manager.id,
                ctx.merchant.id,
                target.driver.id,
                { kind, amountMinor, reason: "property adjustment" },
              ),
          );
          if (result.ok) {
            assert.equal(result.value.kind, kind);
            assert.equal(result.value.amountMinor, expectedSigned);
            assert.equal(result.value.magnitudeMinor, Math.abs(expectedSigned));
            target.adjustmentsMinor += expectedSigned;
          }
        }
        break;
      }

      case "debtCollect":
      case "writeOff": {
        const withDebt = [...ctx.orders.values()].filter(
          (o) => o.debtRemainingMinor > 0,
        );
        const order =
          withDebt.length > 0 && chance(rng, 0.85)
            ? pick(rng, withDebt)
            : pickOrder(rng, ctx)!;
        const amountMinor =
          order.debtRemainingMinor > 0 && chance(rng, 0.85)
            ? int(rng, 1, order.debtRemainingMinor)
            : int(rng, 1, order.debtRemainingMinor + 3000);
        if (op === "writeOff") {
          const result = await attempt(
            world,
            `writeOff ${tag} order=${order.id} amount=${amountMinor} debt=${order.debtRemainingMinor}`,
            () =>
              service.writeOffCustomerDebt(
                ctx.manager.id,
                ctx.merchant.id,
                order.id,
                { amountMinor, reason: "property write-off" },
              ),
          );
          if (result.ok) {
            assert.equal(result.value.amountMinor, amountMinor);
            order.debtRemainingMinor -= amountMinor;
            ctx.debtWrittenOffMinor += amountMinor;
          }
        } else {
          const byDriver = chance(rng, 0.6);
          const collectingDriver = byDriver
            ? chance(rng, 0.7) && order.deliveredByDriverId
              ? driverShadow(ctx, order.deliveredByDriverId)
              : pick(rng, ctx.drivers)
            : null;
          const result = await attempt(
            world,
            `debtCollect ${tag} order=${order.id} amount=${amountMinor} debt=${order.debtRemainingMinor} by=${byDriver ? collectingDriver!.driver.id : "manager"}`,
            () =>
              service.recordDebtCollection(
                ctx.manager.id,
                ctx.merchant.id,
                order.id,
                byDriver
                  ? {
                      amountMinor,
                      collectedBy: "driver",
                      driverId: collectingDriver!.driver.id,
                    }
                  : { amountMinor, collectedBy: "manager" },
              ),
          );
          if (result.ok) {
            assert.equal(result.value.amountMinor, amountMinor);
            order.debtRemainingMinor -= amountMinor;
            if (collectingDriver) {
              collectingDriver.collectedMinor += amountMinor;
              collectingDriver.debtCollectedMinor += amountMinor;
              ctx.debtByDriverMinor += amountMinor;
            } else {
              ctx.debtDirectMinor += amountMinor;
            }
          }
        }
        break;
      }

      case "crossTenant": {
        // Every probe here MUST reject. A success is an isolation
        // bug, so these are asserted, not merely attempted.
        const order = pickOrder(rng, ctx);
        const otherOrder = pickOrder(rng, other);
        const variant = int(rng, 0, 5);
        const label = `crossTenant ${tag} variant=${variant}`;
        world.trace.push(`${label} -> must reject`);
        world.stats["crossTenant:probes"] =
          (world.stats["crossTenant:probes"] ?? 0) + 1;
        if (variant === 0 && order) {
          await assert.rejects(
            service.getOrder(other.manager.id, other.merchant.id, order.id),
            DomainError,
            label,
          );
        } else if (variant === 1 && otherOrder) {
          await assert.rejects(
            service.getOrder(ctx.manager.id, ctx.merchant.id, otherOrder.id),
            DomainError,
            label,
          );
        } else if (variant === 2 && order) {
          await assert.rejects(
            service.assignOrder(
              ctx.manager.id,
              ctx.merchant.id,
              order.id,
              pick(rng, other.drivers).driver.id,
            ),
            DomainError,
            label,
          );
        } else if (variant === 3) {
          await assert.rejects(
            service.recordCodHandover(
              ctx.manager.id,
              ctx.merchant.id,
              pick(rng, other.drivers).driver.id,
              { amountMinor: 100 },
            ),
            DomainError,
            label,
          );
        } else if (variant === 4) {
          await assert.rejects(
            service.driverCodSummary(
              ctx.manager.id,
              ctx.merchant.id,
              pick(rng, other.drivers).driver.id,
            ),
            DomainError,
            label,
          );
        } else if (otherOrder) {
          await assert.rejects(
            service.recordDebtCollection(
              ctx.manager.id,
              ctx.merchant.id,
              otherOrder.id,
              { amountMinor: 100, collectedBy: "manager" },
            ),
            DomainError,
            label,
          );
        }
        break;
      }
    }

    // Light mid-sequence check: outstanding never negative and the
    // public summary already reconciles with the shadow.
    if ((step + 1) % 16 === 0) {
      for (const merchantCtx of world.merchants) {
        for (const d of merchantCtx.drivers) {
          const summary = await service.driverCodSummary(
            merchantCtx.manager.id,
            merchantCtx.merchant.id,
            d.driver.id,
          );
          assert.equal(summary.outstandingMinor, outstandingOf(d));
          assert.ok(summary.outstandingMinor >= 0, "outstanding >= 0");
        }
      }
    }
  }
  return world;
}

async function assertInvariants(world: World): Promise<void> {
  const { service } = world;
  const [a, b] = world.merchants;

  for (const [index, ctx] of world.merchants.entries()) {
    const other = world.merchants[1 - index];
    const label = `merchant ${index}`;

    // --- tenant isolation + order status vs shadow ---
    const orders = await service.listOrders(ctx.manager.id, ctx.merchant.id);
    assert.equal(orders.length, ctx.orders.size, `${label} order count`);
    assert.deepEqual(
      new Set(orders.map((o: any) => o.id)),
      new Set(ctx.orders.keys()),
      `${label} order ids`,
    );
    for (const order of orders) {
      assert.equal(order.merchantId, ctx.merchant.id, `${label} isolation`);
      const shadow = ctx.orders.get(order.id)!;
      assert.equal(order.status, shadow.status, `${label} status ${order.id}`);
      assert.equal(order.driverId, shadow.driverId, `${label} driver ${order.id}`);
      assert.equal(order.codAmountMinor, shadow.codMinor);
      // Cross-tenant read of every order must reject.
      await assert.rejects(
        service.getOrder(other.manager.id, other.merchant.id, order.id),
        DomainError,
        `${label} cross-tenant getOrder ${order.id}`,
      );
      // Event chain: continuous, legal transitions, ends at status.
      const events = await service.listOrderEvents(
        ctx.manager.id,
        ctx.merchant.id,
        order.id,
      );
      assert.ok(events.length >= 1, `${label} events exist ${order.id}`);
      assert.equal(events[0].fromStatus, null);
      assert.equal(events[0].toStatus, "new");
      for (let i = 0; i < events.length; i += 1) {
        assert.equal(events[i].merchantId, ctx.merchant.id);
        assert.equal(events[i].orderId, order.id);
        if (i > 0) {
          assert.equal(
            events[i].fromStatus,
            events[i - 1].toStatus,
            `${label} event chain continuity ${order.id}`,
          );
          assert.ok(
            LEGAL[events[i - 1].toStatus].includes(events[i].toStatus),
            `${label} legal transition ${events[i - 1].toStatus}->${events[i].toStatus}`,
          );
        }
      }
      assert.equal(events[events.length - 1].toStatus, order.status);
      // Terminal orders reject further mutation.
      if (TERMINAL.has(order.status)) {
        await assert.rejects(
          service.advanceOrderStatus(
            ctx.manager.id,
            ctx.merchant.id,
            order.id,
            "cancelled",
            { reasonCode: "merchant_cancelled" },
          ),
          DomainError,
          `${label} terminal advance ${order.id}`,
        );
        await assert.rejects(
          service.deliverOrder(ctx.manager.id, ctx.merchant.id, order.id, {
            proof: { type: "photo", photoRef: PHOTO_REF },
          }),
          DomainError,
          `${label} terminal deliver ${order.id}`,
        );
        await assert.rejects(
          service.markOrderReturned(ctx.manager.id, ctx.merchant.id, order.id, {
            reasonCode: "customer_refused",
          }),
          DomainError,
          `${label} terminal return ${order.id}`,
        );
      }
      // Proof exists iff delivered, exactly one.
      const proofs = await service.listOrderProofs(
        ctx.manager.id,
        ctx.merchant.id,
        order.id,
      );
      assert.equal(
        proofs.length,
        order.status === "delivered" ? 1 : 0,
        `${label} proof count ${order.id}`,
      );
      for (const proof of proofs) {
        assert.equal(proof.merchantId, ctx.merchant.id);
        assert.equal(proof.driverId, shadow.deliveredByDriverId);
      }
    }

    const drivers = await service.listDrivers(ctx.manager.id, ctx.merchant.id);
    assert.deepEqual(
      new Set(drivers.map((d: any) => d.id)),
      new Set(ctx.drivers.map((d) => d.driver.id)),
      `${label} driver isolation`,
    );

    // --- per-driver cash reconciliation ---
    let merchantOutstanding = 0;
    for (const d of ctx.drivers) {
      const summary = await service.driverCodSummary(
        ctx.manager.id,
        ctx.merchant.id,
        d.driver.id,
      );
      assert.equal(summary.totalCollectedMinor, d.collectedMinor, `${label} collected`);
      assert.equal(summary.totalHandedOverMinor, d.handedOverMinor, `${label} handed`);
      assert.equal(summary.totalAdjustmentsMinor, d.adjustmentsMinor, `${label} adjustments`);
      assert.equal(summary.totalDebtCollectedMinor, d.debtCollectedMinor, `${label} debt by driver`);
      assert.equal(
        summary.outstandingMinor,
        summary.totalCollectedMinor -
          summary.totalHandedOverMinor +
          summary.totalAdjustmentsMinor,
        `${label} outstanding identity`,
      );
      assert.equal(summary.outstandingMinor, outstandingOf(d));
      assert.ok(summary.outstandingMinor >= 0, `${label} outstanding >= 0`);
      for (const orderId of summary.ordersWithOutstanding) {
        assert.ok(ctx.orders.has(orderId), `${label} outstanding order is own tenant's`);
      }
      merchantOutstanding += summary.outstandingMinor;

      const handovers = await service.listCodHandovers(
        ctx.manager.id,
        ctx.merchant.id,
        d.driver.id,
      );
      assert.equal(
        handovers.reduce((s: number, h: any) => s + h.amountMinor, 0),
        d.handedOverMinor,
        `${label} handover ledger sum`,
      );
      for (const h of handovers) {
        assert.equal(h.merchantId, ctx.merchant.id);
        assert.equal(h.driverId, d.driver.id);
        assert.ok(Number.isInteger(h.amountMinor) && h.amountMinor > 0);
      }
      const adjustments = await service.listCashAdjustments(
        ctx.manager.id,
        ctx.merchant.id,
        d.driver.id,
      );
      assert.equal(
        adjustments.reduce((s: number, x: any) => s + x.amountMinor, 0),
        d.adjustmentsMinor,
        `${label} adjustment ledger sum`,
      );
      for (const adj of adjustments) {
        assert.equal(adj.merchantId, ctx.merchant.id);
        assert.equal(adj.driverId, d.driver.id);
        assert.equal(adj.magnitudeMinor, Math.abs(adj.amountMinor));
        assert.notEqual(adj.amountMinor, 0);
      }
      // Cross-tenant summary of this driver must reject.
      await assert.rejects(
        service.driverCodSummary(other.manager.id, other.merchant.id, d.driver.id),
        DomainError,
        `${label} cross-tenant summary`,
      );
    }

    // --- customer debt reconciliation ---
    const allDebts = await service.listCustomerDebts(
      ctx.manager.id,
      ctx.merchant.id,
      { onlyOutstanding: false },
    );
    const debtByOrder = new Map(allDebts.map((d: any) => [d.orderId, d]));
    let debtOutstandingTotal = 0;
    for (const shadow of ctx.orders.values()) {
      const debt = debtByOrder.get(shadow.id);
      if (shadow.originalDebtMinor === 0) {
        assert.equal(debt, undefined, `${label} no debt row without partial`);
        continue;
      }
      assert.ok(debt, `${label} debt row exists ${shadow.id}`);
      assert.equal(debt.originalDebtMinor, shadow.originalDebtMinor);
      assert.equal(debt.outstandingMinor, shadow.debtRemainingMinor);
      assert.ok(debt.outstandingMinor >= 0, `${label} debt >= 0`);
      assert.equal(
        debt.originalDebtMinor - debt.debtCollectedMinor - debt.writtenOffMinor,
        debt.outstandingMinor,
        `${label} debt identity`,
      );
      assert.equal(
        debt.expectedMinor,
        debt.collectedAtDeliveryMinor + debt.originalDebtMinor,
      );
      debtOutstandingTotal += debt.outstandingMinor;
    }
    const openDebts = await service.listCustomerDebts(
      ctx.manager.id,
      ctx.merchant.id,
    );
    for (const debt of openDebts) {
      assert.ok(debt.outstandingMinor > 0);
      assert.ok(ctx.orders.has(debt.orderId), `${label} debt isolation`);
    }
    assert.equal(
      openDebts.reduce((s: number, d: any) => s + d.outstandingMinor, 0),
      debtOutstandingTotal,
    );

    // --- returns ---
    const returns = await service.listReturns(ctx.manager.id, ctx.merchant.id);
    assert.equal(returns.length, ctx.returnRecordCount, `${label} return count`);
    for (const r of returns) {
      assert.equal(r.merchantId, ctx.merchant.id);
      assert.equal(ctx.orders.get(r.orderId)?.status, "returned");
    }
    const returnedOrderIds = [...ctx.orders.values()]
      .filter((o) => o.status === "returned")
      .map((o) => o.id);
    assert.deepEqual(
      new Set(returns.map((r: any) => r.orderId)),
      new Set(returnedOrderIds),
      `${label} returned <=> one return record`,
    );
    const pending = await service.listPendingReturns(
      ctx.manager.id,
      ctx.merchant.id,
    );
    assert.equal(pending.length, ctx.pendingReturns.length);

    // --- settlement export reconciles and stays in-tenant ---
    const rows = await service.exportSettlements(ctx.manager.id, ctx.merchant.id);
    const ownDriverIds = new Set(ctx.drivers.map((d) => d.driver.id));
    const byType = (type: string) => rows.filter((r: any) => r.recordType === type);
    for (const row of rows) {
      if (row.driverId !== null) assert.ok(ownDriverIds.has(row.driverId));
      if (row.orderId !== null) assert.ok(ctx.orders.has(row.orderId));
    }
    const collectionRows = byType("collection");
    const deliveredShadows = [...ctx.orders.values()].filter(
      (o) => o.status === "delivered",
    );
    assert.equal(collectionRows.length, deliveredShadows.length, `${label} one collection per delivery`);
    assert.equal(
      new Set(collectionRows.map((r: any) => r.orderId)).size,
      collectionRows.length,
      `${label} no double COD collection`,
    );
    for (const row of collectionRows) {
      const shadow = ctx.orders.get(row.orderId)!;
      assert.equal(row.expectedMinor, shadow.codMinor);
      assert.equal(row.collectedMinor, shadow.deliveredCollectedMinor);
      assert.equal(row.outstandingMinor, shadow.originalDebtMinor);
      assert.equal(row.driverId, shadow.deliveredByDriverId);
    }
    assert.equal(
      byType("handover").reduce((s: number, r: any) => s + r.amountMinor, 0),
      ctx.drivers.reduce((s, d) => s + d.handedOverMinor, 0),
    );
    assert.equal(
      byType("adjustment").reduce((s: number, r: any) => s + r.amountMinor, 0),
      ctx.drivers.reduce((s, d) => s + d.adjustmentsMinor, 0),
    );
    assert.equal(
      byType("debt_collection").reduce((s: number, r: any) => s + r.amountMinor, 0),
      ctx.debtByDriverMinor + ctx.debtDirectMinor,
    );
    assert.equal(
      byType("debt_write_off").reduce((s: number, r: any) => s + r.amountMinor, 0),
      ctx.debtWrittenOffMinor,
    );

    // --- daily report reconciles with shadow + driver summaries ---
    const report = await service.dailyReport(
      ctx.manager.id,
      ctx.merchant.id,
      REPORT_DATE,
    );
    assert.equal(report.ordersCreated, ctx.orders.size, `${label} report created`);
    assert.equal(report.delivered, deliveredShadows.length, `${label} report delivered`);
    assert.equal(report.failed, ctx.failedEver.size, `${label} report failed`);
    assert.equal(report.returned, ctx.returnedEver.size, `${label} report returned`);
    assert.equal(report.cancelled, ctx.cancelledEver.size, `${label} report cancelled`);
    assert.equal(
      report.codCollectedMinor,
      ctx.deliveryCollectedMinor + ctx.debtByDriverMinor,
      `${label} report codCollected`,
    );
    assert.equal(
      report.codHandedOverMinor,
      ctx.drivers.reduce((s, d) => s + d.handedOverMinor, 0),
    );
    assert.equal(
      report.codAdjustmentsMinor,
      ctx.drivers.reduce((s, d) => s + d.adjustmentsMinor, 0),
    );
    assert.equal(report.codOutstandingMinor, merchantOutstanding, `${label} report outstanding = sum of drivers`);
    assert.equal(
      report.codOutstandingMinor,
      report.codCollectedMinor - report.codHandedOverMinor + report.codAdjustmentsMinor,
      `${label} report outstanding identity`,
    );
    assert.ok(report.codOutstandingMinor >= 0);
    assert.equal(report.debtCollectedMinor, ctx.debtByDriverMinor + ctx.debtDirectMinor);
    assert.equal(report.debtCollectedByDriverMinor, ctx.debtByDriverMinor);
    assert.equal(report.debtCollectedDirectMinor, ctx.debtDirectMinor);
    assert.equal(report.debtWrittenOffMinor, ctx.debtWrittenOffMinor);
    assert.equal(report.customerDebtOutstandingMinor, debtOutstandingTotal);
    assert.ok(report.customerDebtOutstandingMinor >= 0);
    assert.equal(report.pendingReturns, ctx.pendingReturns.length);
    assert.equal(report.drivers.length, ctx.drivers.length);
    for (const stats of report.drivers) {
      const d = driverShadow(ctx, stats.driverId);
      assert.equal(stats.deliveredCount, d.deliveredCount, `${label} report driver delivered`);
      assert.equal(stats.collectedMinor, d.collectedMinor, `${label} report driver collected`);
      assert.equal(stats.adjustmentsMinor, d.adjustmentsMinor, `${label} report driver adjustments`);
    }
  }

  // Order id sets are disjoint across tenants; audit chain verifies.
  const aIds = new Set(a.orders.keys());
  for (const id of b.orders.keys()) assert.ok(!aIds.has(id));
  for (const ctx of world.merchants) {
    const verification = await service.verifyAuditChain(
      ctx.manager.id,
      ctx.merchant.id,
    );
    assert.equal(verification.valid, true, "audit chain valid");
    assert.equal(verification.brokenEntryId, null);
  }
}

function canonical(world: World): unknown {
  return world.merchants.map((ctx) => ({
    orders: [...ctx.orders.values()]
      .map((o) => [o.status, o.codMinor, o.debtRemainingMinor])
      .sort(),
    drivers: ctx.drivers.map((d) => [
      d.collectedMinor,
      d.handedOverMinor,
      d.adjustmentsMinor,
      outstandingOf(d),
      d.deliveredCount,
    ]),
    totals: [
      ctx.deliveryCollectedMinor,
      ctx.debtByDriverMinor,
      ctx.debtDirectMinor,
      ctx.debtWrittenOffMinor,
      ctx.returnRecordCount,
      ctx.pendingReturns.length,
    ],
  }));
}

for (const seed of SEEDS) {
  test(`wave4 property: seed ${seed} random sequence preserves money/tenant/status invariants`, async (t) => {
    let world: World | undefined;
    try {
      world = await runSequence(seed, OPS_PER_SEQUENCE);
      await assertInvariants(world);
    } catch (error) {
      // Full reproduction: seed + every operation and its outcome.
      throw new Error(
        `property failure seed=${seed}\n${String(error)}\n` +
          `trace:\n${world?.trace.join("\n") ?? "(setup failed)"}`,
        { cause: error },
      );
    }
    const successes = Object.entries(world.stats)
      .filter(([k]) => k.endsWith(":ok"))
      .reduce((s, [, v]) => s + v, 0);
    const rejections = Object.entries(world.stats)
      .filter(([k]) => k.endsWith(":rejected"))
      .reduce((s, [, v]) => s + v, 0);
    t.diagnostic(
      `seed=${seed} ops=${OPS_PER_SEQUENCE} successes=${successes} ` +
        `rejections=${rejections} stats=${JSON.stringify(world.stats)}`,
    );
    // The sequence must actually exercise the system, not vacuously pass.
    assert.ok(successes >= 25, `seed ${seed}: enough successful ops`);
    assert.ok(rejections >= 3, `seed ${seed}: invalid ops were rejected`);
    assert.ok(
      (world.stats["deliver:ok"] ?? 0) >= 2,
      `seed ${seed}: at least two deliveries`,
    );
  });
}

test("wave4 property: same seed replays to identical shadow state (deterministic PRNG)", async () => {
  const first = await runSequence(424242, 48);
  await assertInvariants(first);
  const second = await runSequence(424242, 48);
  await assertInvariants(second);
  assert.deepEqual(canonical(second), canonical(first));
  assert.deepEqual(second.stats, first.stats);
  // PRNG itself: fixed expected prefix for seed 42.
  const rng = mulberry32(42);
  assert.deepEqual(
    [rng(), rng(), rng()].map((x) => Math.round(x * 1e9)),
    [601103752, 448290559, 852465793],
  );
});
