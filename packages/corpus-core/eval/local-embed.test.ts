import {readdir, readFile, rm} from "node:fs/promises";
import {join} from "node:path";
import {afterEach, describe, expect, it} from "vitest";

import {SEARCH_CHUNKER_VERSION} from "../src/search-chunks.ts";

import type {Cleanup} from "./bakeoff-test-support.ts";
import {loadAdapterManifest, loadVectorSet, SET_FILE} from "./bakeoff-vectors.ts";
import {localAdapterDigest} from "./local-adapters.ts";
import {runLocalEmbedJob, type LocalJobRecord} from "./local-embed.ts";
import {openLocalRuntime} from "./local-runtime.ts";
import {fakeLoader, localFixture, type FakeInferenceLog} from "./local-test-support.ts";

const cleanups: Cleanup[] = [];

afterEach(async () => {
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

const BGE = "local-bge-small-en-v1.5";
const EMPTY_DOCUMENT = "_global/tickets/2026-01-04-empty.md";

describe("the local embed job", () => {
	it("writes the GPU job's format: a manifest pinning adapter, corpus, chunker and queries, and verifiable sets", async () => {
		const {adapter, outDir, options} = await localFixture(cleanups, BGE);
		const manifest = await runLocalEmbedJob(options);
		expect(manifest.adapter).toEqual({name: BGE, digest: localAdapterDigest(adapter), definition: adapter});
		expect(manifest.corpus).toEqual({manifestDigest: options.expectedManifestDigest, documentCount: 4});
		expect(manifest.chunkerVersion).toBe(SEARCH_CHUNKER_VERSION);
		expect(manifest.sets.map((set) => set.name)).toEqual(["chunks-128", "chunks-64", "queries", "whole"]);
		const adapterDir = join(outDir, BGE);
		expect(await loadAdapterManifest(adapterDir)).toEqual(JSON.parse(JSON.stringify(manifest)));
		for (const entry of manifest.sets) {
			const set = await loadVectorSet(adapterDir, entry.name, manifest.adapter.digest, entry.sha256);
			expect(set.vectors.length).toBe(set.rows.length * adapter.nativeDimension);
			expect(set.manifest.repeatCosine?.cosine).toBeGreaterThanOrEqual(0.999);
		}
		const chunks = await loadVectorSet(adapterDir, "chunks-64", manifest.adapter.digest);
		expect(chunks.rows.every((row) => row.tokens <= 64)).toBe(true);
		expect(chunks.manifest.empty).toEqual([{name: EMPTY_DOCUMENT, reason: "empty-document"}]);
		const record = manifest.runtimeInfo as LocalJobRecord;
		expect(record.version).toBe("1.30.0");
		expect(record.notes).toEqual(["a test note"]);
		expect(record.setRuns.map((run) => [run.name, run.kept, run.loadAverageStart, run.maxRssMb])).toEqual([
			["chunks-64", false, [1, 2, 3], 100],
			["chunks-128", false, [1, 2, 3], 100],
			["whole", false, [1, 2, 3], 100],
			["queries", false, [1, 2, 3], 100],
		]);
	});

	it("refuses a corpus other than the pinned one by name before opening the runtime", async () => {
		const {outDir, options, loader} = await localFixture(cleanups, BGE);
		const wrong = `sha256:${"0".repeat(64)}`;
		await expect(runLocalEmbedJob({...options, expectedManifestDigest: wrong})).rejects.toThrow(new RegExp(`^CORPUS_PIN_MISMATCH: .* has manifest sha256:[0-9a-f]{64}; the job is pinned to ${wrong}$`));
		expect(loader.calls).toBe(0);
		expect(await readdir(outDir)).toEqual([]);
	});

	it("refuses a wrong artifact SHA-256 by name before embedding anything", async () => {
		const {outDir, options, artifact} = await localFixture(cleanups, BGE);
		const tampered = {...options.adapter, model: {...options.adapter.model, files: {...options.adapter.model.files, "onnx/model.onnx": "f".repeat(64)}}};
		const log: FakeInferenceLog = {runs: []};
		const loader = fakeLoader(log);
		const job = runLocalEmbedJob({...options, adapter: tampered, openRuntime: () => openLocalRuntime(tampered, {modelsRoot: artifact.modelsRoot, loadBackends: loader})});
		await expect(job).rejects.toThrow(/^ARTIFACT_MISMATCH: Xenova\/bge-small-en-v1\.5@ea104dacec62c0de699686887e3f920caeb4f3e3 onnx\/model\.onnx has SHA-256 /);
		expect(loader.calls).toBe(0);
		expect(log.runs).toEqual([]);
		expect(await readdir(outDir)).toEqual([]);
	});

	it("resumes: a finished set is kept, and a run with other targets keeps the earlier sets in the manifest", async () => {
		const {outDir, options, log} = await localFixture(cleanups, BGE);
		await runLocalEmbedJob({...options, targets: [64]});
		const embeddedFirst = log.runs.length;
		const second = await runLocalEmbedJob({...options, targets: [128]});
		expect(second.sets.map((set) => set.name)).toEqual(["chunks-128", "chunks-64", "queries", "whole"]);
		const record = second.runtimeInfo as LocalJobRecord;
		expect(record.setRuns.filter((run) => run.kept).map((run) => run.name)).toEqual(["whole", "queries"]);
		const chunks128 = await loadVectorSet(join(outDir, BGE), "chunks-128", second.adapter.digest);
		expect(log.runs.length - embeddedFirst).toBe(chunks128.rows.length + 1);
	});

	it("re-embeds every leftover shard after the adapter changes, when no set.json is left", async () => {
		const {outDir, options, artifact, log} = await localFixture(cleanups, BGE);
		await runLocalEmbedJob({...options, targets: [64]});
		const firstRun = log.runs.length;
		for (const set of ["chunks-64", "whole", "queries"]) await rm(join(outDir, BGE, set, SET_FILE));
		const changed = {...options.adapter, passageTemplate: `passage: ${options.adapter.passageTemplate}`, queryTemplate: `query: ${options.adapter.queryTemplate}`};
		await runLocalEmbedJob({...options, targets: [64], adapter: changed, openRuntime: () => openLocalRuntime(changed, {modelsRoot: artifact.modelsRoot, loadBackends: fakeLoader(log)})});
		expect(log.runs.length - firstRun).toBe(firstRun);
	});

	it("re-embeds every shard when set.json names another plan", async () => {
		const {outDir, options, artifact, log} = await localFixture(cleanups, BGE);
		await runLocalEmbedJob({...options, targets: [64]});
		const firstRun = log.runs.length;
		const changed = {...options.adapter, passageTemplate: `passage: ${options.adapter.passageTemplate}`, queryTemplate: `query: ${options.adapter.queryTemplate}`};
		await runLocalEmbedJob({...options, targets: [64], adapter: changed, openRuntime: () => openLocalRuntime(changed, {modelsRoot: artifact.modelsRoot, loadBackends: fakeLoader(log)})});
		expect(log.runs.length - firstRun).toBe(firstRun);
		const whole = JSON.parse(await readFile(join(outDir, BGE, "whole", SET_FILE), "utf8")) as {run: {shardsResumed: number}};
		expect(whole.run.shardsResumed).toBe(0);
	});

});
