import {
	type NewTabGesture,
} from "./keybind-actions.ts";

function isMacPlatform(): boolean {
	if (typeof navigator === "undefined") return true; // tests / SSR, assume mac
	return /Mac|iPhone|iPad/.test(navigator.platform || navigator.userAgent);
}

/** The modifier-key flags carried by both MouseEvent and KeyboardEvent,
 *  the common shape `matchesNewTabGesture` needs (so one matcher serves the
 *  click path and the focused-row Enter path). */
export interface ModifierFlags {
	altKey: boolean;
	metaKey: boolean;
	ctrlKey: boolean;
	shiftKey: boolean;
}

/**
 * CAI-100 (E0 D2): does this click / keydown carry the configured "open in a
 * new tab" modifier gesture? Exact match on all four flags so the gesture
 * stays distinct from a plain click and from C40 multi-select chords.
 *
 * `mod` (the platform command key) is ⌘ on macOS, Ctrl elsewhere; the "ctrl"
 * preset means the *physical* Control key, which on macOS is distinct from ⌘.
 * "middle-only" has no keyboard / left-click chord, middle-click is handled
 * separately and is always on: so it never matches here.
 */
export function matchesNewTabGesture(
	e: ModifierFlags,
	gesture: NewTabGesture,
	isMac = isMacPlatform(),
): boolean {
	const mod = isMac ? e.metaKey : e.ctrlKey;
	switch (gesture) {
		case "alt":
			return e.altKey && !e.shiftKey && !e.metaKey && !e.ctrlKey;
		case "cmd-alt":
			// ⌘⌥ on mac (meta+alt, no physical ctrl); Ctrl+Alt elsewhere.
			return mod && e.altKey && !e.shiftKey && (isMac ? !e.ctrlKey : !e.metaKey);
		case "ctrl":
			// Physical Control key: macOS ONLY. On macOS ⌃ is distinct from the
			// ⌘ command modifier, so it's free for new-tab. On Windows/Linux
			// `ctrlKey` IS the platform command modifier and is already the C40
			// multi-select toggle (doc-row.tsx), a "ctrl" new-tab gesture there
			// would steal Ctrl+click / Ctrl+Enter from multi-select. So this
			// gesture has no left-click/Enter chord off-mac. Devin (PR 118).
			return isMac && e.ctrlKey && !e.shiftKey && !e.altKey && !e.metaKey;
		case "middle-only":
			return false;
	}
}
