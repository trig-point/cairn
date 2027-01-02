import {randomUUID} from "node:crypto";
import {wantsTypedCorpusRead, type CorpusWireReadToolName} from "@cairn/contract";
import type {CorpusReadForwardOptions} from "@cairn/corpus-core";
import {formatCorpusRefusal, ReadError, sanitizeFilesystemRefusalMessage} from "@cairn/corpus-core/errors";
import {currentRequestSignal} from "../caller-context.ts";
import {resolveReadRoute} from "../read-root.ts";
import {exchangeCorpusReadOnce, exchangeCorpusReadRelay, type ExchangeResult} from "./relay-client.ts";
import type {RelayTarget} from "./route.ts";
import type {CorpusReadLocalRequest} from "@cairn/contract/fleet";

type ReadExchange = (
	target: RelayTarget,
	request: CorpusReadLocalRequest,
	options?: {readonly retry?: boolean; readonly signal?: AbortSignal},
) => Promise<ExchangeResult>;

const defaultReadExchange: ReadExchange = (target, request, options) =>
	options?.retry === false
		? exchangeCorpusReadOnce(target, request, undefined, undefined, options.signal)
		: exchangeCorpusReadRelay(target, request, undefined, undefined, undefined, options?.signal);

function boundTarget(target: RelayTarget, options: CorpusReadForwardOptions | undefined, startedAt: number): RelayTarget | null {
	if (options?.timeoutMs === undefined) return target;
	const remainingMs = Math.floor(options.timeoutMs - (performance.now() - startedAt));
	if (remainingMs <= 0) return null;
	return {...target, replyTimeoutMilliseconds: Math.min(target.replyTimeoutMilliseconds, remainingMs)};
}

function mapReadAnswer(tool: CorpusWireReadToolName, args: Readonly<Record<string, unknown>>, answer: ExchangeResult) {
	if (!answer.ok) return refusal(answer.code ?? "corpus-read-failed", sanitizeFilesystemRefusalMessage(answer.message));
	const result = answer.reply;
	if (result.outcome === "answered" && typeof result.isError === "boolean" && typeof result.text === "string") {
		const typed = wantsTypedCorpusRead(tool, args);
		if (typed && !result.isError && result.structuredContent === undefined) {
			return refusal("typed-read-unavailable", "The connector returned no structured document");
		}
		return {outcome: "forward" as const, result: {
			content: [{type: "text" as const, text: result.text}],
			...(result.isError ? {isError: true as const} : {}),
			...(typed && result.structuredContent !== undefined ? {structuredContent: result.structuredContent} : {}),
		}};
	}
	if (result.outcome === "refused" && typeof result.refusal === "string" && typeof result.message === "string") {
		return {outcome: "forward" as const, result: refusal(result.refusal, result.message).result};
	}
	return refusal("corpus-read-failed", "The connector returned an invalid corpus read reply");
}

export function createForwardRead(resolveRoute = resolveReadRoute, exchange: ReadExchange = defaultReadExchange) {
	return async (tool: CorpusWireReadToolName, args: Readonly<Record<string, unknown>>, options?: CorpusReadForwardOptions) => {
		const startedAt = performance.now();
		try {
			const route = await resolveRoute();
			if (route.route === "local") return {outcome: "local" as const};
			if (route.route === "refuse") return refusal(route.code, route.message);
			const target = boundTarget(route.target, options, startedAt);
			if (target === null) return refusal("corpus-read-timed-out", "Corpus read timed out");
			const signal = currentRequestSignal();
			const exchangeOptions = options?.retry === false || signal !== undefined
				? {...(options?.retry === false ? {retry: false} : {}), ...(signal === undefined ? {} : {signal})}
				: undefined;
			const answer = await exchange(
				target,
				{
					relay: 1,
					type: "connector.corpus.read", requestId: randomUUID(), canonicalNodeId: target.canonicalNodeId, tool, arguments: args,
				},
				exchangeOptions,
			);
			return mapReadAnswer(tool, args, answer);
		} catch (error) {
			const code = error instanceof ReadError ? error.code : "IO_ERROR";
			return {outcome: "refuse" as const, result: {isError: true as const, content: [{type: "text" as const, text: formatCorpusRefusal(code, error instanceof Error ? error.message : String(error))}]}};
		}
	};
}

function refusal(code: string, message: string) {
	return {outcome: "refuse" as const, result: {isError: true as const, content: [{type: "text" as const, text: `[${code}] ${message}`}]}};
}
