/*
 * Loaders for the query-set and label files (formats in README.md), and the digests a report pins
 * them by. Every malformed or empty input fails with a named error giving its file and line.
 */
import {createHash} from "node:crypto";
import {readFile} from "node:fs/promises";
import {z} from "zod";

import {EvalError, type EvalErrorCode} from "./errors.ts";

export const SPLITS = ["dev", "test"] as const;
export type Split = (typeof SPLITS)[number];
export type SplitSelection = Split | "all";

export const GRADES = [0, 1, 2] as const;
export type Grade = (typeof GRADES)[number];

const TAG = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const QUERY_ID = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

const querySchema = z.strictObject({
	id: z.string().regex(QUERY_ID, "an id is letters, digits, dot, underscore or dash"),
	query: z.string().refine((text) => text.trim().length > 0, "the query text is empty"),
	split: z.enum(SPLITS),
	tags: z
		.array(z.string().regex(TAG, "a tag is lowercase kebab case"))
		.refine((tags) => new Set(tags).size === tags.length, "a tag is repeated")
		.optional(),
	note: z.string().optional(),
});

const labelSchema = z.strictObject({
	query_id: z.string().regex(QUERY_ID, "a query id is letters, digits, dot, underscore or dash"),
	doc: z
		.string()
		.refine(
			(doc) => doc.endsWith(".md") && !doc.startsWith("/") && !doc.includes("\\") && !doc.split("/").includes(".."),
			"doc is a corpus-relative .md path with forward slashes and no '..'",
		),
	grade: z.union([z.literal(0), z.literal(1), z.literal(2)]),
	/** The judges whose grades formed the label, where the labeling run records them. */
	judges: z.array(z.string().min(1)).min(1).optional(),
});

export interface EvalQuery {
	readonly id: string;
	readonly query: string;
	readonly split: Split;
	readonly tags: readonly string[];
}

export interface LabelRow {
	readonly queryId: string;
	readonly doc: string;
	readonly grade: Grade;
}

/** Labels grouped by query id, then document path. A query absent from the map has no judgments. */
export type LabelIndex = ReadonlyMap<string, ReadonlyMap<string, Grade>>;

interface JsonLine {
	readonly lineNumber: number;
	readonly value: unknown;
}

function jsonLines(text: string, source: string, emptyCode: EvalErrorCode): JsonLine[] {
	const lines: JsonLine[] = [];
	text.split(/\r?\n/).forEach((line, index) => {
		if (line.trim().length === 0) return;
		try {
			lines.push({lineNumber: index + 1, value: JSON.parse(line) as unknown});
		} catch (error) {
			throw new EvalError("MALFORMED_LINE", `${source}:${index + 1} is not JSON: ${(error as Error).message}`);
		}
	});
	if (lines.length === 0) throw new EvalError(emptyCode, `${source} has no entries`);
	return lines;
}

function describeIssues(error: z.ZodError): string {
	return error.issues.map((issue) => `${issue.path.length > 0 ? issue.path.join(".") : "(line)"}: ${issue.message}`).join("; ");
}

export function parseQuerySet(text: string, source: string): EvalQuery[] {
	const seen = new Set<string>();
	return jsonLines(text, source, "EMPTY_QUERY_SET").map(({lineNumber, value}) => {
		const parsed = querySchema.safeParse(value);
		if (!parsed.success) throw new EvalError("INVALID_QUERY", `${source}:${lineNumber}: ${describeIssues(parsed.error)}`);
		if (seen.has(parsed.data.id)) {
			throw new EvalError("DUPLICATE_QUERY_ID", `${source}:${lineNumber}: query id ${parsed.data.id} appears twice`);
		}
		seen.add(parsed.data.id);
		return {id: parsed.data.id, query: parsed.data.query, split: parsed.data.split, tags: parsed.data.tags ?? []};
	});
}

// Labels are additive and never re-graded (design D1), so a second grade for one pair is an error.
export function parseLabels(text: string, source: string): LabelRow[] {
	const seen = new Set<string>();
	return jsonLines(text, source, "EMPTY_LABELS").map(({lineNumber, value}) => {
		const parsed = labelSchema.safeParse(value);
		if (!parsed.success) throw new EvalError("INVALID_LABEL", `${source}:${lineNumber}: ${describeIssues(parsed.error)}`);
		const pair = JSON.stringify([parsed.data.query_id, parsed.data.doc]);
		if (seen.has(pair)) {
			throw new EvalError("DUPLICATE_LABEL", `${source}:${lineNumber}: ${parsed.data.query_id} already grades ${parsed.data.doc}`);
		}
		seen.add(pair);
		return {queryId: parsed.data.query_id, doc: parsed.data.doc, grade: parsed.data.grade};
	});
}

async function readInput(path: string): Promise<string> {
	try {
		return await readFile(path, "utf8");
	} catch (error) {
		throw new EvalError("FILE_UNREADABLE", `${path}: ${(error as Error).message}`);
	}
}

export async function loadQuerySet(path: string): Promise<EvalQuery[]> {
	return parseQuerySet(await readInput(path), path);
}

export async function loadLabels(path: string): Promise<LabelRow[]> {
	return parseLabels(await readInput(path), path);
}

export function selectSplit(queries: readonly EvalQuery[], split: SplitSelection): EvalQuery[] {
	const selected = split === "all" ? [...queries] : queries.filter((query) => query.split === split);
	if (selected.length === 0) throw new EvalError("EMPTY_QUERY_SET", `no queries in split ${split}`);
	return selected;
}

/** Refuses labels for a query id the query set lacks: a typo would silently judge nothing. */
export function assertLabelsKnown(labels: readonly LabelRow[], knownQueryIds: readonly string[], source: string): void {
	const known = new Set(knownQueryIds);
	const unknown = [...new Set(labels.filter((label) => !known.has(label.queryId)).map((label) => label.queryId))];
	if (unknown.length > 0) {
		throw new EvalError("UNKNOWN_LABEL_QUERY", `${source} grades queries the query set does not define: ${unknown.join(", ")}`);
	}
}

export function indexLabels(labels: readonly LabelRow[]): LabelIndex {
	const index = new Map<string, Map<string, Grade>>();
	for (const label of labels) {
		const judgments = index.get(label.queryId) ?? new Map<string, Grade>();
		judgments.set(label.doc, label.grade);
		index.set(label.queryId, judgments);
	}
	return index;
}

function sha256Lines(lines: readonly string[]): string {
	return `sha256:${createHash("sha256").update(lines.join("\n")).digest("hex")}`;
}

/** UTF-16 code-unit order, so digests do not depend on the machine's locale. */
export function byCodeUnits(left: string, right: string): number {
	if (left === right) return 0;
	return left < right ? -1 : 1;
}

/** Order-independent: the digest reflects which queries ran and their splits, ignoring file layout. */
export function querySetDigest(queries: readonly EvalQuery[], split: SplitSelection): string {
	const lines = queries
		.map((query) => JSON.stringify([query.id, query.split, query.query, [...query.tags].sort(byCodeUnits)]))
		.sort(byCodeUnits);
	return sha256Lines([`split=${split}`, ...lines]);
}

export function labelDigest(labels: readonly LabelRow[]): string {
	return sha256Lines(labels.map((label) => JSON.stringify([label.queryId, label.doc, label.grade])).sort(byCodeUnits));
}
