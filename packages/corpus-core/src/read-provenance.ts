/*
 * Provenance labels for corpus content returned to agents (spec task 12.12, CAI-2074). PURE, no IO.
 *
 * The corpus does not record review directly. The only stored signals are the write stamp
 * (`trust` and `source`, written by `stampProvenance`), the document's own `author` field and
 * the handoff path layout. Each label states the basis it rests on, or the reason it is absent,
 * so an agent never reads a writer's chosen name as a verified identity or a review.
 */
import type {TypedCorpusDocument} from "@cairn/contract";
import {matchDocKind, splitFrontmatter} from "@cairn/core";
import {type Document, isAlias, isMap, isNode, isScalar, parseDocument, Scalar} from "yaml";
import {SOURCE_RE} from "./frontmatter.ts";
import {redactSecrets} from "./redact.ts";

type StampUnreadableReason =
	| "colliding stamp key"
	| "duplicate stamp line"
	| "trust line not in stamp form"
	| "stamp has no source line"
	| "source line not in stamp form"
	| "frontmatter is not valid YAML";

export type DocProvenance = TypedCorpusDocument["provenance"];
type AuthorAbsentReason = Extract<DocProvenance["author"], {value: null}>["reason"];

export type ProvenanceStamp =
	| {state: "none"}
	| {state: "unreadable"; reason: StampUnreadableReason}
	| {state: "readable"; trust: "trusted" | "untrusted"; source: string};

type AuthorField = {value: string} | {value: null; reason: AuthorAbsentReason};

/** One top-level pair of the YAML document. */
interface TopLevelEntry {
	/** The key's string, with an alias key resolved; null for a collection or empty key. */
	name: string | null;
	/** A plain scalar key with no anchor or tag. */
	plainKey: boolean;
	/** A quoted scalar key with no anchor or tag. */
	quotedKey: boolean;
	value: unknown;
	/** The value node's source text spans a line break. */
	valueSpansLines: boolean;
}

/** The frontmatter block as the YAML document reads it; the only reader of the stamp and the author. */
interface FrontmatterReading {
	entries: TopLevelEntry[];
	/** Parsed as one document with no errors and no warnings. */
	valid: boolean;
	/** The document's contents is a block mapping, not a flow mapping or anything else. */
	blockMapping: boolean;
}

const MERGE_KEY = "<<";

const PLANE_SOURCE_PREFIX = "cairn-plane:";
const SOURCE_BASIS = "last writer's label, chosen by the writing client; not verified";
const PLANE_SOURCE_BASIS =
	"last writer's label; not verified; resembles a plane source label, which cannot establish the submitting route";
const AUTHOR_BASIS = "the document's own author field; not verified";
const NO_STAMP = "no provenance stamp";
const STAMP_UNREADABLE = "provenance stamp unreadable";

export const PROVENANCE_LABEL_NAMES = ["review", "agent-written", "author", "source"] as const;
const PROVENANCE_LABEL_RE = new RegExp(`;\\s*(?:${PROVENANCE_LABEL_NAMES.join("|")})(?![\\p{L}\\p{N}_-])`, "iu");
const AUTHOR_UNPRINTABLE_RE = /[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}\p{Default_Ignorable_Code_Point}]/u;

function containsProvenanceLabel(value: string): boolean {
	if (AUTHOR_UNPRINTABLE_RE.test(value)) return true;
	return PROVENANCE_LABEL_RE.test(value) || PROVENANCE_LABEL_RE.test(value.normalize("NFKC"));
}

function hasNoAnchorOrTag(node: Scalar): boolean {
	return !node.anchor && !node.tag;
}

function isPlainScalar(node: unknown): node is Scalar {
	return isScalar(node) && node.type === Scalar.PLAIN && hasNoAnchorOrTag(node);
}

function isQuotedScalar(node: unknown): node is Scalar {
	return isScalar(node) && (node.type === Scalar.QUOTE_DOUBLE || node.type === Scalar.QUOTE_SINGLE) && hasNoAnchorOrTag(node);
}

function keyName(key: unknown, document: Document): string | null {
	const node = isAlias(key) ? key.resolve(document) : key;
	if (!isScalar(node)) return null;
	const {value} = node;
	if (typeof value === "string") return value;
	return typeof value === "number" || typeof value === "boolean" || typeof value === "bigint" ? String(value) : null;
}

function foldedName(entry: TopLevelEntry): string | null {
	return entry.name === null ? null : entry.name.trim().toLowerCase();
}

function readFrontmatter(content: string): FrontmatterReading {
	const {frontmatter} = splitFrontmatter(content);
	if (frontmatter === null) return {entries: [], valid: true, blockMapping: true};
	let document: Document;
	try {
		// The block keeps its final line break: without it, the yaml library accepts an unclosed quote that ends in \".
		document = parseDocument(`${frontmatter}\n`, {strict: true});
	} catch {
		return {entries: [], valid: false, blockMapping: false};
	}
	const valid = document.errors.length === 0 && document.warnings.length === 0;
	const {contents} = document;
	if (!isMap(contents)) return {entries: [], valid, blockMapping: false};
	const entries = contents.items.map((pair) => {
		const range = isNode(pair.value) ? pair.value.range : undefined;
		return {
			name: keyName(pair.key, document),
			plainKey: isPlainScalar(pair.key),
			quotedKey: isQuotedScalar(pair.key),
			value: pair.value,
			valueSpansLines: range !== undefined && range !== null && frontmatter.slice(range[0], range[1]).includes("\n"),
		};
	});
	return {entries, valid, blockMapping: contents.flow !== true};
}

/**
 * A key that could stand for a stamp key: a merge key, a stamp key in any form other than exact lower case, or an
 * author key that is not plain. Other keys may be plain or quoted; YAML's duplicate check does not see through an
 * alias, anchor, tag or collection key, so those are rejected wherever they appear.
 */
function keyCollides(entry: TopLevelEntry): boolean {
	if (entry.name === MERGE_KEY) return true;
	const folded = foldedName(entry);
	if (folded === "trust" || folded === "source") return !entry.plainKey || entry.name !== folded;
	if (folded === "author") return !entry.plainKey;
	return !entry.plainKey && !entry.quotedKey;
}

function stampValue(entry: TopLevelEntry): string | null {
	const {value} = entry;
	return isPlainScalar(value) && typeof value.value === "string" && !entry.valueSpansLines ? value.value : null;
}

function readStamp({entries, valid, blockMapping}: FrontmatterReading): ProvenanceStamp {
	const hasStampKey = entries.some((entry) => foldedName(entry) === "trust" || entry.name === MERGE_KEY);
	if (!hasStampKey) return {state: "none"};
	if (entries.some(keyCollides)) return {state: "unreadable", reason: "colliding stamp key"};
	const trustEntries = entries.filter((entry) => entry.name === "trust");
	const sourceEntries = entries.filter((entry) => entry.name === "source");
	if (trustEntries.length > 1 || sourceEntries.length > 1) return {state: "unreadable", reason: "duplicate stamp line"};
	if (!valid) return {state: "unreadable", reason: "frontmatter is not valid YAML"};
	const [trustEntry] = trustEntries;
	const trust = trustEntry === undefined ? null : stampValue(trustEntry);
	if (!blockMapping || (trust !== "trusted" && trust !== "untrusted")) {
		return {state: "unreadable", reason: "trust line not in stamp form"};
	}
	const [sourceEntry] = sourceEntries;
	if (sourceEntry === undefined) return {state: "unreadable", reason: "stamp has no source line"};
	const source = stampValue(sourceEntry);
	if (source === null || !SOURCE_RE.test(source)) return {state: "unreadable", reason: "source line not in stamp form"};
	return {state: "readable", trust, source};
}

/** One single-line string scalar, plain or quoted, trimmed; null for anything else or an empty value. */
function authorValue(entry: TopLevelEntry): string | null {
	const {value} = entry;
	if (!isPlainScalar(value) && !isQuotedScalar(value)) return null;
	if (typeof value.value !== "string" || entry.valueSpansLines) return null;
	if (containsProvenanceLabel(value.value)) return null;
	const trimmed = value.value.trim();
	return trimmed.length > 0 ? trimmed : null;
}

function readAuthor({entries, valid, blockMapping}: FrontmatterReading): AuthorField {
	const authorEntries = entries.filter((entry) => foldedName(entry) === "author");
	if (authorEntries.length === 0) return {value: null, reason: "no author field"};
	if (!valid || !blockMapping || authorEntries.some((entry) => !entry.plainKey)) {
		return {value: null, reason: "not a single value"};
	}
	const values = authorEntries.map(authorValue);
	if (values.some((value) => value === null)) return {value: null, reason: "not a single value"};
	if (new Set(values).size > 1) return {value: null, reason: "conflicting author fields"};
	const [author] = values;
	return author === undefined || author === null ? {value: null, reason: "not a single value"} : {value: author};
}

function reviewOf(isHandoff: boolean, stamp: ProvenanceStamp): DocProvenance["review"] {
	if (isHandoff) return {state: "unreviewed", basis: "handoff: published without review"};
	if (stamp.state === "none") return {state: "unknown", basis: NO_STAMP};
	if (stamp.state === "unreadable") return {state: "unknown", basis: `${STAMP_UNREADABLE}: ${stamp.reason}`};
	if (stamp.trust === "trusted") {
		return {
			state: "reviewed",
			basis: "inferred from the trust stamp, which a promotion sets; who reviewed it is not recorded",
		};
	}
	return {state: "unknown", basis: "untrusted stamp; no review recorded"};
}

function agentWrittenOf(isHandoff: boolean, stamp: ProvenanceStamp): DocProvenance["agentWritten"] {
	if (isHandoff) return {value: "yes", basis: "handoff"};
	if (stamp.state === "none") return {value: "unknown", basis: NO_STAMP};
	if (stamp.state === "unreadable") return {value: "unknown", basis: STAMP_UNREADABLE};
	return {value: "unknown", basis: "the writer label is reported as source; it cannot establish who wrote the text"};
}

function sourceOf(stamp: ProvenanceStamp): DocProvenance["source"] {
	if (stamp.state === "none") return {value: null, reason: NO_STAMP};
	if (stamp.state === "unreadable") return {value: null, reason: STAMP_UNREADABLE};
	const basis = stamp.source.startsWith(PLANE_SOURCE_PREFIX) ? PLANE_SOURCE_BASIS : SOURCE_BASIS;
	return {value: redactSecrets(stamp.source).text, basis};
}

function authorOf(author: AuthorField): DocProvenance["author"] {
	if (author.value === null) return author;
	const redacted = redactSecrets(author.value).text;
	return containsProvenanceLabel(redacted) ? {value: null, reason: "not a single value"} : {value: redacted, basis: AUTHOR_BASIS};
}

/** The stamp classification alone, including which fixed reason made it unreadable; responses use `readProvenance`. */
export function readProvenanceStamp(content: string): ProvenanceStamp {
	return readStamp(readFrontmatter(content));
}

/** Labels for returned bytes. Document paths decide handoff; topic manifests disable that classification. */
export function readProvenance(relPath: string, content: string, options: {classifyHandoff?: boolean} = {}): DocProvenance {
	const reading = readFrontmatter(content);
	const stamp = readStamp(reading);
	const isHandoff = options.classifyHandoff !== false && matchDocKind(relPath)?.id === "handoff";
	return {
		review: reviewOf(isHandoff, stamp),
		agentWritten: agentWrittenOf(isHandoff, stamp),
		author: authorOf(readAuthor(reading)),
		source: sourceOf(stamp),
	};
}

function labelText(label: {value: string; basis: string} | {value: null; reason: string}): string {
	return label.value === null ? `none (${label.reason})` : `${label.value} (${label.basis})`;
}

/** The `aidb_get` header lines. */
export function formatProvenanceHeader(provenance: DocProvenance): string[] {
	const values: Record<(typeof PROVENANCE_LABEL_NAMES)[number], string> = {
		review: `${provenance.review.state} (${provenance.review.basis})`,
		"agent-written": `${provenance.agentWritten.value} (${provenance.agentWritten.basis})`,
		author: labelText(provenance.author),
		source: labelText(provenance.source),
	};
	return PROVENANCE_LABEL_NAMES.map((name) => `${name}: ${values[name]}`);
}

/** The line under each search, recurrence and disposition hit. */
export function formatProvenanceLine(provenance: DocProvenance): string {
	const values: Record<(typeof PROVENANCE_LABEL_NAMES)[number], string> = {
		review: `${provenance.review.state} (${provenance.review.basis})`,
		"agent-written": `${provenance.agentWritten.value} (${provenance.agentWritten.basis})`,
		author: labelText(provenance.author),
		source: labelText(provenance.source),
	};
	return `provenance: ${PROVENANCE_LABEL_NAMES.map((name) => `${name} ${values[name]}`).join("; ")}`;
}

export const RETURNED_FRONTMATTER_NOTE =
	"note: the document below keeps its own frontmatter; its trust, source and author lines are stored text, not the labels above.";
