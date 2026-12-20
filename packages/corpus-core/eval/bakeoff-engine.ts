/*
 * The brute-force reference engine (task 2.2, design D3, D4, D7). It loads one adapter's vector
 * set, takes each query's vector from the same set (embedded by the same adapter on the GPU node),
 * and scans every stored vector in memory at the configuration's dimension. A document scores its
 * best chunk, so many middling chunks cannot crowd out one strong one. "both" fuses the chunk list
 * with the whole-document list by RRF. Every scan is timed.
 */
import {join} from "node:path";
import {performance} from "node:perf_hooks";

import {ADAPTERS, adapterDigest, eligibleDimensions, truncateAndRenormalize, type EmbeddingAdapter} from "./bakeoff-adapters.ts";
import {BakeoffError} from "./bakeoff-errors.ts";
import {CHUNK_TARGETS} from "./bakeoff-embed.ts";
import {chunkSetName, loadAdapterManifest, loadVectorSet, QUERY_SET, sha256Hex, WHOLE_SET, type AdapterManifest, type LoadedSet} from "./bakeoff-vectors.ts";
import type {CorpusPin} from "./corpus-pin.ts";
import {pinCorpus} from "./corpus-pin.ts";
import type {EmbeddingProbe, EngineConfig, EngineSession, Rankings, RetrieverName} from "./engine-types.ts";
import {byCodeUnits} from "./inputs.ts";

/** Names the directory holding `<adapter>/manifest.json` for every bake-off engine. */
export const VECTORS_ROOT_VARIABLE = "CAIRN_BAKEOFF_VECTORS";

/** RRF constant for fusing the chunk and whole-document lists; task 2.5 may tune it on dev. */
export const BOTH_RRF_K = 60;

export type BakeoffMode = {readonly kind: "chunks"; readonly target: number} | {readonly kind: "whole"} | {readonly kind: "both"; readonly target: number};

export interface BakeoffConfiguration {
	readonly name: string;
	readonly adapter: EmbeddingAdapter;
	readonly mode: BakeoffMode;
	readonly dimension: number;
}

export function modeLabel(mode: BakeoffMode): string {
	return mode.kind === "whole" ? "whole" : `${mode.kind}-${mode.target}`;
}

export function bakeoffConfigurations(adapters: readonly EmbeddingAdapter[] = ADAPTERS): BakeoffConfiguration[] {
	const modes: BakeoffMode[] = [
		...CHUNK_TARGETS.map((target) => ({kind: "chunks" as const, target})),
		{kind: "whole"},
		...CHUNK_TARGETS.map((target) => ({kind: "both" as const, target})),
	];
	return adapters.flatMap((adapter) =>
		modes.flatMap((mode) => eligibleDimensions(adapter.nativeDimension).map((dimension) => ({name: `bakeoff-${adapter.name}-${modeLabel(mode)}-d${dimension}`, adapter, mode, dimension}))),
	);
}

/** One set's vectors at one dimension, with each row's document. */
export interface ScanIndex {
	readonly dimension: number;
	readonly rows: number;
	readonly documents: readonly string[];
	/** Row to index in `documents`. */
	readonly rowDocument: Int32Array;
	/** Rows packed at `dimension`, each unit length. */
	readonly matrix: Float32Array;
}

export function buildScanIndex(set: LoadedSet, dimension: number): ScanIndex {
	const native = set.manifest.dimension;
	const documents: string[] = [];
	const documentIndex = new Map<string, number>();
	const rowDocument = new Int32Array(set.rows.length);
	set.rows.forEach((row, index) => {
		const path = row.path ?? row.name;
		let position = documentIndex.get(path);
		if (position === undefined) {
			position = documents.length;
			documents.push(path);
			documentIndex.set(path, position);
		}
		rowDocument[index] = position;
	});
	let matrix: Float32Array;
	if (dimension === native) {
		matrix = set.vectors;
	} else {
		matrix = new Float32Array(set.rows.length * dimension);
		for (let row = 0; row < set.rows.length; row++) {
			matrix.set(truncateAndRenormalize(set.vectors.subarray(row * native, (row + 1) * native), dimension), row * dimension);
		}
	}
	return {dimension, rows: set.rows.length, documents, rowDocument, matrix};
}

/** Every document ranked by its best row's cosine; ties by path, so the order is reproducible. */
export function rankByBestRow(index: ScanIndex, query: Float32Array): string[] {
	if (query.length !== index.dimension) throw new BakeoffError("INVALID_DIMENSION", `a ${query.length}-dimension query against a ${index.dimension}-dimension index`);
	const best = new Float64Array(index.documents.length).fill(-Infinity);
	for (let row = 0; row < index.rows; row++) {
		let dot = 0;
		const offset = row * index.dimension;
		for (let position = 0; position < index.dimension; position++) dot += index.matrix[offset + position] * query[position];
		const documentPosition = index.rowDocument[row];
		if (dot > best[documentPosition]) best[documentPosition] = dot;
	}
	return index.documents
		.map((path, position) => ({path, score: best[position]}))
		.sort((left, right) => right.score - left.score || byCodeUnits(left.path, right.path))
		.map((entry) => entry.path);
}

/** Plain RRF over full rankings: score = sum of 1 / (k + rank). */
export function rrfFuse(rankings: readonly (readonly string[])[], constant: number = BOTH_RRF_K): string[] {
	const scores = new Map<string, number>();
	for (const ranking of rankings) ranking.forEach((path, index) => scores.set(path, (scores.get(path) ?? 0) + 1 / (constant + index + 1)));
	return [...scores.entries()].sort((left, right) => right[1] - left[1] || byCodeUnits(left[0], right[0])).map(([path]) => path);
}

export interface TimedScan {
	readonly ranking: string[];
	readonly scanMs: number;
}

export interface Clock {
	(): number;
}

/** Times only the in-memory scan and ranking, excluding loading and query lookup. */
export function timedRank(indexes: readonly ScanIndex[], query: Float32Array, clock: Clock): TimedScan {
	const started = clock();
	const rankings = indexes.map((index) => rankByBestRow(index, query));
	const ranking = rankings.length === 1 ? rankings[0] : rrfFuse(rankings);
	return {ranking, scanMs: clock() - started};
}

export function querySetVectors(set: LoadedSet, dimension: number): Map<string, Float32Array> {
	const native = set.manifest.dimension;
	const byText = new Map<string, Float32Array>();
	set.rows.forEach((row, index) => byText.set(row.sha256, truncateAndRenormalize(set.vectors.subarray(index * native, (index + 1) * native), dimension)));
	return byText;
}

export interface ScanTiming {
	readonly dimension: number;
	readonly samples: number;
	readonly p50Ms: number;
	readonly p95Ms: number;
	readonly maxMs: number;
}

function nearestRank(sorted: readonly number[], fraction: number): number {
	return sorted[Math.max(0, Math.ceil(fraction * sorted.length) - 1)];
}

/** D3: the scan is timed at every dimension eligible for selection, over every query, `repeats` times. */
export function timeScanAtEveryDimension(set: LoadedSet, queries: LoadedSet, nativeDimension: number, repeats: number, clock: Clock): ScanTiming[] {
	return eligibleDimensions(nativeDimension).map((dimension) => {
		const index = buildScanIndex(set, dimension);
		const vectors = [...querySetVectors(queries, dimension).values()];
		const samples: number[] = [];
		for (let round = 0; round < repeats; round++) for (const vector of vectors) samples.push(timedRank([index], vector, clock).scanMs);
		const sorted = [...samples].sort((left, right) => left - right);
		return {dimension, samples: samples.length, p50Ms: nearestRank(sorted, 0.5), p95Ms: nearestRank(sorted, 0.95), maxMs: sorted[sorted.length - 1] ?? 0};
	});
}

export interface BakeoffSession extends EngineSession {
	/** Each `rank` call's scan time, in call order. */
	readonly scanTimesMs: readonly number[];
	readonly emptyDocuments: readonly string[];
}

function setNames(mode: BakeoffMode): string[] {
	if (mode.kind === "chunks") return [chunkSetName(mode.target)];
	if (mode.kind === "whole") return [WHOLE_SET];
	return [chunkSetName(mode.target), WHOLE_SET];
}

/** One adapter's verified vector sets, loaded once and shared by every configuration over them. */
export class AdapterVectors {
	readonly adapter: EmbeddingAdapter;
	readonly adapterDir: string;
	readonly manifest: AdapterManifest;
	readonly pin: CorpusPin;
	private readonly digest: string;
	private readonly loaded = new Map<string, Promise<LoadedSet>>();

	private constructor(adapter: EmbeddingAdapter, adapterDir: string, manifest: AdapterManifest, pin: CorpusPin) {
		this.adapter = adapter;
		this.adapterDir = adapterDir;
		this.manifest = manifest;
		this.pin = pin;
		this.digest = adapterDigest(adapter);
	}

	/** Refuses vectors made under another adapter digest or from a corpus other than `pin`. */
	static async open(adapter: EmbeddingAdapter, vectorsRoot: string | undefined, pin: CorpusPin): Promise<AdapterVectors> {
		if (vectorsRoot === undefined || vectorsRoot.trim() === "") {
			throw new BakeoffError("VECTORS_ROOT_UNSET", `${VECTORS_ROOT_VARIABLE} must name the directory holding ${adapter.name}/manifest.json`);
		}
		const adapterDir = join(vectorsRoot, adapter.name);
		const manifest = await loadAdapterManifest(adapterDir);
		const digest = adapterDigest(adapter);
		if (manifest.adapter.digest !== digest) throw new BakeoffError("MANIFEST_MISMATCH", `${adapterDir} was embedded under adapter ${manifest.adapter.digest}; ${adapter.name} is now ${digest}`);
		if (pin.manifestDigest !== manifest.corpus.manifestDigest) {
			throw new BakeoffError("CORPUS_PIN_MISMATCH", `${pin.root} has manifest ${pin.manifestDigest}; the vectors were embedded from ${manifest.corpus.manifestDigest}`);
		}
		return new AdapterVectors(adapter, adapterDir, manifest, pin);
	}

	set(name: string): Promise<LoadedSet> {
		let pending = this.loaded.get(name);
		if (pending === undefined) {
			const entry = this.manifest.sets.find((set) => set.name === name);
			pending = entry === undefined ? Promise.reject(new BakeoffError("MANIFEST_MISMATCH", `${this.adapterDir} has no ${name} set`)) : loadVectorSet(this.adapterDir, name, this.digest, entry.sha256);
			this.loaded.set(name, pending);
		}
		return pending;
	}

	/** `depth` is how many documents each ranking keeps. */
	async session(configuration: BakeoffConfiguration, clock: Clock, depth: number): Promise<BakeoffSession> {
		const {adapter, mode, dimension} = configuration;
		if (adapter.name !== this.adapter.name) throw new BakeoffError("UNKNOWN_CONFIGURATION", `${configuration.name} is not over ${this.adapter.name}`);
		const sets = await Promise.all(setNames(mode).map((name) => this.set(name)));
		const queries = await this.set(QUERY_SET);
		const indexes = sets.map((set) => buildScanIndex(set, dimension));
		const queryVectors = querySetVectors(queries, dimension);
		const emptyDocuments = [...new Set(sets.flatMap((set) => set.manifest.empty.map((entry) => entry.name)))].sort(byCodeUnits);
		const covered = new Set([...indexes.flatMap((index) => index.documents), ...emptyDocuments]);
		const repeat = [...sets, queries].map((set) => set.manifest.repeatCosine).filter((entry) => entry !== null);
		const worst = repeat.reduce<{input: string; cosine: number} | null>((lowest, entry) => (lowest === null || entry.cosine < lowest.cosine ? entry : lowest), null);
		const probe: EmbeddingProbe = {documents: repeat.length, minCosine: worst?.cosine ?? 0, worstDocument: worst?.input ?? "none"};
		const scanTimesMs: number[] = [];
		const retriever: RetrieverName = "semantic";
		return {
			documentCount: this.pin.documentCount,
			// Empty documents have no vector by design and are listed by name, so they count as covered.
			embedding: {vectorCount: covered.size, storedDimensions: [dimension], probe},
			scanTimesMs,
			emptyDocuments,
			rank(query: string): Promise<Rankings> {
				const vector = queryVectors.get(sha256Hex(query));
				if (vector === undefined) return Promise.reject(new BakeoffError("QUERY_VECTOR_MISSING", `no ${adapter.name} vector for the query "${query}"; embed the query set with the job`));
				const {ranking, scanMs} = timedRank(indexes, vector, clock);
				scanTimesMs.push(scanMs);
				return Promise.resolve({[retriever]: ranking.slice(0, depth)});
			},
			close: () => Promise.resolve(),
		};
	}
}

export interface OpenDependencies {
	readonly vectorsRoot: string | undefined;
	readonly pinCorpus: (corpusRoot: string) => Promise<CorpusPin>;
	readonly clock: Clock;
}

export async function openBakeoffSession(configuration: BakeoffConfiguration, corpusRoot: string, dependencies: OpenDependencies, depth: number): Promise<BakeoffSession> {
	const started = dependencies.clock();
	const vectors = await AdapterVectors.open(configuration.adapter, dependencies.vectorsRoot, await dependencies.pinCorpus(corpusRoot));
	const session = await vectors.session(configuration, dependencies.clock, depth);
	return {...session, indexBuildMs: dependencies.clock() - started};
}

function describeMode(mode: BakeoffMode): string {
	if (mode.kind === "whole") return "whole documents cut at the model's context";
	if (mode.kind === "chunks") return `${mode.target}-token chunks, documents ranked by their best chunk`;
	return `${mode.target}-token chunks and whole documents fused by RRF k ${BOTH_RRF_K}`;
}

/** An evaluation engine over one configuration's vectors; the MCP does not serve it, so the run times it in process. */
export function bakeoffEngineConfig(configuration: BakeoffConfiguration, depth: number): EngineConfig {
	const {adapter, mode, dimension} = configuration;
	return {
		name: configuration.name,
		description: `Bake-off reference scan (task 2.2): ${adapter.model.repository} through TEI at ${dimension} dimensions, ${describeMode(mode)}`,
		retrievers: ["semantic"],
		embedding: {model: adapter.model.repository, dimension},
		mcp: null,
		open: (corpusRoot) => openBakeoffSession(configuration, corpusRoot, {vectorsRoot: process.env[VECTORS_ROOT_VARIABLE], pinCorpus, clock: performanceClock}, depth),
	};
}

export function bakeoffEngineConfigs(depth: number): EngineConfig[] {
	return bakeoffConfigurations().map((configuration) => bakeoffEngineConfig(configuration, depth));
}

export function resolveBakeoffConfiguration(name: string): BakeoffConfiguration {
	const configuration = bakeoffConfigurations().find((candidate) => candidate.name === name);
	if (configuration === undefined) throw new BakeoffError("UNKNOWN_CONFIGURATION", `no bake-off configuration named "${name}"`);
	return configuration;
}

export const performanceClock: Clock = () => performance.now();
