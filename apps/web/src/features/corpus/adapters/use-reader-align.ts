import {useCallback, useEffect, useState} from "react";

/*
 * Reader content-alignment preference (C18.6v / CAI-96).
 *
 * The Markdown reader centers its ~78ch measure with `mx-auto`
 * (markdown-view.tsx). Some readers prefer the column flush-left against
 * the panel. This is a per-machine VIEW preference, persisted in
 * localStorage, mirroring use-reader-font-size (deliberately NOT the store /
 * data.json, so it stays decoupled from synced config). The DEFAULT is
 * "centered", so an unset preference renders identically to pre-CAI-96.
 */

const READER_ALIGN_KEY = "aidb-hub:reader-align";

export type ReaderAlign = "centered" | "left";

/** Unset preference == the old centered look. */
const READER_ALIGN_DEFAULT: ReaderAlign = "centered";

function readStored(): ReaderAlign {
	if (typeof window === "undefined") return READER_ALIGN_DEFAULT;
	return window.localStorage.getItem(READER_ALIGN_KEY) === "left"
		? "left"
		: READER_ALIGN_DEFAULT;
}

export function useReaderAlign() {
	const [align, setAlignState] = useState<ReaderAlign>(readStored);

	// Persist on change (and on mount, so the value is stable before the
	// reader first consumes it).
	useEffect(() => {
		if (typeof window !== "undefined") {
			window.localStorage.setItem(READER_ALIGN_KEY, align);
		}
	}, [align]);

	const setAlign = useCallback((next: ReaderAlign) => {
		setAlignState(next);
	}, []);

	return {align, setAlign, isDefault: align === READER_ALIGN_DEFAULT};
}
