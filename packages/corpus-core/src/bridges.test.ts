import {describe, expect, it} from "vitest";
import type {ParsedDoc} from "@cairn/core";
import {bridgesForDoc, getChunkedIndex, suggestBridges} from "./bridges.ts";
import type {Corpus} from "./corpus.ts";

const ROOT = "/AIDB";

/** Unit vector: primary `dim` at `cos`, remainder in a spill dim so dot with
 *  v(dim,1) is exactly `cos` and other dims are orthogonal. */
function v(dim: number, cos = 1, spill = 7): Float32Array {
	const a = new Float32Array(8);
	a[dim] = cos;
	a[spill] = Math.sqrt(Math.max(0, 1 - cos * cos));
	return a;
}

function doc(path: string, jiraKeys: string[] = []): ParsedDoc {
	const basename = path.slice(path.lastIndexOf("/") + 1);
	return {path, basename, h1: null, suffix: "notes", jiraKeys, mtimeMs: 0};
}

interface Row {
	path: string;
	/** chunk vectors for this doc. */
	chunks: Float32Array[];
	/** chunk texts (default placeholder). */
	texts?: string[];
	body?: string;
	jiraKeys?: string[];
}

function fixture(rows: Row[]): {corpus: Corpus; index: {vecs: Float32Array[][]; texts: string[][]}} {
	const docs = rows.map((r) => doc(r.path, r.jiraKeys));
	const bodies = new Map<string, string>();
	rows.forEach((r) => bodies.set(`${ROOT}/${r.path}`, r.body ?? "body"));
	const corpus: Corpus = {root: ROOT, docs, bodies, topics: [], coverageFailures: []};
	const index = {
		vecs: rows.map((r) => r.chunks),
		texts: rows.map((r) => r.texts ?? r.chunks.map((_, j) => `${r.path}#${j}`)),
	};
	return {corpus, index};
}

describe("suggestBridges: funnel", () => {
	it("surfaces a cross-domain pair above the floor with both excerpts", () => {
		const {corpus, index} = fixture([
			{path: "_global/a/arch.md", chunks: [v(0, 1)], texts: ["chose FSD here"]},
			{path: "_global/b/rfc.md", chunks: [v(0, 0.88)], texts: ["also chose FSD"]},
		]);
		const out = suggestBridges(corpus, index);
		expect(out).toHaveLength(1);
		expect(out[0]).toMatchObject({
			pathA: "_global/a/arch.md",
			pathB: "_global/b/rfc.md",
			domainA: "_global/a",
			domainB: "_global/b",
			tier: "strong",
		});
		expect(out[0].similarity).toBeCloseTo(0.88, 2);
		expect(out[0].excerptA).toBe("chose FSD here");
		expect(out[0].excerptB).toBe("also chose FSD");
	});

	it("excludes same-domain pairs (the measured-noise boundary)", () => {
		const {corpus, index} = fixture([
			{path: "_global/a/one.md", chunks: [v(0, 1)]},
			{path: "_global/a/two.md", chunks: [v(0, 0.9)]}, // same domain
		]);
		expect(suggestBridges(corpus, index)).toEqual([]);
	});

	it("excludes an already-wikilinked pair", () => {
		const {corpus, index} = fixture([
			{path: "_global/a/src.md", chunks: [v(0, 1)], body: "see [[target]]"},
			{path: "_global/b/target.md", chunks: [v(0, 0.9)]},
		]);
		expect(suggestBridges(corpus, index)).toEqual([]);
	});

	it("excludes a pair sharing a Jira key", () => {
		const {corpus, index} = fixture([
			{path: "_global/a/x.md", chunks: [v(0, 1)], jiraKeys: ["ACME-1"]},
			{path: "_global/b/y.md", chunks: [v(0, 0.9)], jiraKeys: ["ACME-1"]},
		]);
		expect(suggestBridges(corpus, index)).toEqual([]);
	});

	it("excludes a shared-filename-stem pair (versioned copy across domains)", () => {
		const {corpus, index} = fixture([
			{path: "_global/a/billing-backend.md", chunks: [v(0, 1)]},
			{path: "_global/b/billing-backend-followups.md", chunks: [v(0, 0.9)]},
		]);
		expect(suggestBridges(corpus, index)).toEqual([]);
	});

	it("excludes low-information genres (handoffs + status/inventory/export dumps)", () => {
		const cases = [
			"_global/b/handoffs/2026-01-01-x-handoff.md",
			"_global/b/aidb-status.md",
			"_global/b/exported-helpers-inventory.md",
			"_global/b/status-export.md",
		];
		for (const noisy of cases) {
			const {corpus, index} = fixture([
				{path: "_global/a/real.md", chunks: [v(0, 1)]},
				{path: noisy, chunks: [v(0, 0.9)]},
			]);
			expect(suggestBridges(corpus, index), noisy).toEqual([]);
		}
	});

	it("drops a boilerplate chunk pair (≥ cap) and scores on the real shared chunk", () => {
		const {corpus, index} = fixture([
			{path: "_global/a/x.md", chunks: [v(0, 1), v(1, 1)], texts: ["BOILERPLATE header", "real idea A"]},
			// chunk0 ~ boilerplate (cos 0.99 ≥ cap → excluded); chunk1 ~ real (cos 0.84)
			{path: "_global/b/y.md", chunks: [v(0, 0.99), v(1, 0.84)], texts: ["BOILERPLATE header", "real idea B"]},
		]);
		const out = suggestBridges(corpus, index);
		expect(out).toHaveLength(1);
		expect(out[0].similarity).toBeCloseTo(0.84, 2); // not the 0.99 boilerplate
		expect(out[0].tier).toBe("likely"); // 0.84 < 0.85
		expect(out[0].excerptA).toBe("real idea A");
		expect(out[0].excerptB).toBe("real idea B");
	});

	it("drops a pair whose only shared chunk is below the floor", () => {
		const {corpus, index} = fixture([
			{path: "_global/a/x.md", chunks: [v(0, 1)]},
			{path: "_global/b/y.md", chunks: [v(0, 0.7)]}, // 0.70 < SIM_FLOOR 0.80
		]);
		expect(suggestBridges(corpus, index)).toEqual([]);
	});

});

describe("getChunkedIndex: kill-switch (PR #153 regression guard)", () => {
	// The bug: getChunkedIndex lacked the denseEnabled() guard, so a WARM chunk
	// cache let bridges keep serving under CAIRN_DISABLE_DENSE=1: phantom
	// suggestions under an active kill-switch, all the way out to the produced
	// artifact (which read bridge=138 instead of 0). This is the line that turns
	// red if the guard regresses. denseEnabled() short-circuits before any cache
	// touch, so this needs no embedder.
	it("returns null when CAIRN_DISABLE_DENSE=1, regardless of cache warmth", async () => {
		const prev = process.env.CAIRN_DISABLE_DENSE;
		process.env.CAIRN_DISABLE_DENSE = "1";
		try {
			const corpus: Corpus = {
				root: ROOT,
				docs: [doc("_global/a/x.md")],
				bodies: new Map([[`${ROOT}/_global/a/x.md`, "body"]]),
				topics: [],
				coverageFailures: [],
			};
			expect(await getChunkedIndex(corpus)).toBeNull();
		} finally {
			if (prev === undefined) delete process.env.CAIRN_DISABLE_DENSE;
			else process.env.CAIRN_DISABLE_DENSE = prev;
		}
	});
});

describe("bridgesForDoc: per-doc", () => {
	it("returns the anchor's cross-domain bridges, sorted by similarity", () => {
		const {corpus, index} = fixture([
			{path: "_global/a/anchor.md", chunks: [v(0, 1)]},
			{path: "_global/b/hi.md", chunks: [v(0, 0.9)]},
			{path: "_global/c/lo.md", chunks: [v(0, 0.82)]},
		]);
		const hits = bridgesForDoc(corpus, index, "_global/a/anchor.md");
		expect(hits?.map((h) => h.path)).toEqual(["_global/b/hi.md", "_global/c/lo.md"]);
		expect(hits?.[0].similarity).toBeGreaterThan(hits?.[1].similarity as number);
	});

});
