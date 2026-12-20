import {afterEach, describe, expect, it} from "vitest";

import {overlapScore, startFakeVllm, type FakeVllm} from "./fake-vllm-score.ts";
import {bestChunks, formatPair, rankByBestChunk, RerankerClient, resolveReranker, type ScoredChunk} from "./reranker.ts";
import {SelectionError} from "./selection-errors.ts";

const ADAPTER = resolveReranker("qwen3-reranker-0.6b");

let server: FakeVllm | null = null;
afterEach(async () => {
	await server?.close();
	server = null;
});

async function codeOf(action: Promise<unknown>): Promise<string> {
	try {
		await action;
	} catch (error) {
		if (error instanceof SelectionError) return error.code;
		throw error;
	}
	return "no refusal";
}

describe("reranker adapters", () => {

	it("lays out Qwen's yes/no prompt around the query and the document", () => {
		const pair = formatPair(ADAPTER, "which runtime serves the 4B?", "TEI serves it.");
		expect(pair.query).toBe(
			'<|im_start|>system\nJudge whether the Document meets the requirements based on the Query and the Instruct provided. Note that the answer can only be "yes" or "no".<|im_end|>\n<|im_start|>user\n<Instruct>: Given a web search query, retrieve relevant passages that answer the query\n<Query>: which runtime serves the 4B?\n',
		);
		expect(pair.document).toBe("<Document>: TEI serves it.<|im_end|>\n<|im_start|>assistant\n<think>\n\n</think>\n\n");
	});
});

describe("RerankerClient", () => {
	it("sends the formatted pairs under the adapter's model and returns scores in request order", async () => {
		server = await startFakeVllm({servedModel: "Qwen/Qwen3-Reranker-0.6B"});
		const scores = await new RerankerClient({baseUrl: server.url, adapter: ADAPTER}).score("vector cache", ["nothing here", "the vector cache"]);
		const expected = ["nothing here", "the vector cache"].map((document) => {
			const pair = formatPair(ADAPTER, "vector cache", document);
			return overlapScore(pair.query, pair.document);
		});
		expect(scores).toEqual(expected);
		expect(scores[1]).toBeGreaterThan(scores[0]);
		expect(server.requests[0].model).toBe("Qwen/Qwen3-Reranker-0.6B");
		expect(server.requests[0].text_2[1]).toBe(formatPair(ADAPTER, "vector cache", "the vector cache").document);
	});

	it("refuses a response with another count", async () => {
		server = await startFakeVllm({servedModel: "Qwen/Qwen3-Reranker-0.6B", respond: () => ({model: "Qwen/Qwen3-Reranker-0.6B", data: [{index: 0, score: 0.5}]})});
		expect(await codeOf(new RerankerClient({baseUrl: server.url, adapter: ADAPTER}).score("q", ["a", "b"]))).toBe("RERANKER_RESPONSE_MISMATCH");
	});

	it("refuses a response in another order", async () => {
		server = await startFakeVllm({servedModel: "Qwen/Qwen3-Reranker-0.6B", respond: () => ({model: "Qwen/Qwen3-Reranker-0.6B", data: [{index: 1, score: 0.9}, {index: 0, score: 0.1}]})});
		expect(await codeOf(new RerankerClient({baseUrl: server.url, adapter: ADAPTER}).score("q", ["a", "b"]))).toBe("RERANKER_RESPONSE_MISMATCH");
	});

	it("refuses a response from another model", async () => {
		server = await startFakeVllm({servedModel: "Qwen/Qwen3-Reranker-4B"});
		expect(await codeOf(new RerankerClient({baseUrl: server.url, adapter: ADAPTER}).score("q", ["a"]))).toBe("RERANKER_RESPONSE_MISMATCH");
	});

});

const chunk = (name: string, cosine: number): ScoredChunk => ({name, sha256: name, cosine});

describe("bestChunks and rankByBestChunk", () => {
	it("keeps a document's three best chunks by first-stage cosine, not its first three", () => {
		const chunks = [chunk("doc.md#0", 0.1), chunk("doc.md#1", 0.7), chunk("doc.md#2", 0.2), chunk("doc.md#3", 0.9), chunk("doc.md#4", 0.6)];
		expect(bestChunks(chunks).map((entry) => entry.name)).toEqual(["doc.md#3", "doc.md#1", "doc.md#4"]);
	});

	it("scores a document by the best reranker score over its chunks, whichever chunk that is", () => {
		const reranker = new Map([
			["a.md#3", 0.2],
			["a.md#1", 0.95],
			["a.md#4", 0.4],
			["b.md#0", 0.6],
		]);
		const ranked = rankByBestChunk(
			[
				{doc: "a.md", chunks: bestChunks([chunk("a.md#1", 0.7), chunk("a.md#3", 0.9), chunk("a.md#4", 0.6)])},
				{doc: "b.md", chunks: [chunk("b.md#0", 0.99)]},
			],
			(entry) => reranker.get(entry.name),
		);
		expect(ranked).toEqual([
			{doc: "a.md", score: 0.95, chunk: "a.md#1"},
			{doc: "b.md", score: 0.6, chunk: "b.md#0"},
		]);
	});

	it("refuses a chunk with no reranker score rather than reading it as 0", () => {
		expect(() => rankByBestChunk([{doc: "a.md", chunks: [chunk("a.md#0", 0.5)]}], () => undefined)).toThrow(/CHUNK_TEXT_MISMATCH/);
	});
});
