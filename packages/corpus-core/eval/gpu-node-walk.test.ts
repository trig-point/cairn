
import {describe, expect, it} from "vitest";

import {gpuNodeCandidates, gpuNodeGates, type GpuNodeLatency, type MeasuredSet} from "./gpu-node-walk.ts";

function sets(entries: Record<string, [number, number]>): Map<string, MeasuredSet> {
	return new Map(Object.entries(entries).map(([name, [rows, wallSeconds]]) => [name, {name, rows, wallSeconds}]));
}

// The CAI-2377 set.json figures for the 4B; the 0.6B models get round numbers.
const MEASURED = new Map([
	["qwen3-embedding-0.6b", sets({"chunks-256": [104_282, 722], "chunks-400": [55_372, 553], "chunks-512": [44_739, 393], whole: [2_284, 140]})],
	["harrier-oss-v1-0.6b", sets({"chunks-256": [104_282, 707], "chunks-400": [55_372, 440], "chunks-512": [44_739, 374], whole: [2_284, 140]})],
	["qwen3-embedding-4b", sets({"chunks-256": [104_282, 1_614.7], "chunks-400": [55_372, 1_073], "chunks-512": [44_739, 950], whole: [2_284, 533]})],
]);

const LATENCY: GpuNodeLatency = {
	schemaVersion: 1,
	budgets: [
		{machine: "gpu-host", todayP95Ms: 1_303, source: "gpu-host baseline"},
		{machine: "mac", todayP95Ms: 1_888, source: "mac baseline"},
	],
	models: [
		{adapter: "qwen3-embedding-0.6b", idle: {gpuHostOnBoxP95Ms: 15.763, macComposedP95Ms: 69.601}, inFlight: {gpuHostOnBoxP95Ms: 270.019, macComposedP95Ms: 323.856}},
		{adapter: "qwen3-embedding-4b", idle: {gpuHostOnBoxP95Ms: 33.751, macComposedP95Ms: 87.588}, inFlight: {gpuHostOnBoxP95Ms: 1_335.763, macComposedP95Ms: 1_389.601}},
		{adapter: "harrier-oss-v1-0.6b", idle: {gpuHostOnBoxP95Ms: 13.993, macComposedP95Ms: 67.831}, inFlight: {gpuHostOnBoxP95Ms: 262.889, macComposedP95Ms: 316.727}},
	],
	method: "task 2.3",
};

describe("gpuNodeGates", () => {
	const gates = new Map(gpuNodeGates(MEASURED, LATENCY).map((outcome) => [outcome.name, outcome]));

	it("counts both sets of a both configuration against the overnight build bound", () => {
		const both = gates.get("bakeoff-qwen3-embedding-4b-both-256-d2560");
		expect(both?.checks.find((check) => check.gate === "build")?.passed).toBe(true);
		expect(both?.checks.find((check) => check.gate === "build")?.detail).toContain("= 2147.7 s against 28800 s");
		expect(gates.get("bakeoff-qwen3-embedding-4b-chunks-256-d2560")?.checks.every((check) => check.passed)).toBe(true);
	});

	it("passes a build of 7 h 59 min and fails one of 8 h 1 min", () => {
		const slow = new Map(MEASURED);
		slow.set("harrier-oss-v1-0.6b", sets({"chunks-256": [104_282, 28_740], "chunks-400": [55_372, 28_860], "chunks-512": [44_739, 374], whole: [2_284, 140]}));
		const build = (name: string) => gpuNodeGates(slow, LATENCY).find((outcome) => outcome.name === name)?.checks.find((check) => check.gate === "build")?.passed;
		expect(build("bakeoff-harrier-oss-v1-0.6b-chunks-256-d1024")).toBe(true);
		expect(build("bakeoff-harrier-oss-v1-0.6b-chunks-400-d1024")).toBe(false);
	});

	it("passes a model at 1.5 times today's p95 and fails one just over it", () => {
		const withHarrier = (inFlight: {gpuHostOnBoxP95Ms: number; macComposedP95Ms: number}) => ({...LATENCY, models: LATENCY.models.map((model) => (model.adapter === "harrier-oss-v1-0.6b" ? {...model, inFlight} : model))});
		const failed = (latency: GpuNodeLatency) => gpuNodeGates(MEASURED, latency).find((outcome) => outcome.name === "bakeoff-harrier-oss-v1-0.6b-whole-d512")?.checks.filter((check) => !check.passed).map((check) => check.gate);
		expect(failed(withHarrier({gpuHostOnBoxP95Ms: 1_954.5, macComposedP95Ms: 2_832}))).toEqual([]);
		expect(failed(withHarrier({gpuHostOnBoxP95Ms: 1_954.6, macComposedP95Ms: 2_832.1}))).toEqual(["latency-gpu-host", "latency-mac"]);
	});

});

describe("gpuNodeCandidates", () => {
	it("prices stored bytes from measured rows, both sets for a both configuration", () => {
		const byName = new Map(gpuNodeCandidates(MEASURED).map((candidate) => [candidate.name, candidate]));
		expect(byName.size).toBe(56);
		expect(byName.get("bakeoff-qwen3-embedding-4b-both-256-d512")?.storedBytes).toBe((104_282 + 2_284) * 512 * 4);
		expect(byName.get("bakeoff-harrier-oss-v1-0.6b-whole-d1024")?.storedBytes).toBe(2_284 * 1024 * 4);
	});
});
