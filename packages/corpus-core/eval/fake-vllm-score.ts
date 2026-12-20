/*
 * A fake vLLM `/score` server for the reranker tests: a real HTTP listener on loopback that answers
 * in vLLM's score response shape, `{model, data: [{index, score}]}`. The default score is the share
 * of the query's words that appear in the document, so overlapping texts score higher.
 */
import {createServer, type IncomingMessage, type ServerResponse} from "node:http";
import type {AddressInfo} from "node:net";

export interface ScoreRequest {
	readonly model: string;
	readonly text_1: string;
	readonly text_2: readonly string[];
}

export interface FakeVllmOptions {
	/** The model name the server answers as; a real server answers with its served name. */
	readonly servedModel: string;
	/** Replaces the response body; the default scores word overlap. */
	readonly respond?: (request: ScoreRequest) => unknown;
	readonly status?: number;
}

export interface FakeVllm {
	readonly url: string;
	readonly requests: ScoreRequest[];
	close(): Promise<void>;
}

function words(text: string): Set<string> {
	return new Set([...text.toLowerCase().matchAll(/[\p{L}\p{N}]+/gu)].map((match) => match[0]));
}

export function overlapScore(query: string, document: string): number {
	const asked = words(query);
	const found = words(document);
	return asked.size === 0 ? 0 : [...asked].filter((word) => found.has(word)).length / asked.size;
}

async function readBody(request: IncomingMessage): Promise<ScoreRequest> {
	const parts: Buffer[] = [];
	for await (const part of request) parts.push(part as Buffer);
	return JSON.parse(Buffer.concat(parts).toString("utf8")) as ScoreRequest;
}

function answer(response: ServerResponse, status: number, body: unknown): void {
	response.writeHead(status, {"content-type": "application/json"});
	response.end(JSON.stringify(body));
}

export async function startFakeVllm(options: FakeVllmOptions): Promise<FakeVllm> {
	const requests: ScoreRequest[] = [];
	const server = createServer((request, response) => {
		void (async () => {
			const body = await readBody(request);
			requests.push(body);
			if (request.url !== "/score") return answer(response, 404, {error: "not found"});
			if (options.status !== undefined) return answer(response, options.status, {error: "fake failure"});
			const respond = options.respond ?? ((asked: ScoreRequest) => ({model: options.servedModel, data: asked.text_2.map((document, index) => ({index, score: overlapScore(asked.text_1, document)}))}));
			return answer(response, 200, respond(body));
		})();
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	const {port} = server.address() as AddressInfo;
	return {
		url: `http://127.0.0.1:${port}`,
		requests,
		close: () => new Promise((resolve, reject) => server.close((error) => (error === undefined ? resolve() : reject(error)))),
	};
}
