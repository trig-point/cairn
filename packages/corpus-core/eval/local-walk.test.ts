import {mkdir, mkdtemp, rm, writeFile} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join} from "node:path";

import {afterEach, describe, expect, it} from "vitest";

import {localCandidates, localGates, localWithoutVectors, readLocalSets, type LocalLatency, type LocalSet} from "./local-walk.ts";

const ADAPTERS = ["local-bge-small-en-v1.5", "local-qwen3-embedding-0.6b", "local-embeddinggemma-300m"];
const SETS = ["whole", "chunks-512", "chunks-400", "chunks-256"];

function vectors(present: Record<string, readonly string[]>, rows = 1000): Map<string, Map<string, LocalSet>> {
	return new Map(Object.entries(present).map(([adapter, names]) => [adapter, new Map(names.map((name) => [name, {name, rows}]))]));
}

const EVERY_SET = vectors(Object.fromEntries(ADAPTERS.map((adapter) => [adapter, SETS])));
// Task 2.4's Mac vectors: bge-small built every set, Gemma and Qwen only chunks-400 and whole.
const TASK_2_4 = vectors({"local-bge-small-en-v1.5": SETS, "local-embeddinggemma-300m": ["chunks-400", "whole"], "local-qwen3-embedding-0.6b": ["chunks-400", "whole"]});

const LATENCY: LocalLatency = {
	schemaVersion: 1,
	budgets: [
		{machine: "gpu-host", todayP95Ms: 1303, source: "task 2.3"},
		{machine: "mac", todayP95Ms: 1888, source: "task 2.3"},
	],
	models: ADAPTERS.map((adapter) => ({adapter, x86QueryEmbedP95Ms: 50, macEngineTotalP95Ms: 600, macEngineConfiguration: `${adapter}-chunks-400`, macLoad: "load 25 to 28"})),
	method: "task 2.4 tables",
};

describe("localCandidates and localWithoutVectors", () => {
	it("lists every local configuration when every set has vectors, sized by rows times dimension", () => {
		const candidates = localCandidates(EVERY_SET);
		expect(candidates).toHaveLength(35);
		const both = candidates.find((candidate) => candidate.name === "local-embeddinggemma-300m-both-256-d512");
		expect(both?.storedBytes).toBe(2000 * 512 * 4);
		expect(both?.modelParameters).toBe(300_000_000);
		expect(localWithoutVectors(EVERY_SET)).toEqual([]);
	});

	it("walks every configuration with vectors and lists the rest with the sets they lack", () => {
		expect(localCandidates(TASK_2_4)).toHaveLength(19);
		const without = localWithoutVectors(TASK_2_4);
		expect(without).toHaveLength(16);
		expect(without.find((entry) => entry.configuration === "local-qwen3-embedding-0.6b-both-256-d1024")?.sets).toEqual(["chunks-256"]);
		expect(localCandidates(TASK_2_4).map((candidate) => candidate.name)).toEqual(expect.arrayContaining(["local-embeddinggemma-300m-chunks-400-d768", "local-qwen3-embedding-0.6b-both-400-d1024"]));
	});
});

describe("localGates", () => {

	it("gates latency on the x86 query p95 and the Mac engine p95 against 1.5 times today's", () => {
		const withQwen = (x86: number, mac: number): LocalLatency => ({...LATENCY, models: LATENCY.models.map((model) => (model.adapter === "local-qwen3-embedding-0.6b" ? {...model, x86QueryEmbedP95Ms: x86, macEngineTotalP95Ms: mac} : model))});
		const failed = (latency: LocalLatency) => localGates(EVERY_SET, latency).find((gate) => gate.name === "local-qwen3-embedding-0.6b-whole-d1024")?.checks.filter((check) => !check.passed).map((check) => check.gate);
		expect(failed(withQwen(1_954.5, 2_832))).toEqual([]);
		expect(failed(withQwen(1_954.6, 2_832.1))).toEqual(["latency-gpu-host", "latency-mac"]);
		expect(failed(withQwen(1_304, 1_889))).toEqual([]);
	});

});

describe("readLocalSets", () => {
	let root = "";
	afterEach(async () => {
		if (root !== "") await rm(root, {recursive: true, force: true});
	});

	async function writeSet(adapter: string, name: string, summary: string | null): Promise<void> {
		await mkdir(join(root, adapter, name), {recursive: true});
		if (summary !== null) await writeFile(join(root, adapter, name, "set.json"), summary);
	}

	it("reads the row count of every finished set and leaves an absent set out", async () => {
		root = await mkdtemp(join(tmpdir(), "cairn-local-sets-"));
		await writeSet("local-embeddinggemma-300m", "chunks-400", JSON.stringify({rows: 75_943, run: {wallSeconds: 9}}));
		await writeSet("local-embeddinggemma-300m", "whole", JSON.stringify({rows: 2_284}));
		const sets = await readLocalSets(root);
		expect(sets.get("local-embeddinggemma-300m")).toEqual(new Map([["chunks-400", {name: "chunks-400", rows: 75_943}], ["whole", {name: "whole", rows: 2_284}]]));
		expect(sets.get("local-qwen3-embedding-0.6b")).toEqual(new Map());
	});

});
