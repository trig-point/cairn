
import {afterEach, describe, expect, it} from "vitest";

import type {Cleanup} from "./bakeoff-test-support.ts";
import {sha256Hex} from "./bakeoff-vectors.ts";
import {nearestRank, parseSample, runBench} from "./local-bench.ts";
import {fakeLoader, scratchArtifact, testAdapter} from "./local-test-support.ts";

const cleanups: Cleanup[] = [];

afterEach(async () => {
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

const QUERIES = ["where does the vector cache live", "does the indexer fsync after a build", "which ticket tracked the GPU run", "what is evicted after a publish"];
const PASSAGES = [
	{name: "a#0", text: "The vector cache lives in SQLite, keyed by content hash."},
	{name: "b#0", text: "The indexer calls fsync after every generation build."},
];

function steppingClock(): () => number {
	let tick = 0;
	return () => tick++;
}

describe("the local bench", () => {
	it("times artifact verification, session load, queries and passages apart", async () => {
		const name = "local-embeddinggemma-300m";
		const artifact = await scratchArtifact(cleanups, name);
		const adapter = testAdapter(name, artifact.files);
		const result = await runBench({adapter, modelsRoot: artifact.modelsRoot, queries: QUERIES, passages: PASSAGES, count: 2, warmup: 2, intraOpThreads: undefined, loadBackends: fakeLoader(), clock: steppingClock()});
		expect(result.load).toEqual({verifyMs: 1, sessionMs: 1, firstQueryMs: 1});
		expect(result.queries).toMatchObject({count: 2, p50Ms: 1, p95Ms: 1});
		expect(result.queries.repeatCosine).toBeCloseTo(1, 6);
		expect(result.passages).toMatchObject({count: 2, p50Ms: 1, p95Ms: 1});
		expect(result.passages.tokens).toBeGreaterThan(0);
		expect(result.passages.passagesPerSecond).toBeCloseTo((2 * 1000) / result.passages.wallMs, 9);
		expect(result.runtime.version).toBe("1.30.0");
	});

	it("refuses to time a model file whose SHA-256 differs from the adapter's pin", async () => {
		const name = "local-bge-small-en-v1.5";
		const artifact = await scratchArtifact(cleanups, name);
		const adapter = testAdapter(name, {...artifact.files, "onnx/model.onnx": "0".repeat(64)});
		const loader = fakeLoader();
		await expect(runBench({adapter, modelsRoot: artifact.modelsRoot, queries: QUERIES, passages: PASSAGES, count: 2, warmup: 2, intraOpThreads: undefined, loadBackends: loader, clock: steppingClock()})).rejects.toThrow(/^ARTIFACT_MISMATCH: .* onnx\/model\.onnx has SHA-256 /);
		expect(loader.calls).toBe(0);
	});

	it("reads a sample only when its bytes hash to the pin", () => {
		const bytes = new TextEncoder().encode(`${PASSAGES.map((passage) => JSON.stringify(passage)).join("\n")}\n`);
		const pin = `sha256:${sha256Hex(bytes)}`;
		expect(parseSample(bytes, pin, "sample.jsonl")).toEqual(PASSAGES);
		expect(() => parseSample(bytes, `sha256:${"0".repeat(64)}`, "sample.jsonl")).toThrow(/^SAMPLE_MISMATCH: sample\.jsonl has sha256:[0-9a-f]{64}; the run is pinned to sha256:0{64}$/);
		const malformed = new TextEncoder().encode('{"name": "x"}\n');
		expect(() => parseSample(malformed, `sha256:${sha256Hex(malformed)}`, "bad.jsonl")).toThrow(/^SAMPLE_MISMATCH: bad\.jsonl:1 is not \{name, text\}$/);
	});

	it("takes nearest-rank percentiles", () => {
		const samples = [5, 1, 4, 2, 3, 10, 9, 8, 7, 6];
		expect(nearestRank(samples, 0.5)).toBe(5);
		expect(nearestRank(samples, 0.95)).toBe(10);
		expect(nearestRank([], 0.5)).toBe(0);
	});
});
