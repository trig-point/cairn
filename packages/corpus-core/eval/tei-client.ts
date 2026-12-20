/*
 * A client for text-embeddings-inference (TEI), the runtime task 2.1 chose for the `gpu-node`
 * tier. It sends batches of the adapter's client batch size with one request in flight, never asks
 * the runtime to truncate, and checks every vector it gets back: count, native dimension, finite
 * values and unit norm. Empty or whitespace-only inputs never reach the runtime (it refuses them)
 * and are returned by name, so a caller cannot lose one silently.
 */
import {z} from "zod";

import {UNIT_NORM_TOLERANCE, renderTemplate, vectorNorm, type EmbeddingAdapter} from "./bakeoff-adapters.ts";
import {BakeoffError} from "./bakeoff-errors.ts";

const infoSchema = z.object({
	model_id: z.string(),
	model_sha: z.string().nullable(),
	model_dtype: z.string(),
	model_type: z.object({embedding: z.object({pooling: z.string()})}),
	max_input_length: z.number().int(),
	max_batch_tokens: z.number().int(),
	max_client_batch_size: z.number().int(),
	version: z.string(),
	sha: z.string().nullable(),
});

export type TeiInfo = z.infer<typeof infoSchema>;

const tokenizeSchema = z.array(z.array(z.object({id: z.number().int(), special: z.boolean()})));

export interface NamedText {
	/** Names the input in every refusal and in the skipped list: a path and ordinal, or a query id. */
	readonly name: string;
	readonly text: string;
}

export interface EmbeddedText {
	readonly name: string;
	readonly vector: Float32Array;
}

export interface EmbedResult {
	readonly embedded: readonly EmbeddedText[];
	/** Inputs that were empty or whitespace only, in input order. */
	readonly skippedEmpty: readonly string[];
}

export interface TeiClientOptions {
	readonly baseUrl: string;
	readonly adapter: EmbeddingAdapter;
	/** Attempts per request for a refused connection, 429 or 5xx; any other status fails at once. */
	readonly maxAttempts: number;
	readonly sleep: (ms: number) => Promise<void>;
	/** Production bound on one request; a whole-document batch of a 4B model takes seconds. */
	readonly requestTimeoutMs?: number;
}

const DEFAULT_REQUEST_TIMEOUT_MS = 10 * 60_000;
const RETRY_BASE_MS = 1_000;

function isRetryableStatus(status: number): boolean {
	return status === 429 || status >= 500;
}

export function isBlank(text: string): boolean {
	return text.trim().length === 0;
}

/** Checks one returned vector against the adapter; every refusal names the input it belongs to. */
export function validateVector(name: string, raw: unknown, nativeDimension: number): Float32Array {
	if (!Array.isArray(raw)) throw new BakeoffError("TEI_RESPONSE_INVALID", `${name}: the vector is not an array`);
	if (raw.length !== nativeDimension) throw new BakeoffError("VECTOR_DIMENSION_MISMATCH", `${name}: ${raw.length} dimensions, the adapter's native dimension is ${nativeDimension}`);
	const vector = new Float32Array(nativeDimension);
	for (let position = 0; position < nativeDimension; position++) {
		const component: unknown = raw[position];
		if (typeof component !== "number" || !Number.isFinite(component)) {
			throw new BakeoffError("VECTOR_NOT_FINITE", `${name}: component ${position} is ${String(component)}`);
		}
		vector[position] = component;
	}
	const norm = vectorNorm(vector);
	if (norm === 0) throw new BakeoffError("ZERO_VECTOR", `${name}: every component is zero`);
	if (Math.abs(norm - 1) > UNIT_NORM_TOLERANCE) throw new BakeoffError("VECTOR_NOT_UNIT", `${name}: norm ${norm}, off unit length by more than ${UNIT_NORM_TOLERANCE}`);
	return vector;
}

/** The runtime must be the one the adapter pins, serving the pinned model, and admit the adapter's context. */
export function assertServesAdapter(info: TeiInfo, adapter: EmbeddingAdapter): void {
	const expected: readonly [string, unknown, unknown][] = [
		["model_id", info.model_id, adapter.model.repository],
		["model_sha", info.model_sha, adapter.model.revision],
		["model_dtype", info.model_dtype, adapter.runtime.dtype],
		["pooling", info.model_type.embedding.pooling, adapter.pooling.replace("-", "_")],
		["version", info.version, adapter.runtime.version],
		["sha", info.sha, adapter.runtime.sha],
		["max_batch_tokens", info.max_batch_tokens, adapter.runtime.maxBatchTokens],
	];
	const wrong = expected.filter(([, actual, wanted]) => actual !== wanted).map(([field, actual, wanted]) => `${field} is ${JSON.stringify(actual)}, the adapter pins ${JSON.stringify(wanted)}`);
	if (info.max_client_batch_size < adapter.runtime.clientBatchSize) {
		wrong.push(`max_client_batch_size is ${info.max_client_batch_size}, below the adapter's batch of ${adapter.runtime.clientBatchSize}`);
	}
	if (info.max_input_length < adapter.contextTokens) wrong.push(`max_input_length is ${info.max_input_length}, below the adapter's context of ${adapter.contextTokens}`);
	if (wrong.length > 0) throw new BakeoffError("RUNTIME_MISMATCH", `${adapter.name}: ${wrong.join("; ")}`);
}

export class TeiClient {
	private readonly options: TeiClientOptions;
	private tail: Promise<unknown> = Promise.resolve();

	constructor(options: TeiClientOptions) {
		if (!Number.isInteger(options.maxAttempts) || options.maxAttempts < 1) throw new BakeoffError("INVALID_ARGUMENTS", "maxAttempts must be a positive integer");
		this.options = options;
	}

	async info(): Promise<TeiInfo> {
		const parsed = infoSchema.safeParse(await this.request("GET", "/info", undefined));
		if (!parsed.success) throw new BakeoffError("TEI_RESPONSE_INVALID", `/info: ${parsed.error.issues.map((issue) => `${issue.path.join(".")}: ${issue.message}`).join("; ")}`);
		return parsed.data;
	}

	/** Token counts from the runtime's own tokenizer, special tokens included; an empty text counts 0 without a request. */
	async countTokens(texts: readonly string[]): Promise<number[]> {
		const counts = new Array<number>(texts.length).fill(0);
		const pending = texts.map((text, index) => ({text, index})).filter((entry) => entry.text.length > 0);
		for (let start = 0; start < pending.length; start += this.options.adapter.runtime.clientBatchSize) {
			const batch = pending.slice(start, start + this.options.adapter.runtime.clientBatchSize);
			const reply = tokenizeSchema.safeParse(await this.request("POST", "/tokenize", {inputs: batch.map((entry) => entry.text), add_special_tokens: this.options.adapter.tokenizer.addSpecialTokens}));
			if (!reply.success || reply.data.length !== batch.length) {
				throw new BakeoffError("TEI_RESPONSE_INVALID", `/tokenize answered ${reply.success ? `${reply.data.length} token lists` : "a malformed body"} for ${batch.length} inputs`);
			}
			batch.forEach((entry, position) => (counts[entry.index] = reply.data[position].length));
		}
		return counts;
	}

	embedPassages(inputs: readonly NamedText[]): Promise<EmbedResult> {
		return this.embed(inputs, this.options.adapter.passageTemplate);
	}

	embedQueries(inputs: readonly NamedText[]): Promise<EmbedResult> {
		return this.embed(inputs, this.options.adapter.queryTemplate);
	}

	private async embed(inputs: readonly NamedText[], template: string): Promise<EmbedResult> {
		const skippedEmpty = inputs.filter((input) => isBlank(input.text)).map((input) => input.name);
		const sendable = inputs.filter((input) => !isBlank(input.text));
		const embedded: EmbeddedText[] = [];
		const batchSize = this.options.adapter.runtime.clientBatchSize;
		for (let start = 0; start < sendable.length; start += batchSize) {
			const batch = sendable.slice(start, start + batchSize);
			const reply = await this.request("POST", "/embed", {inputs: batch.map((input) => renderTemplate(template, input.text)), normalize: true, truncate: false});
			if (!Array.isArray(reply)) throw new BakeoffError("TEI_RESPONSE_INVALID", `/embed answered a non-array for ${batch[0].name} and ${batch.length - 1} more`);
			if (reply.length !== batch.length) {
				throw new BakeoffError("VECTOR_COUNT_MISMATCH", `/embed answered ${reply.length} vectors for ${batch.length} inputs starting at ${batch[0].name}`);
			}
			batch.forEach((input, position) => embedded.push({name: input.name, vector: validateVector(input.name, reply[position], this.options.adapter.nativeDimension)}));
		}
		return {embedded, skippedEmpty};
	}

	/** One request in flight: each call waits for the previous one to settle. */
	private request(method: "GET" | "POST", path: string, body: unknown): Promise<unknown> {
		const run = this.tail.then(() => this.send(method, path, body));
		this.tail = run.catch(() => undefined);
		return run;
	}

	private async send(method: "GET" | "POST", path: string, body: unknown): Promise<unknown> {
		let lastFailure = "";
		for (let attempt = 1; attempt <= this.options.maxAttempts; attempt++) {
			if (attempt > 1) await this.options.sleep(RETRY_BASE_MS * (attempt - 1));
			let response: Response;
			try {
				response = await fetch(`${this.options.baseUrl}${path}`, {
					method,
					headers: body === undefined ? {} : {"content-type": "application/json"},
					body: body === undefined ? undefined : JSON.stringify(body),
					signal: AbortSignal.timeout(this.options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS),
				});
			} catch (error) {
				lastFailure = (error as Error).message;
				continue;
			}
			const text = await response.text();
			if (response.ok) {
				try {
					return JSON.parse(text) as unknown;
				} catch {
					throw new BakeoffError("TEI_RESPONSE_INVALID", `${method} ${path} answered ${response.status} with a body that is not JSON`);
				}
			}
			lastFailure = `HTTP ${response.status}: ${text.slice(0, 300)}`;
			if (!isRetryableStatus(response.status)) throw new BakeoffError("TEI_HTTP_ERROR", `${method} ${path} ${lastFailure}`);
		}
		throw new BakeoffError(lastFailure.startsWith("HTTP") ? "TEI_HTTP_ERROR" : "TEI_UNREACHABLE", `${method} ${path} failed ${this.options.maxAttempts} times; last: ${lastFailure}`);
	}
}
