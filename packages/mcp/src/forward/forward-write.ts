/*
 * The host's ForwardWrite: route each write tool call by the Cairn config, and when this machine
 * is not the canonical corpus node, hand it to this machine's connector relay and map the reply back.
 */
import {randomUUID} from "node:crypto";

import type {CorpusWriteToolName, ForwardOutcome, ForwardWrite} from "@cairn/corpus-core";
import {isCorpusOperationId} from "@cairn/contract";
import {CORPUS_RELAY_LOCAL_VERSION, KNOWLEDGE_NAME_RESUBMIT, KNOWLEDGE_RESUBMIT, knowledgeNameReceiptSchema, knowledgeRecordReceiptSchema, parseCorpusRelayLocalRequest, type CorpusRelayLocalRequest, type CorpusWriteKind} from "@cairn/contract/fleet";

import type {StalenessVerdict} from "../bundle-staleness.ts";
import {exchangeCorpusRelay, type ExchangeResult} from "./relay-client.ts";
import {resolveWriteRoute, type WriteRoute} from "./route.ts";

interface ForwardedTool {
	readonly kind: CorpusWriteKind;
	/** Why this tool must run on the canonical machine; logged with every forward. */
	readonly reason: string;
}

/** The only tools that forward. A tool missing here runs locally, so a read can never cross. */
const WIRE_KIND: Readonly<Record<CorpusWriteToolName, ForwardedTool>> = {
	aidb_write: {
		kind: "write",
		reason: "it stages a new document, and only the canonical machine's authoring root accepts writes",
	},
	aidb_update: {
		kind: "update",
		reason: "it rewrites a staged or live document, which exists only under the canonical authoring root",
	},
	create_handoff: {
		kind: "handoff-create",
		reason: "it writes a handoff and its INDEX row together, and the supersede chain has one owner, the canonical machine",
	},
	aidb_propose_topic: {
		kind: "topic-proposal",
		reason: "it stages a topic file, and the topic set is authored only on the canonical machine",
	},
	knowledge_record: {
		kind: "knowledge-record",
		reason: "the knowledge log lives on the corpus host",
	},
	knowledge_name_topic: {
		kind: "knowledge-record",
		reason: "the knowledge log lives on the corpus host",
	},
};

type KnowledgeToolName = "knowledge_record" | "knowledge_name_topic";

const isKnowledgeTool = (tool: CorpusWriteToolName): tool is KnowledgeToolName =>
	tool === "knowledge_record" || tool === "knowledge_name_topic";

/**
 * Tool argument name to wire field name, per tool. Arguments the tool left unset stay off the wire.
 * `source` and `allow_secrets` are absent: the host stamps the machine as the source, and a member
 * can never switch off the publisher's secret scan.
 */
const WIRE_FIELDS: Readonly<Record<Exclude<CorpusWriteToolName, KnowledgeToolName>, Readonly<Record<string, string>>>> = {
	aidb_write: {
		relative_path: "relativePath",
		content: "content",
		topics: "topics",
		create: "create",
		status: "status",
	},
	aidb_update: {
		relative_path: "relativePath",
		mode: "mode",
		content: "content",
		section: "section",
		topics: "topics",
		create: "create",
		status: "status",
		clear_status: "clearStatus",
		expected_sha256: "expectedSha256",
		allow_wipe: "allowWipe",
	},
	create_handoff: {
		relative_path: "relativePath",
		content: "content",
		scope: "scope",
		summary: "summary",
		status: "status",
	},
	aidb_propose_topic: {
		slug: "slug",
		title: "title",
		description: "description",
		seed_docs: "seedDocs",
	},
};

/** The relay request for one tool call; the contract parser checks it before anything is sent. */
function relayRequest(
	tool: CorpusWriteToolName,
	args: Readonly<Record<string, unknown>>,
	operationId: string,
	canonicalNodeId: string,
): CorpusRelayLocalRequest {
	if (isKnowledgeTool(tool)) {
		const statement = {...args};
		delete statement.operation_id;
		return parseCorpusRelayLocalRequest(JSON.stringify({relay: CORPUS_RELAY_LOCAL_VERSION, operationId, canonicalNodeId,
			payload: {kind: WIRE_KIND[tool].kind, statement}}));
	}
	const payload = Object.create(null) as Record<string, unknown>;
	payload.kind = WIRE_KIND[tool].kind;
	for (const [argumentName, wireName] of Object.entries(WIRE_FIELDS[tool])) {
		const value = args[argumentName];
		if (value === undefined) continue;
		// The wire spells every enum in kebab case; the update tool's modes use underscores.
		payload[wireName] = wireName === "mode" && typeof value === "string" ? value.replaceAll("_", "-") : value;
	}
	return parseCorpusRelayLocalRequest(JSON.stringify({relay: CORPUS_RELAY_LOCAL_VERSION, operationId, canonicalNodeId, payload, ...(tool === "aidb_write" || tool === "aidb_update" || tool === "aidb_propose_topic" ? {directWriteReceipts: true} : {})}));
}

function recordField(reply: Record<string, unknown>, name: string): Record<string, unknown> {
	const value = reply[name];
	return typeof value === "object" && value !== null ? (value as Record<string, unknown>) : {};
}

/** Maps the connector's reply, or a failed exchange, onto the outcome the corpus tools format. */
function outcomeFromExchange(exchange: ExchangeResult): Exclude<ForwardOutcome, {outcome: "local"}> {
	if (!exchange.ok) {
		if (exchange.sent) return {
			outcome: "failed",
			code: "delivery-unconfirmed",
			message: `the write was handed to this machine's connector but no reply came back, so it may or may not have landed: ${exchange.message}`,
		};
		if (exchange.code !== undefined) return {outcome: "failed", code: exchange.code, message: exchange.message};
		return {outcome: "failed", code: "internal", message: `the write was not sent: ${exchange.message}`};
	}
	const reply = exchange.reply;
	const receipted = RECEIPT_OUTCOMES.get(reply.type);
	if (receipted !== undefined) return receipted(reply);
	if (reply.type === "corpus.written") {
		const writeResult = recordField(reply, "writeResult");
		const updateResult = recordField(reply, "updateResult");
		const handoffResult = recordField(reply, "handoffResult");
		const topicWarning = writeResult.topicWarning ?? updateResult.topicWarning;
		return {
			outcome: "written",
			reply,
			written: {
				stagedRelativePath: String(reply.stagedRelativePath),
				promotesTo: String(reply.promotesTo),
				bytesWritten: Number(reply.bytesWritten),
				contentSha256: String(reply.contentSha256),
				...(typeof topicWarning === "string" ? {topicWarning} : {}),
				...(typeof updateResult.baseSha256 === "string" ? {baseSha256: updateResult.baseSha256} : {}),
				...(typeof updateResult.inPlace === "boolean" ? {inPlace: updateResult.inPlace} : {}),
				...(typeof handoffResult.indexPath === "string" ? {indexPath: handoffResult.indexPath} : {}),
				...("supersedes" in handoffResult ? {supersedes: handoffResult.supersedes as string | null} : {}),
			},
		};
	}
	if (reply.type === "error") {
		return {
			outcome: "failed",
			code: String(reply.code),
			message: String(reply.message),
			...(typeof reply.corpusWriteRefusal === "string" ? {refusal: reply.corpusWriteRefusal} : {}),
			reply,
		};
	}
	return {outcome: "failed", code: "internal", message: `unexpected reply type ${String(reply.type)}`, reply};
}

function knowledgeOutcome(reply: Record<string, unknown>): Exclude<ForwardOutcome, {outcome: "local"}> {
	const receipt = knowledgeRecordReceiptSchema.safeParse(reply.receipt);
	return receipt.success ? {outcome: "knowledge-recorded", receipt: receipt.data, reply}
		: {outcome: "failed", code: "delivery-unconfirmed", message: "The corpus host returned an unreadable knowledge receipt."};
}

function topicNamedOutcome(reply: Record<string, unknown>): Exclude<ForwardOutcome, {outcome: "local"}> {
	const receipt = knowledgeNameReceiptSchema.safeParse(reply.receipt);
	return receipt.success ? {outcome: "knowledge-topic-named", receipt: receipt.data, reply}
		: {outcome: "failed", code: "delivery-unconfirmed", message: "The corpus host returned an unreadable knowledge receipt."};
}

const RECEIPT_OUTCOMES = new Map<unknown, (reply: Record<string, unknown>) => Exclude<ForwardOutcome, {outcome: "local"}>>([
	["corpus.knowledge-recorded", knowledgeOutcome],
	["corpus.knowledge-topic-named", topicNamedOutcome],
]);

export interface ForwardWriteDeps {
	readonly resolveRoute: () => Promise<WriteRoute>;
	readonly exchange: (target: Extract<WriteRoute, {route: "forward"}>["target"], request: CorpusRelayLocalRequest) => Promise<ExchangeResult>;
	readonly log: (line: string) => void;
}

/** Host-local corpus writes bypass connector operation records and do not deduplicate operation_id. */
export const CORPUS_WRITE_LOCAL_HONOURS_OPERATION_ID = false as const;

function localWriteOutcome(staleness: StalenessVerdict, callerOperationId: string | undefined): ForwardOutcome {
	if (staleness.kind === "current") return {outcome: "local"};
	const code = staleness.kind === "stale" ? "stale-bundle" : "bundle-staleness-unknown";
	const message = staleness.kind === "stale"
		? "Cairn was updated. Run /mcp to reconnect, then retry. If it repeats, rerun cairn setup."
		: "Cairn update status is unavailable; retry when it is available.";
	return {
		outcome: "failed", code, message,
		reply: {code, message, staleness, ...(callerOperationId === undefined ? {} : {operationId: callerOperationId})},
	};
}

function unconfirmedMessage(tool: CorpusWriteToolName, message: string): string {
	const resubmit = tool === "knowledge_name_topic" ? KNOWLEDGE_NAME_RESUBMIT : KNOWLEDGE_RESUBMIT;
	return isKnowledgeTool(tool) ? `${message.replace(/\.$/u, "")}. ${resubmit}`
		: `${message}. Retry with the same operation_id to get its recorded result; a new ID can repeat the change.`;
}

export function createForwardWrite(
	deps: ForwardWriteDeps = {resolveRoute: () => resolveWriteRoute(), exchange: (target, request) => exchangeCorpusRelay(target, request), log: (line) => console.error(line)},
	checkBundleStaleness: () => StalenessVerdict = () => ({kind: "unknown", reason: "the loaded bundle identity is unavailable"}),
): ForwardWrite {
	return async (tool, args) => {
		const route = await deps.resolveRoute();
		const callerOperationId = isCorpusOperationId(args.operation_id) ? args.operation_id : undefined;
		if (route.route === "local") {
			// The loaded writer must not apply an outdated contract after publication.
			return localWriteOutcome(checkBundleStaleness(), callerOperationId);
		}
		if (route.route === "refuse") return {
			outcome: "failed", code: route.code, message: route.message,
			reply: {code: route.code, message: route.message, ...(callerOperationId === undefined ? {} : {operationId: callerOperationId})},
		};
		if (args.operation_id !== undefined && callerOperationId === undefined) return {
			outcome: "failed", code: "validation-failed",
			message: "operation_id must be 8 to 128 letters, digits, dots, underscores, colons or hyphens. Nothing was sent.",
			reply: {code: "validation-failed", operationId: null},
		};
		if (args.allow_secrets === true) return {
			outcome: "failed", code: "validation-failed",
			message: "allow_secrets works only on the canonical corpus machine. Nothing was sent.",
			reply: {code: "validation-failed", operationId: callerOperationId ?? null},
		};
		// Minted per call, never from content: a content-derived ID would dedupe a deliberate repeat of an earlier version.
		const operationId = callerOperationId ?? `mcp:${randomUUID()}`;
		let request: CorpusRelayLocalRequest;
		try {
			request = relayRequest(tool, args, operationId, route.target.canonicalNodeId);
		} catch (error) {
			const message = `${error instanceof Error ? error.message : String(error)}. Nothing was sent.`;
			return {outcome: "failed", code: "validation-failed", message, reply: {code: "validation-failed", message, operationId}};
		}
		deps.log(`[cairn-mcp] ${tool}: relaying to canonical node ${route.target.canonicalNodeId} through this machine's connector, because ${WIRE_KIND[tool].reason}`);
		const outcome = outcomeFromExchange(await deps.exchange(route.target, request));
		if (outcome.outcome === "knowledge-recorded" || outcome.outcome === "knowledge-topic-named") {
			return {...outcome, reply: {...outcome.receipt, operationId}};
		}
		if (outcome.outcome === "written") return {...outcome, reply: {...outcome.reply, operationId}};
		const message = outcome.code === "delivery-unconfirmed"
			? unconfirmedMessage(tool, outcome.message)
			: outcome.message;
		return {...outcome, message, reply: {...outcome.reply, code: outcome.code, message, operationId}};
	};
}
