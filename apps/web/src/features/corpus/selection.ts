/*
 * C40 - pure selection-toggle logic for the AIDB Docs multi-select. Extracted
 * from the view so the range-select arithmetic (the off-by-one-prone part) has
 * a unit-tested contract instead of living inline in an effect.
 */

/**
 * Compute the next selection set from a row toggle.
 *
 * - `shiftKey` with a valid `anchor`: select the contiguous range between the
 *   anchor and `index` over the CURRENT `paths` order (inclusive, either
 *   direction) - additive, never deselects. Mirrors Finder/list range-select.
 * - otherwise: toggle the single row at `index`.
 *
 * Returns a NEW set (never mutates `prev`). Out-of-range indices are ignored.
 */
export function applySelectionToggle(
	prev: ReadonlySet<string>,
	paths: readonly string[],
	index: number,
	anchor: number | null,
	shiftKey: boolean,
): Set<string> {
	const next = new Set(prev);
	if (shiftKey && anchor !== null) {
		const [lo, hi] = anchor < index ? [anchor, index] : [index, anchor];
		for (let i = lo; i <= hi; i++) {
			const path = paths[i];
			if (path) next.add(path);
		}
		return next;
	}
	const path = paths[index];
	if (path) {
		if (next.has(path)) next.delete(path);
		else next.add(path);
	}
	return next;
}
