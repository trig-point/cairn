import {createHash} from "node:crypto";
import {describe, expect, it} from "vitest";

import {assertSameTop, checkParity, chunkTexts, parseRerankPool, poolDocuments, type RerankPool} from "./rerank-pool.ts";
import type {ScoredChunk} from "./reranker.ts";

const hash = (text: string): string => createHash("sha256").update(text).digest("hex");

function pool(documents: RerankPool["queries"][number]["documents"]): RerankPool {
	return {
		schemaVersion: 1,
		createdAt: "2026-10-08T08:00:00.000Z",
		corpusManifestDigest: "sha256:corpus",
		queriesDigest: "sha256:queries",
		depth: 100,
		semantic: {engine: "bakeoff-qwen3-embedding-4b-chunks-256-d2560", adapter: "qwen3-embedding-4b", adapterDigest: "sha256:adapter", set: "chunks-256", dimension: 2560},
		keyword: {engine: "fts5-keyword"},
		queries: [
			{id: "q1", query: "vector cache", semantic: ["a.md"], keyword: ["b.md"], documents},
			{id: "q2", query: "fsync", semantic: ["a.md"], keyword: [], documents: documents.slice(0, 1)},
		],
	};
}

const chunk = (name: string, text: string, cosine: number): ScoredChunk => ({name, sha256: hash(text), cosine});

describe("poolDocuments", () => {
	it("is the union of both top-100 lists, semantic order first, each with its three best chunks", () => {
		const semantic = Array.from({length: 120}, (_unused, index) => `s${index}.md`);
		const keyword = ["k0.md", "s3.md", ...Array.from({length: 110}, (_unused, index) => `k${index + 1}.md`)];
		const chunks = (doc: string): ScoredChunk[] => [0.1, 0.9, 0.5, 0.7].map((cosine, ordinal) => chunk(`${doc}#${ordinal}`, `${doc} ${ordinal}`, cosine));
		const documents = poolDocuments(semantic, keyword, chunks);
		expect(documents.slice(0, 3).map((entry) => entry.doc)).toEqual(["s0.md", "s1.md", "s2.md"]);
		expect(documents.map((entry) => entry.doc)).not.toContain("s100.md");
		expect(documents.map((entry) => entry.doc)).toContain("k98.md");
		expect(documents.map((entry) => entry.doc)).not.toContain("k99.md");
		expect(documents).toHaveLength(100 + 99);
		expect(documents[0].chunks.map((entry) => entry.name)).toEqual(["s0.md#1", "s0.md#3", "s0.md#2"]);
	});
});

describe("chunkTexts", () => {
	const documents = [{doc: "a.md", chunks: [chunk("a.md#0", "alpha", 0.5), chunk("a.md#2", "gamma", 0.4)]}];

	it("returns each pooled chunk's text when it hashes to the recorded SHA-256", () => {
		const texts = chunkTexts(pool(documents), [{name: "a.md#0", text: "alpha"}, {name: "a.md#1", text: "beta"}, {name: "a.md#2", text: "gamma"}], hash);
		expect([...texts.entries()]).toEqual([
			["a.md#0", "alpha"],
			["a.md#2", "gamma"],
		]);
	});

	it("refuses a chunk whose replanned text hashes differently, or that the plan lacks", () => {
		expect(() => chunkTexts(pool(documents), [{name: "a.md#0", text: "alpha"}, {name: "a.md#2", text: "gamma!"}], hash)).toThrow(/CHUNK_TEXT_MISMATCH/);
		expect(() => chunkTexts(pool(documents), [{name: "a.md#0", text: "alpha"}], hash)).toThrow(/CHUNK_TEXT_MISMATCH/);
	});
});

describe("checkParity", () => {
	const vllm = [
		{queryId: "q1", chunk: "a.md#0", score: 0.91},
		{queryId: "q1", chunk: "b.md#0", score: 0.2},
	];

	it("passes within 0.01 and reports the worst pair", () => {
		const result = checkParity(
			vllm,
			[
				{queryId: "q1", chunk: "b.md#0", score: 0.195},
				{queryId: "q1", chunk: "a.md#0", score: 0.902},
			],
			0.01,
			2,
		);
		expect(result.passed).toBe(true);
		expect(result.maxAbsoluteDifference).toBeCloseTo(0.008, 12);
		expect(result.worst?.chunk).toBe("a.md#0");
	});

	it("fails over 0.01, and on a NaN score", () => {
		expect(checkParity(vllm, [{...vllm[0], score: 0.89}, vllm[1]], 0.01, 2).passed).toBe(false);
		expect(checkParity(vllm, [{...vllm[0], score: Number.NaN}, vllm[1]], 0.01, 2).passed).toBe(false);
	});

});

describe("assertSameTop", () => {

	it("refuses a fresh ranking that differs from the saved run", () => {
		expect(() => assertSameTop(["b.md", "a.md"], ["a.md", "b.md"], "q1")).toThrow(/FRESH_RUN_DIFFERS/);
	});

});

describe("parseRerankPool", () => {
	it("round-trips a pool and refuses one at another depth", () => {
		const text = JSON.stringify(pool([{doc: "a.md", chunks: [chunk("a.md#0", "alpha", 0.5)]}]));
		expect(parseRerankPool(text, "pool.json").queries).toHaveLength(2);
		expect(() => parseRerankPool(text.replace('"depth":100', '"depth":50'), "pool.json")).toThrow(/INVALID_ARGUMENTS/);
	});
});
