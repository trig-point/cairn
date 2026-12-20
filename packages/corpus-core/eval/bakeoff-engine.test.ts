import {readFile, writeFile} from "node:fs/promises";
import {join} from "node:path";
import {afterEach, describe, expect, it} from "vitest";

import {type EmbeddingAdapter} from "./bakeoff-adapters.ts";
import {runEmbedJob} from "./bakeoff-embed.ts";
import {
	AdapterVectors,
	bakeoffEngineConfig,
	buildScanIndex,
	rankByBestRow,
	rrfFuse,
	timedRank,
	type BakeoffConfiguration,
	type BakeoffMode,
	VECTORS_ROOT_VARIABLE,
} from "./bakeoff-engine.ts";
import {EMBED_QUERIES, embedFixture, TEST_ADAPTER, type Cleanup} from "./bakeoff-test-support.ts";
import {shardFile, type LoadedSet, type SetManifest, type VectorRow} from "./bakeoff-vectors.ts";
import {pinCorpus} from "./corpus-pin.ts";
import {DEFAULT_WARMUP_TIMEOUT_MS} from "./mcp.ts";
import {runEvaluation} from "./run.ts";

const cleanups: Cleanup[] = [];

afterEach(async () => {
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

function unit(components: readonly number[]): number[] {
	const norm = Math.sqrt(components.reduce((total, component) => total + component * component, 0));
	return components.map((component) => component / norm);
}

/** A set held in memory: rows of (path, vector). */
function memorySet(entries: readonly [string, readonly number[]][]): LoadedSet {
	const dimension = entries[0][1].length;
	const rows: VectorRow[] = entries.map(([path], index) => ({name: `${path}#${index}`, path, tokens: 1, sha256: "0".repeat(64)}));
	const vectors = new Float32Array(entries.flatMap(([, vector]) => [...vector]));
	return {manifest: {dimension} as SetManifest, rows, vectors};
}

function configuration(adapter: EmbeddingAdapter, mode: BakeoffMode, dimension: number): BakeoffConfiguration {
	return {name: `test-${mode.kind}-${dimension}`, adapter, mode, dimension};
}

describe("ranking", () => {
	it("scores a document by its best chunk, not the sum of its chunks", () => {
		const query = unit([1, 0, 0]);
		const middling = unit([0.9, Math.sqrt(1 - 0.81), 0]);
		const set = memorySet([
			["many-middling.md", middling],
			["many-middling.md", middling],
			["many-middling.md", middling],
			["one-strong.md", query],
			["unrelated.md", unit([0, 0, 1])],
		]);
		expect(rankByBestRow(buildScanIndex(set, 3), new Float32Array(query))).toEqual(["one-strong.md", "many-middling.md", "unrelated.md"]);
	});

	it("fuses the chunk and whole-document lists by reciprocal rank", () => {
		expect(rrfFuse([["a.md", "b.md", "c.md"], ["c.md", "a.md", "b.md"]])).toEqual(["a.md", "c.md", "b.md"]);
	});

	it("ranks two sets by their fused order, which neither set gives alone", () => {
		const chunks = memorySet([
			["a.md", [1, 0]],
			["b.md", unit([1, 1])],
			["c.md", [0, 1]],
		]);
		const whole = memorySet([
			["a.md", [0, 1]],
			["b.md", unit([1, 1])],
			["c.md", [1, 0]],
		]);
		// Chunks alone give a, b, c and whole documents alone c, b, a; at k 60, a and c each score 1/61 + 1/63, above b's 2/62.
		const timed = timedRank([buildScanIndex(chunks, 2), buildScanIndex(whole, 2)], new Float32Array([1, 0]), () => 0);
		expect(timed.ranking).toEqual(["a.md", "c.md", "b.md"]);
	});

});

describe("sessions over an embedded vector set", () => {
	async function embedded(adapter: EmbeddingAdapter = TEST_ADAPTER) {
		const fixture = await embedFixture(cleanups, {}, {adapter});
		await runEmbedJob(fixture.options);
		const vectors = await AdapterVectors.open(adapter, fixture.outDir, await pinCorpus(fixture.corpusRoot));
		return {fixture, vectors};
	}

	it("ranks with the query's own vector and reports what it loaded", async () => {
		const {vectors} = await embedded();
		const session = await vectors.session(configuration(TEST_ADAPTER, {kind: "chunks", target: 64}, 64), () => 0, 50);
		const rankings = await session.rank("where does the vector cache live");
		expect(Object.keys(rankings)).toEqual(["semantic"]);
		expect(rankings.semantic?.[0]).toBe("_global/storage/2026-01-01-vector-cache.md");
		expect(session.documentCount).toBe(4);
		expect(session.embedding?.vectorCount).toBe(4);
		expect(session.embedding?.storedDimensions).toEqual([64]);
		expect(session.embedding?.probe.minCosine).toBeGreaterThanOrEqual(0.999);
		expect(session.emptyDocuments).toEqual(["_global/tickets/2026-01-04-empty.md"]);
		expect(session.scanTimesMs).toHaveLength(1);
	});

	it("fuses chunks with whole documents in the both mode", async () => {
		const {vectors} = await embedded();
		const session = await vectors.session(configuration(TEST_ADAPTER, {kind: "both", target: 128}, 64), () => 0, 50);
		expect((await session.rank("does the indexer fsync after a build")).semantic?.[0]).toBe("_global/storage/2026-01-02-fsync.md");
	});

	it("refuses vectors made under another adapter digest", async () => {
		const {fixture} = await embedded();
		const changed = {...TEST_ADAPTER, queryTemplate: `${TEST_ADAPTER.queryTemplate} `};
		await expect(AdapterVectors.open(changed, fixture.outDir, await pinCorpus(fixture.corpusRoot))).rejects.toThrow(/MANIFEST_MISMATCH/);
	});

	it("refuses another corpus", async () => {
		const {fixture} = await embedded();
		const pin = {...(await pinCorpus(fixture.corpusRoot)), manifestDigest: "sha256:other"};
		await expect(AdapterVectors.open(TEST_ADAPTER, fixture.outDir, pin)).rejects.toThrow(/CORPUS_PIN_MISMATCH/);
	});

	it("refuses a shard changed after the manifest was written", async () => {
		const {fixture, vectors} = await embedded();
		const path = join(fixture.outDir, TEST_ADAPTER.name, "whole", shardFile(0));
		const bytes = await readFile(path);
		bytes[0] ^= 1;
		await writeFile(path, bytes);
		await expect(vectors.set("whole")).rejects.toThrow(/VECTOR_FILE_INVALID/);
	});

});

describe("the registered evaluation engine", () => {
	const previousRoot = process.env[VECTORS_ROOT_VARIABLE];
	afterEach(() => {
		if (previousRoot === undefined) delete process.env[VECTORS_ROOT_VARIABLE];
		else process.env[VECTORS_ROOT_VARIABLE] = previousRoot;
	});

	it("is scored by a run with no MCP leg, timed in process", async () => {
		const fixture = await embedFixture(cleanups);
		await runEmbedJob(fixture.options);
		process.env[VECTORS_ROOT_VARIABLE] = fixture.outDir;
		const queriesPath = join(fixture.outDir, "queries.jsonl");
		await writeFile(queriesPath, EMBED_QUERIES.map((query) => JSON.stringify({id: query.id, query: query.query, split: query.split})).join("\n"));
		let tick = 0;
		const engine = bakeoffEngineConfig(configuration(TEST_ADAPTER, {kind: "chunks", target: 64}, 64), 50);
		const {report} = await runEvaluation(
			{corpusRoot: fixture.corpusRoot, queriesPath, engine, split: "all", outDir: fixture.outDir, latencyRepeats: 1, warmupTimeoutMs: DEFAULT_WARMUP_TIMEOUT_MS},
			{now: () => new Date(Date.UTC(2026, 9, 6, 12, 0, tick)), clock: () => (tick += 3), pinCorpus, connect: () => Promise.reject(new Error("a bake-off engine has no MCP leg"))},
		);
		expect(report.latency).toMatchObject({transport: "in-process", samples: 2, p50Ms: 3});
		expect(report.checks.embedding?.loaded.vectorCount).toBe(4);
		expect(report.queries.find((query) => query.id === "q-cache")?.rankings.semantic?.[0]).toBe("_global/storage/2026-01-01-vector-cache.md");
	});

});
