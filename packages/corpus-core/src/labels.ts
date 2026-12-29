/*
 * @cairn/mcp: corpus-organization assistance: tag/topic gap-finder (CAI-119, D1.1).
 *
 * Rides the D1.0 dense index (CAI-118b): one whole-doc, L2-normalized vector per
 * doc, so a dot product IS cosine. This is kNN label propagation: the only
 * non-generative shape the CAI-119 product critique accepted, framed as the
 * gap-finder it preferred over blind auto-tagging:
 *
 *   "docs similar to this that you tagged X, but this one isn't tagged X."
 *
 * It leans on the EXISTING hand-curation as ground truth instead of averaging
 * over it: a label is only ever SUGGESTED when the doc's nearest neighbours
 * already carry it. Two curated namespaces feed it: frontmatter `tags: [...]`
 * (free-form folksonomy) and topic membership (`_topics/<slug>.md` `docs:`
 * lists, structured). The engine reports which.
 *
 * SUGGESTION-ONLY. It never writes a tag or touches a topic file: a human
 * promotes a suggestion (the CAI-124 review surface). The corpus tag namespace
 * is high-trust precisely because every tag was a deliberate human yes; this
 * tool produces candidates, it does not convert that namespace to machine-trust.
 *
 * Thresholds are MEASURED on the live 425-doc corpus (CAI-119 threshold pass),
 * not guessed: mirroring the CAI-122 dedup discipline:
 *
 *   - K=10 nearest neighbours, each weaker than NEIGHBOR_FLOOR (cos 0.45)
 *     dropped as noise.
 *   - confidence = MEAN cosine over the supporting neighbours (bounded ~[0,1],
 *     reads as a confidence). True (held-out) labels recover at conf p25≈0.74 /
 *     p50≈0.78, so CONF_MIN 0.70 keeps most real labels; CONF_STRONG 0.78 is
 *     the ≈p50 "high-confidence" band.
 *   - MIN_SUPPORT 2: a single similar neighbour is too weak a vote (it carries
 *     ~24% of true labels but is the dominant false-positive source). The gate
 *     leaves an 8% cross-domain leak, most of it defensible on inspection.
 */
import {splitFrontmatter} from "@cairn/core";
import {docEmbedText} from "./chunk.ts";
import type {Corpus} from "./corpus.ts";
import {embedPassages} from "./embed.ts";
import type {VecIndex} from "./hybrid.ts";
import {runAtOnce} from "./turns.ts";

/** Nearest neighbours considered per doc. */
const K = 10;
/** Neighbours below this cosine are noise and don't get a vote. */
const NEIGHBOR_FLOOR = 0.45;
/** A label needs at least this many supporting neighbours to be suggested. */
const MIN_SUPPORT = 2;
/** Min mean-cosine confidence to surface at all (≈ true-label p25). */
const CONF_MIN = 0.7;
/** Confidence at/above which a suggestion is "strong" (≈ true-label p50). */
const CONF_STRONG = 0.78;
/** Exemplar neighbour paths returned per suggestion (the "you tagged THESE"). */
const MAX_EXEMPLARS = 3;

type LabelKind = "tag" | "topic";
type SuggestionTier = "strong" | "likely";

export interface SuggestedLabel {
	kind: LabelKind;
	/** Tag string (lowercased) or topic slug. */
	value: string;
	/** Mean cosine over the supporting neighbours, ~[0,1]. */
	confidence: number;
	/** Number of top-K neighbours that carry this label. */
	support: number;
	tier: SuggestionTier;
	/** Up to MAX_EXEMPLARS neighbour paths carrying the label, highest-cosine first
	 * : the curated docs the suggestion leans on. */
	exemplars: string[];
}

/** A suggestion paired with the doc it's for (scan mode). */
export interface DocSuggestion extends SuggestedLabel {
	path: string;
}

/** Label key format used by the scoring core: `${kind}:${value}`. */
export type LabelKey = string;
function key(kind: LabelKind, value: string): LabelKey {
	return `${kind}:${value}`;
}
function unkey(k: LabelKey): {kind: LabelKind; value: string} {
	const i = k.indexOf(":");
	return {kind: k.slice(0, i) as LabelKind, value: k.slice(i + 1)};
}

/** Parse a doc's frontmatter `tags:`: inline array (`tags: [a, b]`) or block
 *  list (`tags:\n  - a`). Values lowercased + de-quoted; non-tag docs → []. Uses
 *  the shared @cairn/core splitter so a CRLF block parses identically to the
 *  convention validator (avoids the per-splitter mismatch Codex flagged for the
 *  provenance stamper). */
export function extractTags(content: string): string[] {
	const {frontmatter} = splitFrontmatter(content);
	if (frontmatter === null) return [];
	// Normalize CRLF → LF first: the core splitter leaves a trailing \r on the
	// last line, and a stray \r breaks the `tags:` line regex (`$` won't match
	// before it). Same per-splitter-mismatch class Codex flagged for provenance.
	const lines = frontmatter.replace(/\r/g, "").split("\n");
	const out: string[] = [];
	const clean = (s: string) => s.trim().replace(/^["']|["']$/g, "").toLowerCase();
	for (let i = 0; i < lines.length; i++) {
		const m = lines[i].match(/^tags:\s*(.*)$/);
		if (!m) continue;
		const rest = m[1].trim();
		if (rest.startsWith("[")) {
			for (const t of rest.replace(/^\[/, "").replace(/\]$/, "").split(",")) {
				const v = clean(t);
				if (v) out.push(v);
			}
		} else if (rest === "") {
			for (let j = i + 1; j < lines.length; j++) {
				const lm = lines[j].match(/^\s*-\s+(.*)$/);
				if (!lm) break;
				const v = clean(lm[1] ?? "");
				if (v) out.push(v);
			}
		}
		break; // one `tags:` block per frontmatter
	}
	return [...new Set(out)];
}

interface LabelIndex {
	/** docIdx → its current labels (tags + topic memberships). */
	docLabels: Map<number, Set<LabelKey>>;
	/** docIdx → whole-doc vector. */
	vecs: Map<number, Float32Array>;
}

function buildLabelIndex(corpus: Corpus, index: VecIndex): LabelIndex {
	const vecs = new Map<number, Float32Array>();
	for (const c of index.chunks) if (!vecs.has(c.docIdx)) vecs.set(c.docIdx, c.vec);

	const docLabels = new Map<number, Set<LabelKey>>();
	const addLabel = (i: number, k: LabelKey) => {
		let s = docLabels.get(i);
		if (!s) docLabels.set(i, (s = new Set()));
		s.add(k);
	};
	for (let i = 0; i < corpus.docs.length; i++) {
		const body = corpus.bodies.get(`${corpus.root}/${corpus.docs[i].path}`) ?? "";
		for (const t of extractTags(body)) addLabel(i, key("tag", t));
	}
	// Topic memberships: invert each topic's `docs:` list.
	const pathToIdx = new Map<string, number>();
	for (let i = 0; i < corpus.docs.length; i++) pathToIdx.set(corpus.docs[i].path, i);
	for (const t of corpus.topics) {
		for (const dp of t.docs) {
			const i = pathToIdx.get(dp.replace(/^\/+/, ""));
			if (i !== undefined) addLabel(i, key("topic", t.slug));
		}
	}
	return {docLabels, vecs};
}

function cosine(a: Float32Array, b: Float32Array): number {
	let dot = 0;
	for (let i = 0; i < a.length; i++) dot += a[i] * b[i];
	return dot;
}

/** Scores nearest indexed neighbor labels against an ad-hoc query vector.
 * The caller provides the query's existing labels, allowing the same
 * gap-finder rules to serve both indexed and pending documents. */
function suggestForVector(
	idx: LabelIndex,
	corpus: Corpus,
	queryVector: Float32Array,
	carriedLabels: ReadonlySet<LabelKey>,
	excludedDocIndex?: number,
): SuggestedLabel[] {
	const similarities: {docIndex: number; cosine: number}[] = [];
	for (const [docIndex, vector] of idx.vecs) {
		if (docIndex === excludedDocIndex) continue;
		const similarity = cosine(queryVector, vector);
		if (similarity >= NEIGHBOR_FLOOR) similarities.push({docIndex, cosine: similarity});
	}
	similarities.sort((left, right) => right.cosine - left.cosine);
	const neighbours = similarities.slice(0, K);

	// Maps each label to its accumulated cosine and supporting neighbors (path, cosine).
	const accumulated = new Map<LabelKey, {sum: number; exemplars: {path: string; cosine: number}[]}>();
	for (const {docIndex, cosine: similarity} of neighbours) {
		for (const labelKey of idx.docLabels.get(docIndex) ?? []) {
			if (carriedLabels.has(labelKey)) continue;
			let labelScore = accumulated.get(labelKey);
			if (!labelScore) {
				labelScore = {sum: 0, exemplars: []};
				accumulated.set(labelKey, labelScore);
			}
			labelScore.sum += similarity;
			labelScore.exemplars.push({path: corpus.docs[docIndex].path, cosine: similarity});
		}
	}

	const suggestions: SuggestedLabel[] = [];
	for (const [labelKey, labelScore] of accumulated) {
		const support = labelScore.exemplars.length;
		if (support < MIN_SUPPORT) continue;
		const confidence = labelScore.sum / support;
		if (confidence < CONF_MIN) continue;
		const {kind, value} = unkey(labelKey);
		const exemplars = labelScore.exemplars
			.sort((left, right) => right.cosine - left.cosine)
			.slice(0, MAX_EXEMPLARS)
			.map((exemplar) => exemplar.path);
		suggestions.push({
			kind,
			value,
			confidence,
			support,
			tier: confidence >= CONF_STRONG ? "strong" : "likely",
			exemplars,
		});
	}
	suggestions.sort((left, right) => right.confidence - left.confidence || right.support - left.support);
	return suggestions;
}

/** Public scoring seam for a query vector not yet in the corpus. */
export function suggestLabelsForVector(
	corpus: Corpus,
	index: VecIndex,
	queryVector: Float32Array,
	carriedLabels: ReadonlySet<LabelKey>,
): SuggestedLabel[] {
	return suggestForVector(buildLabelIndex(corpus, index), corpus, queryVector, carriedLabels);
}

/** Suggestions for one in-corpus doc (the precision-friendly per-doc entry).
 *  Returns null when the doc isn't in the dense index (e.g. it failed to embed). */
export function suggestLabelsForDoc(corpus: Corpus, index: VecIndex, relativePath: string): SuggestedLabel[] | null {
	const docIdx = corpus.docs.findIndex((d) => d.path === relativePath);
	if (docIdx < 0) return null;
	const idx = buildLabelIndex(corpus, index);
	const queryVector = idx.vecs.get(docIdx);
	if (!queryVector) return null;
	return suggestForVector(idx, corpus, queryVector, idx.docLabels.get(docIdx) ?? new Set<LabelKey>(), docIdx);
}

/** Embeds a passage already prepared by docEmbedText without re-titling or re-slicing. */
export async function suggestLabelsForEmbedText(
	corpus: Corpus,
	index: VecIndex,
	embedText: string,
	carriedLabels: ReadonlySet<LabelKey> = new Set(),
): Promise<SuggestedLabel[] | null> {
	const embedded = await embedPassages([embedText]);
	const queryVector = embedded?.[0];
	if (!queryVector) return null;
	return suggestLabelsForVector(corpus, index, queryVector, carriedLabels);
}

/** Suggests content not yet in the corpus. Passages use the same
 * normalization and embedding path as indexed documents. */
export async function suggestLabelsForContent(
	corpus: Corpus,
	index: VecIndex,
	content: string,
	carriedLabels: ReadonlySet<LabelKey> = new Set(extractTags(content).map((tag) => key("tag", tag))),
): Promise<SuggestedLabel[] | null> {
	return suggestLabelsForEmbedText(corpus, index, docEmbedText(content), carriedLabels);
}

/** Full-corpus scan: every doc's gap suggestions, flattened and sorted by
 *  descending confidence. The whole corpus is gap-checked, so this is the feed
 *  the CAI-124 review queue draws from. The caller caps for display. */
export function suggestLabelsScan(corpus: Corpus, index: VecIndex): DocSuggestion[] {
	return runAtOnce(labelScan(corpus, index));
}

export function* labelScan(corpus: Corpus, index: VecIndex): Generator<void, DocSuggestion[], void> {
	const idx = buildLabelIndex(corpus, index);
	const out: DocSuggestion[] = [];
	for (const [docIdx, queryVector] of idx.vecs) {
		yield;
		const carriedLabels = idx.docLabels.get(docIdx) ?? new Set<LabelKey>();
		for (const suggestion of suggestForVector(idx, corpus, queryVector, carriedLabels, docIdx)) {
			out.push({path: corpus.docs[docIdx].path, ...suggestion});
		}
	}
	out.sort((a, b) => b.confidence - a.confidence || b.support - a.support);
	return out;
}
