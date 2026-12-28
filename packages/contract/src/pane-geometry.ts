/**
 * Pane geometry bounds and the viewer-resize debounce. A leaf module with no dependencies because
 * the message table reaches it from the browser bundle, where the zod-bearing config schema cannot
 * follow: zod imports node:util, which vite externalizes and the page cannot call.
 * `@cairn/contract/config` re-exports these, so they still resolve through the config module.
 */

/** The ceiling is the u16 the daemon's own wire carries; the floor is one cell. */
export const MIN_PANE_RESIZE_DIMENSION = 1;
export const MAX_PANE_RESIZE_DIMENSION = 65_535;

/**
 * Trailing debounce before a viewer's fitted size reaches the daemon. herdr applies a client
 * resize to the shared pty with no debounce of its own, and repeated resize-reflow has lost
 * scrollback in agent TUIs (herdrdev/herdr#2665), so this is a guard rather than a nicety.
 */
export const PANE_RESIZE_DEBOUNCE_MS = 250;

/**
 * How a resize is confirmed after its control connection closes. The daemon can restore a sole
 * shell client's size a few milliseconds after the close, so the pane's rows are re-read every
 * interval across the window and any disagreement settles the resize as reverted. The interval is
 * the measured close latency (56 ms, Windows host 2026-09-24); the window covers herdr's 250 ms idle
 * loop poll (headless.rs:174) plus one interval.
 */
export const PANE_RESIZE_CONFIRM_INTERVAL_MS = 60;
export const PANE_RESIZE_CONFIRM_WINDOW_MS = 300;

/** The size a pane keeps when its agent is set to keep one. */
export const PINNED_PANE_SIZE = { columns: 120, rows: 40 } as const;

export const PINNED_SIZE_STATES = ["off", "kept", "setting", "cannot-keep"] as const;
export type PinnedSizeState = (typeof PINNED_SIZE_STATES)[number];
