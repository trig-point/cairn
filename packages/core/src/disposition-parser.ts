import { parseDocument } from "yaml";

export interface DispositionEntry {
	id: string | null;
	/** Required: later readback matches recurrences by this key, so an entry
	 *  without one is unmatchable and must fail loudly rather than parse. */
	dedupe_key: string;
	type: string | null;
	state: string | null;
	route: string | null;
	priority: string | null;
	issue_subtype: string | null;
	target: string | null;
	owner: string | null;
	evidence: string[];
	replacement_text: string | null;
	rationale: string | null;
	revisit_when: string | null;
}

export type DispositionParseResult =
	| { status: "absent"; dispositions: []; parked: [] }
	| { status: "parsed"; dispositions: DispositionEntry[]; parked: DispositionEntry[] }
	| { status: "malformed"; error: string };

// The indent bound, the closing-length rule, the info-string rules, and the
// content-dedent rule are all CommonMark's, not ours. Both fence characters are
// legal; a backtick fence's info string may not contain a backtick, and a fence
// closes only on its own character.
const FENCE_LINE_PATTERN = /^( {0,3})(`{3,}|~{3,})(.*)$/u;
const YAML_INFO_PATTERN = /^ya?ml$/iu;
const COLLECTION_MARKER_PATTERN = /^(?:dispositions|parked):[\t ]*/mu;

interface FencedBlock {
	content: string;
	/** False when the fence was opened and the document ended before it closed.
	 *  Carried rather than dropped: an unterminated block that CLAIMS to hold
	 *  dispositions is a truncated document, which must not read as "no block". */
	terminated: boolean;
}

interface OpenFence {
	fenceChar: string;
	fenceLength: number;
	indentWidth: number;
	isYaml: boolean;
}

/** CommonMark removes up to the OPENER's indentation from each content line. */
function stripFenceIndent(line: string, indentWidth: number): string {
	let removed = 0;
	while (removed < indentWidth && line[removed] === " ") removed += 1;
	return line.slice(removed);
}

/** A backtick fence whose info string contains a backtick is not a fence at all
 *  (CommonMark); tilde fences have no such restriction. */
function openedFence(line: string): OpenFence | null {
	const fenceLine = FENCE_LINE_PATTERN.exec(line);
	if (fenceLine?.[1] === undefined || fenceLine[2] === undefined) return null;
	const fence = fenceLine[2];
	const infoString = (fenceLine[3] ?? "").trim();
	if (fence.startsWith("`") && infoString.includes("`")) return null;
	return {
		fenceChar: fence[0] ?? "`",
		fenceLength: fence.length,
		indentWidth: fenceLine[1].length,
		isYaml: YAML_INFO_PATTERN.test(infoString),
	};
}

/** Closes only on the opener's own character, at equal-or-greater length, with
 *  no info string. */
function closesFence(line: string, open: OpenFence): boolean {
	const fenceLine = FENCE_LINE_PATTERN.exec(line);
	if (fenceLine?.[2] === undefined) return false;
	return (
		fenceLine[2].startsWith(open.fenceChar) &&
		(fenceLine[3] ?? "").trim() === "" &&
		fenceLine[2].length >= open.fenceLength
	);
}

/** Line-aware scan over EVERY fence, not only yaml ones. A yaml-only scan reads
 *  a ```yaml example quoted inside some other fenced block as a live top-level
 *  block; tracking all openings keeps quoted examples as content. A closing
 *  fence carries no info string, so ```yaml inside an open fence never closes it. */
function fencedYamlBlocks(markdown: string): FencedBlock[] {
	const lines = markdown.split(/\r?\n/);
	const blocks: FencedBlock[] = [];
	let open: OpenFence | null = null;
	let collected: string[] = [];
	for (const line of lines) {
		if (open === null) {
			open = openedFence(line);
			if (open !== null) collected = [];
			continue;
		}
		if (closesFence(line, open)) {
			if (open.isYaml) blocks.push({content: collected.join("\n"), terminated: true});
			open = null;
			continue;
		}
		if (open.isYaml) collected.push(stripFenceIndent(line, open.indentWidth));
	}
	if (open !== null && open.isYaml) blocks.push({content: collected.join("\n"), terminated: false});
	return blocks;
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function requiredString(record: Record<string, unknown>, field: keyof DispositionEntry): string {
	const value = record[field];
	if (typeof value !== "string" || value.length === 0) {
		throw new TypeError(`Field ${field} must be a non-empty string`);
	}
	return value;
}

function nullableString(record: Record<string, unknown>, field: keyof DispositionEntry): string | null {
	const value = record[field];
	if (value === null || value === undefined) return null;
	if (typeof value !== "string") throw new TypeError(`Field ${field} must be a string or null`);
	return value;
}

/** Absent and null both mean no evidence: /logbook SKILL.md tells writers to omit
 *  the list when its run id and manifest path are unknown, and to write an
 *  inapplicable field as YAML null. A present value of the wrong type still throws. */
function evidenceList(record: Record<string, unknown>): string[] {
	const value = record.evidence;
	if (value === undefined || value === null) return [];
	if (!Array.isArray(value) || !value.every((item) => typeof item === "string")) {
		throw new TypeError("Field evidence must be an array of strings");
	}
	return value;
}

function dispositionEntry(value: unknown, collection: string, entryIndex: number): DispositionEntry {
	if (!isRecord(value)) throw new TypeError(`${collection}[${entryIndex}] must be an object`);
	return {
		id: nullableString(value, "id"),
		dedupe_key: requiredString(value, "dedupe_key"),
		type: nullableString(value, "type"),
		state: nullableString(value, "state"),
		route: nullableString(value, "route"),
		priority: nullableString(value, "priority"),
		issue_subtype: nullableString(value, "issue_subtype"),
		target: nullableString(value, "target"),
		owner: nullableString(value, "owner"),
		evidence: evidenceList(value),
		replacement_text: nullableString(value, "replacement_text"),
		rationale: nullableString(value, "rationale"),
		revisit_when: nullableString(value, "revisit_when"),
	};
}

function dispositionCollection(root: Record<string, unknown>, field: "dispositions" | "parked"): DispositionEntry[] {
	const value = root[field];
	if (!Array.isArray(value)) throw new TypeError(`Field ${field} must be an array`);
	return value.map((entry, entryIndex) => dispositionEntry(entry, field, entryIndex));
}

type BlockOutcome =
	| { kind: "parsed"; dispositions: DispositionEntry[]; parked: DispositionEntry[] }
	| { kind: "rejected"; error: string };

function parseOneBlock(yaml: string): BlockOutcome {
	try {
		const document = parseDocument(yaml);
		if (document.errors.length > 0) {
			return { kind: "rejected", error: `Invalid disposition YAML: ${document.errors[0]?.message}` };
		}
		const root: unknown = document.toJS();
		if (!isRecord(root)) return { kind: "rejected", error: "Disposition YAML must contain an object" };
		return {
			kind: "parsed",
			dispositions: dispositionCollection(root, "dispositions"),
			parked: dispositionCollection(root, "parked"),
		};
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		return { kind: "rejected", error: `Invalid disposition YAML: ${message}` };
	}
}

/** A logbook accumulates one disposition block per shift (the skill updates the
 *  same document rather than minting a new one), so EVERY marker-bearing block
 *  is parsed and the entries merged. Any block failing fails the whole parse:
 *  first-match-wins let a leading empty block silently shadow a broken later
 *  one, and dropping a bad block would lose a shift's decisions without a
 *  signal. */
export function parseDispositionBlock(markdown: string): DispositionParseResult {
	const candidates = fencedYamlBlocks(markdown).filter((block) =>
		COLLECTION_MARKER_PATTERN.test(block.content),
	);
	if (candidates.length === 0) return { status: "absent", dispositions: [], parked: [] };

	const dispositions: DispositionEntry[] = [];
	const parked: DispositionEntry[] = [];
	for (const [blockIndex, block] of candidates.entries()) {
		const blockLabel = `disposition block ${blockIndex + 1} of ${candidates.length}`;
		if (!block.terminated) {
			return { status: "malformed", error: `Unterminated ${blockLabel}: the yaml fence was never closed` };
		}
		const outcome = parseOneBlock(block.content);
		if (outcome.kind === "rejected") {
			return { status: "malformed", error: `In ${blockLabel}: ${outcome.error}` };
		}
		dispositions.push(...outcome.dispositions);
		parked.push(...outcome.parked);
	}
	return { status: "parsed", dispositions, parked };
}
