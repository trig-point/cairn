/*
 * Shared by the bake-off tests: a scratch corpus with one empty document, a fake TEI server and
 * an embed job wired to both. A small native dimension keeps vectors light; every other adapter
 * field is the real pinned one.
 */
import {mkdtemp, rm} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join} from "node:path";

import {resolveAdapter, type EmbeddingAdapter} from "./bakeoff-adapters.ts";
import {loadCorpusDocuments, type EmbedJobOptions} from "./bakeoff-embed.ts";
import {pinCorpus} from "./corpus-pin.ts";
import {infoFor, startFakeTei, type FakeTei, type FakeTeiOptions} from "./fake-tei.ts";
import type {EvalQuery} from "./inputs.ts";
import {TeiClient} from "./tei-client.ts";
import {scratchCorpus} from "./test-support.ts";

export const TEST_ADAPTER: EmbeddingAdapter = {...resolveAdapter("qwen3-embedding-0.6b"), nativeDimension: 64};

export const EMBED_DOCS: Readonly<Record<string, string>> = {
	"_global/storage/2026-01-01-vector-cache.md": "# Vector cache\n\nThe vector cache lives in SQLite, keyed by content hash.\n\n## Eviction\n\nRows nobody references are deleted after every publish.\n",
	"_global/storage/2026-01-02-fsync.md": "# Fsync policy\n\nThe indexer calls fsync after every generation build, so a crash loses nothing.\n",
	"_global/tickets/2026-01-03-gpu-run.md": "# GPU run\n\nCAI-221 tracked the embedding run on the GPU node.\n",
	"_global/tickets/2026-01-04-empty.md": "",
};

export const EMBED_QUERIES: readonly EvalQuery[] = [
	{id: "q-cache", query: "where does the vector cache live", split: "dev", tags: []},
	{id: "q-fsync", query: "does the indexer fsync after a build", split: "test", tags: []},
];

export type Cleanup = () => Promise<void>;

export interface EmbedFixture {
	readonly corpusRoot: string;
	readonly outDir: string;
	readonly server: FakeTei;
	readonly options: EmbedJobOptions;
}

export async function embedFixture(cleanups: Cleanup[], serverOptions: Partial<FakeTeiOptions> = {}, overrides: Partial<EmbedJobOptions> = {}): Promise<EmbedFixture> {
	const corpusRoot = await scratchCorpus(EMBED_DOCS);
	const outDir = await mkdtemp(join(tmpdir(), "cairn-bakeoff-out-"));
	const adapter = overrides.adapter ?? TEST_ADAPTER;
	const server = await startFakeTei({info: infoFor(adapter), dimension: adapter.nativeDimension, ...serverOptions});
	cleanups.push(async () => {
		await server.close();
		await rm(corpusRoot, {recursive: true, force: true});
		await rm(outDir, {recursive: true, force: true});
	});
	const pin = await pinCorpus(corpusRoot);
	let tick = 0;
	const options: EmbedJobOptions = {
		adapter,
		runtime: new TeiClient({baseUrl: server.url, adapter, maxAttempts: 2, sleep: () => Promise.resolve()}),
		corpusRoot,
		expectedManifestDigest: pin.manifestDigest,
		queries: EMBED_QUERIES,
		queriesSource: "queries.jsonl",
		outDir,
		targets: [64, 128],
		pinCorpus,
		loadDocuments: loadCorpusDocuments,
		clock: () => tick++,
		now: () => new Date("2026-10-06T00:00:00Z"),
		log: () => undefined,
		...overrides,
	};
	return {corpusRoot, outDir, server, options};
}
