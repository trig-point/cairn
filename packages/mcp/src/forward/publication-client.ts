/*
 * Asks the sidecar that holds the canonical machine's publication sample (CAI-2069). It gets
 * evidence, not a state, so the age limit is applied here on every response, whatever the reuse.
 */
import {randomUUID} from "node:crypto";

import {type CorpusPublicationEvidence, corpusPublicationStateSchema} from "@cairn/contract";
import {type ConnectCause, connectCauseRetryable, describeConnectCause, retryConnect, type RetryClock} from "@cairn/contract/connect-retry";
import {PROTOCOL_VERSION_MAX, PROTOCOL_VERSION_MIN} from "@cairn/contract/protocol";
import WebSocket, {type RawData} from "ws";

import type {SidecarTarget} from "./route.ts";

export function frameText(data: RawData): string {
	if (Array.isArray(data)) return Buffer.concat(data).toString("utf8");
	return Buffer.from(data as ArrayBuffer).toString("utf8");
}

const PUBLICATION_ASK_DEADLINE_MILLISECONDS = 3_000;
const PUBLICATION_PROTOCOL_VERSION = 20;

type PublicationAskFailure =
	| "sidecar-unreachable"
	| "sidecar-refused-hello"
	| "sidecar-predates-publication"
	| "sidecar-timeout"
	| "sidecar-reply-invalid"
	| "sidecar-error"
	| "report-foreign";

export type PublicationAskResult =
	| {readonly ok: true; readonly evidence: CorpusPublicationEvidence}
	| {readonly ok: false; readonly reason: PublicationAskFailure; readonly cause?: ConnectCause};

export type AskTimers = Readonly<{
	setTimeout(callback: () => void, delayMilliseconds: number): unknown;
	clearTimeout(handle: unknown): void;
}>;

const systemAskTimers: AskTimers = {
	setTimeout: (callback, delayMilliseconds) => setTimeout(callback, delayMilliseconds),
	clearTimeout: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
};

/** One corpus.publication on its own connection, bounded as a whole by the deadline. */
export function askPublication(target: SidecarTarget, timers: AskTimers = systemAskTimers): Promise<PublicationAskResult> {
	const helloId = `mcp-hello-${randomUUID()}`;
	const askId = `mcp-corpus-publication-${randomUUID()}`;
	return new Promise((settle) => {
		let settled = false;
		let helloAcknowledged = false;
		const socket = new WebSocket(target.url, [...target.protocols], {origin: target.origin});
		const deadline = timers.setTimeout(() => finish({ok: false, reason: "sidecar-timeout"}), PUBLICATION_ASK_DEADLINE_MILLISECONDS);

		function finish(result: PublicationAskResult): void {
			if (settled) return;
			settled = true;
			timers.clearTimeout(deadline);
			socket.removeAllListeners();
			socket.on("error", () => undefined);
			socket.terminate();
			settle(result);
		}

		// A cause is kept only before the hello ack, while the corpus.publication request is still unsent.
		socket.on("unexpected-response", (_request, response) => finish({ok: false, reason: "sidecar-refused-hello", cause: {status: response.statusCode ?? 0}}));
		socket.on("error", (error: NodeJS.ErrnoException) => finish(helloAcknowledged ? {ok: false, reason: "sidecar-error"}
			: {ok: false, reason: "sidecar-unreachable", ...(typeof error.code === "string" ? {cause: {errno: error.code}} : {})}));
		socket.on("close", (code: number) => finish(helloAcknowledged ? {ok: false, reason: "sidecar-error"}
			: {ok: false, reason: "sidecar-refused-hello", cause: {close: code}}));
		socket.on("open", () => {
			socket.send(JSON.stringify({
				type: "hello",
				requestId: helloId,
				protocolVersions: {min: PROTOCOL_VERSION_MIN, max: PROTOCOL_VERSION_MAX},
				capabilities: [],
			}));
		});
		socket.on("message", (data: RawData) => {
			let reply: Record<string, unknown>;
			try {
				reply = JSON.parse(frameText(data)) as Record<string, unknown>;
			} catch {
				finish({ok: false, reason: "sidecar-reply-invalid"});
				return;
			}
			if (reply.requestId === helloId) {
				if (reply.type !== "hello.ack") {
					finish({ok: false, reason: "sidecar-refused-hello"});
					return;
				}
				if (typeof reply.protocolVersion !== "number") {
					finish({ok: false, reason: "sidecar-reply-invalid"});
					return;
				}
				// A sidecar that negotiated 19 has no such request, so none is sent.
				if (reply.protocolVersion < PUBLICATION_PROTOCOL_VERSION) {
					finish({ok: false, reason: "sidecar-predates-publication"});
					return;
				}
				helloAcknowledged = true;
				socket.send(JSON.stringify({type: "corpus.publication", requestId: askId, canonicalNodeId: target.canonicalNodeId}));
				return;
			}
			if (reply.requestId !== askId) return;
			if (reply.type === "error") {
				finish({ok: false, reason: "sidecar-error"});
				return;
			}
			const parsed = corpusPublicationStateSchema.safeParse(reply);
			if (!parsed.success) {
				finish({ok: false, reason: "sidecar-reply-invalid"});
				return;
			}
			// A sidecar still configured for another canonical machine must not answer for this one.
			if (parsed.data.canonicalNodeId !== target.canonicalNodeId) {
				finish({ok: false, reason: "report-foreign"});
				return;
			}
			finish({ok: true, evidence: parsed.data.evidence});
		});
	});
}

/** askPublication, repeated for about 15 s while the sidecar refuses the connection like a restarting one. */
export function askPublicationWithRetry(target: SidecarTarget, timers: AskTimers = systemAskTimers, clock?: RetryClock): Promise<PublicationAskResult> {
	return retryConnect(() => askPublication(target, timers),
		(result) => !result.ok && result.cause !== undefined && connectCauseRetryable(result.cause) ? describeConnectCause(result.cause) : undefined,
		{clock});
}
