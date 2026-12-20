import {afterEach, describe, expect, it} from "vitest";

import {VECTORS_ROOT_VARIABLE} from "./bakeoff-engine.ts";
import {EMBED_QUERIES, type Cleanup} from "./bakeoff-test-support.ts";
import {pinCorpus} from "./corpus-pin.ts";
import {LOCAL_ADAPTERS, type LocalAdapter} from "./local-adapters.ts";
import {runLocalEmbedJob} from "./local-embed.ts";
import {LocalAdapterVectors, localEngineConfig, openLocalEngineSession, resolveLocalConfiguration, type LocalConfiguration} from "./local-engine.ts";
import {openLocalRuntime, type LocalRuntime} from "./local-runtime.ts";
import {fakeLoader, localFixture, TEST_DIMENSION} from "./local-test-support.ts";

const cleanups: Cleanup[] = [];

afterEach(async () => {
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

const FSYNC_DOCUMENT = "_global/storage/2026-01-02-fsync.md";
const FSYNC_QUERY = EMBED_QUERIES[1].query;

/** A runtime that claims the pinned adapter while embedding queries under another template. */
async function driftedRuntime(drifted: LocalAdapter, claimed: LocalAdapter, modelsRoot: string): Promise<LocalRuntime> {
	const live = await openLocalRuntime(drifted, {modelsRoot, loadBackends: fakeLoader()});
	return {adapter: claimed, embed: live.embed.bind(live), close: () => live.close()} as unknown as LocalRuntime;
}

function steppingClock(): () => number {
	let tick = 0;
	return () => tick++;
}

describe("the local engine", () => {
	it.each(LOCAL_ADAPTERS.map((adapter) => adapter.name))("ranks %s's vectors with each query embedded in process, timing the embedding and the scan apart", async (name) => {
		const fixture = await localFixture(cleanups, name);
		await runLocalEmbedJob({...fixture.options, targets: [64]});
		for (const dimension of fixture.adapter.matryoshkaDimensions) {
			for (const mode of [{kind: "chunks", target: 64}, {kind: "whole"}, {kind: "both", target: 64}] as const) {
				const configuration: LocalConfiguration = {name: `test-${mode.kind}-${dimension}`, adapter: fixture.adapter, mode, dimension};
				const session = await openLocalEngineSession(configuration, fixture.corpusRoot, {vectorsRoot: fixture.outDir, openRuntime: fixture.openRuntime, pinCorpus, clock: steppingClock()}, 10);
				const rankings = await session.rank(FSYNC_QUERY);
				expect(rankings.semantic?.[0], `${configuration.name}`).toBe(FSYNC_DOCUMENT);
				expect(session.queryEmbedTimesMs).toEqual([1]);
				expect(session.scanTimesMs).toEqual([1]);
				expect(session.embedding?.storedDimensions).toEqual([dimension]);
				expect(session.embedding?.vectorCount).toBe(4);
				await session.close?.();
			}
		}
	});

	it("refuses a live query embedding that disagrees with the job's stored vector", async () => {
		const fixture = await localFixture(cleanups, "local-bge-small-en-v1.5");
		await runLocalEmbedJob({...fixture.options, targets: [64]});
		const drifted = {...fixture.adapter, queryTemplate: "drifted words {text}"};
		const configuration: LocalConfiguration = {name: "test", adapter: fixture.adapter, mode: {kind: "whole"}, dimension: TEST_DIMENSION};
		const session = await openLocalEngineSession(
			configuration,
			fixture.corpusRoot,
			{vectorsRoot: fixture.outDir, openRuntime: () => driftedRuntime(drifted, fixture.adapter, fixture.artifact.modelsRoot), pinCorpus, clock: steppingClock()},
			10,
		);
		await expect(session.rank(FSYNC_QUERY)).rejects.toThrow(/^REPEAT_COSINE_LOW: the query "does the indexer fsync after a build" embedded at cosine /);
		await expect(session.rank("a query the job never embedded")).resolves.toBeDefined();
	});

	it("refuses vectors from another adapter digest or corpus, and a set the job did not produce", async () => {
		const fixture = await localFixture(cleanups, "local-bge-small-en-v1.5");
		await runLocalEmbedJob({...fixture.options, targets: [64]});
		const pin = await pinCorpus(fixture.corpusRoot);
		await expect(LocalAdapterVectors.open({...fixture.adapter, passageTemplate: "p {text}"}, fixture.outDir, pin)).rejects.toThrow(/^MANIFEST_MISMATCH: .* was embedded under adapter sha256:/);
		await expect(LocalAdapterVectors.open(fixture.adapter, fixture.outDir, {...pin, manifestDigest: "sha256:other"})).rejects.toThrow(/^CORPUS_PIN_MISMATCH/);
		await expect(LocalAdapterVectors.open(fixture.adapter, undefined, pin)).rejects.toThrow(/^VECTORS_ROOT_UNSET/);
		const configuration: LocalConfiguration = {name: "test", adapter: fixture.adapter, mode: {kind: "chunks", target: 400}, dimension: TEST_DIMENSION};
		await expect(openLocalEngineSession(configuration, fixture.corpusRoot, {vectorsRoot: fixture.outDir, openRuntime: fixture.openRuntime, pinCorpus, clock: steppingClock()}, 10)).rejects.toThrow(/^MANIFEST_MISMATCH: .* has no chunks-400 set$/);
	});

	it("opens through its engine config from the environment, refusing an unset vectors root by name", async () => {
		const saved = process.env[VECTORS_ROOT_VARIABLE];
		delete process.env[VECTORS_ROOT_VARIABLE];
		try {
			const fixture = await localFixture(cleanups, "local-bge-small-en-v1.5");
			await expect(localEngineConfig(resolveLocalConfiguration("local-bge-small-en-v1.5-whole-d384"), 10).open(fixture.corpusRoot)).rejects.toThrow(/^VECTORS_ROOT_UNSET/);
		} finally {
			if (saved !== undefined) process.env[VECTORS_ROOT_VARIABLE] = saved;
		}
	});
});
