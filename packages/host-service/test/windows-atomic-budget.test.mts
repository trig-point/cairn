import assert from "node:assert/strict";
import test from "node:test";
import fc from "fast-check";
import {
  budgetTransfer, nativeBounds, nodeBounds, requireBudgetTransfer, requireNativeBounds,
} from "../src/windows-atomic-budget.ts";

void test("budget transfer never recharges elapsed time", () => {
  const budgets = fc.record({
    runMs: fc.integer({ min: 2, max: 180_000 }), callerRemainingMs: fc.integer({ min: 2, max: 400_000 }), graceMs: fc.integer({ min: 4, max: 10_000 }),
    elapsed: fc.integer({ min: 0, max: 400_000 }), nativeOrigin: fc.integer({ min: 0, max: 2 ** 40 }), origin: fc.integer({ min: 0, max: 2 ** 40 }),
  });
  fc.assert(fc.property(budgets, ({ elapsed, nativeOrigin, origin, ...budget }) => {
    const bounds = nodeBounds(origin, budget);
    if (elapsed >= Math.min(30_000, budget.runMs, budget.callerRemainingMs)) return assert.throws(() => budgetTransfer(origin, origin + elapsed, budget), /remaining/u);
    const transfer = budgetTransfer(origin, origin + elapsed, budget);
    const native = nativeBounds(nativeOrigin, transfer);
    assert.ok(native.runUntil <= native.callerUntil);
    assert.ok(native.runUntil <= nativeOrigin + budget.runMs - elapsed);
    assert.ok(native.runUntil <= nativeOrigin + budget.callerRemainingMs - elapsed);
    assert.ok(native.bootstrapUntil <= native.runUntil);
    assert.equal(native.maxCleanupUntil, native.runUntil + budget.graceMs);
    assert.ok(bounds.armedUntil <= bounds.localHardUntil && bounds.localHardUntil === origin + Math.min(budget.runMs, budget.callerRemainingMs) + budget.graceMs);
  }));
  const transfer = budgetTransfer(1_000, 1_400, { runMs: 180_000, callerRemainingMs: 30_000, graceMs: 10_000 });
  assert.deepEqual(transfer, { runRemaining: 179_600, callerRemaining: 29_600, bootstrapRemaining: 29_600, graceMs: 10_000 });
  assert.deepEqual(nativeBounds(50_000, transfer), { callerUntil: 79_600, runUntil: 79_600, bootstrapUntil: 79_600, maxCleanupUntil: 89_600 });
  assert.throws(() => budgetTransfer(1_000, 999, { runMs: 10, callerRemainingMs: 10, graceMs: 4 }), /backwards/u);
});

void test("what budgetTransfer and nativeBounds produce is never refused by the wire limits", () => {
  const arbitrary = fc.record({
    runMs: fc.integer({ min: 2, max: 180_000 }), callerRemainingMs: fc.integer({ min: 2, max: 400_000 }), graceMs: fc.integer({ min: 4, max: 10_000 }),
    elapsed: fc.double({ min: 0, max: 30_000, noNaN: true }), origin: fc.double({ min: 0, max: 2 ** 40, noNaN: true }), nativeOrigin: fc.integer({ min: 0, max: 2 ** 40 }),
  });
  fc.assert(fc.property(arbitrary, ({ elapsed, origin, nativeOrigin, ...budget }) => {
    fc.pre(elapsed < Math.min(30_000, budget.runMs, budget.callerRemainingMs) - 1);
    const transfer = budgetTransfer(origin, origin + elapsed, budget);
    assert.deepEqual(requireBudgetTransfer(transfer), transfer);
    const native = { nativeOrigin, ...nativeBounds(nativeOrigin, transfer) };
    assert.deepEqual(requireNativeBounds(native), native);
  }));
});
