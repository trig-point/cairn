import { useSyncExternalStore } from "react";

const COARSE_POINTER_QUERY = "(pointer: coarse)";

function subscribeToCoarsePointer(onChange: () => void): () => void {
  if (typeof window.matchMedia !== "function") {
    return () => undefined;
  }
  const query = window.matchMedia(COARSE_POINTER_QUERY);
  query.addEventListener("change", onChange);
  return () => query.removeEventListener("change", onChange);
}

function readCoarsePointer(): boolean {
  return typeof window.matchMedia === "function" && window.matchMedia(COARSE_POINTER_QUERY).matches;
}

/** Whether the main pointer is a finger, following the `(pointer: coarse)` media query as it changes. */
export function useCoarsePointer(): boolean {
  return useSyncExternalStore(subscribeToCoarsePointer, readCoarsePointer, () => false);
}
