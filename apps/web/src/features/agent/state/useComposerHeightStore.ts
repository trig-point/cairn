import { useSyncExternalStore } from "react";
import { create } from "zustand";
import type { StoreApi, UseBoundStore } from "zustand";

import {
  clampComposerHeight,
  composerHeightBounds,
  composerHeightMaximum,
  readStoredComposerHeight,
  writeComposerHeight,
} from "../composerHeight.ts";
import type { IntegerStorage } from "../../../shared/storedInteger.ts";

interface ComposerHeightState {
  height: number;
  setHeight: (height: number, maximum: number) => void;
  resetHeight: () => void;
}

export interface ComposerHeightControls {
  /** The stored height, capped to the room the page has for it now. */
  readonly height: number;
  readonly maximum: number;
  readonly setHeight: (height: number) => void;
  readonly resetHeight: () => void;
}

function createComposerHeightStore(
  storage?: IntegerStorage,
): UseBoundStore<StoreApi<ComposerHeightState>> {
  return create<ComposerHeightState>((set) => ({
    height: readStoredComposerHeight(storage),
    setHeight: (height, maximum) => {
      const clampedHeight = clampComposerHeight(height, maximum);
      writeComposerHeight(clampedHeight, storage);
      set({ height: clampedHeight });
    },
    resetHeight: () => {
      writeComposerHeight(composerHeightBounds.default, storage);
      set({ height: composerHeightBounds.default });
    },
  }));
}

const useComposerHeightStore = createComposerHeightStore();

function subscribeToViewportHeight(onChange: () => void): () => void {
  window.addEventListener("resize", onChange);
  return () => window.removeEventListener("resize", onChange);
}

function readViewportHeight(): number | undefined {
  return typeof window === "undefined" ? undefined : window.innerHeight;
}

/**
 * The stored height is what the operator chose; only the applied height is capped,
 * so it comes back when the room does. `layoutRoom` is undefined until measured.
 */
export function useComposerHeightControls(layoutRoom: number | undefined): ComposerHeightControls {
  const storedHeight = useComposerHeightStore((state) => state.height);
  const storeHeight = useComposerHeightStore((state) => state.setHeight);
  const resetHeight = useComposerHeightStore((state) => state.resetHeight);
  const viewportHeight = useSyncExternalStore(subscribeToViewportHeight, readViewportHeight, () => undefined);
  const maximum = composerHeightMaximum(viewportHeight, layoutRoom);
  return {
    height: clampComposerHeight(storedHeight, maximum),
    maximum,
    setHeight: (height) => storeHeight(height, maximum),
    resetHeight,
  };
}
