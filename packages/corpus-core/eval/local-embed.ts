/*
 * The `local` embed job (task 2.4): the GPU job's output format (BAKEOFF.md), produced in process
 * by a CPU adapter. It refuses a corpus other than the pinned one before it opens the runtime, and
 * the runtime refuses a wrong artifact before it loads. A chunk target above the adapter's context
 * is skipped and recorded in the manifest, never produced. A rerun keeps every finished shard and
 * set, and the manifest keeps the sets an earlier run finished, so targets can run in separate jobs.
 */
import {readdir, readFile, rm} from "node:fs/promises";
import {join} from "node:path";

import {SEARCH_CHUNKER_VERSION} from "../src/search-chunks.ts";

import {BakeoffError} from "./bakeoff-errors.ts";
import {cosineOf, REPEAT_COSINE_FLOOR} from "./bakeoff-embed.ts";
import {planChunks, planQueries, planWholeDocuments, type CorpusDocument, type Plan, type PlannedInput} from "./bakeoff-plan.ts";
import {renderTemplate} from "./bakeoff-adapters.ts";
import {
	atomicWrite,
	chunkSetName,
	decodeVectors,
	encodeRows,
	encodeVectors,
	fileExists,
	isShardFile,
	loadAdapterManifest,
	MANIFEST_FILE,
	parseSetManifest,
	PLAN_FILE,
	QUERY_SET,
	ROWS_FILE,
	SET_FILE,
	SHARD_ROWS,
	sha256Hex,
	shardFile,
	VECTOR_SET_SCHEMA_VERSION,
	WHOLE_SET,
	type AdapterManifest,
	type SetKind,
	type SetManifest,
	type VectorRow,
} from "./bakeoff-vectors.ts";
import type {CorpusPin} from "./corpus-pin.ts";
import {querySetDigest, type EvalQuery} from "./inputs.ts";
import {localAdapterDigest, type LocalAdapter} from "./local-adapters.ts";
import type {EmbedRole, LocalRuntime, LocalRuntimeInfo} from "./local-runtime.ts";

export interface MachineSample {
	readonly loadAverage: readonly number[];
	readonly maxRssMb: number;
}

export interface LocalEmbedJobOptions {
	readonly adapter: LocalAdapter;
	/** Called only once the corpus matches its pin. */
	readonly openRuntime: () => Promise<LocalRuntime>;
	readonly corpusRoot: string;
	readonly expectedManifestDigest: string;
	readonly queries: readonly EvalQuery[];
	readonly queriesSource: string;
	readonly outDir: string;
	readonly targets: readonly number[];
	readonly notes: readonly string[];
	readonly pinCorpus: (corpusRoot: string) => Promise<CorpusPin>;
	readonly loadDocuments: (corpusRoot: string) => Promise<CorpusDocument[]>;
	/** Seconds from any fixed origin; only differences are used. */
	readonly clock: () => number;
	readonly now: () => Date;
	readonly sampleMachine: () => MachineSample;
	readonly log: (line: string) => void;
}

export interface SkippedTarget {
	readonly target: number;
	readonly contextTokens: number;
	readonly reason: "target-above-context";
}

export interface SetRun {
	readonly name: string;
	readonly kept: boolean;
	readonly wallSeconds: number;
	readonly loadAverageStart: readonly number[];
	readonly loadAverageEnd: readonly number[];
	readonly maxRssMb: number;
}

/** What `runtimeInfo` holds in a local manifest: the loaded runtime, then what this job did and skipped. */
export interface LocalJobRecord extends LocalRuntimeInfo {
	readonly skippedTargets: readonly SkippedTarget[];
	readonly setRuns: readonly SetRun[];
	readonly notes: readonly string[];
}

interface SetSpec {
	readonly name: string;
	readonly kind: SetKind;
	readonly targetTokens: number | null;
}

export function partitionTargets(targets: readonly number[], contextTokens: number): {run: number[]; skipped: SkippedTarget[]} {
	const run: number[] = [];
	const skipped: SkippedTarget[] = [];
	for (const target of targets) {
		if (target > contextTokens) skipped.push({target, contextTokens, reason: "target-above-context"});
		else run.push(target);
	}
	return {run, skipped};
}

function planRows(plan: Plan): VectorRow[] {
	return plan.inputs.map((input) => ({
		name: input.name,
		tokens: input.tokens,
		sha256: sha256Hex(input.text),
		...(input.path === undefined ? {} : {path: input.path}),
		...(input.ordinal === undefined ? {} : {ordinal: input.ordinal}),
		...(input.fullTokens === undefined ? {} : {fullTokens: input.fullTokens}),
		...(input.truncated === undefined ? {} : {truncated: input.truncated}),
	}));
}

class LocalEmbedJob {
	private readonly options: LocalEmbedJobOptions;
	private readonly adapterDir: string;
	private readonly digest: string;
	private runtime: LocalRuntime | null = null;

	constructor(options: LocalEmbedJobOptions) {
		this.options = options;
		this.adapterDir = join(options.outDir, options.adapter.name);
		this.digest = localAdapterDigest(options.adapter);
	}

	async run(): Promise<AdapterManifest> {
		const {adapter, corpusRoot} = this.options;
		const pin = await this.options.pinCorpus(corpusRoot);
		if (pin.manifestDigest !== this.options.expectedManifestDigest) {
			throw new BakeoffError("CORPUS_PIN_MISMATCH", `${corpusRoot} has manifest ${pin.manifestDigest}; the job is pinned to ${this.options.expectedManifestDigest}`);
		}
		const {run: targets, skipped} = partitionTargets(this.options.targets, adapter.contextTokens);
		for (const entry of skipped) this.options.log(`${adapter.name} chunks-${entry.target}: skipped, above the ${entry.contextTokens}-token context`);
		const runtime = await this.options.openRuntime();
		this.runtime = runtime;
		try {
			const documents = (await this.options.loadDocuments(corpusRoot)).slice().sort((left, right) => (left.path < right.path ? -1 : left.path > right.path ? 1 : 0));
			if (documents.length !== pin.documentCount) {
				throw new BakeoffError("CORPUS_INCOMPLETE", `the pin counted ${pin.documentCount} documents and ${documents.length} loaded`);
			}
			const specs: SetSpec[] = [
				...targets.map((target) => ({name: chunkSetName(target), kind: "chunks" as const, targetTokens: target})),
				{name: WHOLE_SET, kind: "whole", targetTokens: null},
				{name: QUERY_SET, kind: "queries", targetTokens: null},
			];
			const queriesDigest = querySetDigest(this.options.queries, "all");
			const earlier = await this.earlierSets(pin.manifestDigest, queriesDigest, new Set(specs.map((spec) => spec.name)));
			const setEntries: AdapterManifest["sets"] = [];
			const setRuns: SetRun[] = [];
			for (const spec of specs) {
				const before = this.options.sampleMachine();
				const started = this.options.clock();
				const {manifest: setManifest, kept} = await this.runSet(spec, documents);
				const after = this.options.sampleMachine();
				setRuns.push({name: spec.name, kept, wallSeconds: this.options.clock() - started, loadAverageStart: before.loadAverage, loadAverageEnd: after.loadAverage, maxRssMb: after.maxRssMb});
				const text = await readFile(join(this.adapterDir, spec.name, SET_FILE));
				setEntries.push({name: spec.name, file: `${spec.name}/${SET_FILE}`, sha256: sha256Hex(new Uint8Array(text))});
				this.options.log(`${adapter.name} ${spec.name}: ${setManifest.rows} inputs, ${setManifest.empty.length} empty skipped, repeat cosine ${setManifest.repeatCosine?.cosine ?? "none"}, ${setManifest.run.wallSeconds.toFixed(1)} s`);
			}
			const record: LocalJobRecord = {...runtime.info, skippedTargets: skipped, setRuns, notes: this.options.notes};
			const manifest: AdapterManifest = {
				schemaVersion: VECTOR_SET_SCHEMA_VERSION,
				adapter: {name: adapter.name, digest: this.digest, definition: adapter},
				runtimeInfo: record,
				corpus: {manifestDigest: pin.manifestDigest, documentCount: pin.documentCount},
				chunkerVersion: SEARCH_CHUNKER_VERSION,
				queries: {source: this.options.queriesSource, digest: queriesDigest, count: this.options.queries.length},
				sets: [...earlier, ...setEntries].sort((left, right) => (left.name < right.name ? -1 : left.name > right.name ? 1 : 0)),
				createdAt: this.options.now().toISOString(),
			};
			await atomicWrite(join(this.adapterDir, MANIFEST_FILE), `${JSON.stringify(manifest, null, "\t")}\n`);
			return manifest;
		} finally {
			await runtime.close();
		}
	}

	/** Sets an earlier job finished under the same adapter, corpus and queries, whose files still hash as recorded. */
	private async earlierSets(corpusDigest: string, queriesDigest: string, rerun: ReadonlySet<string>): Promise<AdapterManifest["sets"]> {
		if (!(await fileExists(join(this.adapterDir, MANIFEST_FILE)))) return [];
		const previous = await loadAdapterManifest(this.adapterDir);
		const sameInputs = previous.adapter.digest === this.digest && previous.corpus.manifestDigest === corpusDigest && previous.queries.digest === queriesDigest && previous.chunkerVersion === SEARCH_CHUNKER_VERSION;
		if (!sameInputs) return [];
		const kept: AdapterManifest["sets"] = [];
		for (const entry of previous.sets) {
			if (rerun.has(entry.name)) continue;
			const path = join(this.adapterDir, entry.file);
			if ((await fileExists(path)) && sha256Hex(new Uint8Array(await readFile(path))) === entry.sha256) kept.push(entry);
		}
		return kept;
	}

	private plan(spec: SetSpec, documents: readonly CorpusDocument[], runtime: LocalRuntime): Promise<Plan> {
		const {adapter} = this.options;
		if (spec.kind === "chunks") return planChunks(documents, spec.targetTokens ?? 0, runtime.passageCounter);
		if (spec.kind === "whole") return planWholeDocuments(documents, adapter.contextTokens, runtime.passageCounter);
		return planQueries(this.options.queries.map((query) => ({id: query.id, query: query.query})), (text) => renderTemplate(adapter.queryTemplate, text), runtime.renderedCounter);
	}

	private activeRuntime(): LocalRuntime {
		if (this.runtime === null) throw new BakeoffError("RUNTIME_MISMATCH", "the runtime is not open");
		return this.runtime;
	}

	private async runSet(spec: SetSpec, documents: readonly CorpusDocument[]): Promise<{manifest: SetManifest; kept: boolean}> {
		const {adapter} = this.options;
		const runtime = this.activeRuntime();
		const started = this.options.clock();
		const setDir = join(this.adapterDir, spec.name);
		const plan = await this.plan(spec, documents, runtime);
		const over = plan.inputs.filter((input) => input.tokens > adapter.contextTokens);
		if (over.length > 0) throw new BakeoffError("INPUT_OVER_CONTEXT", `${over[0].name} has ${over[0].tokens} tokens; ${adapter.name} admits ${adapter.contextTokens} (${over.length} inputs over)`);
		const rows = planRows(plan);
		const rowsText = encodeRows(rows);
		const planDigest = `sha256:${sha256Hex(rowsText)}`;

		const finished = await this.finishedSet(setDir, planDigest);
		if (finished !== null) return {manifest: finished, kept: true};

		await atomicWrite(join(setDir, ROWS_FILE), rowsText);
		await this.claimShards(setDir, planDigest);
		const role: EmbedRole = spec.kind === "queries" ? "query" : "passage";
		const shardCount = Math.ceil(plan.inputs.length / SHARD_ROWS);
		let shardsEmbedded = 0;
		let shardsResumed = 0;
		let firstVector: Float32Array | null = null;
		for (let index = 0; index < shardCount; index++) {
			const slice = plan.inputs.slice(index * SHARD_ROWS, (index + 1) * SHARD_ROWS);
			const path = join(setDir, shardFile(index));
			let vectors = await this.resumableShard(path, slice.length);
			if (vectors === null) {
				vectors = await this.embedSlice(role, slice);
				await atomicWrite(path, encodeVectors(vectors, adapter.nativeDimension));
				shardsEmbedded++;
				this.options.log(`${adapter.name} ${spec.name}: shard ${index + 1} of ${shardCount} embedded, ${(this.options.clock() - started).toFixed(0)} s so far`);
			} else {
				shardsResumed++;
			}
			if (index === 0) firstVector = vectors[0] ?? null;
		}
		const repeatCosine = await this.repeatCosine(role, plan.inputs[0], firstVector);
		const files = [];
		const paths = [ROWS_FILE];
		for (let index = 0; index < shardCount; index++) paths.push(shardFile(index));
		for (const path of paths) {
			const bytes = new Uint8Array(await readFile(join(setDir, path)));
			files.push({path, sha256: sha256Hex(bytes), bytes: bytes.byteLength});
		}
		const manifest: SetManifest = {
			schemaVersion: VECTOR_SET_SCHEMA_VERSION,
			name: spec.name,
			kind: spec.kind,
			targetTokens: spec.targetTokens,
			adapterDigest: this.digest,
			planDigest,
			rows: rows.length,
			dimension: adapter.nativeDimension,
			shardRows: SHARD_ROWS,
			documents: new Set(plan.inputs.map((input) => input.path ?? input.name)).size,
			empty: [...plan.empty],
			truncated: plan.inputs.filter((input) => input.truncated === true).length,
			tokens: {total: plan.inputs.reduce((total, input) => total + input.tokens, 0), max: plan.inputs.reduce((max, input) => Math.max(max, input.tokens), 0)},
			chunkingPasses: plan.passes,
			repeatCosine,
			run: {wallSeconds: this.options.clock() - started, shardsEmbedded, shardsResumed},
			files,
		};
		await atomicWrite(join(setDir, SET_FILE), `${JSON.stringify(manifest, null, "\t")}\n`);
		return {manifest, kept: false};
	}

	private async finishedSet(setDir: string, planDigest: string): Promise<SetManifest | null> {
		const path = join(setDir, SET_FILE);
		if (!(await fileExists(path))) return null;
		const manifest = parseSetManifest(await readFile(path, "utf8"), path);
		if (manifest.planDigest !== planDigest || manifest.adapterDigest !== this.digest) return null;
		for (const file of manifest.files) {
			const filePath = join(setDir, file.path);
			if (!(await fileExists(filePath)) || sha256Hex(new Uint8Array(await readFile(filePath))) !== file.sha256) return null;
		}
		this.options.log(`${this.options.adapter.name} ${manifest.name}: already complete, kept`);
		return manifest;
	}

	/**
	 * Leftover shards belong to this run only when the plan file written before them names this plan
	 * and adapter; otherwise they are removed, since a full shard decodes cleanly whatever inputs made it.
	 */
	private async claimShards(setDir: string, planDigest: string): Promise<void> {
		const identity = `${JSON.stringify({planDigest, adapterDigest: this.digest})}\n`;
		const planPath = join(setDir, PLAN_FILE);
		if ((await fileExists(planPath)) && (await readFile(planPath, "utf8")) === identity) return;
		const stale = (await readdir(setDir)).filter(isShardFile);
		for (const name of stale) await rm(join(setDir, name));
		if (stale.length > 0) this.options.log(`${this.options.adapter.name}: removed ${stale.length} shards left by another plan in ${setDir}`);
		await atomicWrite(planPath, identity);
	}

	private async resumableShard(path: string, rows: number): Promise<Float32Array[] | null> {
		if (!(await fileExists(path))) return null;
		const dimension = this.options.adapter.nativeDimension;
		try {
			const packed = decodeVectors(new Uint8Array(await readFile(path)), rows, dimension, path);
			const vectors: Float32Array[] = [];
			for (let row = 0; row < rows; row++) vectors.push(packed.slice(row * dimension, (row + 1) * dimension));
			return vectors;
		} catch (error) {
			if (error instanceof BakeoffError) return null;
			throw error;
		}
	}

	private async embedSlice(role: EmbedRole, slice: readonly PlannedInput[]): Promise<Float32Array[]> {
		const runtime = this.activeRuntime();
		const vectors: Float32Array[] = [];
		for (const input of slice) {
			const embedded = await runtime.embed(role, input.name, input.text);
			if (embedded.tokens !== input.tokens) throw new BakeoffError("VECTOR_COUNT_MISMATCH", `${input.name} was planned at ${input.tokens} tokens and embedded at ${embedded.tokens}`);
			vectors.push(embedded.vector);
		}
		return vectors;
	}

	/** D12: re-embeds the set's first input and refuses a cosine below the floor. */
	private async repeatCosine(role: EmbedRole, first: PlannedInput | undefined, stored: Float32Array | null): Promise<SetManifest["repeatCosine"]> {
		if (first === undefined || stored === null) return null;
		const [again] = await this.embedSlice(role, [first]);
		const cosine = cosineOf(stored, again);
		if (!(cosine >= REPEAT_COSINE_FLOOR)) throw new BakeoffError("REPEAT_COSINE_LOW", `${first.name} re-embedded at cosine ${cosine}; the floor is ${REPEAT_COSINE_FLOOR}`);
		return {input: first.name, cosine};
	}
}

export function runLocalEmbedJob(options: LocalEmbedJobOptions): Promise<AdapterManifest> {
	return new LocalEmbedJob(options).run();
}
