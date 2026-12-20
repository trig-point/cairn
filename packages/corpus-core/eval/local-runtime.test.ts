import {writeFile} from "node:fs/promises";
import {join} from "node:path";
import {afterEach, describe, expect, it} from "vitest";

import {renderTemplate} from "./bakeoff-adapters.ts";
import type {Cleanup} from "./bakeoff-test-support.ts";
import {LOCAL_ADAPTERS, resolveLocalAdapter} from "./local-adapters.ts";
import {buildFeeds, modelDirectory, openLocalRuntime, poolOutput} from "./local-runtime.ts";
import {fakeEncode, fakeLoader, scratchArtifact, testAdapter, TEST_DIMENSION, type FakeInferenceLog} from "./local-test-support.ts";

const cleanups: Cleanup[] = [];

afterEach(async () => {
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

const QWEN = "local-qwen3-embedding-0.6b";

async function scratch(name = QWEN) {
	const artifact = await scratchArtifact(cleanups, name);
	return {artifact, adapter: testAdapter(name, artifact.files)};
}

describe("opening a local runtime", () => {
	it("refuses a wrong artifact SHA-256 by file name before loading anything", async () => {
		const {artifact, adapter} = await scratch();
		await writeFile(join(modelDirectory(artifact.modelsRoot, adapter), "onnx/model.onnx_data"), "tampered\n");
		const loader = fakeLoader();
		await expect(openLocalRuntime(adapter, {modelsRoot: artifact.modelsRoot, loadBackends: loader})).rejects.toThrow(
			/^ARTIFACT_MISMATCH: onnx-community\/Qwen3-Embedding-0\.6B-ONNX@c25a394dd583836952667c12f008335071b3f43d onnx\/model\.onnx_data has SHA-256 [0-9a-f]{64}; local-qwen3-embedding-0\.6b pins [0-9a-f]{64}$/,
		);
		expect(loader.calls).toBe(0);
	});

	it("refuses a missing artifact file by name, and an unset models directory", async () => {
		const {artifact, adapter} = await scratch();
		const loader = fakeLoader();
		const missing = {...adapter, model: {...adapter.model, files: {...adapter.model.files, "onnx/extra.bin": "0".repeat(64)}}};
		await expect(openLocalRuntime(missing, {modelsRoot: artifact.modelsRoot, loadBackends: loader})).rejects.toThrow(/^ARTIFACT_MISSING: .* onnx\/extra\.bin is not at /);
		await expect(openLocalRuntime(adapter, {modelsRoot: undefined, loadBackends: loader})).rejects.toThrow(/^ARTIFACT_MISSING: CAIRN_LOCAL_MODELS must name/);
		expect(loader.calls).toBe(0);
	});

});

describe("embedding", () => {
	it("renders the passage template for passages and the query template for queries", async () => {
		const name = "local-embeddinggemma-300m";
		const artifact = await scratchArtifact(cleanups, name);
		const adapter = testAdapter(name, artifact.files);
		const log: FakeInferenceLog = {runs: []};
		const runtime = await openLocalRuntime(adapter, {modelsRoot: artifact.modelsRoot, loadBackends: fakeLoader(log)});
		await runtime.embed("passage", "p", "the cache");
		await runtime.embed("query", "q", "the cache");
		expect(log.runs).toEqual([fakeEncode(renderTemplate(adapter.passageTemplate, "the cache")), fakeEncode(renderTemplate(adapter.queryTemplate, "the cache"))]);
		expect(await runtime.passageCounter.countTokens(["the cache"])).toEqual([fakeEncode(renderTemplate(adapter.passageTemplate, "the cache")).length]);
		expect(await runtime.renderedCounter.countTokens(["the cache"])).toEqual([fakeEncode("the cache").length]);
	});

	it("returns unit vectors at the native dimension for every adapter's output shape", async () => {
		const problems: string[] = [];
		for (const base of LOCAL_ADAPTERS) {
			const artifact = await scratchArtifact(cleanups, base.name);
			const runtime = await openLocalRuntime(testAdapter(base.name, artifact.files), {modelsRoot: artifact.modelsRoot, loadBackends: fakeLoader()});
			const {vector} = await runtime.embed("passage", "p", "the vector cache lives in SQLite");
			if (vector.length !== TEST_DIMENSION || Math.abs(Math.hypot(...vector) - 1) > 1e-5) problems.push(`${base.name}: ${vector.length} ${Math.hypot(...vector)}`);
		}
		expect(problems).toEqual([]);
	});
});

describe("feeds and pooling", () => {
	it("feeds an encoder its ids, mask and token types, and a decoder positions and an empty cache", () => {
		const encoder = buildFeeds(["input_ids", "attention_mask", "token_type_ids"], [101, 7, 102], null);
		expect(Object.fromEntries(Object.entries(encoder).map(([name, feed]) => [name, [feed.type, Array.from(feed.data, Number), feed.dims]]))).toEqual({
			input_ids: ["int64", [101, 7, 102], [1, 3]],
			attention_mask: ["int64", [1, 1, 1], [1, 3]],
			token_type_ids: ["int64", [0, 0, 0], [1, 3]],
		});
		const decoder = buildFeeds(["input_ids", "position_ids", "past_key_values.0.key"], [5, 6], {heads: 8, headDimension: 128});
		expect(Array.from(decoder.position_ids.data, Number)).toEqual([0, 1]);
		expect(decoder["past_key_values.0.key"]).toEqual({type: "float32", data: new Float32Array(0), dims: [1, 8, 0, 128]});
		expect(() => buildFeeds(["input_ids", "past_key_values.0.key"], [5], null)).toThrow(/^RUNTIME_MISMATCH: the export takes an input "past_key_values\.0\.key"/);
		expect(() => buildFeeds(["pixel_values"], [5], null)).toThrow(/RUNTIME_MISMATCH/);
	});

	it("pools the first token for CLS, the last for last-token, and the model's own output otherwise", () => {
		const hidden = {last_hidden_state: {data: Float32Array.from([1, 0, 0, 1, 0.5, 0.5]), dims: [1, 3, 2]}};
		expect(Array.from(poolOutput({...resolveLocalAdapter("local-bge-small-en-v1.5"), nativeDimension: 2}, hidden, "x"))).toEqual([1, 0]);
		expect(Array.from(poolOutput({...resolveLocalAdapter(QWEN), nativeDimension: 2}, hidden, "x"))).toEqual([0.5, 0.5]);
		const gemma = {...resolveLocalAdapter("local-embeddinggemma-300m"), nativeDimension: 2};
		expect(Array.from(poolOutput(gemma, {sentence_embedding: {data: Float32Array.from([0.6, 0.8]), dims: [1, 2]}}, "x"))).toEqual([Math.fround(0.6), Math.fround(0.8)]);
		expect(() => poolOutput(gemma, hidden, "x")).toThrow(/^RUNTIME_MISMATCH: the export returned no float32 sentence_embedding for x$/);
		expect(() => poolOutput({...resolveLocalAdapter(QWEN), nativeDimension: 3}, hidden, "x")).toThrow(/^VECTOR_DIMENSION_MISMATCH/);
	});
});
