/*
 * @cairn/mcp: BM25 keyword ranking over the AIDB corpus (CAI-118a).
 *
 * The scorer itself now lives in @cairn/core (`bm25.ts`) so the app and the MCP
 * server rank with one engine (CAI-163); this module is the thin Corpus-shaped
 * wrapper around it. The measured baseline (MRR 0.71 / hit@3 0.84 / named@10
 * 0.93 on the real 404-doc corpus; the substring scorer it replaced was 0.00)
 * and the exact recipe are documented at the core module: do not "improve" the
 * math without re-running the eval harness.
 *
 * The index is built in memory from the already-walked corpus and memoized per
 * Corpus instance, so a burst of tool calls in one turn rebuilds nothing. BM25
 * is also the degrade-to fallback when the dense layer is unavailable.
 */
import {type Bm25Index, buildBm25Index} from "@cairn/core";
import type {Corpus} from "./corpus.ts";

export {type Bm25Index, scoreBm25, tokenize} from "@cairn/core";

const indexCache = new WeakMap<Corpus["bodies"], Bm25Index>();

/** Reuse the index across lease wrappers of the same parsed view. */
export function getBm25Index(corpus: Corpus): Bm25Index {
	let idx = indexCache.get(corpus.bodies);
	if (!idx) {
		idx = buildBm25Index(corpus.docs, (doc) => corpus.bodies.get(`${corpus.root}/${doc.path}`) ?? "");
		indexCache.set(corpus.bodies, idx);
	}
	return idx;
}
