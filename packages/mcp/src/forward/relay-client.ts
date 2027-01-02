/*
 * One corpus write over this machine's connector relay socket: connect, send one request line,
 * read one reply line. The connector carries it up its own uplink, so the host never dials another
 * machine and needs no token.
 */
import {connect, type Socket} from "node:net";

import {corpusConnectorDownMessage, corpusConnectorFullMessage, corpusConnectorLostMessage, corpusConnectorRefusedMessage} from "@cairn/contract";
import {retryConnect, type RetryClock} from "@cairn/contract/connect-retry";
import {isQuizWrite, isTopicNaming, KNOWLEDGE_READ_UPGRADE_REQUIRED, KNOWLEDGE_RECORD_UPGRADE_REQUIRED, MAX_CORPUS_READ_REPLY_BYTES, parseCorpusReadLocalReply, parseCorpusRelayLocalReply, type CorpusReadLocalRequest, type CorpusRelayLocalReply, type CorpusRelayLocalRequest} from "@cairn/contract/fleet";

import type {RelayTarget} from "./route.ts";

/** A failed exchange says whether the request left, because a request that left may have been written. */
export type ExchangeResult =
	| {readonly ok: true; readonly reply: Record<string, unknown>}
	| {readonly ok: false; readonly sent: boolean; readonly message: string; readonly code?: string};

export type RelayTimer = (callback: () => void, milliseconds: number) => () => void;

const realTimer: RelayTimer = (callback, milliseconds) => {
	const handle = setTimeout(callback, milliseconds);
	return () => clearTimeout(handle);
};

const RELAY_DOWN_CODES = new Set(["ENOENT", "ECONNREFUSED"]);
// input-overloaded is the listener's reply to a connection over its limit, sent before it reads anything.
const UNTAKEN_READ_CODES = new Set(["connector-relay-down", "input-overloaded"]);

/** The local reply in the shape the browser route's reply had, so one mapping serves both. */
function replyRecord(reply: CorpusRelayLocalReply): Record<string, unknown> {
	if (reply.result.outcome === "written") return {type: "corpus.written", ...reply.result.written};
	if (reply.result.outcome === "knowledge-recorded") return {type: "corpus.knowledge-recorded", receipt: reply.result.receipt};
	if (reply.result.outcome === "knowledge-topic-named") return {type: "corpus.knowledge-topic-named", receipt: reply.result.receipt};
	if (reply.result.outcome === "knowledge-refused") return {type: "error", ...reply.result.refusal};
	const {code, message, corpusWriteRefusal} = reply.result;
	return {type: "error", code, message, ...(corpusWriteRefusal === undefined ? {} : {corpusWriteRefusal})};
}

/** An older connector rejects the knowledge record kind, or a newer statement shape, before sending. */
function rejectedAsUnknown({payload}: CorpusRelayLocalRequest, {sent, operationId, result}: CorpusRelayLocalReply): boolean {
	if (payload.kind !== "knowledge-record" || sent || operationId !== undefined
		|| result.outcome !== "error" || result.code !== "validation-failed") return false;
	return result.message === "Uplink corpus relay payload field kind is not one of write, update, handoff-create, topic-proposal. Nothing was sent."
		|| (isTopicNaming(payload.statement) || isQuizWrite(payload.statement))
			&& result.message === "Invalid knowledge statement. Nothing was sent.";
}

export async function exchangeCorpusRelay(
	target: RelayTarget,
	request: CorpusRelayLocalRequest,
	timer: RelayTimer = realTimer,
	connectTo: (socketPath: string) => Socket = connect,
	signal?: AbortSignal,
): Promise<ExchangeResult> {
	const first = await exchangeRelay(target, request, timer, connectTo, signal);
	if (!first.ok && first.code === "legacy-corpus-relay" && request.directWriteReceipts === true) {
		const legacyRequest = {...request};
		delete legacyRequest.directWriteReceipts;
		return exchangeRelay(target, legacyRequest, timer, connectTo, signal);
	}
	return first;
}

/** Sends one read without retries so best-effort post-write lookups never wait 15 s on a down connector. */
export function exchangeCorpusReadOnce(target: RelayTarget, request: CorpusReadLocalRequest, timer: RelayTimer = realTimer,
	connectTo: (socketPath: string) => Socket = connect, signal?: AbortSignal): Promise<ExchangeResult> {
	return exchangeRelay(target, request, timer, connectTo, signal).then((result) =>
		!result.ok && result.code === "input-overloaded" ? {...result, message: corpusConnectorFullMessage(target.nodeId)} : result);
}

/** Repeats a read the connector never took for about 15 s, so a restart or a full connector does not fail it at once. */
export function exchangeCorpusReadRelay(target: RelayTarget, request: CorpusReadLocalRequest, timer: RelayTimer = realTimer,
	connectTo: (socketPath: string) => Socket = connect, clock?: RetryClock, signal?: AbortSignal): Promise<ExchangeResult> {
	return retryConnect(() => exchangeRelay(target, request, timer, connectTo, signal),
		(result) => !result.ok && !result.sent && result.code !== undefined && UNTAKEN_READ_CODES.has(result.code) ? result.code : undefined,
		{clock, ...(signal === undefined ? {} : {signal})}).then((result) => !result.ok && result.code === "input-overloaded" ? {...result, message: corpusConnectorFullMessage(target.nodeId)} : result);
}

function exchangeRelay(target: RelayTarget, request: CorpusRelayLocalRequest | CorpusReadLocalRequest, timer: RelayTimer, connectTo: (socketPath: string) => Socket, signal?: AbortSignal): Promise<ExchangeResult> {
	if (signal?.aborted) return Promise.resolve({ok: false, sent: false, code: "request-cancelled", message: "The request was cancelled"});
	return new Promise((settle) => {
		let written = false;
		let settled = false;
		let received = Buffer.alloc(0);
		const socket = connectTo(target.socketPath);
		const onAbort = () => finish({ok: false, sent: written, code: "request-cancelled", message: "The request was cancelled"});
		signal?.addEventListener("abort", onAbort, {once: true});
		// Armed before connecting, so a connect that never completes still ends the call, as unsent.
		const cancelTimer = timer(() => finish(written
			? {ok: false, sent: true, message: `no reply from this machine's connector within ${String(target.replyTimeoutMilliseconds)} ms`}
			: {ok: false, sent: false, code: "connector-relay-down", message: corpusConnectorRefusedMessage(target.nodeId)}),
		target.replyTimeoutMilliseconds);

		/** A read the connector took and then dropped says so; a write keeps its own words, because it may have landed. */
		const dropped = (otherwise: string): ExchangeResult => "type" in request && written
			? {ok: false, sent: true, code: "connector-relay-down", message: corpusConnectorLostMessage(target.nodeId)}
			: {ok: false, sent: written, message: otherwise};

		/** A reply that stops before its end is a connection that was lost. */
		const unreadable = (line: string): ExchangeResult => {
			const otherwise = "this machine's connector closed the relay without a readable reply";
			return line.trimEnd().endsWith("}") ? {ok: false, sent: true, message: otherwise} : dropped(otherwise);
		};

		function finish(result: ExchangeResult): void {
			if (settled) return;
			settled = true;
			cancelTimer();
			signal?.removeEventListener("abort", onAbort);
			socket.removeAllListeners();
			socket.on("error", () => undefined);
			socket.destroy();
			settle(result);
		}

		socket.on("connect", () => {
			// Counted as sent from here: the connector may relay a request whose write callback never ran.
			written = true;
			socket.write(`${JSON.stringify(request)}\n`);
		});
		socket.on("data", (chunk: Buffer) => {
			if ("type" in request && received.length + chunk.length > MAX_CORPUS_READ_REPLY_BYTES + 1) {
				finish({ok: false, sent: true, code: "reply-too-large", message: "The connector reply exceeds the corpus read cap"});
				return;
			}
			received = Buffer.concat([received, chunk]);
		});
		function readReply(): void {
			const line = received.toString("utf8").split("\n", 1)[0] ?? "";
			if ("type" in request && Buffer.byteLength(line, "utf8") > MAX_CORPUS_READ_REPLY_BYTES) {
				finish({ok: false, sent: true, code: "reply-too-large", message: "The connector reply exceeds the corpus read cap"});
				return;
			}
			let reply: CorpusRelayLocalReply;
			try {
				if ("type" in request && !("type" in JSON.parse(line))) {
					const localReply = parseCorpusRelayLocalReply(line);
					if (localReply.sent || localReply.operationId !== undefined || localReply.result.outcome !== "error") throw new Error("Unexpected write reply to a corpus read");
					// An older connector on this machine rejects the tool name itself.
					if (request.tool === "knowledge_read" && localReply.result.message.startsWith("Uplink corpus read frame field tool is not one of ")) {
						finish({ok: false, sent: false, code: KNOWLEDGE_READ_UPGRADE_REQUIRED, message: "Upgrade this machine's connector to read knowledge. Nothing was sent."});
						return;
					}
					finish({ok: false, sent: false, code: localReply.result.code, message: localReply.result.message});
					return;
				}
				if ("type" in request) {
					const answer = parseCorpusReadLocalReply(line);
					if (answer.requestId !== request.requestId) throw new Error("Unmatched corpus read reply");
					finish({ok: true, reply: {...answer.result}});
					return;
				}
				reply = parseCorpusRelayLocalReply(line);
			} catch {
				finish(unreadable(line));
				return;
			}
			if (!("type" in request) && request.directWriteReceipts === true && !reply.sent && reply.operationId === undefined
				&& reply.result.outcome === "error" && reply.result.code === "validation-failed"
				&& reply.result.message === "Corpus relay request field directWriteReceipts is not allowed. Nothing was sent.") {
				finish({ok: false, sent: false, code: "legacy-corpus-relay", message: reply.result.message});
				return;
			}
			if (!("type" in request) && rejectedAsUnknown(request, reply)) {
				finish({ok: false, sent: false, code: KNOWLEDGE_RECORD_UPGRADE_REQUIRED, message: "Upgrade this machine's connector to record knowledge. Nothing was sent."});
				return;
			}
			if (reply.operationId !== undefined && reply.operationId !== request.operationId) {
				finish({ok: false, sent: true, message: "the connector replied for a different corpus operation"});
				return;
			}
			finish({ok: true, reply: replyRecord(reply)});
		}
		socket.on("end", readReply);
		socket.on("error", (error: NodeJS.ErrnoException) => {
			// On Windows a refusal can arrive whole and then fail a large request still being written.
			if (received.includes("\n")) {
				readReply();
				return;
			}
			if (!written && RELAY_DOWN_CODES.has(error.code ?? "")) {
				finish({ok: false, sent: false, code: "connector-relay-down", message: corpusConnectorDownMessage(target.nodeId)});
				return;
			}
			finish(dropped(error.message));
		});
		socket.on("close", () => finish(dropped("this machine's connector closed the relay before replying")));
	});
}
