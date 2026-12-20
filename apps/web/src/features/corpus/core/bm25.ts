/*
 * @cairn/core : BM25 keyword ranking over AIDB docs (CAI-163).
 *
 * Canonical home for the keyword scorer. It was first written in the MCP
 * server (CAI-118a) as a faithful TS port of the D1.0 spike's measured BM25
 * baseline (spike/d1-rag/baseline.py: MRR 0.71 / hit@3 0.84 / named@10 0.93 on
 * the real 404-doc corpus); the substring filter it replaced measured 0.00 MRR
 * on natural-language queries. The module now lives in @cairn/core so BOTH the
 * MCP server (Node, over its Corpus) and the Tauri app (webview, over its
 * watched index) rank with the same engine : the dense tier (the lift to ~0.89)
 * is native-only and stays out of the webview (CAI-164).
 *
 * The recipe : tokenizer, field weighting, and Okapi BM25 constants : is
 * reproduced exactly so production numbers track the spike's; do NOT "improve"
 * it without re-running the eval harness.
 *
 * Whole-doc (not chunked): chunking is the dense-retrieval lever, not a BM25
 * one : the spike measured whole-doc BM25 at 0.71.
 */
import type {ParsedDoc} from "./aidb-parser.ts";

/** Mirror of baseline.py's `TOKEN = re.compile(r"[a-z0-9]+")`: lowercase, then
 *  alphanumeric runs. A hyphen splits, so "CAI-118" tokenizes to ["cai","118"]
 *  : matches the measured baseline (the bm25 column, not the substring one). */
const TOKEN_RE = /[a-z0-9]+/g;

export function tokenize(text: string): string[] {
	return text.toLowerCase().match(TOKEN_RE) ?? [];
}

// Field weighting by token multiplicity (basename×3, h1×2, body×1) and the
// Okapi BM25 constants, exactly as measured. dl = total weighted token count.
const W_BASENAME = 3;
const W_H1 = 2;
const W_BODY = 1;
const K1 = 1.5;
const LENGTH_NORMALIZATION = 0.75;

type Bm25WorkEvent = Readonly<{
	kind: "build" | "add";
	documentCount: number;
	documentIndex?: number;
}>;

function recordBm25Work(event: Bm25WorkEvent): void {
	const testGlobal = globalThis as typeof globalThis & {
		__CAIRN_BM25_TEST_OBSERVER__?: (observed: Bm25WorkEvent) => void;
	};
	testGlobal.__CAIRN_BM25_TEST_OBSERVER__?.(event);
}

/** A posting: the index of a doc containing a term, and that term's weighted
 *  frequency in it. */
type Posting = readonly [docIdx: number, freq: number];

export interface Bm25Index {
	/** term → postings (docs containing it + weighted freq). The inverted index
	 *  is what keeps scoring proportional to the number of MATCHING docs rather
	 *  than the whole corpus : including prefix scoring, which would otherwise be
	 *  vocabulary×docs (CAI-163). */
	readonly postings: ReadonlyMap<string, ReadonlyArray<Posting>>;
	/** Vocabulary, lexicographically sorted : enables a binary-search range scan
	 *  for prefix queries instead of walking every term. */
	readonly terms: ReadonlyArray<string>;
	/** Per-doc weighted document length (Σ weighted tf). Parallel to `docs`. */
	readonly len: ReadonlyArray<number>;
	/** term → inverse document frequency. */
	readonly idf: ReadonlyMap<string, number>;
	/** Mean weighted document length across the corpus. */
	readonly avgdl: number;
	/** Docs in index order (parallel to `len`). */
	readonly docs: ReadonlyArray<ParsedDoc>;
}

function addField(termFrequencies: Map<string, number>, text: string, weight: number): void {
	for (const term of tokenize(text)) {
		termFrequencies.set(term, (termFrequencies.get(term) ?? 0) + weight);
	}
}

/** Build the in-memory BM25 index over `docs`. `getBody` resolves a doc's body
 *  text : callers key bodies differently (the MCP server by absolute path, the
 *  app by its watched-index map), so the lookup is injected rather than baked in
 *  (the MCP-only `Corpus` type does not belong in @cairn/core). A missing body
 *  is treated as empty (basename + h1 still index). */
export function buildBm25Index(
	docs: ReadonlyArray<ParsedDoc>,
	getBody: (doc: ParsedDoc) => string,
): Bm25Index {
	recordBm25Work({kind: "build", documentCount: docs.length});
	const len: number[] = [];
	const postings = new Map<string, Posting[]>();
	for (let documentIndex = 0; documentIndex < docs.length; documentIndex++) {
		const doc = docs[documentIndex];
		if (!doc) continue; // unreachable (documentIndex < docs.length)
		const body = getBody(doc) ?? "";
		const termFrequencies = new Map<string, number>();
		addField(termFrequencies, doc.basename, W_BASENAME);
		addField(termFrequencies, doc.h1 ?? "", W_H1);
		addField(termFrequencies, body, W_BODY);
		let documentLength = 0;
		for (const frequency of termFrequencies.values()) documentLength += frequency;
		len.push(documentLength);
		for (const [term, frequency] of termFrequencies) {
			let list = postings.get(term);
			if (!list) postings.set(term, (list = []));
			list.push([documentIndex, frequency]);
		}
	}
	const documentCount = docs.length;
	const idf = new Map<string, number>();
	for (const [term, list] of postings) {
		const matchingDocumentCount = list.length;
		idf.set(term, Math.log(1 + (documentCount - matchingDocumentCount + 0.5) / (matchingDocumentCount + 0.5)));
	}
	const totalLen = len.reduce(
		(accumulatedLength, documentLength) => accumulatedLength + documentLength,
		0,
	);
	const avgdl = totalLen / Math.max(documentCount, 1);
	const terms = [...postings.keys()].sort();
	return {postings, terms, len, idf, avgdl, docs};
}

/** Index of the first term >= `prefix` in the sorted vocabulary. */
function lowerBound(terms: ReadonlyArray<string>, prefix: string): number {
	let lo = 0;
	let hi = terms.length;
	while (lo < hi) {
		const mid = (lo + hi) >>> 1;
		if ((terms[mid] ?? "") < prefix) lo = mid + 1;
		else hi = mid;
	}
	return lo;
}

/** Index of the first posting whose document index is >= `documentIndex`; postings stay sorted by it. */
function postingLowerBound(list: ReadonlyArray<Posting>, documentIndex: number): number {
	let lo = 0;
	let hi = list.length;
	while (lo < hi) {
		const mid = (lo + hi) >>> 1;
		if ((list[mid]?.[0] ?? 0) < documentIndex) lo = mid + 1;
		else hi = mid;
	}
	return lo;
}

function termFrequencyMap(text: string): Map<string, number> {
	const termFrequencies = new Map<string, number>();
	addField(termFrequencies, text, W_BODY);
	return termFrequencies;
}

function frequencyTotal(termFrequencies: ReadonlyMap<string, number>): number {
	let total = 0;
	for (const frequency of termFrequencies.values()) total += frequency;
	return total;
}

function sameTermFrequencies(
	left: ReadonlyMap<string, number>,
	right: ReadonlyMap<string, number>,
): boolean {
	if (left.size !== right.size) return false;
	for (const [term, frequency] of left) {
		if (right.get(term) !== frequency) return false;
	}
	return true;
}

function inverseDocumentFrequency(
	documentCount: number,
	matchingDocumentCount: number,
): number {
	return Math.log(
		1 + (documentCount - matchingDocumentCount + 0.5) / (matchingDocumentCount + 0.5),
	);
}

export type PreparedBody = Readonly<{
	documentIndex: number;
	previousBodyTerms: ReadonlyMap<string, number>;
	nextBodyTerms: Map<string, number>;
	affectedTerms: ReadonlySet<string>;
	/** Posting-list updates committing this body makes. */
	postingUpdates: number;
}>;

/** Keeps BM25 scoring equivalent to a one-shot build as document bodies arrive. */
export class IncrementalBm25Index implements Bm25Index {
	readonly docs: ReadonlyArray<ParsedDoc>;
	readonly postings: Map<string, Posting[]>;
	readonly terms: string[];
	readonly len: number[];
	readonly idf: Map<string, number>;
	avgdl: number;
	version = 0;
	private totalLength: number;
	private readonly bodyTermFrequencies: Array<ReadonlyMap<string, number>>;
	private readonly bodyLoaded: boolean[];

	constructor(docs: ReadonlyArray<ParsedDoc>) {
		const initial = buildBm25Index(docs, () => "");
		this.docs = docs;
		this.postings = new Map(
			[...initial.postings].map(([term, list]) => [term, [...list]]),
		);
		this.terms = [...initial.terms];
		this.len = [...initial.len];
		this.idf = new Map(initial.idf);
		this.avgdl = initial.avgdl;
		this.totalLength = this.len.reduce(
			(accumulatedLength, documentLength) => accumulatedLength + documentLength,
			0,
		);
		this.bodyTermFrequencies = Array.from(
			{length: docs.length},
			() => new Map<string, number>(),
		);
		this.bodyLoaded = Array.from({length: docs.length}, () => false);
	}

	private updateInverseDocumentFrequency(term: string, list: Posting[]): void {
		this.idf.set(term, inverseDocumentFrequency(this.docs.length, list.length));
	}

	private removePosting(term: string, list: Posting[] | undefined, postingIndex: number): void {
		if (list === undefined) return;
		if (postingIndex >= 0) list.splice(postingIndex, 1);
		if (list.length > 0) {
			this.updateInverseDocumentFrequency(term, list);
			return;
		}
		this.postings.delete(term);
		this.idf.delete(term);
		const termIndex = lowerBound(this.terms, term);
		if (this.terms[termIndex] === term) this.terms.splice(termIndex, 1);
	}

	private ensurePostingList(term: string, list: Posting[] | undefined): Posting[] {
		if (list !== undefined) return list;
		const nextList: Posting[] = [];
		this.postings.set(term, nextList);
		this.terms.splice(lowerBound(this.terms, term), 0, term);
		return nextList;
	}

	private updatePosting(
		documentIndex: number,
		term: string,
		previousBodyFrequency: number,
		nextBodyFrequency: number,
	): void {
		const currentList = this.postings.get(term);
		const insertionIndex = currentList === undefined ? 0 : postingLowerBound(currentList, documentIndex);
		const postingIndex = currentList?.[insertionIndex]?.[0] === documentIndex ? insertionIndex : -1;
		const previousFrequency = postingIndex < 0 ? 0 : (currentList?.[postingIndex]?.[1] ?? 0);
		const nextFrequency = previousFrequency - previousBodyFrequency + nextBodyFrequency;

		if (nextFrequency === 0) {
			this.removePosting(term, currentList, postingIndex);
			return;
		}
		const nextList = this.ensurePostingList(term, currentList);
		if (postingIndex >= 0) {
			nextList[postingIndex] = [documentIndex, nextFrequency];
		} else {
			nextList.splice(insertionIndex, 0, [documentIndex, nextFrequency]);
		}
		this.updateInverseDocumentFrequency(term, nextList);
	}

	addBody(documentIndex: number, body: string): void {
		const prepared = this.prepareBody(documentIndex, body);
		if (prepared !== null) this.addPreparedBody(prepared);
	}

	/**
	 * Tokenizes a body without changing the index, so a caller can weigh its cost before
	 * committing it. Null when the body's terms match what the index already holds.
	 */
	prepareBody(documentIndex: number, body: string): PreparedBody | null {
		if (!Number.isInteger(documentIndex) || documentIndex < 0 || documentIndex >= this.docs.length) {
			throw new RangeError(`BM25 document index out of range: ${String(documentIndex)}`);
		}
		const previousBodyTerms = this.bodyTermFrequencies[documentIndex];
		if (previousBodyTerms === undefined) {
			throw new RangeError(`BM25 document index out of range: ${String(documentIndex)}`);
		}
		const nextBodyTerms = termFrequencyMap(body);
		const firstLoad = !this.bodyLoaded[documentIndex];
		if (!firstLoad && sameTermFrequencies(previousBodyTerms, nextBodyTerms)) return null;
		const affectedTerms = new Set([...previousBodyTerms.keys(), ...nextBodyTerms.keys()]);
		return {documentIndex, previousBodyTerms, nextBodyTerms, affectedTerms, postingUpdates: affectedTerms.size};
	}

	/** Commits a prepareBody result; it must be the next change to that document. */
	addPreparedBody(prepared: PreparedBody): void {
		const {documentIndex, previousBodyTerms, nextBodyTerms, affectedTerms} = prepared;
		if (this.bodyTermFrequencies[documentIndex] !== previousBodyTerms) {
			throw new Error(`BM25 body for document ${String(documentIndex)} changed after it was prepared`);
		}
		const previousBodyLength = frequencyTotal(previousBodyTerms);
		const nextBodyLength = frequencyTotal(nextBodyTerms);

		for (const term of affectedTerms) {
			this.updatePosting(
				documentIndex,
				term,
				previousBodyTerms.get(term) ?? 0,
				nextBodyTerms.get(term) ?? 0,
			);
		}

		this.bodyTermFrequencies[documentIndex] = nextBodyTerms;
		this.totalLength += nextBodyLength - previousBodyLength;
		this.len[documentIndex] = (this.len[documentIndex] ?? 0)
			+ nextBodyLength
			- previousBodyLength;
		this.avgdl = this.totalLength / Math.max(this.docs.length, 1);
		this.version += 1;
		this.bodyLoaded[documentIndex] = true;
		recordBm25Work({kind: "add", documentCount: this.docs.length, documentIndex});
	}
}

export interface Bm25Scored {
	doc: ParsedDoc;
	score: number;
}

export interface ScoreOptions {
	/** Treat the FINAL query token as a prefix: it matches any indexed term that
	 *  starts with it (`widg` → `widget`), summing each matched term's BM25
	 *  contribution. For interactive type-as-you-go search where the last token
	 *  is still being typed (CAI-163). OFF by default : the MCP server scores
	 *  complete queries and must stay bit-for-bit faithful to the measured eval,
	 *  so it never sets this. A complete word is its own prefix, so enabling it
	 *  only broadens (e.g. `widget` also matches `widgets`); it never drops a
	 *  match the exact path would have found. */
	prefixLastToken?: boolean;
}

function termScore(frequency: number, idf: number, documentLength: number, averageDocumentLength: number): number {
	return (idf * (frequency * (K1 + 1))) / (
		frequency + K1 * (1 - LENGTH_NORMALIZATION + (LENGTH_NORMALIZATION * documentLength) / averageDocumentLength)
	);
}

/** Score every doc with a positive BM25 score against `query`, in index order
 *  (caller sorts + slices). Empty/no-token queries yield [].
 *
 *  Query tokens are iterated NON-deduplicated on purpose: baseline.py does
 *  `q = tok(query)` (a list, not a set), so a repeated query term contributes
 *  multiple times. This matches the measured 0.71-MRR baseline : do NOT dedupe
 *  or add query-tf saturation here without re-running the eval harness.
 *
 *  With `prefixLastToken`, the last token is scored as a prefix instead (see
 *  ScoreOptions); the leading tokens keep exact-match semantics. The prefix's
 *  matching terms are resolved once against the vocabulary, not per doc. */
export function scoreBm25(index: Bm25Index, query: string, opts: ScoreOptions = {}): Bm25Scored[] {
	const queryTokens = tokenize(query);
	if (queryTokens.length === 0) return [];

	const exactTokens = opts.prefixLastToken ? queryTokens.slice(0, -1) : queryTokens;
	const prefix = opts.prefixLastToken ? queryTokens[queryTokens.length - 1] : undefined;

	// Accumulate per-doc scores by walking each matched term's postings, so the
	// work is proportional to the number of (term, doc) matches : not corpus
	// size, and not vocabulary×corpus for a prefix.
	const scores = new Map<number, number>();
	const accumulate = (term: string, idf: number): void => {
		const list = index.postings.get(term);
		if (!list) return;
		for (const [documentIndex, frequency] of list) {
			// `|| 1` (not `??`) is deliberate: a 0-length doc must also fall to 1 to
			// avoid div-by-zero in termScore. `?? 0` first makes the index access
			// non-nullable (noUncheckedIndexedAccess) so the `||` is type-clean.
			scores.set(
				documentIndex,
				(scores.get(documentIndex) ?? 0)
					+ termScore(frequency, idf, (index.len[documentIndex] ?? 0) || 1, index.avgdl),
			);
		}
	};

	for (const term of exactTokens) accumulate(term, index.idf.get(term) ?? 0);
	if (prefix !== undefined) {
		for (
			let termIndex = lowerBound(index.terms, prefix);
			termIndex < index.terms.length;
			termIndex++
		) {
			const term = index.terms[termIndex];
			if (term === undefined || !term.startsWith(prefix)) break;
			accumulate(term, index.idf.get(term) ?? 0);
		}
	}

	// Emit in index order (callers may rely on it : the MCP read path iterates
	// the result without re-sorting). Caller sorts by score when it wants rank.
	const out: Bm25Scored[] = [];
	for (let documentIndex = 0; documentIndex < index.docs.length; documentIndex++) {
		const score = scores.get(documentIndex);
		const doc = index.docs[documentIndex];
		if (doc && score !== undefined && score > 0) out.push({doc, score});
	}
	return out;
}
