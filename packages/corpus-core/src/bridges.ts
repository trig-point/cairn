/*
 * @cairn/mcp: cross-domain bridge funnel (CAI-120, D1.2). The Stage-1 of a
 * two-stage discovery pipeline: a cheap, deterministic funnel that drops the
 * O(n²) ocean of doc pairs to a tiny, judge-ready puddle. (Stage 2: an LLM
 * judge that confirms each survivor is a real shared *idea* vs a coincidental
 * format match, and writes the rationale: is a later phase; this tool's payload
 * is shaped to feed it directly.)
 *
 * Why "bridge" and not "related docs": the CAI-120 critique is blunt that
 * "vector-near" is trivially true (two auth ADRs are similar, so what): a graph
 * of related-things-are-related is noise wearing an insight costume. The D1.0
 * spike measured plain related-docs at ~0.47 hit@5, marginal. So this is NOT
 * top-k-nearest. It's the rare gem: a connection across a boundary you keep
 * separate, that you didn't already encode.
 *
 * Measured on the live 433-doc corpus (the threshold pass that reshaped the
 * slice): the signal is NOT at the topic boundary: cross-topic-same-domain
 * pairs are dominated by shared boilerplate and obvious same-project facets. The
 * gems live at the DOMAIN boundary: "you independently chose Feature-Sliced
 * Design in two different orgs", "design-token work spans three projects",
 * "one repo adopted TanStack Query, another rejected it for auth". So the funnel
 * is cross-DOMAIN by construction (`_global/<org>` differs), which is also the
 * strongest form of the critique's "cross-cluster" requirement.
 *
 * Funnel stages (each an exclusion measured to remove a false-positive class):
 *   1. chunked-dense (chunk.ts chunkDoc: chunking is the discovery lever; whole-
 *      doc blurs the one shared section). Doc similarity = best chunk-pair cosine
 *      BELOW CHUNK_CAP: a chunk pair at/above the cap is copied boilerplate
 *      (handoff scaffolding, setup-guide preambles), not a shared idea, so it's
 *      excluded from the max so the real shared section can surface.
 *   2. cross-domain only (different `_global/<org>`).
 *   3. drop authored/obvious edges: already wikilinked (either way), shared Jira
 *      key, shared filename stem (versioned copy).
 *   4. drop low-information genres that match on FORMAT not idea: handoffs
 *      (template floor) + status/inventory/export dumps (measured noise).
 *   5. SIM_FLOOR band + top-N per node cap (the critique's "capped, not every
 *      edge over a threshold").
 *
 * SUGGESTION-ONLY, stateless. It never writes an edge. Dismissals-remembered /
 * dashed-rendering / show-suggested toggle are the consuming UI's job (CAI-124).
 */
import {backlinkScan, type ParsedDoc} from "@cairn/core";
import {chunkDoc} from "./chunk.ts";
import type {Corpus} from "./corpus.ts";
import {sharedStem} from "./dedupe.ts";
import {denseEnabled, embedPassages} from "./embed.ts";
import {readProvenance, type DocProvenance} from "./read-provenance.ts";
import {getCachedVectors, hashChunk, putVectors} from "./vec-store.ts";
import {runAtOnce} from "./turns.ts";

/** A chunk pair at/above this cosine is copied boilerplate, not a shared idea:
 *  excluded from the max-pool so the real shared section drives the score. */
const CHUNK_CAP = 0.93;
/** Doc-similarity floor to surface as a bridge at all (≈ `likely`). */
const SIM_FLOOR = 0.8;
/** Bridges at/above this are `strong` (the FSD / design-token / conventions
 *  gems clustered here on the live corpus). */
const SIM_STRONG = 0.85;
/** Max bridges per doc in a scan: keeps a hub doc from flooding the queue. */
const TOP_N_PER_NODE = 5;
/** Low-information genres whose similarity is format, not idea (measured noise):
 *  status / inventory / export dumps. Handoffs are excluded separately (path). */
const LOWINFO_RE = /(^|[-/])(status|inventory|export)(-|\.|$)/i;

type BridgeTier = "strong" | "likely";

export interface BridgeCandidate {
	pathA: string;
	pathB: string;
	/** `_global/<org>` of each side: the boundary this edge crosses. */
	domainA: string;
	domainB: string;
	/** Best non-boilerplate chunk-pair cosine, 0..1. */
	similarity: number;
	tier: BridgeTier;
	/** The matching chunk texts: the evidence a Stage-2 judge (or a human)
	 *  reads to decide "shared idea?" vs "shared format?". */
	excerptA: string;
	excerptB: string;
	provenanceA: DocProvenance;
	provenanceB: DocProvenance;
}

/** A bridge anchored on a queried doc (per-doc mode): the other side + evidence. */
export interface BridgeHit {
	path: string;
	domain: string;
	similarity: number;
	tier: BridgeTier;
	excerptA: string;
	excerptB: string;
	provenanceA: DocProvenance;
	provenanceB: DocProvenance;
}

interface ChunkedIndex {
	/** docIdx → its chunk vectors (aligned with `texts`). */
	vecs: Float32Array[][];
	/** docIdx → its chunk texts. */
	texts: string[][];
}

const indexCache = new WeakMap<Corpus["bodies"], Promise<ChunkedIndex | null>>();

// Persist in groups so interrupted builds retain completed work.
const BRIDGE_EMBED_SAVE_BATCH = 256;
const DOCS_PER_TURN = 64;
// Each pair compares every chunk of two documents, so a batch is small.
const PAIRS_PER_TURN = 64;

/** Build-or-reuse the chunked dense index for a Corpus (memoized; the build
 *  promise is cached so a turn's burst shares one embed pass). Returns null when
 *  the embedder is needed for a cache miss and unavailable. A warm content-hash
 *  cache builds with zero embedding. */
export function getChunkedIndex(corpus: Corpus): Promise<ChunkedIndex | null> {
	let p = indexCache.get(corpus.bodies);
	if (!p) {
		p = buildChunkedIndex(corpus);
		indexCache.set(corpus.bodies, p);
		const pending = p;
		void pending.catch(() => {
			if (indexCache.get(corpus.bodies) === pending) indexCache.delete(corpus.bodies);
		});
	}
	return p;
}

async function buildChunkedIndex(corpus: Corpus): Promise<ChunkedIndex | null> {
	// Honor the dense kill-switch BEFORE touching the cache: else a warm chunk
	// cache would let bridges keep serving under CAIRN_DISABLE_DENSE=1, breaking
	// the "DISABLE_DENSE = deterministic dark" contract the whole-doc index
	// (hybrid.ts) already upholds. The CAIRN_EMBED_INIT_TIMEOUT_MS stall path is
	// unaffected (it doesn't flip denseEnabled), so a warm cache still serves
	// there: the intended asymmetry.
	if (!denseEnabled()) return null;
	const texts: string[][] = [];
	const hashes: string[][] = [];
	const allHashes = new Set<string>();
	for (const [position, document] of corpus.docs.entries()) {
		// Shared by every caller, so it gives way and no single cancel stops it.
		if (position % DOCS_PER_TURN === DOCS_PER_TURN - 1) await new Promise((resolve) => setImmediate(resolve));
		const body = corpus.bodies.get(`${corpus.root}/${document.path}`) ?? "";
		const chunks = chunkDoc(body);
		texts.push(chunks);
		const documentHashes = chunks.map(hashChunk);
		hashes.push(documentHashes);
		for (const hash of documentHashes) allHashes.add(hash);
	}
	const distinct = [...allHashes];
	const cached = getCachedVectors(distinct);
	const missing = distinct.filter((hash) => !cached.has(hash));
	if (missing.length > 0 && !await cacheMissingChunks(missing, hashes, texts, cached)) return null;
	const vecs = hashes.map((documentHashes) => documentHashes.map((hash) => cached.get(hash)).filter(Boolean) as Float32Array[]);
	return {vecs, texts};
}

async function cacheMissingChunks(
	missing: string[],
	hashes: string[][],
	texts: string[][],
	cached: Map<string, Float32Array>,
): Promise<boolean> {
	const hashToText = new Map<string, string>();
	for (let documentIndex = 0; documentIndex < hashes.length; documentIndex++) {
		for (let chunkIndex = 0; chunkIndex < hashes[documentIndex].length; chunkIndex++) {
			const hash = hashes[documentIndex][chunkIndex];
			if (!hashToText.has(hash)) hashToText.set(hash, texts[documentIndex][chunkIndex]);
		}
	}
	for (let offset = 0; offset < missing.length; offset += BRIDGE_EMBED_SAVE_BATCH) {
		const batch = missing.slice(offset, offset + BRIDGE_EMBED_SAVE_BATCH);
		const vecs = await embedPassages(batch.map((hash) => hashToText.get(hash) as string));
		if (vecs === null) return false;
		const entries = batch.map((hash, vectorIndex) => ({hash, vec: vecs[vectorIndex]}));
		putVectors(entries);
		for (const {hash, vec} of entries) cached.set(hash, vec);
	}
	return true;
}

function cosine(a: Float32Array, b: Float32Array): number {
	let dot = 0;
	for (let i = 0; i < a.length; i++) dot += a[i] * b[i];
	return dot;
}

/** `_global/<org>`: the domain key a bridge must cross. */
function domainOf(path: string): string {
	return path.split("/").slice(0, 2).join("/");
}

/** A doc whose similarity to others is dominated by format, not idea: the
 *  handoff genre (template floor) or a status/inventory/export dump. */
function isLowInfo(doc: ParsedDoc): boolean {
	return doc.path.includes("/handoffs/") || LOWINFO_RE.test(doc.basename);
}

/** Best non-boilerplate chunk-pair cosine between two docs + the matching chunk
 *  indices. -1 (with no indices) when neither has eligible chunks. */
function bestChunkPair(
	index: ChunkedIndex,
	a: number,
	b: number,
): {sim: number; ia: number; ib: number} {
	let sim = -1;
	let ia = -1;
	let ib = -1;
	const A = index.vecs[a];
	const B = index.vecs[b];
	for (let x = 0; x < A.length; x++) {
		for (let y = 0; y < B.length; y++) {
			const c = cosine(A[x], B[y]);
			if (c > sim && c < CHUNK_CAP) {
				sim = c;
				ia = x;
				ib = y;
			}
		}
	}
	return {sim, ia, ib};
}

interface Exclusions {
	linked: Set<string>;
	pairKey: (a: string, b: string) => string;
}

function* buildExclusions(corpus: Corpus): Generator<void, Exclusions, void> {
	const back = yield* backlinkScan(corpus.docs, corpus.bodies, corpus.root);
	const linked = new Set<string>();
	const pairKey = (a: string, b: string) => (a < b ? `${a}|${b}` : `${b}|${a}`);
	for (const [target, sources] of back) for (const s of sources) linked.add(pairKey(target, s));
	return {linked, pairKey};
}

/** True when an a↔b pair is an authored/obvious edge that disqualifies it as a
 *  *novel* bridge: same domain, already wikilinked, shared Jira key, or shared
 *  filename stem (a versioned copy). */
function isObviousEdge(corpus: Corpus, ex: Exclusions, a: number, b: number): boolean {
	const da = corpus.docs[a];
	const db = corpus.docs[b];
	if (domainOf(da.path) === domainOf(db.path)) return true;
	if (ex.linked.has(ex.pairKey(da.path, db.path))) return true;
	if (da.jiraKeys.some((k) => db.jiraKeys.includes(k))) return true;
	if (sharedStem(da.basename, db.basename)) return true;
	return false;
}

function tierOf(sim: number): BridgeTier {
	return sim >= SIM_STRONG ? "strong" : "likely";
}

function clip(text: string): string {
	return text.replace(/\s+/g, " ").trim().slice(0, 280);
}

function bridgeProvenance(corpus: Corpus, docIndex: number): DocProvenance {
	const document = corpus.docs[docIndex];
	if (document === undefined) throw new Error(`Bridge document unavailable: index ${docIndex}`);
	const content = corpus.bodies.get(`${corpus.root}/${document.path}`);
	if (content === undefined) throw new Error(`Bridge document body unavailable: ${document.path}`);
	return readProvenance(document.path, content);
}

/** Eligible doc indices (have chunks, not low-info). */
function eligible(corpus: Corpus, index: ChunkedIndex): number[] {
	const out: number[] = [];
	for (let i = 0; i < corpus.docs.length; i++) {
		if (index.vecs[i]?.length && !isLowInfo(corpus.docs[i])) out.push(i);
	}
	return out;
}

/** Full-corpus scan: every cross-domain bridge above the floor, top-N per node,
 *  sorted by descending similarity. The Stage-1 funnel output: a judge-ready
 *  candidate array. */
export function suggestBridges(corpus: Corpus, index: ChunkedIndex): BridgeCandidate[] {
	return runAtOnce(bridgeScan(corpus, index));
}

export function* bridgeScan(corpus: Corpus, index: ChunkedIndex): Generator<void, BridgeCandidate[], void> {
	const ex = yield* buildExclusions(corpus);
	const elig = eligible(corpus, index);
	const raw: {a: number; b: number; sim: number; ia: number; ib: number}[] = [];
	let compared = 0;
	for (let x = 0; x < elig.length; x++) {
		for (let y = x + 1; y < elig.length; y++) {
			if (++compared % PAIRS_PER_TURN === 0) yield;
			const a = elig[x];
			const b = elig[y];
			if (isObviousEdge(corpus, ex, a, b)) continue;
			const r = bestChunkPair(index, a, b);
			if (r.sim >= SIM_FLOOR) raw.push({a, b, ...r});
		}
	}
	raw.sort((p, q) => q.sim - p.sim);

	// Cap per node: a hub doc can anchor at most TOP_N_PER_NODE bridges so it
	// can't flood the queue (the critique's "capped, not every edge").
	const perNode = new Map<number, number>();
	const out: BridgeCandidate[] = [];
	for (const r of raw) {
		if ((perNode.get(r.a) ?? 0) >= TOP_N_PER_NODE || (perNode.get(r.b) ?? 0) >= TOP_N_PER_NODE) continue;
		perNode.set(r.a, (perNode.get(r.a) ?? 0) + 1);
		perNode.set(r.b, (perNode.get(r.b) ?? 0) + 1);
		out.push({
			pathA: corpus.docs[r.a].path,
			pathB: corpus.docs[r.b].path,
			domainA: domainOf(corpus.docs[r.a].path),
			domainB: domainOf(corpus.docs[r.b].path),
			similarity: r.sim,
			tier: tierOf(r.sim),
			excerptA: clip(index.texts[r.a][r.ia] ?? ""),
			excerptB: clip(index.texts[r.b][r.ib] ?? ""),
			provenanceA: bridgeProvenance(corpus, r.a),
			provenanceB: bridgeProvenance(corpus, r.b),
		});
	}
	return out;
}

/** Cross-domain bridges anchored on one in-corpus doc (per-doc mode). Returns
 *  null when the doc isn't in the index, [] when it's low-info or has no bridge.
 *  Top-N by similarity for the anchor. */
export function bridgesForDoc(corpus: Corpus, index: ChunkedIndex, relativePath: string): BridgeHit[] | null {
	return runAtOnce(docBridgeScan(corpus, index, relativePath));
}

export function* docBridgeScan(corpus: Corpus, index: ChunkedIndex, relativePath: string): Generator<void, BridgeHit[] | null, void> {
	const a = corpus.docs.findIndex((d) => d.path === relativePath);
	if (a < 0 || !index.vecs[a]?.length) return null;
	if (isLowInfo(corpus.docs[a])) return [];
	const ex = yield* buildExclusions(corpus);
	const hits: BridgeHit[] = [];
	for (let b = 0; b < corpus.docs.length; b++) {
		if (b % PAIRS_PER_TURN === PAIRS_PER_TURN - 1) yield;
		if (b === a || !index.vecs[b]?.length || isLowInfo(corpus.docs[b])) continue;
		if (isObviousEdge(corpus, ex, a, b)) continue;
		const r = bestChunkPair(index, a, b);
		if (r.sim < SIM_FLOOR) continue;
		hits.push({
			path: corpus.docs[b].path,
			domain: domainOf(corpus.docs[b].path),
			similarity: r.sim,
			tier: tierOf(r.sim),
			excerptA: clip(index.texts[a][r.ia] ?? ""),
			excerptB: clip(index.texts[b][r.ib] ?? ""),
			provenanceA: bridgeProvenance(corpus, a),
			provenanceB: bridgeProvenance(corpus, b),
		});
	}
	hits.sort((p, q) => q.similarity - p.similarity);
	return hits.slice(0, TOP_N_PER_NODE);
}
