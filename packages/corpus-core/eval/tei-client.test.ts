import {afterEach, describe, expect, it} from "vitest";

import {ADAPTERS, resolveAdapter} from "./bakeoff-adapters.ts";
import {bagOfWordsVector, capturedExchange, infoFor, startFakeTei, type FakeTei, type FakeTeiOptions} from "./fake-tei.ts";
import {assertServesAdapter, TeiClient, validateVector, type TeiInfo} from "./tei-client.ts";

const adapter = resolveAdapter("qwen3-embedding-0.6b");
const servers: FakeTei[] = [];

afterEach(async () => {
	await Promise.all(servers.splice(0).map((server) => server.close()));
});

async function serve(overrides: Partial<FakeTeiOptions> = {}): Promise<{server: FakeTei; client: TeiClient; sleeps: number[]}> {
	const server = await startFakeTei({info: infoFor(adapter), dimension: adapter.nativeDimension, ...overrides});
	servers.push(server);
	const sleeps: number[] = [];
	const client = new TeiClient({
		baseUrl: server.url,
		adapter,
		maxAttempts: 3,
		sleep: (ms) => {
			sleeps.push(ms);
			return Promise.resolve();
		},
	});
	return {server, client, sleeps};
}

function named(count: number): {name: string; text: string}[] {
	return Array.from({length: count}, (_unused, index) => ({name: `doc.md#${index}`, text: `passage number ${index} about vectors`}));
}

describe("the real response shapes, captured from TEI on gpu-box", () => {
	it("parses each adapter's /info and finds it serving that adapter", () => {
		for (const pinned of ADAPTERS) {
			const info = capturedExchange(`${pinned.name}-info`).body as TeiInfo;
			expect(() => assertServesAdapter(info, pinned)).not.toThrow();
		}
	});

	it("parses the /info body over HTTP", async () => {
		const {client} = await serve({info: capturedExchange("qwen3-embedding-0.6b-info").body as Record<string, unknown>});
		expect((await client.info()).model_type.embedding.pooling).toBe("last_token");
	});

	it("accepts the captured /embed vectors", async () => {
		const captured = capturedExchange("qwen3-embedding-0.6b-embed");
		const {client} = await serve({embed: () => captured.body});
		const texts = (captured.request.body as {inputs: string[]}).inputs;
		const result = await client.embedPassages(texts.map((text, index) => ({name: `capture#${index}`, text})));
		expect(result.embedded.map((entry) => entry.vector.length)).toEqual([1024, 1024]);
	});

	it("never sends the empty input the runtime refused with HTTP 400", async () => {
		const refusal = capturedExchange("qwen3-embedding-0.6b-embed-empty-refused");
		expect([refusal.status, (refusal.body as {error_type: string}).error_type]).toEqual([400, "Empty"]);
		const {server, client} = await serve();
		expect((await client.embedPassages([{name: "empty.md", text: ""}])).skippedEmpty).toEqual(["empty.md"]);
		expect(server.requests).toEqual([]);
	});
});

describe("embedding", () => {

	it("reports empty and whitespace-only inputs by name and never sends them", async () => {
		const {server, client} = await serve();
		const result = await client.embedPassages([
			{name: "empty.md", text: ""},
			{name: "full.md", text: "real text"},
			{name: "blank.md", text: " \n\t "},
		]);
		expect(result.skippedEmpty).toEqual(["empty.md", "blank.md"]);
		expect(result.embedded.map((entry) => entry.name)).toEqual(["full.md"]);
		expect(server.requests.flatMap((request) => (request.body as {inputs: string[]}).inputs)).toEqual(["real text"]);
	});

	it.each([
		["a wrong dimension", () => [new Array(512).fill(0).map((_unused, index) => (index === 0 ? 1 : 0))], /VECTOR_DIMENSION_MISMATCH: doc\.md#0/],
		["a NaN component", () => [[null, ...bagOfWordsVector("text", 1023)]], /VECTOR_NOT_FINITE: doc\.md#0/],
		["a zero vector", () => [new Array(1024).fill(0)], /ZERO_VECTOR: doc\.md#0/],
		["a vector off unit length", () => [bagOfWordsVector("text", 1024).map((value) => value * 1.001)], /VECTOR_NOT_UNIT: doc\.md#0/],
		["a wrong count", () => [bagOfWordsVector("one", 1024), bagOfWordsVector("two", 1024)], /VECTOR_COUNT_MISMATCH/],
	])("refuses %s by name", async (_label, reply, refusal) => {
		const {client} = await serve({embed: reply});
		await expect(client.embedPassages(named(1))).rejects.toThrow(refusal);
	});

	it("refuses NaN when the vector is checked directly", () => {
		expect(() => validateVector("doc.md#3", [Number.NaN, 1], 2)).toThrow(/VECTOR_NOT_FINITE: doc\.md#3: component 0/);
	});
});

describe("retries", () => {
	it("retries 429 and 503 up to the bound, then succeeds", async () => {
		const {client, sleeps} = await serve({statuses: [429, 503]});
		const result = await client.embedPassages(named(1));
		expect(result.embedded).toHaveLength(1);
		expect(sleeps).toEqual([1000, 2000]);
	});

	it("stops at the bound and names the last failure", async () => {
		const {server, client} = await serve({statuses: [503, 503, 503, 503]});
		await expect(client.embedPassages(named(1))).rejects.toThrow(/TEI_HTTP_ERROR: POST \/embed failed 3 times; last: HTTP 503/);
		expect(server.requests).toHaveLength(3);
	});

});

describe("runtime identity", () => {
	const good = infoFor(adapter) as unknown as TeiInfo;

	it("accepts the runtime the adapter pins", () => {
		expect(() => assertServesAdapter(good, adapter)).not.toThrow();
	});

	it.each([
		["another model revision", {model_sha: "0000"}, /model_sha/],
		["another runtime version", {version: "1.8.0"}, /version/],
		["a smaller input limit than the context", {max_input_length: 16384}, /max_input_length/],
		["another batch-token ceiling", {max_batch_tokens: 16384}, /max_batch_tokens/],
		["mean pooling", {model_type: {embedding: {pooling: "mean"}}}, /pooling/],
	])("refuses %s", (_label, change, field) => {
		expect(() => assertServesAdapter({...good, ...change}, adapter)).toThrow(field);
		expect(() => assertServesAdapter({...good, ...change}, adapter)).toThrow(/RUNTIME_MISMATCH/);
	});
});
