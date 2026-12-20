import fc from "fast-check";
import {describe, expect, it} from "vitest";

import type {RetrieverName} from "./engines.ts";
import {buildPool, drawOverlap, type OverlapStratum, type PoolSource} from "./pool.ts";
import type {RunReport} from "./report.ts";

interface QueryRankings {
	readonly id: string;
	readonly split?: "dev" | "test";
	readonly ranking: readonly string[];
}

function report(retriever: RetrieverName, queries: readonly QueryRankings[], pins: {corpus?: string; queries?: string} = {}): RunReport {
	return {
		createdAt: "2026-10-05T12:00:00.000Z",
		engine: {name: retriever === "keyword" ? "today-keyword" : "today", retrievers: [retriever]},
		pins: {corpus: {manifestDigest: pins.corpus ?? "sha256:corpus"}, queries: {digest: pins.queries ?? "sha256:queries"}},
		queries: queries.map((query) => ({id: query.id, query: `text of ${query.id}`, split: query.split ?? "dev", tags: [], rankings: {[retriever]: query.ranking}})),
	} as unknown as RunReport;
}

function sources(fused: readonly QueryRankings[], keyword: readonly QueryRankings[]): PoolSource[] {
	return [
		{name: "today-fused", retriever: "fused", report: report("fused", fused), reportPath: "today.json"},
		{name: "bm25", retriever: "keyword", report: report("keyword", keyword), reportPath: "keyword.json"},
	];
}

const docs = (count: number, prefix = "d") => Array.from({length: count}, (_, index) => `${prefix}${index + 1}.md`);

describe("the pool builder", () => {
	it("keeps one pair per document, with each source's rank, and both sources' documents", () => {
		const pool = buildPool(sources([{id: "q1", ranking: ["a.md", "b.md"]}], [{id: "q1", ranking: ["b.md", "c.md"]}]));
		expect(pool.pairs.map((pair) => [pair.doc, pair.ranks, pair.poolRank])).toStrictEqual([
			["a.md", {"today-fused": 1}, 1],
			["b.md", {"today-fused": 2, bm25: 1}, 1],
			["c.md", {bm25: 2}, 2],
		]);
		expect(pool.depth).toBe(20);
		expect(pool.sources.map((source) => source.name)).toStrictEqual(["today-fused", "bm25"]);
	});

	it("takes only the top 20 of each source", () => {
		const pool = buildPool(sources([{id: "q1", ranking: docs(30, "f")}], [{id: "q1", ranking: docs(30, "k")}]));
		expect(pool.pairs).toHaveLength(40);
		expect(pool.pairs.some((pair) => pair.doc === "f21.md" || pair.doc === "k21.md")).toBe(false);
	});

	it("is the exact union of the two top-20 lists for every query", () => {
		const universe = docs(45);
		const ranking = fc.uniqueArray(fc.constantFrom(...universe), {maxLength: 45});
		fc.assert(
			fc.property(fc.array(fc.tuple(ranking, ranking), {minLength: 1, maxLength: 4}), (perQuery) => {
				const fused = perQuery.map(([list], index) => ({id: `q${index}`, ranking: list}));
				const keyword = perQuery.map(([, list], index) => ({id: `q${index}`, ranking: list}));
				const pool = buildPool(sources(fused, keyword));
				perQuery.forEach(([fusedList, keywordList], index) => {
					const expected = new Set([...fusedList.slice(0, 20), ...keywordList.slice(0, 20)]);
					const pooled = pool.pairs.filter((pair) => pair.queryId === `q${index}`);
					expect(pooled).toHaveLength(expected.size);
					expect(new Set(pooled.map((pair) => pair.doc))).toStrictEqual(expected);
					for (const pair of pooled) {
						const fusedRank = fusedList.indexOf(pair.doc) + 1;
						const keywordRank = keywordList.indexOf(pair.doc) + 1;
						expect(pair.ranks["today-fused"]).toBe(fusedRank >= 1 && fusedRank <= 20 ? fusedRank : undefined);
						expect(pair.ranks.bm25).toBe(keywordRank >= 1 && keywordRank <= 20 ? keywordRank : undefined);
						expect(pair.poolRank).toBe(Math.min(...Object.values(pair.ranks)));
					}
				});
			}),
		);
	});

});

describe("the overlap draw", () => {
	const strata: OverlapStratum[] = [
		{name: "top", minRank: 1, maxRank: 2, size: 2},
		{name: "tail", minRank: 3, maxRank: 20, size: 3},
	];
	const pool = buildPool(
		sources(
			[1, 2, 3, 4].map((index) => ({id: `q${index}`, ranking: docs(10, `f${index}-`)})),
			[1, 2, 3, 4].map((index) => ({id: `q${index}`, ranking: docs(10, `k${index}-`)})),
		),
	);

	it("fills each rank stratum to its size, reproducibly from the seed", () => {
		const drawn = drawOverlap(pool, "seed-a", strata);
		expect(drawn.pairs).toHaveLength(5);
		expect(drawn.pairs.filter((pair) => pair.poolRank <= 2)).toHaveLength(2);
		expect(drawn.pairs.filter((pair) => pair.poolRank >= 3)).toHaveLength(3);
		expect(drawOverlap(pool, "seed-a", strata).pairs).toStrictEqual(drawn.pairs);
		expect(drawn.overlap).toStrictEqual({seed: "seed-a", strata});
		const others = ["seed-b", "seed-c", "seed-d"].map((seed) => JSON.stringify(drawOverlap(pool, seed, strata).pairs));
		expect(others.some((other) => other !== JSON.stringify(drawn.pairs))).toBe(true);
	});

});
