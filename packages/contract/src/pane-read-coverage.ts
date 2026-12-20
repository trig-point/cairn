/**
 * What a recent read proves about the rows a pane holds (CAI-2134). A leaf module because the
 * browser's message table and the connector's uplink wire both name these values.
 *
 * - `complete`: herdr stopped short of the request with more rows than the screen held before
 *   and after the read, so the reply is every row herdr holds for the pane.
 * - `limit-reached`: the reply filled the request, so older rows may exist; a pane holding exactly
 *   the requested count returns the same reply, so it never proves that they do.
 * - `screen-only`: the reply was no taller than the screen, which herdr 0.9.1 also returns at
 *   random for an agent pane holding more, so it cannot say whether older rows exist.
 * - `unconfirmed`: taller than the screen but short of the request, with a Cairn resize during the
 *   read or no screen height on one side of it, so completeness is not proven.
 */
export const PANE_READ_COVERAGES = ["complete", "limit-reached", "screen-only", "unconfirmed"] as const;

export type PaneReadCoverage = (typeof PANE_READ_COVERAGES)[number];

export function isPaneReadCoverage(value: unknown): value is PaneReadCoverage {
  return typeof value === "string" && (PANE_READ_COVERAGES as readonly string[]).includes(value);
}
