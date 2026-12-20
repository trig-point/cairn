import {useEffect, useState} from "react";

/*
 * Returns a copy of `value` that only updates after it has stopped changing
 * for `delayMs`. Used to keep an input responsive while an expensive
 * derivation (e.g. the BM25 search ranking in aidb-view, CAI-163) runs on a
 * trailing edge instead of on every keystroke.
 *
 * The leading value is passed through immediately on mount (no initial delay),
 * so first paint is never blank. Each new `value` resets the timer; only the
 * last value in a burst wins.
 */
export function useDebouncedValue<T>(value: T, delayMs: number): T {
	const [debounced, setDebounced] = useState(value);

	useEffect(() => {
		const id = setTimeout(() => setDebounced(value), delayMs);
		return () => clearTimeout(id);
	}, [value, delayMs]);

	return debounced;
}
