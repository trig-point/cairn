import {describe, expect, it} from "vitest";

import type {PairedComparison} from "./compare-paired.ts";
import {registerCostOrder, runWalk, type GateOutcome, type WalkCandidate} from "./selection-walk.ts";

function candidate(name: string, modelParameters: number, dimension: number, storedBytes: number, listingIndex = 0): WalkCandidate {
	return {name, adapter: name.split("-")[0], modelParameters, listingIndex, dimension, storedBytes};
}

// Listed out of cost order on purpose; the registered order is written out by hand below.
const CANDIDATES = [
	candidate("big-d512", 4_000, 512, 100),
	candidate("small-d1024", 600, 1024, 50),
	candidate("small-d512-chunks", 600, 512, 90),
	candidate("small-d512-whole", 600, 512, 10),
	candidate("twin-d512-whole", 600, 512, 10, 1),
];
const EXPECTED_ORDER = ["small-d512-whole", "twin-d512-whole", "small-d512-chunks", "small-d1024", "big-d512"];

const passed = (name: string): GateOutcome => ({name, checks: [{gate: "build", passed: true, detail: "under 1,800 s"}]});
const failed = (name: string): GateOutcome => ({name, checks: [{gate: "build", passed: false, detail: "2,148 s"}]});

function comparison(ndcgLower: number, recallUpper = 0.1): PairedComparison {
	return {
		baseline: {source: "a", engine: "a", retriever: "semantic"},
		challenger: {source: "b", engine: "b", retriever: "semantic"},
		pins: {corpus: "c", queries: "q", labels: "l"},
		queries: 185,
		noRelevantExcluded: 0,
		resamples: 10_000,
		seed: 1,
		percentile: {method: "sorted-resample-means", confidence: 0.95, lowerIndex: 250, upperIndex: 9_749},
		ndcg10: {baselineMean: 0.5, challengerMean: 0.6, meanGain: 0.1, interval: [ndcgLower, 0.2]},
		cappedRecall10: {baselineMean: 0.5, challengerMean: 0.5, meanGain: 0, interval: [-0.1, recallUpper]},
	};
}

describe("registerCostOrder", () => {
	it("sorts by model size, then dimension, then stored bytes, then D3's listing", () => {
		const order = registerCostOrder("gpu-node", CANDIDATES, "2026-10-08T07:00:00.000Z");
		expect(order.candidates.map((entry) => entry.name)).toEqual(EXPECTED_ORDER);
		expect(order.digest).toMatch(/^sha256:[0-9a-f]{64}$/);
	});
});

describe("runWalk", () => {
	const order = registerCostOrder("gpu-node", CANDIDATES, "2026-10-08T07:00:00.000Z");

	it("challenges the incumbent in registered cost order and logs every comparison", () => {
		const calls: string[] = [];
		const winners = new Set(["small-d512-chunks", "big-d512"]);
		const log = runWalk({
			tier: "gpu-node",
			order,
			gates: CANDIDATES.map((entry) => passed(entry.name)),
			compare: (incumbent, challenger) => {
				calls.push(`${incumbent} > ${challenger}`);
				return comparison(winners.has(challenger) ? 0.01 : -0.01);
			},
		});
		expect(calls).toEqual([
			"small-d512-whole > twin-d512-whole",
			"small-d512-whole > small-d512-chunks",
			"small-d512-chunks > small-d1024",
			"small-d512-chunks > big-d512",
		]);
		expect(log.steps.map((step) => step.replaced)).toEqual([false, true, false, true]);
		expect(log.comparisons).toBe(4);
		expect(log.replacements).toBe(2);
		expect(log.firstIncumbent).toBe("small-d512-whole");
		expect(log.choice).toBe("big-d512");
		expect(log.familyWiseControl).toBe("none");
		expect(log.steps[1].ndcg10.interval).toEqual([0.01, 0.2]);
	});

	it("keeps the incumbent when a challenger's capped recall@10 interval lies wholly below zero", () => {
		const log = runWalk({tier: "gpu-node", order, gates: CANDIDATES.map((entry) => (entry.name === "small-d512-whole" || entry.name === "big-d512" ? passed(entry.name) : failed(entry.name))), compare: () => comparison(0.05, -0.01)});
		expect(log.steps).toHaveLength(1);
		expect(log.choice).toBe("small-d512-whole");
	});

	it("skips configurations that failed a gate, and starts from the cheapest eligible one", () => {
		const log = runWalk({tier: "gpu-node", order, gates: CANDIDATES.map((entry) => (entry.name === "small-d512-whole" ? failed(entry.name) : passed(entry.name))), compare: () => comparison(-0.01)});
		expect(log.firstIncumbent).toBe("twin-d512-whole");
		expect(log.eligibleInOrder).toEqual(EXPECTED_ORDER.slice(1));
		expect(log.gates.find((gate) => gate.name === "small-d512-whole")?.eligible).toBe(false);
	});

});
