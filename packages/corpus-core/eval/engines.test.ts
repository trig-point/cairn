import {describe, expect, it} from "vitest";

import {engineNames, resolveEngine} from "./engines.ts";

// Written out by hand, not derived from the registry, so a wrong or extra configuration fails here.
const EXPECTED_ENGINES = {
	today: {
		retrievers: ["keyword", "semantic", "fused"],
		embedding: {model: "bge-small-en-v1.5", dimension: 384},
		mcp: {searchMode: "hybrid", matches: "fused", environment: {}},
	},
	"today-keyword": {
		retrievers: ["keyword"],
		embedding: null,
		mcp: {searchMode: "keyword-only", matches: "keyword", environment: {CAIRN_DISABLE_DENSE: "1"}},
	},
	"fts5-keyword": {
		retrievers: ["keyword"],
		embedding: null,
		mcp: null,
	},
	"fts5-keyword-document": {
		retrievers: ["keyword"],
		embedding: null,
		mcp: null,
	},
	...bakeoffExpectations(),
	...localExpectations(),
};

/** The task 2.2 bake-off engines, one per adapter, mode and eligible dimension, spelled out apart from the registry. */
function bakeoffExpectations(): Record<string, {retrievers: string[]; embedding: {model: string; dimension: number}; mcp: null}> {
	const adapters = [
		{name: "qwen3-embedding-0.6b", model: "Qwen/Qwen3-Embedding-0.6B", dimensions: [512, 1024]},
		{name: "qwen3-embedding-4b", model: "Qwen/Qwen3-Embedding-4B", dimensions: [512, 1024, 1536, 2560]},
		{name: "harrier-oss-v1-0.6b", model: "microsoft/harrier-oss-v1-0.6b", dimensions: [512, 1024]},
	];
	const modes = ["chunks-256", "chunks-400", "chunks-512", "whole", "both-256", "both-400", "both-512"];
	return Object.fromEntries(
		adapters.flatMap((adapter) =>
			modes.flatMap((mode) => adapter.dimensions.map((dimension) => [`bakeoff-${adapter.name}-${mode}-d${dimension}`, {retrievers: ["semantic"], embedding: {model: adapter.model, dimension}, mcp: null}])),
		),
	);
}

/** The task 2.4 local engines, one per adapter, mode and D3 dimension, spelled out apart from the registry. */
function localExpectations(): Record<string, {retrievers: string[]; embedding: {model: string; dimension: number}; mcp: null}> {
	const adapters = [
		{name: "local-bge-small-en-v1.5", model: "Xenova/bge-small-en-v1.5", dimensions: [384]},
		{name: "local-qwen3-embedding-0.6b", model: "onnx-community/Qwen3-Embedding-0.6B-ONNX", dimensions: [512, 1024]},
		{name: "local-embeddinggemma-300m", model: "onnx-community/embeddinggemma-300m-ONNX", dimensions: [512, 768]},
	];
	const modes = ["chunks-256", "chunks-400", "chunks-512", "whole", "both-256", "both-400", "both-512"];
	return Object.fromEntries(
		adapters.flatMap((adapter) =>
			modes.flatMap((mode) => adapter.dimensions.map((dimension) => [`${adapter.name}-${mode}-d${dimension}`, {retrievers: ["semantic"], embedding: {model: adapter.model, dimension}, mcp: null}])),
		),
	);
}

describe("the engine configuration registry", () => {
	it("holds exactly the expected configurations, each with its retrievers, embedding and MCP serving", () => {
		expect(engineNames().sort()).toStrictEqual(Object.keys(EXPECTED_ENGINES).sort());
		for (const [name, expected] of Object.entries(EXPECTED_ENGINES)) {
			const config = resolveEngine(name);
			expect({retrievers: config.retrievers, embedding: config.embedding, mcp: config.mcp}).toStrictEqual(expected);
		}
	});

});
