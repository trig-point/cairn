import assert from "node:assert/strict";
import test from "node:test";

import { webConfig } from "../src/app/config.ts";
import { createRailWidthStore } from "../src/features/fleet/state/useRailWidthStore.ts";
import {
  railWidthBounds,
  readStoredRailWidth,
  type RailWidthStorage,
} from "../src/shared/railWidth.ts";

class RecordingStorage implements RailWidthStorage {
  public readonly writes: string[] = [];
  private readonly entries = new Map<string, string>();

  public constructor(initialEntries: Readonly<Record<string, string>> = {}) {
    for (const [entryKey, entryValue] of Object.entries(initialEntries)) {
      this.entries.set(entryKey, entryValue);
    }
  }

  public getItem(key: string): string | null {
    return this.entries.get(key) ?? null;
  }

  public setItem(key: string, value: string): void {
    this.entries.set(key, value);
    this.writes.push(`${key}=${value}`);
  }
}


void test("the rail width store clamps, persists, and resets", () => {
  const storage = new RecordingStorage({ [webConfig.railWidthStorageKey]: "260" });
  const store = createRailWidthStore(storage);
  assert.equal(store.getState().width, 260);

  store.getState().setWidth(railWidthBounds.maximum + 200);
  assert.equal(store.getState().width, railWidthBounds.maximum);
  assert.equal(readStoredRailWidth(storage), railWidthBounds.maximum);

  store.getState().setWidth(railWidthBounds.minimum - 200);
  assert.equal(store.getState().width, railWidthBounds.minimum);

  store.getState().resetWidth();
  assert.equal(store.getState().width, railWidthBounds.default);
  assert.equal(readStoredRailWidth(storage), railWidthBounds.default);
});
