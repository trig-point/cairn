import {mkdtemp, rm, writeFile} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {describe, expect, it} from "vitest";

import {assertAdditive, assertSpendWithinCap, collectUnjudged, projectMuseSpend, UNJUDGED_DEPTH, type UnjudgedInputs} from "./bakeoff-unjudged.ts";
import type {EvalQuery, LabelRow} from "./inputs.ts";
import {loadPool} from "./pool.ts";

const QUERIES: readonly EvalQuery[] = [
	{id: "q-1", query: "vector cache", split: "dev", tags: []},
	{id: "q-2", query: "fsync policy", split: "test", tags: []},
];

const ranking = (prefix: string, count: number): string[] => Array.from({length: count}, (_unused, index) => `${prefix}-${String(index + 1).padStart(2, "0")}.md`);

function inputs(labels: readonly LabelRow[], overrides: Partial<UnjudgedInputs> = {}): UnjudgedInputs {
	return {
		queries: QUERIES,
		sources: [
			{name: "bakeoff-a-whole-d512", rankings: new Map([["q-1", ranking("doc", 12)], ["q-2", ranking("other", 3)]])},
			{name: "bakeoff-b-whole-d512", rankings: new Map([["q-1", ["doc-11.md", "doc-01.md"]], ["q-2", []]])},
		],
		labels,
		corpusManifestDigest: "sha256:corpus",
		queriesDigest: "sha256:queries",
		reportFor: (name) => `${name}/manifest.json`,
		createdAt: "2026-10-06T00:00:00.000Z",
		...overrides,
	};
}

describe("unjudged top 10", () => {
	it("pools every configuration's top 10 that has no label, and nothing deeper", () => {
		const pool = collectUnjudged(inputs([{queryId: "q-1", doc: "doc-02.md", grade: 1}]));
		const q1 = pool?.pairs.filter((pair) => pair.queryId === "q-1").map((pair) => pair.doc);
		expect(q1).toEqual(["doc-01.md", "doc-11.md", "doc-03.md", "doc-04.md", "doc-05.md", "doc-06.md", "doc-07.md", "doc-08.md", "doc-09.md", "doc-10.md"]);
		expect(q1).not.toContain("doc-12.md");
		expect(pool?.depth).toBe(UNJUDGED_DEPTH);
		expect(pool?.pairs.find((pair) => pair.doc === "doc-11.md")?.ranks).toEqual({"bakeoff-b-whole-d512": 1});
		expect(pool?.pairs.find((pair) => pair.doc === "doc-01.md")?.ranks).toEqual({"bakeoff-a-whole-d512": 1, "bakeoff-b-whole-d512": 2});
	});

	it("never pools a pair that already has a label", () => {
		const labels: LabelRow[] = ranking("doc", 10).map((doc) => ({queryId: "q-1", doc, grade: 0}));
		const pool = collectUnjudged(inputs([...labels, {queryId: "q-1", doc: "doc-11.md", grade: 2}]));
		expect(pool?.pairs.map((pair) => [pair.queryId, pair.doc])).toEqual([
			["q-2", "other-01.md"],
			["q-2", "other-02.md"],
			["q-2", "other-03.md"],
		]);
	});

	it("writes a pool the 1.4 judging runner loads", async () => {
		const pool = collectUnjudged(inputs([]));
		const directory = await mkdtemp(join(tmpdir(), "cairn-unjudged-"));
		try {
			await writeFile(join(directory, "pool.json"), JSON.stringify(pool));
			const loaded = await loadPool(join(directory, "pool.json"));
			expect(loaded.pairs).toHaveLength(pool?.pairs.length ?? -1);
			expect(loaded.sources.map((source) => source.retriever)).toEqual(["semantic", "semantic"]);
		} finally {
			await rm(directory, {recursive: true, force: true});
		}
	});
});

describe("additive labels", () => {
	it("accept new pairs and refuse a regrade of an existing one", () => {
		const existing: LabelRow[] = [{queryId: "q-1", doc: "a.md", grade: 0}];
		expect(() => assertAdditive(existing, [{queryId: "q-1", doc: "b.md", grade: 2}])).not.toThrow();
		expect(() => assertAdditive(existing, [{queryId: "q-1", doc: "a.md", grade: 2}])).toThrow(/LABEL_REGRADED: 1 new labels repeat an existing pair, first q-1 a\.md/);
		expect(() => assertAdditive(existing, [{queryId: "q-1", doc: "a.md", grade: 0}])).toThrow(/LABEL_REGRADED/);
	});
});

describe("Muse spend", () => {
	it("projects the tie-break rate times the per-pair cost", () => {
		const projection = projectMuseSpend(1000);
		expect(projection.expectedTiebreaks).toBeCloseTo(136, 6);
		expect(projection.projectedUsd).toBeCloseTo(2.1896, 6);
		expect(projection.withinCap).toBe(true);
		expect(() => assertSpendWithinCap(projection)).not.toThrow();
	});

	it("stops judging over the cap", () => {
		const projection = projectMuseSpend(5000);
		expect(projection.projectedUsd).toBeCloseTo(10.948, 6);
		expect(() => assertSpendWithinCap(projection)).toThrow(/SPEND_OVER_CAP: 5000 new pairs project 680 tie-breaks at \$10\.95, over the \$10 cap/);
	});

});
