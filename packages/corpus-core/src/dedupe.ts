/*
 * @cairn/mcp: near-duplicate / overlap detection (CAI-122, D1.3).
 *
 * Rides the D1.0 dense index (CAI-118b): whole-doc, L2-normalized vectors, so a
 * dot product IS cosine. Embeddings are most reliable at the HIGH-similarity end
 * (near-identical), the opposite of the shaky mid-similarity "related-docs"
 * signal, so "are these two docs ~the same content?" is the precision-friendly
 * question to ask of this substrate. Local-first, suggestion-only, never
 * auto-merges (the human decides merge / supersede / dismiss).
 *
 * Two findings from measuring the live 418-doc corpus (CAI-122 threshold pass)
 * shape the scoring: without them, cosine alone is swamped by false positives:
 *
 *   1. Empty/near-empty docs embed to a shared near-constant vector → spurious
 *      cosine ~1.0 between unrelated stubs. Guarded by MIN_BODY.
 *   2. Template genres (handoffs, pr-reviews, rfc-reviews, scorecards) carry a
 *      structural-similarity FLOOR ~0.90+ from shared scaffolding + project
 *      vocabulary, independent of content. Handoffs are the worst offender AND
 *      are already managed by the supersession-chain mechanism, so they're
 *      excluded outright. For the rest, the mid band (TIER2) additionally
 *      requires a shared filename stem: the versioned-copy signal
 *      (`X` ~ `X-followups`, `X` ~ `X-ultra`) that genuine dups have and
 *      template collisions (`acme-879…` vs `acme-883…`) do not.
 *
 * Two tiers (thresholds measured, not guessed: see the CAI-122 plan doc):
 *   - near-identical  cos >= 0.97                          (cosine alone)
 *   - possible-overlap 0.92 <= cos < 0.97 AND shared stem  (cosine + stem)
 */
import type {Corpus} from "./corpus.ts";
import {docEmbedText} from "./chunk.ts";
import {embedPassages} from "./embed.ts";
import {runAtOnce} from "./turns.ts";
import type {VecIndex} from "./hybrid.ts";

/** Min trimmed body length (chars) for a doc to be eligible. Below this the
 *  whole-doc embedding is dominated by boilerplate/near-empty content and
 *  produces the spurious ~1.0 cosines measured between unrelated stubs. */
const MIN_BODY = 400;
/** cos >= this → near-identical on cosine alone (no stem needed). */
const TIER1 = 0.97;
/** cos in [TIER2_LOW, TIER1) → possible-overlap, but only with a shared stem. */
const TIER2_LOW = 0.92;

type DupTier = "near-identical" | "possible-overlap";

export interface DupPair {
	pathA: string;
	pathB: string;
	/** Cosine similarity (vectors are L2-normalized → dot = cos), 0..1. */
	cosine: number;
	tier: DupTier;
}

export interface DupHit {
	path: string;
	cosine: number;
	tier: DupTier;
}

/** Kind suffixes (mirrors @cairn/core SUFFIX_MAP + handoff) stripped from a
 *  basename so the stem reflects the SUBJECT, not the doc-kind. Order matters:
 *  the two-token `pr-review`/`incident-live` must be tried before single tokens. */
const KIND_SUFFIXES = [
	"pr-review",
	"incident-live",
	"plan",
	"notes",
	"investigation",
	"analysis",
	"proposal",
	"guide",
	"postmortem",
	"runbook",
	"logbook",
	"report",
	"transcript",
	"handoff",
];

/** Normalize a basename to its subject stem: drop `.md`, a leading `YYYY-MM-DD-`,
 *  and one trailing kind suffix. `2026-05-13-billing-sync-backend-handoff.md`
 *  → `billing-sync-backend`. */
function normStem(basename: string): string {
	let s = basename.replace(/\.md$/i, "").replace(/^\d{4}-\d{2}-\d{2}-/, "");
	for (const k of KIND_SUFFIXES) {
		if (s === k) return "";
		if (s.endsWith(`-${k}`)) {
			s = s.slice(0, -(k.length + 1));
			break;
		}
	}
	return s;
}

/** Shared stem = one normalized basename is a `-`-boundary prefix of the other
 *  (or they're equal). This is the versioned/copied-doc signal: `X` vs
 *  `X-followups`, `X` vs `X-ultra`, the same basename in two folders, and it
 *  rejects template collisions whose stems merely share a genre token but
 *  diverge (`acme-879-…` vs `acme-883-…`, `rfc-api-…` vs `rfc-frontend-…`). */
export function sharedStem(basenameA: string, basenameB: string): boolean {
	const a = normStem(basenameA);
	const b = normStem(basenameB);
	if (!a || !b) return false;
	if (a === b) return true;
	const [short, long] = a.length <= b.length ? [a, b] : [b, a];
	return long.startsWith(`${short}-`);
}

function cosine(a: Float32Array, b: Float32Array): number {
	let dot = 0;
	for (let i = 0; i < a.length; i++) dot += a[i] * b[i];
	return dot;
}

/** One whole-doc vector per doc from the dense index (max-pool is a no-op at the
 *  current 1-vector-per-doc; kept defensive if discovery ever multi-vectors). */
function docVectors(index: VecIndex): Map<number, Float32Array> {
	const m = new Map<number, Float32Array>();
	for (const c of index.chunks) if (!m.has(c.docIdx)) m.set(c.docIdx, c.vec);
	return m;
}

function eligible(corpus: Corpus, docIdx: number): boolean {
	const d = corpus.docs[docIdx];
	if (d.path.includes("/handoffs/")) return false; // chain-managed + structural floor
	const body = corpus.bodies.get(`${corpus.root}/${d.path}`) ?? "";
	return body.trim().length >= MIN_BODY;
}

/** Classify a cosine + a stem-match into a tier, or null if it's not a dup. */
function classify(cos: number, stem: boolean): DupTier | null {
	if (cos >= TIER1) return "near-identical";
	if (cos >= TIER2_LOW && stem) return "possible-overlap";
	return null;
}

/** Full-corpus scan: every eligible doc pair above the tier thresholds, sorted
 *  by descending cosine. O(n²) cosine over whole-doc vectors: microseconds for
 *  the current corpus (a few hundred docs); revisit only at ~10× growth. */
export function nearDuplicates(corpus: Corpus, index: VecIndex): DupPair[] {
	return runAtOnce(nearDuplicatesScan(corpus, index));
}

const PAIRS_PER_TURN = 4096;

export function* nearDuplicatesScan(corpus: Corpus, index: VecIndex): Generator<void, DupPair[], void> {
	const vecs = docVectors(index);
	const elig = [...vecs.keys()].filter((i) => eligible(corpus, i));
	const pairs: DupPair[] = [];
	let compared = 0;
	for (let x = 0; x < elig.length; x++) {
		for (let y = x + 1; y < elig.length; y++) {
			if (++compared % PAIRS_PER_TURN === 0) yield;
			const i = elig[x];
			const j = elig[y];
			const cos = cosine(vecs.get(i) as Float32Array, vecs.get(j) as Float32Array);
			if (cos < TIER2_LOW) continue;
			const tier = classify(cos, sharedStem(corpus.docs[i].basename, corpus.docs[j].basename));
			if (tier) pairs.push({pathA: corpus.docs[i].path, pathB: corpus.docs[j].path, cosine: cos, tier});
		}
	}
	pairs.sort((a, b) => b.cosine - a.cosine);
	return pairs;
}

/** Near-dups of one candidate doc's CONTENT (not yet in the corpus: the
 *  pre-write check). Embeds the candidate, compares against every eligible
 *  existing doc. The candidate's own basename drives the stem co-signal. Returns
 *  null if the embedder is unavailable (caller treats as "no check available").
 *  Pass `excludePath` to skip the doc's own row when re-checking an existing one. */
export async function duplicatesOfText(
	corpus: Corpus,
	index: VecIndex,
	candidateContent: string,
	candidateBasename: string,
	excludePath?: string,
): Promise<DupHit[] | null> {
	const embedded = await embedPassages([docEmbedText(candidateContent)]);
	if (embedded === null) return null;
	const q = embedded[0];
	const vecs = docVectors(index);
	const hits: DupHit[] = [];
	for (const [i, vec] of vecs) {
		if (!eligible(corpus, i)) continue;
		if (excludePath && corpus.docs[i].path === excludePath) continue;
		const cos = cosine(q, vec);
		if (cos < TIER2_LOW) continue;
		const tier = classify(cos, sharedStem(candidateBasename, corpus.docs[i].basename));
		if (tier) hits.push({path: corpus.docs[i].path, cosine: cos, tier});
	}
	hits.sort((a, b) => b.cosine - a.cosine);
	return hits;
}
