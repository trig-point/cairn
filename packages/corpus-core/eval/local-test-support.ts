/*
 * Shared by the local-tier tests: fake tokenizer and inference backends in the shapes the real
 * onnxruntime exports return, a scratch model directory whose files the test adapter pins by
 * SHA-256, and an embed job wired to them. Rows the adapter does not pool carry a different
 * vector, so pooling the wrong token shows up as a wrong ranking.
 */
import {createHash} from "node:crypto";
import {mkdir, mkdtemp, rm, writeFile} from "node:fs/promises";
import {tmpdir} from "node:os";
import {dirname, join} from "node:path";

import {loadCorpusDocuments} from "./bakeoff-embed.ts";
import {EMBED_DOCS, EMBED_QUERIES, type Cleanup} from "./bakeoff-test-support.ts";
import {pinCorpus} from "./corpus-pin.ts";
import {bagOfWordsVector} from "./fake-tei.ts";
import {resolveLocalAdapter, type LocalAdapter} from "./local-adapters.ts";
import type {LocalEmbedJobOptions} from "./local-embed.ts";
import {modelDirectory, openLocalRuntime, type BackendLoader, type FeedTensor, type LocalBackends, type LocalRuntime, type OutputTensor} from "./local-runtime.ts";
import {scratchCorpus} from "./test-support.ts";

export const TEST_DIMENSION = 32;
const BEGIN_ID = 1;
const END_ID = 2;

function wordId(word: string): number {
	return 10 + (createHash("sha256").update(word).digest().readUInt32BE(0) % 50_000);
}

/** Words and punctuation as tokens, wrapped in two special tokens, so templates and specials count. */
export function fakeEncode(text: string): number[] {
	return [BEGIN_ID, ...[...text.toLowerCase().matchAll(/[\p{L}\p{N}]+|[^\s\p{L}\p{N}]/gu)].map((match) => wordId(match[0])), END_ID];
}

const wordsById = new Map<number, string>();

function rememberingEncode(text: string): number[] {
	for (const match of text.toLowerCase().matchAll(/[\p{L}\p{N}]+|[^\s\p{L}\p{N}]/gu)) wordsById.set(wordId(match[0]), match[0]);
	return fakeEncode(text);
}

/** The pooled vector a fake export returns: a bag of the input's words in each half, so a truncated prefix still ranks. */
function pooledFor(ids: readonly number[], dimension: number): number[] {
	const words = ids.filter((id) => id !== BEGIN_ID && id !== END_ID).map((id) => wordsById.get(id) ?? String(id));
	const half = bagOfWordsVector(words.join(" "), dimension / 2).map((component) => component * 3);
	return [...half, ...half];
}

export interface FakeInferenceLog {
	readonly runs: number[][];
}

export function fakeBackends(adapter: LocalAdapter, log: FakeInferenceLog = {runs: []}, versions: Partial<Pick<LocalBackends, "runtimeVersion" | "tokenizerLibraryVersion">> = {}): LocalBackends {
	const inputNames = adapter.onnx.emptyCache === null ? ["input_ids", "attention_mask", "token_type_ids"] : ["input_ids", "attention_mask", "position_ids", "past_key_values.0.key", "past_key_values.0.value"];
	const dimension = adapter.nativeDimension;
	return {
		tokenizer: {encode: rememberingEncode},
		inference: {
			inputNames,
			run(feeds: Readonly<Record<string, FeedTensor>>): Promise<Record<string, OutputTensor>> {
				const ids = Array.from(feeds.input_ids.data as BigInt64Array, Number);
				log.runs.push(ids);
				const pooled = pooledFor(ids, dimension);
				if (adapter.onnx.output === "sentence_embedding") return Promise.resolve({sentence_embedding: {data: Float32Array.from(pooled), dims: [1, dimension]}});
				const pooledRow = adapter.pooling === "cls" ? 0 : ids.length - 1;
				const data = new Float32Array(ids.length * dimension);
				for (let row = 0; row < ids.length; row++) {
					if (row === pooledRow) data.set(pooled, row * dimension);
					else data[row * dimension] = 5;
				}
				return Promise.resolve({last_hidden_state: {data, dims: [1, ids.length, dimension]}});
			},
			release: () => Promise.resolve(),
		},
		runtimeVersion: versions.runtimeVersion ?? adapter.runtime.version,
		tokenizerLibraryVersion: versions.tokenizerLibraryVersion ?? adapter.runtime.tokenizerLibrary.version,
	};
}

/** A real adapter at a small dimension whose pinned files are the scratch artifact's. */
export function testAdapter(name: string, files: Readonly<Record<string, string>>, overrides: Partial<LocalAdapter> = {}): LocalAdapter {
	const base = resolveLocalAdapter(name);
	return {...base, model: {...base.model, files}, nativeDimension: TEST_DIMENSION, matryoshkaDimensions: base.matryoshkaDimensions.length > 1 ? [TEST_DIMENSION / 2, TEST_DIMENSION] : [TEST_DIMENSION], ...overrides};
}

export interface ScratchArtifact {
	readonly modelsRoot: string;
	readonly files: Readonly<Record<string, string>>;
}

/** Writes one small file per pinned path of `name` and returns their SHA-256 values. */
export async function scratchArtifact(cleanups: Cleanup[], name: string): Promise<ScratchArtifact> {
	const base = resolveLocalAdapter(name);
	const modelsRoot = await mkdtemp(join(tmpdir(), "cairn-local-models-"));
	cleanups.push(() => rm(modelsRoot, {recursive: true, force: true}));
	const files = Object.create(null) as Record<string, string>;
	for (const file of Object.keys(base.model.files)) {
		const content = `${name} ${file}\n`;
		const path = join(modelDirectory(modelsRoot, base), file);
		await mkdir(dirname(path), {recursive: true});
		await writeFile(path, content);
		files[file] = createHash("sha256").update(content).digest("hex");
	}
	return {modelsRoot, files};
}

export function fakeLoader(log?: FakeInferenceLog, versions?: Partial<Pick<LocalBackends, "runtimeVersion" | "tokenizerLibraryVersion">>): BackendLoader & {calls: number} {
	const loader = Object.assign((adapter: LocalAdapter) => {
		loader.calls++;
		return Promise.resolve(fakeBackends(adapter, log, versions));
	}, {calls: 0});
	return loader;
}

export interface LocalFixture {
	readonly adapter: LocalAdapter;
	readonly artifact: ScratchArtifact;
	readonly corpusRoot: string;
	readonly outDir: string;
	readonly loader: ReturnType<typeof fakeLoader>;
	readonly log: FakeInferenceLog;
	readonly options: LocalEmbedJobOptions;
	readonly openRuntime: () => Promise<LocalRuntime>;
}

export async function localFixture(cleanups: Cleanup[], name: string, overrides: Partial<LocalAdapter> = {}, jobOverrides: Partial<LocalEmbedJobOptions> = {}): Promise<LocalFixture> {
	const artifact = await scratchArtifact(cleanups, name);
	const adapter = testAdapter(name, artifact.files, overrides);
	const corpusRoot = await scratchCorpus(EMBED_DOCS);
	const outDir = await mkdtemp(join(tmpdir(), "cairn-local-out-"));
	cleanups.push(async () => {
		await rm(corpusRoot, {recursive: true, force: true});
		await rm(outDir, {recursive: true, force: true});
	});
	const log: FakeInferenceLog = {runs: []};
	const loader = fakeLoader(log);
	const openRuntime = () => openLocalRuntime(adapter, {modelsRoot: artifact.modelsRoot, loadBackends: loader});
	let tick = 0;
	const options: LocalEmbedJobOptions = {
		adapter,
		openRuntime,
		corpusRoot,
		expectedManifestDigest: (await pinCorpus(corpusRoot)).manifestDigest,
		queries: EMBED_QUERIES,
		queriesSource: "queries.jsonl",
		outDir,
		targets: [64, 128],
		notes: ["a test note"],
		pinCorpus,
		loadDocuments: loadCorpusDocuments,
		clock: () => tick++,
		now: () => new Date("2026-10-06T00:00:00Z"),
		sampleMachine: () => ({loadAverage: [1, 2, 3], maxRssMb: 100}),
		log: () => undefined,
		...jobOverrides,
	};
	return {adapter, artifact, corpusRoot, outDir, loader, log, options, openRuntime};
}

