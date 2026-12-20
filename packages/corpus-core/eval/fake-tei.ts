/*
 * A fake text-embeddings-inference server for the bake-off tests: a real HTTP listener on loopback
 * that answers `/info`, `/tokenize` and `/embed` in TEI's response shapes. `fixtures/tei/` holds the
 * real runtime's answers, captured on gpu-box by `bakeoff.ts capture`; the fake's `/info` and empty-
 * input refusal are those bodies. Vectors are hashed bags of words, so texts that share words are close.
 */
import {createHash} from "node:crypto";
import {readFileSync} from "node:fs";
import {createServer, type IncomingMessage, type ServerResponse} from "node:http";
import type {AddressInfo} from "node:net";

import type {EmbeddingAdapter} from "./bakeoff-adapters.ts";

export interface CapturedExchange {
	readonly adapter: string;
	readonly request: {readonly path: string; readonly body: unknown};
	readonly status: number;
	readonly body: unknown;
}

export function capturedExchange(name: string): CapturedExchange {
	return JSON.parse(readFileSync(new URL(`./fixtures/tei/${name}.json`, import.meta.url), "utf8")) as CapturedExchange;
}

const CAPTURED_INFO = capturedExchange("qwen3-embedding-0.6b-info").body as Record<string, unknown>;
const CAPTURED_EMPTY_REFUSAL = capturedExchange("qwen3-embedding-0.6b-embed-empty-refused");

/** The runtime's real `/info`, with the fields an adapter pins set to that adapter's values. */
export function infoFor(adapter: EmbeddingAdapter): Record<string, unknown> {
	return {
		...CAPTURED_INFO,
		model_id: adapter.model.repository,
		model_sha: adapter.model.revision,
		served_model_name: adapter.model.repository,
		max_input_length: adapter.contextTokens,
		max_batch_tokens: adapter.runtime.maxBatchTokens,
		max_client_batch_size: adapter.runtime.clientBatchSize,
	};
}

const WORD = /[\p{L}\p{N}]+|[^\s\p{L}\p{N}]/gu;

interface FakeToken {
	id: number;
	text: string;
	special: boolean;
	start: number | null;
	stop: number | null;
}

/** One token per word or punctuation mark, then the end-of-text token the Qwen3 tokenizer appends, with no offsets as TEI sends it. */
export function fakeTokens(text: string): FakeToken[] {
	const tokens: FakeToken[] = [...text.matchAll(WORD)].map((match) => ({id: 100, text: match[0], special: false, start: match.index, stop: match.index + match[0].length}));
	tokens.push({id: 151643, text: "<|endoftext|>", special: true, start: null, stop: null});
	return tokens;
}

/** A unit vector from the text's lowercase words, each hashed to one component. */
export function bagOfWordsVector(text: string, dimension: number): number[] {
	const vector = new Array<number>(dimension).fill(0);
	for (const match of text.toLowerCase().matchAll(/[\p{L}\p{N}]+/gu)) {
		const slot = createHash("sha256").update(match[0]).digest().readUInt32BE(0) % dimension;
		vector[slot] += 1;
	}
	vector[dimension - 1] += 0.01;
	const norm = Math.sqrt(vector.reduce((total, component) => total + component * component, 0));
	return vector.map((component) => component / norm);
}

export interface FakeTeiOptions {
	readonly info: Record<string, unknown>;
	readonly dimension: number;
	/** Replaces the `/embed` body; the default answers one bag-of-words vector per input. */
	readonly embed?: (inputs: readonly string[], call: number) => unknown;
	/** Replaces the `/tokenize` body; the default answers `fakeTokens` per input. */
	readonly tokenize?: (inputs: readonly string[]) => unknown;
	/** Status codes for the next requests, consumed in order; 200 means answer normally. */
	readonly statuses?: number[];
}

export interface RecordedRequest {
	readonly path: string;
	readonly body: unknown;
}

export interface FakeTei {
	readonly url: string;
	readonly requests: RecordedRequest[];
	/** The most requests the server ever held open at once. */
	readonly maxInFlight: () => number;
	close(): Promise<void>;
}

async function readBody(request: IncomingMessage): Promise<unknown> {
	const parts: Buffer[] = [];
	for await (const part of request) parts.push(part as Buffer);
	return parts.length === 0 ? undefined : (JSON.parse(Buffer.concat(parts).toString("utf8")) as unknown);
}

function answer(response: ServerResponse, status: number, body: unknown): void {
	response.writeHead(status, {"content-type": "application/json"});
	response.end(typeof body === "string" ? body : JSON.stringify(body));
}

export async function startFakeTei(options: FakeTeiOptions): Promise<FakeTei> {
	const requests: RecordedRequest[] = [];
	const statuses = [...(options.statuses ?? [])];
	let inFlight = 0;
	let maxInFlight = 0;
	let embedCalls = 0;
	const server = createServer((request, response) => {
		inFlight++;
		maxInFlight = Math.max(maxInFlight, inFlight);
		void (async () => {
			try {
				const body = await readBody(request);
				const path = request.url ?? "";
				requests.push({path, body});
				const status = statuses.shift() ?? 200;
				if (status !== 200) return answer(response, status, {error: "fake failure", error_type: "Overloaded"});
				if (path === "/info") return answer(response, 200, options.info);
				const inputs = (body as {inputs: string[]}).inputs;
				if (path === "/tokenize") return answer(response, 200, options.tokenize?.(inputs) ?? inputs.map(fakeTokens));
				if (path === "/embed") {
					if (inputs.some((input) => input.length === 0)) return answer(response, CAPTURED_EMPTY_REFUSAL.status, CAPTURED_EMPTY_REFUSAL.body);
					embedCalls++;
					return answer(response, 200, options.embed?.(inputs, embedCalls) ?? inputs.map((input) => bagOfWordsVector(input, options.dimension)));
				}
				return answer(response, 404, {error: "not found"});
			} finally {
				inFlight--;
			}
		})();
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	const {port} = server.address() as AddressInfo;
	return {
		url: `http://127.0.0.1:${port}`,
		requests,
		maxInFlight: () => maxInFlight,
		close: () => new Promise((resolve, reject) => server.close((error) => (error === undefined ? resolve() : reject(error)))),
	};
}
