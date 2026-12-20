/*
 * Pinned adapters for the `local` tier (design D0, D3, task 2.4): each candidate model embedded in
 * process on the machine's own CPU through onnxruntime-node. As with the GPU adapters, the adapter
 * is everything that decides a vector, and its digest is a hash over every field, so a vector made
 * under one runtime, artifact, tokenizer or template is never read under another (D12).
 */
import {createHash} from "node:crypto";

import {canonicalJson, eligibleDimensions, TEMPLATE_SLOT} from "./bakeoff-adapters.ts";
import {BakeoffError} from "./bakeoff-errors.ts";

export interface LocalRuntimePin {
	readonly name: "onnxruntime-node";
	/** The version `env.versions.node` must report once loaded; the session refuses any other. */
	readonly version: string;
	readonly executionProvider: "cpu";
	/** Pure-JS tokenizer reading the artifact's `tokenizer.json`. */
	readonly tokenizerLibrary: {readonly name: "@huggingface/tokenizers"; readonly version: string};
	/** Passages per inference call. Batching measured no faster on CPU, so one input at a time. */
	readonly passageBatchSize: 1;
}

/**
 * `cls` reads the first token of `last_hidden_state`, `last-token` the final one (the EOS the
 * tokenizer appends), and `model-output` takes `sentence_embedding`, which the export computes
 * with the model's own mean pooling and dense layers.
 */
export type LocalPooling = "cls" | "last-token" | "model-output";

export interface LocalAdapter {
	/** Stable short name, used in engine names and vector directories. */
	readonly name: string;
	readonly model: {
		readonly repository: string;
		readonly revision: string;
		/** SHA-256 of every file the runtime loads, by its path in the repository. */
		readonly files: Readonly<Record<string, string>>;
	};
	readonly runtime: LocalRuntimePin;
	readonly onnx: {
		readonly file: string;
		readonly output: "last_hidden_state" | "sentence_embedding";
		/** Decoder exports take an empty key-value cache per layer; null for encoders. */
		readonly emptyCache: {readonly heads: number; readonly headDimension: number} | null;
	};
	/** Counts are this tokenizer's, special tokens included, over the templated text the model sees. */
	readonly tokenizer: {readonly file: "tokenizer.json"; readonly configFile: "tokenizer_config.json"; readonly addSpecialTokens: true};
	readonly queryTemplate: string;
	readonly passageTemplate: string;
	readonly pooling: LocalPooling;
	readonly normalization: "l2";
	readonly nativeDimension: number;
	/** The most tokens one input may hold; whole documents are cut here and longer chunk targets are skipped. */
	readonly contextTokens: number;
	/** D3's eligible dimensions for this model; below native a vector is truncated and renormalized. */
	readonly matryoshkaDimensions: readonly number[];
	readonly truncation: "matryoshka-prefix-renormalized";
}

const ONNX_RUNTIME: LocalRuntimePin = {
	name: "onnxruntime-node",
	version: "1.30.0",
	executionProvider: "cpu",
	tokenizerLibrary: {name: "@huggingface/tokenizers", version: "0.2.0"},
	passageBatchSize: 1,
};

/** Pins are written as path and hash pairs: a tokenizer file name keyed to a hash reads as a credential to secret scanners. */
function pinnedFiles(pins: readonly {readonly path: string; readonly sha256: string}[]): Readonly<Record<string, string>> {
	return Object.fromEntries(pins.map((pin) => [pin.path, pin.sha256]));
}

const TOKENIZER = {file: "tokenizer.json", configFile: "tokenizer_config.json", addSpecialTokens: true} as const;

// The GPU adapters' instruction, verbatim, so the CPU and GPU arms of Qwen3 differ only in runtime.
const QWEN3_QUERY_TEMPLATE = `Instruct: Given a web search query, retrieve relevant passages that answer the query\nQuery: ${TEMPLATE_SLOT}`;

export const LOCAL_ADAPTERS: readonly LocalAdapter[] = [
	{
		name: "local-bge-small-en-v1.5",
		model: {
			repository: "Xenova/bge-small-en-v1.5",
			revision: "ea104dacec62c0de699686887e3f920caeb4f3e3",
			files: pinnedFiles([
				{path: "onnx/model.onnx", sha256: "828e1496d7fabb79cfa4dcd84fa38625c0d3d21da474a00f08db0f559940cf35"},
				{path: "tokenizer.json", sha256: "d241a60d5e8f04cc1b2b3e9ef7a4921b27bf526d9f6050ab90f9267a1f9e5c66"},
				{path: "tokenizer_config.json", sha256: "9261e7d79b44c8195c1cada2b453e55b00aeb81e907a6664974b4d7776172ab3"},
			]),
		},
		runtime: ONNX_RUNTIME,
		onnx: {file: "onnx/model.onnx", output: "last_hidden_state", emptyCache: null},
		tokenizer: TOKENIZER,
		queryTemplate: `Represent this sentence for searching relevant passages: ${TEMPLATE_SLOT}`,
		passageTemplate: TEMPLATE_SLOT,
		pooling: "cls",
		normalization: "l2",
		nativeDimension: 384,
		contextTokens: 512,
		matryoshkaDimensions: [384],
		truncation: "matryoshka-prefix-renormalized",
	},
	{
		name: "local-qwen3-embedding-0.6b",
		model: {
			repository: "onnx-community/Qwen3-Embedding-0.6B-ONNX",
			revision: "c25a394dd583836952667c12f008335071b3f43d",
			files: pinnedFiles([
				{path: "onnx/model.onnx", sha256: "bf27b2f3f9ef9c32ca337d75b361fa99439deaeaefe82e4701b2dbd8439197cc"},
				{path: "onnx/model.onnx_data", sha256: "f0a61604465929a27e68aa6217c8c89ec6186572f0209fdb7711adda48a9b9a9"},
				{path: "tokenizer.json", sha256: "def76fb086971c7867b829c23a26261e38d9d74e02139253b38aeb9df8b4b50a"},
				{path: "tokenizer_config.json", sha256: "977648852447cb6587327ff3205b0a84cf2fc9f05621d6c8e88a497caafab2e1"},
			]),
		},
		runtime: ONNX_RUNTIME,
		onnx: {file: "onnx/model.onnx", output: "last_hidden_state", emptyCache: {heads: 8, headDimension: 128}},
		tokenizer: TOKENIZER,
		queryTemplate: QWEN3_QUERY_TEMPLATE,
		passageTemplate: TEMPLATE_SLOT,
		pooling: "last-token",
		normalization: "l2",
		nativeDimension: 1024,
		// The card's 32,768 is out of reach on a CPU; LOCAL_ADAPTER_NOTES records the measurements.
		contextTokens: 2048,
		matryoshkaDimensions: [512, 1024],
		truncation: "matryoshka-prefix-renormalized",
	},
	{
		name: "local-embeddinggemma-300m",
		model: {
			repository: "onnx-community/embeddinggemma-300m-ONNX",
			revision: "5090578d9565bb06545b4552f76e6bc2c93e4a66",
			files: pinnedFiles([
				{path: "onnx/model.onnx", sha256: "ea91fd315a7c152d427d231746f0f811a1ac93beaba656abfdf2b24e091265e4"},
				{path: "onnx/model.onnx_data", sha256: "ef835ae565d8695236652475903078e8ed794c7c35faf1164d78ec3238e8a88d"},
				{path: "tokenizer.json", sha256: "4dda02faaf32bc91031dc8c88457ac272b00c1016cc679757d1c441b248b9c47"},
				{path: "tokenizer_config.json", sha256: "3ca953eea6c3c9fcda9cf3df22949ff18b216f7c74bd6459230f3f1013953f3a"},
			]),
		},
		runtime: ONNX_RUNTIME,
		onnx: {file: "onnx/model.onnx", output: "sentence_embedding", emptyCache: null},
		tokenizer: TOKENIZER,
		queryTemplate: `task: search result | query: ${TEMPLATE_SLOT}`,
		passageTemplate: `title: none | text: ${TEMPLATE_SLOT}`,
		pooling: "model-output",
		normalization: "l2",
		nativeDimension: 768,
		contextTokens: 2048,
		matryoshkaDimensions: [512, 768],
		truncation: "matryoshka-prefix-renormalized",
	},
];

/** Notes the embed job copies into each manifest; not part of the digest, so editing one re-embeds nothing. */
export const LOCAL_ADAPTER_NOTES: Readonly<Record<string, readonly string[]>> = {
	"local-qwen3-embedding-0.6b": [
		"contextTokens is 2,048, not the card's 32,768 (D4 deviation for task 2.5 to record in design.md).",
		"Measured on the Mac, onnxruntime-node 1.30.0 fp32: 2,019 tokens in 2.5 s at 4.0 GB peak RSS; 8,145 tokens in 103 s at 11.8 GB; 32,768 fails inside the export (Tile output over 4,294,967,296 bytes).",
		"Measured on the Mac, llama.cpp f16 with 0 GPU layers: 2,011 tokens in 13 s; 8,135 in 108 s at 9.1 GB; 32,760 gave no vector after 16 minutes and was stopped. Load average 18 to 54 during these runs.",
	],
};

export function localAdapterDigest(adapter: LocalAdapter): string {
	return `sha256:${createHash("sha256").update(canonicalJson(adapter)).digest("hex")}`;
}

export function resolveLocalAdapter(name: string): LocalAdapter {
	const adapter = LOCAL_ADAPTERS.find((candidate) => candidate.name === name);
	if (adapter === undefined) throw new BakeoffError("UNKNOWN_ADAPTER", `no local adapter named "${name}"; known: ${LOCAL_ADAPTERS.map((known) => known.name).join(", ")}`);
	return adapter;
}

/** D3's rule, the same one the GPU rig applies, so a pinned list that drifts from it is caught by a test. */
export function expectedMatryoshkaDimensions(adapter: LocalAdapter): number[] {
	return eligibleDimensions(adapter.nativeDimension);
}
