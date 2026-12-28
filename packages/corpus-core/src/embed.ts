/*
 * @cairn/mcp: dense embedder wrapper (CAI-118b).
 *
 * Wraps fastembed-js (bge-small-en-v1.5, 384d, ONNX): the exact model the
 * D1.0 spike measured at 0.89 hybrid MRR. Two hard rules:
 *   1. Degrade, never throw. Any init/inference failure (no model cache, no
 *      network on first run, native-addon load error) marks the embedder
 *      unavailable and returns null so callers fall back to BM25. The MCP must
 *      never error an agent's search because the dense layer is cold.
 *   2. Queries use query_embed, passages use embed: bge prepends a retrieval
 *      instruction to queries only; mismatching the two tanks relevance. The
 *      spike's embed.py does exactly this (model.embed for docs, query_embed
 *      for queries), so we mirror it.
 *
 * fastembed + onnxruntime-node + @anush008/tokenizers are native and cannot be
 * inlined into the esbuild bundle: build.mjs marks them external and they
 * resolve from apps/mcp/node_modules at runtime (Claude Desktop launches the
 * server from the repo, so node_modules is adjacent). Imported dynamically so a
 * missing/broken native dep degrades at first use instead of crashing boot.
 */
import {homedir} from "node:os";
import {join} from "node:path";
import {accountCacheFolder} from "@cairn/contract/config";

import {PINNED_DENSE_MODEL, ensureModelFiles} from "./model-source.ts";

export const EMBED_DIM = 384;
export const EMBED_MODEL_ID = "bge-small-en-v1.5";
/** onnxruntime keeps the memory of its largest batch, so this bounds what a long-lived process holds. */
const EMBED_BATCH_SIZE = 4;

/** Bound on the one-time model load (CAI-135). The load downloads the ONNX model
 *  on a cold cache, so the default is generous: it exists to convert a genuine
 *  STALL (a wedged download, an onnxruntime native hiccup) into the BM25 degrade
 *  path, not to clip a slow-but-real first load. Override with
 *  CAIRN_EMBED_INIT_TIMEOUT_MS (e.g. lower it on a warm-cache machine). */
const INIT_TIMEOUT_MS = Number(process.env.CAIRN_EMBED_INIT_TIMEOUT_MS) || 60_000;

/** Race a promise against a timeout; reject if it doesn't settle in time. The
 *  timer is unref'd so a pending timeout never keeps the process alive. Does NOT
 *  cancel the underlying operation (a native model load can't be cancelled): it
 *  only stops callers from awaiting it forever, so a stall degrades instead of
 *  hanging. */
export function withTimeout<T>(p: Promise<T>, ms: number, label: string): Promise<T> {
	return new Promise<T>((resolve, reject) => {
		const timer = setTimeout(() => reject(new Error(`${label} timed out after ${ms}ms`)), ms);
		(timer as {unref?: () => void}).unref?.();
		p.then(
			(v) => {
				clearTimeout(timer);
				resolve(v);
			},
			(e: unknown) => {
				clearTimeout(timer);
				reject(e instanceof Error ? e : new Error(`${label} rejected with non-Error value`));
			},
		);
	});
}

// fastembed's TextEmbedding/FlagEmbedding instance: typed loosely; the package
// ships no first-class types we depend on and it's behind a dynamic import.
let modelPromise: Promise<unknown> | null = null;
let unavailable = false;
let unavailableReason: string | null = null;

function cacheDir(): string {
	return process.env.CAIRN_FASTEMBED_CACHE ?? join(accountCacheFolder(homedir()), "fastembed");
}

async function getModel(): Promise<{
	embed: (texts: string[], batch?: number) => AsyncIterable<number[][]>;
	queryEmbed: (q: string) => Promise<number[]>;
}> {
	// A guarded assignment, not `modelPromise ??=`: the load is multi-line with
	// a rationale comment, and the explicit guard reads clearer than a `??=` over
	// a large memoized-loader expression.
	// eslint-disable-next-line @typescript-eslint/prefer-nullish-coalescing
	if (!modelPromise) {
		// Bound the load so a stalled embedder degrades to BM25 instead of hanging
		// every dense caller forever (the shared modelPromise fans a hang out).
		// fastembed's init() is cheap: it DEFERS the actual ONNX model load
		// (and any cold download) to the first inference. So a tiny warmup embed
		// is run inside the timeout to force that load now; otherwise the stall
		// would hide in the first real embed, outside this bound.
		modelPromise = withTimeout(
			(async () => {
				// fastembed's own download is gone (CAI-2456): fetch and hash-check the pinned
				// files first, then hand fastembed the verified directory to run.
				const modelDirectory = await ensureModelFiles(cacheDir());
				const {FlagEmbedding, EmbeddingModel} = (await import("fastembed")) as {
					FlagEmbedding: {init: (o: unknown) => Promise<unknown>};
					EmbeddingModel: {CUSTOM: unknown};
				};
				const model = (await FlagEmbedding.init({
					model: EmbeddingModel.CUSTOM,
					modelAbsoluteDirPath: modelDirectory,
					modelName: PINNED_DENSE_MODEL.onnxFile,
					maxLength: 512,
				})) as {queryEmbed: (q: string) => Promise<number[]>};
				await model.queryEmbed("warmup"); // forces the deferred load within the bound
				return model;
			})(),
			INIT_TIMEOUT_MS,
			"embedder load",
		);
	}
	return modelPromise as Promise<{
		embed: (texts: string[], batch?: number) => AsyncIterable<number[][]>;
		queryEmbed: (q: string) => Promise<number[]>;
	}>;
}

export function embedderUnavailable(): boolean {
	return unavailable;
}

/** The failure that made the embedder unavailable, on one line; null while the
 *  model is loaded or has not been tried yet. */
export function embedderUnavailableReason(): string | null {
	return unavailableReason;
}

/** Whether the dense layer should run. False once the embedder has failed, or
 *  when CAIRN_DISABLE_DENSE=1: a kill-switch that forces BM25-only (also how
 *  the test suite keeps fastembed/model-download out of CI). */
export function denseEnabled(): boolean {
	return !unavailable && process.env.CAIRN_DISABLE_DENSE !== "1";
}

/**
 * Why dense search is off, for every surface that must say so (CAI-2457). The codes sit beside the
 * hybrid-search engine's fallback reasons; `detail` is the plain words a reader sees.
 */
export interface DenseUnavailableReason {
	readonly code: "dense-disabled" | "embedder-not-loaded";
	readonly detail: string;
}

/** Null exactly when `denseEnabled()` is true. Configuration wins over a recorded failure. */
export function denseUnavailableReason(): DenseUnavailableReason | null {
	if (process.env.CAIRN_DISABLE_DENSE === "1") {
		return {code: "dense-disabled", detail: "dense search is turned off (CAIRN_DISABLE_DENSE=1)"};
	}
	if (unavailableReason === null) return null;
	return {code: "embedder-not-loaded", detail: `the search model is not loaded (${unavailableReason})`};
}

function markUnavailable(e: unknown): null {
	unavailable = true;
	modelPromise = null;
	const message = e instanceof Error ? e.message : String(e);
	unavailableReason = message.replace(/\s+/g, " ").trim() || "the embedder failed without a message";
	process.stderr.write(`[cairn-mcp] embedder unavailable, degrading to BM25: ${message}\n`);
	return null;
}

/** L2-normalize in place so a later dot product is cosine similarity (mirrors
 *  the spike's `vecs /= norm`). */
function normalize(v: Float32Array): Float32Array {
	let n = 0;
	for (let i = 0; i < v.length; i++) n += v[i] * v[i];
	const inv = 1 / (Math.sqrt(n) + 1e-9);
	for (let i = 0; i < v.length; i++) v[i] *= inv;
	return v;
}

/** Embed passages (doc chunks). Returns null + marks unavailable on failure. */
export async function embedPassages(texts: string[]): Promise<Float32Array[] | null> {
	if (texts.length === 0) return [];
	if (unavailable) return null;
	try {
		const model = await getModel();
		const out: Float32Array[] = [];
		for await (const batch of model.embed(texts, EMBED_BATCH_SIZE)) {
			for (const v of batch) out.push(normalize(Float32Array.from(v)));
		}
		return out;
	} catch (e) {
		return markUnavailable(e);
	}
}

/** Embed a query (bge retrieval-instruction prefix). Null on failure. */
export async function embedQuery(text: string): Promise<Float32Array | null> {
	if (unavailable) return null;
	try {
		const model = await getModel();
		return normalize(Float32Array.from(await model.queryEmbed(text)));
	} catch (e) {
		return markUnavailable(e);
	}
}
