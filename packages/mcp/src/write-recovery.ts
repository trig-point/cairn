/*
 * Lost-answer recovery policy for every write tool registered by @cairn/mcp.
 * When a write leaves this process and its answer is lost, callers get "not confirmed"
 * with either the exact reusable ID or the read check, never a blind retry.
 */
import type {CairnToolName} from "@cairn/contract";
import {CALLER_PANE_REFUSALS} from "@cairn/host-service/plane-client";

import {CORPUS_WRITE_LOCAL_HONOURS_OPERATION_ID} from "./forward/forward-write.ts";

export type WriteIdField = "operation_id" | "requestId" | "sendId" | "id";

export type WriteRecoveryEntry =
	| {readonly kind: "id-bearing"; readonly idField: WriteIdField; readonly hostLocalHonoursId: boolean; readonly check: string; readonly retryWithId: string}
	| {readonly kind: "without-id"; readonly check: string};

export const READ_ONLY_TOOL_NAMES = [
	"account_usage_read", "agent_inbox_read", "agents_not_back_read",
	"aidb_backlinks", "aidb_conventions", "aidb_disposition_lookup", "aidb_find_duplicates",
	"aidb_get", "aidb_graph", "aidb_recurrence", "aidb_search",
	"aidb_suggest_bridges", "aidb_suggest_labels", "aidb_suggest_topics_for_content", "aidb_topics",
	"directed_crews_read", "fleet_agents_read", "gateway_endpoints_read", "gateway_keys_read",
	"guide_read", "index_status", "knowledge_read",
	"lane_copies_read", "lane_model_settings_read", "lifted_stops", "machines_read",
	"paid_agents_read", "receipt_check", "review_model_settings_read",
	"review_report_read", "review_risk_read", "review_run_read", "role_move_read",
	"startup_asks_read", "tracked_work_board_setting_read", "tracked_work_may_start",
	"tracked_work_pull_request_read", "tracked_work_ready_read", "tracked_work_starts_read",
] as const satisfies readonly CairnToolName[];

type ReadOnlyToolName = (typeof READ_ONLY_TOOL_NAMES)[number];
type WriteToolName = Exclude<CairnToolName, ReadOnlyToolName>;

const READ_ONLY_TOOL_SET: ReadonlySet<string> = new Set(READ_ONLY_TOOL_NAMES);
const FORWARDED_OP_RETRY = "On a forwarded write, retry with the exact same operation_id to read its recorded result.";
const FORWARDED_KNOWLEDGE_RETRY = "On a forwarded write, check or retry with the exact same operation_id.";

export const WRITE_RECOVERY_POLICY = {
	aidb_write: {kind: "id-bearing", idField: "operation_id", hostLocalHonoursId: CORPUS_WRITE_LOCAL_HONOURS_OPERATION_ID,
		check: "Check with aidb_get on relative_path (or aidb_search) before retrying.", retryWithId: FORWARDED_OP_RETRY},
	aidb_update: {kind: "id-bearing", idField: "operation_id", hostLocalHonoursId: CORPUS_WRITE_LOCAL_HONOURS_OPERATION_ID,
		check: "Check with aidb_get on relative_path (or inspect the Inbox if staged) before retrying.", retryWithId: FORWARDED_OP_RETRY},
	aidb_propose_topic: {kind: "id-bearing", idField: "operation_id", hostLocalHonoursId: CORPUS_WRITE_LOCAL_HONOURS_OPERATION_ID,
		check: "Check with aidb_topics using the topic slug (or inspect the Inbox if staged) before retrying.", retryWithId: FORWARDED_OP_RETRY},
	create_handoff: {kind: "id-bearing", idField: "operation_id", hostLocalHonoursId: CORPUS_WRITE_LOCAL_HONOURS_OPERATION_ID,
		check: "Check with aidb_get on relative_path or handoffs/INDEX.md before retrying.", retryWithId: FORWARDED_OP_RETRY},
	knowledge_record: {kind: "id-bearing", idField: "operation_id", hostLocalHonoursId: CORPUS_WRITE_LOCAL_HONOURS_OPERATION_ID,
		check: "Check with knowledge_read for the same topic before retrying.", retryWithId: FORWARDED_KNOWLEDGE_RETRY},
	knowledge_name_topic: {kind: "id-bearing", idField: "operation_id", hostLocalHonoursId: CORPUS_WRITE_LOCAL_HONOURS_OPERATION_ID,
		check: "Check with knowledge_read (list_topics: true) before retrying.", retryWithId: FORWARDED_KNOWLEDGE_RETRY},
	cockpit_handoff: {kind: "without-id", check: "Open the Cairn cockpit window or inspect the cockpit/handoff pickup directory before retrying."},
	agent_inbox_ack: {kind: "without-id", check: "Check with agent_inbox_read (or cairn agent inbox read) to see which entries remain unacknowledged."},
	lane_model_settings_write: {kind: "without-id", check: "Check with lane_model_settings_read to verify the current revision and saved settings before retrying."},
	review_model_settings_write: {kind: "without-id", check: "Check with review_model_settings_read to verify the current revision and saved settings before retrying."},
	design_decision: {kind: "without-id", check: "Check with design_decision (action: \"list\") or cairn decision list before retrying."},
	workflow_change: {kind: "without-id", check: "Check with workflow_change (action: \"list\") or cairn workflow-change list before retrying."},
	pull_request_agent: {kind: "without-id", check: "Check with pull_request_agent (omitting agent and self) or cairn lane pull-request <number> before retrying."},
	review_findings_record: {kind: "without-id", check: "Check with review_run_read using the same machine and runId before retrying."},
	tracked_work_add_project: {kind: "without-id", check: "Check with tracked_work_ready_read (all: true) to see whether the project or initiative is on the board."},
	tracked_work_set_orchestrator: {kind: "without-id", check: "Check with tracked_work_ready_read (all: true) to verify the project's assigned orchestrator."},
	tracked_work_board_setting_change: {kind: "without-id", check: "Check with tracked_work_board_setting_read to inspect the current board setting before retrying."},
	tracked_work_workflow_setting: {kind: "without-id", check: "Check with tracked_work_workflow_setting (passing itemId without value) to read the current setting."},
	gateway_endpoint_change: {kind: "without-id", check: "Check with gateway_endpoints_read to verify the endpoint state and revision before retrying."},
	agents_not_back_dismiss: {kind: "without-id", check: "Check with agents_not_back_read (with machine) to see whether the agent or switch is still listed."},
	repository_renamed: {kind: "without-id", check: "Check with review_run_read or review_report_read to verify whether the renamed history is linked."},
	repository_forget: {kind: "without-id", check: "Check with review_run_read or review_report_read to verify whether the former name was removed."},
	review_repair: {kind: "id-bearing", idField: "requestId", hostLocalHonoursId: true,
		check: "Check with review_run_read for the repository and head commit to see whether repair finished.",
		retryWithId: "Repeat review_repair with the exact same requestId to retrieve that run's answer."},
	review_risk_wrong: {kind: "without-id", check: "Check with review_report_read for that date (or review_risk_read) to verify whether the correction landed."},
	agent_command: {kind: "id-bearing", idField: "sendId", hostLocalHonoursId: true,
		check: "Check with fleet_agents_read before taking further action.",
		retryWithId: "Repeat agent_command with the exact same sendId to query the host's recorded outcome."},
	agent_send: {kind: "id-bearing", idField: "id", hostLocalHonoursId: true,
		check: "Check with agent_inbox_read or repeat only with the same message ID.",
		retryWithId: "Repeat agent_send only with the exact same text, options, and id to check delivery."},
	director_agent_stop: {kind: "without-id", check: "Check with fleet_agents_read (or cairn agent list) to see whether the agent is still running."},
	director_role_set: {kind: "without-id", check: "Check with fleet_agents_read (or tracked_work_ready_read) to verify the agent's current role."},
	director_pane_size: {kind: "without-id", check: "Check with director_pane_size (action: \"read\") to inspect the terminal size setting."},
	director_crew_set: {kind: "without-id", check: "Check with directed_crews_read to see whether the crew is in your directed list."},
} as const satisfies Record<WriteToolName, WriteRecoveryEntry>;

export interface LostAnswerContext {
	readonly args?: Readonly<Record<string, unknown>>; readonly assignedId?: string;
	readonly corpusRoute?: "local" | "forward"; readonly cause?: string;
}

export interface ToolTextResult {
	readonly content: readonly {readonly type: "text"; readonly text: string}[];
	readonly isError?: boolean; readonly structuredContent?: Readonly<Record<string, unknown>>;
}

export interface LostWriteResult extends ToolTextResult {
	readonly isError: true;
	readonly structuredContent: Readonly<{
		outcome: "not-confirmed"; tool: string; retryableBlindly: false; check: string;
		idField?: WriteIdField; id?: string; hostLocalWithoutId?: true;
	}>;
}

/** Returns true when this tool call can mutate state (unknown tools fail closed as writes). */
export function isWriteInvocation(toolName: string, args?: Readonly<Record<string, unknown>>): boolean {
	if (READ_ONLY_TOOL_SET.has(toolName)) return false;
	if (toolName === "design_decision" || toolName === "workflow_change") return args?.action !== "list";
	if (toolName === "pull_request_agent") return args?.agent !== undefined || args?.self === true;
	if (toolName === "tracked_work_workflow_setting") return args?.value !== undefined;
	if (toolName === "director_pane_size") return args?.action !== "read";
	return true;
}

function policyFor(toolName: string): WriteRecoveryEntry | undefined {
	return Object.hasOwn(WRITE_RECOVERY_POLICY, toolName) ? WRITE_RECOVERY_POLICY[toolName as WriteToolName] : undefined;
}

function nonEmptyString(value: unknown): string | undefined {
	return typeof value === "string" && value.trim().length > 0 ? value.trim() : undefined;
}

function lostWriteResult(text: string, structuredContent: LostWriteResult["structuredContent"]): LostWriteResult {
	return {isError: true, content: [{type: "text", text}], structuredContent};
}

/** Formats a lost post-send answer for any write tool without silently retrying. */
export function formatLostWriteAnswer(toolName: string, context: LostAnswerContext = {}): LostWriteResult {
	const entry = policyFor(toolName);
	const causeText = nonEmptyString(context.cause);
	const causeSuffix = causeText === undefined ? "" : ` (${causeText})`;
	if (entry === undefined) {
		const check = "Check the target state with the matching read tool or cairn CLI before retrying.";
		return lostWriteResult(
			`[not-confirmed] ${toolName} was sent, but its answer was lost, so it is not confirmed${causeSuffix}. Do not repeat the write blindly. ${check}`,
			{outcome: "not-confirmed", tool: toolName, retryableBlindly: false, check},
		);
	}
	if (entry.kind === "id-bearing") {
		const id = nonEmptyString(context.args?.[entry.idField]) ?? nonEmptyString(context.assignedId);
		const honoursId = entry.hostLocalHonoursId || context.corpusRoute === "forward";
		if (honoursId && id !== undefined) {
			return lostWriteResult(
				`[not-confirmed] ${toolName} was sent, but its answer was lost, so it is not confirmed (${entry.idField}=${id})${causeSuffix}. Do not repeat blindly without this ID. ${entry.retryWithId} ${entry.check}`,
				{outcome: "not-confirmed", tool: toolName, retryableBlindly: false, idField: entry.idField, id, check: entry.check},
			);
		}
		if (!entry.hostLocalHonoursId && context.corpusRoute === "local") {
			return lostWriteResult(
				`[not-confirmed] ${toolName} was sent, but its answer was lost, so it is not confirmed${causeSuffix}. Host-local corpus writes do not deduplicate ${entry.idField}, so this counts as a write without an ID. Do not repeat the write blindly. ${entry.check}`,
				{outcome: "not-confirmed", tool: toolName, retryableBlindly: false, hostLocalWithoutId: true, check: entry.check},
			);
		}
	}
	return lostWriteResult(
		`[not-confirmed] ${toolName} was sent, but its answer was lost, so it is not confirmed${causeSuffix}. Do not repeat the write blindly. ${entry.check}`,
		{outcome: "not-confirmed", tool: toolName, retryableBlindly: false, check: entry.check},
	);
}

const UNCONFIRMED_CODES: ReadonlySet<string> = new Set([
	"not-confirmed", "unconfirmed", "delivery-unconfirmed", "change-unconfirmed", "decision-unconfirmed",
	"command-unconfirmed", "dismissal-unconfirmed", "no-answer", "invalid-reply",
	"LIVE_DURABILITY_UNCONFIRMED", "DURABILITY_UNCONFIRMED",
]);

const CLEAR_REFUSAL_CODES: ReadonlySet<string> = new Set([
	...Object.keys(CALLER_PANE_REFUSALS),
	"refused", "invalid", "pane-proof-needed", "not-configured", "host-unreachable", "host-too-old",
	"validation-failed", "invalid-change", "invalid-name", "invalid-project-address", "invalid-setting",
	"not-the-director", "no-director-named", "not-signed-in-as-lane", "pane-not-found",
	"workspace-not-connected", "project-not-found", "machine-not-found", "busy", "unavailable", "changed",
	"NO_CORPUS", "config-invalid", "config-error", "connector-relay-down", "canonical-unreachable",
	"not-canonical-machine", "corpus-write-refused", "stale-bundle", "bundle-staleness-unknown",
	"knowledge-text-refused", "knowledge-recorder-busy", "knowledge-recorder-unavailable",
	"unknown-topic", "unknown-project", "caller-not-admitted", "wrong-data-host", "operation-denied",
	"auth", "invalid-request", "stopped", "request-too-large", "unsupported-version", "data-host-unavailable",
	"CONVENTION_VIOLATION", "SECRET_DETECTED", "NOT_A_HANDOFF", "TOPIC_EXISTS", "HANDOFF_ERROR",
	"INVALID_PATH", "INVALID_FILENAME", "INVALID_FRONTMATTER", "ALREADY_EXISTS", "NOT_FOUND",
	"CORPUS_WRITE_REFUSED", "EXPECTED_HASH_REQUIRED", "LIVE_DOC_CONFLICT", "STAGED_DOC_CONFLICT", "STALE_INDEX",
]);

function extractBracketCode(text: string): string | undefined {
	return /^\[([A-Za-z0-9_-]+)(?::[^\]]*)?\]/u.exec(text.trimStart())?.[1];
}

function parseJsonRefusal(text: string): "clear-refusal" | "unconfirmed" | undefined {
	const trimmed = text.trim();
	if (!trimmed.startsWith("{") || !trimmed.endsWith("}")) return undefined;
	try {
		const parsed: unknown = JSON.parse(trimmed);
		if (typeof parsed !== "object" || parsed === null) return undefined;
		const record = parsed as Record<string, unknown>;
		if (record.status !== "refused") return undefined;
		return typeof record.code === "string" && UNCONFIRMED_CODES.has(record.code) ? "unconfirmed" : "clear-refusal";
	} catch (error) {
		console.error("[cairn-mcp] refusal JSON not parsed:", error instanceof Error ? error.name : typeof error);
		return undefined;
	}
}

/** True when an error tool result is a definite refusal that must stay a refusal, never "not confirmed". */
export function isClearRefusal(result: ToolTextResult): boolean {
	if (result.isError !== true) return false;
	const text = result.content.map((part) => part.text).join("\n");
	const structuredCode = nonEmptyString(result.structuredContent?.code);
	if (structuredCode !== undefined && UNCONFIRMED_CODES.has(structuredCode)) return false;
	const bracketCode = extractBracketCode(text);
	if (bracketCode !== undefined) {
		if (UNCONFIRMED_CODES.has(bracketCode)) return false;
		if (bracketCode.startsWith("CONFIG_") || CLEAR_REFUSAL_CODES.has(bracketCode)) return true;
	}
	const jsonVerdict = parseJsonRefusal(text);
	if (jsonVerdict !== undefined) return jsonVerdict === "clear-refusal";
	if (/^not[- ]confirmed\b/imu.test(text) || /\bClose not confirmed\b/u.test(text)) return false;
	if (/^refused(?:[: (,]|\b)/imu.test(text) || /^Stop (?:canceled|failed) before sending\./u.test(text.trimStart())) return true;
	if (/(?:Nothing was sent|Nothing was written|so nothing changed)\./u.test(text)) return true;
	return structuredCode !== undefined && (structuredCode.startsWith("CONFIG_") || CLEAR_REFUSAL_CODES.has(structuredCode));
}

/** Keeps non-error answers and clear refusals intact; maps missing or unconfirmed answers to the write policy. */
export function preserveRefusalOrFormatLostAnswer(
	toolName: string,
	result: ToolTextResult | undefined,
	context: LostAnswerContext = {},
): ToolTextResult {
	if (result !== undefined && (result.isError !== true || isClearRefusal(result))) return result;
	return formatLostWriteAnswer(toolName, context);
}
