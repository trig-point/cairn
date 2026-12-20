import {getPrimaryEpic, type PreTicketEntry} from "./adapters/status-store.ts";
import type {JiraMirror} from "./adapters/jira-mirror.ts";
import {entryBucket} from "./filters.ts";

/*
 * Per-row "what state is this doc in" indicator. Drives the small chip
 * shown at the head of each collapsed doc-row. Replaces the dot-only
 * StatusDot from the initial C8 ship - Codex review found dot-only
 * unable to triage Pipeline / Jira state without opening the sheet,
 * AND under-served the dominant unclassified bucket (~70/115 docs).
 *
 * Design canvas verdict (claude-design 2026-05-10) accepted with one
 * modification: also show "Set status" inline for unclassified rows.
 *
 * Rule:
 *   - pipeline       → label = local status (Idea / Scoping / …)
 *   - promoted+key   → label = Jira mirror status if cached, else "Jira pending"
 *   - promoted+none  → label = "Link ticket"
 *   - unclassified   → label = "Set status"
 *   - library        → dot-only (Reference / Review / Postmortem / Guide is the
 *                      long tail, deliberately receding visually)
 *
 * Tones map to the existing accent / muted system; colors are routed
 * through `var(--accent)` etc. (no hardcoded oklch - see theming
 * guardrail in feedback_theming.md).
 */

export type IndicatorTone = "pipeline" | "promoted" | "unclassified" | "library";

export type RowIndicator =
	| {kind: "label"; text: string; tone: Exclude<IndicatorTone, "library">}
	| {kind: "dot"; tone: "library"};

export function rowIndicator(
	entry: PreTicketEntry | null,
	jiraMirror: JiraMirror,
): RowIndicator {
	const bucket = entryBucket(entry);

	if (bucket === "pipeline") {
		// entryBucket guarantees entry is non-null with a pipeline status here.
		return {kind: "label", text: entry?.status ?? "-", tone: "pipeline"};
	}

	if (bucket === "promoted") {
		const primary = getPrimaryEpic(entry);
		if (primary) {
			const mirrored = jiraMirror[primary.toUpperCase()]?.status;
			return {
				kind: "label",
				text: mirrored ?? "Jira pending",
				tone: "promoted",
			};
		}
		// Promoted-but-unlinked: the user hit Promote without (yet) attaching
		// a key. Surface the next action inline instead of leaving an opaque
		// chip.
		return {kind: "label", text: "Link ticket", tone: "promoted"};
	}

	if (bucket === "unclassified") {
		return {kind: "label", text: "Set status", tone: "unclassified"};
	}

	// Library - Reference / Review / Postmortem / Guide. Deliberately reduced
	// to a dot per Codex's "long tail and the noise bucket" framing - the row
	// stays scan-clean for the bulk of evergreen docs.
	return {kind: "dot", tone: "library"};
}
