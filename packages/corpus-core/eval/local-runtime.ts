/*
 * The in-process CPU runtime behind a `local` adapter (task 2.4). It checks every artifact file's
 * SHA-256 before loading anything, refuses a runtime or tokenizer library other than the pinned
 * version, renders the role's template, refuses an input over the adapter's context, pools as the
 * adapter says, and returns only finite unit vectors.
 *
 * onnxruntime-node is imported dynamically, when a runtime opens. corpus-core also resolves
 * fastembed's onnxruntime-node 1.21, and a process holding both aborts at exit (exit 134 or 139,
 * "mutex lock failed"), so no process may load this one unless it embeds locally.
 */
import {createHash} from "node:crypto";
import {createReadStream} from "node:fs";
import {readFile, stat} from "node:fs/promises";
import {createRequire} from "node:module";
import {dirname, join} from "node:path";

import {renderTemplate, UNIT_NORM_TOLERANCE, vectorNorm} from "./bakeoff-adapters.ts";
import {BakeoffError} from "./bakeoff-errors.ts";
import type {TokenCountService} from "./bakeoff-plan.ts";
import type {LocalAdapter} from "./local-adapters.ts";

/** Names the directory holding `<repository>/<revision>/<file>` for every local adapter. */
export const LOCAL_MODELS_VARIABLE = "CAIRN_LOCAL_MODELS";

export type EmbedRole = "query" | "passage";

export interface FeedTensor {
	readonly type: "int64" | "float32";
	readonly data: BigInt64Array | Float32Array;
	readonly dims: readonly number[];
}

export interface OutputTensor {
	readonly data: unknown;
	readonly dims: readonly number[];
}

export interface InferenceBackend {
	readonly inputNames: readonly string[];
	run(feeds: Readonly<Record<string, FeedTensor>>): Promise<Readonly<Record<string, OutputTensor>>>;
	release(): Promise<void>;
}

export interface TokenizerBackend {
	/** Token ids with the tokenizer's special tokens added. */
	encode(text: string): readonly number[];
}

export interface LocalBackends {
	readonly tokenizer: TokenizerBackend;
	readonly inference: InferenceBackend;
	/** What the loaded libraries report, compared with the pins before anything is embedded. */
	readonly runtimeVersion: string;
	readonly tokenizerLibraryVersion: string;
}

export interface BackendOptions {
	/** onnxruntime's intra-op thread count; undefined keeps its default. */
	readonly intraOpThreads: number | undefined;
}

export type BackendLoader = (adapter: LocalAdapter, modelDir: string, options: BackendOptions) => Promise<LocalBackends>;

export interface LocalRuntimeInfo {
	readonly runtime: string;
	readonly version: string;
	readonly executionProvider: string;
	readonly tokenizerLibrary: {readonly name: string; readonly version: string};
	readonly intraOpThreads: number | "default";
	readonly passageBatchSize: number;
	/** The artifact files whose SHA-256 matched the adapter, by path. */
	readonly verifiedFiles: readonly string[];
}

export function modelDirectory(modelsRoot: string, adapter: LocalAdapter): string {
	return join(modelsRoot, adapter.model.repository, adapter.model.revision);
}

async function fileSha256(path: string): Promise<string> {
	const hash = createHash("sha256");
	for await (const chunk of createReadStream(path)) hash.update(chunk as Buffer);
	return hash.digest("hex");
}

/** Every pinned file must exist and hash to its pin; a refusal names the file. Runs before any load. */
export async function verifyArtifact(adapter: LocalAdapter, modelDir: string): Promise<string[]> {
	const verified: string[] = [];
	for (const [file, expected] of Object.entries(adapter.model.files)) {
		const path = join(modelDir, file);
		try {
			await stat(path);
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === "ENOENT") {
				throw new BakeoffError("ARTIFACT_MISSING", `${adapter.model.repository}@${adapter.model.revision} ${file} is not at ${path}`);
			}
			throw error;
		}
		const actual = await fileSha256(path);
		if (actual !== expected) {
			throw new BakeoffError("ARTIFACT_MISMATCH", `${adapter.model.repository}@${adapter.model.revision} ${file} has SHA-256 ${actual}; ${adapter.name} pins ${expected}`);
		}
		verified.push(file);
	}
	return verified;
}

/** The inputs a decoder or encoder export takes for one sequence; an input the adapter cannot fill is refused. */
export function buildFeeds(inputNames: readonly string[], ids: readonly number[], emptyCache: LocalAdapter["onnx"]["emptyCache"]): Record<string, FeedTensor> {
	const sequence = (values: (position: number) => number): FeedTensor => ({type: "int64", data: BigInt64Array.from(ids, (_, position) => BigInt(values(position))), dims: [1, ids.length]});
	const feeds = Object.create(null) as Record<string, FeedTensor>;
	for (const name of inputNames) {
		if (name === "input_ids") feeds[name] = sequence((position) => ids[position]);
		else if (name === "attention_mask") feeds[name] = sequence(() => 1);
		else if (name === "token_type_ids") feeds[name] = sequence(() => 0);
		else if (name === "position_ids") feeds[name] = sequence((position) => position);
		else if (name.startsWith("past_key_values.") && emptyCache !== null) feeds[name] = {type: "float32", data: new Float32Array(0), dims: [1, emptyCache.heads, 0, emptyCache.headDimension]};
		else throw new BakeoffError("RUNTIME_MISMATCH", `the export takes an input "${name}" the adapter does not fill`);
	}
	return feeds;
}

/** The adapter's pooling over one sequence's outputs, at the native dimension. */
export function poolOutput(adapter: LocalAdapter, outputs: Readonly<Record<string, OutputTensor>>, name: string): Float32Array {
	const output = outputs[adapter.onnx.output];
	if (output === undefined || !(output.data instanceof Float32Array)) throw new BakeoffError("RUNTIME_MISMATCH", `the export returned no float32 ${adapter.onnx.output} for ${name}`);
	const width = output.dims[output.dims.length - 1];
	if (width !== adapter.nativeDimension) throw new BakeoffError("VECTOR_DIMENSION_MISMATCH", `${name}: ${adapter.onnx.output} has width ${width}; ${adapter.name} is ${adapter.nativeDimension}`);
	if (adapter.pooling === "model-output") return output.data.slice(0, width);
	const length = output.dims[1];
	const row = adapter.pooling === "cls" ? 0 : length - 1;
	return output.data.slice(row * width, (row + 1) * width);
}

/** D3, D12: refuse a vector whose length is off by more than the tolerance. */
export function assertUnitNorm(vector: Float32Array, name: string): void {
	const norm = vectorNorm(vector);
	if (!(Math.abs(norm - 1) <= UNIT_NORM_TOLERANCE)) throw new BakeoffError("VECTOR_NOT_UNIT", `${name} has norm ${norm} after normalization`);
}

/** L2-normalizes a pooled vector, refusing non-finite or zero vectors by input name. */
export function finishVector(raw: Float32Array, name: string): Float32Array {
	if (!raw.every((component) => Number.isFinite(component))) throw new BakeoffError("VECTOR_NOT_FINITE", `${name} has a non-finite component`);
	const norm = vectorNorm(raw);
	if (!(norm > 0)) throw new BakeoffError("ZERO_VECTOR", `${name} pooled to a zero vector`);
	const vector = raw.map((component) => component / norm);
	assertUnitNorm(vector, name);
	return vector;
}

export interface EmbeddedInput {
	readonly vector: Float32Array;
	readonly tokens: number;
}

export class LocalRuntime {
	readonly adapter: LocalAdapter;
	readonly info: LocalRuntimeInfo;
	/** Counts what a passage embeds: the passage template around the text. */
	readonly passageCounter: TokenCountService;
	/** Counts text as given; `planQueries` renders the query template before counting. */
	readonly renderedCounter: TokenCountService;
	private readonly backends: LocalBackends;

	constructor(adapter: LocalAdapter, backends: LocalBackends, info: LocalRuntimeInfo) {
		this.adapter = adapter;
		this.backends = backends;
		this.info = info;
		this.passageCounter = {countTokens: (texts) => Promise.resolve(texts.map((text) => this.count(renderTemplate(adapter.passageTemplate, text))))};
		this.renderedCounter = {countTokens: (texts) => Promise.resolve(texts.map((text) => this.count(text)))};
	}

	private count(text: string): number {
		return this.backends.tokenizer.encode(text).length;
	}

	async embed(role: EmbedRole, name: string, text: string): Promise<EmbeddedInput> {
		const template = role === "query" ? this.adapter.queryTemplate : this.adapter.passageTemplate;
		const ids = this.backends.tokenizer.encode(renderTemplate(template, text));
		if (ids.length > this.adapter.contextTokens) {
			throw new BakeoffError("INPUT_OVER_CONTEXT", `${name} has ${ids.length} tokens; ${this.adapter.name} admits ${this.adapter.contextTokens}`);
		}
		const outputs = await this.backends.inference.run(buildFeeds(this.backends.inference.inputNames, ids, this.adapter.onnx.emptyCache));
		return {vector: finishVector(poolOutput(this.adapter, outputs, name), name), tokens: ids.length};
	}

	close(): Promise<void> {
		return this.backends.inference.release();
	}
}

export interface OpenLocalRuntimeOptions {
	readonly modelsRoot: string | undefined;
	readonly intraOpThreads?: number;
	readonly loadBackends?: BackendLoader;
}

/** Verifies the artifact, then loads it; the runtime and tokenizer library must report their pinned versions. */
export async function openLocalRuntime(adapter: LocalAdapter, options: OpenLocalRuntimeOptions): Promise<LocalRuntime> {
	if (options.modelsRoot === undefined || options.modelsRoot.trim() === "") {
		throw new BakeoffError("ARTIFACT_MISSING", `${LOCAL_MODELS_VARIABLE} must name the directory holding ${adapter.model.repository}/${adapter.model.revision}`);
	}
	const modelDir = modelDirectory(options.modelsRoot, adapter);
	const verifiedFiles = await verifyArtifact(adapter, modelDir);
	const backends = await (options.loadBackends ?? loadOnnxBackends)(adapter, modelDir, {intraOpThreads: options.intraOpThreads});
	const pinned = adapter.runtime;
	if (backends.runtimeVersion !== pinned.version || backends.tokenizerLibraryVersion !== pinned.tokenizerLibrary.version) {
		await backends.inference.release();
		throw new BakeoffError(
			"RUNTIME_MISMATCH",
			`loaded ${pinned.name} ${backends.runtimeVersion} and ${pinned.tokenizerLibrary.name} ${backends.tokenizerLibraryVersion}; ${adapter.name} pins ${pinned.version} and ${pinned.tokenizerLibrary.version}`,
		);
	}
	return new LocalRuntime(adapter, backends, {
		runtime: pinned.name,
		version: backends.runtimeVersion,
		executionProvider: pinned.executionProvider,
		tokenizerLibrary: {name: pinned.tokenizerLibrary.name, version: backends.tokenizerLibraryVersion},
		intraOpThreads: options.intraOpThreads ?? "default",
		passageBatchSize: pinned.passageBatchSize,
		verifiedFiles,
	});
}

function packageVersion(entryPoint: string): Promise<string> {
	// The tokenizer package's export map hides package.json, so read it beside the resolved entry point.
	return readFile(join(dirname(dirname(entryPoint)), "package.json"), "utf8").then((text) => (JSON.parse(text) as {version: string}).version);
}

/** The real backends: onnxruntime-node on the CPU provider and the artifact's own tokenizer. */
export async function loadOnnxBackends(adapter: LocalAdapter, modelDir: string, options: BackendOptions): Promise<LocalBackends> {
	const ort = await import("onnxruntime-node");
	const {Tokenizer} = await import("@huggingface/tokenizers");
	const [tokenizerJson, tokenizerConfig] = await Promise.all([readFile(join(modelDir, adapter.tokenizer.file), "utf8"), readFile(join(modelDir, adapter.tokenizer.configFile), "utf8")]);
	const tokenizer = new Tokenizer(JSON.parse(tokenizerJson) as object, JSON.parse(tokenizerConfig) as object);
	const session = await ort.InferenceSession.create(join(modelDir, adapter.onnx.file), {
		executionProviders: [adapter.runtime.executionProvider],
		...(options.intraOpThreads === undefined ? {} : {intraOpNumThreads: options.intraOpThreads}),
	});
	return {
		tokenizer: {encode: (text) => tokenizer.encode(text, {add_special_tokens: adapter.tokenizer.addSpecialTokens}).ids},
		inference: {
			inputNames: session.inputNames,
			async run(feeds) {
				const tensors = Object.fromEntries(Object.entries(feeds).map(([name, feed]) => [name, new ort.Tensor(feed.type, feed.data, [...feed.dims])]));
				const outputs = await session.run(tensors);
				return Object.fromEntries(Object.entries(outputs).map(([name, tensor]) => [name, {data: tensor.data, dims: tensor.dims}]));
			},
			release: () => session.release(),
		},
		runtimeVersion: ort.env.versions.node ?? "unknown",
		tokenizerLibraryVersion: await packageVersion(createRequire(import.meta.url).resolve("@huggingface/tokenizers")),
	};
}
