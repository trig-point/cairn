/*
 * The embed job (task 2.2): for one adapter, chunk the pinned corpus at each target with the
 * model's tokenizer, embed every chunk, every whole document cut at the model's context, and every
 * query, then write the vector sets and a manifest. It runs where the GPU runtime is reachable and
 * refuses a corpus other than the pinned one. A rerun keeps every finished shard and set.
 */
import {readdir, readFile, rm} from "node:fs/promises";
import {join} from "node:path";

import {loadCorpus} from "../src/corpus.ts";
import {formatCorpusCoverageFailures} from "../src/errors.ts";
import {SEARCH_CHUNKER_VERSION} from "../src/search-chunks.ts";

import {adapterDigest, renderTemplate, type EmbeddingAdapter} from "./bakeoff-adapters.ts";
import {BakeoffError} from "./bakeoff-errors.ts";
import {planChunks, planQueries, planWholeDocuments, type CorpusDocument, type Plan, type PlannedInput, type TokenCountService} from "./bakeoff-plan.ts";
import {
	atomicWrite,
	chunkSetName,
	decodeVectors,
	encodeRows,
	encodeVectors,
	fileExists,
	isShardFile,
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
import {assertServesAdapter, type EmbedResult, type NamedText, type TeiInfo} from "./tei-client.ts";

export const CHUNK_TARGETS = [256, 400, 512] as const;

/** D12: the same text through the same runtime and artifact reproduces at this cosine or above. */
export const REPEAT_COSINE_FLOOR = 0.999;

export interface EmbeddingRuntime extends TokenCountService {
	info(): Promise<TeiInfo>;
	embedPassages(inputs: readonly NamedText[]): Promise<EmbedResult>;
	embedQueries(inputs: readonly NamedText[]): Promise<EmbedResult>;
}

export interface EmbedJobOptions {
	readonly adapter: EmbeddingAdapter;
	readonly runtime: EmbeddingRuntime;
	readonly corpusRoot: string;
	/** The pinned corpus manifest digest; any other corpus is refused before anything is embedded. */
	readonly expectedManifestDigest: string;
	readonly queries: readonly EvalQuery[];
	readonly queriesSource: string;
	readonly outDir: string;
	readonly targets: readonly number[];
	readonly pinCorpus: (corpusRoot: string) => Promise<CorpusPin>;
	readonly loadDocuments: (corpusRoot: string) => Promise<CorpusDocument[]>;
	/** Seconds from any fixed origin; only differences are used. */
	readonly clock: () => number;
	readonly now: () => Date;
	readonly log: (line: string) => void;
}

interface SetSpec {
	readonly name: string;
	readonly kind: SetKind;
	readonly targetTokens: number | null;
}

function textHash(text: string): string {
	return sha256Hex(text);
}

function planRows(plan: Plan): VectorRow[] {
	return plan.inputs.map((input) => ({
		name: input.name,
		tokens: input.tokens,
		sha256: textHash(input.text),
		...(input.path === undefined ? {} : {path: input.path}),
		...(input.ordinal === undefined ? {} : {ordinal: input.ordinal}),
		...(input.fullTokens === undefined ? {} : {fullTokens: input.fullTokens}),
		...(input.truncated === undefined ? {} : {truncated: input.truncated}),
	}));
}

export function cosineOf(left: Float32Array, right: Float32Array): number {
	let dot = 0;
	let leftSquares = 0;
	let rightSquares = 0;
	for (let position = 0; position < left.length; position++) {
		dot += left[position] * right[position];
		leftSquares += left[position] * left[position];
		rightSquares += right[position] * right[position];
	}
	const cosine = dot / Math.sqrt(leftSquares * rightSquares);
	return Number.isFinite(cosine) ? cosine : 0;
}

class EmbedJob {
	private readonly options: EmbedJobOptions;
	private readonly adapterDir: string;
	private readonly digest: string;

	constructor(options: EmbedJobOptions) {
		this.options = options;
		this.adapterDir = join(options.outDir, options.adapter.name);
		this.digest = adapterDigest(options.adapter);
	}

	async run(): Promise<AdapterManifest> {
		const {adapter, runtime, corpusRoot} = this.options;
		const pin = await this.options.pinCorpus(corpusRoot);
		if (pin.manifestDigest !== this.options.expectedManifestDigest) {
			throw new BakeoffError("CORPUS_PIN_MISMATCH", `${corpusRoot} has manifest ${pin.manifestDigest}; the job is pinned to ${this.options.expectedManifestDigest}`);
		}
		const info = await runtime.info();
		assertServesAdapter(info, adapter);
		const documents = (await this.options.loadDocuments(corpusRoot)).slice().sort((left, right) => (left.path < right.path ? -1 : left.path > right.path ? 1 : 0));
		if (documents.length !== pin.documentCount) {
			throw new BakeoffError("CORPUS_INCOMPLETE", `the pin counted ${pin.documentCount} documents and ${documents.length} loaded`);
		}
		const specs: SetSpec[] = [
			...this.options.targets.map((target) => ({name: chunkSetName(target), kind: "chunks" as const, targetTokens: target})),
			{name: WHOLE_SET, kind: "whole", targetTokens: null},
			{name: QUERY_SET, kind: "queries", targetTokens: null},
		];
		const setEntries: AdapterManifest["sets"] = [];
		for (const spec of specs) {
			const setManifest = await this.runSet(spec, documents);
			const text = await readFile(join(this.adapterDir, spec.name, SET_FILE));
			setEntries.push({name: spec.name, file: `${spec.name}/${SET_FILE}`, sha256: sha256Hex(new Uint8Array(text))});
			this.options.log(`${adapter.name} ${spec.name}: ${setManifest.rows} inputs, ${setManifest.empty.length} empty skipped, repeat cosine ${setManifest.repeatCosine?.cosine ?? "none"}, ${setManifest.run.wallSeconds.toFixed(1)} s`);
		}
		const manifest: AdapterManifest = {
			schemaVersion: VECTOR_SET_SCHEMA_VERSION,
			adapter: {name: adapter.name, digest: this.digest, definition: adapter},
			runtimeInfo: info,
			corpus: {manifestDigest: pin.manifestDigest, documentCount: pin.documentCount},
			chunkerVersion: SEARCH_CHUNKER_VERSION,
			queries: {source: this.options.queriesSource, digest: querySetDigest(this.options.queries, "all"), count: this.options.queries.length},
			sets: setEntries,
			createdAt: this.options.now().toISOString(),
		};
		await atomicWrite(join(this.adapterDir, MANIFEST_FILE), `${JSON.stringify(manifest, null, "\t")}\n`);
		return manifest;
	}

	private async plan(spec: SetSpec, documents: readonly CorpusDocument[]): Promise<Plan> {
		const {adapter, runtime} = this.options;
		if (spec.kind === "chunks") return planChunks(documents, spec.targetTokens ?? 0, runtime);
		if (spec.kind === "whole") return planWholeDocuments(documents, adapter.contextTokens, runtime);
		return planQueries(this.options.queries.map((query) => ({id: query.id, query: query.query})), (text) => renderTemplate(adapter.queryTemplate, text), runtime);
	}

	private async runSet(spec: SetSpec, documents: readonly CorpusDocument[]): Promise<SetManifest> {
		const {adapter} = this.options;
		const started = this.options.clock();
		const setDir = join(this.adapterDir, spec.name);
		const plan = await this.plan(spec, documents);
		const over = plan.inputs.filter((input) => input.tokens > adapter.contextTokens);
		if (over.length > 0) throw new BakeoffError("INPUT_OVER_CONTEXT", `${over[0].name} has ${over[0].tokens} tokens; ${adapter.name} admits ${adapter.contextTokens} (${over.length} inputs over)`);
		const rows = planRows(plan);
		const rowsText = encodeRows(rows);
		const planDigest = `sha256:${sha256Hex(rowsText)}`;

		const finished = await this.finishedSet(setDir, planDigest);
		if (finished !== null) return finished;

		await atomicWrite(join(setDir, ROWS_FILE), rowsText);
		await this.claimShards(setDir, planDigest);
		const shardCount = Math.ceil(plan.inputs.length / SHARD_ROWS);
		let shardsEmbedded = 0;
		let shardsResumed = 0;
		let firstVector: Float32Array | null = null;
		for (let index = 0; index < shardCount; index++) {
			const slice = plan.inputs.slice(index * SHARD_ROWS, (index + 1) * SHARD_ROWS);
			const path = join(setDir, shardFile(index));
			let vectors: Float32Array[] | null = await this.resumableShard(path, slice.length);
			if (vectors === null) {
				vectors = await this.embedSlice(spec.kind, slice);
				await atomicWrite(path, encodeVectors(vectors, adapter.nativeDimension));
				shardsEmbedded++;
				this.options.log(`${adapter.name} ${spec.name}: shard ${index + 1} of ${shardCount} embedded`);
			} else {
				shardsResumed++;
			}
			if (index === 0) firstVector = vectors[0] ?? null;
		}
		const repeatCosine = await this.repeatCosine(spec.kind, plan.inputs[0], firstVector);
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
		return manifest;
	}

	/** A set whose manifest names this plan and this adapter is done; anything else is redone shard by shard. */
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

	/** A shard of this plan left by an interrupted run is kept when it decodes to the right row count of unit vectors. */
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

	private async embedSlice(kind: SetKind, slice: readonly PlannedInput[]): Promise<Float32Array[]> {
		const named = slice.map((input) => ({name: input.name, text: input.text}));
		const result = kind === "queries" ? await this.options.runtime.embedQueries(named) : await this.options.runtime.embedPassages(named);
		// The plan already set empty documents aside by name, so a blank input here is a planning fault.
		if (result.skippedEmpty.length > 0) throw new BakeoffError("VECTOR_COUNT_MISMATCH", `planned inputs came back skipped as empty: ${result.skippedEmpty.slice(0, 5).join(", ")}`);
		if (result.embedded.length !== slice.length) throw new BakeoffError("VECTOR_COUNT_MISMATCH", `${result.embedded.length} vectors for ${slice.length} inputs starting at ${slice[0].name}`);
		return result.embedded.map((entry, index) => {
			if (entry.name !== slice[index].name) throw new BakeoffError("VECTOR_COUNT_MISMATCH", `vector ${index} is for ${entry.name}, expected ${slice[index].name}`);
			return entry.vector;
		});
	}

	/** Re-embeds the set's first input and compares it with the stored vector (D12). */
	private async repeatCosine(kind: SetKind, first: PlannedInput | undefined, stored: Float32Array | null): Promise<SetManifest["repeatCosine"]> {
		if (first === undefined || stored === null) return null;
		const [again] = await this.embedSlice(kind, [first]);
		const cosine = cosineOf(stored, again);
		if (!(cosine >= REPEAT_COSINE_FLOOR)) throw new BakeoffError("REPEAT_COSINE_LOW", `${first.name} re-embedded at cosine ${cosine}; the floor is ${REPEAT_COSINE_FLOOR}`);
		return {input: first.name, cosine};
	}
}

/** Every document the corpus loader serves, with its raw content; a corpus with unreadable files is refused. */
export async function loadCorpusDocuments(corpusRoot: string): Promise<CorpusDocument[]> {
	const corpus = await loadCorpus({aidbRoot: corpusRoot, forceFresh: true});
	if (corpus.coverageFailures.length > 0) throw new BakeoffError("CORPUS_INCOMPLETE", formatCorpusCoverageFailures(corpus.coverageFailures, corpus.root));
	return corpus.docs.map((doc) => {
		const content = corpus.bodies.get(`${corpus.root}/${doc.path}`);
		if (content === undefined) throw new BakeoffError("CORPUS_INCOMPLETE", `${doc.path} is listed with no loaded body`);
		return {path: doc.path, content};
	});
}

export function runEmbedJob(options: EmbedJobOptions): Promise<AdapterManifest> {
	return new EmbedJob(options).run();
}
