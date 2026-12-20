import {afterEach, beforeEach, describe, expect, it, vi} from "vitest";
import type {ParsedDoc} from "@cairn/core";
import {mkdir, mkdtemp, rm, writeFile} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {clearCorpusCache, loadCorpus} from "./corpus.ts";
import {getBm25Index} from "./search.ts";
import {getChunkedIndex} from "./bridges.ts";
import {closeVecStore} from "./vec-store.ts";

// Mock the native embedder so these tests never spin up fastembed / download a
// model. embedQuery returns a fixed unit vector; the rest is deterministic math.
vi.mock("./embed.ts", () => ({
	denseEnabled: () => true,
	embedPassages: (texts: string[]) => texts.map(() => Float32Array.from([1, 0, 0])),
	embedQuery: () => Float32Array.from([1, 0, 0]),
}));

const {denseRank, getVecIndex, rrfFuseScored} = await import("./hybrid.ts");
import type {VecIndex} from "./hybrid.ts";

function doc(path: string): ParsedDoc {
	return {path, basename: path, h1: null, suffix: "notes", jiraKeys: [], mtimeMs: 0};
}

describe("index caches", () => {
	let root: string, clock: number;
	const read = () => loadCorpus({aidbRoot: join(root, "corpus"), now: () => clock});
	const indexes = (corpus: Awaited<ReturnType<typeof read>>) => [getVecIndex(corpus), getBm25Index(corpus), getChunkedIndex(corpus)];
	beforeEach(async () => {
		root = await mkdtemp(join(tmpdir(), "cairn-index-cache-"));
		clock = 0;
		closeVecStore();
		vi.stubEnv("CAIRN_VEC_DB", join(root, "vectors.sqlite"));
		await mkdir(join(root, "corpus"));
		await writeFile(join(root, "corpus", "doc.md"), "# Cache original\n");
	});
	afterEach(async () => {
		closeVecStore();
		vi.unstubAllEnvs();
		clearCorpusCache();
		await rm(root, {recursive: true, force: true});
	});
	it("reuses all indexes until the parsed corpus changes", async () => {
		const first = indexes(await read());
		clock = 10_000;
		const same = indexes(await read());
		first.forEach((index, position) => expect(same[position]).toBe(index));
		await writeFile(join(root, "corpus", "doc.md"), "# Cache changed\n");
		clock = 20_000;
		const changed = indexes(await read());
		first.forEach((index, position) => expect(changed[position]).not.toBe(index));
		await Promise.all([...first, ...changed]);
	});
	it("rebuilds failed async indexes after storage recovers on the same parsed map", async () => {
		const corpus = await read();
		await mkdir(join(root, "vectors.sqlite"));
		await Promise.all([getVecIndex(corpus), getChunkedIndex(corpus)].map((pending) => expect(pending).rejects.toThrow()));
		await rm(join(root, "vectors.sqlite"), {recursive: true});
		const [whole, chunked] = await Promise.all([getVecIndex(corpus), getChunkedIndex(corpus)]);
		expect(whole?.chunks).toHaveLength(1);
		expect(chunked?.vecs).toHaveLength(1);
	});
});

describe("rrfFuseScored", () => {
	it("returns each path with its fused score, sorted descending", () => {
		const scored = rrfFuseScored([
			["x", "y"],
			["x", "z"],
		]);
		expect(scored[0].path).toBe("x"); // in both lists → highest fused score
		expect(scored[0].score).toBeCloseTo(1 / 61 + 1 / 61, 6);
		expect(scored.every((e, i) => i === 0 || scored[i - 1].score >= e.score)).toBe(true);
		expect(scored.map((e) => e.path).sort()).toEqual(["x", "y", "z"]);
	});
});

describe("denseRank", () => {
	const index: VecIndex = {
		docs: [doc("near.md"), doc("far.md")],
		chunks: [
			{docIdx: 0, vec: Float32Array.from([1, 0, 0]), text: "the near chunk"},
			{docIdx: 0, vec: Float32Array.from([0, 0, 1]), text: "an off-topic near chunk"},
			{docIdx: 1, vec: Float32Array.from([0, 1, 0]), text: "the far chunk"},
		],
	};

	it("ranks by max-pooled cosine and reports the best chunk", async () => {
		const hits = await denseRank(index, "anything");
		expect(hits).not.toBeNull();
		expect(hits?.[0].docIdx).toBe(0); // cos([1,0,0],query[1,0,0]) = 1 wins
		expect(hits?.[0].bestChunkText).toBe("the near chunk"); // max-pool picks the best chunk
		expect((hits as NonNullable<typeof hits>)[0].score).toBeCloseTo(1, 5);
	});
});
