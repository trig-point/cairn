import {useCallback, useEffect, useState} from "react";

/*
 * Reader body font-size preference (C18.3v).
 *
 * The Markdown body in `markdown-view.tsx` sizes itself off the single
 * CSS custom property `--reader-font-size` (set on <html>); every child
 * rule there is `em`-relative, so one variable scales the whole reading
 * surface proportionally without touching app chrome. The DEFAULT
 * (0.875rem) is exactly Tailwind's old `text-sm` base, so an unset
 * preference renders pixel-identical to the pre-C18.3v reader.
 *
 * Persisted in localStorage (mirrors next-themes' client-pref model);
 * deliberately NOT in the store / data.json, this is a per-machine view
 * preference, not synced config, and keeps it decoupled from the C27
 * shared-core extraction.
 */

const READER_FONT_KEY = "aidb-hub:reader-font-rem";
/** == Tailwind `text-sm`; unset preference == old look. */
const READER_FONT_DEFAULT = 0.875;
const READER_FONT_MIN = 0.8125;
const READER_FONT_MAX = 1.5;
/** ~1px at a 16px root; one A−/A+ press. */
const READER_FONT_STEP = 0.0625;

function clamp(rem: number): number {
	if (Number.isNaN(rem)) return READER_FONT_DEFAULT;
	return Math.min(READER_FONT_MAX, Math.max(READER_FONT_MIN, rem));
}

function readStored(): number {
	if (typeof window === "undefined") return READER_FONT_DEFAULT;
	const raw = window.localStorage.getItem(READER_FONT_KEY);
	if (raw == null) return READER_FONT_DEFAULT;
	return clamp(Number.parseFloat(raw));
}

function applyToDocument(rem: number): void {
	if (typeof document === "undefined") return;
	document.documentElement.style.setProperty(
		"--reader-font-size",
		`${rem}rem`,
	);
}

export function useReaderFontSize() {
	const [rem, setRemState] = useState<number>(readStored);

	// Keep <html> and localStorage in lockstep with state. Runs on mount
	// too, so the var is present before the reader first paints.
	useEffect(() => {
		applyToDocument(rem);
		if (typeof window !== "undefined") {
			window.localStorage.setItem(READER_FONT_KEY, String(rem));
		}
	}, [rem]);

	const setRem = useCallback((next: number) => {
		setRemState(clamp(next));
	}, []);

	const increase = useCallback(() => {
		setRemState((current) => clamp(current + READER_FONT_STEP));
	}, []);

	const decrease = useCallback(() => {
		setRemState((current) => clamp(current - READER_FONT_STEP));
	}, []);

	const reset = useCallback(() => {
		setRemState(READER_FONT_DEFAULT);
	}, []);

	return {
		rem,
		setRem,
		increase,
		decrease,
		reset,
		isDefault: rem === READER_FONT_DEFAULT,
		canIncrease: rem < READER_FONT_MAX,
		canDecrease: rem > READER_FONT_MIN,
	};
}
