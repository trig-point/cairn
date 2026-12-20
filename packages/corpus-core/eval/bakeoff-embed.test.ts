import {readFile, rm} from "node:fs/promises";
import {join} from "node:path";
import {afterEach, describe, expect, it} from "vitest";

import {SEARCH_CHUNKER_VERSION} from "../src/search-chunks.ts";

import {adapterDigest, type EmbeddingAdapter} from "./bakeoff-adapters.ts";
import {runEmbedJob, type EmbedJobOptions} from "./bakeoff-embed.ts";
import {embedFixture as fixture, TEST_ADAPTER, type Cleanup} from "./bakeoff-test-support.ts";
import {loadAdapterManifest, loadVectorSet, sha256Hex, shardFile, SET_FILE, type AdapterManifest} from "./bakeoff-vectors.ts";
import {infoFor, type FakeTeiOptions, type RecordedRequest} from "./fake-tei.ts";
import {TeiClient} from "./tei-client.ts";

const cleanups: Cleanup[] = [];

afterEach(async () => {
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

function embedFixture(serverOptions: Partial<FakeTeiOptions> = {}, overrides: Partial<EmbedJobOptions> = {}) {
	return fixture(cleanups, serverOptions, overrides);
}

/** The batch size of every `/embed` request, in order. */
function embedSizes(requests: readonly RecordedRequest[]): number[] {
	return requests.filter((request) => request.path === "/embed").map((request) => (request.body as {inputs: string[]}).inputs.length);
}

function clientFor(baseUrl: string, adapter: EmbeddingAdapter): TeiClient {
	return new TeiClient({baseUrl, adapter, maxAttempts: 2, sleep: () => Promise.resolve()});
}

describe("the embed job", () => {
	it("writes every set with a manifest that pins the adapter, corpus, chunker and files", async () => {
		const {outDir, options} = await embedFixture();
		const manifest = await runEmbedJob(options);
		expect(manifest.adapter.digest).toBe(adapterDigest(TEST_ADAPTER));
		expect(manifest.corpus).toEqual({manifestDigest: options.expectedManifestDigest, documentCount: 4});
		expect(manifest.chunkerVersion).toBe(SEARCH_CHUNKER_VERSION);
		expect(manifest.sets.map((set) => set.name)).toEqual(["chunks-64", "chunks-128", "whole", "queries"]);
		const adapterDir = join(outDir, TEST_ADAPTER.name);
		expect(await loadAdapterManifest(adapterDir)).toEqual(JSON.parse(JSON.stringify(manifest)) as AdapterManifest);
		for (const entry of manifest.sets) {
			expect(sha256Hex(new Uint8Array(await readFile(join(adapterDir, entry.file))))).toBe(entry.sha256);
			const set = await loadVectorSet(adapterDir, entry.name, manifest.adapter.digest, entry.sha256);
			expect(set.vectors.length).toBe(set.rows.length * TEST_ADAPTER.nativeDimension);
			expect(set.manifest.repeatCosine?.cosine).toBeGreaterThanOrEqual(0.999);
		}
		const chunks = await loadVectorSet(adapterDir, "chunks-64", manifest.adapter.digest);
		expect(chunks.manifest.targetTokens).toBe(64);
		expect(chunks.rows.every((row) => row.tokens <= 64)).toBe(true);
	});

	it("refuses a corpus whose manifest digest differs from the pin before it calls the runtime", async () => {
		const {server, options} = await embedFixture({}, {expectedManifestDigest: "sha256:0000"});
		await expect(runEmbedJob(options)).rejects.toThrow(/CORPUS_PIN_MISMATCH/);
		expect(server.requests).toEqual([]);
	});

	it("refuses a runtime that serves another model before it embeds anything", async () => {
		const {server, options} = await embedFixture({info: {...infoFor(TEST_ADAPTER), model_sha: "different"}});
		await expect(runEmbedJob(options)).rejects.toThrow(/RUNTIME_MISMATCH/);
		expect(server.requests.map((request) => request.path)).toEqual(["/info"]);
	});

	it("resumes: a finished set is kept, and only a missing shard is embedded again", async () => {
		const {outDir, server, options} = await embedFixture();
		await runEmbedJob(options);
		const embedsAfterFirst = server.requests.filter((request) => request.path === "/embed").length;
		await runEmbedJob(options);
		expect(server.requests.filter((request) => request.path === "/embed").length).toBe(embedsAfterFirst);

		const setDir = join(outDir, TEST_ADAPTER.name, "whole");
		await rm(join(setDir, SET_FILE));
		await rm(join(setDir, shardFile(0)));
		await runEmbedJob(options);
		const again = server.requests.filter((request) => request.path === "/embed").slice(embedsAfterFirst);
		// One batch of three documents for the lost shard, then the single repeat-cosine probe.
		expect(again.map((request) => (request.body as {inputs: string[]}).inputs.length)).toEqual([3, 1]);
	});

	it("resumes an interrupted run of the same plan, embedding only what is missing", async () => {
		const {outDir, server, options} = await embedFixture();
		await runEmbedJob(options);
		const embedsAfterFirst = server.requests.filter((request) => request.path === "/embed").length;
		// Interrupted after the shard was written and before set.json.
		await rm(join(outDir, TEST_ADAPTER.name, "whole", SET_FILE));
		await runEmbedJob(options);
		const again = server.requests.filter((request) => request.path === "/embed").slice(embedsAfterFirst);
		expect(again.map((request) => (request.body as {inputs: string[]}).inputs.length)).toEqual([1]);
	});

	it("re-embeds every shard when set.json names another plan", async () => {
		const {outDir, server, options} = await embedFixture();
		await runEmbedJob(options);
		const firstRun = embedSizes(server.requests);
		const changed = {...TEST_ADAPTER, passageTemplate: `passage: ${TEST_ADAPTER.passageTemplate}`, queryTemplate: `query: ${TEST_ADAPTER.queryTemplate}`};
		await runEmbedJob({...options, adapter: changed, runtime: clientFor(server.url, changed)});
		expect(embedSizes(server.requests).slice(firstRun.length)).toEqual(firstRun);
		const whole = await readFile(join(outDir, TEST_ADAPTER.name, "whole", SET_FILE), "utf8");
		expect((JSON.parse(whole) as {run: {shardsResumed: number}}).run.shardsResumed).toBe(0);
	});

});
