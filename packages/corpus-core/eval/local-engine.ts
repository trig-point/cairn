/*
 * The `local` engine (task 2.4): ranks with a CPU adapter's vector sets through the GPU rig's scan
 * and best-chunk logic (bakeoff-engine.ts), but embeds each query in process with the same CPU
 * adapter, as the `local` tier will. The query embedding and the scan are timed separately. Where
 * the job stored the query's vector, the live one must match it (D12), so a drifted runtime stops.
 */
import {join} from "node:path";

import {truncateAndRenormalize} from "./bakeoff-adapters.ts";
import {cosineOf, CHUNK_TARGETS, REPEAT_COSINE_FLOOR} from "./bakeoff-embed.ts";
import {buildScanIndex, BOTH_RRF_K, modeLabel, performanceClock, timedRank, VECTORS_ROOT_VARIABLE, type BakeoffMode, type Clock} from "./bakeoff-engine.ts";
import {BakeoffError} from "./bakeoff-errors.ts";
import {chunkSetName, loadAdapterManifest, loadVectorSet, QUERY_SET, sha256Hex, WHOLE_SET, type AdapterManifest, type LoadedSet} from "./bakeoff-vectors.ts";
import type {CorpusPin} from "./corpus-pin.ts";
import {pinCorpus} from "./corpus-pin.ts";
import type {EmbeddingProbe, EngineConfig, EngineSession, Rankings, RetrieverName} from "./engine-types.ts";
import {byCodeUnits} from "./inputs.ts";
import {LOCAL_ADAPTERS, localAdapterDigest, type LocalAdapter} from "./local-adapters.ts";
import {assertUnitNorm, LOCAL_MODELS_VARIABLE, openLocalRuntime, type LocalRuntime} from "./local-runtime.ts";

export interface LocalConfiguration {
	readonly name: string;
	readonly adapter: LocalAdapter;
	readonly mode: BakeoffMode;
	readonly dimension: number;
}

export function localConfigurations(adapters: readonly LocalAdapter[] = LOCAL_ADAPTERS): LocalConfiguration[] {
	const modes: BakeoffMode[] = [
		...CHUNK_TARGETS.map((target) => ({kind: "chunks" as const, target})),
		{kind: "whole"},
		...CHUNK_TARGETS.map((target) => ({kind: "both" as const, target})),
	];
	return adapters.flatMap((adapter) => modes.flatMap((mode) => adapter.matryoshkaDimensions.map((dimension) => ({name: `${adapter.name}-${modeLabel(mode)}-d${dimension}`, adapter, mode, dimension}))));
}

export function resolveLocalConfiguration(name: string): LocalConfiguration {
	const configuration = localConfigurations().find((candidate) => candidate.name === name);
	if (configuration === undefined) throw new BakeoffError("UNKNOWN_CONFIGURATION", `no local configuration named "${name}"`);
	return configuration;
}

function setNames(mode: BakeoffMode): string[] {
	if (mode.kind === "chunks") return [chunkSetName(mode.target)];
	if (mode.kind === "whole") return [WHOLE_SET];
	return [chunkSetName(mode.target), WHOLE_SET];
}

/** One local adapter's verified vector sets, loaded once per set. */
export class LocalAdapterVectors {
	readonly adapter: LocalAdapter;
	readonly adapterDir: string;
	readonly manifest: AdapterManifest;
	readonly pin: CorpusPin;
	private readonly digest: string;
	private readonly loaded = new Map<string, Promise<LoadedSet>>();

	private constructor(adapter: LocalAdapter, adapterDir: string, manifest: AdapterManifest, pin: CorpusPin) {
		this.adapter = adapter;
		this.adapterDir = adapterDir;
		this.manifest = manifest;
		this.pin = pin;
		this.digest = localAdapterDigest(adapter);
	}

	/** Refuses vectors made under another adapter digest or from a corpus other than `pin`. */
	static async open(adapter: LocalAdapter, vectorsRoot: string | undefined, pin: CorpusPin): Promise<LocalAdapterVectors> {
		if (vectorsRoot === undefined || vectorsRoot.trim() === "") {
			throw new BakeoffError("VECTORS_ROOT_UNSET", `${VECTORS_ROOT_VARIABLE} must name the directory holding ${adapter.name}/manifest.json`);
		}
		const adapterDir = join(vectorsRoot, adapter.name);
		const manifest = await loadAdapterManifest(adapterDir);
		const digest = localAdapterDigest(adapter);
		if (manifest.adapter.digest !== digest) throw new BakeoffError("MANIFEST_MISMATCH", `${adapterDir} was embedded under adapter ${manifest.adapter.digest}; ${adapter.name} is now ${digest}`);
		if (pin.manifestDigest !== manifest.corpus.manifestDigest) {
			throw new BakeoffError("CORPUS_PIN_MISMATCH", `${pin.root} has manifest ${pin.manifestDigest}; the vectors were embedded from ${manifest.corpus.manifestDigest}`);
		}
		return new LocalAdapterVectors(adapter, adapterDir, manifest, pin);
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
}

export interface LocalSession extends EngineSession {
	/** Each `rank` call's in-process query embedding time, in call order. */
	readonly queryEmbedTimesMs: readonly number[];
	/** Each `rank` call's scan time, in call order. */
	readonly scanTimesMs: readonly number[];
	readonly emptyDocuments: readonly string[];
}

/** Native query vectors the job stored, by query text hash; the live embedding is checked against them. */
function storedQueryVectors(queries: LoadedSet): Map<string, Float32Array> {
	const native = queries.manifest.dimension;
	const byText = new Map<string, Float32Array>();
	queries.rows.forEach((row, index) => byText.set(row.sha256, queries.vectors.subarray(index * native, (index + 1) * native)));
	return byText;
}

export async function openLocalSession(vectors: LocalAdapterVectors, configuration: LocalConfiguration, runtime: LocalRuntime, clock: Clock, depth: number): Promise<LocalSession> {
	const {adapter, mode, dimension} = configuration;
	if (adapter.name !== vectors.adapter.name || runtime.adapter.name !== adapter.name) throw new BakeoffError("UNKNOWN_CONFIGURATION", `${configuration.name} is not over ${vectors.adapter.name} with ${runtime.adapter.name}`);
	if (!adapter.matryoshkaDimensions.includes(dimension)) throw new BakeoffError("INVALID_DIMENSION", `${adapter.name} is not evaluated at ${dimension} dimensions`);
	const sets = await Promise.all(setNames(mode).map((name) => vectors.set(name)));
	const queries = await vectors.set(QUERY_SET);
	const indexes = sets.map((set) => buildScanIndex(set, dimension));
	const stored = storedQueryVectors(queries);
	const emptyDocuments = [...new Set(sets.flatMap((set) => set.manifest.empty.map((entry) => entry.name)))].sort(byCodeUnits);
	const covered = new Set([...indexes.flatMap((index) => index.documents), ...emptyDocuments]);
	const repeat = [...sets, queries].map((set) => set.manifest.repeatCosine).filter((entry) => entry !== null);
	const worst = repeat.reduce<{input: string; cosine: number} | null>((lowest, entry) => (lowest === null || entry.cosine < lowest.cosine ? entry : lowest), null);
	const probe: EmbeddingProbe = {documents: repeat.length, minCosine: worst?.cosine ?? 0, worstDocument: worst?.input ?? "none"};
	const queryEmbedTimesMs: number[] = [];
	const scanTimesMs: number[] = [];
	const retriever: RetrieverName = "semantic";
	return {
		documentCount: vectors.pin.documentCount,
		// Empty documents have no vector by design and are listed by name, so they count as covered.
		embedding: {vectorCount: covered.size, storedDimensions: [dimension], probe},
		queryEmbedTimesMs,
		scanTimesMs,
		emptyDocuments,
		async rank(query: string): Promise<Rankings> {
			const embedStarted = clock();
			const {vector: native} = await runtime.embed("query", "query", query);
			queryEmbedTimesMs.push(clock() - embedStarted);
			const saved = stored.get(sha256Hex(query));
			if (saved !== undefined) {
				const agreement = cosineOf(saved, native);
				if (!(agreement >= REPEAT_COSINE_FLOOR)) throw new BakeoffError("REPEAT_COSINE_LOW", `the query "${query}" embedded at cosine ${agreement} to the job's stored vector; the floor is ${REPEAT_COSINE_FLOOR}`);
			}
			const vector = dimension === native.length ? native : truncateAndRenormalize(native, dimension);
			assertUnitNorm(vector, `the query "${query}" at ${dimension} dimensions`);
			const {ranking, scanMs} = timedRank(indexes, vector, clock);
			scanTimesMs.push(scanMs);
			return {[retriever]: ranking.slice(0, depth)};
		},
		close: () => runtime.close(),
	};
}

export interface LocalOpenDependencies {
	readonly vectorsRoot: string | undefined;
	readonly openRuntime: (adapter: LocalAdapter) => Promise<LocalRuntime>;
	readonly pinCorpus: (corpusRoot: string) => Promise<CorpusPin>;
	readonly clock: Clock;
}

export async function openLocalEngineSession(configuration: LocalConfiguration, corpusRoot: string, dependencies: LocalOpenDependencies, depth: number): Promise<LocalSession> {
	const started = dependencies.clock();
	const vectors = await LocalAdapterVectors.open(configuration.adapter, dependencies.vectorsRoot, await dependencies.pinCorpus(corpusRoot));
	const runtime = await dependencies.openRuntime(configuration.adapter);
	try {
		const session = await openLocalSession(vectors, configuration, runtime, dependencies.clock, depth);
		return {...session, indexBuildMs: dependencies.clock() - started};
	} catch (error) {
		await runtime.close();
		throw error;
	}
}

function describeMode(mode: BakeoffMode): string {
	if (mode.kind === "whole") return "whole documents cut at the adapter's context";
	if (mode.kind === "chunks") return `${mode.target}-token chunks, documents ranked by their best chunk`;
	return `${mode.target}-token chunks and whole documents fused by RRF k ${BOTH_RRF_K}`;
}

/** An evaluation engine over one local configuration; the MCP does not serve it, so the run times it in process. */
export function localEngineConfig(configuration: LocalConfiguration, depth: number): EngineConfig {
	const {adapter, mode, dimension} = configuration;
	return {
		name: configuration.name,
		description: `Local tier (task 2.4): ${adapter.model.repository} in process on the CPU through ${adapter.runtime.name} ${adapter.runtime.version} at ${dimension} dimensions, ${describeMode(mode)}`,
		retrievers: ["semantic"],
		embedding: {model: adapter.model.repository, dimension},
		mcp: null,
		open: (corpusRoot) =>
			openLocalEngineSession(
				configuration,
				corpusRoot,
				{vectorsRoot: process.env[VECTORS_ROOT_VARIABLE], openRuntime: (local) => openLocalRuntime(local, {modelsRoot: process.env[LOCAL_MODELS_VARIABLE]}), pinCorpus, clock: performanceClock},
				depth,
			),
	};
}

export function localEngineConfigs(depth: number): EngineConfig[] {
	return localConfigurations().map((configuration) => localEngineConfig(configuration, depth));
}
