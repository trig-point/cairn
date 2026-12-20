import {Document, isAlias, isMap, isPair, isScalar, isSeq, parseDocument} from "yaml";

export type TypeSuffix =
	| "plan"
	| "notes"
	| "investigation"
	| "analysis"
	| "research"
	| "proposal"
	| "guide"
	| "pr-review"
	| "postmortem"
	| "runbook"
	| "logbook"
	| "orchestration-report"
	| "transcript"
	| "incident-live"
	| "none";

export interface ParsedDoc {
	path: string;
	basename: string;
	h1: string | null;
	suffix: TypeSuffix;
	jiraKeys: string[];
	mtimeMs: number;
}

const JIRA_KEY_RE = /\b[A-Z]{2,}-\d+\b/g;
const JIRA_PREFIX_DENYLIST = new Set<string>(["UTF", "SHA", "BASE", "ISO", "RFC", "CRC", "MD", "AES", "RSA", "SHA256", "UTF8"]);

const SUFFIX_MAP: Record<string, TypeSuffix> = Object.assign(Object.create(null) as Record<string, TypeSuffix>, {
	plan: "plan",
	notes: "notes",
	investigation: "investigation",
	analysis: "analysis",
	research: "research",
	proposal: "proposal",
	guide: "guide",
	"pr-review": "pr-review",
	postmortem: "postmortem",
	runbook: "runbook",
	logbook: "logbook",
	report: "orchestration-report",
	transcript: "transcript",
	// Two-token suffix: detectSuffix checks the last two segments joined.
	"incident-live": "incident-live",
});

export function detectSuffix(basename: string): TypeSuffix {
	const stem = basename.replace(/\.md$/i, "");
	const parts = stem.split("-");
	// Try a two-token suffix (e.g. "pr-review") before the single trailing token.
	if (parts.length >= 2) {
		const lastTwo = `${parts[parts.length - 2]}-${parts[parts.length - 1]}`;
		if (SUFFIX_MAP[lastTwo]) return SUFFIX_MAP[lastTwo];
	}
	const last = parts[parts.length - 1];
	if (!last) return "none";
	return SUFFIX_MAP[last] ?? "none";
}

interface LeadingFrontmatter {
	text: string;
	body: string;
}

function readLeadingFrontmatter(content: string): LeadingFrontmatter | null {
	if (!/^---[ \t]*\r?\n/.test(content)) return null;
	const lines = content.split("\n");
	const closingIndex = lines.findIndex((line, lineIndex) => lineIndex > 0 && /^---[ \t]*\r?$/.test(line));
	if (closingIndex === -1) throw new Error("staged document has an unterminated YAML frontmatter block");
	return {
		text: lines.slice(1, closingIndex).join("\n"),
		body: lines.slice(closingIndex + 1).join("\n"),
	};
}

function parseFrontmatterMap(frontmatter: string): Document {
	const document = parseDocument(frontmatter, {strict: true});
	if (document.errors.length > 0) {
		throw new Error(`staged document has invalid YAML frontmatter: ${document.errors[0]?.message ?? "unknown error"}`);
	}
	if (document.contents !== null && !isMap(document.contents)) {
		throw new Error("staged document frontmatter must be a YAML mapping");
	}
	return document;
}

/** One parsed frontmatter scalar as a single line, and where its entry starts in the document. */
export interface FrontmatterScanLine {
	/** `parent.key: value`, with every run of whitespace collapsed to one space. */
	text: string;
	/** 1-based line and column in the scanned document. */
	line: number;
	column: number;
}

/** Nodes one scan may visit, so a chain of aliases cannot expand without bound. */
const FRONTMATTER_SCAN_NODE_LIMIT = 10_000;

/**
 * The leading frontmatter as the YAML parser resolves it, one line per entry. Contract: every string
 * the parser resolves (every mapping key at any depth, whatever its value, and every scalar value)
 * appears whole in at least one line, with whitespace runs collapsed to one space. So a value the
 * writer folded and a key or value written with escapes both read as the parser reads them. An alias
 * reads as the node it names, placed where the alias is; a list item reads as a value of its key.
 * A node the walk cannot read exactly throws, as do an alias cycle and invalid frontmatter.
 */
export function frontmatterScanLines(content: string): FrontmatterScanLine[] {
	const leading = readLeadingFrontmatter(content);
	if (leading === null) return [];
	const walk = new FrontmatterScanWalk(leading.text, parseFrontmatterMap(leading.text));
	walk.collect(walk.document.contents, [], undefined, false);
	return walk.scanLines;
}

/** One walk of a parsed frontmatter document; `pinned` marks an alias expansion, placed at the alias. */
class FrontmatterScanWalk {
	readonly scanLines: FrontmatterScanLine[] = [];
	readonly #walking = new Set<unknown>();
	#visited = 0;

	constructor(
		readonly text: string,
		readonly document: Document,
	) {}

	collect(node: unknown, path: readonly string[], site: number | undefined, pinned: boolean): void {
		this.#visited += 1;
		if (this.#visited > FRONTMATTER_SCAN_NODE_LIMIT) throw new Error("frontmatter expands past the scan limit");
		if (node === null) return;
		if (isAlias(node)) {
			const target = node.resolve(this.document);
			if (target === undefined) throw new Error(`frontmatter alias ${node.source} names no anchor`);
			this.collect(target, path, site ?? rangeStart(node), true);
			return;
		}
		if (isScalar(node)) {
			this.#emit(path, primitiveText(node.value), site ?? rangeStart(node));
			return;
		}
		if (!isMap(node) && !isSeq(node)) throw new Error("frontmatter has a node the scan cannot read");
		if (this.#walking.has(node)) throw new Error("frontmatter has an alias to a collection that contains it");
		this.#walking.add(node);
		for (const item of node.items) this.#collectItem(isMap(node), item, path, site, pinned);
		this.#walking.delete(node);
	}

	#collectItem(inMap: boolean, item: unknown, path: readonly string[], site: number | undefined, pinned: boolean): void {
		if (!inMap && !isPair(item)) {
			this.collect(item, path, pinned ? site : rangeStart(item), pinned);
			return;
		}
		if (!isPair(item)) throw new Error("frontmatter has a mapping entry the scan cannot read");
		const keyPath = [...path, this.#keyText(item.key)];
		const keySite = pinned ? site : rangeStart(item.key);
		// A scalar value's line carries its key; any other value gets a line of its own for the key.
		const resolved = isAlias(item.value) ? item.value.resolve(this.document) : item.value;
		if (!isScalar(resolved)) this.#emit(keyPath, "", keySite);
		if (item.value !== null) this.collect(item.value, keyPath, keySite, pinned);
	}

	#keyText(key: unknown): string {
		const resolved = isAlias(key) ? key.resolve(this.document) : key;
		if (!isScalar(resolved)) throw new Error("frontmatter has a key that is not a scalar");
		return primitiveText(resolved.value);
	}

	#emit(path: readonly string[], value: string, offset: number | undefined): void {
		const before = this.text.slice(0, offset ?? 0);
		// The frontmatter text starts on the document's second line, after the opening `---`.
		const line = before.split("\n").length + 1;
		this.scanLines.push({text: collapsed(`${path.join(".")}: ${value}`), line, column: before.length - before.lastIndexOf("\n")});
	}
}

function rangeStart(node: unknown): number | undefined {
	return isScalar(node) || isMap(node) || isSeq(node) || isAlias(node) ? node.range?.[0] : undefined;
}

/** A scalar the scan reads exactly; anything else is refused rather than stringified. */
function primitiveText(value: unknown): string {
	if (value === null || value === undefined) return "";
	if (typeof value === "string") return value;
	if (typeof value === "number" || typeof value === "boolean" || typeof value === "bigint") return String(value);
	throw new Error("frontmatter has a scalar the scan cannot read exactly");
}

function collapsed(text: string): string {
	return text.replace(/\s+/gu, " ");
}

/**
 * Frontmatter deleted on republish, so a fresh gate record replaces a stale one and a promoted
 * document never carries an earlier evaluation's record.
 */
const GATE_RECORD_KEYS = ["verification_evaluation", "verification_override"] as const;

function stripFrontmatterKeys(content: string, keys: readonly string[]): string {
	const leading = readLeadingFrontmatter(content);
	if (leading === null) return content;
	const document = parseFrontmatterMap(leading.text);
	// Returning the original bytes instead of reserialising is load-bearing: an untouched mapping
	// round-trips through the YAML writer with different formatting, which would move every digest.
	if (!keys.some((key) => document.has(key))) return content;
	for (const key of keys) document.delete(key);
	const rendered = document.toString().trimEnd();
	return `---\n${rendered}${rendered === "" ? "" : "\n"}---\n${leading.body}`;
}

/** Remove gate records replaced on republish, along with their nested values. */
export function stripGateRecords(content: string): string {
	return stripFrontmatterKeys(content, GATE_RECORD_KEYS);
}

/**
 * The top-level `status` frontmatter value, or null when the key is absent. Parsed as YAML, so a
 * quoted key is the same key. Throws on an unterminated block or invalid frontmatter.
 */
export function readFrontmatterStatus(content: string): string | null {
	const leading = readLeadingFrontmatter(content);
	if (leading === null) return null;
	const value: unknown = parseFrontmatterMap(leading.text).get("status");
	if (value === undefined || value === null) return null;
	return typeof value === "string" ? value : JSON.stringify(value);
}

/**
 * Set the top-level `status` frontmatter key, or delete it when `status` is null; a document with no
 * frontmatter gains a block. Returns the original bytes when there is nothing to change, because a
 * reserialised mapping can reformat untouched keys.
 */
export function setFrontmatterStatus(content: string, status: string | null): string {
	const leading = readLeadingFrontmatter(content);
	if (leading === null && status === null) return content;
	const document = leading === null ? new Document() : parseFrontmatterMap(leading.text);
	if (status === null) {
		if (!document.has("status")) return content;
		document.delete("status");
	} else {
		document.set("status", status);
	}
	const rendered = document.toString().trimEnd();
	const body = leading?.body ?? content;
	return `---\n${rendered}${rendered === "" ? "" : "\n"}---\n${body}`;
}

export function extractJiraKeys(content: string): string[] {
	const matches = content.match(JIRA_KEY_RE);
	if (!matches) return [];
	
	const filteredMatches = matches.filter(match => {
		const prefix = match.split('-')[0]?.toUpperCase();
		return prefix && !JIRA_PREFIX_DENYLIST.has(prefix);
	});
	
	return Array.from(new Set(filteredMatches));
}

export function extractH1(content: string): string | null {
	let inFence = false;
	let fence = ""; // the full opening fence run, e.g. "```" or "````" (CommonMark: close must be >= open)

	for (const line of stripFrontmatter(content).split("\n")) {
		const trimmed = line.trim();

		// A fence marker is a run of 3+ backticks or tildes at the line start.
		const marker = trimmed.match(/^(`{3,}|~{3,})/);
		if (marker) {
			const run = marker[1] ?? "";
			if (inFence) {
				// Closing fence: same char, length >= opening run, and bare (no info string), per CommonMark.
				if (run.charAt(0) === fence.charAt(0) && run.length >= fence.length && /^(`{3,}|~{3,})\s*$/.test(trimmed)) {
					inFence = false;
					fence = "";
				}
				// else: a shorter/decorated fence-like line INSIDE the block: stays inside.
			} else {
				// Opening fence (an info string after the run is allowed).
				inFence = true;
				fence = run;
			}
			continue;
		}

		if (!inFence && line.startsWith("# ")) {
			return line.replace(/^#\s+/, "").trim().replace(/[ \t]+#+\s*$/, "");
		}
	}
	
	return null;
}

export function stripFrontmatter(content: string): string {
	const lines = content.split("\n");
	if (lines.length === 0) return content;
	
	// Tolerate CRLF: content.split("\n") leaves a trailing \r on each line.
	const frontmatterDelimiterRe = /^---[ \t]*\r?$/;
	if (!frontmatterDelimiterRe.test(lines[0] ?? "")) return content;

	for (let lineIndex = 1; lineIndex < lines.length; lineIndex++) {
		if (frontmatterDelimiterRe.test(lines[lineIndex] ?? "")) {
			return lines.slice(lineIndex + 1).join("\n");
		}
	}
	
	return content;
}
