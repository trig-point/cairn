import type { ParsedDoc, TypeSuffix } from "../core/index.ts";

export interface CorpusListingEntryLike {
	relativePath: string;
	title: string;
	kind: string;
	modifiedAt: string;
}
const TYPE_SUFFIXES = new Set<TypeSuffix>([
	"plan",
	"notes",
	"investigation",
	"analysis",
	"research",
	"proposal",
	"guide",
	"pr-review",
	"postmortem",
	"runbook",
	"logbook",
	"orchestration-report",
	"transcript",
	"incident-live",
	"none",
]);
function basenameForPath(relativePath: string): string {
	return relativePath.slice(relativePath.lastIndexOf("/") + 1);
}
function suffixForKind(kind: string): TypeSuffix {
	return TYPE_SUFFIXES.has(kind as TypeSuffix) ? (kind as TypeSuffix) : "none";
}
export function mapCorpusListingEntry(entry: CorpusListingEntryLike): ParsedDoc {
	const basename = basenameForPath(entry.relativePath);
	const modifiedAt = Date.parse(entry.modifiedAt);
	return {
		path: entry.relativePath,
		basename,
		h1: entry.title || null,
		suffix: suffixForKind(entry.kind),
		jiraKeys: [],
		mtimeMs: Number.isFinite(modifiedAt) ? modifiedAt : 0,
	};
}

function sameFieldValue(left: unknown, right: unknown): boolean {
	if (Array.isArray(left) && Array.isArray(right)) {
		return left.length === right.length
			&& left.every((element: unknown, elementIndex) => Object.is(element, right[elementIndex]));
	}
	return Object.is(left, right);
}

/**
 * True when two mapped listings hold the same documents in the same order with every field
 * equal, so the store can keep the earlier array and nothing keyed on its identity recomputes.
 * Every own field is compared, so a field added to ParsedDoc later is compared too.
 */
export function sameParsedDocuments(
	left: ReadonlyArray<ParsedDoc>,
	right: ReadonlyArray<ParsedDoc>,
): boolean {
	if (left.length !== right.length) return false;
	for (let documentIndex = 0; documentIndex < left.length; documentIndex++) {
		const leftDoc = left[documentIndex];
		const rightDoc = right[documentIndex];
		if (leftDoc === undefined || rightDoc === undefined) return false;
		const leftFields = Object.entries(leftDoc);
		const rightFields = new Map<string, unknown>(Object.entries(rightDoc));
		if (leftFields.length !== rightFields.size) return false;
		for (const [key, value] of leftFields) {
			if (!rightFields.has(key) || !sameFieldValue(value, rightFields.get(key))) return false;
		}
	}
	return true;
}
