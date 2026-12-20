import type {ViewId} from "./views.ts";

/**
 * A resolved chord. `key` is the raw `KeyboardEvent.key` value. `mod` means
 * the platform command modifier: ⌘ on macOS, Ctrl elsewhere. `shift`/`alt`
 * are matched exactly (absent ⇒ must be up), so ⌘J and ⌘⇧J are distinct.
 */
export interface KeyCombo {
	key: string;
	mod?: boolean;
	shift?: boolean;
	alt?: boolean;
}

type SingletonActionId =
	| "shell.openJournal"
	| "shell.openPalette"
	| "topic.reorderUp"
	| "topic.reorderDown"
	| "topic.reorderHome"
	| "topic.reorderEnd"
	| "journal.submit"
	| "workspaceTab.close"
	| "workspaceTab.prev"
	| "workspaceTab.next"
	| "workspaceTab.newFromEmpty"
	| "debugConsole.toggle";

type ViewSwitchActionId = `shell.switchView.${ViewId}`;
export type ActionId = SingletonActionId | ViewSwitchActionId;

/** Doc-row left-click target (C33 Behavior section). `reader` is the
 *  shipped default; the right-click ContextMenu always exposes all four. */
export type DocRowPrimaryAction = "reader" | "sheet" | "editor" | "launch";

/*
 * CAI-100 (E0 D2): the modifier gesture that turns a left-click / focused-row
 * Enter into "open in a NEW background tab" (D1 hardcoded this as ⌥). C33's
 * KeyCombo machinery models a base KEY + modifiers; a new-tab gesture is
 * modifier-ONLY (no base key) and also has a mouse-button axis, so it gets its
 * own small preset enum rather than overloading ActionId/KeyCombo.
 *
 *   - "alt"          ⌥ + click / ⌥Enter           (D1 default)
 *   - "cmd-alt"      ⌘⌥ + click / ⌘⌥Enter          (frees bare ⌥ for other use)
 *   - "ctrl"         ⌃ + click / ⌃Enter            (physical Control, distinct
 *                    from the ⌘ command modifier on macOS)
 *   - "middle-only"  no keyboard/left-click chord, middle-click only
 *
 * Bare ⌘ / ⇧ / ⌃-alone on a *selectable* doc row are reserved for C40
 * multi-select (F3), which is why the presets are ⌥ / ⌘⌥ / ⌃, never plain ⌘
 * or ⇧. Middle-click ALWAYS opens a new tab regardless of this setting
 * (browser parity); this only governs the left-click / keyboard chord.
 */
export type NewTabGesture = "alt" | "cmd-alt" | "ctrl" | "middle-only";

export const DEFAULT_NEW_TAB_GESTURE: NewTabGesture = "alt";
