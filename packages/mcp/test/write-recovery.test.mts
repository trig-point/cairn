import assert from "node:assert/strict";
import {rm} from "node:fs/promises";
import {test} from "node:test";

import {CORPUS_READ_TOOL_NAMES, SUGGEST_TOPICS_INTERNAL_READ} from "@cairn/contract";
import {registerCorpusTools, type CorpusWriteToolName} from "@cairn/corpus-core";
import {Client} from "@modelcontextprotocol/sdk/client/index.js";
import {InMemoryTransport} from "@modelcontextprotocol/sdk/inMemory.js";
import {McpServer} from "@modelcontextprotocol/sdk/server/mcp.js";

import {registerDirectorTools} from "../src/director-tools.ts";
import {CORPUS_WRITE_LOCAL_HONOURS_OPERATION_ID, createForwardWrite} from "../src/forward/forward-write.ts";
import {resolveWriteRoute} from "../src/forward/route.ts";
import {registerGuideTool} from "../src/guide-tool.ts";
import {createToolRegistrar} from "../src/tool-registrar.ts";
import {
	formatLostWriteAnswer, isClearRefusal, isWriteInvocation, preserveRefusalOrFormatLostAnswer,
	READ_ONLY_TOOL_NAMES, WRITE_RECOVERY_POLICY,
	type LostAnswerContext, type LostWriteResult, type ToolTextResult, type WriteIdField, type WriteRecoveryEntry,
} from "../src/write-recovery.ts";
import {cairnConfig, configHome} from "./support.mts";

const EXPECTED_WRITE_TOOLS: readonly (readonly [string, "id-bearing", WriteIdField, boolean] | readonly [string, "without-id"])[] = [
	["aidb_write", "id-bearing", "operation_id", false],
	["aidb_update", "id-bearing", "operation_id", false],
	["aidb_propose_topic", "id-bearing", "operation_id", false],
	["create_handoff", "id-bearing", "operation_id", false],
	["knowledge_record", "id-bearing", "operation_id", false],
	["knowledge_name_topic", "id-bearing", "operation_id", false],
	["cockpit_handoff", "without-id"],
	["agent_inbox_ack", "without-id"],
	["lane_model_settings_write", "without-id"],
	["review_model_settings_write", "without-id"],
	["design_decision", "without-id"],
	["workflow_change", "without-id"],
	["pull_request_agent", "without-id"],
	["review_findings_record", "without-id"],
	["tracked_work_add_project", "without-id"],
	["tracked_work_set_orchestrator", "without-id"],
	["tracked_work_board_setting_change", "without-id"],
	["tracked_work_workflow_setting", "without-id"],
	["gateway_endpoint_change", "without-id"],
	["agents_not_back_dismiss", "without-id"],
	["repository_renamed", "without-id"],
	["repository_forget", "without-id"],
	["review_repair", "id-bearing", "requestId", true],
	["review_risk_wrong", "without-id"],
	["agent_command", "id-bearing", "sendId", true],
	["agent_send", "id-bearing", "id", true],
	["director_agent_stop", "without-id"],
	["director_role_set", "without-id"],
	["director_pane_size", "without-id"],
	["director_crew_set", "without-id"],
];

const EXPECTED_READ_ONLY_TOOLS: readonly string[] = [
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
];

async function listAllRegisteredTools() {
	const server = new McpServer({name: "write-recovery-test", version: "1"});
	const environment: NodeJS.ProcessEnv = {};
	const registrar = createToolRegistrar(server, environment);
	registerCorpusTools(server, {
		buildHash: "test", buildTime: "2027-01-01T00:00:00.000Z",
		resolveReadRoot: () => Promise.resolve({root: "/unused", source: "canonical-authoring"}),
	});
	registerDirectorTools(registrar, {environment});
	registerGuideTool(registrar, "test");
	const client = new Client({name: "write-recovery-client", version: "1"});
	const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
	await server.connect(serverTransport);
	await client.connect(clientTransport);
	try { return (await client.listTools()).tools; }
	finally { await client.close(); }
}

void test("WRITE_RECOVERY_POLICY and READ_ONLY_TOOL_NAMES match their independent hand-written totality lists", () => {
	const expectedWriteKeys = EXPECTED_WRITE_TOOLS.map((row) => row[0]).sort();
	assert.deepEqual(Object.keys(WRITE_RECOVERY_POLICY).sort(), expectedWriteKeys);
	const readOnlySorted: string[] = [...READ_ONLY_TOOL_NAMES].sort();
	assert.deepEqual(readOnlySorted, [...EXPECTED_READ_ONLY_TOOLS].sort());
	for (const writeName of expectedWriteKeys) assert.ok(!readOnlySorted.includes(writeName), `${writeName} must not be read-only`);

	for (const expected of EXPECTED_WRITE_TOOLS) {
		const toolName = expected[0] as keyof typeof WRITE_RECOVERY_POLICY;
		const entry: WriteRecoveryEntry = WRITE_RECOVERY_POLICY[toolName];
		assert.equal(entry.kind, expected[1], `${toolName}: kind mismatch`);
		assert.ok(entry.check.trim().length > 0, `${toolName}: check guidance required`);
		if (expected[1] === "id-bearing") {
			assert.equal(entry.kind, "id-bearing");
			assert.equal(entry.idField, expected[2], `${toolName}: idField mismatch`);
			assert.equal(entry.hostLocalHonoursId, expected[3], `${toolName}: hostLocalHonoursId mismatch`);
			assert.ok(entry.retryWithId.trim().length > 0, `${toolName}: retryWithId required`);
		}
	}
});

void test("every dynamically registered McpServer tool is classified as read-only or covered in WRITE_RECOVERY_POLICY", async () => {
	const registered = await listAllRegisteredTools();
	const corpusReads = new Set<string>(CORPUS_READ_TOOL_NAMES);
	const readOnlySet = new Set<string>(READ_ONLY_TOOL_NAMES);
	assert.ok(readOnlySet.has(SUGGEST_TOPICS_INTERNAL_READ));
	assert.equal(registered.length + 1, readOnlySet.size + Object.keys(WRITE_RECOVERY_POLICY).length);

	for (const tool of registered) {
		const markedReadOnly = tool.annotations?.readOnlyHint === true || corpusReads.has(tool.name);
		const inPolicy = Object.hasOwn(WRITE_RECOVERY_POLICY, tool.name);
		if (markedReadOnly) {
			assert.ok(readOnlySet.has(tool.name), `${tool.name} missing from READ_ONLY_TOOL_NAMES`);
			assert.equal(inPolicy, false, `${tool.name} must not appear in WRITE_RECOVERY_POLICY`);
			assert.equal(isWriteInvocation(tool.name), false, `${tool.name} must classify as non-write`);
			continue;
		}
		assert.equal(inPolicy, true, `non-read-only tool ${tool.name} missing from WRITE_RECOVERY_POLICY`);
		const entry = WRITE_RECOVERY_POLICY[tool.name as keyof typeof WRITE_RECOVERY_POLICY];
		if (entry.kind === "id-bearing") {
			const properties = (tool.inputSchema.properties ?? {}) as Record<string, unknown>;
			assert.ok(Object.hasOwn(properties, entry.idField), `${tool.name} schema must declare ${entry.idField}`);
		}
	}
});

void test("lost-answer formatting covers every write tool with exact ID preservation or read check and no blind retry", () => {
	for (const expected of EXPECTED_WRITE_TOOLS) {
		const toolName = expected[0];
		if (expected[1] === "id-bearing") {
			const idField = expected[2];
			const sampleId = `recover-${toolName}-001`;
			const routeContext: LostAnswerContext = expected[3] ? {} : {corpusRoute: "forward"};
			const withCallerId: LostWriteResult = formatLostWriteAnswer(toolName, {args: {[idField]: sampleId}, ...routeContext});
			assert.deepEqual(withCallerId.structuredContent, {
				outcome: "not-confirmed", tool: toolName, retryableBlindly: false, idField, id: sampleId, check: withCallerId.structuredContent.check,
			});
			assert.match(withCallerId.content[0].text, /not confirmed/u);
			assert.ok(withCallerId.content[0].text.includes(`${idField}=${sampleId}`), `${toolName} must carry same ID`);
			assert.match(withCallerId.content[0].text, /Do not repeat blindly/u);
			assert.equal(formatLostWriteAnswer(toolName, {assignedId: `${sampleId}-srv`, ...routeContext}).structuredContent.id, `${sampleId}-srv`);
			const withoutId = formatLostWriteAnswer(toolName, routeContext);
			assert.equal(withoutId.structuredContent.id, undefined);
			assert.match(withoutId.content[0].text, /Do not repeat the write blindly/u);
			assert.ok(withoutId.content[0].text.includes(withoutId.structuredContent.check));
			continue;
		}
		const lost = formatLostWriteAnswer(toolName, {cause: "transport closed"});
		assert.equal(lost.isError, true);
		assert.equal(lost.structuredContent.outcome, "not-confirmed");
		assert.equal(lost.structuredContent.retryableBlindly, false);
		assert.equal(lost.structuredContent.id, undefined);
		assert.match(lost.content[0].text, /not confirmed \(transport closed\)\. Do not repeat the write blindly\./u);
		assert.ok(lost.content[0].text.includes(lost.structuredContent.check));
	}
	const unknownLost = formatLostWriteAnswer("unregistered_future_write");
	assert.equal(unknownLost.structuredContent.retryableBlindly, false);
	assert.match(unknownLost.content[0].text, /not confirmed/u);
	assert.equal(isWriteInvocation("unregistered_future_write"), true);
});

void test("host-local corpus writes do not deduplicate operation_id and count as writes without an ID", async () => {
	assert.equal(CORPUS_WRITE_LOCAL_HONOURS_OPERATION_ID, false);
	const home = await configHome(cairnConfig({nodeId: "mac", canonicalNodeId: "mac", sidecarPort: 8420}));
	try {
		const route = await resolveWriteRoute({XDG_CONFIG_HOME: home.XDG_CONFIG_HOME});
		assert.equal(route.route, "local");
		const forwardWrite = createForwardWrite({
			resolveRoute: () => Promise.resolve(route),
			exchange: () => { throw new Error("host-local corpus write must not call relay exchange"); },
			log: () => undefined,
		}, () => ({kind: "current"}));
		const corpusWrites: readonly CorpusWriteToolName[] = [
			"aidb_write", "aidb_update", "aidb_propose_topic", "create_handoff", "knowledge_record", "knowledge_name_topic",
		];
		for (const toolName of corpusWrites) {
			assert.deepEqual(await forwardWrite(toolName, {operation_id: "host:local-op-001"}), {outcome: "local"});
			assert.deepEqual(await forwardWrite(toolName, {operation_id: "host:local-op-001"}), {outcome: "local"});
			const localLost = formatLostWriteAnswer(toolName, {args: {operation_id: "host:local-op-001"}, corpusRoute: "local"});
			assert.equal(localLost.structuredContent.hostLocalWithoutId, true);
			assert.equal(localLost.structuredContent.id, undefined);
			assert.match(localLost.content[0].text, /counts as a write without an ID/u);
			assert.ok(localLost.content[0].text.includes(localLost.structuredContent.check));
			assert.equal(formatLostWriteAnswer(toolName, {args: {operation_id: "host:local-op-001"}}).structuredContent.id, undefined);
		}
	} finally { await rm(home.XDG_CONFIG_HOME, {recursive: true, force: true}); }
});

void test("mixed read-write tools distinguish read invocations from mutating invocations", () => {
	const cases: readonly [string, Readonly<Record<string, unknown>>, boolean][] = [
		["design_decision", {action: "list"}, false], ["design_decision", {action: "add"}, true],
		["workflow_change", {action: "list"}, false], ["workflow_change", {action: "send"}, true],
		["pull_request_agent", {number: 1}, false], ["pull_request_agent", {number: 1, self: true}, true],
		["pull_request_agent", {number: 1, agent: "lane-1"}, true],
		["tracked_work_workflow_setting", {itemId: "item-1"}, false],
		["tracked_work_workflow_setting", {itemId: "item-1", value: null}, true],
		["director_pane_size", {agent: "lane-1", action: "read"}, false],
		["director_pane_size", {agent: "lane-1", action: "keep"}, true],
	];
	for (const [toolName, args, expected] of cases) assert.equal(isWriteInvocation(toolName, args), expected, toolName);
});

void test("clear refusals stay refusals while lost or unconfirmed outcomes map to not confirmed", () => {
	const refusalTexts = [
		"[refused] The host refused the request.", "[invalid] give agent or parent",
		"[pane-proof-needed] Run cairn director crew add ops instead.",
		"[CONFIG_INVALID] Cairn config failed validation.", "[CONFIG_MISSING] No Cairn config found.",
		"[validation-failed] operation_id invalid. Nothing was sent.",
		"[CONVENTION_VIOLATION] Missing required DataClass frontmatter.", "[SECRET_DETECTED] Refused token-like content.",
		"[not-the-director] This session is not the named director.", "[no-pane-id] This session has no Herdr pane ID.",
		"refused: no agent has that name (send ID agent-command-1)",
		"Checked pane w1:p2.\nrefused (not-allowed): cannot stop a director", "Stop canceled before sending.",
		JSON.stringify({status: "refused", code: "denied", error: "Only the director can save."}),
	];
	for (const text of refusalTexts) {
		const refusal: ToolTextResult = {isError: true, content: [{type: "text", text}]};
		assert.equal(isClearRefusal(refusal), true, `expected clear refusal: ${text}`);
		const preserved = preserveRefusalOrFormatLostAnswer("director_crew_set", refusal);
		assert.strictEqual(preserved, refusal);
		assert.doesNotMatch(preserved.content[0].text, /not confirmed/iu);
	}
	const success: ToolTextResult = {content: [{type: "text", text: "Crew added."}]};
	assert.equal(isClearRefusal(success), false);
	assert.strictEqual(preserveRefusalOrFormatLostAnswer("director_crew_set", success), success);

	const unconfirmedResults: readonly (ToolTextResult | undefined)[] = [
		undefined,
		{isError: true, content: [{type: "text", text: "[delivery-unconfirmed] no reply came back"}]},
		{isError: true, content: [{type: "text", text: "[unconfirmed] The host did not confirm."}]},
		{isError: true, content: [{type: "text", text: "[change-unconfirmed] Not confirmed; read the list before trying again."}]},
		{isError: true, content: [{type: "text", text: "[command-unconfirmed] Not confirmed; do not send it again."}]},
		{isError: true, content: [{type: "text", text: "[LIVE_DURABILITY_UNCONFIRMED] The document may have been written."}]},
		{isError: true, content: [{type: "text", text: "Checked pane w1:p2.\nClose not confirmed."}]},
		{isError: true, content: [{type: "text", text: JSON.stringify({status: "refused", code: "unconfirmed", error: "Could not confirm"})}]},
	];
	for (const unconfirmed of unconfirmedResults) {
		if (unconfirmed !== undefined) assert.equal(isClearRefusal(unconfirmed), false, unconfirmed.content[0].text);
		const recovered = preserveRefusalOrFormatLostAnswer("review_repair", unconfirmed, {args: {requestId: "repair1234"}});
		assert.equal(recovered.isError, true);
		assert.match(recovered.content[0].text, /not confirmed/u);
		assert.ok(recovered.content[0].text.includes("requestId=repair1234"));
	}
});
