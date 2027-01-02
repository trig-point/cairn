/*
 * Lost-answer recovery policy for every non-read-only tool registered by @cairn/mcp.
 * Any answer that came back from the host or tool passes through verbatim; "not confirmed"
 * is emitted only at a transport or handler site where a sent request got no answer.
 */
import type {CairnToolName} from "@cairn/contract";

import {CORPUS_WRITE_LOCAL_HONOURS_OPERATION_ID} from "./forward/forward-write.ts";

export type WriteIdField = "operation_id" | "requestId" | "sendId" | "id";

export type WriteRecoveryEntry =
	| {readonly kind: "id-bearing"; readonly idField: WriteIdField; readonly hostLocalHonoursId: boolean; readonly check: string; readonly retryWithId: string}
	| {readonly kind: "without-id"; readonly check: string};

export const READ_ONLY_TOOL_NAMES = [
	"account_usage_read", "agents_not_back_read",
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
const FORWARDED_OP_RETRY = "On a forwarded write, repeating with the exact same operation_id is safe on the same machine, with the same arguments, while the record is kept.";

export const WRITE_RECOVERY_POLICY = {
	aidb_write: {kind: "id-bearing", idField: "operation_id", hostLocalHonoursId: CORPUS_WRITE_LOCAL_HONOURS_OPERATION_ID,
		check: "For a direct-published document, check with aidb_get on relative_path. Staged documents land under _inbox/ and are invisible to aidb_get and aidb_search until promoted; no read tool inspects _inbox/, so check the Inbox in the app before retrying.",
		retryWithId: FORWARDED_OP_RETRY},
	aidb_update: {kind: "id-bearing", idField: "operation_id", hostLocalHonoursId: CORPUS_WRITE_LOCAL_HONOURS_OPERATION_ID,
		check: "For a direct-published or live handoff update, check with aidb_get on relative_path. Staged updates land under _inbox/, which no read tool inspects; check the Inbox in the app before retrying.",
		retryWithId: FORWARDED_OP_RETRY},
	aidb_propose_topic: {kind: "id-bearing", idField: "operation_id", hostLocalHonoursId: CORPUS_WRITE_LOCAL_HONOURS_OPERATION_ID,
		check: "For a direct-published topic, check with aidb_topics using slug. Staged topic proposals land under _inbox/, which no read tool inspects; check the Inbox in the app before retrying.",
		retryWithId: FORWARDED_OP_RETRY},
	create_handoff: {kind: "id-bearing", idField: "operation_id", hostLocalHonoursId: CORPUS_WRITE_LOCAL_HONOURS_OPERATION_ID,
		check: "Check with aidb_get on relative_path or its handoffs/INDEX.md before retrying.",
		retryWithId: FORWARDED_OP_RETRY},
	knowledge_record: {kind: "id-bearing", idField: "operation_id", hostLocalHonoursId: CORPUS_WRITE_LOCAL_HONOURS_OPERATION_ID,
		check: "Check with knowledge_read using the same topic (and written_form when recording a term in a topic) before retrying.",
		retryWithId: FORWARDED_OP_RETRY},
	knowledge_name_topic: {kind: "id-bearing", idField: "operation_id", hostLocalHonoursId: CORPUS_WRITE_LOCAL_HONOURS_OPERATION_ID,
		check: "Check with knowledge_read passing topic (by topic_id, corpus_slug, or the new name, optionally with list_topics: true) before retrying.",
		retryWithId: FORWARDED_OP_RETRY},
	cockpit_handoff: {kind: "without-id", check: "No read tool inspects the cockpit handoff queue; check the Cairn cockpit window or the local cockpit/handoff directory before retrying."},
	agent_inbox_read: {kind: "without-id", check: "Reading marks entries read without acknowledging them; repeating agent_inbox_read with the same box and cursor (or cairn agent inbox read) is safe."},
	agent_inbox_ack: {kind: "without-id", check: "Check with agent_inbox_read (or cairn agent inbox read) to see which IDs remain unacknowledged; repeating agent_inbox_ack with the same ids is safe."},
	lane_model_settings_write: {kind: "without-id", check: "Check with lane_model_settings_read to verify the current revision and saved settings before retrying."},
	review_model_settings_write: {kind: "without-id", check: "Check with review_model_settings_read to verify the current revision and saved settings before retrying."},
	design_decision: {kind: "without-id", check: "For add or build, check with design_decision (action: \"list\") or cairn decision list before retrying (do not repeat add with different: true without checking). For pivot, no read tool lists open decision pivot asks; check on the Operator asks page before retrying."},
	workflow_change: {kind: "without-id", check: "Check with workflow_change (action: \"list\") or cairn workflow-change list to see whether the change was recorded or withdrawn."},
	pull_request_agent: {kind: "without-id", check: "Check with pull_request_agent (omitting agent and self) or cairn lane pull-request <number> to see who is named."},
	review_findings_record: {kind: "without-id", check: "Where review_run_read is listed (director or orchestrator), check with review_run_read using machine and runId. Lanes have no review_run_read; repeating review_findings_record with the exact same arguments replaces the recorded list safely."},
	tracked_work_add_project: {kind: "without-id", check: "For a project, check with tracked_work_ready_read (all: true). An initiative is not listed as a project row before Linear syncs its projects; repeating tracked_work_add_project with the same url changes nothing if already tracked."},
	tracked_work_set_orchestrator: {kind: "without-id", check: "Check with tracked_work_ready_read (all: true) to verify the project's assigned orchestrator; repeating with the same itemId and name is safe."},
	tracked_work_board_setting_change: {kind: "without-id", check: "Check with tracked_work_board_setting_read to inspect the current board setting before retrying."},
	tracked_work_workflow_setting: {kind: "without-id", check: "Check with tracked_work_workflow_setting (passing itemId without value) to read the current post-merge setting."},
	gateway_endpoint_change: {kind: "without-id", check: "Check with gateway_endpoints_read to verify the endpoint's name, enabled state, and revision before retrying."},
	agents_not_back_dismiss: {kind: "without-id", check: "Check with agents_not_back_read (with machine) to see whether the agent entry or switch is still listed."},
	repository_renamed: {kind: "without-id", check: "No read tool lists recorded repository rename links; repeating repository_renamed with the same from and to is safe and reports if already recorded."},
	repository_forget: {kind: "without-id", check: "No read tool lists recorded repository rename links; repeating repository_forget with the same name is safe and reports if already removed."},
	review_repair: {kind: "id-bearing", idField: "requestId", hostLocalHonoursId: true,
		check: "Check with review_run_read (repository and head) for a stored pass or fail, or repeat review_repair with the exact same requestId.",
		retryWithId: "Repeat review_repair with the exact same requestId to retrieve that run's answer."},
	review_risk_wrong: {kind: "without-id", check: "Check with review_report_read for that daily report's date to see whether the correction was recorded or taken back (review_risk_read does not show it)."},
	agent_command: {kind: "id-bearing", idField: "sendId", hostLocalHonoursId: true,
		check: "No read tool confirms whether the command was typed into the target session; do not send a new command without the same sendId.",
		retryWithId: "Repeat agent_command with the exact same sendId to query the host's recorded outcome without typing again."},
	agent_send: {kind: "id-bearing", idField: "id", hostLocalHonoursId: true,
		check: "No read tool inspects another agent's inbox; do not send again blindly without the same id (confirm with the recipient if no id was recorded).",
		retryWithId: "Repeat agent_send only with the exact same text, options, and id to check delivery without sending twice."},
	director_agent_stop: {kind: "without-id", check: "Check with fleet_agents_read (or cairn agent list) to see whether the agent is still listed before trying again."},
	director_role_set: {kind: "without-id", check: "Check with fleet_agents_read (or cairn agent list --json) to verify the agent's current role before trying again."},
	director_pane_size: {kind: "without-id", check: "Check with director_pane_size (action: \"read\") for the same agent and machine to inspect the current size setting."},
	director_crew_set: {kind: "without-id", check: "Check with directed_crews_read to see whether the crew is in your directed list before trying again."},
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

export type WriteExchangeOutcome =
	| {readonly kind: "answered"; readonly result: ToolTextResult}
	| {readonly kind: "lost"; readonly cause?: string};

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
		const check = "No read check is registered for this tool; verify state before retrying.";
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

/** Passes through any answer that arrived from the host or tool verbatim; formats "not confirmed" only on a lost exchange. */
export function resolveWriteOutcome(
	toolName: string,
	exchange: WriteExchangeOutcome,
	context: LostAnswerContext = {},
): ToolTextResult {
	if (exchange.kind === "answered") return exchange.result;
	return formatLostWriteAnswer(toolName, exchange.cause === undefined ? context : {...context, cause: exchange.cause});
}
