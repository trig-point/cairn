/*
 * Pinned embedding adapters for the `gpu-node` bake-off (design D3, task 2.2). An adapter is
 * everything that decides a vector: the model artifact, the runtime that serves it, the tokenizer
 * that sizes its inputs, the templates, pooling, normalization, and the stored dimension. Its digest
 * is a hash over all of these settings, so vectors made under one adapter are never read under another.
 */
import {createHash} from "node:crypto";

import {BakeoffError} from "./bakeoff-errors.ts";

/** The text a template replaces with the query or passage. */
export const TEMPLATE_SLOT = "{text}";

/** D3: unit length after truncation within this absolute error (one hosted API left a norm of 0.62). */
export const UNIT_NORM_TOLERANCE = 1e-5;

/** D3: Matryoshka dimensions evaluated below the native one. */
export const MATRYOSHKA_DIMENSIONS = [512, 1024, 1536] as const;

export interface RuntimePin {
	readonly name: "text-embeddings-inference";
	/** Repository and tag; the registry host is deployment configuration, so the run sheet supplies it. */
	readonly image: string;
	/** The image's content digest, which is its identity: a tag alone can move. */
	readonly imageDigest: string;
	/** `version` and `sha` as the runtime's `/info` reports them. */
	readonly version: string;
	readonly sha: string;
	readonly dtype: "float16";
	/** `--max-batch-tokens`; the runtime admits inputs up to this length, so it bounds the whole-document context. */
	readonly maxBatchTokens: number;
	/** Inputs per request, and the client keeps one request in flight. */
	readonly clientBatchSize: number;
}

export interface EmbeddingAdapter {
	/** Stable short name, used in engine names and vector directories. */
	readonly name: string;
	readonly model: {
		readonly repository: string;
		readonly revision: string;
		/** SHA-256 of each weight file at that revision, as the hub's LFS pointer records it. */
		readonly weights: Readonly<Record<string, string>>;
	};
	readonly runtime: RuntimePin;
	/** Token counts come from the runtime's `/tokenize` over this file; `addSpecialTokens` matches what the model sees. */
	readonly tokenizer: {readonly file: "tokenizer.json"; readonly sha256: string; readonly addSpecialTokens: true};
	readonly queryTemplate: string;
	readonly passageTemplate: string;
	readonly pooling: "last-token";
	readonly normalization: "l2";
	readonly nativeDimension: number;
	/** Whole documents are cut to this many tokens, special tokens included. */
	readonly contextTokens: number;
	/** Below the native dimension a vector keeps its leading components and is renormalized to unit length. */
	readonly truncation: "matryoshka-prefix-renormalized";
}

const TEI_RUNTIME: RuntimePin = {
	name: "text-embeddings-inference",
	image: "huggingface/text-embeddings-inference:120-1.9",
	imageDigest: "sha256:bd8e5b1954146f7fe8590b64b959bc194433c6c38c036592a84d736841ca9400",
	version: "1.9.4",
	sha: "e80ef225ed0e6cb1717ce632a6a84b6cf211bb67",
	dtype: "float16",
	maxBatchTokens: 32_768,
	clientBatchSize: 8,
};

// The spike's instruction for all three; D3 chooses the instruction text on dev later, so it is a pinned field.
const WEB_SEARCH_QUERY_TEMPLATE = `Instruct: Given a web search query, retrieve relevant passages that answer the query\nQuery: ${TEMPLATE_SLOT}`;

// All three model cards state a 32K sequence length; the 4B's config allows 40,960 positions, so the card is the bound.
const QWEN3_CONTEXT_TOKENS = 32_768;

export const ADAPTERS: readonly EmbeddingAdapter[] = [
	{
		name: "qwen3-embedding-0.6b",
		model: {
			repository: "Qwen/Qwen3-Embedding-0.6B",
			revision: "97b0c614be4d77ee51c0cef4e5f07c00f9eb65b3",
			weights: {"model.safetensors": "0437e45c94563b09e13cb7a64478fc406947a93cb34a7e05870fc8dcd48e23fd"},
		},
		runtime: TEI_RUNTIME,
		tokenizer: {file: "tokenizer.json", sha256: "def76fb086971c7867b829c23a26261e38d9d74e02139253b38aeb9df8b4b50a", addSpecialTokens: true},
		queryTemplate: WEB_SEARCH_QUERY_TEMPLATE,
		passageTemplate: TEMPLATE_SLOT,
		pooling: "last-token",
		normalization: "l2",
		nativeDimension: 1024,
		contextTokens: QWEN3_CONTEXT_TOKENS,
		truncation: "matryoshka-prefix-renormalized",
	},
	{
		name: "qwen3-embedding-4b",
		model: {
			repository: "Qwen/Qwen3-Embedding-4B",
			revision: "5cf2132abc99cad020ac570b19d031efec650f2b",
			weights: {
				"model-00001-of-00002.safetensors": "e70bfe3c970523fb7ef4eddffed2254ce3f1e7150c3de2af4342de129dd756f8",
				"model-00002-of-00002.safetensors": "ed1b87c8e9eb7e535a1a155e4fd00d9f4dba80e58a6db48a4c9f82cede7079c1",
			},
		},
		runtime: TEI_RUNTIME,
		tokenizer: {file: "tokenizer.json", sha256: "83cdf8c3a34f68862319cb1810ee7b1e2c0a44e0864ae930194ddb76bb7feb8d", addSpecialTokens: true},
		queryTemplate: WEB_SEARCH_QUERY_TEMPLATE,
		passageTemplate: TEMPLATE_SLOT,
		pooling: "last-token",
		normalization: "l2",
		nativeDimension: 2560,
		contextTokens: QWEN3_CONTEXT_TOKENS,
		truncation: "matryoshka-prefix-renormalized",
	},
	{
		name: "harrier-oss-v1-0.6b",
		model: {
			repository: "microsoft/harrier-oss-v1-0.6b",
			revision: "f9b9dc8d367d443f2479d27aa5d8d2850c0774ee",
			weights: {"model.safetensors": "6bb124227f33c3dbf7fbbd38119b2afa8be959e93666d3c9be7142b66708b66c"},
		},
		runtime: TEI_RUNTIME,
		tokenizer: {file: "tokenizer.json", sha256: "def76fb086971c7867b829c23a26261e38d9d74e02139253b38aeb9df8b4b50a", addSpecialTokens: true},
		queryTemplate: WEB_SEARCH_QUERY_TEMPLATE,
		passageTemplate: TEMPLATE_SLOT,
		pooling: "last-token",
		normalization: "l2",
		nativeDimension: 1024,
		contextTokens: QWEN3_CONTEXT_TOKENS,
		truncation: "matryoshka-prefix-renormalized",
	},
];

export function canonicalJson(value: unknown): string {
	if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
	if (value !== null && typeof value === "object") {
		const entries = Object.entries(value as Record<string, unknown>).sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0));
		return `{${entries.map(([key, entry]) => `${JSON.stringify(key)}:${canonicalJson(entry)}`).join(",")}}`;
	}
	return JSON.stringify(value);
}

/** A hash over every field, key order aside, so changing any one field changes the digest. */
export function adapterDigest(adapter: EmbeddingAdapter): string {
	return `sha256:${createHash("sha256").update(canonicalJson(adapter)).digest("hex")}`;
}

export function resolveAdapter(name: string): EmbeddingAdapter {
	const adapter = ADAPTERS.find((candidate) => candidate.name === name);
	if (adapter === undefined) throw new BakeoffError("UNKNOWN_ADAPTER", `no adapter named "${name}"; known: ${ADAPTERS.map((known) => known.name).join(", ")}`);
	return adapter;
}

export function renderTemplate(template: string, text: string): string {
	const slot = template.indexOf(TEMPLATE_SLOT);
	if (slot < 0 || template.indexOf(TEMPLATE_SLOT, slot + 1) >= 0) {
		throw new BakeoffError("INVALID_ARGUMENTS", `a template holds ${TEMPLATE_SLOT} exactly once: ${JSON.stringify(template)}`);
	}
	return `${template.slice(0, slot)}${text}${template.slice(slot + TEMPLATE_SLOT.length)}`;
}

/** D3: 512, 1,024 and 1,536 where below native, then native. */
export function eligibleDimensions(nativeDimension: number): number[] {
	return [...MATRYOSHKA_DIMENSIONS.filter((dimension) => dimension < nativeDimension), nativeDimension];
}

/** Keep the leading `dimension` components and rescale to unit length. */
export function truncateAndRenormalize(vector: Float32Array, dimension: number): Float32Array {
	if (!Number.isInteger(dimension) || dimension < 1 || dimension > vector.length) {
		throw new BakeoffError("INVALID_DIMENSION", `cannot truncate a ${vector.length}-dimension vector to ${dimension}`);
	}
	const prefix = vector.slice(0, dimension);
	let squares = 0;
	for (const component of prefix) squares += component * component;
	const norm = Math.sqrt(squares);
	if (!(norm > 0) || !Number.isFinite(norm)) throw new BakeoffError("ZERO_VECTOR", `the leading ${dimension} components have norm ${norm}`);
	for (let position = 0; position < dimension; position++) prefix[position] /= norm;
	return prefix;
}

export function vectorNorm(vector: Float32Array): number {
	let squares = 0;
	for (const component of vector) squares += component * component;
	return Math.sqrt(squares);
}
