import {rm} from "node:fs/promises";

import {afterEach, beforeEach, describe, expect, it} from "vitest";

import {clearCorpusCache} from "../src/corpus.ts";

import {
	measureSearchLatency,
	parseIndexStatus,
	parseSearchAnswer,
	SEARCH_TIMEOUT_MS,
	type SearchClient,
	type ToolAnswer,
} from "./mcp.ts";
import {inMemorySearchClient, scratchCorpus, TEST_READ_ROOT} from "./test-support.ts";

/** Each call to `now` advances by the next scripted step, so call durations are exact. */
function steppedClock(durations: readonly number[]): () => number {
	const readings = [0];
	for (const duration of durations) readings.push(readings[readings.length - 1], readings[readings.length - 1] + duration);
	let position = 0;
	return () => readings[Math.min(++position, readings.length - 1)];
}

function scriptedClient(answer: ToolAnswer): SearchClient & {calls: string[]; timeouts: number[]} {
	const calls: string[] = [];
	const timeouts: number[] = [];
	return {
		calls,
		timeouts,
		search: (query, timeoutMs) => {
			calls.push(query);
			timeouts.push(timeoutMs);
			return Promise.resolve(answer);
		},
		indexStatus: () => Promise.resolve(answer),
		server: {command: "scripted", version: "0"},
		readRoot: "scripted",
		stderrTail: () => "host stderr tail",
		close: () => Promise.resolve(),
	};
}

const WARMUP = 15 * 60_000;
const OK: ToolAnswer = {text: "No matches for \"x\".\n\nsearch mode: keyword-only", isError: false};
const QUERIES = [
	{id: "q1", query: "first"},
	{id: "q2", query: "second"},
	{id: "q3", query: "third"},
];

describe("latency through the MCP, on an injected clock", () => {
	it("times every call, reports the warm-up call apart, and takes p50 and p95 over the rest", async () => {
		const client = scriptedClient(OK);
		const measured = await measureSearchLatency(client, QUERIES, {now: steppedClock([500, 10, 30, 20]), repeats: 1, warmupTimeoutMs: WARMUP});
		expect(client.calls).toStrictEqual(["first", "first", "second", "third"]);
		expect(measured).toMatchObject({warmupMs: 500, samples: 3, p50Ms: 20, p95Ms: 30, maxMs: 30});
		expect(measured.answers.map((answer) => [answer.queryId, answer.elapsedMs])).toStrictEqual([
			["q1", 10],
			["q2", 30],
			["q3", 20],
		]);
	});

	it("samples each query once per repeat", async () => {
		const measured = await measureSearchLatency(scriptedClient(OK), QUERIES, {now: steppedClock([900, 1, 2, 3, 4, 5, 6]), repeats: 2, warmupTimeoutMs: WARMUP});
		expect(measured).toMatchObject({warmupMs: 900, samples: 6, p50Ms: 3, p95Ms: 6, maxMs: 6});
	});

});

describe("reading the tool's answers back", () => {
	let root: string;
	let client: SearchClient;
	beforeEach(async () => {
		clearCorpusCache();
		root = await scratchCorpus();
		client = await inMemorySearchClient(root);
	});
	afterEach(async () => {
		await client.close();
		clearCorpusCache();
		await rm(root, {recursive: true, force: true});
	});

	it("parses ranked paths and the search mode from a real aidb_search answer", async () => {
		const answer = await client.search("vector cache", SEARCH_TIMEOUT_MS);
		expect(answer.isError).toBe(false);
		const parsed = parseSearchAnswer(answer.text);
		expect(parsed.searchMode).toBe("keyword-only");
		expect(parsed.paths[0]).toBe("_global/storage/2026-01-01-vector-cache-notes.md");
		expect(parsed.paths).toContain("_global/tickets/2026-01-03-gpu-run-notes.md");
	});

	it("parses a correct zero as no paths", async () => {
		expect(parseSearchAnswer((await client.search("quokka", SEARCH_TIMEOUT_MS)).text)).toStrictEqual({paths: [], searchMode: "keyword-only", readRoot: TEST_READ_ROOT});
	});

	it("parses the served engine and embedder from a real index_status answer", async () => {
		expect(parseIndexStatus((await client.indexStatus()).text)).toStrictEqual({
			engine: "bm25",
			model: "bge-small-en-v1.5",
			dimension: 384,
			embedderEnabled: false,
		});
	});

});
