import assert from "node:assert/strict";
import test from "node:test";

import fc from "fast-check";

import { webConfig } from "../src/app/config.ts";
import { createRailWidthStore } from "../src/features/fleet/state/useRailWidthStore.ts";
import {
  railWidthBounds,
  railWidthFromDrag,
  railWidthKeyDelta,
  readStoredRailWidth,
  type RailWidthStorage,
} from "../src/shared/railWidth.ts";

const propertyRunCount = 250;

type RailWidthOperation =
  | { readonly kind: "set"; readonly width: number }
  | { readonly kind: "drag"; readonly startClientX: number; readonly currentClientX: number }
  | { readonly kind: "key"; readonly key: string; readonly hasLargeStepModifier: boolean }
  | { readonly kind: "reset" };

class MemoryStorage implements RailWidthStorage {
  private readonly entries = new Map<string, string>();

  public getItem(key: string): string | null {
    return this.entries.get(key) ?? null;
  }

  public setItem(key: string, value: string): void {
    this.entries.set(key, value);
  }
}

const railWidthOperationArbitrary: fc.Arbitrary<RailWidthOperation> = fc.oneof(
  fc.integer({ min: -4_000, max: 4_000 }).map((width): RailWidthOperation => ({
    kind: "set",
    width,
  })),
  fc.record({
    startClientX: fc.integer({ min: 0, max: 2_000 }),
    currentClientX: fc.integer({ min: -2_000, max: 4_000 }),
  }).map(({ startClientX, currentClientX }): RailWidthOperation => ({
    kind: "drag",
    startClientX,
    currentClientX,
  })),
  fc.record({
    key: fc.constantFrom("ArrowLeft", "ArrowRight", "ArrowUp", "Home", "Enter"),
    hasLargeStepModifier: fc.boolean(),
  }).map(({ key, hasLargeStepModifier }): RailWidthOperation => ({
    kind: "key",
    key,
    hasLargeStepModifier,
  })),
  fc.constant<RailWidthOperation>({ kind: "reset" }),
);

void test("any sequence of rail width operations stays inside the clamp", () => {
  fc.assert(
    fc.property(
      fc.array(railWidthOperationArbitrary, { minLength: 1, maxLength: 40 }),
      (operations) => {
        const storage = new MemoryStorage();
        const store = createRailWidthStore(storage);

        for (const operation of operations) {
          const currentWidth = store.getState().width;
          if (operation.kind === "set") {
            store.getState().setWidth(operation.width);
          } else if (operation.kind === "drag") {
            store.getState().setWidth(
              railWidthFromDrag(currentWidth, operation.startClientX, operation.currentClientX),
            );
          } else if (operation.kind === "key") {
            const widthDelta = railWidthKeyDelta(operation.key, operation.hasLargeStepModifier);
            if (widthDelta !== null) {
              store.getState().setWidth(currentWidth + widthDelta);
            }
          } else {
            store.getState().resetWidth();
          }

          const settledWidth = store.getState().width;
          assert.ok(settledWidth >= railWidthBounds.minimum);
          assert.ok(settledWidth <= railWidthBounds.maximum);
          assert.equal(Number.isInteger(settledWidth), true);
          if (operation.kind === "reset") {
            assert.equal(settledWidth, railWidthBounds.default);
          }
        }

        const finalWidth = store.getState().width;
        const wroteAWidth = storage.getItem(webConfig.railWidthStorageKey) !== null;
        assert.equal(readStoredRailWidth(storage), wroteAWidth ? finalWidth : railWidthBounds.default);
        store.getState().resetWidth();
        assert.equal(store.getState().width, railWidthBounds.default);
      },
    ),
    { numRuns: propertyRunCount },
  );
});
