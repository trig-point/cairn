import {mkdtemp, rm} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join} from "node:path";
import type {ParsedDoc} from "@cairn/core";
import {afterEach, beforeEach, describe, expect, it, vi} from "vitest";
import {bridgesForDoc, getChunkedIndex} from "./bridges.ts";
import type {Corpus} from "./corpus.ts";
import {closeVecStore, getCachedVectors, hashChunk, putVectors, vecCacheCount} from "./vec-store.ts";

const {embedPassages} = vi.hoisted(() => ({
	embedPassages: vi.fn<(texts: string[]) => Promise<Float32Array[] | null>>(),
}));

vi.mock("./embed.ts", () => ({
	denseEnabled: () => process.env.CAIRN_DISABLE_DENSE !== "1",
	embedPassages,
}));
vi.mock("./vec-store.ts", {spy: true});

const ROOT = "/bridge-cache-test";
let cacheDirectory: string;

function corpusFor(texts: string[]): Corpus {
	const docs = texts.map((_, documentIndex): ParsedDoc => {
		const basename = `document-${documentIndex}.md`;
		return {path: `_global/domain-${documentIndex}/${basename}`, basename, h1: null, suffix: "notes", jiraKeys: [], mtimeMs: 0};
	});
	return {
		root: ROOT,
		docs,
		bodies: new Map(docs.map((document, documentIndex) => [`${ROOT}/${document.path}`, texts[documentIndex]])),
		topics: [],
		coverageFailures: [],
	};
}

function vectorFor(text: string): Float32Array {
	return new Float32Array([Number(text.slice("passage ".length)), 1]);
}

beforeEach(async () => {
	cacheDirectory = await mkdtemp(join(tmpdir(), "cairn-bridge-cache-"));
	closeVecStore();
	vi.stubEnv("CAIRN_VEC_DB", join(cacheDirectory, "vectors.sqlite"));
	vi.stubEnv("CAIRN_DISABLE_DENSE", "0");
	vi.clearAllMocks();
	embedPassages.mockReset();
	embedPassages.mockImplementation((texts) => Promise.resolve(texts.map(vectorFor)));
});

afterEach(async () => {
	closeVecStore();
	vi.unstubAllEnvs();
	await rm(cacheDirectory, {recursive: true, force: true});
});

describe("bridge embedding cache", () => {
	it("saves two completed batches before a failure and resumes only missing texts in order", async () => {
		const texts = Array.from({length: 769}, (_, passageIndex) => `passage ${passageIndex}`);
		const corpusTexts = [...texts, texts[0], texts[256]];
		const existing = {hash: hashChunk(texts[10]), vec: vectorFor(texts[10])};
		putVectors([existing]);
		vi.mocked(putVectors).mockClear();
		const missing = texts.filter((text) => text !== texts[10]);
		embedPassages.mockImplementation((batch) => {
			const callNumber = embedPassages.mock.calls.length;
			expect(vecCacheCount()).toBe(1 + (callNumber - 1) * 256);
			return Promise.resolve(callNumber === 3 ? null : batch.map(vectorFor));
		});

		expect(await getChunkedIndex(corpusFor(corpusTexts))).toBeNull();
		expect(embedPassages.mock.calls.map(([batch]) => batch)).toEqual([
			missing.slice(0, 256), missing.slice(256, 512), missing.slice(512),
		]);
		expect(vi.mocked(putVectors).mock.calls.map(([entries]) => entries.length)).toEqual([256, 256]);
		closeVecStore();
		const saved = getCachedVectors(texts.map(hashChunk));
		expect(vecCacheCount()).toBe(513);
		expect([...saved.keys()].sort()).toEqual([existing.hash, ...missing.slice(0, 512).map(hashChunk)].sort());
		for (const text of missing.slice(0, 512)) expect(saved.get(hashChunk(text))).toEqual(vectorFor(text));

		embedPassages.mockReset();
		embedPassages.mockImplementation((batch) => Promise.resolve(batch.map(vectorFor)));
		const resumed = await getChunkedIndex(corpusFor(corpusTexts));
		expect(embedPassages.mock.calls.map(([batch]) => batch)).toEqual([missing.slice(512)]);
		expect(vecCacheCount()).toBe(769);
		expect(resumed).toEqual({vecs: corpusTexts.map((text) => [vectorFor(text)]), texts: corpusTexts.map((text) => [text])});
	});

	it("saves 256 missing chunks once and 257 missing chunks as 256 then 1", async () => {
		for (const count of [256, 257]) {
			closeVecStore();
			vi.stubEnv("CAIRN_VEC_DB", join(cacheDirectory, `boundary-${count}.sqlite`));
			vi.clearAllMocks();
			const texts = Array.from({length: count}, (_, passageIndex) => `passage ${passageIndex}`);
			const index = await getChunkedIndex(corpusFor(texts));
			const batchSizes = count === 256 ? [256] : [256, 1];
			expect(embedPassages.mock.calls.map(([batch]) => batch.length)).toEqual(batchSizes);
			expect(vi.mocked(putVectors).mock.calls.map(([entries]) => entries.length)).toEqual(batchSizes);
			closeVecStore();
			expect(vecCacheCount()).toBe(count);
			expect(index).toEqual({vecs: texts.map((text) => [vectorFor(text)]), texts: texts.map((text) => [text])});
		}
	});

	it("returns an empty index without embedding or saving vectors", async () => {
		expect(await getChunkedIndex(corpusFor([]))).toEqual({vecs: [], texts: []});
		expect(embedPassages).not.toHaveBeenCalled();
		expect(putVectors).not.toHaveBeenCalled();
	});

	it("returns literal warm-cache bridge bytes with zero embeds and keeps a disabled cache untouched", async () => {
		const texts = ["An immutable storage snapshot keeps response bytes stable.", "Retrieval uses one snapshot for its content and metadata."];
		putVectors([
			{hash: hashChunk(texts[0]), vec: new Float32Array([1, 0])},
			{hash: hashChunk(texts[1]), vec: new Float32Array([0.875, Math.sqrt(1 - 0.875 ** 2)])},
		]);
		vi.clearAllMocks();
		const corpus = corpusFor(texts);
		const index = await getChunkedIndex(corpus);
		expect(index).not.toBeNull();
		if (index === null) throw new Error("Warm bridge index unavailable");
		expect(JSON.stringify(bridgesForDoc(corpus, index, corpus.docs[0].path))).toBe(
			'[{"path":"_global/domain-1/document-1.md","domain":"_global/domain-1","similarity":0.875,"tier":"strong","excerptA":"An immutable storage snapshot keeps response bytes stable.","excerptB":"Retrieval uses one snapshot for its content and metadata.","provenanceA":{"review":{"state":"unknown","basis":"no provenance stamp"},"agentWritten":{"value":"unknown","basis":"no provenance stamp"},"author":{"value":null,"reason":"no author field"},"source":{"value":null,"reason":"no provenance stamp"}},"provenanceB":{"review":{"state":"unknown","basis":"no provenance stamp"},"agentWritten":{"value":"unknown","basis":"no provenance stamp"},"author":{"value":null,"reason":"no author field"},"source":{"value":null,"reason":"no provenance stamp"}}}]',
		);
		expect(embedPassages).not.toHaveBeenCalled();
		expect(putVectors).not.toHaveBeenCalled();

		vi.clearAllMocks();
		vi.stubEnv("CAIRN_DISABLE_DENSE", "1");
		expect(await getChunkedIndex(corpusFor(texts))).toBeNull();
		expect(getCachedVectors).not.toHaveBeenCalled();
		expect(putVectors).not.toHaveBeenCalled();
		expect(embedPassages).not.toHaveBeenCalled();
	});
});
