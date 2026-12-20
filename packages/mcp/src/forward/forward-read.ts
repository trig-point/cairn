import {randomUUID} from "node:crypto";
import {wantsTypedCorpusRead, type CorpusReadToolName} from "@cairn/contract";
import {formatCorpusRefusal, ReadError, sanitizeFilesystemRefusalMessage} from "@cairn/corpus-core/errors";
import {resolveReadRoute} from "../read-root.ts";
import {exchangeCorpusReadRelay} from "./relay-client.ts";

export function createForwardRead(resolveRoute = resolveReadRoute, exchange = exchangeCorpusReadRelay) {
	return async (tool: CorpusReadToolName, args: Readonly<Record<string, unknown>>) => {
		try {
			const route = await resolveRoute();
			if (route.route === "local") return {outcome: "local" as const};
			if (route.route === "refuse") return refusal(route.code, route.message);
			const answer = await exchange(route.target, {relay: 1,
				type: "connector.corpus.read", requestId: randomUUID(), canonicalNodeId: route.target.canonicalNodeId, tool, arguments: args});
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
			if (result.outcome === "refused" && typeof result.refusal === "string" && typeof result.message === "string") return {outcome: "forward" as const, result: refusal(result.refusal, result.message).result};
			return refusal("corpus-read-failed", "The connector returned an invalid corpus read reply");
		} catch (error) {
			const code = error instanceof ReadError ? error.code : "IO_ERROR";
			return {outcome: "refuse" as const, result: {isError: true as const, content: [{type: "text" as const, text: formatCorpusRefusal(code, error instanceof Error ? error.message : String(error))}]}};
		}
	};
}

function refusal(code: string, message: string) {
	return {outcome: "refuse" as const, result: {isError: true as const, content: [{type: "text" as const, text: `[${code}] ${message}`}]}};
}
