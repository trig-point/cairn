import assert from "node:assert/strict";
import {rm, writeFile} from "node:fs/promises";
import {join} from "node:path";
import {test, type TestContext} from "node:test";

import {CORPUS_READ_TOOL_NAMES, SUGGEST_TOPICS_INTERNAL_READ} from "@cairn/contract";
import {buildMemberInstallConfig} from "@cairn/contract/install-config";
import {registerCorpusTools, type CorpusWriteToolName} from "@cairn/corpus-core";
import {Client} from "@modelcontextprotocol/sdk/client/index.js";
import {InMemoryTransport} from "@modelcontextprotocol/sdk/inMemory.js";
import {McpServer} from "@modelcontextprotocol/sdk/server/mcp.js";

import {registerDirectorTools} from "../src/director-tools.ts";
import {CORPUS_WRITE_LOCAL_HONOURS_OPERATION_ID, createForwardWrite} from "../src/forward/forward-write.ts";
import {exchangeCorpusRelay} from "../src/forward/relay-client.ts";
import {resolveWriteRoute} from "../src/forward/route.ts";
import {registerGuideTool} from "../src/guide-tool.ts";
import {createToolRegistrar} from "../src/tool-registrar.ts";
import {
	formatLostWriteAnswer, isWriteInvocation, READ_ONLY_TOOL_NAMES, resolveWriteOutcome, WRITE_RECOVERY_POLICY,
	type LostAnswerContext, type LostWriteResult, type ToolTextResult, type WriteExchangeOutcome,
	type WriteIdField, type WriteRecoveryEntry,
} from "../src/write-recovery.ts";
import {cairnConfig, configHome, fakeRelay, fakeSidecar, LOOPBACK_HOST, SIDECAR_AUTH_TOKEN} from "./support.mts";

const EXPECTED_WRITE_TOOLS: readonly (readonly [string, "id-bearing", WriteIdField, boolean] | readonly [string, "without-id"])[] = [
	["aidb_write", "id-bearing", "operation_id", false], ["aidb_update", "id-bearing", "operation_id", false],
	["aidb_propose_topic", "id-bearing", "operation_id", false], ["create_handoff", "id-bearing", "operation_id", false],
	["knowledge_record", "id-bearing", "operation_id", false], ["knowledge_name_topic", "id-bearing", "operation_id", false],
	["cockpit_handoff", "without-id"], ["agent_inbox_read", "without-id"], ["agent_inbox_ack", "without-id"],
	["lane_model_settings_write", "without-id"], ["review_model_settings_write", "without-id"],
	["design_decision", "without-id"], ["workflow_change", "without-id"], ["pull_request_agent", "without-id"],
	["review_findings_record", "without-id"], ["tracked_work_add_project", "without-id"],
	["tracked_work_set_orchestrator", "without-id"], ["tracked_work_board_setting_change", "without-id"],
	["tracked_work_workflow_setting", "without-id"], ["gateway_endpoint_change", "without-id"],
	["agents_not_back_dismiss", "without-id"], ["repository_renamed", "without-id"], ["repository_forget", "without-id"],
	["review_repair", "id-bearing", "requestId", true], ["review_risk_wrong", "without-id"],
	["agent_command", "id-bearing", "sendId", true], ["agent_send", "id-bearing", "id", true],
	["director_agent_stop", "without-id"], ["director_role_set", "without-id"],
	["director_pane_size", "without-id"], ["director_crew_set", "without-id"],
];

const EXPECTED_READ_ONLY_TOOLS: readonly string[] = [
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
];

async function connectTestServer(context: TestContext, options: {
	readonly environment?: NodeJS.ProcessEnv;
	readonly forwardWrite?: ReturnType<typeof createForwardWrite>;
} = {}) {
	const server = new McpServer({name: "write-recovery-test", version: "1"});
	const environment = options.environment ?? {};
	const registrar = createToolRegistrar(server, environment);
	registerCorpusTools(server, {
		buildHash: "test", buildTime: "2027-01-01T00:00:00.000Z",
		...(options.forwardWrite === undefined ? {} : {forwardWrite: options.forwardWrite}),
		resolveReadRoot: () => Promise.resolve({root: "/unused", source: "canonical-authoring"}),
	});
	let elapsed = 0;
	const clock = {now: () => elapsed, wait: (milliseconds: number) => { elapsed += milliseconds; return Promise.resolve(); }};
	registerDirectorTools(registrar, {environment, clock, checkPane: () => Promise.resolve(undefined)});
	registerGuideTool(registrar, "test");
	const client = new Client({name: "write-recovery-client", version: "1"});
	const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
	await server.connect(serverTransport);
	await client.connect(clientTransport);
	context.after(() => client.close());
	return client;
}

async function callAsToolText(client: Client, name: string, args: Record<string, unknown>): Promise<ToolTextResult> {
	const reply = await client.callTool({name, arguments: args});
	const content = (reply.content as {type: "text"; text: string}[]).map((part) => ({type: "text" as const, text: part.text}));
	return {
		content, ...(reply.isError === true ? {isError: true} : {}),
		...(reply.structuredContent === undefined ? {} : {structuredContent: reply.structuredContent as Record<string, unknown>}),
	};
}

async function memberEnvironment(context: TestContext, port: number): Promise<NodeJS.ProcessEnv> {
	const creds = await configHome();
	context.after(() => rm(creds.XDG_CONFIG_HOME, {recursive: true, force: true}));
	const config = buildMemberInstallConfig({
		nodeId: "member", uplinkUrl: `ws://${LOOPBACK_HOST}:${String(port)}/connector`,
		repositoryRoot: creds.XDG_CONFIG_HOME, environment: {HOME: creds.XDG_CONFIG_HOME},
		nodeProgram: process.execPath, connectorLabel: "fixture",
	});
	const credentialPath = join(creds.XDG_CONFIG_HOME, "credential.json");
	config.connector!.uplink.credentialPath = credentialPath;
	await writeFile(credentialPath, JSON.stringify({nodeId: "member", secret: SIDECAR_AUTH_TOKEN}), {mode: 0o600});
	const configured = await configHome(config);
	context.after(() => rm(configured.XDG_CONFIG_HOME, {recursive: true, force: true}));
	return {XDG_CONFIG_HOME: configured.XDG_CONFIG_HOME, HERDR_PANE_ID: "w1:p7"};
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
		assert.ok(entry.check.trim().length > 0, `${toolName}: check required`);
		if (expected[1] === "id-bearing") {
			assert.equal(entry.kind, "id-bearing");
			assert.equal(entry.idField, expected[2], `${toolName}: idField mismatch`);
			assert.equal(entry.hostLocalHonoursId, expected[3], `${toolName}: hostLocalHonoursId mismatch`);
			assert.ok(entry.retryWithId.trim().length > 0, `${toolName}: retryWithId required`);
			if (expected[2] === "operation_id") {
				assert.match(entry.retryWithId, /same machine.*same arguments.*while the record is kept/u);
			}
		}
	}
	assert.doesNotMatch(WRITE_RECOVERY_POLICY.agent_send.check, /agent_inbox_read/u);
	assert.doesNotMatch(WRITE_RECOVERY_POLICY.agent_command.check, /fleet_agents_read/u);
	assert.doesNotMatch(WRITE_RECOVERY_POLICY.review_risk_wrong.check, /or review_risk_read/u);
	assert.match(WRITE_RECOVERY_POLICY.aidb_write.check, /_inbox\//u);
	assert.match(WRITE_RECOVERY_POLICY.design_decision.check, /pivot/u);
	assert.match(WRITE_RECOVERY_POLICY.review_findings_record.check, /Lanes have no review_run_read/u);
	assert.match(WRITE_RECOVERY_POLICY.knowledge_name_topic.check, /passing topic/u);
});

void test("every dynamically registered McpServer tool is classified as read-only or covered in WRITE_RECOVERY_POLICY", async (context) => {
	const client = await connectTestServer(context);
	const registered = (await client.listTools()).tools;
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

void test("lost-answer formatting covers every write tool and resolveWriteOutcome never rewrites answered results", () => {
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
			assert.ok(withCallerId.content[0].text.includes(`${idField}=${sampleId}`));
			assert.match(withCallerId.content[0].text, /not confirmed/u);
			assert.equal(formatLostWriteAnswer(toolName, {assignedId: `${sampleId}-srv`, ...routeContext}).structuredContent.id, `${sampleId}-srv`);
			assert.equal(formatLostWriteAnswer(toolName, routeContext).structuredContent.id, undefined);
			continue;
		}
		const lost = formatLostWriteAnswer(toolName, {cause: "transport closed"});
		assert.equal(lost.isError, true);
		assert.equal(lost.structuredContent.retryableBlindly, false);
		assert.match(lost.content[0].text, /not confirmed \(transport closed\)\. Do not repeat the write blindly\./u);
		assert.ok(lost.content[0].text.includes(lost.structuredContent.check));
	}
	const unknownLost = resolveWriteOutcome("unregistered_future_write", {kind: "lost", cause: "eof"});
	assert.equal(unknownLost.isError, true);
	assert.match(unknownLost.content[0].text, /not confirmed \(eof\)/u);
	assert.equal(isWriteInvocation("unregistered_future_write"), true);

	const uncatalogedRefusal: ToolTextResult = {isError: true, content: [{type: "text", text: "unknown agent x"}]};
	const answered: WriteExchangeOutcome = {kind: "answered", result: uncatalogedRefusal};
	assert.strictEqual(resolveWriteOutcome("director_crew_set", answered), uncatalogedRefusal);
});

void test("corpus writes: host-local counts without an ID while forwarded refusals stay refusals and closed relays keep operation_id", async (context) => {
	assert.equal(CORPUS_WRITE_LOCAL_HONOURS_OPERATION_ID, false);
	const localHome = await configHome(cairnConfig({nodeId: "mac", canonicalNodeId: "mac", sidecarPort: 8420}));
	context.after(() => rm(localHome.XDG_CONFIG_HOME, {recursive: true, force: true}));
	const localRoute = await resolveWriteRoute({XDG_CONFIG_HOME: localHome.XDG_CONFIG_HOME});
	assert.equal(localRoute.route, "local");
	const localForward = createForwardWrite({
		resolveRoute: () => Promise.resolve(localRoute),
		exchange: () => { throw new Error("host-local write must not call relay"); },
		log: () => undefined,
	}, () => ({kind: "current"}));
	const corpusWrites: readonly CorpusWriteToolName[] = [
		"aidb_write", "aidb_update", "aidb_propose_topic", "create_handoff", "knowledge_record", "knowledge_name_topic",
	];
	for (const toolName of corpusWrites) {
		assert.deepEqual(await localForward(toolName, {operation_id: "host:local-op-001"}), {outcome: "local"});
		assert.deepEqual(await localForward(toolName, {operation_id: "host:local-op-001"}), {outcome: "local"});
		const localLost = formatLostWriteAnswer(toolName, {args: {operation_id: "host:local-op-001"}, corpusRoute: "local"});
		assert.equal(localLost.structuredContent.hostLocalWithoutId, true);
		assert.equal(localLost.structuredContent.id, undefined);
		assert.equal(formatLostWriteAnswer(toolName, {args: {operation_id: "host:local-op-001"}}).structuredContent.id, undefined);
	}

	const relay = await fakeRelay((request) => {
		if (request.operationId === "op-conflict-001") {
			return {relay: 1, operationId: request.operationId, sent: true, result: {outcome: "error", code: "operation-conflict", message: "different arguments"}};
		}
		return "close";
	});
	context.after(() => relay.close());
	const memberHome = await configHome(cairnConfig({nodeId: "member", canonicalNodeId: "mac", sidecarPort: 8420, connectorStateRoot: relay.stateRoot}));
	context.after(() => rm(memberHome.XDG_CONFIG_HOME, {recursive: true, force: true}));
	const client = await connectTestServer(context, {
		forwardWrite: createForwardWrite({
			resolveRoute: () => resolveWriteRoute({XDG_CONFIG_HOME: memberHome.XDG_CONFIG_HOME}),
			exchange: (target, request) => exchangeCorpusRelay(target, request),
			log: () => undefined,
		}, () => ({kind: "current"})),
	});
	const refusal = await callAsToolText(client, "aidb_write", {relative_path: "_global/a/b.md", content: "# A\n", operation_id: "op-conflict-001"});
	assert.equal(refusal.isError, true);
	assert.match(refusal.content[0].text, /^\[operation-conflict\] different arguments/u);
	assert.strictEqual(resolveWriteOutcome("aidb_write", {kind: "answered", result: refusal}), refusal);

	const lostReply = await callAsToolText(client, "aidb_write", {relative_path: "_global/a/b.md", content: "# A\n", operation_id: "op-lost-001"});
	assert.equal(lostReply.isError, true);
	assert.match(lostReply.content[0].text, /^\[delivery-unconfirmed\]/u);
	assert.equal(lostReply.structuredContent?.operationId, "op-lost-001");
});

void test("real director handlers preserve refusals verbatim, report unconfirmed on internal or dropped replies, and classify mixed tools", async (context) => {
	let mode: "refuse" | "internal" = "refuse";
	const sidecar = await fakeSidecar((frame) => {
		if (mode === "internal") return {type: "error", code: "internal", message: "host failed after send"};
		if (frame.type === "repository.rename.request") {
			const operation = frame.operation as {action: string};
			return operation.action === "renamed"
				? {type: "error", code: "unauthorized", message: "denied"}
				: {type: "repository.rename.result", outcome: "refused", reason: "The host has no review store"};
		}
		if (frame.type === "director.crew.request") return {type: "director.crew.result", outcome: "refused", reason: "name-taken"};
		if (frame.type === "tracked-work.director.request") return {type: "tracked-work.director.result", result: {kind: "error", code: "invalid-project-address"}};
		return {type: "agent.message.result", outcome: "refused", reason: "unknown agent x", unsearched: []};
	});
	context.after(() => sidecar.close());
	const client = await connectTestServer(context, {environment: await memberEnvironment(context, sidecar.port)});

	const renameRefusal = await callAsToolText(client, "repository_renamed", {from: "acme/old", to: "acme/new"});
	assert.match(renameRefusal.content[0].text, /^\[refused\]/u);
	assert.strictEqual(resolveWriteOutcome("repository_renamed", {kind: "answered", result: renameRefusal}), renameRefusal);

	const forgetRefusal = await callAsToolText(client, "repository_forget", {name: "acme/old"});
	assert.equal(forgetRefusal.content[0].text, "The host has no review store");
	assert.strictEqual(resolveWriteOutcome("repository_forget", {kind: "answered", result: forgetRefusal}), forgetRefusal);

	const crewRefusal = await callAsToolText(client, "director_crew_set", {crew: "ops", action: "add"});
	assert.equal(crewRefusal.content[0].text, "refused: name-taken");
	assert.strictEqual(resolveWriteOutcome("director_crew_set", {kind: "answered", result: crewRefusal}), crewRefusal);

	const addRefusal = await callAsToolText(client, "tracked_work_add_project", {url: `https://${["tracker", "example", "test"].join(".")}/bad`});
	assert.match(addRefusal.content[0].text, /^\[invalid-project-address\]/u);
	assert.strictEqual(resolveWriteOutcome("tracked_work_add_project", {kind: "answered", result: addRefusal}), addRefusal);

	const sendRefusal = await callAsToolText(client, "agent_send", {agent: "ghost", text: "hi"});
	assert.match(sendRefusal.content[0].text, /^refused, nothing typed to ghost: unknown agent x/u);
	assert.strictEqual(resolveWriteOutcome("agent_send", {kind: "answered", result: sendRefusal}), sendRefusal);

	mode = "internal";
	const renameInternal = await callAsToolText(client, "repository_renamed", {from: "acme/old", to: "acme/new"});
	assert.match(renameInternal.content[0].text, /^\[unconfirmed\]/u);
	const crewInternal = await callAsToolText(client, "director_crew_set", {crew: "ops", action: "add"});
	assert.match(crewInternal.content[0].text, /^\[unconfirmed\]/u);
	const sendInternal = await callAsToolText(client, "agent_send", {agent: "lane-1", text: "hi", id: "msg-id-001"});
	assert.match(sendInternal.content[0].text, /^not confirmed for lane-1.*\(message ID msg-id-001\)$/u);

	const droppingSidecar = await fakeSidecar(() => undefined, {closeOnRequest: 1011});
	context.after(() => droppingSidecar.close());
	const droppingClient = await connectTestServer(context, {environment: await memberEnvironment(context, droppingSidecar.port)});
	const forgetDropped = await callAsToolText(droppingClient, "repository_forget", {name: "acme/old"});
	assert.match(forgetDropped.content[0].text, /^\[unconfirmed\]/u);

	const mixedCases: readonly [string, Readonly<Record<string, unknown>>, boolean][] = [
		["agent_inbox_read", {}, true],
		["design_decision", {action: "list"}, false], ["design_decision", {action: "add"}, true],
		["workflow_change", {action: "list"}, false], ["workflow_change", {action: "send"}, true],
		["pull_request_agent", {number: 1}, false], ["pull_request_agent", {number: 1, self: true}, true],
		["tracked_work_workflow_setting", {itemId: "item-1"}, false], ["tracked_work_workflow_setting", {itemId: "item-1", value: null}, true],
		["director_pane_size", {agent: "lane-1", action: "read"}, false], ["director_pane_size", {agent: "lane-1", action: "keep"}, true],
	];
	for (const [toolName, args, expected] of mixedCases) assert.equal(isWriteInvocation(toolName, args), expected, toolName);
});
