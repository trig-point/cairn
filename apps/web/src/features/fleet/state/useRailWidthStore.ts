import { create } from "zustand";
import type { StoreApi, UseBoundStore } from "zustand";

import {
  clampRailWidth,
  railWidthBounds,
  readStoredRailWidth,
  writeRailWidth,
  type RailWidthStorage,
} from "../../../shared/railWidth.ts";

export interface RailWidthState {
  width: number;
  setWidth: (width: number) => void;
  resetWidth: () => void;
}

export interface RailWidthControls {
  readonly width: number;
  readonly setWidth: (width: number) => void;
  readonly resetWidth: () => void;
}

// The storage seam keeps the store testable without a browser and falls back
// to the default width if localStorage throws or is absent.
export function createRailWidthStore(
  storage?: RailWidthStorage,
): UseBoundStore<StoreApi<RailWidthState>> {
  return create<RailWidthState>((set) => ({
    width: readStoredRailWidth(storage),
    setWidth: (width) => {
      const clampedWidth = clampRailWidth(width);
      writeRailWidth(clampedWidth, storage);
      set({ width: clampedWidth });
    },
    resetWidth: () => {
      writeRailWidth(railWidthBounds.default, storage);
      set({ width: railWidthBounds.default });
    },
  }));
}

const useRailWidthStore = createRailWidthStore();

export function useRailWidthControls(): RailWidthControls {
  const width = useRailWidthStore((state) => state.width);
  const setWidth = useRailWidthStore((state) => state.setWidth);
  const resetWidth = useRailWidthStore((state) => state.resetWidth);
  return { width, setWidth, resetWidth };
}
