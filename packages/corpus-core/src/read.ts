/*
 * @cairn/mcp: read retrieval orchestration (C27.2).
 *
 * The read counterpart to write.ts: it stitches the RO corpus reader, the
 * shared wikilink/backlink primitives, the output redactor, and the RO SQLite
 * layer into the six read operations the tools expose:
 *
 *   searchDocs     : substring/regex over filenames + H1 + body, scoped by path
 *                    prefix and doc kind, ranked, with redacted snippets.
 *   getDoc         : one doc's full (redacted) content + parsed metadata, with
 *                    optional app-DB status/audit enrichment.
 *   getBacklinks   : inbound wikilinks (who links here) + resolved outbound.
 *   getGraph       : doc ↔ ticket ↔ topic neighborhood (pure edge projection).
 *   searchRecurrence : the recurrence-check grep surface as a tool: postmortem +
 *                    investigation corpus, frontmatter-aware, canonical first.
 *   lookupDisposition : exact dedupe_key lookup over logbook disposition blocks,
 *                    with per-document parse coverage.
 *
 * Everything is read-only and AIDB-tree-confined. `_inbox/` is excluded at the
 * corpus layer, so no quarantined write can surface through any of these.
 * Bodies are redacted before they leave the process (design §4).
 */
import {createHash} from "node:crypto";
import {lstat, readFile, realpath} from "node:fs/promises";
import nodePath from "node:path";
import {join, relative, sep} from "node:path";
import {isAgentProfilePath} from "./inbox/agent-profile-path.ts";
import {isKnowledgePath, KNOWLEDGE_PATH_REFUSAL} from "./inbox/knowledge-path.ts";
import {
	backlinkScan,
	buildWikiResolver,
	extractH1,
	extractJiraKeys,
	isValidSlug,
	parseDispositionBlock,
	splitFrontmatter,
	splitWikilinks,
	type DispositionEntry,
	type ParsedDoc,
	type ParsedTopic,
	type TypeSuffix,
} from "@cairn/core";
import {runInTurns} from "./turns.ts";
import {isTopicCoverageFailure, loadCorpus, type Corpus, type CorpusCoverageFailure, type CorpusOptions} from "./corpus.ts";
import {getAuditTrail, getDocStatus, type AuditRow, type DocStatus} from "./db-read.ts";
import {formatCorpusCoverageFailures, ReadError, sanitizeFilesystemRefusalMessage} from "./errors.ts";
import {isHtmlPath, sanitizeReadPath} from "./read-path.ts";
import {readHtmlFile} from "./html-file.ts";
import {type HtmlDocument} from "./html-document.ts";
import {formatProvenanceLine, readProvenance, type DocProvenance} from "./read-provenance.ts";
import {redactPinnedSecrets, redactSecrets} from "./redact.ts";
import {getBm25Index, scoreBm25, tokenize} from "./search.ts";
import {defaultSearchEmbedding, denseRank, getLastVecBuildStats, getVecIndex, rrfFuseScored, type DenseHit, type SearchEmbedding, type VecBuildStats, type VecIndex} from "./hybrid.ts";
import {duplicatesOfText, nearDuplicatesScan, type DupHit, type DupPair} from "./dedupe.ts";
import {
	suggestLabelsForDoc,
	suggestLabelsForEmbedText,
	labelScan,
	type DocSuggestion,
	type SuggestedLabel,
} from "./labels.ts";
import {
	docBridgeScan,
	getChunkedIndex,
	bridgeScan,
	type BridgeCandidate,
	type BridgeHit,
} from "./bridges.ts";
import {EMBED_DIM, EMBED_MODEL_ID, denseEnabled, denseUnavailableReason, type DenseUnavailableReason} from "./embed.ts";
import {bindFileCorpusSectionPort, type CorpusSectionPort, type FileCorpusSectionOptions} from "./section-port.ts";
import {vecCacheCount} from "./vec-store.ts";

const MAX_SNIPPET_CHARS = 240;
const DEFAULT_SEARCH_LIMIT = 20;
const MAX_SEARCH_LIMIT = 100;
const LOG_TOP_K = 10;
/** Caps waiting for the search model inside one search so it finishes below the connector read deadline. */
export const SEARCH_MODEL_WAIT_MS = 15_000;
/** Caps the reader's own topic-suggestion wait so a slow model never trips the connector's 30 s stall check. */
export const TOPIC_SUGGESTION_READER_WAIT_MS = 4_000;
const MODEL_WAIT_EXPIRED = Symbol("model-wait-expired");
const MODEL_LOADING_REASON: DenseUnavailableReason = {
	code: "embedder-not-loaded",
	detail: "Search is still loading",
};

/** Per-retrieval structured log line (CAI-133) on the MCP stderr observability
 *  surface: query, engine served, and the top-k returned paths + scores, so a
 *  thin/degraded result set is explainable after the fact and the "turn search
 *  off for a week" comparison has data. Additive + non-blocking: a logging
 *  failure must never error a search. */
function logSearch(query: string, engine: "hybrid" | "bm25" | "regex", ranked: {path: string; score: number}[]): void {
	try {
		const line = {
			ts: new Date().toISOString(),
			event: "aidb_search",
			engine,
			query: query.slice(0, 200),
			k: ranked.length,
			hits: ranked.slice(0, LOG_TOP_K).map((h) => ({path: h.path, score: Number(h.score.toFixed(4))})),
		};
		console.error(`[cairn-mcp search] ${JSON.stringify(line)}`);
	} catch {
		/* never let logging break a search */
	}
}

export interface SearchRequest {
	query: string;
	pathPrefix?: string;
	kind?: TypeSuffix;
	/** Treat `query` as a JS regex (case-insensitive) instead of a substring. */
	regex?: boolean;
	limit?: number;
	corpus?: CorpusOptions;
}

export interface SearchHit {
	path: string;
	h1: string | null;
	suffix: TypeSuffix;
	mtimeMs: number;
	/** Why it matched: filename/H1 vs body. */
	matchedIn: ("filename" | "title" | "body")[];
	/** Redacted ±1-line context around the first body match (null = matched only
	 *  on filename/title). */
	snippet: string | null;
	/** Derived from the same body the snippet came from. */
	provenance: DocProvenance;
}

export type SearchMode = "hybrid" | "keyword-only" | "regex";
/** Null represents the authoring tree; unknown metadata cannot establish a snapshot identity. */
export type SnapshotCommit = string | null | {
	state: "unknown";
	reason: "snapshot metadata unreadable" | "snapshot metadata does not match snapshot directory";
};

export type SearchDocsResult = SearchHit[] & {
	corpusFreshness?: Corpus["freshness"];
	snapshotCommit: SnapshotCommit;
	searchMode: SearchMode;
	/** Why the search ran keyword-only; null in every other mode. */
	keywordOnlyReason: DenseUnavailableReason | null;
};

type HybridOutcome =
	| {hits: RankedSearchHit[]; searchMode: "hybrid"; keywordOnlyReason: null}
	| {hits: RankedSearchHit[]; searchMode: "keyword-only"; keywordOnlyReason: DenseUnavailableReason};
type RankedSearchHit = SearchHit & {score: number};
type SearchAudience = "global" | "section";

/** Read after the fallback, so it names the failure the fallback just recorded. The fallback
 *  covers an index cached before the dense switch flipped back on; it still says keyword-only. */
function keywordOnlyReasonNow(): DenseUnavailableReason {
	return denseUnavailableReason() ?? {code: "embedder-not-loaded", detail: "the search model is not loaded (no reason recorded)"};
}

function compileMatcher(query: string, regex: boolean): (text: string) => boolean {
	if (regex) {
		const re = new RegExp(query, "i");
		return (text) => re.test(text);
	}
	const needle = query.toLowerCase();
	return (text) => text.toLowerCase().includes(needle);
}

function assertCorpusComplete(corpus: Corpus): void {
	if (corpus.coverageFailures.length === 0) return;
	throw new ReadError(
		"CORPUS_INCOMPLETE",
		`read refused because corpus coverage is incomplete: ${formatCorpusCoverageFailures(corpus.coverageFailures, corpus.root)}`,
	);
}

function findSnippet(body: string, matches: (t: string) => boolean): string | null {
	const lines = body.split("\n");
	for (let i = 0; i < lines.length; i++) {
		if (!matches(lines[i])) continue;
		const context = [lines[i - 1], lines[i], lines[i + 1]].filter((l) => l !== undefined).join("\n").trim();
		const clipped = context.length > MAX_SNIPPET_CHARS ? context.slice(0, MAX_SNIPPET_CHARS) + "…" : context;
		return redactSecrets(clipped).text;
	}
	return null;
}

type UnlabelledHit = Omit<SearchHit, "provenance">;

interface ScoredHit {
	hit: UnlabelledHit;
	score: number;
}

function corpusBody(corpus: Corpus, path: string): string {
	return corpus.bodies.get(`${corpus.root}/${path}`) ?? "";
}

function labelHit(corpus: Corpus, hit: UnlabelledHit): SearchHit {
	const content = isHtmlPath(hit.path) ? "" : corpusBody(corpus, hit.path);
	return {...hit, provenance: readProvenance(hit.path, content, {classifyHandoff: !isHtmlPath(hit.path)})};
}

function inScope(doc: {path: string; suffix: TypeSuffix}, req: SearchRequest): boolean {
	if (req.pathPrefix && !doc.path.startsWith(req.pathPrefix)) return false;
	if (req.kind && doc.suffix !== req.kind) return false;
	return true;
}

/** Derive the lexical match attribution (which fields contain a query token) and
 *  a ±1-line body snippet around the first body hit. Shared by BM25 and hybrid. */
function lexicalHit(
	corpus: Corpus,
	doc: ParsedDoc,
	qTokens: Set<string>,
	lineMatches: (line: string) => boolean,
): {matchedIn: SearchHit["matchedIn"]; snippet: string | null} {
	const matchedIn: SearchHit["matchedIn"] = [];
	if (tokenize(doc.basename).some((t) => qTokens.has(t))) matchedIn.push("filename");
	if (doc.h1 && tokenize(doc.h1).some((t) => qTokens.has(t))) matchedIn.push("title");
	const body = corpusBody(corpus, doc.path);
	let snippet: string | null = null;
	if (lineMatches(body)) {
		matchedIn.push("body");
		snippet = findSnippet(body, lineMatches);
	}
	return {matchedIn, snippet};
}

/** BM25 ranks against the supplied corpus view before applying request filters. */
function searchBm25(corpus: Corpus, req: SearchRequest, limit: number, audience: SearchAudience): RankedSearchHit[] {
	const index = getBm25Index(corpus);
	const qTokens = new Set(tokenize(req.query));
	const lineMatches = (line: string) => tokenize(line).some((t) => qTokens.has(t));

	const scored: ScoredHit[] = [];
	for (const {doc, score} of scoreBm25(index, req.query)) {
		if (!inScope(doc, req)) continue;
		const {matchedIn, snippet} = lexicalHit(corpus, doc, qTokens, lineMatches);
		scored.push({
			hit: {path: doc.path, h1: doc.h1, suffix: doc.suffix, mtimeMs: doc.mtimeMs, matchedIn, snippet},
			score,
		});
	}
	scored.sort((a, b) => b.score - a.score || b.hit.mtimeMs - a.hit.mtimeMs);
	const top = scored.slice(0, limit);
	if (audience === "global") logSearch(req.query, "bm25", top.map((s) => ({path: s.hit.path, score: s.score})));
	return top.map(({hit, score}) => ({...labelHit(corpus, hit), score}));
}

function awaitWithin<Value>(
	pending: Promise<Value>,
	limitMs: number,
	onTimeout: () => void,
): Promise<Value | typeof MODEL_WAIT_EXPIRED> {
	return new Promise<Value | typeof MODEL_WAIT_EXPIRED>((resolve, reject) => {
		let settled = false;
		const timer = setTimeout(() => {
			if (settled) return;
			settled = true;
			onTimeout();
			resolve(MODEL_WAIT_EXPIRED);
		}, limitMs);
		(timer as {unref?: () => void}).unref?.();
		pending.then(
			(value) => {
				if (settled) return;
				settled = true;
				clearTimeout(timer);
				resolve(value);
			},
			(error: unknown) => {
				if (settled) {
					console.error(`[cairn-mcp] background search model load failed: ${error instanceof Error ? error.message : String(error)}`);
					return;
				}
				settled = true;
				clearTimeout(timer);
				reject(error instanceof Error ? error : new Error(String(error)));
			},
		);
	});
}

/** Hybrid (the default): RRF-fuse the BM25 ranking with the chunked-dense
 *  ranking. The fusion runs over corpus-global rankings, then the fused order is
 *  scope-filtered and top-`limit`'d. Falls back to BM25 when the dense layer is
 *  unavailable. A semantic-only hit (no lexical token overlap) gets its snippet
 *  from the best-matching chunk so the result still explains itself. */
async function searchHybrid(
	corpus: Corpus,
	req: SearchRequest,
	limit: number,
	audience: SearchAudience,
	embedding: SearchEmbedding,
): Promise<HybridOutcome> {
	const index = getBm25Index(corpus);
	const qTokens = new Set(tokenize(req.query));
	const lineMatches = (line: string) => tokenize(line).some((t) => qTokens.has(t));

	const bm25Paths = scoreBm25(index, req.query)
		.sort((a, b) => b.score - a.score || b.doc.mtimeMs - a.doc.mtimeMs)
		.map((s) => s.doc.path);

	let waitExpired = false;
	const denseWork = (async (): Promise<{vec: VecIndex; dense: DenseHit[]} | null> => {
		const vec = await getVecIndex(corpus, audience, embedding.passages);
		if (waitExpired || !vec) return null;
		const dense = await denseRank(vec, req.query, embedding.query, audience === "section");
		if (waitExpired || !dense) return null;
		return {vec, dense};
	})();
	const denseOutcome = await awaitWithin(denseWork, SEARCH_MODEL_WAIT_MS, () => {
		waitExpired = true;
	});
	if (denseOutcome === MODEL_WAIT_EXPIRED) {
		return {hits: searchBm25(corpus, req, limit, audience), searchMode: "keyword-only", keywordOnlyReason: MODEL_LOADING_REASON};
	}
	if (denseOutcome === null) {
		return {hits: searchBm25(corpus, req, limit, audience), searchMode: "keyword-only", keywordOnlyReason: keywordOnlyReasonNow()};
	}
	const {vec, dense} = denseOutcome;

	const denseByPath = new Map(dense.map((d) => [vec.docs[d.docIdx].path, d]));
	const fused = rrfFuseScored([bm25Paths, dense.map((d) => vec.docs[d.docIdx].path)]);
	const docByPath = new Map(corpus.docs.map((d) => [d.path, d]));
	const hits: RankedSearchHit[] = [];
	for (const {path, score} of fused) {
		if (hits.length >= limit) break;
		const doc = docByPath.get(path);
		if (!doc || !inScope(doc, req)) continue;
		const {matchedIn, snippet: lexical} = lexicalHit(corpus, doc, qTokens, lineMatches);
		let snippet = lexical;
		if (snippet === null && denseByPath.has(path)) {
			// Semantic-only hit: surface the best-matching chunk as the snippet.
			matchedIn.push("body");
			const chunk = (denseByPath.get(path) as {bestChunkText: string}).bestChunkText;
			const clipped = chunk.length > MAX_SNIPPET_CHARS ? `${chunk.slice(0, MAX_SNIPPET_CHARS)}…` : chunk;
			snippet = redactSecrets(clipped).text;
		}
		hits.push({...labelHit(corpus, {path: doc.path, h1: doc.h1, suffix: doc.suffix, mtimeMs: doc.mtimeMs, matchedIn, snippet}), score});
	}
	if (audience === "global") logSearch(req.query, "hybrid", hits);
	return {hits, searchMode: "hybrid", keywordOnlyReason: null};
}

/** Regex power-path (`regex: true`): a case-insensitive pattern over filename /
 *  H1 / body with the original additive field weighting. Kept for exact-pattern
 *  and ID lookups that token-based BM25 can't express. */
function searchRegex(corpus: Corpus, req: SearchRequest, limit: number): SearchHit[] {
	const matches = compileMatcher(req.query, true);
	const scored: ScoredHit[] = [];
	for (const doc of corpus.docs) {
		if (!inScope(doc, req)) continue;
		const matchedIn: SearchHit["matchedIn"] = [];
		let score = 0;
		if (matches(doc.basename)) {
			matchedIn.push("filename");
			score += 5;
		}
		if (doc.h1 && matches(doc.h1)) {
			matchedIn.push("title");
			score += 4;
		}
		const body = corpusBody(corpus, doc.path);
		let snippet: string | null = null;
		if (matches(body)) {
			matchedIn.push("body");
			score += 2;
			snippet = findSnippet(body, matches);
		}
		if (matchedIn.length === 0) continue;
		scored.push({
			hit: {path: doc.path, h1: doc.h1, suffix: doc.suffix, mtimeMs: doc.mtimeMs, matchedIn, snippet},
			score,
		});
	}
	scored.sort((a, b) => b.score - a.score || b.hit.mtimeMs - a.hit.mtimeMs);
	const top = scored.slice(0, limit);
	logSearch(req.query, "regex", top.map((s) => ({path: s.hit.path, score: s.score})));
	return top.map((s) => labelHit(corpus, s.hit));
}

function searchLimit(limit: number | undefined): number {
	return Math.max(1, Math.min(limit ?? DEFAULT_SEARCH_LIMIT, MAX_SEARCH_LIMIT));
}

export function createFileCorpusSectionPort(options: FileCorpusSectionOptions): CorpusSectionPort {
	return bindFileCorpusSectionPort(options, async (corpus, {query, limit}, embedding) => {
		const hits = embedding === undefined
			? {hits: searchBm25(corpus, {query}, searchLimit(limit), "section"), searchMode: "keyword-only" as const}
			: await searchHybrid(corpus, {query}, searchLimit(limit), "section", embedding);
		return {hits: hits.hits, searchMode: hits.searchMode};
	});
}

export async function searchDocs(req: SearchRequest): Promise<SearchDocsResult> {
	if (typeof req.query !== "string" || req.query.trim().length === 0) {
		throw new ReadError("INVALID_PATH", "search query is empty");
	}
	const corpus = await loadCorpus(req.corpus, true);
	assertCorpusComplete(corpus);
	const limit = searchLimit(req.limit);
	const search = req.regex
		? {hits: searchRegex(corpus, req, limit), searchMode: "regex" as const, keywordOnlyReason: null}
		: await searchHybrid(corpus, req, limit, "global", defaultSearchEmbedding);
	const hits = search.hits.map((hit) => {
		const unranked: SearchHit & {score?: number} = {...hit};
		delete unranked.score;
		return unranked;
	}) as SearchDocsResult;
	hits.corpusFreshness = corpus.freshness;
	hits.snapshotCommit = null;
	hits.searchMode = search.searchMode;
	hits.keywordOnlyReason = search.keywordOnlyReason;
	return hits;
}

export interface IndexStatus {
	/** The engine a search would be served by right now. */
	engine: "hybrid" | "bm25";
	docCount: number;
	embedder: {model: string; dim: number; enabled: boolean};
	/** Whether the dense layer is degraded, and why (null when healthy). */
	dense: {degraded: boolean; reason: string | null; reasonCode: DenseUnavailableReason["code"] | null};
	vectorCache: {
		/** Total vectors persisted on disk (across all sessions). */
		size: number;
		/** Stats from this session's last index build, with cache hit-rate. Null if
		 *  no build ran (dense disabled / embedder unavailable). */
		lastBuild: (VecBuildStats & {hitRate: number}) | null;
	};
}

/** index_status (CAI-133): the boot-line engine/cache/embedder state, made
 *  queryable from a client. Deliberately CHEAP and NON-WEDGING: it must stay
 *  responsive precisely when search is stuck, so it reads module-level state and
 *  the last build's stats, and NEVER triggers a dense build (which is the heavy,
 *  embedder-bound path that can stall on a cold model load). `engine` is the
 *  engine a search WOULD use; `lastBuild` is null until a search has actually
 *  built the dense index this session. */
export async function getIndexStatus(opts?: {corpus?: CorpusOptions}): Promise<IndexStatus> {
	const corpus = await loadCorpus(opts?.corpus, true);
	assertCorpusComplete(corpus);
	const enabled = denseEnabled();
	const unavailable = denseUnavailableReason();
	const stats = getLastVecBuildStats();
	const lastBuild = stats
		? {...stats, hitRate: stats.distinctChunks > 0 ? stats.cacheHits / stats.distinctChunks : 0}
		: null;
	const reason = unavailable
		? `keyword-only: ${unavailable.detail}`
		: lastBuild
			? null
			: "dense enabled but not yet built this session (no search has run, or the first build is in flight)";
	return {
		engine: enabled ? "hybrid" : "bm25",
		docCount: corpus.docs.length,
		embedder: {model: EMBED_MODEL_ID, dim: EMBED_DIM, enabled},
		dense: {degraded: !enabled, reason, reasonCode: unavailable?.code ?? null},
		vectorCache: {size: vecCacheCount(), lastBuild},
	};
}

/** A similarity tool has no keyword fallback, so when it cannot run it names why (CAI-2457). */
function withUnavailableReason<Result extends {available: boolean; unavailableReason: DenseUnavailableReason | null}>(
	result: Omit<Result, "unavailableReason">,
): Result {
	return {...result, unavailableReason: result.available ? null : denseUnavailableReason()} as Result;
}

export interface FindDuplicatesRequest {
	/** If set, return near-dups of this one existing doc; otherwise full-corpus scan. */
	relativePath?: string;
	corpus?: CorpusOptions;
	signal?: AbortSignal;
}

export interface FindDuplicatesResult {
	mode: "scan" | "doc";
	/** False when the embedder is unavailable: near-dup detection needs dense
	 *  vectors and has no keyword fallback (cosine IS the signal). */
	available: boolean;
	/** Why it is unavailable: null when `available`, or when the embedder is fine but the anchor has no vector. */
	unavailableReason: DenseUnavailableReason | null;
	/** scan mode: every flagged eligible pair, sorted by descending cosine. */
	pairs?: DupPair[];
	/** doc mode: the anchor path + its near-dups. */
	anchor?: string;
	hits?: DupHit[];
}

/** Near-duplicate / overlap detection (CAI-122). No `relativePath` → full-corpus
 *  scan; with one → the near-dups of that existing doc. Reuses the D1.0 dense
 *  index. `available: false` when the embedder is down (no keyword fallback:
 *  cosine is the whole signal). The handoff genre + sub-MIN_BODY docs are
 *  excluded inside the engine (see dedupe.ts). */
export async function findDuplicates(req: FindDuplicatesRequest): Promise<FindDuplicatesResult> {
	const corpus = await loadCorpus(req.corpus);
	assertCorpusComplete(corpus);
	const index = await getVecIndex(corpus);
	if (req.relativePath) {
		if (!index) return withUnavailableReason<FindDuplicatesResult>({mode: "doc", available: false, anchor: req.relativePath, hits: []});
		const path = req.relativePath;
		const body = corpus.bodies.get(`${corpus.root}/${path}`);
		// Only in-corpus paths resolve: `_inbox/` + traversal targets are absent
		// from `bodies`, so this is path-safe without a separate sanitizer.
		if (body === undefined) throw new ReadError("NOT_FOUND", `no such doc in corpus: ${path}`);
		const basename = path.slice(path.lastIndexOf("/") + 1);
		const hits = await duplicatesOfText(corpus, index, body, basename, path);
		return withUnavailableReason<FindDuplicatesResult>({mode: "doc", available: hits !== null, anchor: path, hits: hits ?? []});
	}
	if (!index) return withUnavailableReason<FindDuplicatesResult>({mode: "scan", available: false, pairs: []});
	return withUnavailableReason<FindDuplicatesResult>({mode: "scan", available: true, pairs: await runInTurns(nearDuplicatesScan(corpus, index), req.signal)});
}

/** Default scan cap: the corpus-wide gap scan can return hundreds of
 *  suggestions; the tool surfaces the highest-confidence slice and reports the
 *  total so the cap is never silent. */
const SUGGEST_SCAN_LIMIT = 100;

export interface SuggestLabelsRequest {
	/** If set, suggestions for this one existing doc; otherwise a full-corpus scan. */
	relativePath?: string;
	/** scan mode: max suggestions to return (default SUGGEST_SCAN_LIMIT). */
	limit?: number;
	corpus?: CorpusOptions;
	signal?: AbortSignal;
}

export interface SuggestLabelsResult {
	mode: "scan" | "doc";
	/** False when the embedder is unavailable: gap-finding needs dense vectors
	 *  (kNN cosine IS the signal; there's no keyword fallback). */
	available: boolean;
	/** Why it is unavailable: null when `available`, or when the embedder is fine but the anchor has no vector. */
	unavailableReason: DenseUnavailableReason | null;
	/** doc mode: the anchor path + its suggested labels. */
	anchor?: string;
	suggestions?: SuggestedLabel[];
	/** scan mode: highest-confidence suggestions across the corpus, capped. */
	scan?: DocSuggestion[];
	/** scan mode: total suggestions before the cap (so truncation isn't silent). */
	total?: number;
}

/** Tag/topic gap-finder (CAI-119). No `relativePath` → full-corpus scan; with one
 *  → that doc's missing labels. kNN label propagation over the D1.0 dense index:
 *  a label is suggested only when the doc's nearest neighbours already carry it.
 *  SUGGESTION-ONLY: it never writes. `available: false` when the embedder is
 *  down (cosine is the whole signal). See labels.ts for the measured gate. */
export async function suggestLabels(req: SuggestLabelsRequest): Promise<SuggestLabelsResult> {
	const corpus = await loadCorpus(req.corpus);
	assertCorpusComplete(corpus);
	const index = await getVecIndex(corpus);
	if (req.relativePath) {
		const path = req.relativePath;
		if (corpus.bodies.get(`${corpus.root}/${path}`) === undefined) {
			throw new ReadError("NOT_FOUND", `no such doc in corpus: ${path}`);
		}
		if (!index) return withUnavailableReason<SuggestLabelsResult>({mode: "doc", available: false, anchor: path, suggestions: []});
		const suggestions = suggestLabelsForDoc(corpus, index, path);
		return withUnavailableReason<SuggestLabelsResult>({mode: "doc", available: suggestions !== null, anchor: path, suggestions: suggestions ?? []});
	}
	if (!index) return withUnavailableReason<SuggestLabelsResult>({mode: "scan", available: false, scan: [], total: 0});
	const all = await runInTurns(labelScan(corpus, index), req.signal);
	const limit = req.limit && req.limit > 0 ? req.limit : SUGGEST_SCAN_LIMIT;
	return withUnavailableReason<SuggestLabelsResult>({mode: "scan", available: true, scan: all.slice(0, limit), total: all.length});
}

export interface TopicSuggestionEntry {
	readonly slug: string;
	readonly title: string;
	readonly confidence: number;
	readonly support: number;
	readonly exemplars: readonly string[];
}

export interface SuggestTopicsForEmbedTextRequest {
	readonly embedText: string;
	readonly corpus?: CorpusOptions;
	readonly waitMs?: number;
}

export type SuggestTopicsForEmbedTextResult =
	| Readonly<{status: "ok"; suggestions: readonly TopicSuggestionEntry[]}>
	| Readonly<{status: "loading"; reason: string}>
	| Readonly<{status: "unavailable"; reason: string}>;

/** Ranks topic suggestions on the warm reader within 4 s, leaving any cold model load running. */
export async function suggestTopicsForEmbedText(
	req: SuggestTopicsForEmbedTextRequest,
): Promise<SuggestTopicsForEmbedTextResult> {
	const waitMs = req.waitMs ?? TOPIC_SUGGESTION_READER_WAIT_MS;
	let waitExpired = false;
	const work = (async (): Promise<SuggestTopicsForEmbedTextResult> => {
		const corpus = await loadCorpus(req.corpus);
		if (waitExpired) return {status: "loading", reason: "still loading"};
		const nonTopicFailures = corpus.coverageFailures.filter((failure) => !isTopicCoverageFailure(failure, corpus.root));
		if (nonTopicFailures.length > 0) {
			const count = nonTopicFailures.length;
			return {
				status: "unavailable",
				reason: `Topic suggestions are unavailable because the corpus had incomplete coverage (${count} failure${count === 1 ? "" : "s"}).`,
			};
		}
		const index = await getVecIndex(corpus);
		if (waitExpired) return {status: "loading", reason: "still loading"};
		if (!index) {
			return {
				status: "unavailable",
				reason: "Topic suggestions are unavailable because the embedder or dense index did not load.",
			};
		}
		const computed = await suggestLabelsForEmbedText(corpus, index, req.embedText);
		if (waitExpired) return {status: "loading", reason: "still loading"};
		if (computed === null) {
			return {
				status: "unavailable",
				reason: "Topic suggestions are unavailable because the embedder did not produce a passage vector.",
			};
		}
		const titles = new Map(
			corpus.topics.filter((topic) => isValidSlug(topic.slug)).map((topic) => [topic.slug, topic.title]),
		);
		const suggestions: TopicSuggestionEntry[] = computed
			.filter((suggestion) => suggestion.kind === "topic" && titles.has(suggestion.value))
			.map((suggestion) => ({
				slug: suggestion.value,
				title: titles.get(suggestion.value) ?? "untitled",
				confidence: suggestion.confidence,
				support: suggestion.support,
				exemplars: suggestion.exemplars.slice(0, 2),
			}));
		return {status: "ok", suggestions};
	})();
	const outcome = await awaitWithin(work, waitMs, () => {
		waitExpired = true;
	});
	if (outcome === MODEL_WAIT_EXPIRED) {
		return {status: "loading", reason: "still loading"};
	}
	return outcome;
}

/** Default scan cap for the bridge funnel: fewer than label gaps (cross-domain
 *  bridges are rarer + each carries two excerpts), but still capped + reported. */
const BRIDGE_SCAN_LIMIT = 50;

export interface SuggestBridgesRequest {
	/** If set, bridges anchored on this one existing doc; otherwise a full scan. */
	relativePath?: string;
	/** scan mode: max bridges to return (default BRIDGE_SCAN_LIMIT). */
	limit?: number;
	corpus?: CorpusOptions;
	signal?: AbortSignal;
}

export interface SuggestBridgesResult {
	mode: "scan" | "doc";
	/** False when the embedder is unavailable on a cache miss (chunked cosine IS
	 *  the whole signal: no keyword fallback). */
	available: boolean;
	/** Why it is unavailable: null when `available`, or when the embedder is fine but the anchor has no vector. */
	unavailableReason: DenseUnavailableReason | null;
	/** doc mode: the anchor + its cross-domain bridges. */
	anchor?: string;
	hits?: BridgeHit[];
	/** scan mode: highest-similarity bridges across the corpus, capped. */
	bridges?: BridgeCandidate[];
	/** scan mode: total before the cap (so truncation isn't silent). */
	total?: number;
}

export async function suggestBridgesFromCorpus(
	corpus: Corpus,
	limit?: number,
	signal?: AbortSignal,
): Promise<SuggestBridgesResult> {
	assertCorpusComplete(corpus);
	const index = await getChunkedIndex(corpus);
	if (!index) return withUnavailableReason<SuggestBridgesResult>({mode: "scan", available: false, bridges: [], total: 0});
	const all = await runInTurns(bridgeScan(corpus, index), signal);
	const cap = limit && limit > 0 ? limit : BRIDGE_SCAN_LIMIT;
	return withUnavailableReason<SuggestBridgesResult>({mode: "scan", available: true, bridges: all.slice(0, cap), total: all.length});
}

/** Cross-domain bridge funnel (CAI-120). No `relativePath` → full-corpus scan;
 *  with one → bridges anchored on that doc. The Stage-1 of a two-stage pipeline:
 *  a deterministic funnel emitting judge-ready candidates (an LLM judge is a
 *  later phase). SUGGESTION-ONLY. `available: false` when the embedder is down on
 *  a cache miss. See bridges.ts for the measured funnel. */
export async function suggestBridges(req: SuggestBridgesRequest): Promise<SuggestBridgesResult> {
	const corpus = await loadCorpus(req.corpus);
	if (!req.relativePath) {
		return suggestBridgesFromCorpus(corpus, req.limit, req.signal);
	}
	assertCorpusComplete(corpus);
	const index = await getChunkedIndex(corpus);
	const path = req.relativePath;
	if (corpus.bodies.get(`${corpus.root}/${path}`) === undefined) {
		throw new ReadError("NOT_FOUND", `no such doc in corpus: ${path}`);
	}
	if (!index) return withUnavailableReason<SuggestBridgesResult>({mode: "doc", available: false, anchor: path, hits: []});
	const hits = await runInTurns(docBridgeScan(corpus, index, path), req.signal);
	return withUnavailableReason<SuggestBridgesResult>({mode: "doc", available: hits !== null, anchor: path, hits: hits ?? []});
}

export interface GetDocRequest {
	relativePath: string;
	/** Also fetch app-DB status + recent audit for this path (best-effort). */
	includeStatus?: boolean;
	typed?: boolean;
	corpus?: CorpusOptions;
}

export interface GetDocResult {
	path: string;
	h1: string | null;
	suffix: TypeSuffix;
	jiraKeys: string[];
	mtimeMs: number;
	/** Full body, secret-redacted. */
	content: string;
	html?: HtmlDocument;
	/** Count of redacted runs (0 = clean). Surfaced so the reader knows the body
	 *  was scrubbed. */
	redactions: number;
	/** sha256 of the file's bytes, for aidb_update's expected_sha256. */
	sha256?: string;
	/** Derived from the same bytes as `content` and `h1`. */
	provenance: DocProvenance;
	snapshotCommit: SnapshotCommit;
	status?: DocStatus | null;
	audit?: AuditRow[];
	corpusFreshness?: Corpus["freshness"];
}

/** Resolve an AIDB-relative read path to an absolute path that is proven to be
 *  a regular file inside the tree, with no symlink in the resolved chain. */
async function resolveExistingDoc(root: string, relPath: string): Promise<string> {
	const targetAbs = join(root, ...relPath.split("/"));
	let info;
	try {
		info = await lstat(targetAbs);
	} catch (e) {
		if ((e as NodeJS.ErrnoException).code === "ENOENT") {
			throw new ReadError("NOT_FOUND", `no such doc: ${relPath}`);
		}
		throw new ReadError("IO_ERROR", `lstat failed: ${(e as Error).message}`);
	}
	if (info.isSymbolicLink()) {
		throw new ReadError("SYMLINK_IN_PATH", `refusing to read a symlink: ${relPath}`);
	}
	if (!info.isFile()) {
		throw new ReadError("NOT_FOUND", `not a regular file: ${relPath}`);
	}
	// Containment: the canonical path must stay inside the canonical root.
	const rootReal = await realpath(root);
	const fileReal = await realpath(targetAbs);
	const resolvedRelativePath = relative(rootReal, fileReal);
	if (isKnowledgePath(resolvedRelativePath)) throw new ReadError("IS_KNOWLEDGE", KNOWLEDGE_PATH_REFUSAL);
	if (isAgentProfilePath(resolvedRelativePath)) {
		throw new ReadError("NOT_FOUND", "no such corpus document");
	}
	if (fileReal !== rootReal && !fileReal.startsWith(rootReal + sep)) {
		throw new ReadError("ESCAPES_ROOT", `resolved path escapes the AIDB root: ${relPath}`);
	}
	return fileReal;
}

async function readMarkdownDoc(cleanRel: string, corpus: Corpus, typed: boolean | undefined): Promise<GetDocResult> {
	const abs = await resolveExistingDoc(corpus.root, cleanRel);
	const bytes = await readFile(abs);
	const raw = bytes.toString("utf8");
	const redact = typed ? redactPinnedSecrets : redactSecrets;
	const {text: content, count: redactions} = redact(raw);
	const doc = corpus.docs.find((d) => d.path === cleanRel);
	return {
		path: cleanRel,
		h1: extractH1(content),
		suffix: doc?.suffix ?? "none",
		jiraKeys: doc?.jiraKeys ?? [],
		mtimeMs: doc?.mtimeMs ?? 0,
		content,
		redactions,
		// A redacted read is not the text a writer would replace, so it names none.
		...(redactions === 0 ? {sha256: createHash("sha256").update(bytes).digest("hex")} : {}),
		provenance: readProvenance(cleanRel, raw),
		snapshotCommit: null,
		corpusFreshness: corpus.freshness,
	};
}

async function readHtmlDoc(path: string, corpus: Corpus, identity?: CorpusOptions["rootIdentity"]): Promise<GetDocResult> {
	const {content, html, mtimeMs} = await readHtmlFile(corpus.root, path, {identity});
	return {
		path, content, html, mtimeMs, h1: html.title, suffix: html.kind, redactions: 0,
		jiraKeys: extractJiraKeys(html.visibleText),
		provenance: readProvenance(path, "", {classifyHandoff: false}),
		snapshotCommit: null,
		corpusFreshness: corpus.freshness,
	};
}

export async function getDoc(req: GetDocRequest): Promise<GetDocResult> {
	const cleanRel = sanitizeReadPath(req.relativePath, true);
	const corpus = await loadCorpus(req.corpus);
	assertCorpusComplete(corpus);
	const result = isHtmlPath(cleanRel)
		? await readHtmlDoc(cleanRel, corpus, req.corpus?.rootIdentity)
		: await readMarkdownDoc(cleanRel, corpus, req.typed);
	if (req.includeStatus) {
		result.status = getDocStatus(cleanRel);
		result.audit = getAuditTrail(cleanRel);
	}
	return result;
}

export interface BacklinksResult {
	path: string;
	/** Docs that wikilink TO this doc (resolved, sorted). */
	inbound: string[];
	/** Docs this doc wikilinks to (resolved targets, deduped + sorted). */
	outbound: string[];
}

export async function getBacklinks(relativePath: string, opts?: CorpusOptions, signal?: AbortSignal): Promise<BacklinksResult> {
	const cleanRel = sanitizeReadPath(relativePath);
	const corpus = await loadCorpus(opts);
	assertCorpusComplete(corpus);
	const index = await runInTurns(backlinkScan(corpus.docs, corpus.bodies, corpus.root), signal);
	const inbound = index.get(cleanRel) ?? [];

	const resolver = buildWikiResolver(corpus.docs);
	const body = corpus.bodies.get(`${corpus.root}/${cleanRel}`) ?? "";
	const outbound = new Set<string>();
	for (const piece of splitWikilinks(stripCode(body))) {
		if (piece.type !== "wikilink") continue;
		const resolved = resolver.resolve(piece.token.target);
		if (resolved && resolved.path !== cleanRel) outbound.add(resolved.path);
	}
	return {path: cleanRel, inbound: [...inbound], outbound: [...outbound].sort()};
}

/** Mirror of wikilink.ts's private stripCode (inline + fenced) so a `[[x]]` in a
 *  code sample doesn't manufacture a phantom outbound link. */
function stripCode(body: string): string {
	return body.replace(/```[\s\S]*?```/g, "").replace(/`[^`\n]*`/g, "");
}

export interface GraphRequest {
	/** Exactly one anchor: an AIDB-relative doc path, a topic slug, or a ticket key. */
	doc?: string;
	topic?: string;
	ticket?: string;
	corpus?: CorpusOptions;
}

export interface GraphResult {
	anchor: {kind: "doc" | "topic" | "ticket"; id: string};
	docs: string[];
	tickets: string[];
	topics: string[];
}

/** Normalize a topic-listed doc path for comparison against ParsedDoc.path
 *  (topic manifests store AIDB-relative paths; tolerate a stray leading slash). */
function normDocRef(p: string): string {
	return p.replace(/^\/+/, "");
}

function topicMatchesDoc(topic: ParsedTopic, relPath: string): boolean {
	return topic.docs.some((d) => normDocRef(d) === relPath);
}

export async function getGraph(req: GraphRequest): Promise<GraphResult> {
	const anchors = [req.doc, req.topic, req.ticket].filter((a) => a !== undefined);
	if (anchors.length !== 1) {
		throw new ReadError("INVALID_PATH", "getGraph needs exactly one of: doc, topic, ticket");
	}
	const corpus = await loadCorpus(req.corpus);
	assertCorpusComplete(corpus);
	if (req.doc !== undefined) {
	const cleanRel = sanitizeReadPath(req.doc);
	const doc = corpus.docs.find((d) => d.path === cleanRel);
	const tickets = new Set<string>(doc?.jiraKeys ?? []);
	const topics = corpus.topics.filter((t) => topicMatchesDoc(t, cleanRel)).map((t) => t.slug);
	return {anchor: {kind: "doc", id: cleanRel}, docs: [], tickets: [...tickets].sort(), topics: topics.sort()};
}

	if (req.topic !== undefined) {
	const slug = req.topic.trim().toLowerCase();
	const topic = corpus.topics.find((t) => t.slug.toLowerCase() === slug);
	if (!topic) throw new ReadError("NOT_FOUND", `no such topic: ${req.topic}`);
	return {
		anchor: {kind: "topic", id: topic.slug},
		docs: topic.docs.map(normDocRef).filter((path) => !isKnowledgePath(path)).sort(),
		tickets: [...topic.tickets].sort(),
		topics: [],
	};
}

	// ticket
	const key = (req.ticket as string).trim().toUpperCase();
	const docs = corpus.docs.filter((d) => d.jiraKeys.includes(key)).map((d) => d.path);
	const topics = corpus.topics.filter((t) => t.tickets.includes(key)).map((t) => t.slug);
	return {anchor: {kind: "ticket", id: key}, docs: docs.sort(), tickets: [], topics: topics.sort()};
}

const RECURRENCE_KINDS = new Set<TypeSuffix>(["postmortem", "investigation"]);

export interface RecurrenceRequest {
	query: string;
	limit?: number;
	corpus?: CorpusOptions;
}

export interface RecurrenceHit {
	path: string;
	h1: string | null;
	suffix: TypeSuffix;
	/** Parsed incident frontmatter fields the recurrence check keys on. */
	symptom: string | null;
	rootCauseCategory: string | null;
	affectsStack: string | null;
	/** True = a sealed canonical record (no recurrence_of, or canonical: true).
	 *  Surfaced first per the recurrence-check contract. */
	canonical: boolean;
	matchedIn: ("symptom" | "category" | "stack" | "body" | "filename")[];
	snippet: string | null;
	/** Derived from the same body the snippet came from. */
	provenance: DocProvenance;
}

/** Read a single inline frontmatter scalar (first match), dequoted. */
function fmScalar(frontmatter: string, key: string): string | null {
	const re = new RegExp(`^${key}\\s*:\\s*(.*)$`, "im");
	const m = re.exec(frontmatter);
	if (!m) return null;
	const v = m[1].trim().replace(/^["']|["']$/g, "").trim();
	return v.length > 0 ? v : null;
}

export async function searchRecurrence(req: RecurrenceRequest): Promise<RecurrenceHit[]> {
	if (typeof req.query !== "string" || req.query.trim().length === 0) {
		throw new ReadError("INVALID_PATH", "recurrence query is empty");
	}
	const corpus = await loadCorpus(req.corpus);
	assertCorpusComplete(corpus);
	const matches = compileMatcher(req.query, false);
	const limit = Math.max(1, Math.min(req.limit ?? DEFAULT_SEARCH_LIMIT, MAX_SEARCH_LIMIT));

interface Scored {
	hit: RecurrenceHit;
	score: number;
}
const scored: Scored[] = [];
for (const doc of corpus.docs) {
	if (!RECURRENCE_KINDS.has(doc.suffix)) continue;
	const body = corpusBody(corpus, doc.path);
	const {frontmatter} = splitFrontmatter(body);
	const fm = frontmatter ?? "";

	const symptom = fmScalar(fm, "symptom");
	const rootCauseCategory = fmScalar(fm, "root_cause_category");
	const affectsStack = fmScalar(fm, "affects_stack");
	const recurrenceOf = fmScalar(fm, "recurrence_of");
	const canonicalFlag = (fmScalar(fm, "canonical") ?? "").toLowerCase() === "true";
	// Canonical = an explicit canonical:true, OR a postmortem that is not
	// itself a recurrence_of another (the sealed original): matches the
	// recurrence-check "surface the canonical FIRST" rule.
	const canonical = canonicalFlag || (doc.suffix === "postmortem" && recurrenceOf === null);

	const matchedIn: RecurrenceHit["matchedIn"] = [];
	let score = 0;
	if (symptom && matches(symptom)) {
		matchedIn.push("symptom");
		score += 6; // symptom is the primary match key
	}
	if (rootCauseCategory && matches(rootCauseCategory)) {
		matchedIn.push("category");
		score += 3;
	}
	if (affectsStack && matches(affectsStack)) {
		matchedIn.push("stack");
		score += 3;
	}
	if (matches(doc.basename)) {
		matchedIn.push("filename");
		score += 2;
	}
	let snippet: string | null = null;
	if (matches(body)) {
		matchedIn.push("body");
		score += 1;
		snippet = findSnippet(body, matches);
	}
	if (matchedIn.length === 0) continue;
	if (canonical) score += 2; // tie-break canonical ahead of recurrences
	scored.push({
		hit: {
			path: doc.path,
			h1: doc.h1,
			suffix: doc.suffix,
			symptom,
			rootCauseCategory,
			affectsStack,
			canonical,
			matchedIn,
			snippet,
			provenance: readProvenance(doc.path, body),
		},
		score,
	});
}
scored.sort(
	(a, b) =>
		b.score - a.score ||
		Number(b.hit.canonical) - Number(a.hit.canonical) ||
		(a.hit.path < b.hit.path ? -1 : 1),
);
return scored.slice(0, limit).map((s) => s.hit);
}

export interface DispositionLookupRequest {
	dedupeKey: string;
	corpus?: CorpusOptions;
}

interface DispositionDocument {
	path: string;
	h1: string | null;
	suffix: "logbook";
}

/** A matching logbook, labelled from the same body its entry was parsed from. */
interface DispositionSource extends DispositionDocument {
	provenance: DocProvenance;
}

interface DispositionMatch {
	entry: DispositionEntry;
	collection: "dispositions" | "parked";
	source: DispositionSource;
}

export type DispositionDocumentResult =
	| (DispositionDocument & {status: "absent"})
	| (DispositionDocument & {status: "parsed"})
	| (DispositionDocument & {status: "malformed"; error: string});

export interface DispositionLookupResult {
	matches: DispositionMatch[];
	documents: DispositionDocumentResult[];
	coverageFailures: CorpusCoverageFailure[];
}

type PathModule = Pick<typeof nodePath, "relative" | "sep">;

function relativizeCoveragePath(absolutePath: string, root: string, pathModule: PathModule = nodePath): string {
	const relativePath = pathModule.relative(root, absolutePath).split(pathModule.sep).join("/");
	return relativePath.length > 0 ? relativePath : ".";
}

function appendDispositionCoverage(result: DispositionLookupResult, rendered: string): string {
	if (result.coverageFailures.length === 0) return rendered;
	const failures = result.coverageFailures
		.map(
			(failure) =>
				`[UNAVAILABLE ${failure.operation}] ${sanitizeFilesystemRefusalMessage(failure.path)}: ${redactSecrets(
					sanitizeFilesystemRefusalMessage(failure.reason),
				).text}`,
		)
		.join("\n");
	return `${rendered}\n\nCorpus coverage incomplete:\n${failures}`;
}

export function formatDispositionMatches(result: DispositionLookupResult): string {
	const unavailableCount = result.documents.filter((document) => document.status === "malformed").length;
	if (result.documents.length === 0) {
		const message =
			result.coverageFailures.length > 0
				? "Disposition lookup UNAVAILABLE: corpus coverage failed before any logbook documents were examined."
				: "Disposition lookup UNAVAILABLE: no logbook documents were examined.";
		return appendDispositionCoverage(result, message);
	}
	if (result.matches.length > 0) {
		const message = result.matches
			.map(
				(match) =>
					`[${match.collection}] ${match.source.path}\n${formatProvenanceLine(match.source.provenance)}\n${redactSecrets(JSON.stringify(match.entry, null, 2)).text}`,
				)
				.join("\n\n");
		const unavailableNotice =
			unavailableCount > 0 ? `\n\n${unavailableCount} UNAVAILABLE logbook(s), see document read status.` : "";
		return appendDispositionCoverage(result, `${message}${unavailableNotice}`);
	}
	const readableCount = result.documents.length - unavailableCount;
	if (unavailableCount > 0) {
		return appendDispositionCoverage(
			result,
			`No exact match among ${readableCount} readable logbook(s); ${unavailableCount} UNAVAILABLE, see document read status.`,
		);
	}
	return appendDispositionCoverage(result, `No exact dedupe_key match among ${readableCount} readable logbook(s).`);
}

export function formatDispositionDocumentStatus(document: DispositionDocumentResult): string {
	if (document.status === "malformed") {
		return `[UNAVAILABLE malformed] ${document.path}: ${redactSecrets(document.error).text}`;
	}
	return `[${document.status}] ${document.path}`;
}

export async function lookupDisposition(req: DispositionLookupRequest): Promise<DispositionLookupResult> {
	if (typeof req.dedupeKey !== "string" || req.dedupeKey.length === 0) {
		throw new ReadError("INVALID_PATH", "disposition dedupe_key is empty");
	}
	const corpus = await loadCorpus(req.corpus);
	assertCorpusComplete(corpus);
const matches: DispositionMatch[] = [];
const documents: DispositionDocumentResult[] = [];
for (const document of corpus.docs) {
	if (document.suffix !== "logbook") continue;
	const reference: DispositionDocument = {path: document.path, h1: document.h1, suffix: "logbook"};
	const body = corpus.bodies.get(`${corpus.root}/${document.path}`);
	if (body === undefined) {
		documents.push({...reference, status: "malformed", error: "Corpus body unavailable"});
		continue;
	}
	const parsed = parseDispositionBlock(body);
	if (parsed.status === "malformed") {
		documents.push({...reference, status: "malformed", error: parsed.error});
		continue;
	}
	documents.push({...reference, status: parsed.status});
	if (parsed.status === "absent") continue;
	const source: DispositionSource = {...reference, provenance: readProvenance(document.path, body)};
	for (const entry of parsed.dispositions) {
		if (entry.dedupe_key === req.dedupeKey) matches.push({entry, collection: "dispositions", source});
	}
	for (const entry of parsed.parked) {
		if (entry.dedupe_key === req.dedupeKey) matches.push({entry, collection: "parked", source});
	}
}
const coverageFailures = corpus.coverageFailures.map((failure) => ({
	...failure,
	path: relativizeCoveragePath(failure.path, corpus.root),
}));
return {matches, documents, coverageFailures};
}
