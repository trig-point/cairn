/*
 * Plans the inputs one adapter embeds (design D4): heading-aligned chunks sized by the model's own
 * tokenizer at a target, and whole documents cut at the model's context. Token counts come from the
 * runtime's tokenizer over HTTP, never from a character estimate.
 *
 * `chunkForSearch` takes a synchronous counter, and the runtime's tokenizer is asynchronous. So the
 * chunker runs to a fixed point: each pass answers counts already fetched exactly and estimates the
 * rest, the misses are fetched in batches, and the pass repeats. A pass that asked for no unknown
 * text used real counts only, so its chunks are exactly what a synchronous tokenizer would give.
 */
import {extractH1, parseFrontmatter, splitFrontmatter} from "@cairn/core";

import {chunkForSearch, renderChunkHeader} from "../src/search-chunks.ts";

import {BakeoffError} from "./bakeoff-errors.ts";

export interface TokenCountService {
	countTokens(texts: readonly string[]): Promise<number[]>;
}

export interface CorpusDocument {
	readonly path: string;
	readonly content: string;
}

export interface PlannedInput {
	/** `<path>#<ordinal>` for a chunk, the path for a whole document, the id for a query. */
	readonly name: string;
	readonly text: string;
	/** The runtime's count for `text`, special tokens included. */
	readonly tokens: number;
	readonly path?: string;
	readonly ordinal?: number;
	/** Whole documents only: the count before the cut, and whether a cut was made. */
	readonly fullTokens?: number;
	readonly truncated?: boolean;
}

export interface EmptyInput {
	readonly name: string;
	readonly reason: string;
}

export interface Plan {
	readonly inputs: readonly PlannedInput[];
	/** Documents with no text to embed, by name; never dropped silently. */
	readonly empty: readonly EmptyInput[];
	/** Chunking passes until every count was real (1 for whole documents and queries). */
	readonly passes: number;
}

/** Documents chunked together per pass; bounds the texts held while their counts are fetched. */
const DOCUMENTS_PER_GROUP = 64;
export const DEFAULT_MAX_PASSES = 64;
const INITIAL_TOKENS_PER_CHAR = 0.3;

class RunningRatio {
	private characters = 0;
	private tokens = 0;

	record(text: string, tokens: number): void {
		this.characters += text.length;
		this.tokens += tokens;
	}

	estimate(text: string): number {
		const ratio = this.characters === 0 ? INITIAL_TOKENS_PER_CHAR : this.tokens / this.characters;
		return Math.max(1, Math.ceil(text.length * ratio));
	}
}

type Outcome = {settled: true; result: ReturnType<typeof chunkForSearch>} | {settled: false};

/** Counts are a property of the text alone, so one cache serves every document in a group. */
function chunkPass(document: CorpusDocument, targetTokens: number, known: ReadonlyMap<string, number>, missing: Set<string>, ratio: RunningRatio): Outcome {
	const missingBefore = missing.size;
	let askedUnknown = false;
	const tokenizer = {
		countTokens(text: string): number {
			const count = known.get(text);
			if (count !== undefined) return count;
			askedUnknown = true;
			missing.add(text);
			return ratio.estimate(text);
		},
	};
	try {
		const result = chunkForSearch({path: document.path, content: document.content, tokenizer, targetTokens});
		return askedUnknown ? {settled: false} : {settled: true, result};
	} catch (error) {
		// An estimated count can make a header look too long; only a refusal on real counts is final.
		if (error instanceof RangeError && (askedUnknown || missing.size > missingBefore)) return {settled: false};
		throw error;
	}
}

/** Chunks one group of documents to a fixed point, sharing counts across the group; returns the passes it took. */
async function settleGroup(group: readonly CorpusDocument[], targetTokens: number, counter: TokenCountService, maxPasses: number, ratio: RunningRatio, settled: Map<string, ReturnType<typeof chunkForSearch>>): Promise<number> {
	const known = new Map<string, number>();
	let pending = group;
	let pass = 0;
	while (pending.length > 0) {
		pass++;
		if (pass > maxPasses) {
			throw new BakeoffError("CHUNKING_UNSETTLED", `${pending.length} documents still asked for new token counts after ${maxPasses} passes: ${pending.map((document) => document.path).slice(0, 5).join(", ")}`);
		}
		const missing = new Set<string>();
		const unsettled: CorpusDocument[] = [];
		for (const document of pending) {
			const outcome = chunkPass(document, targetTokens, known, missing, ratio);
			if (outcome.settled) settled.set(document.path, outcome.result);
			else unsettled.push(document);
		}
		const texts = [...missing];
		const counts = await counter.countTokens(texts);
		texts.forEach((text, index) => {
			known.set(text, counts[index]);
			ratio.record(text, counts[index]);
		});
		pending = unsettled;
	}
	return pass;
}

export async function planChunks(documents: readonly CorpusDocument[], targetTokens: number, counter: TokenCountService, maxPasses: number = DEFAULT_MAX_PASSES): Promise<Plan> {
	const ratio = new RunningRatio();
	const settled = new Map<string, ReturnType<typeof chunkForSearch>>();
	let passes = 0;
	for (let start = 0; start < documents.length; start += DOCUMENTS_PER_GROUP) {
		passes = Math.max(passes, await settleGroup(documents.slice(start, start + DOCUMENTS_PER_GROUP), targetTokens, counter, maxPasses, ratio, settled));
	}
	const inputs: PlannedInput[] = [];
	const empty: EmptyInput[] = [];
	for (const document of documents) {
		const result = settled.get(document.path);
		if (result === undefined) throw new BakeoffError("CORPUS_INCOMPLETE", `${document.path} was never chunked`);
		if (result.status === "empty") {
			empty.push({name: document.path, reason: result.reason});
			continue;
		}
		for (const chunk of result.chunks) {
			inputs.push({name: `${document.path}#${chunk.ordinal}`, text: chunk.rendered, tokens: chunk.tokenCount, path: document.path, ordinal: chunk.ordinal});
		}
	}
	return {inputs, empty, passes};
}

/**
 * A whole document as embedded: the chunk header with no section (path and title), a blank line,
 * then the body without frontmatter, as the chunker renders a chunk. Null for an empty body.
 */
export function wholeDocumentText(path: string, content: string): string | null {
	const withoutMark = content.startsWith("\uFEFF") ? content.slice(1) : content;
	const {frontmatter, body} = splitFrontmatter(withoutMark);
	if (body.trim() === "") return null;
	const frontmatterTitle = frontmatter === null ? "" : parseFrontmatter(frontmatter).title.trim();
	const title = frontmatterTitle !== "" ? frontmatterTitle : (extractH1(body)?.trim() ?? "");
	return `${renderChunkHeader(path, title === "" ? null : title, [])}\n\n${body}`;
}

/** Never cut between the halves of a surrogate pair. */
function safeCut(text: string, position: number): number {
	const code = text.charCodeAt(position - 1);
	return position > 0 && code >= 0xd800 && code <= 0xdbff ? position - 1 : position;
}

/** The longest prefix whose runtime count is within `limit`, found by bisection on characters. */
export async function fitToContext(text: string, fullTokens: number, limit: number, counter: TokenCountService): Promise<{text: string; tokens: number; truncated: boolean}> {
	if (fullTokens <= limit) return {text, tokens: fullTokens, truncated: false};
	let fits = 0;
	let fitsTokens = 0;
	let overflows = text.length;
	while (overflows - fits > 1) {
		const middle = safeCut(text, Math.floor((fits + overflows) / 2));
		if (middle <= fits) break;
		const [tokens] = await counter.countTokens([text.slice(0, middle)]);
		if (tokens <= limit) {
			fits = middle;
			fitsTokens = tokens;
		} else {
			overflows = middle;
		}
	}
	return {text: text.slice(0, fits), tokens: fitsTokens, truncated: true};
}

export async function planWholeDocuments(documents: readonly CorpusDocument[], contextTokens: number, counter: TokenCountService): Promise<Plan> {
	const texts = documents.map((document) => ({document, text: wholeDocumentText(document.path, document.content)}));
	const present = texts.filter((entry): entry is {document: CorpusDocument; text: string} => entry.text !== null);
	const fullCounts = await counter.countTokens(present.map((entry) => entry.text));
	const fullByPath = new Map(present.map((entry, index) => [entry.document.path, fullCounts[index]]));
	const inputs: PlannedInput[] = [];
	const empty: EmptyInput[] = [];
	for (const {document, text} of texts) {
		const fullTokens = fullByPath.get(document.path);
		if (text === null || fullTokens === undefined) {
			empty.push({name: document.path, reason: "empty-body"});
			continue;
		}
		const fitted = await fitToContext(text, fullTokens, contextTokens, counter);
		inputs.push({name: document.path, text: fitted.text, tokens: fitted.tokens, path: document.path, fullTokens, truncated: fitted.truncated});
	}
	return {inputs, empty, passes: 1};
}

/** Counted as embedded, template included. */
export async function planQueries(queries: readonly {readonly id: string; readonly query: string}[], render: (text: string) => string, counter: TokenCountService): Promise<Plan> {
	const counts = await counter.countTokens(queries.map((query) => render(query.query)));
	return {inputs: queries.map((query, index) => ({name: query.id, text: query.query, tokens: counts[index]})), empty: [], passes: 1};
}
