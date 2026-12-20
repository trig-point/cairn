/*
 * The Qwen3-Reranker arm (task 2.5, research only; this change ships no reranker). Each model is
 * pinned in a reranker adapter whose digest covers everything that decides a score: the Hub
 * revision and weight hashes, the runtime image and version, the yes/no-logit prompt, the
 * instruction and the maximum length. The client talks to vLLM's `/score` endpoint and refuses
 * any answer whose count, order or model differs from the request.
 *
 * A document's reranked score is the maximum over its three best chunks by first-stage cosine, so
 * a long document is judged on its strongest passages rather than its opening one.
 */
import {createHash} from "node:crypto";
import {z} from "zod";

import {SelectionError} from "./selection-errors.ts";

export const CHUNKS_PER_DOCUMENT = 3;

export interface RerankerAdapter {
	readonly name: string;
	readonly model: {
		readonly repository: string;
		readonly revision: string;
		/** SHA-256 of each weight file at that revision, from the Hub's LFS pointers. */
		readonly weights: Readonly<Record<string, string>>;
	};
	readonly tokenizer: {readonly file: "tokenizer.json"; readonly sha256: string};
	readonly runtime: {
		readonly name: "vllm";
		readonly image: string;
		/** The linux/amd64 image digest; a tag alone can move. */
		readonly imageDigest: string;
		readonly version: string;
		readonly arguments: readonly string[];
	};
	/** Qwen's yes/no-logit formula: P(yes) from the softmax of the "no" and "yes" logits at the last position. */
	readonly scoring: "yes-no-logit";
	readonly prompt: {readonly prefix: string; readonly suffix: string; readonly queryTemplate: string; readonly documentTemplate: string};
	readonly instruction: string;
	readonly maxLength: number;
}

// Qwen's published template for Qwen3-Reranker (model card and vLLM's qwen3_reranker example).
const PREFIX = '<|im_start|>system\nJudge whether the Document meets the requirements based on the Query and the Instruct provided. Note that the answer can only be "yes" or "no".<|im_end|>\n<|im_start|>user\n';
const SUFFIX = "<|im_end|>\n<|im_start|>assistant\n<think>\n\n</think>\n\n";
const QUERY_TEMPLATE = "{prefix}<Instruct>: {instruction}\n<Query>: {query}\n";
const DOCUMENT_TEMPLATE = "<Document>: {document}{suffix}";
const DEFAULT_INSTRUCTION = "Given a web search query, retrieve relevant passages that answer the query";

const VLLM_RUNTIME: RerankerAdapter["runtime"] = {
	name: "vllm",
	image: "vllm/vllm-openai:v0.30.0",
	imageDigest: "sha256:5f5e535216848d0c52159c8c13a0af04be5f6fe1a84e79914300610796f76d40",
	version: "0.30.0",
	arguments: ["--runner", "pooling", "--hf_overrides", '{"architectures":["Qwen3ForSequenceClassification"],"classifier_from_token":["no","yes"],"is_original_qwen3_reranker":true}'],
};

export const RERANKER_ADAPTERS: readonly RerankerAdapter[] = [
	{
		name: "qwen3-reranker-0.6b",
		model: {
			repository: "Qwen/Qwen3-Reranker-0.6B",
			revision: "e61197ed45024b0ed8a2d74b80b4d909f1255473",
			weights: {"model.safetensors": "27cd75a405b9c1b46b59abfd88aaa209e6fed2a1972cde9b70e7659537c5e65b"},
		},
		tokenizer: {file: "tokenizer.json", sha256: "aeb13307a71acd8fe81861d94ad54ab689df773318809eed3cbe794b4492dae4"},
		runtime: VLLM_RUNTIME,
		scoring: "yes-no-logit",
		prompt: {prefix: PREFIX, suffix: SUFFIX, queryTemplate: QUERY_TEMPLATE, documentTemplate: DOCUMENT_TEMPLATE},
		instruction: DEFAULT_INSTRUCTION,
		maxLength: 8192,
	},
	{
		name: "qwen3-reranker-4b",
		model: {
			repository: "Qwen/Qwen3-Reranker-4B",
			revision: "22e683669bc0f0bd69640a1354a6d0aebcfeede5",
			weights: {
				"model-00001-of-00002.safetensors": "cf2e87cbf71fa628961532232e04dd6c19702a0a057f5e2aff95ea1aca4fd488",
				"model-00002-of-00002.safetensors": "78946d22b7f6456ea7a5358dbdf3982de36c5bac1f166a5fd58e18e31db8048a",
			},
		},
		tokenizer: {file: "tokenizer.json", sha256: "aeb13307a71acd8fe81861d94ad54ab689df773318809eed3cbe794b4492dae4"},
		runtime: VLLM_RUNTIME,
		scoring: "yes-no-logit",
		prompt: {prefix: PREFIX, suffix: SUFFIX, queryTemplate: QUERY_TEMPLATE, documentTemplate: DOCUMENT_TEMPLATE},
		instruction: DEFAULT_INSTRUCTION,
		maxLength: 8192,
	},
];

function canonicalJson(value: unknown): string {
	if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
	if (value !== null && typeof value === "object") {
		const entries = Object.entries(value as Record<string, unknown>).sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0));
		return `{${entries.map(([key, entry]) => `${JSON.stringify(key)}:${canonicalJson(entry)}`).join(",")}}`;
	}
	return JSON.stringify(value);
}

export function rerankerDigest(adapter: RerankerAdapter): string {
	return `sha256:${createHash("sha256").update(canonicalJson(adapter)).digest("hex")}`;
}

export function resolveReranker(name: string): RerankerAdapter {
	const adapter = RERANKER_ADAPTERS.find((candidate) => candidate.name === name);
	if (adapter === undefined) throw new SelectionError("INVALID_ARGUMENTS", `no reranker adapter named "${name}"; known: ${RERANKER_ADAPTERS.map((known) => known.name).join(", ")}`);
	return adapter;
}

function fill(template: string, values: Readonly<Record<string, string>>): string {
	return template.replace(/\{(\w+)\}/g, (slot, key: string) => values[key] ?? slot);
}

/** The two texts vLLM's `/score` joins for one pair, exactly as Qwen's template lays them out. */
export function formatPair(adapter: RerankerAdapter, query: string, document: string): {readonly query: string; readonly document: string} {
	return {
		query: fill(adapter.prompt.queryTemplate, {prefix: adapter.prompt.prefix, instruction: adapter.instruction, query}),
		document: fill(adapter.prompt.documentTemplate, {document, suffix: adapter.prompt.suffix}),
	};
}

const scoreResponseSchema = z.object({
	model: z.string(),
	data: z.array(z.object({index: z.number().int(), score: z.number()})),
});

export interface RerankerClientOptions {
	readonly baseUrl: string;
	readonly adapter: RerankerAdapter;
	readonly requestTimeoutMs?: number;
}

const DEFAULT_REQUEST_TIMEOUT_MS = 10 * 60_000;

/** Scores pairs through vLLM's `/score`; the served model name is the adapter's repository. */
export class RerankerClient {
	private readonly options: RerankerClientOptions;

	constructor(options: RerankerClientOptions) {
		this.options = options;
	}

	async score(query: string, documents: readonly string[]): Promise<number[]> {
		if (documents.length === 0) return [];
		const {adapter} = this.options;
		const formatted = documents.map((document) => formatPair(adapter, query, document));
		const body = {model: adapter.model.repository, text_1: formatted[0].query, text_2: formatted.map((pair) => pair.document)};
		let response: Response;
		try {
			response = await fetch(`${this.options.baseUrl}/score`, {
				method: "POST",
				headers: {"content-type": "application/json"},
				body: JSON.stringify(body),
				signal: AbortSignal.timeout(this.options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS),
			});
		} catch (error) {
			throw new SelectionError("RERANKER_HTTP_ERROR", `${this.options.baseUrl}/score: ${(error as Error).message}`);
		}
		const text = await response.text();
		if (!response.ok) throw new SelectionError("RERANKER_HTTP_ERROR", `/score answered HTTP ${response.status}: ${text.slice(0, 300)}`);
		let parsed: z.infer<typeof scoreResponseSchema>;
		try {
			parsed = scoreResponseSchema.parse(JSON.parse(text));
		} catch (error) {
			throw new SelectionError("RERANKER_RESPONSE_INVALID", `/score answered an unreadable body: ${(error as Error).message}`);
		}
		return checkedScores(parsed, adapter.model.repository, documents.length);
	}
}

/** One score per document, in request order, from the requested model, each a probability. */
export function checkedScores(response: {readonly model: string; readonly data: readonly {readonly index: number; readonly score: number}[]}, model: string, count: number): number[] {
	if (response.model !== model) throw new SelectionError("RERANKER_RESPONSE_MISMATCH", `/score answered as ${response.model}; the request named ${model}`);
	if (response.data.length !== count) throw new SelectionError("RERANKER_RESPONSE_MISMATCH", `/score returned ${response.data.length} scores for ${count} documents`);
	return response.data.map((entry, position) => {
		if (entry.index !== position) throw new SelectionError("RERANKER_RESPONSE_MISMATCH", `/score entry ${position} is for document ${entry.index}`);
		if (!(entry.score >= 0 && entry.score <= 1)) throw new SelectionError("RERANKER_RESPONSE_INVALID", `/score gave document ${position} the score ${entry.score}, outside [0, 1]`);
		return entry.score;
	});
}

export interface ScoredChunk {
	readonly name: string;
	readonly sha256: string;
	readonly cosine: number;
}

/** A document's best chunks by first-stage cosine, best first; ties by chunk name. */
export function bestChunks(chunks: readonly ScoredChunk[], count: number = CHUNKS_PER_DOCUMENT): ScoredChunk[] {
	return [...chunks].sort((left, right) => right.cosine - left.cosine || (left.name < right.name ? -1 : left.name > right.name ? 1 : 0)).slice(0, count);
}

export interface RerankedDocument {
	readonly doc: string;
	readonly score: number;
	/** The chunk whose reranker score the document took. */
	readonly chunk: string;
}

/**
 * Ranks documents by the maximum reranker score over their chunks, ties by path. Every pooled
 * document needs a score for each of its chunks; a missing one is refused rather than read as 0.
 */
export function rankByBestChunk(documents: readonly {readonly doc: string; readonly chunks: readonly ScoredChunk[]}[], scoreOf: (chunk: ScoredChunk) => number | undefined): RerankedDocument[] {
	const ranked = documents.map(({doc, chunks}) => {
		if (chunks.length === 0) throw new SelectionError("CHUNK_TEXT_MISMATCH", `${doc} has no chunk to rerank`);
		let best: RerankedDocument | null = null;
		for (const chunk of chunks) {
			const score = scoreOf(chunk);
			if (score === undefined) throw new SelectionError("CHUNK_TEXT_MISMATCH", `no reranker score for ${chunk.name}`);
			if (best === null || score > best.score) best = {doc, score, chunk: chunk.name};
		}
		return best as RerankedDocument;
	});
	return ranked.sort((left, right) => right.score - left.score || (left.doc < right.doc ? -1 : left.doc > right.doc ? 1 : 0));
}
