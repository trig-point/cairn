import {describe, expect, it} from "vitest";

import {TEMPLATE_SLOT} from "./bakeoff-adapters.ts";
import {expectedMatryoshkaDimensions, LOCAL_ADAPTERS, localAdapterDigest, resolveLocalAdapter, type LocalAdapter} from "./local-adapters.ts";

describe("the local adapters", () => {

	it("follow D3's dimension rule and hold the template slot exactly once", () => {
		const problems: string[] = [];
		for (const adapter of LOCAL_ADAPTERS) {
			if (JSON.stringify(adapter.matryoshkaDimensions) !== JSON.stringify(expectedMatryoshkaDimensions(adapter))) problems.push(`${adapter.name} dimensions`);
			for (const template of [adapter.queryTemplate, adapter.passageTemplate]) if (template.split(TEMPLATE_SLOT).length !== 2) problems.push(`${adapter.name} template ${template}`);
			if (!Object.keys(adapter.model.files).includes(adapter.onnx.file) || !Object.keys(adapter.model.files).includes(adapter.tokenizer.file)) problems.push(`${adapter.name} loads an unpinned file`);
		}
		expect(problems).toEqual([]);
	});

	it("pin the onnxruntime-node and tokenizer versions the package depends on", async () => {
		const manifest = (await import("../package.json", {with: {type: "json"}})).default as {dependencies: Record<string, string>};
		for (const adapter of LOCAL_ADAPTERS) {
			expect(manifest.dependencies[adapter.runtime.name]).toBe(adapter.runtime.version);
			expect(manifest.dependencies[adapter.runtime.tokenizerLibrary.name]).toBe(adapter.runtime.tokenizerLibrary.version);
		}
	});

});

describe("the local adapter digest", () => {
	const base = resolveLocalAdapter("local-qwen3-embedding-0.6b");
	const changes: [string, LocalAdapter][] = [
		["the runtime version", {...base, runtime: {...base.runtime, version: "1.30.1"}}],
		["the tokenizer library version", {...base, runtime: {...base.runtime, tokenizerLibrary: {...base.runtime.tokenizerLibrary, version: "0.2.1"}}}],
		["a weight file's SHA-256", {...base, model: {...base.model, files: {...base.model.files, "onnx/model.onnx_data": "0".repeat(64)}}}],
		["the tokenizer's SHA-256", {...base, model: {...base.model, files: {...base.model.files, "tokenizer.json": "1".repeat(64)}}}],
		["the query template", {...base, queryTemplate: `Query: ${TEMPLATE_SLOT}`}],
		["the passage template", {...base, passageTemplate: `passage: ${TEMPLATE_SLOT}`}],
		["the pooling", {...base, pooling: "cls"}],
		["the context", {...base, contextTokens: 8192}],
		["the dimensions", {...base, matryoshkaDimensions: [1024]}],
		["the passage batch size", {...base, runtime: {...base.runtime, passageBatchSize: 2 as 1}}],
	];

	it.each(changes)("changes when %s changes", (_, changed) => {
		expect(localAdapterDigest(changed)).not.toBe(localAdapterDigest(base));
	});

});
