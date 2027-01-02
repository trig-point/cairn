import assert from "node:assert/strict";
import {createHash} from "node:crypto";
import {tmpdir} from "node:os";
import {mkdir, rm, writeFile} from "node:fs/promises";
import {dirname, join} from "node:path";
import {test, type TestContext} from "node:test";
import {fileURLToPath} from "node:url";

import {startLocalReviewHistoryListener} from "@cairn/connector/local-review-history";
import {agentInboxRequestSchema, agentPreviousConversationRequestSchema, agentPreviousConversationResultSchema, AGENT_MESSAGE_ID_CONFLICT, AGENT_MESSAGE_MAX_BYTES, CORPUS_READER_MCP_CLIENT_NAME, DEFAULT_LANE_MODEL_SETTINGS, defaultReviewModelSettings, LANE_MODEL_SETTINGS_CACHE_PREFIX, REVIEW_MODEL_SETTINGS_CACHE_PREFIX, REVIEW_MODEL_SETTINGS_UNSET, reviewModelSettingsAnswerSchema, type ReviewModelSettingsAnswer, PROVIDER_ENDPOINTS_DEADLINE_MILLISECONDS, PULL_REQUEST_GITHUB_LIMIT_TEXT, PULL_REQUEST_POINTS_BUDGET_TEXT, PULL_REQUEST_READ_CHANGED, PULL_REQUEST_READ_NOTICE, PULL_REQUEST_REVIEW_NO_TARGET_BRANCH, pullRequestConnectReason, pullRequestReadPayload, USAGE_LIMITS_WAIT_MS, USAGE_REQUEST_DEADLINE_MS} from "@cairn/contract";
import {resolveFleetStatePath} from "@cairn/contract/config";
import {CONNECT_RETRY_BUDGET_MILLISECONDS} from "@cairn/contract/connect-retry";
import {LANE_UPLINK_PATH, machineSubprotocols, PROVIDER_USAGE_VERSION, type UsageSnapshot} from "@cairn/contract/fleet";
import {buildMemberInstallConfig} from "@cairn/contract/install-config";
import {encodeTrackedWorkSummary, filterDirectedProjects, type TrackedWorkSummary} from "@cairn/contract/tracked-work-page";
import {trackedWorkSamplePage} from "@cairn/contract/tracked-work-page/testing";
import {runWindowsServiceTool, withNativeFileHelper} from "@cairn/host-service";
import type {PaneCheck} from "@cairn/host-service/plane-client";
import {Client} from "@modelcontextprotocol/sdk/client/index.js";
import {StdioClientTransport} from "@modelcontextprotocol/sdk/client/stdio.js";
import {InMemoryTransport} from "@modelcontextprotocol/sdk/inMemory.js";
import {McpServer} from "@modelcontextprotocol/sdk/server/mcp.js";

import {makePrivateFixtureDirectory, setFixturePrivacy} from "../../../test-support/fixture-privacy.mts";
import {askHost, PANE_SIZE_STATES, registerDirectorTools} from "../src/director-tools.ts";
import {createToolRegistrar} from "../src/tool-registrar.ts";
import {readLaneModelSettings} from "../src/lane-model-settings.ts";
import {readReviewModelSettings} from "@cairn/connector";
import {configHome, fakeSidecar, LOOPBACK_HOST, SIDECAR_AUTH_TOKEN} from "./support.mts";
import {bundlePath} from "../scripts/smoke-support.mts";

const PANE = "w1:p7";
const ADDRESS = `https://${["tracker", "example", "test"].join(".")}/acme/project/example-1`;
const ADD = {name: "tracked_work_add_project", arguments: {url: ADDRESS}};
const setTo = (name: string | null) => ({name: "tracked_work_set_orchestrator", arguments: {itemId: "item-1", name}});
const DIRECTOR_TOOLS = [
	"account_usage_read",
	"agent_command",
	"agents_not_back_dismiss",
	"agents_not_back_read",
	"directed_crews_read",
	"director_agent_stop",
	"director_crew_set",
	"director_pane_size",
	"director_role_set",
	"gateway_endpoint_change",
	"gateway_endpoints_read",
	"gateway_keys_read",
	"lane_copies_read",
	"lane_model_settings_write",
	"lifted_stops",
	"machines_read",
	"paid_agents_read",
	"repository_forget",
	"repository_renamed",
	"review_model_settings_write",
	"review_repair",
	"review_report_read",
	"review_risk_read",
	"review_risk_wrong",
	"review_run_read",
	"role_move_read",
	"startup_asks_read",
	"tracked_work_add_project",
	"tracked_work_board_setting_change",
	"tracked_work_board_setting_read",
	"tracked_work_may_start",
	"tracked_work_pull_request_read",
	"tracked_work_ready_read",
	"tracked_work_set_orchestrator",
	"tracked_work_starts_read",
	"tracked_work_workflow_setting",
];
/** Listed for every agent. */
const EVERY_AGENT_TOOLS = ["agent_inbox_ack", "agent_inbox_read", "agent_send", "fleet_agents_read", "previous_conversation_read", "design_decision", "receipt_check", "workflow_change", "pull_request_agent", "review_findings_record", "lane_model_settings_read", "review_model_settings_read"];
const FIRST_SETTING = {sequence: 0, listed: [], limit: 1, operatorFromRound: 4, unreadable: [], setAt: null, setBy: null};
const SETTING = {...FIRST_SETTING, sequence: 1, listed: ["item-1"], projects: ["item-1"], skipped: [], setAt: "2026-12-25T10:00:00.000Z", setBy: {kind: "host-command"}, previous: FIRST_SETTING};
const USAGE = {name: "account_usage_read", arguments: {}};
const SNAPSHOT = {version: PROVIDER_USAGE_VERSION, evaluatedAt: "2026-09-21T14:13:20.000Z", nextFreshnessInMs: 60_000, providers: {
	claude: {status: "fresh", observedAt: "2026-09-21T14:13:20.000Z", accounts: [{provider: "claude", displayLabel: "Personal", observedAt: "2026-09-21T14:13:20.000Z", accountState: "active",
		fiveHour: {status: "available", percentUsed: 42, resetAt: null, measuredAt: null, stale: false}, weekly: {status: "unavailable"}}]},
	codex: {status: "unconfigured"},
}, gemini: {status: "available",
	accounts: {status: "read", rows: [{state: "refused", pausedUntil: null, counts: null}], readAt: "2026-09-21T14:13:20.000Z", stale: false},
	keys: {status: "read", rows: [], readAt: "2026-09-21T14:13:20.000Z", stale: false}}} satisfies UsageSnapshot;
const usageReply = (snapshot: string) => ({type: ["usage", "snapshot"].join("."), snapshot});
const KEYS = {name: "gateway_keys_read", arguments: {}};
const STARTUPS = {name: "startup_asks_read", arguments: {}};
const MAY_START = {name: "tracked_work_may_start", arguments: {key: "CAI-1"}};
const PULL_READ = {name: "tracked_work_pull_request_read", arguments: {repository: "Acme/App", number: 42}};
const notBack = (machine?: string) => ({name: "agents_not_back_read", arguments: machine === undefined ? {} : {machine}});
const DISMISS = {name: "agents_not_back_dismiss", arguments: {machine: "alpha", agentId: "agent-1"}};
const LISTED = {nodeId: "alpha", state: "listed", since: "2026-12-24T10:00:00.000Z",
	entries: [{cairnAgentId: "agent-2", name: "lane-two", kind: "claude", paneId: "w1:p2", reason: "pane closed", working: false}]};
const SILENT = {nodeId: "beta", state: "no-answer", reason: "not connected"};
const COMMAND = {name: "agent_command", arguments: {agent: "lane-one", command: "reconnect-tools"}};
const LANE = {type: "agent.state", nodeId: "member", agentId: "agent-one", occurrenceId: "occurrence-one", name: "lane-one", sessionId: "session-one",
	paneId: "w1:p2", parentAgentId: null, questionId: null, state: "waiting", agentKind: "claude"};
/** The agent list, the reply that ends it, and then the command's lease notice ahead of its answer. */
const LEASE_NOTICE = {type: "lease.released", nodeId: "member", sessionId: "session-one", epoch: 1, reason: "released"};
const commandPlane = (answer: Record<string, unknown>, notices: Record<string, unknown>[] = [LEASE_NOTICE]) => (frame: Record<string, unknown>) =>
	frame.type === "agent.feed.subscribe" ? LANE : frame.type === "lease.release" ? {type: "error", code: "no-lease", message: "none"} : [...notices, {type: "agent.command.result", ...answer}];
const restarts = (...machines: Record<string, unknown>[]) => ({type: ["agent", "restarts", "result"].join("."), machines});
const COPIES_RESULT = ["lane", "copies", "result"].join(".");
const startups = (value: Record<string, unknown>) => ({type: "director.startup-asks.result", result: value});
const ready = (name?: string) => ({name: "tracked_work_ready_read", arguments: name === undefined ? {} : {name}});
const ENDPOINTS = {name: "gateway_endpoints_read", arguments: {}};
const REVISION = "r".repeat(43);
const change = (op: string, extra: Record<string, string> = {}) => ({name: "gateway_endpoint_change", arguments: {op, name: "local", revision: REVISION, ...extra}});
const gatewayReply = (answer: Record<string, unknown>) => ({type: "director.gateway.result", result: {kind: "answered", reply: JSON.stringify(answer)}});
const report = (date: string, data?: boolean) => ({name: "review_report_read", arguments: {date, ...(data === undefined ? {} : {data})}});
type StoreResult = Awaited<ReturnType<Parameters<typeof startLocalReviewHistoryListener>[2]>>;
const stored = (value: unknown, isError?: boolean): StoreResult => ({outcome: "tool-result",
	result: {...(isError === true ? {isError} : {}), content: [{type: "text", text: JSON.stringify(value)}]}});
const FAILURES = [{nodeId: "gateway", balancer: "codex", reason: "container-mismatch", removedNodeIds: ["alpha"], withoutKeyNodeIds: ["beta"]}];
const healthReply = (gatewayKeyFailures?: typeof FAILURES) => ({type: ["fleet", "health", "snapshot"].join("."), version: "1",
	readings: [{kind: "host", nodeId: "host", source: "host-reply", state: "live", ageMs: 0, expiresInMs: 15_000}],
	...(gatewayKeyFailures === undefined ? {} : {gatewayKeyFailures})});
type FakeOptions = Parameters<typeof fakeSidecar>[1];

/** A machine with a lane credential for `port`, and a client on the two tools in this process. */
async function machine(context: TestContext, port: number, environment: NodeJS.ProcessEnv = {HERDR_PANE_ID: PANE}, checkPane: PaneCheck = () => Promise.resolve(undefined),
	stateRoot?: string, timeoutSignal?: (milliseconds: number) => AbortSignal) {
	const home = await configHome();
	context.after(() => rm(home.XDG_CONFIG_HOME, {recursive: true, force: true}));
	const config = buildMemberInstallConfig({nodeId: "member", uplinkUrl: `ws://${LOOPBACK_HOST}:${String(port)}/connector`, repositoryRoot: home.XDG_CONFIG_HOME,
		environment: {HOME: home.XDG_CONFIG_HOME}, nodeProgram: process.execPath, connectorLabel: "fixture"});
	const credentialPath = join(stateRoot ?? home.XDG_CONFIG_HOME, "credential.json");
	config.connector!.uplink.credentialPath = credentialPath;
	await writeFile(credentialPath, JSON.stringify({nodeId: "member", secret: SIDECAR_AUTH_TOKEN}), {mode: 0o600});
	if (stateRoot !== undefined) {
		config.connector!.paths.stateRoot = stateRoot;
		config.reviewHistory = {dataHostNodeId: "host"};
	}
	const configured = await configHome(config);
	context.after(() => rm(configured.XDG_CONFIG_HOME, {recursive: true, force: true}));
	const server = new McpServer({name: "director-tools-test", version: "1"});
	let time = 0;
	const clock = {now: () => time, wait: (milliseconds: number) => { time += milliseconds; return Promise.resolve(); }};
	const options = {environment: {XDG_CONFIG_HOME: configured.XDG_CONFIG_HOME, ...environment}, clock, checkPane, ...(timeoutSignal === undefined ? {} : {timeoutSignal})};
	registerDirectorTools(createToolRegistrar(server, environment), options);
	const client = new Client({name: "director-tools-test", version: "1"});
	const [near, far] = InMemoryTransport.createLinkedPair();
	await server.connect(far);
	await client.connect(near);
	context.after(() => client.close());
	const call = async (request: typeof ADD | ReturnType<typeof setTo> | typeof USAGE | typeof KEYS | typeof STARTUPS | typeof MAY_START | typeof ENDPOINTS | ReturnType<typeof ready> | ReturnType<typeof change> | ReturnType<typeof report> | ReturnType<typeof notBack> | typeof DISMISS | {name: string; arguments: Record<string, unknown>}, signal?: AbortSignal) => {
		const {content, isError} = await client.callTool(request, undefined, signal === undefined ? undefined : {signal});
		return {text: (content as {text: string}[]).map(part => part.text).join("\n"), isError: isError === true};
	};
	return {call, client, credentialPath, options, configPath: configured.configPath};
}

const host = async (context: TestContext, reply: Parameters<typeof fakeSidecar>[0], options?: FakeOptions) => {
	const sidecar = await fakeSidecar(reply, options);
	context.after(() => sidecar.close());
	return sidecar;
};
const result = (value: Record<string, unknown>) => ({type: "tracked-work.director.result", result: value});
const modelSettingsReply = (answer: string) => ({type: "lane-model-settings.result", answer});

void test("role_move_read sends move-status over the plane, marks damaged readings as errors, and maps unavailable", async context => {
	const journal = {kind: "journal", id: "gateways-2", direction: "forward", end: null, step: "copy", since: "2026-12-29T00:00:00.000Z", next: "start", reason: "Waiting for the new machine"};
	const damaged = {kind: "damaged", path: "/state/role-move.json", reason: "Unexpected end of JSON input"};
	const journalWithRecordProblem = {...journal, recordProblem: {path: "/state/host-record.json", reason: "Unexpected token"}};
	const record = {kind: "record", role: "gateways", number: 1, machine: "new", previousMachine: "old", outcome: "open", since: "2026-12-29T00:00:00.000Z", detail: "The detailed step journal is on the machine running the move."};
	const none = {kind: "none", detail: "No move journal or active move is recorded on the host."};
	for (const [reply, expected] of [
		[result({kind: "move-status", reading: journal}), {text: JSON.stringify(journal), isError: false}],
		[result({kind: "move-status", reading: record}), {text: JSON.stringify(record), isError: false}],
		[result({kind: "move-status", reading: none}), {text: JSON.stringify(none), isError: false}],
		[result({kind: "move-status", reading: damaged}), {text: JSON.stringify(damaged), isError: true}],
		[result({kind: "move-status", reading: journalWithRecordProblem}), {text: JSON.stringify(journalWithRecordProblem), isError: true}],
		[result({kind: "error", code: "unavailable"}), {text: "[move-unavailable] The host could not read its move status.", isError: true}],
		[result({kind: "error", code: "not-the-director"}), {text: "[not-the-director] This session is not the named director.", isError: true}],
	] as const) {
		const sidecar = await host(context, () => reply);
		const {call} = await machine(context, sidecar.port);
		assert.deepEqual(await call({name: "role_move_read", arguments: {}}), expected);
		assert.partialDeepStrictEqual(sidecar.connections[0]?.frames.at(-1), {
			type: "tracked-work.director.request", paneId: PANE, operation: {action: "move-status"},
		});
	}
});

void test("move read reports when the host cannot be reached", async context => {
	const sidecar = await host(context, () => ({}), {closeOnRequest: 1011});
	const {call} = await machine(context, sidecar.port);
	assert.deepEqual(await call({name: "role_move_read", arguments: {}}),
		{text: "[no-answer] The host did not answer the request.", isError: true});
});

void test("lane model settings read uses machine admission before a pane exists and saves the last answer", async context => {
	const document = DEFAULT_LANE_MODEL_SETTINGS;
	const readAt = "2026-12-28T20:00:00.000Z";
	const copy = {status: "fresh", document, revision: "a".repeat(64), readAt, savedAt: readAt, savedBy: "Operator"};
	const answer = {...copy, notOffered: [{provider: "gemini", model: "gemini-helium"}]};
	let replyJson = JSON.stringify(answer);
	let refusing = false;
	let closing = false;
	const sidecar = await fakeSidecar((_frame, socket) => {
		if (closing) {
			socket.close(1000, "uplink server closing");
			return undefined;
		}
		if (refusing) return {type: "error", code: "unauthorized", message: "Read refused"};
		return modelSettingsReply(replyJson);
	});
	const stateHome = await makePrivateFixtureDirectory("lane-settings-");
	context.after(() => rm(stateHome, {recursive: true, force: true}));
	try {
		const {call, options} = await machine(context, sidecar.port, {CAIRN_AGENT_KIND: "lane", XDG_STATE_HOME: stateHome});
		assert.deepEqual(await readLaneModelSettings(options.environment, undefined, options.clock), answer);
		const reply = await call({name: "lane_model_settings_read", arguments: {}});
		assert.equal(reply.isError, false);
		assert.deepEqual(JSON.parse(reply.text), answer);
		assert.deepEqual(sidecar.connections[0]?.frames.at(-1)?.operation, {op: "read"});
		replyJson = "{broken";
		assert.equal((await readLaneModelSettings(options.environment, undefined, options.clock)).status, "unreadable");
		await context.test("an orderly close uses the saved copy and an explicit refusal does not", async () => {
			refusing = true;
			assert.deepEqual(await readLaneModelSettings(options.environment, undefined, options.clock),
				{status: "unreadable", error: "Host refused model settings request"});
			closing = true;
			assert.deepEqual(await readLaneModelSettings(options.environment, undefined, options.clock), {status: "saved-copy", copy});
		});
		await sidecar.close();
		assert.deepEqual(await readLaneModelSettings(options.environment, undefined, options.clock), {status: "saved-copy", copy});
	} finally {
		await sidecar.close();
	}
});

void test("lane settings find the saved copy written before the cache name changed", async context => {
	const copy = {status: "not-set", revision: "unset", readAt: "2026-12-28T20:00:00.000Z"} as const;
	const sidecar = await host(context, (_frame, socket) => { socket.close(1000, "host stopped"); return undefined; });
	const stateHome = await makePrivateFixtureDirectory("lane-legacy-copy-");
	context.after(() => rm(stateHome, {recursive: true, force: true}));
	const {options} = await machine(context, sidecar.port, {XDG_STATE_HOME: stateHome});
	const url = `ws://${LOOPBACK_HOST}:${String(sidecar.port)}${LANE_UPLINK_PATH}`;
	const hash = createHash("sha256").update(JSON.stringify([url, "member"])).digest("hex");
	const directory = dirname(resolveFleetStatePath(undefined, options.environment));
	await mkdir(directory, {recursive: true});
	await writeFile(join(directory, `${LANE_MODEL_SETTINGS_CACHE_PREFIX}${hash}.json`), JSON.stringify({status: "saved-copy", copy}));
	assert.deepEqual(await readLaneModelSettings(options.environment, () => undefined, options.clock), {status: "saved-copy", copy});
});

void test("the built settings command returns JSON and exits before building the tool server", async context => {
	const answer = {status: "not-set", revision: "unset", readAt: "2026-12-28T20:00:00.000Z"};
	let response: object = answer;
	const sidecar = await host(context, () => modelSettingsReply(JSON.stringify(response)));
	const stateHome = await makePrivateFixtureDirectory("lane-settings-command-");
	context.after(() => rm(stateHome, {recursive: true, force: true}));
	const {options} = await machine(context, sidecar.port, {XDG_STATE_HOME: stateHome, HOME: stateHome, USERPROFILE: stateHome});
	const preload = "process.env = new Proxy(process.env, { get(target, key) { if (key === 'CAIRN_PUBLISHER_LIFETIME_FD') throw new Error('Tool server constructed'); return Reflect.get(target, key); } });";
	const run = () => runWindowsServiceTool(process.execPath, [
		`--import=data:text/javascript,${encodeURIComponent(preload)}`, bundlePath, "--read-lane-model-settings",
	], options.environment);
	const good = await run();
	assert.equal(good.exitCode, 0, good.stderr);
	assert.equal(good.stdout, JSON.stringify(answer) + "\n");
	response = {status: "unreadable", error: "Saved model settings are invalid"};
	const unreadable = await run();
	assert.equal(unreadable.exitCode, 1);
	assert.equal(unreadable.stdout, JSON.stringify(response) + "\n");
});

void test("lane model settings write sends the pane and change and reports an unconfirmed save", async context => {
	const sidecar = await host(context, () => ({type: "error", code: "internal", message: "Write outcome unknown"}));
	const {call} = await machine(context, sidecar.port);
	const change = {revision: "a".repeat(64), document: null};
	const response = await call({name: "lane_model_settings_write", arguments: change});
	assert.deepEqual(response, {isError: true, text: JSON.stringify({status: "unreadable", error: "Model settings save unconfirmed"})});
	assert.partialDeepStrictEqual(sidecar.connections[0]?.frames.at(-1), {
		type: "lane-model-settings.request", operation: {op: "write", paneId: PANE, change: JSON.stringify(change)},
	});
});

const REVIEW_SETTINGS_READ = {name: "review_model_settings_read", arguments: {}};
const reviewSettingsWrite = (input: Record<string, unknown>) => ({name: "review_model_settings_write", arguments: input});
const reviewSettingsReply = (answer: ReviewModelSettingsAnswer | string) => ({
	type: "review-model-settings.result", answer: typeof answer === "string" ? answer : JSON.stringify(answer),
});

void test("review model settings CLI and MCP use saved readings only when the host does not answer", async context => {
	const readAt = "2026-12-31T16:00:00.000Z";
	const fresh = {status: "fresh" as const, document: defaultReviewModelSettings(), revision: "a".repeat(64), readAt,
		savedAt: readAt, savedBy: "Director", previous: null, notOffered: []} satisfies ReviewModelSettingsAnswer;
	const reset = {status: "not-set", revision: "b".repeat(64), readAt: "2026-12-31T16:01:00.000Z", previous: null} as const;
	let answer: ReviewModelSettingsAnswer = fresh;
	let behavior: "answer" | "close" | "refuse" | "malformed" = "answer";
	const sidecar = await host(context, (_frame, socket) => {
		if (behavior === "close") { socket.close(1000, "host stopped"); return undefined; }
		if (behavior === "refuse") return {type: "error", code: "unauthorized", message: "Refused"};
		if (behavior === "malformed") return reviewSettingsReply("{invalid");
		return reviewSettingsReply(answer);
	});
	const stateHome = await makePrivateFixtureDirectory("review-settings-");
	context.after(() => rm(stateHome, {recursive: true, force: true}));
	const {call, options} = await machine(context, sidecar.port, {XDG_STATE_HOME: stateHome, HOME: stateHome, USERPROFILE: stateHome});
	const cli = () => runWindowsServiceTool(process.execPath, [fileURLToPath(new URL("../../cli/dist/bin.js", import.meta.url)), "review-panel", "model-settings", "--json"], options.environment);
	const check = async (expected: object, exitCode = 0) => {
		const command = await cli();
		assert.equal(command.exitCode, exitCode, command.stderr);
		assert.deepEqual(JSON.parse(command.stdout), expected);
		assert.match(command.stderr, /cairn: reading review model settings \(0s\)/u);
		assert.match(command.stderr, /revision: .*read at:/u);
		const tool = await call(REVIEW_SETTINGS_READ);
		assert.equal(tool.isError, exitCode !== 0);
		assert.deepEqual(JSON.parse(tool.text), expected);
	};
	await check(fresh);
	behavior = "close";
	const copy = {status: fresh.status, document: fresh.document, revision: fresh.revision, readAt: fresh.readAt,
		savedAt: fresh.savedAt, savedBy: fresh.savedBy, previous: fresh.previous};
	await check({status: "saved-copy", copy});
	behavior = "refuse";
	const refused = await cli();
	assert.equal(refused.exitCode, 1);
	const unreadable = reviewModelSettingsAnswerSchema.parse(JSON.parse(refused.stdout));
	assert.equal(unreadable.status, "unreadable");
	assert.equal(unreadable.revision, null);
	assert.ok(typeof unreadable.readAt === "string");
	assert.match(unreadable.readAt, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/u);
	assert.ok(refused.stderr.includes(`source: unreadable, revision: unknown, read at: ${unreadable.readAt}`));
	const refusedTool = await call(REVIEW_SETTINGS_READ);
	assert.equal(refusedTool.isError, true);
	const unreadableTool = reviewModelSettingsAnswerSchema.parse(JSON.parse(refusedTool.text));
	assert.equal(unreadableTool.status, "unreadable");
	assert.equal(unreadableTool.revision, null);
	assert.ok(typeof unreadableTool.readAt === "string");
	assert.match(unreadableTool.readAt, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/u);
	behavior = "malformed";
	const malformed = await cli();
	assert.equal(malformed.exitCode, 1);
	assert.equal(reviewModelSettingsAnswerSchema.parse(JSON.parse(malformed.stdout)).status, "unreadable");
	assert.equal((await call(REVIEW_SETTINGS_READ)).isError, true);
	behavior = "answer";
	answer = reset;
	await check(reset);
	behavior = "close";
	await check({status: "saved-copy", copy: reset});
});

void test("review settings distinguish absent config from a missing machine credential", async context => {
	const home = await configHome();
	context.after(() => rm(home.XDG_CONFIG_HOME, {recursive: true, force: true}));
	const environment = {...home, HOME: home.XDG_CONFIG_HOME, XDG_STATE_HOME: home.XDG_CONFIG_HOME};
	assert.equal((await readReviewModelSettings(environment, () => undefined)).status, "no-cairn");
	await mkdir(join(home.XDG_CONFIG_HOME, "cairn"), {recursive: true});
	await writeFile(home.configPath, JSON.stringify({connector: {uplink: {}}}));
	assert.equal((await readReviewModelSettings(environment, () => undefined)).status, "no-cairn");
	const sidecar = await host(context, () => reviewSettingsReply("{}"));
	const member = await machine(context, sidecar.port, {XDG_STATE_HOME: home.XDG_CONFIG_HOME});
	await rm(member.credentialPath);
	assert.equal((await readReviewModelSettings(member.options.environment, () => undefined)).status, "unreadable");
	assert.equal((await member.call(REVIEW_SETTINGS_READ)).isError, true);
	await rm(member.configPath);
	const command = await runWindowsServiceTool(process.execPath, [fileURLToPath(new URL("../../cli/dist/bin.js", import.meta.url)), "review-panel", "model-settings", "--json"], member.options.environment);
	assert.equal(command.exitCode, 0);
	assert.equal(reviewModelSettingsAnswerSchema.parse(JSON.parse(command.stdout)).status, "no-cairn");
	assert.match(command.stderr, /source: no-cairn, revision: unset, read at:/u);
	assert.equal(reviewModelSettingsAnswerSchema.parse(JSON.parse((await member.call(REVIEW_SETTINGS_READ)).text)).status, "no-cairn");
});

void test("a failed review settings cache write is reported without changing the live answer", async context => {
	const answer = {status: "not-set", revision: "unset", readAt: "2026-12-31T16:00:00.000Z", previous: null} as const;
	const sidecar = await host(context, () => reviewSettingsReply(answer));
	const stateHome = await makePrivateFixtureDirectory("review-cache-failure-");
	context.after(() => rm(stateHome, {recursive: true, force: true}));
	const blocked = join(stateHome, "file");
	await writeFile(blocked, "not a directory");
	const {call, options} = await machine(context, sidecar.port, {XDG_STATE_HOME: blocked});
	const lines: string[] = [];
	assert.deepEqual(await readReviewModelSettings(options.environment, line => lines.push(line), options.clock), answer);
	assert.ok(lines.some(line => line.includes("Could not cache model settings")));
	const command = await runWindowsServiceTool(process.execPath, [fileURLToPath(new URL("../../cli/dist/bin.js", import.meta.url)), "review-panel", "model-settings", "--json"], options.environment);
	assert.equal(command.exitCode, 0);
	assert.deepEqual(JSON.parse(command.stdout), answer);
	assert.match(command.stderr, /Could not cache model settings/u);
	assert.deepEqual(JSON.parse((await call(REVIEW_SETTINGS_READ)).text), answer);
});

void test("a live review reading replaces a malformed saved copy", async context => {
	const answer = {status: "not-set", revision: "unset", readAt: "2026-12-31T16:00:00.000Z", previous: null} as const;
	let closing = false;
	const sidecar = await host(context, (_frame, socket) => {
		if (closing) { socket.close(1000, "host stopped"); return undefined; }
		return reviewSettingsReply(answer);
	});
	const stateHome = await makePrivateFixtureDirectory("review-malformed-copy-");
	context.after(() => rm(stateHome, {recursive: true, force: true}));
	const {options} = await machine(context, sidecar.port, {XDG_STATE_HOME: stateHome});
	const url = `ws://${LOOPBACK_HOST}:${String(sidecar.port)}${LANE_UPLINK_PATH}`;
	const hash = createHash("sha256").update(JSON.stringify(url)).digest("hex");
	const directory = dirname(resolveFleetStatePath(undefined, options.environment));
	await mkdir(directory, {recursive: true});
	await writeFile(join(directory, `${REVIEW_MODEL_SETTINGS_CACHE_PREFIX}${hash}.json`), "{invalid");
	assert.deepEqual(await readReviewModelSettings(options.environment, () => undefined, options.clock), answer);
	closing = true;
	assert.deepEqual(await readReviewModelSettings(options.environment, () => undefined, options.clock), {status: "saved-copy", copy: answer});
});

async function checkDelayedReviewReading(context: TestContext, olderReadAt: string, newerReadAt: string) {
	const older = {status: "not-set", revision: "a".repeat(64), readAt: olderReadAt, previous: null} as const;
	const newer = {...older, revision: "b".repeat(64), readAt: newerReadAt};
	let release: (() => void) | undefined;
	let arrived: (() => void) | undefined;
	const firstArrived = new Promise<void>(resolve => { arrived = resolve; });
	let calls = 0;
	let closing = false;
	const sidecar = await host(context, (frame, socket) => {
		if (closing) { socket.close(1000, "host stopped"); return undefined; }
		calls += 1;
		if (calls === 1) {
			release = () => socket.send(JSON.stringify({...reviewSettingsReply(older), requestId: frame.requestId}));
			arrived?.();
			return undefined;
		}
		return reviewSettingsReply(newer);
	});
	const stateHome = await makePrivateFixtureDirectory("review-order-");
	context.after(() => rm(stateHome, {recursive: true, force: true}));
	const {options} = await machine(context, sidecar.port, {XDG_STATE_HOME: stateHome});
	const first = readReviewModelSettings(options.environment, () => undefined, options.clock);
	await firstArrived;
	assert.deepEqual(await readReviewModelSettings(options.environment, () => undefined, options.clock), newer);
	assert.ok(release);
	release();
	assert.deepEqual(await first, older);
	closing = true;
	assert.deepEqual(await readReviewModelSettings(options.environment, () => undefined, options.clock), {status: "saved-copy", copy: newer});
}

void test("a delayed older review reading cannot replace a newer saved reading", async context => {
	const readAt = "2026-12-31T16:00:00.000Z";
	await checkDelayedReviewReading(context, readAt, readAt);
});

void test("an earlier review reading that ends later cannot replace a newer saved reading", async context => {
	await checkDelayedReviewReading(context, "2026-12-31T16:00:00.000Z", "2026-12-31T16:01:00.000Z");
});

void test("review model settings read, save, undo and reset work through the shared MCP server", async context => {
	const document = defaultReviewModelSettings();
	const readAt = "2026-12-31T16:00:00.000Z";
	const unset = {status: "not-set", revision: REVIEW_MODEL_SETTINGS_UNSET, readAt, previous: null} as const;
	const saved = {document, savedAt: readAt, savedBy: "Director"};
	const fresh = {...saved, status: "fresh" as const, revision: "a".repeat(64), readAt,
		previous: {...saved, document: null}, notOffered: [{provider: "gemini" as const, model: "gemini-4-neon", effort: "high"}]};
	let answer: ReviewModelSettingsAnswer = unset;
	const sidecar = await host(context, () => reviewSettingsReply(answer));
	const {call} = await machine(context, sidecar.port, {HERDR_PANE_ID: PANE, CAIRN_AGENT_KIND: "director", MCPMUX_ENGINE: "1"},
		() => assert.fail("A shared MCP server cannot check a local pane"));
	const lane = await machine(context, sidecar.port, {CAIRN_AGENT_KIND: "lane"});
	assert.deepEqual(await lane.call(REVIEW_SETTINGS_READ), {text: JSON.stringify(unset), isError: false});
	assert.deepEqual(await call(REVIEW_SETTINGS_READ), {text: JSON.stringify(unset), isError: false});
	assert.partialDeepStrictEqual(sidecar.connections.at(-1)?.frames.at(-1), {
		type: "review-model-settings.request", operation: {op: "read"},
	});
	const unsetAgain = {...unset, revision: "b".repeat(64), previous: saved};
	for (const [change, response] of [
		[{revision: unset.revision, document}, fresh],
		[{revision: fresh.revision, undo: true}, unsetAgain],
		[{revision: unsetAgain.revision, document: null}, {...unsetAgain, revision: "c".repeat(64)}],
	] as const) {
		answer = response;
		const result = await call(reviewSettingsWrite(change));
		assert.equal(result.isError, false, result.text);
		assert.deepEqual(JSON.parse(result.text), response);
		assert.partialDeepStrictEqual(sidecar.connections.at(-1)?.frames.at(-1), {
			type: "review-model-settings.request", operation: {op: "write", paneId: PANE, change: JSON.stringify(change)},
		});
		assert.deepEqual(JSON.parse((await call(REVIEW_SETTINGS_READ)).text), response);
	}
});

void test("review model settings carries structured host refusals through MCP", async context => {
	const refusal = {status: "refused", error: "Change refused"} as const;
	let answer: ReviewModelSettingsAnswer = {...refusal, code: "denied"};
	const sidecar = await host(context, () => reviewSettingsReply(answer));
	const ordinary = await machine(context, sidecar.port, {HERDR_PANE_ID: "w1:p2"});
	const director = await machine(context, sidecar.port, {HERDR_PANE_ID: PANE, CAIRN_AGENT_KIND: "director"});
	const attempt = async (client: Client, change: Record<string, unknown>) => {
		const result = await client.callTool(reviewSettingsWrite({revision: REVIEW_MODEL_SETTINGS_UNSET, ...change}));
		assert.equal(result.isError, true);
		assert.deepEqual(result.structuredContent, answer);
		assert.ok(Array.isArray(result.content));
		const [content] = result.content as {type: string; text?: string}[];
		assert.ok(content?.type === "text" && typeof content.text === "string");
		assert.deepEqual(JSON.parse(content.text), answer);
	};
	await attempt(ordinary.client, {document: null});
	await attempt(director.client, {document: null});
	const document = defaultReviewModelSettings();
	for (const [change, response] of [
		[{document: {...document, fast: []}}, {...refusal, code: "floor", list: "fast", field: "models", required: 2, actual: 0}],
		[{document: {...document, fast: "invalid"}}, {...refusal, code: "validation", list: "fast", field: "model",
			issues: [{path: ["fast"], message: "Expected an array"}]}],
		[{document: null}, {...refusal, code: "revision-conflict"}],
		[{undo: true}, {...refusal, code: "unconfirmed"}],
	] as const satisfies readonly (readonly [Record<string, unknown>, ReviewModelSettingsAnswer])[]) {
		answer = response;
		await attempt(director.client, change);
	}
});

void test("review model settings reports unsupported hosts and unconfirmed writes as structured refusals", async context => {
	const change = reviewSettingsWrite({revision: REVIEW_MODEL_SETTINGS_UNSET, document: null});
	const unknown = await host(context, () => ({type: "error", code: "unknown-message-type", message: "Unknown request"}));
	const malformed = await host(context, () => reviewSettingsReply("{broken"));
	const dropped = await host(context, () => ({}), {closeOnRequest: 1011});
	for (const [port, code, error] of [
		[unknown.port, "denied", "Nothing changed. Update Cairn on the host."],
		[malformed.port, "unconfirmed", "Could not confirm the review model settings change"],
		[dropped.port, "unconfirmed", "Could not confirm the review model settings change"],
	] as const) {
		const {client} = await machine(context, port);
		const result = await client.callTool(change);
		assert.equal(result.isError, true);
		assert.deepEqual(result.structuredContent, {status: "refused", code, error});
	}
	const {client} = await machine(context, unknown.port, {});
	const local = await client.callTool(change);
	assert.equal(local.isError, true);
	assert.partialDeepStrictEqual(local.structuredContent, {status: "refused", code: "denied"});
});

void test("each call sends the pane ID and the contract's operation over the lane socket and answers in one line", async context => {
	for (const [request, operation, reply, text] of [
		[ADD, {action: "add", url: ADDRESS}, {kind: "added", itemId: "item-1", linear: "not-read-yet"}, "Added as item item-1; Linear is not read yet."],
		[ADD, {action: "add", url: ADDRESS}, {kind: "already-tracked", itemId: "item-1"}, "Already on the board as item item-1."],
		[ADD, {action: "add", url: ADDRESS}, {kind: "initiative-added", initiativeId: "initiative-1"}, "Added initiative initiative-1; Linear is not read yet."],
		[ADD, {action: "add", url: ADDRESS}, {kind: "initiative-already-tracked", initiativeId: "initiative-1"}, "Initiative already on the board as initiative-1."],
		[setTo("lead"), {action: "set-orchestrator", itemId: "item-1", name: "lead"}, {kind: "orchestrator-set", itemId: "item-1", state: "not-running"}, "Orchestrator set; no agent with that name is running."],
		[setTo("lead"), {action: "set-orchestrator", itemId: "item-1", name: "lead"}, {kind: "orchestrator-set", itemId: "item-1", state: "running", roleMissing: true}, "Orchestrator set; an agent with that name is running, but its Orchestrator role is missing."],
		[setTo(null), {action: "set-orchestrator", itemId: "item-1", name: null}, {kind: "orchestrator-cleared", itemId: "item-1"}, "Orchestrator cleared."],
		[{name: "tracked_work_board_setting_read", arguments: {}}, {action: "board-setting"}, {kind: "board-setting", setting: SETTING}, JSON.stringify(SETTING)],
		[{name: "tracked_work_board_setting_change", arguments: {projects: ["item-1"], limit: 2, operatorFromRound: 3}}, {action: "set-board-setting", projects: ["item-1"], limit: 2, operatorFromRound: 3}, {kind: "board-setting", setting: SETTING}, JSON.stringify(SETTING)],
		[{name: "tracked_work_workflow_setting", arguments: {itemId: "item-1", value: {kind: "repository", repository: "example/repo"}}}, {action: "workflow-setting", itemId: "item-1", value: {kind: "repository", repository: "example/repo"}}, {kind: "workflow-setting", current: {kind: "repository", repository: "example/repo"}, previous: null}, JSON.stringify({current: {kind: "repository", repository: "example/repo"}, previous: null})],
	] as const) {
		const sidecar = await host(context, () => result(reply));
		const {call} = await machine(context, sidecar.port);
		assert.deepEqual(await call(request), {text, isError: false});
		const [connection] = sidecar.connections;
		assert.equal(connection?.path, LANE_UPLINK_PATH);
		assert.deepEqual(connection.protocols.split(",").map(protocol => protocol.trim()), machineSubprotocols(SIDECAR_AUTH_TOKEN));
		assert.partialDeepStrictEqual(connection.frames.at(-1), {type: "tracked-work.director.request", paneId: PANE, operation});
	}
});

void test("every failure reaches the caller by name, and neither the answer nor the log has the host's address, a path or the secret", async context => {
	const logged = context.mock.method(console, "error", () => undefined);
	const refused = (code: string): [string, FakeOptions, Record<string, unknown>] => [code, {}, result({kind: "error", code})];
	for (const [code, options, reply] of [
		...["pane-not-found", "not-the-director", "no-director-named", "not-signed-in-as-lane", "invalid-project-address",
			"workspace-not-connected", "invalid-name", "project-not-found", "busy", "unavailable", "invalid-setting"].map(refused),
		["host-too-old", {}, {type: "error", code: "unauthorized", fieldPath: "type", message: "secret detail"}],
		["host-too-old", {}, {type: "error", code: "unknown-message-type", message: "secret detail"}],
		["refused", {}, {type: "error", code: "unauthorized", message: "secret detail"}],
		["refused", {helloAnswer: {type: "error", code: "unauthorized", message: "secret detail"}}, {}],
		["unconfirmed", {}, {type: "error", code: "internal", message: "secret detail"}],
		["unconfirmed", {closeOnRequest: 1011}, {}],
		// A frame over the client's limit fails the open connection with an error that names the address and the credential file.
		["unconfirmed", {}, {type: "error", code: "internal", message: "x".repeat(300 * 1024)}],
		["host-unreachable", {startingConnections: Number.POSITIVE_INFINITY}, {}],
	] as [string, FakeOptions, Record<string, unknown>][]) {
		const sidecar = await host(context, () => reply, options);
		const {call, credentialPath} = await machine(context, sidecar.port);
		const answer = await call(ADD);
		assert.equal(answer.isError, true, code);
		assert.match(answer.text, new RegExp(`^\\[${code}\\] [^\\n]+\\.$`, "u"));
		for (const hidden of [String(sidecar.port), LOOPBACK_HOST, credentialPath, SIDECAR_AUTH_TOKEN, "secret detail"]) assert.equal(`${answer.text}${JSON.stringify(logged.mock.calls.map(({arguments: line}) => line))}`.includes(hidden), false, `${code}: ${hidden}`);
		if (code === "unconfirmed") assert.match(answer.text, /may have been made.*safe to send again/u);
	}
});

void test("a lost reply says that a change may have been made only after a change, and a misspelled field is refused by name before the host is asked", async context => {
	context.mock.method(console, "error", () => undefined);
	const read = {name: "tracked_work_board_setting_read", arguments: {}};
	const changing = {name: "tracked_work_board_setting_change", arguments: {limit: 2}};
	const workflowRead = {name: "tracked_work_workflow_setting", arguments: {itemId: "item-1"}};
	const workflowChange = {name: "tracked_work_workflow_setting", arguments: {itemId: "item-1", value: null}};
	for (const [reply, options] of [[{type: "error", code: "internal", message: "detail"}, {}], [{}, {closeOnRequest: 1011}]] as const) {
		const sidecar = await host(context, () => reply, options);
		const {call} = await machine(context, sidecar.port);
		assert.deepEqual(await call(read), {text: "[no-answer] The host did not answer the request.", isError: true});
		assert.match((await call(changing)).text, /^\[unconfirmed\].*may have been made/u);
		assert.deepEqual(await call(workflowRead), {text: "[no-answer] The host did not answer the request.", isError: true});
		assert.match((await call(workflowChange)).text, /^\[unconfirmed\].*may have been made/u);
	}
	const sidecar = await host(context, () => result({kind: "board-setting", setting: SETTING}));
	const {call} = await machine(context, sidecar.port);
	const misspelled = await call({...changing, arguments: {limit: 2, projcts: ["item-1"]}});
	assert.equal(misspelled.isError, true);
	assert.match(misspelled.text, /projcts/u);
	assert.equal(sidecar.connections.length, 0);
});

void test("an internal host error reading lifted stops says the host did not answer", async context => {
	const sidecar = await host(context, () => ({type: "error", code: "internal", message: "detail"}));
	const {call} = await machine(context, sidecar.port);
	assert.deepEqual(await call({name: "lifted_stops", arguments: {}}),
		{text: "[no-answer] The host did not answer the request.", isError: true});
});

void test("machines_read returns a bare JSON array with the host's webAddress", async context => {
	const machines = [
		{name: "member", connected: true, disk: "Not read"},
		{name: "host", connected: true, disk: "Not read", webAddress: false},
	];
	const sidecar = await host(context, () => result({kind: "machines", machines}));
	const {call} = await machine(context, sidecar.port);
	const answer = await call({name: "machines_read", arguments: {}});
	assert.equal(answer.isError, false);
	assert.deepEqual(JSON.parse(answer.text), machines);
});

void test("a machines or paid-key read that fails says nothing about a change", async context => {
	context.mock.method(console, "error", () => undefined);
	const lost = await host(context, () => ({}), {closeOnRequest: 1011});
	const {call} = await machine(context, lost.port);
	for (const name of ["machines_read", "paid_agents_read"]) {
		assert.deepEqual(await call({name, arguments: {}}), {text: "[no-answer] The host did not answer the request.", isError: true}, name);
	}
	const unread = await host(context, () => result({kind: "error", code: "unavailable"}));
	assert.deepEqual(await (await machine(context, unread.port)).call({name: "machines_read", arguments: {}}),
		{text: "[machines-unavailable] The host could not read its machines.", isError: true});
});

void test("a call that cannot start says why and never connects", async context => {
	const sidecar = await host(context, () => result({kind: "added", itemId: "item-1", linear: "not-read-yet"}));
	for (const environment of [{}, {HERDR_PANE_ID: " "}]) {
		const {call} = await machine(context, sidecar.port, environment);
		assert.match((await call(ADD)).text, /^\[no-pane-id\]/u);
	}
	const {call, credentialPath} = await machine(context, sidecar.port);
	await rm(credentialPath);
	assert.match((await call(ADD)).text, /^\[not-configured\]/u);
	assert.equal(sidecar.connections.length, 0);
});

void test("a call with a Claude background session's environment is refused by name and never connects, and a blank CLAUDE_JOB_DIR is not one", async context => {
	const sidecar = await host(context, () => result({kind: "added", itemId: "item-1", linear: "not-read-yet"}));
	const job = {CLAUDE_JOB_DIR: "/jobs/example"};
	// CLAUDE_PID is also set in a session that was started from a background session's shell.
	for (const environment of [{...job, HERDR_PANE_ID: PANE}, {...job, HERDR_PANE_ID: PANE, CLAUDE_PID: "4242"}, job]) {
		const {call} = await machine(context, sidecar.port, environment);
		const answer = await call(ADD);
		assert.equal(answer.isError, true);
		assert.equal(answer.text, "[background-session] This session has a Claude background session's environment; start or resume it through Cairn.");
	}
	assert.equal(sidecar.connections.length, 0);
	for (const blank of ["", " "]) {
		const {call} = await machine(context, sidecar.port, {CLAUDE_JOB_DIR: blank, HERDR_PANE_ID: PANE});
		assert.equal((await call(ADD)).isError, false);
	}
	assert.equal(sidecar.connections.length, 2);
});

void test("a session that is not proved to be in its pane is refused by name once the connection is open, and no request is sent", async context => {
	context.mock.method(console, "error", () => undefined);
	const sidecar = await host(context, () => result({kind: "added", itemId: "item-1", linear: "not-read-yet"}));
	for (const refused of [{refusal: "not-in-pane"}, {refusal: "pane-unchecked", cause: "transport"}] as const) {
		const seen: unknown[] = [];
		const {call} = await machine(context, sidecar.port, undefined, paneId => {
			seen.push([paneId, sidecar.connections.at(-1)?.frames.map(frame => frame.type)]);
			return Promise.resolve(refused);
		});
		const answer = await call(ADD);
		assert.equal(answer.isError, true);
		assert.match(answer.text, new RegExp(`^\\[${refused.refusal}\\] [^\\n]+ resume it through Cairn\\.$`, "u"));
		assert.deepEqual(seen, [[PANE, ["hello"]]]);
		assert.deepEqual(sidecar.connections.at(-1)?.frames.map(frame => frame.type), ["hello"]);
	}
});

void test("behind the shared process of a Mac host the pane is not checked, and a tool that cannot be undone never connects", async context => {
	const sidecar = await host(context, () => result({kind: "added", itemId: "item-1", linear: "not-read-yet"}));
	const checked: string[] = [];
	const check: PaneCheck = paneId => { checked.push(paneId); return Promise.resolve(undefined); };
	const shared = await machine(context, sidecar.port, {HERDR_PANE_ID: PANE, MCPMUX_ENGINE: "1"}, check);
	const refused = await askHost({action: "add", url: ADDRESS}, {undoable: false}, shared.options);
	assert.match(refused.content[0].text, /^\[pane-proof-needed\] /u);
	assert.equal(sidecar.connections.length, 0);
	assert.equal((await shared.call(ADD)).isError, false);
	const ask = {id: "ask-1", title: "lane on alpha needs you", machine: "alpha", body: "Asking to sign in", createdAt: "2026-12-23T10:00:00.000Z"};
	const reading = await host(context, () => startups({kind: "open", asks: [ask]}));
	const reader = await machine(context, reading.port, {HERDR_PANE_ID: PANE, MCPMUX_ENGINE: "1"}, check);
	assert.deepEqual(await reader.call(STARTUPS), {text: JSON.stringify([ask]), isError: false});
	assert.partialDeepStrictEqual(reading.connections[0]?.frames.at(-1), {type: "director.startup-asks.request", paneId: PANE});
	assert.deepEqual(checked, []);
	const own = await machine(context, sidecar.port, undefined, check);
	assert.match((await askHost({action: "add", url: ADDRESS}, {undoable: false}, own.options)).content[0].text, /^Added/u);
	assert.deepEqual(checked, [PANE]);
});

void test("the usage read sends no pane ID and returns the summary, then the snapshot whole", async context => {
	const snapshot: UsageSnapshot = {...SNAPSHOT, resetNews: {si: "read", when: "unread", announced: ["codex"]}};
	const sidecar = await host(context, () => usageReply(JSON.stringify(snapshot)));
	const {call} = await machine(context, sidecar.port, {CAIRN_AGENT_KIND: "orchestrator"});
	const answer = await call(USAGE);
	assert.equal(answer.isError, false);
	const lines = answer.text.split("\n");
	assert.equal(lines[0], "Claude: 0 of 1 accounts can take requests. 1 not known.");
	assert.match(answer.text, /Codex reset announced · WhenAIReset not read · Data from SI Resets: https:\/\/si-resets.com\//u);
	assert.deepEqual(JSON.parse(lines.at(-1)!), snapshot);
	const request = sidecar.connections[0]?.frames.at(-1);
	assert.partialDeepStrictEqual(request, {type: "usage.get", version: PROVIDER_USAGE_VERSION, limits: true, museUsage: true, resetNews: true});
	assert.equal(Object.hasOwn(request!, "paneId"), false);
});

void test("account_usage_read waits on one connection while Gemini limits are being read, retries connecting, and returns the last good answer at 20 seconds", async context => {
	const reading: UsageSnapshot = {...SNAPSHOT, muse: {status: "unavailable", reason: "reading", limitsReading: true}};
	const geminiReading: UsageSnapshot = {...SNAPSHOT, gemini: {status: "unavailable", reason: "reading", limitsReading: true}};
	let polls = 0;
	const settling = await host(context, () => usageReply(JSON.stringify([geminiReading, reading][polls++] ?? SNAPSHOT)), {startingConnections: 2});
	const caller = await machine(context, settling.port, {CAIRN_AGENT_KIND: "orchestrator"});
	const settled = await caller.call(USAGE);
	assert.equal(settled.isError, false);
	assert.equal(settling.connections.length, 3, "two retried connect attempts plus one open connection");
	assert.equal(settling.connections.filter(connection => connection.frames.some(frame => frame.type === "usage.get")).length, 1, "one connection across the polling loop");
	assert.equal(polls, 3);
	assert.deepEqual(JSON.parse(settled.text.split("\n").at(-1)!), SNAPSHOT);

	let capPolls = 0;
	const capped = await host(context, () => { capPolls += 1; return usageReply(JSON.stringify(reading)); });
	const capCaller = await machine(context, capped.port, {CAIRN_AGENT_KIND: "orchestrator"});
	const timedOut = await capCaller.call(USAGE);
	assert.equal(timedOut.isError, false);
	assert.equal(capped.connections.length, 1);
	assert.equal(capPolls, 20);
	assert.match(timedOut.text, /Muse Code: limits are being read/u);
	assert.deepEqual(JSON.parse(timedOut.text.split("\n").at(-1)!), reading);
});

void test("account_usage_read returns the last good snapshot when its outer timeout ends, even after a slow connection, and no-answer when none arrived", async context => {
	context.mock.method(console, "error", () => undefined);
	const reading: UsageSnapshot = {...SNAPSHOT, gemini: {status: "unavailable", reason: "reading", limitsReading: true}};
	const timeoutReason = () => new DOMException("The operation was aborted due to timeout", "TimeoutError");

	for (const [label, startingConnections] of [["fast connection", 0], ["slow connection", 2]] as const) {
		const outer = new AbortController();
		const budgets: number[] = [];
		let polls = 0;
		const sidecar = await host(context, () => {
			polls += 1;
			if (polls === 2) {
				outer.abort(timeoutReason());
				return undefined;
			}
			return usageReply(JSON.stringify(reading));
		}, {startingConnections});
		const caller = await machine(context, sidecar.port, {CAIRN_AGENT_KIND: "orchestrator"}, undefined, undefined, milliseconds => {
			budgets.push(milliseconds);
			return outer.signal;
		});
		const answer = await caller.call(USAGE);
		assert.deepEqual(budgets, [CONNECT_RETRY_BUDGET_MILLISECONDS + USAGE_REQUEST_DEADLINE_MS + USAGE_LIMITS_WAIT_MS], label);
		assert.equal(answer.isError, false, label);
		assert.deepEqual(JSON.parse(answer.text.split("\n").at(-1)!), reading, label);
	}

	const silentOuter = new AbortController();
	const silent = await host(context, () => {
		silentOuter.abort(timeoutReason());
		return undefined;
	});
	const silentCaller = await machine(context, silent.port, {CAIRN_AGENT_KIND: "orchestrator"}, undefined, undefined, () => silentOuter.signal);
	const none = await silentCaller.call(USAGE);
	assert.equal(none.isError, true);
	assert.match(none.text, /^\[no-answer\] [^\n]+\.$/u);
});

void test("a usage read with no readable snapshot fails by name and never says a change was made", async context => {
	context.mock.method(console, "error", () => undefined);
	for (const [code, options, reply] of [
		["host-unreachable", {startingConnections: Number.POSITIVE_INFINITY}, {}],
		["invalid-reply", {}, usageReply("{}")],
		["invalid-reply", {}, result({kind: "orchestrator-cleared", itemId: "item-1"})],
		["usage-version-mismatch", {}, {type: "error", code: "unknown-message-type", message: "Usage version unsupported"}],
		["usage-version-mismatch", {}, {type: "error", code: "unauthorized", fieldPath: "type", message: "detail"}],
		["refused", {}, {type: "error", code: "not-implemented", message: "Usage unavailable"}],
		["usage-too-large", {}, {type: "error", code: "reply-over-cap", message: "Usage reply too large"}],
		["usage-unreadable", {}, {type: "error", code: "internal", message: "detail"}],
		["no-answer", {closeOnRequest: 1011}, {}],
	] as [string, FakeOptions, Record<string, unknown>][]) {
		const sidecar = await host(context, () => reply, options);
		const {call} = await machine(context, sidecar.port, {});
		const answer = await call(USAGE);
		assert.equal(answer.isError, true, code);
		assert.match(answer.text, new RegExp(`^\\[${code}\\] [^\\n]+\\.$`, "u"));
		if (code === "usage-too-large") assert.equal(answer.text, "[usage-too-large] Usage reply too large.");
		assert.doesNotMatch(answer.text, /may have been made/u);
	}
});

void test("the gateway keys read returns the host's list, and says so when the host reports none", async context => {
	context.mock.method(console, "error", () => undefined);
	for (const [reply, text, isError] of [
		[healthReply(FAILURES), JSON.stringify(FAILURES), false],
		[healthReply([]), "[]", false],
		[healthReply(), "The host reports no gateway key check: it has no gateway, has not checked yet, or runs an older Cairn.", false],
		[{type: "error", code: "unknown-message-type", message: "Fleet Health unavailable"}, "[host-too-old] Update Cairn on the host to use this tool.", true],
		[{type: "error", code: "internal", message: "detail"}, "[health-unreadable] The host could not read Fleet Health.", true],
	] as const) {
		const sidecar = await host(context, () => reply);
		const {call} = await machine(context, sidecar.port, {});
		assert.deepEqual(await call(KEYS), {text, isError});
		assert.partialDeepStrictEqual(sidecar.connections[0]?.frames.at(-1), {type: "fleet.health.get", version: "1"});
	}
});

void test("the may-start read returns the host's answer as JSON, asks again once after too-soon, and an older, busy or unreachable host reads as not-read", async context => {
	context.mock.method(console, "error", () => undefined);
	const tooSoon = {type: "error", code: "too-soon", message: "detail"};
	const unreachable = {kind: "not-read", reason: "Cannot reach the host"};
	const waits = {kind: "waits-for-task", task: "1.1", ticket: "CAI-9", title: "Store it"};
	const ready = {type: "tracked-work.may-start.result", answer: {kind: "ready"}};
	for (const [replies, options, asked, answer] of [
		[[{type: "tracked-work.may-start.result", answer: waits}], {}, 1, waits],
		[[{type: "error", code: "unauthorized", fieldPath: "type", message: "detail"}], {}, 1, {kind: "not-read", reason: "Update Cairn on the host"}],
		[[tooSoon, ready], {}, 2, {kind: "ready"}],
		[[tooSoon, tooSoon, ready], {}, 2, {kind: "not-read", reason: "Host is busy"}],
		[[ready], {closeOnRequest: 1011}, 1, unreachable],
		[[ready], {startingConnections: Number.POSITIVE_INFINITY}, 0, unreachable],
	] as [Record<string, unknown>[], FakeOptions, number, object][]) {
		const sidecar = await host(context, () => replies.shift(), options);
		const {call} = await machine(context, sidecar.port, {});
		assert.deepEqual(await call(MAY_START), {text: JSON.stringify({key: "CAI-1", ...answer}), isError: false});
		const frames = sidecar.connections.flatMap(connection => connection.frames).filter(({type}) => type === "tracked-work.may-start.get");
		assert.deepEqual(frames.map(({version, key}) => [version, key]), Array.from({length: asked}, () => ["1", "CAI-1"]));
	}
});

void test("tracked_work_pull_request_read accepts a repository without a pull number and returns kept answers", async context => {
	const stamp = "2026-12-28T00:01:00.000Z";
	const openPullRequests = {lastGoodAt: stamp, failure: null, pulls: [{number: 42, head: "a".repeat(40), base: "main", changedAt: stamp, bundle: true}]};
	const reply = {type: "tracked-work.pull-request.result", answer: {kind: "open-pull-requests"}, openPullRequests};
	const sidecar = await host(context, () => reply);
	const {call} = await machine(context, sidecar.port, {});
	const result = await call({...PULL_READ, arguments: {repository: "Acme/App"}});
	assert.deepEqual(JSON.parse(result.text), {repository: "acme/app", notice: PULL_REQUEST_READ_NOTICE, kind: "open-pull-requests", openPullRequests});
	const frame = sidecar.connections.flatMap(({frames}) => frames).find(({type}) => type === "tracked-work.pull-request.get");
	assert.equal(frame?.number, undefined);
});

void test("tracked_work_pull_request_read returns the same fresh reading as pr-read, names a missing review branch, handles quota limits, connection failures and caller abort", async context => {
	context.mock.method(console, "error", () => undefined);
	const stamp = "2026-12-28T00:01:00.000Z";
	const head = "a".repeat(40);
	const other = "b".repeat(40);
	const reading = {
		kind: "reading" as const,
		commit: head,
		branch: "main",
		headReadAt: stamp,
		verifiedAt: stamp,
		required: {kind: "read" as const, value: [{name: "ci-result", app: null, sources: ["rule" as const]}], readAt: stamp},
		checks: {kind: "read" as const, value: {answer: "passed" as const, checks: [{name: "ci-result", app: null, answer: "passed" as const}]}, readAt: stamp},
		review: {kind: "read" as const, value: {kind: "round" as const, round: {number: 1, result: "SHIP" as const, commit: head, at: stamp, worst: "none" as const, touches: [], targetBranch: null}}, readAt: stamp},
		ticket: {kind: "not-read" as const, reason: "Membership of board was not read"},
		mayMerge: {answer: "may-merge" as const, ruleVersion: 5, factsAt: stamp, watchingOnly: true as const,
			scope: {riskLevel: {state: "observed" as const, value: "quick" as const}, panelTier: {state: "observed" as const, value: "quick" as const},
				roundsRun: {state: "observed" as const, value: 1}, reviewServiceVersion: {state: "unavailable" as const},
				tools: [], excludedChecks: [], excludedPaths: [], assumptions: [], notProven: []}, packets: [],
			reviewNeed: {status: "answered" as const, required: "quick" as const, achieved: "full" as const, reasons: ["very-low-score"], creditedBasis: other},
			note: "Watching only.", reasons: [], declaredWrong: [], declinedHolds: []},
	};
	const changed = {kind: "changed" as const, firstCommit: head, lastCommit: other, firstBranch: "main", lastBranch: "main"};
	const tooSoon = {type: "error", code: "too-soon", message: "detail"};
	for (const [replies, options, asked, expected] of [
		[[{type: "tracked-work.pull-request.result", answer: reading}], {}, 1, pullRequestReadPayload("acme/app", 42, reading)],
		[[{type: "tracked-work.pull-request.result", answer: changed}], {}, 1, pullRequestReadPayload("acme/app", 42, changed)],
		[[{type: "tracked-work.pull-request.result", answer: {kind: "not-read", reason: "points-budget"}}], {}, 1, pullRequestReadPayload("acme/app", 42, {kind: "not-read", reason: PULL_REQUEST_POINTS_BUDGET_TEXT})],
		[[{type: "tracked-work.pull-request.result", answer: {kind: "not-read", reason: "rate-limited"}}], {}, 1, pullRequestReadPayload("acme/app", 42, {kind: "not-read", reason: PULL_REQUEST_GITHUB_LIMIT_TEXT})],
		[[{type: "tracked-work.pull-request.result", answer: {kind: "not-read", reason: "rate-limited-sent"}}], {}, 1, pullRequestReadPayload("acme/app", 42, {kind: "not-read", reason: PULL_REQUEST_GITHUB_LIMIT_TEXT})],
		[[{type: "tracked-work.pull-request.result", answer: {kind: "not-read", reason: "request-budget"}}], {}, 1, pullRequestReadPayload("acme/app", 42, {kind: "not-read", reason: PULL_REQUEST_GITHUB_LIMIT_TEXT})],
		[[tooSoon, {type: "tracked-work.pull-request.result", answer: reading}], {}, 2, pullRequestReadPayload("acme/app", 42, reading)],
		[[{type: "error", code: "unauthorized", fieldPath: "type", message: "detail"}], {}, 1, pullRequestReadPayload("acme/app", 42, {kind: "not-read", reason: "Update Cairn on the host"})],
		[[{type: "tracked-work.pull-request.result", answer: reading}], {closeOnRequest: 1011}, 1, pullRequestReadPayload("acme/app", 42, {kind: "not-read", reason: pullRequestConnectReason("host-unreachable")})],
		[[{type: "tracked-work.pull-request.result", answer: reading}], {startingConnections: Number.POSITIVE_INFINITY}, 0, pullRequestReadPayload("acme/app", 42, {kind: "not-read", reason: pullRequestConnectReason("host-unreachable")})],
	] as [Record<string, unknown>[], FakeOptions, number, object][]) {
		const sidecar = await host(context, () => replies.shift(), options);
		const {call} = await machine(context, sidecar.port, {});
		const result = await call(PULL_READ);
		assert.deepEqual({text: JSON.parse(result.text) as unknown, isError: result.isError}, {text: JSON.parse(JSON.stringify(expected)) as unknown, isError: false});
		if ("kind" in expected && expected.kind === "reading") {
			assert.deepEqual((JSON.parse(result.text) as {mayMerge?: unknown}).mayMerge, reading.mayMerge);
		}
		const frames = sidecar.connections.flatMap(connection => connection.frames).filter(({type}) => type === "tracked-work.pull-request.get");
		assert.deepEqual(frames.map(({version, repository, number}) => [version, repository, number]), Array.from({length: asked}, () => ["1", "acme/app", 42]));
	}
	// Shared connection failure reasons: not-configured and refused match the CLI.
	const refusedSidecar = await host(context, () => undefined, {helloAnswer: {type: "error", code: "unauthorized", message: "refused"}});
	const refusedMachine = await machine(context, refusedSidecar.port, {});
	assert.deepEqual(await refusedMachine.call(PULL_READ), {text: JSON.stringify(pullRequestReadPayload("acme/app", 42, {kind: "not-read", reason: pullRequestConnectReason("refused")})), isError: false});
	await writeFile(refusedMachine.credentialPath, "not-json", {mode: 0o600});
	assert.deepEqual(await refusedMachine.call(PULL_READ), {text: JSON.stringify(pullRequestReadPayload("acme/app", 42, {kind: "not-read", reason: pullRequestConnectReason("not-configured")})), isError: false});

	// Caller abort during the 4s too-soon pause stops any second request from being sent.
	const pauseSidecar = await host(context, () => tooSoon);
	const pauseHome = await machine(context, pauseSidecar.port, {});
	let markWaitStarted: () => void = () => undefined;
	const waitStarted = new Promise<void>(resolve => { markWaitStarted = resolve; });
	const abortServer = new McpServer({name: "abort-test", version: "1"});
	registerDirectorTools(createToolRegistrar(abortServer, {}), {
		environment: pauseHome.options.environment,
		clock: {
			now: () => 0,
			wait: (_milliseconds, signal) => {
				markWaitStarted();
				return new Promise(resolve => {
					if (signal?.aborted === true) { resolve(); return; }
					signal?.addEventListener("abort", () => resolve(), {once: true});
				});
			},
		},
	});
	const abortClient = new Client({name: "abort-test", version: "1"});
	const [near, far] = InMemoryTransport.createLinkedPair();
	await abortServer.connect(far);
	await abortClient.connect(near);
	context.after(() => abortClient.close());
	const abortController = new AbortController();
	const pending = abortClient.callTool(PULL_READ, undefined, {signal: abortController.signal}).catch(error => error as Error);
	await waitStarted;
	abortController.abort();
	await pending;
	await new Promise<void>(resolve => setImmediate(resolve));
	const pauseFrames = pauseSidecar.connections.flatMap(connection => connection.frames).filter(({type}) => type === "tracked-work.pull-request.get");
	assert.equal(pauseFrames.length, 1);

	assert.equal(pullRequestReadPayload("acme/app", 42, reading).notice, PULL_REQUEST_READ_NOTICE);
	assert.equal(pullRequestReadPayload("acme/app", 42, changed).message, PULL_REQUEST_READ_CHANGED);
	const parsed = pullRequestReadPayload("acme/app", 42, reading);
	assert.equal(parsed.kind === "reading" && parsed.review.kind === "read" && parsed.review.value.kind === "round" ? parsed.review.value.round.note : undefined, PULL_REQUEST_REVIEW_NO_TARGET_BRANCH);
});

void test("the start-up asks read sends the pane ID, returns the list and says in words when it is empty", async context => {
	context.mock.method(console, "error", () => undefined);
	const ask = {id: "ask-1", title: "lane on alpha needs you", machine: "alpha", body: "Asking to sign in", createdAt: "2026-12-23T10:00:00.000Z"};
	for (const [reply, text, isError] of [
		[startups({kind: "open", asks: [ask]}), JSON.stringify([ask]), false],
		[startups({kind: "open", asks: []}), "No start-up, stopped-host or gateway ask is open.", false],
		[startups({kind: "error", code: "not-the-director"}), "[not-the-director] This session is not the named director.", true],
		[startups({kind: "error", code: "unavailable"}), "[asks-unavailable] The host could not read its asks.", true],
		[{type: "error", code: "unauthorized", fieldPath: "type", message: "detail"}, "[host-too-old] Update Cairn on the host to use this tool.", true],
	] as const) {
		const sidecar = await host(context, () => reply);
		const {call} = await machine(context, sidecar.port);
		assert.deepEqual(await call(STARTUPS), {text, isError});
		assert.partialDeepStrictEqual(sidecar.connections[0]?.frames.at(-1), {type: "director.startup-asks.request", paneId: PANE});
	}
	const lost = await host(context, () => ({}), {closeOnRequest: 1011});
	const {call} = await machine(context, lost.port);
	const answer = await call(STARTUPS);
	assert.equal(answer.isError, true);
	assert.match(answer.text, /^\[no-answer\] [^\n]+\.$/u);
	assert.doesNotMatch(answer.text, /may have been made/u);
});

const issue = (identifier: string) => ({issueRef: {connectionId: "linear", externalId: `internal-${identifier}`}, identifier, task: null});
/** The board as the host sends it: the first project has waits, the second only doubt, the third has a plan with nothing ready, the fourth no plan, and the last an old plan. */
const board = (project: string | null, lanes = true) => {
	const {rail, selection, ...page} = trackedWorkSamplePage(project);
	const none = {waiting: 0, longestSince: null, cannotTell: 0, notConnected: [], judged: "yes"};
	const waits = [{waiting: 2, longestSince: "2026-12-22T12:00:00.000Z", cannotTell: 1, notConnected: ["mini"], judged: "yes"}, {...none, cannotTell: 2},
		none, {...none, judged: "no-plan"}, {...none, judged: "readiness-not-confirmed"}];
	const detail = selection.kind === "project" ? selection.detail : assert.fail(selection.kind);
	const encoded = encodeTrackedWorkSummary({...page, notSetUp: [],
		rail: rail.map((entry, index) => ({...entry, ...(index === 1 && entry.status.word === "blocked" ? {status: {...entry.status, notConnected: ["node-b"]}} : {}), ...(lanes ? {readyWaits: waits[index]} : {})})),
		selection: {kind: "project", detail: {...detail, members: detail.members, completed: null, pullRequests: null, notes: [], keelNotes: {notInKeel: 0}, readyTickets: [
			{...issue("CAI-5412"), since: "2026-12-22T12:00:00.000Z"}, {...issue("CAI-9"), since: "2026-12-23T12:00:00.000Z"}, {...issue("CAI-5410"), reason: "lanes-not-read"}]}}});
	if (!encoded.ok) assert.fail(encoded.detail);
	return {type: "tracked-work.summary.snapshot", version: "1", summary: encoded.value};
};
const hostBoard = (frame: Record<string, unknown>) => board((JSON.parse(String(frame.request)) as {project: string | null}).project);

void test("the ready tickets read counts every project in one read, and one that cannot be judged never reads as nothing waiting", async context => {
	const sidecar = await host(context, hostBoard);
	const {call} = await machine(context, sidecar.port, {});
	const answer = await call(ready());
	assert.deepEqual(JSON.parse(answer.text), {sources: {linear: "partial", github: "partial"}, projects: [
		{project: "Sample tracker", orchestrator: "tracker-orch", orchestratorState: "guessed", status: "in-progress", oldestWait: "2026-12-22T12:00:00.000Z", waits: ["2 ready, no lane, oldest seen 2026-12-22T12:00:00.000Z", "Cannot tell if waiting: 1 ticket", "mini not connected"]},
		{project: "Sample review-service", orchestrator: "review-orch", orchestratorState: "guessed", status: "blocked", notConnected: ["node-b"], oldestWait: "not known", waits: ["Cannot tell if waiting: 2 tickets"]},
		{project: "Sample installer", orchestrator: "install-orch", orchestratorState: "guessed", status: "done", oldestWait: null, waits: ["No ready ticket seen waiting"]},
		{project: "Sample antigravity", orchestrator: null, orchestratorState: null, status: "not-started", oldestWait: "not known", waits: ["Cairn has no plan for this project"]},
		{project: "Sample project muse", orchestrator: null, orchestratorState: null, status: "not-read-yet", oldestWait: "not known", waits: ["Cannot tell if tickets wait: plan or tickets not up to date"]},
	]});
	assert.equal(sidecar.connections[0]?.frames.filter(({type}) => type === "tracked-work.summary.get").length, 4, "each doubted project of the sample is read once more, for the cause");
	const disconnected = await host(context, frame => {
		const response = hostBoard(frame);
		const summary = JSON.parse(response.summary) as TrackedWorkSummary;
		summary.notReporting = [{machine: "node-c", reason: "offline"}];
		const encoded = encodeTrackedWorkSummary(summary);
		if (!encoded.ok) assert.fail(encoded.detail);
		return {...response, summary: encoded.value};
	});
	const disconnectedCall = (await machine(context, disconnected.port, {})).call;
	for (const name of [undefined, "Sample tracker", "Sample installer"]) await context.test(`not reporting for ${name ?? "all projects"}`, async () => {
		const answer = JSON.parse((await disconnectedCall(ready(name))).text) as {projects: {notConnected?: string[]}[]};
		assert.deepEqual(answer.projects[0].notConnected, ["node-c"]);
	});
	const bare = await host(context, () => board(null, false));
	const {projects} = JSON.parse((await (await machine(context, bare.port, {})).call(ready())).text) as {projects: {waits: string[]}[]};
	assert.deepEqual([...new Set(projects.flatMap(({waits}) => waits))], ["Cannot tell: the host gives no lanes"]);
	{
		const reply = (frame: Record<string, unknown>) => {
			const response = hostBoard(frame);
			const summary = JSON.parse(response.summary) as TrackedWorkSummary;
			summary.rail[0].status = {word: "idle", reason: "Ready tickets waiting for a lane", notConnected: ["node"]};
			summary.rail[0].namedOrchestrator = {name: "lead", state: "not-running"};
			if (summary.selection.kind !== "project") assert.fail(summary.selection.kind);
			summary.selection.detail.stalled = [{key: "SAMPLE-1", title: "Build"}, {key: "SAMPLE-2", title: "Check", reason: "pull-requests-not-read"}];
			summary.selection.detail.keel = {sections: [], criticalPath: [], openCriticalPath: [], tasks: [
				{task: "1.1", section: 0, wave: 1, line: "Build", title: "Build", flag: null, complexity: null, dependsOn: [], state: "in-flight",
					ticket: {where: "here", identifier: "SAMPLE-1"}, warning: {reason: "no-lane-or-pr"}},
			]};
			const encoded = encodeTrackedWorkSummary(summary);
			if (!encoded.ok) assert.fail(encoded.detail);
			return {...response, summary: encoded.value};
		};
		const sidecar = await host(context, reply);
		const {call} = await machine(context, sidecar.port, {});
		for (const name of [undefined, "Sample tracker"]) {
			const answer = JSON.parse((await call(ready(name))).text) as {projects: {stalled: unknown}[]};
			assert.partialDeepStrictEqual(answer.projects[0], {orchestrator: "lead", orchestratorState: "not-running", status: "idle", idleReason: "Ready tickets waiting for a lane", notConnected: ["node"], oldestWait: "2026-12-22T12:00:00.000Z"});
			if (name !== undefined) assert.deepEqual(answer.projects[0].stalled, [{key: "SAMPLE-1", title: "Build"}, {key: "SAMPLE-2", title: "Check", cannotTell: "Pull requests not read"}]);
		}
		const uncertain = await host(context, frame => {
			const response = reply(frame);
			const summary = JSON.parse(response.summary) as TrackedWorkSummary;
			summary.notReporting = [{machine: "node", reason: "roster-stale"}];
			if (summary.selection.kind !== "project") assert.fail(summary.selection.kind);
			summary.selection.detail.stalled = null;
			return {...response, summary: JSON.stringify(summary)};
		});
		const uncertainAnswer = JSON.parse((await (await machine(context, uncertain.port, {})).call(ready("Sample tracker"))).text) as {projects: {stalled: unknown}[]};
		assert.equal(uncertainAnswer.projects[0].stalled, null);
		for (const state of ["running", "unknown", "ambiguous"] as const) {
			const named = await host(context, frame => {
				const response = reply(frame);
				const summary = JSON.parse(response.summary) as TrackedWorkSummary;
				summary.rail[0].namedOrchestrator = {name: "lead", state};
				const encoded = encodeTrackedWorkSummary(summary);
				if (!encoded.ok) assert.fail(encoded.detail);
				return {...response, summary: encoded.value};
			});
			const answer = JSON.parse((await (await machine(context, named.port, {})).call(ready())).text) as {projects: {orchestratorState: string}[]};
			assert.equal(answer.projects[0].orchestratorState, state);
		}
	}
});

void test("directed project selection counts assigned and guessed projects", () => {
	const rail = trackedWorkSamplePage(null).rail.slice(0, 4).map((entry, index) => ({...entry,
		...(index < 3 ? {namedOrchestrator: {name: ["crew-a", "crew-b", "crew-c"][index], state: "not-running" as const}} : {orchestrator: trackedWorkSamplePage(null).rail[0].orchestrator})}));
	for (const [crews, indexes, omitted] of [
		[["crew-a", "crew-b"], [0, 1], {unassigned: 1, assignedToOthers: 1}],
		[[], [], {unassigned: 1, assignedToOthers: 3}],
		[["crew-a", "crew-b", "crew-c"], [0, 1, 2], {unassigned: 1, assignedToOthers: 0}],
	] as const) {
		const selected = filterDirectedProjects(rail, crews);
		assert.deepEqual(selected.projects, indexes.map(index => rail[index]));
		assert.deepEqual(selected.omitted, omitted);
	}
	assert.deepEqual(filterDirectedProjects(rail.slice(0, 3), ["crew-a", "crew-b", "crew-c"]).omitted, {unassigned: 0, assignedToOthers: 0});
});

void test("ready read scopes a director and keeps named and full reads available", async context => {
	let crews: Record<string, unknown> = {kind: "directed-crews", crews: ["crew-a", "crew-b"]};
	const sidecar = await host(context, frame => {
		if (frame.type === "tracked-work.director.request") return result(crews);
		const response = hostBoard(frame);
		const summary = JSON.parse(response.summary) as TrackedWorkSummary;
		summary.rail = summary.rail.map((entry, index) => ({...entry, ...(index < 3 ? {namedOrchestrator: {name: ["crew-a", "crew-b", "crew-c"][index], state: "not-running" as const}} : index === 3 ? {orchestrator: summary.rail[0].orchestrator} : {})}));
		const encoded = encodeTrackedWorkSummary(summary);
		if (!encoded.ok) assert.fail(encoded.detail);
		return {...response, summary: encoded.value};
	});
	const {call} = await machine(context, sidecar.port);
	const read = async (argumentsValue: Record<string, unknown> = {}) => JSON.parse((await call({name: "tracked_work_ready_read", arguments: argumentsValue})).text) as {projects: {project: string}[]; omitted?: object; notice?: string};
	const filtered = await read();
	assert.deepEqual(filtered.projects.map(project => project.project), ["Sample tracker", "Sample review-service"]);
	assert.deepEqual(filtered.omitted, {unassigned: 2, assignedToOthers: 1});
	assert.equal((await read({all: true})).projects.length, 5);
	assert.equal((await read({name: "Sample installer"})).projects[0]?.project, "Sample installer");
	crews = {kind: "directed-crews", crews: []};
	assert.deepEqual([(await read()).projects.length, (await read()).omitted], [0, {unassigned: 2, assignedToOthers: 3}]);
	crews = {kind: "error", code: "not-the-director"};
	const other = await read();
	assert.deepEqual([other.projects.length, other.notice, other.omitted], [5, undefined, undefined]);
	crews = {kind: "error", code: "unavailable"};
	const unavailable = await read();
	assert.deepEqual([unavailable.projects.length, unavailable.notice], [5, "List is not filtered."]);
	const unchecked = await machine(context, sidecar.port, {HERDR_PANE_ID: PANE}, () => Promise.resolve({refusal: "pane-unchecked", cause: "unavailable"}));
	assert.equal((JSON.parse((await unchecked.call(ready())).text) as {notice?: string}).notice, "List is not filtered.");
	await context.test("no director named leaves the tool list unchanged", async () => {
		crews = {kind: "error", code: "no-director-named"};
		const answer = await read();
		assert.deepEqual([answer.projects.length, answer.notice, answer.omitted], [5, undefined, undefined]);
	});
	await context.test("a pane without an agent leaves the tool list unchanged", async () => {
		crews = {kind: "error", code: "pane-not-found"};
		const answer = await read();
		assert.deepEqual([answer.projects.length, answer.notice, answer.omitted], [5, undefined, undefined]);
	});
	await context.test("ready tool description describes other callers", async () => {
		const tools = await (await machine(context, sidecar.port)).client.listTools();
		assert.match(tools.tools.find(tool => tool.name === "tracked_work_ready_read")?.description ?? "", /others see all/u);
	});
});

async function readAfterStalledCrew(context: TestContext, expireBoard: boolean) {
	const timers: {milliseconds: number; controller: AbortController}[] = [];
	const sidecar = await host(context, frame => {
		if (frame.type === "tracked-work.director.request") {
			const elapsed = timers.at(-1)!.milliseconds;
			for (const timer of timers) if (expireBoard || timer.milliseconds <= elapsed) timer.controller.abort();
			return undefined;
		}
		const response = hostBoard(frame);
		const summary = JSON.parse(response.summary) as TrackedWorkSummary;
		summary.rail = summary.rail.slice(0, 1);
		if (summary.selection.kind !== "project") assert.fail(summary.selection.kind);
		summary.selection.detail.failedReads = [{read: "project", subject: "Sample tracker", failure: "not-found"}];
		const encoded = encodeTrackedWorkSummary(summary);
		if (!encoded.ok) assert.fail(encoded.detail);
		return {...response, summary: encoded.value};
	});
	const {call} = await machine(context, sidecar.port, undefined, undefined, undefined, milliseconds => {
		const controller = new AbortController();
		timers.push({milliseconds, controller});
		return controller.signal;
	});
	const reply = await call(ready());
	assert.equal(reply.isError, false, reply.text);
	const answer = JSON.parse(reply.text) as {projects: unknown[]; notice?: string; failedReads?: string[]};
	assert.deepEqual([answer.projects.length, answer.notice, answer.failedReads], [1, "List is not filtered.", ["Project Sample tracker not read: not-found"]]);
	assert.equal(sidecar.connections.length, 1);
}

void test("a stalled crew request keeps the board and its causes", async context => {
	await readAfterStalledCrew(context, false);
});

void test("a crew request that reaches the board deadline still returns its causes", async context => {
	await readAfterStalledCrew(context, true);
});

void test("a failed board read never asks for directed crews", async context => {
	const sidecar = await host(context, () => ({type: "error", code: "internal", message: "unavailable"}));
	const {call} = await machine(context, sidecar.port);
	assert.equal((await call(ready())).isError, true);
	const requests = sidecar.connections.flatMap(connection => connection.frames).filter(frame => String(frame.type).startsWith("tracked-work."));
	assert.deepEqual(requests.map(frame => frame.type), ["tracked-work.summary.get"]);
});

void test("a shown project reports a cause naming a project outside the crews", async context => {
	const asked: string[] = [];
	const sidecar = await host(context, frame => {
		if (frame.type === "tracked-work.director.request") return result({kind: "directed-crews", crews: ["crew-a"]});
		const project = (JSON.parse(String(frame.request)) as {project: string | null}).project;
		if (project !== null) asked.push(project);
		const response = hostBoard(frame);
		const summary = JSON.parse(response.summary) as TrackedWorkSummary;
		summary.rail[1].namedOrchestrator = {name: "crew-a", state: "not-running"};
		if (summary.selection.kind !== "project") assert.fail(summary.selection.kind);
		summary.selection.detail.failedReads = [{read: "project", subject: "Sample installer", failure: "not-found"}];
		const encoded = encodeTrackedWorkSummary(summary);
		if (!encoded.ok) assert.fail(encoded.detail);
		return {...response, summary: encoded.value};
	});
	const answer = JSON.parse((await (await machine(context, sidecar.port)).call(ready())).text) as {failedReads?: string[]};
	assert.deepEqual(answer.failedReads, ["Project Sample installer not read: not-found"]);
	assert.deepEqual(asked, ["review-service"]);
});

void test("a named project gives its ready tickets in the host's order, those that cannot be judged apart, and no internal id", async context => {
	const sidecar = await host(context, hostBoard);
	const {call} = await machine(context, sidecar.port, {});
	const answer = await call(ready("sample TRACKER"));
	assert.deepEqual((JSON.parse(answer.text) as {projects: unknown}).projects, [{project: "Sample tracker", orchestrator: "tracker-orch", orchestratorState: "guessed", status: "in-progress", oldestWait: "2026-12-22T12:00:00.000Z", stalled: null,
		waits: ["2 ready, no lane, oldest seen 2026-12-22T12:00:00.000Z", "Cannot tell if waiting: 1 ticket", "mini not connected"],
		waiting: [{key: "CAI-5412", title: "Issues view top half", since: "2026-12-22T12:00:00.000Z"}, {key: "CAI-9", since: "2026-12-23T12:00:00.000Z"}],
		cannotTell: [{key: "CAI-5410", title: "Tracked work page read contract", cannotTell: "lanes not read"}]}]);
	assert.doesNotMatch(answer.text, /internal-|"tracker"/u);
	const old = await call(ready("Sample project muse"));
	assert.deepEqual((JSON.parse(old.text) as {projects: {waits: string[]}[]}).projects[0]?.waits, ["Cannot tell if tickets wait: plan or tickets not up to date"]);
});

void test("a failed read behind a doubt is one line under a named project, and once without a name", async context => {
	const failedReads = [{read: "project", subject: "Sample installer", failure: "not-found"}, {read: "links", subject: "CAI-1", failure: "timeout"}];
	const sidecar = await host(context, frame => {
		const reply = hostBoard(frame);
		const summary = JSON.parse(reply.summary) as {rail: {readyWaits: {judged: string}}[]; selection: {detail: object}};
		summary.rail[1].readyWaits.judged = "readiness-not-confirmed";
		return {...reply, summary: JSON.stringify({...summary, selection: {...summary.selection, detail: {...summary.selection.detail, failedReads}}})};
	});
	const {call} = await machine(context, sidecar.port, {});
	const line = ["Project Sample installer not read: not-found"];
	assert.deepEqual((JSON.parse((await call(ready("Sample project muse"))).text) as {projects: {failedReads?: string[]}[]}).projects[0]?.failedReads, line);
	assert.deepEqual((JSON.parse((await call(ready())).text) as {failedReads?: string[]}).failedReads, line);
});

void test("each Linear workspace's doubted projects are read for their causes", async context => {
	const asked: string[] = [];
	const sidecar = await host(context, frame => {
		asked.push((JSON.parse(String(frame.request)) as {project: string | null}).project ?? "");
		const reply = board(null);
		const summary = JSON.parse(reply.summary) as {rail: {itemId: string; project: {name: string; url: string}; readyWaits: object}[]};
		const [first, second] = summary.rail;
		const doubted = (entry: typeof first, itemId: string, workspace: string, judged = "readiness-not-confirmed") => ({...entry, itemId, project: {...entry.project, url: `https://localhost/${workspace}/project/x`}, readyWaits: {...second.readyWaits, judged}});
		return {...reply, summary: JSON.stringify({...summary, rail: [doubted(first, "one", "cai"), doubted(second, "two", "cai"), doubted(first, "three", "cai"), doubted(second, "four", "web", "yes")]})};
	});
	const {call} = await machine(context, sidecar.port, {});
	await call(ready());
	assert.deepEqual(asked.filter(itemId => itemId !== ""), ["one", "two", "four"]);
});

void test("both answers of the board read carry the number for opening to merge", async context => {
	const numbers = {openToMerge: {state: "none-merged", measured: 0, total: 0, noOpeningTime: 0, timesNotKnown: 0, noAccess: 0, notRead: 0, incomplete: false, oldestReadAt: "2026-12-25T18:06:00.000Z"},
		reviewTokens: {state: "too-few", measured: 4, total: 5, repositoryNotKnown: 0, noRound: 1, noCounts: 0, noPool: 0, notRead: 0, runsCounted: 9, runs: 9, unnamedRounds: 0, mergeNoAccess: 0, mergeNotRead: 0, incomplete: false, readAt: "2026-12-25T18:06:00.000Z"}};
	const sidecar = await host(context, frame => {
		const reply = hostBoard(frame);
		return {...reply, summary: JSON.stringify({...JSON.parse(reply.summary) as object, numbers})};
	});
	const {call} = await machine(context, sidecar.port, {});
	for (const name of [undefined, "Sample tracker"]) assert.deepEqual((JSON.parse((await call(ready(name))).text) as {numbers: unknown}).numbers, numbers, name);
});

void test("the board read with the review tokens list answers the merged pull requests in one request, and a refusal by name", async context => {
	context.mock.method(console, "error", () => undefined);
	const list = {readAt: "2026-12-25T19:00:00.000Z", mergesNotRead: true, leftOut: 3, rows: [{repository: "owner/repo", number: 7, mergedAt: null, rounds: 0, counted: 0, uncounted: 0, withoutPool: 0, newInput: null, cachedInput: null, output: null, gap: "no-round"}]};
	const ask = {name: "tracked_work_ready_read", arguments: {list: "review-tokens"}};
	const reply = {type: "tracked-work.slice.snapshot", slice: JSON.stringify(list)};
	const sidecar = await host(context, () => reply);
	const answer = await (await machine(context, sidecar.port, {})).call(ask);
	assert.deepEqual([JSON.parse(answer.text), sidecar.connections[0]?.frames.at(-1)?.request], [list, '{"list":"review-tokens"}']);
	const busy = await host(context, () => ({type: "error", code: "too-soon", message: "detail"}));
	const refused = await (await machine(context, busy.port, {})).call(ask);
	assert.deepEqual([refused.isError, refused.text.startsWith("[too-many-reads]")], [true, true]);
});

void test("the board read with the board list answers each named project's next steps with the fixed words, and a refusal by name", async context => {
	context.mock.method(console, "error", () => undefined);
	const list = {readAt: "2026-12-25T19:00:00.000Z", unreadable: [], skipped: [], damaged: [], damagedLeftOut: 0, stops: [], projects: [{itemId: "item-1", name: "Sample tracker", named: false, overLimit: true}]};
	const ask = {name: "tracked_work_ready_read", arguments: {list: "board"}};
	const reply = {type: "tracked-work.slice.snapshot", slice: JSON.stringify(list)};
	const sidecar = await host(context, () => reply);
	const answer = await (await machine(context, sidecar.port, {})).call(ask);
	assert.deepEqual([JSON.parse(answer.text), sidecar.connections[0]?.frames.at(-1)?.request],
		[{...list, note: "A change between two passes a minute apart can go unseen. A stop shorter than 5 minutes is not counted."}, '{"list":"board"}']);
	const failed = await host(context, () => ({type: "error", code: "internal", message: "detail"}));
	const refused = await (await machine(context, failed.port, {})).call(ask);
	assert.deepEqual([refused.isError, refused.text.startsWith("[unavailable]")], [true, true]);
});

void test("the starts read sends a ticket typed in small letters as its key", async context => {
	context.mock.method(console, "error", () => undefined);
	const list = {readAt: "2026-12-25T19:00:00.000Z", state: "read", rows: [], leftOut: 0, lost: 0, waiting: 0, recordingSince: []};
	const reply = {type: "tracked-work.slice.snapshot", slice: JSON.stringify(list)};
	const sidecar = await host(context, () => reply);
	const answer = await (await machine(context, sidecar.port, {})).call({name: "tracked_work_starts_read", arguments: {ticket: "cai-7435"}});
	assert.deepEqual([JSON.parse(answer.text), sidecar.connections[0]?.frames.at(-1)?.request], [list, '{"list":"starts","ticket":"CAI-7435"}']);
});

void test("a ready tickets read that fails is an error by name, and an unknown project's error lists the names", async context => {
	const logged = context.mock.method(console, "error", () => undefined);
	const refused = (code: string) => ({type: "error", code, message: "detail"});
	const tooLarge = (frame: Record<string, unknown>) => {
		const reply = hostBoard(frame);
		return {...reply, summary: JSON.stringify({...JSON.parse(reply.summary) as object, selection: {kind: "too-large", itemId: "tracker"}})};
	};
	for (const [code, reply, options] of [
		["host-unreachable", hostBoard, {startingConnections: Number.POSITIVE_INFINITY}],
		["no-answer", hostBoard, {closeOnRequest: 1011}],
		["too-many-reads", () => refused("too-soon"), {}],
		["unavailable", () => refused("internal"), {}],
		["refused", () => refused("unauthorized"), {}],
		["board-unreadable", () => ({type: "tracked-work.summary.snapshot", version: "1", summary: "{}"}), {}],
		["board-unreadable", () => result({kind: "orchestrator-cleared", itemId: "item-1"}), {}],
		["too-many-reads", (frame: Record<string, unknown>) => String(frame.request).includes("tracker") ? refused("too-soon") : hostBoard(frame), {}],
		["project-too-large", tooLarge, {}],
	] as [string, Parameters<typeof fakeSidecar>[0], FakeOptions][]) {
		const sidecar = await host(context, reply, options);
		const answer = await (await machine(context, sidecar.port, {})).call(ready("Sample tracker"));
		assert.equal(answer.isError, true, code);
		assert.match(answer.text, new RegExp(`^\\[${code}\\] [^\\n]+\\.$`, "u"));
	}
	const sidecar = await host(context, hostBoard);
	assert.deepEqual(await (await machine(context, sidecar.port, {})).call(ready("nobody")), {isError: true,
		text: '[unknown-project] No tracked project has that name. Projects: ["Sample tracker","Sample review-service","Sample installer","Sample antigravity","Sample project muse"]'});
	{
		const sidecar = await host(context, frame => {
			const response = hostBoard(frame);
			const summary = JSON.parse(response.summary) as {rail: {status: unknown}[]};
			summary.rail[0].status = {word: "future-status"};
			return {...response, summary: JSON.stringify(summary)};
		});
		const {call} = await machine(context, sidecar.port, {});
		assert.deepEqual(await call(ready()), {isError: true, text: "[board-unreadable] Reconnect your tools to read the host's answer."});
		const output = logged.mock.calls.flatMap(call => call.arguments).join(" ");
		assert.match(output, /rail\[0\]\.status\.word/u);
		assert.doesNotMatch(output, /future-status/u);
	}
	{
		const before = logged.mock.calls.length;
		const malformed = {type: "tracked-work.summary.snapshot", version: "1", summary: "→ at VALUE\nrest"};
		const broken = await host(context, () => malformed);
		await (await machine(context, broken.port, {})).call(ready());
		const output = logged.mock.calls.slice(before).flatMap(call => call.arguments).join(" ");
		assert.match(output, /not-json/u);
		assert.doesNotMatch(output, /VALUE/u);
	}
	{
		const removed = await host(context, frame => {
			const response = hostBoard(frame);
			return String(frame.request).includes("tracker") ? {...response, summary: JSON.stringify({...JSON.parse(response.summary) as object, selection: {kind: "missing"}})} : response;
		});
		assert.deepEqual(await (await machine(context, removed.port, {})).call(ready("Sample tracker")),
			{isError: true, text: "[project-changed] The project changed. Call again."});
	}
});

void test("the not-back read sends the machine only when one is named, sends no pane ID and names a silent machine", async context => {
	for (const [machineName, machines] of [[undefined, [LISTED, SILENT]], ["beta", [SILENT]]] as const) {
		const sidecar = await host(context, () => restarts(...machines));
		const {call} = await machine(context, sidecar.port, {});
		assert.deepEqual(await call(notBack(machineName)), {text: JSON.stringify(machines), isError: false});
		const {requestId, ...request} = sidecar.connections[0]?.frames.at(-1) ?? {};
		assert.equal(typeof requestId, "string");
		assert.deepEqual(request, {type: "agent.restarts.request", ...(machineName === undefined ? {} : {nodeId: machineName})});
	}
});

void test("the lane copies read asks all machines or the named one and keeps an unread machine apart from an empty one", async context => {
	const machines = [{nodeId: "alpha", state: "listed", copies: []}, {nodeId: "beta", state: "no-answer", reason: "not connected"}];
	for (const machineName of [undefined, "beta"]) {
		const sidecar = await host(context, frame => ({type: COPIES_RESULT, requestId: frame.requestId, machines}));
		const {call} = await machine(context, sidecar.port, {});
		assert.deepEqual(await call({name: "lane_copies_read", arguments: machineName === undefined ? {} : {machine: machineName}}),
			{text: JSON.stringify(machines), isError: false});
		const {requestId, ...request} = sidecar.connections[0]?.frames.at(-1) ?? {};
		assert.equal(typeof requestId, "string");
		assert.deepEqual(request, {type: "lane.copies.request", ...(machineName === undefined ? {} : {nodeId: machineName})});
	}
});

void test("the lane copies read is an error where the host could not read the fleet", async context => {
	const sidecar = await host(context, frame => ({type: COPIES_RESULT, requestId: frame.requestId, fleetNotRead: true, machines: []}));
	const {call} = await machine(context, sidecar.port, {});
	assert.deepEqual(await call({name: "lane_copies_read", arguments: {}}), {text: "[fleet-unread] The fleet could not be read.", isError: true});
});

void test("a not-back dismissal sends the machine and the agent ID and answers the list that is left", async context => {
	const sidecar = await host(context, () => restarts(LISTED));
	const {call} = await machine(context, sidecar.port, {});
	assert.deepEqual(await call(DISMISS), {text: JSON.stringify([LISTED]), isError: false});
	const {requestId, ...request} = sidecar.connections[0]?.frames.at(-1) ?? {};
	assert.equal(typeof requestId, "string");
	assert.deepEqual(request, {type: "agent.restarts.request", nodeId: "alpha", dismiss: "agent-1"});
});

void test("the dismiss tool cancels a named switch and dismisses no entry", async context => {
	const sidecar = await host(context, () => restarts(LISTED));
	const {call} = await machine(context, sidecar.port, {});
	await call({...DISMISS, arguments: {...DISMISS.arguments, switchId: "switch-1"}});
	const {requestId, ...request} = sidecar.connections[0]?.frames.at(-1) ?? {};
	assert.equal(typeof requestId, "string");
	assert.deepEqual(request, {type: "agent.restarts.request", nodeId: "alpha", switchId: "switch-1", switchStep: "cancel"});
});

void test("a refused not-back dismissal is an error that says why", async context => {
	context.mock.method(console, "error", () => undefined);
	const refused = {...LISTED, refused: "that agent is not listed"};
	// The step was refused and only the list after it was lost.
	const refusedSilent = {nodeId: "alpha", state: "no-answer", reason: "deadline", refused: "busy"};
	for (const [reply, text] of [
		[restarts(refused), [refused]],
		[restarts(refusedSilent), [refusedSilent]],
		[{type: "error", code: "not-found", message: "Unknown machine alpha"}, "[machine-not-found] No machine has that ID."],
		[{type: "error", code: "unauthorized", message: "detail"}, "[refused] The host refused the request."],
		[{type: "error", code: "unauthorized", fieldPath: "type", message: "detail"}, "[host-too-old] Update Cairn on the host to use this tool."],
	] as const) {
		const sidecar = await host(context, () => reply);
		const {call} = await machine(context, sidecar.port, {});
		const answer = await call(DISMISS);
		assert.equal(answer.isError, true);
		// The reply's schema orders the keys, so the list is compared as data.
		assert.deepEqual(answer.text.startsWith("[{") ? JSON.parse(answer.text) : answer.text, text);
	}
});

void test("a not-back dismissal with no answer says it is not known whether it was applied, and a read says only that none came", async context => {
	context.mock.method(console, "error", () => undefined);
	const unknown = "[dismissal-unconfirmed] It is not known whether the dismissal was applied; read the list to see.";
	const silent = (reason: string) => ({nodeId: "alpha", state: "no-answer", reason});
	for (const [options, reply, text] of [
		[{closeOnRequest: 1011}, {}, unknown],
		[{}, {type: "error", code: "internal", message: "detail"}, unknown],
		[{}, gatewayReply({status: "done"}), unknown],
		[{}, restarts(silent("deadline")), `${unknown}\n${JSON.stringify([silent("deadline")])}`],
		[{}, restarts(silent("reply")), `${unknown}\n${JSON.stringify([silent("reply")])}`],
		[{}, restarts(silent("not connected")), JSON.stringify([silent("not connected")])],
	] as [FakeOptions, Record<string, unknown>, string][]) {
		const sidecar = await host(context, () => reply, options);
		const {call} = await machine(context, sidecar.port, {});
		assert.deepEqual(await call(DISMISS), {text, isError: true});
	}
	const lost = await host(context, () => ({}), {closeOnRequest: 1011});
	const {call} = await machine(context, lost.port, {});
	assert.deepEqual(await call(notBack()), {text: "[no-answer] The host did not answer the request.", isError: true});
});

void test("only a session started as a lane hides the tools that do not name lanes", async context => {
	for (const kind of ["lane", "orchestrator", "director", "Lane", "", undefined]) {
		const server = new McpServer({name: "role-test", version: "1"});
		const environment = {CAIRN_AGENT_KIND: kind};
		const registrar = createToolRegistrar(server, environment);
		const answer = () => ({content: []});
		registrar.registerTool("guide_read", {roles: ["orchestrator", "lane"], title: "Probe", description: "Probes."}, answer);
		registerDirectorTools(registrar, {environment});
		// Compiled, never called.
		void [
			// @ts-expect-error A tool must name its roles.
			() => { registrar.registerTool("guide_read", {title: "Probe", description: "Probes."}, answer); },
			// @ts-expect-error The list of roles is not empty.
			() => { registrar.registerTool("guide_read", {roles: [], title: "Probe", description: "Probes."}, answer); },
			// @ts-expect-error Every registered tool needs an access entry.
			() => { registrar.registerTool("unknown_tool", {roles: ["lane"], title: "Probe", description: "Probes."}, answer); },
		];
		const client = new Client({name: "an-agent", version: "1"});
		const [near, far] = InMemoryTransport.createLinkedPair();
		await server.connect(far);
		await client.connect(near);
		context.after(() => client.close());
		const {tools} = await client.listTools();
		const listed = tools.map(tool => tool.name);
		const directorOnlyVisible = kind === "director" || kind === "" || kind === undefined;
		const director = kind === "lane" ? [] : DIRECTOR_TOOLS.filter(name => directorOnlyVisible || !["director_agent_stop", "review_model_settings_write"].includes(name));
		assert.deepEqual(listed.sort(), ["guide_read", ...EVERY_AGENT_TOOLS, ...director].sort(), String(kind));
		assert.equal(tools.find(tool => tool.name === "director_agent_stop")?.annotations?.destructiveHint, directorOnlyVisible ? true : undefined);
		assert.equal(registrar.describe().split(". Hidden: ")[1]?.includes("director_agent_stop"), !directorOnlyVisible, String(kind));
		if (kind === "director") assert.match(tools.find(tool => tool.name === PULL_READ.name)?.description ?? "", /Omit number to read the repository's kept openPullRequests/u);
		if (kind === "director") assert.match(tools.find(tool => tool.name === "machines_read")?.description ?? "", /false when no public HTTPS browser origin is resolved/u);
	}
});

void test("the start line names the role, every registered tool and the tools the role hides", async context => {
	const home = await configHome();
	context.after(() => rm(home.XDG_CONFIG_HOME, {recursive: true, force: true}));
	const environment = {HOME: home.XDG_CONFIG_HOME, USERPROFILE: home.XDG_CONFIG_HOME, PATH: process.env.PATH ?? "", CAIRN_DISABLE_DENSE: "1", XDG_CONFIG_HOME: home.XDG_CONFIG_HOME};
	for (const [extra, role, hidden] of [[{}, "none", "none"], [{CAIRN_AGENT_KIND: ""}, "none", "none"], [{CAIRN_AGENT_KIND: "lane"}, '"lane"', DIRECTOR_TOOLS.join(", ")]] as const) {
		const transport = new StdioClientTransport({command: process.execPath, args: [fileURLToPath(new URL("../dist/server.mjs", import.meta.url))], env: {...environment, ...extra}, stderr: "pipe"});
		const startLine = new Promise<string>(resolve => {
			let logged = "";
			transport.stderr!.on("data", (chunk: Buffer) => {
				logged += chunk.toString("utf8");
				const found = /^\[cairn-mcp\] aidb server ready - .*? \(stdio\)\. (.*)\n/mu.exec(logged)?.[1];
				if (found !== undefined) resolve(found);
			});
		});
		const client = new Client({name: "an-agent", version: "1"});
		context.after(() => client.close());
		await client.connect(transport);
		const listed = (await client.listTools()).tools.map(tool => tool.name);
		const sortedHidden = (await startLine).replace(/(?<=\. Hidden: ).*(?=\.$)/u, names => names.split(", ").sort().join(", "));
		assert.equal(sortedHidden, `Role: ${role}. Tools: ${listed.join(", ")}. Hidden: ${hidden}.`);
	}
});

void test("an agent session lists the director tools, and the publisher child and the corpus reader list none", async context => {
	const home = await configHome();
	context.after(() => rm(home.XDG_CONFIG_HOME, {recursive: true, force: true}));
	const environment = {HOME: home.XDG_CONFIG_HOME, USERPROFILE: home.XDG_CONFIG_HOME, PATH: process.env.PATH ?? "", CAIRN_DISABLE_DENSE: "1", XDG_CONFIG_HOME: home.XDG_CONFIG_HOME};
	for (const [name, extra, offered] of [["an-agent", {}, DIRECTOR_TOOLS.length], ["an-agent", {CAIRN_PUBLISHER_LIFETIME_FD: "3"}, 0], [CORPUS_READER_MCP_CLIENT_NAME, {}, 0]] as const) {
		const client = new Client({name, version: "1"});
		context.after(() => client.close());
		await client.connect(new StdioClientTransport({command: process.execPath, args: [fileURLToPath(new URL("../dist/server.mjs", import.meta.url))], env: {...environment, ...extra}, stderr: "ignore"}));
		const {tools} = await client.listTools();
		const marked = tools.filter(tool => /^\[director[\],]/u.test(tool.description ?? "")).map(tool => tool.name);
		assert.deepEqual(marked.sort(), offered === DIRECTOR_TOOLS.length ? [...EVERY_AGENT_TOOLS, ...DIRECTOR_TOOLS].sort() : []);
		assert.equal(tools.filter(tool => DIRECTOR_TOOLS.includes(tool.name)).length, offered);
		assert.equal(tools.find(tool => tool.name === "account_usage_read")?.annotations?.readOnlyHint, offered === DIRECTOR_TOOLS.length ? true : undefined);
		if (offered === DIRECTOR_TOOLS.length) assert.match(tools.find(tool => tool.name === "account_usage_read")?.description ?? "", /^\[director, orchestrator\] A limit shown by a CLI is one account of a pool.*5-hour and weekly windows.*30 minutes.*Muse Code/u);
		assert.equal(tools.find(tool => tool.name === "gateway_keys_read")?.annotations?.readOnlyHint, offered === DIRECTOR_TOOLS.length ? true : undefined);
		assert.equal(tools.find(tool => tool.name === "startup_asks_read")?.annotations?.readOnlyHint, offered === DIRECTOR_TOOLS.length ? true : undefined);
		assert.equal(tools.find(tool => tool.name === "agents_not_back_read")?.annotations?.readOnlyHint, offered === DIRECTOR_TOOLS.length ? true : undefined);
		assert.equal(tools.find(tool => tool.name === "agents_not_back_dismiss")?.annotations?.destructiveHint, offered === DIRECTOR_TOOLS.length ? true : undefined);
		if (offered === DIRECTOR_TOOLS.length) assert.match(tools.find(tool => tool.name === "agents_not_back_dismiss")?.description ?? "", /cannot be undone/u);
		assert.equal(tools.find(tool => tool.name === "review_report_read")?.annotations?.readOnlyHint, offered === DIRECTOR_TOOLS.length ? true : undefined);
		assert.ok(tools.some(tool => tool.name === "aidb_get"));
	}
});

/** A machine whose connector's review socket answers with `answer`. The state folder is short, as a socket path must be. */
async function reviewMachine(context: TestContext, answer: () => StoreResult) {
	const stateRoot = await makePrivateFixtureDirectory("rr-");
	context.after(() => rm(stateRoot, {recursive: true, force: true}));
	const asked: unknown[] = [];
	const member = await machine(context, 1, {}, undefined, stateRoot);
	await setFixturePrivacy(member.credentialPath, "file", true);
	const listener = await startLocalReviewHistoryListener({stateRoot, credentialPath: member.credentialPath}, {nodeId: "member", secret: SIDECAR_AUTH_TOKEN},
		operation => { asked.push(operation); return Promise.resolve(answer()); });
	context.after(() => listener.close());
	return {...member, asked, listener};
}

// One case and one helper scope: on Windows each further scope starts another powershell.exe.
void test("the daily review report arrives as Markdown with figures on request, and each failure says why with no report", context => withNativeFileHelper(async () => {
	let answer: StoreResult;
	const figures = {date: "2026-12-22", day: {rounds: 3}};
	answer = stored({...figures, markdown: "# Review report\n\n3 rounds."});
	let later: StoreResult | undefined;
	const member = await reviewMachine(context, () => {
		const now = answer;
		answer = later ?? answer;
		later = undefined;
		return now;
	});
	const {call, asked, listener, configPath} = member;
	assert.deepEqual(await call(report("2026-12-22")), {text: "# Review report\n\n3 rounds.", isError: false});
	assert.deepEqual(await call(report("2026-12-22", true)), {text: `# Review report\n\n3 rounds.\n${JSON.stringify(figures)}`, isError: false});
	assert.deepEqual(asked, Array(2).fill({name: "review_report", arguments: {date: "2026-12-22"}}));
	await storedRunsCase(context, member, (next, then) => { answer = next; later = then; });

	answer = {outcome: "unavailable", reason: "data-host-unavailable"};
	const refused = async (date: string, reason: RegExp) => {
		const reply = await call(report(date));
		assert.equal(reply.isError, true, reply.text);
		assert.match(reply.text, reason);
	};
	await refused("2026-12-22", /^\[data-host-unavailable\] Could not reach/u);
	answer = {outcome: "unavailable", reason: "reply-too-large"};
	await refused("2026-12-22", /^\[reply-too-large\] The report is too large/u);
	answer = stored({code: "STORE_ERROR", message: "Review history could not be opened"}, true);
	await refused("2026-12-22", /^\[STORE_ERROR\] Review history could not be opened$/u);
	answer = stored({date: "2026-12-22", markdown: ""});
	await refused("2026-12-22", /^\[invalid-reply\]/u);
	let reached = asked.length;
	await refused("2026-02-30", /date/u);
	assert.equal(asked.length, reached);

	// The risk answer and a wrong decision take the same route.
	answer = stored({ok: true, status: "recorded", number: 4});
	const wrong = {name: "review_risk_wrong", arguments: {number: 4, level: "full", words: "it moved data"}};
	assert.deepEqual(await call(wrong), {text: JSON.stringify({ok: true, status: "recorded", number: 4}), isError: false});
	const sent = asked.at(-1) as {name: string; arguments: unknown; operationId: string};
	assert.deepEqual([sent.name, sent.arguments, typeof sent.operationId], [wrong.name, wrong.arguments, "string"]);
	reached = asked.length;
	answer = stored({state: "calculating"});
	const request = {name: "review_risk_read", arguments: {repo: "owner/repo", commit: "a".repeat(40)}};
	assert.deepEqual(await call(request), {text: JSON.stringify({state: "calculating"}), isError: false});
	assert.deepEqual(asked.slice(reached), [{name: "review_risk_read", arguments: request.arguments}]);
	answer = {outcome: "unavailable", reason: "data-host-unavailable"};
	const unanswered = await call(request);
	assert.equal(unanswered.isError, true);
	assert.match(unanswered.text, /^\[data-host-unavailable\] /u);
	answer = {outcome: "delivery-unconfirmed"};
	assert.match((await call(wrong)).text, /^\[delivery-unconfirmed\] /u);
	await listener.close();
	await refused("2026-12-22", /^\[stopped\] Could not reach the connector's review socket; see the connector log\.$/u);
	await writeFile(configPath, "{");
	await refused("2026-12-22", /^\[config-error\] /u);
}));

void test("the endpoint tools read the list with no pane, send each change with its pane and say what the host answered", async context => {
	context.mock.method(console, "error", () => undefined);
	const listed = [{name: "local", baseUrl: ADDRESS, models: ["small"], enabled: true, revision: REVISION}];
	const target = {name: "local", revision: REVISION, paneId: PANE};
	for (const [request, operation, reply, text, isError] of [
		[ENDPOINTS, {op: "list"}, gatewayReply({status: "available", endpoints: listed}), JSON.stringify(listed), false],
		[ENDPOINTS, {op: "list"}, gatewayReply({status: "unavailable", reason: "unreachable"}), "[unreachable] Gateway machine unreachable.", true],
		[change("rename", {newName: "spare"}), {op: "rename", ...target, newName: "spare"}, gatewayReply({status: "done"}), "Renamed.", false],
		[change("off"), {op: "off", ...target}, gatewayReply({status: "done"}), "Turned off.", false],
		[change("on"), {op: "on", ...target}, gatewayReply({status: "done"}), "Turned on.", false],
		[change("on"), {op: "on", ...target}, gatewayReply({status: "changed"}), "[changed] Not saved; read the list again.", true],
		[change("on"), {op: "on", ...target}, gatewayReply({status: "unconfirmed"}), "[change-unconfirmed] Not confirmed; read the list before trying again.", true],
		[change("on"), {op: "on", ...target}, {type: "error", code: "internal", message: "detail"}, "[change-unconfirmed] Not confirmed; read the list before trying again.", true],
		[change("on"), {op: "on", ...target}, {type: "director.gateway.result", result: {kind: "error", code: "not-the-director"}}, "[not-the-director] This session is not the named director.", true],
	] as const) {
		const sidecar = await host(context, () => reply);
		const {call} = await machine(context, sidecar.port);
		assert.deepEqual(await call(request), {text, isError});
		const sent = sidecar.connections[0]?.frames.at(-1);
		assert.equal(sent?.type, "director.gateway.request");
		assert.deepEqual(sent.operation, operation);
	}
	const sidecar = await host(context, () => gatewayReply({status: "done"}));
	const {call} = await machine(context, sidecar.port);
	for (const bad of [change("remove"), change("rename"), change("off", {newName: "spare"})]) assert.equal((await call(bad)).isError, true);
	assert.equal(sidecar.connections.length, 0);
	const lost = await host(context, () => ({}), {closeOnRequest: 1011});
	assert.equal((await (await machine(context, lost.port)).call(change("off"))).text, "[change-unconfirmed] Not confirmed; read the list before trying again.");
});

void test("a write that takes the host's whole deadline is not reported as failed", async context => {
	context.mock.method(console, "error", () => undefined);
	const waits: {milliseconds: number; end: AbortController}[] = [];
	context.mock.method(AbortSignal, "timeout", (milliseconds: number) => {
		const end = new AbortController();
		waits.push({milliseconds, end});
		return end.signal;
	});
	const sidecar = await host(context, () => {
		// The host's deadline passes before it answers, after a connect that used its whole retry budget.
		for (const wait of waits) if (wait.milliseconds <= CONNECT_RETRY_BUDGET_MILLISECONDS + PROVIDER_ENDPOINTS_DEADLINE_MILLISECONDS) wait.end.abort();
		return gatewayReply({status: "done"});
	});
	const {call} = await machine(context, sidecar.port);
	assert.deepEqual(await call(change("off")), {text: "Turned off.", isError: false});
});

void test("agent_command sends the caller's pane and answers done, refused or not confirmed with its send ID", async context => {
	for (const [answer, text, isError] of [
		[{outcome: "done"}, "done", false],
		[{outcome: "refused", reason: "you do not direct this agent"}, "refused: you do not direct this agent", true],
		[{outcome: "not-confirmed", reason: "no output in time"}, "not-confirmed: no output in time", true],
	] as const) {
		const sidecar = await host(context, commandPlane(answer));
		const {call} = await machine(context, sidecar.port);
		const reply = await call(COMMAND);
		const sent = sidecar.connections.at(-1)?.frames.at(-1);
		assert.deepEqual(reply, {text: `${text} (send ID ${String(sent?.requestId)})`, isError});
		assert.partialDeepStrictEqual(sent, {type: "agent.command.request", nodeId: "member", occurrenceId: "occurrence-one",
			command: "reconnect-tools", senderRef: {kind: "pane", value: PANE}});
	}
});

void test("agent_command with a send ID words a failure of its own as not-confirmed alone", async context => {
	const sidecar = await host(context, commandPlane({type: "error", code: "internal", message: "broke"}));
	const {call} = await machine(context, sidecar.port);
	assert.deepEqual(await call({...COMMAND, arguments: {...COMMAND.arguments, sendId: "send-1"}}),
		{text: "not-confirmed: do not send it again. (send ID send-1)", isError: true});
});

void test("agent_command behind a Mac host's shared process names the CLI command and connects nowhere", async context => {
	const sidecar = await host(context, commandPlane({outcome: "done"}));
	const {call} = await machine(context, sidecar.port, {HERDR_PANE_ID: PANE, MCPMUX_ENGINE: "1"});
	assert.deepEqual(await call(COMMAND), {text: "[pane-proof-needed] Run `cairn agent command lane-one reconnect-tools` instead.", isError: true});
	assert.deepEqual(await call({name: "agent_command", arguments: {...COMMAND.arguments, machine: "alpha", sendId: "send-1"}}),
		{text: "[pane-proof-needed] Run `cairn agent command lane-one reconnect-tools --machine alpha --send-id send-1` instead.", isError: true});
	assert.equal(sidecar.connections.length, 0);
});

void test("director_role_set sends the caller's pane for the named agent, and a Mac host's shared process names the CLI command", async context => {
	// A role request takes no lease, so no lease notice comes ahead of its answer.
	const sidecar = await host(context, commandPlane({type: ["director", "role", "result"].join("."), outcome: "done"}, []));
	const request = {name: "director_role_set", arguments: {agent: "lane-one", action: "set"}};
	const {call} = await machine(context, sidecar.port);
	assert.deepEqual(await call(request), {text: "Orchestrator set. Its rights change now; its hooks and MCP tools wait for a restart.", isError: false});
	assert.partialDeepStrictEqual(sidecar.connections.at(-1)?.frames.at(-1),
		{type: "director.role.request", paneId: PANE, operation: {action: "set", nodeId: "member", occurrenceId: "occurrence-one"}});
	const connected = sidecar.connections.length;
	const shared = await machine(context, sidecar.port, {HERDR_PANE_ID: PANE, MCPMUX_ENGINE: "1"});
	assert.deepEqual(await shared.call(request), {text: "[pane-proof-needed] Run `cairn director role set lane-one` instead.", isError: true});
	assert.equal(sidecar.connections.length, connected);
});

void test("role-writing tools require a known session", async context => {
	const sidecar = await host(context, () => result({kind: "orchestrator-set", itemId: "item-1", state: "running"}));
	const known = await machine(context, sidecar.port);
	assert.equal((await known.call(setTo("lane-one"))).isError, false);
	assert.partialDeepStrictEqual(sidecar.connections.at(-1)?.frames.at(-1), {type: "tracked-work.director.request", paneId: PANE});
	const connected = sidecar.connections.length;
	for (const environment of [{MCPMUX_ENGINE: "1", HERDR_PANE_ID: PANE}, {MCPMUX_ENGINE: "1"}]) {
		const shared = await machine(context, sidecar.port, environment, () => assert.fail("shared server checked the pane"));
		// Test contract corrected because: the refusal must direct the caller to the Tracked work page.
		for (const request of [setTo("lane-one"), setTo(null)]) {
			assert.deepEqual(await shared.call(request), {
				text: "[pane-proof-needed] Ask the operator to set or clear the orchestrator on the Tracked work page.",
				isError: true,
			});
			assert.equal(sidecar.connections.length, connected);
		}
	}
});

void test("pull_request_agent reads without a pane, names with one, and a Mac host's shared process names the CLI command", async context => {
	const sidecar = await host(context, () => ({type: ["pull-request-agent", "result"].join("."), result: {kind: "answer", repository: "Acme/Widgets", state: "nobody", agents: []}}));
	const {call} = await machine(context, sidecar.port);
	const request = {name: "pull_request_agent", arguments: {number: 7, repository: "acme/widgets"}};
	assert.deepEqual(await call(request), {text: "Acme/Widgets#7: nobody works on it\nName an agent: cairn lane pull-request 7 <agent> --repository Acme/Widgets", isError: false});
	assert.partialDeepStrictEqual(sidecar.connections.at(-1)?.frames.at(-1), {type: "pull-request-agent.request", operation: {action: "read"}});
	await call({...request, arguments: {...request.arguments, self: true}});
	assert.partialDeepStrictEqual(sidecar.connections.at(-1)?.frames.at(-1), {paneId: PANE, operation: {action: "name"}});
	const shared = await machine(context, sidecar.port, {HERDR_PANE_ID: PANE, MCPMUX_ENGINE: "1"});
	assert.deepEqual(await shared.call({...request, arguments: {...request.arguments, agent: "builder", machine: "m1"}}),
		{text: "[pane-proof-needed] Run `cairn lane pull-request 7 builder --machine m1 --repository acme/widgets` instead.", isError: true});
});

void test("director_pane_size sends the caller's pane for the named agent and says what the host answers", async context => {
	const sidecar = await host(context, commandPlane({type: ["director", "pane-size", "result"].join("."), outcome: "done", state: "cannot-keep"}, []));
	const request = {name: "director_pane_size", arguments: {agent: "lane-one", action: "keep"}};
	const {call} = await machine(context, sidecar.port);
	assert.deepEqual(await call(request), {text: "On, but the size cannot be kept: something on that machine, such as an attached Herdr client, puts its own size back.", isError: false});
	assert.partialDeepStrictEqual(sidecar.connections.at(-1)?.frames.at(-1),
		{type: "director.pane-size.request", paneId: PANE, operation: {action: "keep", nodeId: "member", occurrenceId: "occurrence-one"}});
});

void test("workflow_change lists the caller's changes for its pane, and a Mac host's shared process names the CLI command", async context => {
	const sidecar = await host(context, () => ({type: ["workflow-change", "result"].join("."), result: {kind: "list", changes: []}}));
	const request = {name: "workflow_change", arguments: {action: "list"}};
	const {call} = await machine(context, sidecar.port);
	assert.deepEqual(await call(request), {text: "No workflow changes.", isError: false});
	assert.partialDeepStrictEqual(sidecar.connections.at(-1)?.frames.at(-1), {type: "workflow-change.request", paneId: PANE, operation: {action: "list"}});
	const shared = await machine(context, sidecar.port, {HERDR_PANE_ID: PANE, MCPMUX_ENGINE: "1"});
	const connected = sidecar.connections.length;
	// The checkout is not read first, or this folder's own refusal would come back.
	const send = {name: "workflow_change", arguments: {action: "send", checkout: tmpdir(), branch: "agent/work", title: "Run on tags"}};
	for (const [asked, action] of [[request, "list"], [send, "send"]] as const) {
		assert.deepEqual(await shared.call(asked), {text: `[pane-proof-needed] Run \`cairn workflow-change ${action}\` instead.`, isError: true});
	}
	assert.equal(sidecar.connections.length, connected);
	assert.deepEqual(await call({...send, arguments: {...send.arguments, checkout: "."}}), {text: "[invalid] checkout must be an absolute path", isError: true});
	const id = "abcdef11-1111-4111-8111-111111111111";
	const broken = await host(context, () => ({type: "error", code: "internal", message: "broke"}));
	const lost = await machine(context, broken.port);
	assert.match((await lost.call(request)).text, /^\[no-answer\]/u);
	assert.match((await lost.call({name: "workflow_change", arguments: {action: "withdraw", id: id.toUpperCase()}})).text, /^\[unconfirmed\]/u);
	assert.partialDeepStrictEqual(broken.connections.at(-1)?.frames.at(-1), {type: "workflow-change.request", operation: {action: "withdraw", id}});
});

void test("design_decision lists without a pane on a Mac host's shared process, names the command for a write and refuses an extra field", async context => {
	const sidecar = await host(context, () => ({type: ["design-decision", "result"].join("."), result: {kind: "list", decisions: [], total: 0}}));
	const shared = await machine(context, sidecar.port, {MCPMUX_ENGINE: "1"});
	assert.deepEqual(await shared.call({name: "design_decision", arguments: {action: "list"}}), {text: "No design decisions.", isError: false});
	assert.partialDeepStrictEqual(sidecar.connections.at(-1)?.frames.at(-1), {type: "design-decision.request", action: "list", offset: 0});
	const connected = sidecar.connections.length;
	for (const action of ["add", "build"]) {
		assert.deepEqual(await shared.call({name: "design_decision", arguments: {action}}),
			{text: `[pane-proof-needed] Run \`cairn decision ${action}\` instead.`, isError: true});
	}
	const own = await machine(context, sidecar.port);
	assert.equal((await own.call({name: "design_decision", arguments: {action: "add", result: "found"}})).isError, true);
	assert.equal(sidecar.connections.length, connected);
});

void test("receipt_check asks the host without a pane and shows the result with the whole message", async context => {
	const sidecar = await host(context, () => ({type: ["receipt-check", "result"].join("."), result: {kind: "checked", check: {result: "found", how: "chosen", text: "Yes"}}}));
	const shared = await machine(context, sidecar.port, {MCPMUX_ENGINE: "1"});
	assert.deepEqual(await shared.call({name: "receipt_check", arguments: {words: "Yes", ask: "one"}}),
		{text: "found (chosen, not said)\n  Whole message: \"Yes\"", isError: false});
	assert.partialDeepStrictEqual(sidecar.connections.at(-1)?.frames.at(-1), {type: "receipt-check.request", words: "Yes", ask: "one"});
});

void test("design_decision lowers a build's ID, and a lost answer to a different entry says to read the list first", async context => {
	context.mock.method(console, "error", () => undefined);
	const broken = await host(context, () => ({type: "error", code: "internal", message: "broke"}));
	const {call} = await machine(context, broken.port);
	const id = "ABCDEF11-1111-4111-8111-111111111111";
	assert.match((await call({name: "design_decision", arguments: {action: "build", id}})).text, /^\[unconfirmed\]/u);
	assert.partialDeepStrictEqual(broken.connections.at(-1)?.frames.at(-1), {type: "design-decision.request", id: id.toLowerCase()});
	const different = await call({name: "design_decision", arguments: JSON.parse('{"action":"add","different":true}') as Record<string, string>});
	assert.match(different.text, /^\[decision-unconfirmed\] .*wait ten seconds/u);
});

void test("the answer for each state of a kept terminal size, and there is no other state", () => {
	assert.deepEqual(PANE_SIZE_STATES, {
		off: "Off: each view sizes the terminal.",
		kept: "On: the terminal keeps its size.",
		setting: "On: the size is being set.",
		"cannot-keep": "On, but the size cannot be kept: something on that machine, such as an attached Herdr client, puts its own size back.",
	});
});

void test("director_crew_set sends the caller's pane and the crew's name, and a Mac host's shared process names the CLI command", async context => {
	const sidecar = await host(context, commandPlane({type: ["director", "crew", "result"].join("."), outcome: "done"}, []));
	const request = {name: "director_crew_set", arguments: {crew: "crew-orch", action: "add"}};
	const {call} = await machine(context, sidecar.port);
	assert.deepEqual(await call(request), {text: "Crew added.", isError: false});
	assert.partialDeepStrictEqual(sidecar.connections.at(-1)?.frames.at(-1),
		{type: "director.crew.request", paneId: PANE, operation: {action: "add", crew: "crew-orch"}});
	const connected = sidecar.connections.length;
	const shared = await machine(context, sidecar.port, {HERDR_PANE_ID: PANE, MCPMUX_ENGINE: "1"});
	assert.deepEqual(await shared.call(request), {text: "[pane-proof-needed] Run `cairn director crew add crew-orch` instead.", isError: true});
	assert.equal(sidecar.connections.length, connected);
});

void test("director_crew_set reports a refusal as an error with its reason, and names an add that changed nothing", async context => {
	for (const [outcome, reason, text] of [
		["refused", "the operator took this crew off the list", "refused: the operator took this crew off the list"],
		["done", "already on the list", "already on the list"],
	] as const) {
		const sidecar = await host(context, commandPlane({type: ["director", "crew", "result"].join("."), outcome, reason}, []));
		const {call} = await machine(context, sidecar.port);
		assert.deepEqual(await call({name: "director_crew_set", arguments: {crew: "crew-orch", action: "add"}}), {text, isError: outcome === "refused"});
	}
});

// Runs inside the daily report's case: a second helper scope would start another powershell.exe on Windows.
async function storedRunsCase(context: TestContext, {call, asked}: Awaited<ReturnType<typeof reviewMachine>>, answerWith: (next: StoreResult, then?: StoreResult) => void) {
	await context.test("stored review runs are asked for by commit or by run, and the store's words come back", async () => {
		const runs = {page: 1, more: false, runs: []};
		answerWith(stored(runs));
		const before = asked.length;
		const at = {repository: "owner/repo", commit: "a".repeat(40)};
		assert.deepEqual(await call({name: "review_run_read", arguments: at}), {text: JSON.stringify(runs), isError: false});
		assert.deepEqual(asked.slice(before), [{name: "review_run_read", arguments: at}]);
		const incomplete = await call({name: "review_run_read", arguments: {repository: "owner/repo"}});
		assert.equal(incomplete.isError, true);
		assert.equal(asked.length, before + 1);
		// The session has no role, and a lost answer is asked for again under the same ID.
		const decided = {runId: "panel-run-1", findings: [], declinedHolds: []};
		answerWith({outcome: "delivery-unconfirmed"});
		assert.match((await call({name: "review_findings_record", arguments: decided})).text, /^\[delivery-unconfirmed\]/u);
		const [first, second, ...rest] = asked.slice(before + 1) as {name: string; arguments: object; operationId: string}[];
		assert.deepEqual([first, rest], [second, []]);
		assert.deepEqual([first.name, first.arguments, first.operationId.length], ["review_findings_record", decided, 36]);
		answerWith({outcome: "delivery-unconfirmed"}, {outcome: "unavailable", reason: "data-host-unavailable"});
		assert.match((await call({name: "review_findings_record", arguments: decided})).text, /^\[delivery-unconfirmed\]/u, "the first call may have been recorded");
		const refusal = {code: "RUN_NOT_STORED", message: "If it waits on member, run there: cairn review-panel record panel-run-1 --file <path>"};
		answerWith(stored(refusal, true));
		assert.deepEqual(await call({name: "review_findings_record", arguments: decided}), {text: JSON.stringify(refusal), isError: true});
		answerWith({outcome: "unavailable", reason: "data-host-unavailable"});
		assert.match((await call({name: "review_run_read", arguments: at})).text, /^\[data-host-unavailable\] Could not reach/u);
	});
}

void test("review_repair runs the command with the named authors and gives its answer back, a fail included", async context => {
	const server = new McpServer({name: "repair-test", version: "1"});
	const ran: (readonly string[])[] = [];
	let answer = '{"result":"fail"}\n';
	registerDirectorTools(createToolRegistrar(server, {}), {environment: {}, checkPane: () => Promise.resolve(undefined),
		runCairn: args => { ran.push(args); return answer === "" ? Promise.reject(new Error("killed")) : Promise.resolve(answer); }});
	const client = new Client({name: "repair-test", version: "1"});
	const [near, far] = InMemoryTransport.createLinkedPair();
	await server.connect(far);
	await client.connect(near);
	context.after(() => client.close());
	const asked = {repo: "/work/repo", repository: "owner/repo", pr: 7, head: "a".repeat(40), targetBranch: "release", authors: ["gpt-6.2-sol", "person"], moved: ["F1=ABC-1:old"], requestId: "repair-one"};
	const call = (more: object = {}) => client.callTool({name: "review_repair", arguments: {...asked, ...more}});
	assert.deepEqual((await call()).content, [{type: "text", text: '{"result":"fail"}'}]);
	answer = '{"result":"not-checked","cause":"\\"REPAIR: PASS\\" was not stored: the host refused"}\n';
	assert.deepEqual((await call()).content, [{type: "text", text: answer.trim()}]);
	ran.pop();
	assert.deepEqual(ran, [["review-repair", "--repo=/work/repo", "--pr-repo=owner/repo", "--pr=7", `--head=${asked.head}`, "--target-branch=release", "--author=gpt-6.2-sol", "--author=person", "--moved=F1=ABC-1:old", "--request-id=repair-one"]]);
	assert.equal((await call({authors: []})).isError, true);
	assert.equal((await call({repo: "repo"})).isError, true);
	assert.equal(ran.length, 1);
	context.mock.method(console, "error", () => undefined);
	answer = "";
	assert.equal((await call()).isError, true);
});

void test("repository_renamed and repository_forget send the names to the host without a pane and give its words back", async context => {
	const sent: unknown[] = [];
	const sidecar = await host(context, frame => {
		sent.push(frame.operation);
		return {type: ["repository", "rename", "result"].join("."), outcome: sent.length === 1 ? "done" : "refused", reason: "host words"};
	});
	const {call} = await machine(context, sidecar.port, {});
	assert.deepEqual(await call({name: "repository_renamed", arguments: {from: "owner/old", to: "owner/new"}}), {text: "host words", isError: false});
	assert.deepEqual(await call({name: "repository_forget", arguments: {name: "owner/old"}}), {text: "host words", isError: true});
	assert.deepEqual(sent, [{action: "renamed", from: "owner/old", to: "owner/new"}, {action: "forget", name: "owner/old"}]);
});

const SEND_TARGET = {name: "lane-one", machine: "alpha"};
const MESSAGE_RESULT = ["agent", "message", "result"].join(".");
const LIVE_FAULT = {kind: "live-fault", reason: "The live service is down"} as const;

void test("agent_send answers delivered, pending, refused and not confirmed with the message ID and tool follow-up", async context => {
	const sendPlane = (reply: Record<string, unknown>) => (frame: Record<string, unknown>) => ({
		type: MESSAGE_RESULT,
		requestId: frame.requestId,
		unsearched: [],
		...reply,
	});
	for (const [args, reply, expected, isError] of [
		[{agent: "lane-one", text: "hello"}, {outcome: "delivered", target: SEND_TARGET}, "delivered to lane-one on alpha", false],
		[{parent: true, question: true, text: "ready?"}, {outcome: "delivered"}, "delivered to your parent", false],
		[{agent: "lead", urgent: LIVE_FAULT, text: "hello"}, {outcome: "delivered", urgentPrompt: "typed"},
			"Saved in the inbox for lead. Urgent prompt typed.", false],
		[{parent: true, urgent: LIVE_FAULT, text: "hello"}, {outcome: "delivered", urgentPrompt: "pending"},
			"Saved in the inbox for your parent. Urgent prompt pending.", false],
		[{parent: true, urgent: LIVE_FAULT, text: "hello"}, {outcome: "delivered", urgentPrompt: "unconfirmed"},
			"Saved in the inbox for your parent. Urgent prompt unconfirmed.", false],
		[{parent: true, urgent: LIVE_FAULT, text: "hello"}, {outcome: "delivered", reason: "Inbox receipt unavailable. Retry with the same ID"},
			"Saved in the inbox for your parent. Urgent prompt state unknown: Inbox receipt unavailable. Retry with the same ID.", false],
		[{agent: "lane-one", text: "hello", id: "id-pending"}, {outcome: "pending", target: SEND_TARGET, unsearched: ["beta"]},
			"pending for lane-one on alpha; not searched: beta. The host has it and delivers it; don't send it again. To check where it stands, call agent_send with the same text, options and id.", false],
		[{agent: "lane-one", text: "hello"}, {outcome: "refused", reason: "lane-one was not found; not searched: beta", unsearched: ["beta"]},
			"refused, nothing typed to lane-one: lane-one was not found; not searched: beta", true],
		[{agent: "lane-one", text: "hello", id: "id-lost"}, {outcome: "not-confirmed", reason: "it may or may not have been typed", target: SEND_TARGET},
			"not confirmed for lane-one on alpha: it may or may not have been typed. Repeat only with the same text, options and id.", true],
		[{agent: "lane-one", text: "hello", id: "id-conflict"}, {outcome: "not-confirmed", reason: AGENT_MESSAGE_ID_CONFLICT},
			`not confirmed for lane-one: ${AGENT_MESSAGE_ID_CONFLICT}`, true],
	] as const) {
		const sidecar = await host(context, sendPlane(reply));
		const {call} = await machine(context, sidecar.port);
		const answered = await call({name: "agent_send", arguments: args});
		const sent = sidecar.connections.at(-1)?.frames.at(-1);
		const messageId = String(sent?.requestId);
		assert.ok(messageId.length > 0);
		assert.deepEqual(answered, {text: `${expected} (message ID ${messageId})`, isError});
		assert.equal(answered.text.includes("cairn agent send"), false);
		assert.deepEqual(sent?.urgent, "urgent" in args ? args.urgent : undefined);
		assert.partialDeepStrictEqual(sent, {
			type: "agent.message.request",
			question: "question" in args ? args.question : false,
			...("parent" in args ? {parent: true} : {agent: args.agent}),
			text: args.text,
			senderRef: {kind: "pane", value: PANE},
		});
	}
});

void test("agent_send refuses invalid target arguments and text over the byte limit before connecting, and treats pre-send failures with an id as not confirmed", async context => {
	const logged = context.mock.method(console, "error", () => undefined);
	const sidecar = await host(context, frame => ({type: MESSAGE_RESULT, requestId: frame.requestId, outcome: "delivered", unsearched: []}));
	const {call} = await machine(context, sidecar.port);
	for (const bad of [
		{agent: "lane-one", parent: true, text: "hello"},
		{text: "hello"},
		{parent: true, machine: "alpha", text: "hello"},
	]) {
		const answered = await call({name: "agent_send", arguments: bad});
		assert.equal(answered.isError, true);
		assert.match(answered.text, /^\[invalid\] .+\(message ID [^)]+\)$/u);
	}
	const secret = "secret-over-limit-";
	const tooLong = `${secret}${"a".repeat(AGENT_MESSAGE_MAX_BYTES)}`;
	const overLimit = await call({name: "agent_send", arguments: {agent: "lane-one", text: tooLong}});
	assert.equal(overLimit.isError, true);
	assert.match(overLimit.text, /^refused, nothing typed to lane-one: the text is over 80,000 bytes \(message ID [^)]+\)$/u);
	assert.equal(`${overLimit.text}${JSON.stringify(logged.mock.calls.map(({arguments: entry}) => entry))}`.includes(secret), false);
	const overLimitRepeat = await call({name: "agent_send", arguments: {agent: "lane-one", text: tooLong, id: "id-over"}});
	assert.equal(overLimitRepeat.isError, true);
	assert.match(overLimitRepeat.text, /^not confirmed for lane-one: the text is over 80,000 bytes\. Repeat only with the same text, options and id\. \(message ID id-over\)$/u);
	for (const urgent of [
		null, {kind: "other", reason: LIVE_FAULT.reason}, {reason: LIVE_FAULT.reason}, {kind: "live-fault"},
		...["", " ", "two\nlines", "has\tcontrol", "x".repeat(201)].map(reason => ({kind: "live-fault", reason})),
	]) {
		const answered = await call({name: "agent_send", arguments: {parent: true, text: "hello", urgent}});
		assert.equal(answered.isError, true, JSON.stringify(urgent));
	}
	assert.equal(sidecar.connections.length, 0);

	const offline = await host(context, () => ({}), {startingConnections: Number.POSITIVE_INFINITY});
	const offlineMachine = await machine(context, offline.port);
	const offlineRepeat = await offlineMachine.call({name: "agent_send", arguments: {agent: "lane-one", text: "hello", id: "id-off"}});
	assert.equal(offlineRepeat.isError, true);
	assert.match(offlineRepeat.text, /^not confirmed for lane-one: Could not reach the host\.\. Repeat only with the same text, options and id\. \(message ID id-off\)$|^not confirmed for lane-one: Could not reach the host\. Repeat only with the same text, options and id\. \(message ID id-off\)$/u);
	assert.equal(offlineRepeat.text.includes("so nothing changed"), false);
	const lost = await host(context, () => ({}), {closeOnRequest: 1011});
	const lostMachine = await machine(context, lost.port);
	const lostAnswer = await lostMachine.call({name: "agent_send", arguments: {agent: "lane-one", text: "hello"}});
	assert.equal(lostAnswer.isError, true);
	assert.match(lostAnswer.text, /^not confirmed for lane-one: .+\(message ID [^)]+\)$/u);
});

void test("agent_send handles host error replies with and without an id, blank values, and repeats with the same id", async context => {
	context.mock.method(console, "error", () => undefined);
	for (const [code, withoutId, withId] of [
		["unknown-message-type", /^refused, nothing typed to lane-one: update Cairn on the host \(message ID [^)]+\)$/u, "not confirmed for lane-one: update Cairn on the host. Repeat only with the same text, options and id. (message ID  id-err )"],
		["unauthorized", /^refused, nothing typed to lane-one: unauthorized: denied \(message ID [^)]+\)$/u, "not confirmed for lane-one: unauthorized: denied. Repeat only with the same text, options and id. (message ID  id-err )"],
		["internal", /^not confirmed for lane-one: internal: denied\. Repeat only with the same text, options and id\. \(message ID [^)]+\)$/u, "not confirmed for lane-one: internal: denied. Repeat only with the same text, options and id. (message ID  id-err )"],
	] as const) {
		const sidecar = await host(context, frame => ({type: "error", requestId: frame.requestId, code, message: "denied"}));
		const {call} = await machine(context, sidecar.port);
		const first = await call({name: "agent_send", arguments: {agent: "lane-one", text: "hello"}});
		assert.equal(first.isError, true, code);
		assert.match(first.text, withoutId, code);
		const repeated = await call({name: "agent_send", arguments: {agent: "lane-one", text: "hello", id: " id-err "}});
		assert.equal(repeated.isError, true, code);
		assert.equal(repeated.text, withId, code);
		assert.equal(sidecar.connections.at(-1)?.frames.at(-1)?.requestId, " id-err ");
	}
	const replies = [{outcome: "pending", target: SEND_TARGET}, {outcome: "delivered", target: SEND_TARGET}];
	const repeatHost = await host(context, frame => ({type: MESSAGE_RESULT, requestId: frame.requestId, unsearched: [], ...replies.shift()}));
	const {call} = await machine(context, repeatHost.port);
	for (const blank of [{agent: " ", text: "hello"}, {agent: "lane-one", machine: " ", text: "hello"}, {agent: "lane-one", id: " ", text: "hello"}]) {
		const refused = await call({name: "agent_send", arguments: blank});
		assert.equal(refused.isError, true);
		assert.match(refused.text, /^\[invalid\] /u);
	}
	assert.equal(repeatHost.connections.length, 0);
	const firstTry = await call({name: "agent_send", arguments: {agent: "lane-one", text: "hello", id: "id-repeat"}});
	const secondTry = await call({name: "agent_send", arguments: {agent: "lane-one", text: "hello", id: "id-repeat"}});
	assert.equal(firstTry.isError, false);
	assert.match(firstTry.text, /^pending for lane-one on alpha\. .* \(message ID id-repeat\)$/u);
	assert.deepEqual(secondTry, {text: "delivered to lane-one on alpha (message ID id-repeat)", isError: false});
	assert.deepEqual(repeatHost.connections.map(connection => connection.frames.at(-1)?.requestId), ["id-repeat", "id-repeat"]);
});

void test("agent_send behind a Mac host's shared process names the CLI command without the text and connects nowhere", async context => {
	const sidecar = await host(context, frame => ({type: MESSAGE_RESULT, requestId: frame.requestId, outcome: "delivered", unsearched: []}));
	const {call} = await machine(context, sidecar.port, {HERDR_PANE_ID: PANE, MCPMUX_ENGINE: "1"});
	const secret = "do-not-print-this-body";
	const named = await call({name: "agent_send", arguments: {agent: "-lane's name", machine: "-alpha node", question: true, id: "id's 1", text: secret}});
	assert.deepEqual(named, {
		text: "[pane-proof-needed] Put the message text in a file first, then run `cairn agent send '--file=PATH_TO_TEXT_FILE' '--machine=-alpha node' --question '--id=id'\\''s 1' -- '-lane'\\''s name'`. (message ID id's 1)",
		isError: true,
	});
	assert.equal(named.text.includes(secret), false);
	const toParent = await call({name: "agent_send", arguments: {parent: true, text: secret}});
	assert.deepEqual(toParent, {
		text: "[pane-proof-needed] Put the message text in a file first, then run `cairn agent send --parent '--file=PATH_TO_TEXT_FILE'`.",
		isError: true,
	});
	assert.equal(toParent.text.includes("message ID"), false);
	assert.equal(toParent.text.includes(secret), false);
	const urgent = await call({name: "agent_send", arguments: {parent: true, text: secret,
		urgent: {kind: "live-fault", reason: "-service's $endpoint is down"}}});
	assert.equal(urgent.isError, true);
	assert.ok(urgent.text.endsWith(" `cairn agent send --parent '--file=PATH_TO_TEXT_FILE' '--urgent=live-fault' '--reason=-service'\\''s $endpoint is down'`."));
	assert.equal(sidecar.connections.length, 0);
});

const STOP = {name: "director_agent_stop", arguments: {agent: "lane-one"}};
const STOP_REQUEST = ["agent", "kill"].join(".");
const STOP_FEED = {type: "agent.feed.status", nodeId: "member", status: "feed-available", rosterComplete: true};
const stopSnapshot = (frame: Record<string, unknown>, target = LANE) =>
	frame.type === "agent.feed.subscribe" ? [STOP_FEED, target]
	: frame.type === "lease.release" ? {type: "error", code: "no-lease", message: "no fence lease"} : undefined;
const stopTarget = (frame: Record<string, unknown>) => ({nodeId: frame.nodeId, agentId: frame.agentId, occurrenceId: frame.occurrenceId,
	sessionId: frame.sessionId, paneId: frame.paneId});
const stopAck = (frame: Record<string, unknown>) => ({...stopTarget(frame), type: "agent.kill.ack", daemonResult: "accepted", reportDueMs: 1_000});
const stopReport = (frame: Record<string, unknown>) => ({...stopTarget(frame), type: "agent.kill.report", revision: 1,
	departure: "pane-closed-seen", verdict: "none-running", fullyRemoved: true, agentProcess: "gone", agentIdentified: true, coverage: "complete",
	unobservedCount: 0, survivors: [], zombies: []});

void test("director_agent_stop closes orchestrators and sessionless lanes over a single connection with room for the roster", async context => {
	for (const role of ["orchestrator", "lane"]) {
		const target = role === "lane" ? {...LANE, role, sessionId: null, state: "starting"} : {...LANE, role};
		const sidecar = await host(context, frame => {
			if (frame.type === "agent.feed.subscribe") return [STOP_FEED, target, {...LANE, name: "a".repeat(3 * 1024 * 1024), occurrenceId: "another"}];
			if (frame.type !== "agent.kill") return stopSnapshot(frame);
			return [{...stopTarget(frame), sessionId: target.sessionId, type: "agent.gone", reason: "pane-closed"}, stopAck(frame), stopReport(frame)];
		});
		const checked: string[] = [];
		const {call} = await machine(context, sidecar.port, {HERDR_PANE_ID: PANE}, pane => { checked.push(pane); return Promise.resolve(undefined); });
		assert.deepEqual(await call({...STOP, arguments: {...STOP.arguments, withLanesLeft: role === "orchestrator"}}),
			{text: "lane-one on member: pane closed (pane-closed-seen); nothing left running; gone from the roster", isError: false});
		assert.deepEqual(checked, [PANE]);
		assert.equal(sidecar.connections.length, 1);
		const frames = sidecar.connections[0].frames;
		assert.deepEqual(frames.map(frame => frame.type), ["hello", "agent.feed.subscribe", "lease.release", "agent.kill"]);
		const kill = frames.at(-1)!;
		assert.match(String(kill.requestId), /^director-agent-stop-/u);
		assert.deepEqual(kill, {type: "agent.kill", requestId: kill.requestId, nodeId: "member", sessionId: role === "lane" ? "occurrence/occurrence-one" : "session-one",
			agentId: "agent-one", occurrenceId: "occurrence-one", paneId: "w1:p2", epoch: 1, takeover: true, callerPaneId: PANE,
			...(role === "lane" ? {callerScope: "crew"} : {withLanesLeft: true})});
	}
});

void test("director_agent_stop sends crew scope and withLanesLeft for a name-only crew leader", async context => {
	const target = {...LANE, name: "old-orch"};
	const reason = `run cairn director role set ${target.name} first`;
	const sidecar = await host(context, frame => frame.type === STOP_REQUEST
		? {type: "error", code: "unauthorized", message: reason} : stopSnapshot(frame, target));
	const {call} = await machine(context, sidecar.port);
	const result = await call({...STOP, arguments: {agent: target.name, withLanesLeft: true}});
	assert.deepEqual(result, {text: `refused (unauthorized): ${reason}`, isError: true});
	assert.equal(sidecar.connections.length, 1);
	assert.partialDeepStrictEqual(sidecar.connections[0].frames.at(-1), {type: STOP_REQUEST, callerScope: "crew", withLanesLeft: true});
});

void test("director_agent_stop preserves host refusals and process evidence, and lost replies are uncertain", async context => {
	for (const scenario of ["unauthorized", "feed-unavailable", "survivors", "unknown", "socket", "timeout"]) {
		const timer = new AbortController();
		const sidecar = await host(context, (frame, socket) => {
			if (frame.type !== "agent.kill") return stopSnapshot(frame);
			if (scenario === "socket") { socket.close(1011); return undefined; }
			if (scenario === "timeout") { timer.abort(new DOMException("stop deadline", "TimeoutError")); return undefined; }
			if (scenario === "unknown") return {...stopAck(frame), daemonResult: "unknown"};
			if (scenario === "survivors") return [stopAck(frame), {...stopReport(frame), verdict: "survivors", fullyRemoved: false,
				survivors: [{pid: 123, basename: "node", label: "started-by-agent"}], zombies: [{pid: 456, basename: "claude", label: "agent"}]}];
			return {type: "error", code: scenario, message: "host reason"};
		});
		const {call} = await machine(context, sidecar.port, undefined, undefined, undefined, milliseconds => {
			assert.equal(milliseconds, 60_000);
			return timer.signal;
		});
		const reply = await call(STOP);
		assert.equal(reply.isError, true, scenario);
		if (scenario === "unauthorized" || scenario === "feed-unavailable") assert.equal(reply.text, `refused (${scenario}): host reason`);
		else if (scenario === "survivors") assert.match(reply.text, /pid 123[^\n]*\n\s*zombie pid 456/u);
		else assert.match(reply.text, /Close not confirmed\. Check whether the agent is still listed before trying again\./u);
	}
});

void test("director_agent_stop validates input and refuses shared servers or missing pane IDs before connecting", async context => {
	const sidecar = await host(context, frame => stopSnapshot(frame));
	const {call} = await machine(context, sidecar.port, {MCPMUX_ENGINE: "1"});
	assert.deepEqual(await call({...STOP, arguments: {...STOP.arguments, machine: "member", withLanesLeft: true}}),
		{text: "[pane-proof-needed] Run `cairn lane stop lane-one --machine member --with-lanes-left` instead.", isError: true});
	for (const fields of [{machine: "member;other"}, {node: "member"}]) {
		const invalid = await call({...STOP, arguments: {...STOP.arguments, ...fields}});
		assert.equal(invalid.isError, true);
		assert.match(invalid.text, /Input validation error/u);
		assert.doesNotMatch(invalid.text, /\[pane-proof-needed\]/u);
	}
	const missing = await machine(context, sidecar.port, {});
	assert.match((await missing.call(STOP)).text, /no Herdr pane ID/u);
	assert.equal(sidecar.connections.length, 0);
});

void test("director_agent_stop confirms a joined kill from roster departure without claiming process removal", async context => {
	const sidecar = await host(context, frame => frame.type === STOP_REQUEST
		? [{...stopTarget(frame), type: "agent.gone", reason: "pane-closed"}, {...stopAck(frame), reportDueMs: undefined}]
		: stopSnapshot(frame));
	const {call} = await machine(context, sidecar.port);
	assert.deepEqual(await call(STOP), {text: "lane-one on member: close accepted, no process report; gone from the roster", isError: false});
});

void test("director_agent_stop sends no kill if the pane check refuses or the budget ends during it", async context => {
	for (const cancel of [false, true]) {
		const timer = new AbortController();
		let markClosed: () => void = () => undefined;
		const closed = new Promise<void>(resolve => { markClosed = resolve; });
		const sidecar = await host(context, (frame, socket) => {
			if (frame.type === "agent.feed.subscribe") socket.once("close", markClosed);
			return stopSnapshot(frame);
		});
		const {call} = await machine(context, sidecar.port, undefined, () => {
			if (cancel) { timer.abort(); return Promise.resolve(undefined); }
			return Promise.resolve({refusal: "not-in-pane"});
		}, undefined, () => timer.signal);
		const reply = await call(STOP);
		await closed;
		assert.equal(reply.isError, true);
		assert.match(reply.text, cancel ? /canceled before sending/u : /not-in-pane/u);
		assert.equal(sidecar.connections.length, 1);
		assert.equal(sidecar.connections[0].frames.some(frame => frame.type === "agent.kill"), false);
	}
});

void test("canceling director_agent_stop after sending closes the connection with no second kill", async context => {
	const caller = new AbortController();
	let markClosed: () => void = () => undefined;
	const closed = new Promise<void>(resolve => { markClosed = resolve; });
	const sidecar = await host(context, (frame, socket) => {
		if (frame.type !== "agent.kill") return stopSnapshot(frame);
		socket.once("close", markClosed);
		caller.abort(new Error("caller canceled"));
		return undefined;
	});
	const {call} = await machine(context, sidecar.port);
	await assert.rejects(call(STOP, caller.signal), /caller canceled/u);
	await closed;
	assert.equal(sidecar.connections.length, 1);
	assert.equal(sidecar.connections[0].frames.filter(frame => frame.type === "agent.kill").length, 1);
});

void test("fleet agents tool returns the host's answer", async context => {
	const result = {kind: "fleet", agents: [], disconnected: ["node-a"], unknownMachines: [], unplaced: 1};
	const sidecar = await host(context, frame => frame.type === "fleet-agents-request"
		? {type: "fleet-agents-result", requestId: frame.requestId, result} : undefined);
	const {call} = await machine(context, sidecar.port);
	const answer = await call({name: "fleet_agents_read", arguments: {}});
	assert.equal(answer.isError, false, answer.text);
	assert.deepEqual(JSON.parse(answer.text), result);
	assert.equal(sidecar.connections[0].frames.filter(frame => frame.type === "fleet-agents-request").length, 1);
});

void test("agent inbox tools use the caller pane over /lane and return page and per-ID results", async context => {
	const page = {kind: "entries", hasMore: true, nextCursor: "next-page", entries: [{
		kind: "notice", source: "host", id: "entry-1", seq: 1, box: "orchestrators", priority: "normal", text: "Review ready",
		recipientRef: {kind: "session", node: "member", value: "reader"},
		subjectLaneRef: {kind: "session", node: "member", value: "lane"},
		noticeKind: "review", completionIdentity: {generation: 1, sequence: 1},
		postedAt: "2026-12-24T10:00:00.000Z", readAt: null, ackedAt: null, wakeProblem: null,
	}]};
	const acked = {kind: "acked", results: [
		{id: "entry-1", status: "acked"}, {id: "entry-2", status: "already-acked"}, {id: "entry-3", status: "not-found"},
	]};
	const sidecar = await host(context, frame => frame.type !== agentInboxRequestSchema.shape.type.value ? undefined : ({
		type: "agent.inbox.result", requestId: frame.requestId,
		result: (frame.operation as {action: string}).action === "read" ? page : acked,
	}));
	const checked: string[] = [];
	const {call} = await machine(context, sidecar.port, {HERDR_PANE_ID: PANE}, paneId => {
		checked.push(paneId);
		return Promise.resolve(undefined);
	});
	const read = {box: "orchestrators", cursor: "first-page"};
	const ack = {ids: ["entry-1", "entry-2", "entry-3"]};
	for (const [action, args, expected] of [["read", read, page], ["ack", ack, acked]] as const) {
		const answer = await call({name: `agent_inbox_${action}`, arguments: args});
		assert.equal(answer.isError, false, answer.text);
		assert.deepEqual(JSON.parse(answer.text), expected);
	}
	assert.deepEqual(checked, [PANE, PANE]);
	assert.deepEqual(sidecar.connections.map(connection => connection.path), ["/lane", "/lane"]);
	assert.deepEqual(sidecar.connections.flatMap(connection => connection.frames)
		.filter(frame => frame.type === "agent.inbox.request").map(({paneId, operation}) => ({paneId, operation})), [
		{paneId: PANE, operation: {action: "read", ...read}},
		{paneId: PANE, operation: {action: "ack", ...ack}},
	]);
});

void test("agent inbox tools reject recipient, invalid box, cursor and ID arrays before connecting", async context => {
	const sidecar = await host(context, () => undefined);
	const {call} = await machine(context, sidecar.port);
	for (const [action, args] of [
		["read", {recipient: "other"}], ["ack", {ids: ["entry-1"], recipient: "other"}],
		["read", {box: "director"}], ["read", {cursor: ""}],
		["ack", {}], ["ack", {ids: []}], ["ack", {ids: [""]}], ["ack", {ids: Array(129).fill("entry-1")}],
	] as const) {
		const answer = await call({name: `agent_inbox_${action}`, arguments: args});
		assert.equal(answer.isError, true);
		assert.match(answer.text, /invalid arguments/iu);
	}
	assert.deepEqual(sidecar.connections, []);
});

void test("shared MCP refuses both agent inbox tools with the CLI fallback before connecting", async context => {
	const sidecar = await host(context, () => undefined);
	const {call} = await machine(context, sidecar.port, {HERDR_PANE_ID: PANE, MCPMUX_ENGINE: "1"});
	const read = await call({name: "agent_inbox_read", arguments: {box: "orchestrators", cursor: "page $HOME"}});
	assert.deepEqual(read, {isError: true,
		text: "[pane-proof-needed] Run cairn agent inbox read --box=orchestrators '--cursor=page $HOME' from your pane."});
	const ack = await call({name: "agent_inbox_ack", arguments: {ids: ["--json", "entry with 'quotes'"]}});
	const quotedId = process.platform === "win32" ? "'entry with ''quotes'''" : "'entry with '\\''quotes'\\'''";
	assert.deepEqual(ack, {isError: true, text: `[pane-proof-needed] Run cairn agent inbox ack -- --json ${quotedId} from your pane.`});
	assert.deepEqual(sidecar.connections, []);
});

void test("agents_not_back_read returns the saved model selection and the late model reason", async context => {
	const saved = {id: "switch-1", permissionMode: "default", state: "closed", reason: "other-model",
		launch: {to: {model: "gemini-new", effort: null}, from: {model: "gemini-old", effort: null}, next: "from"}};
	const listed = {...LISTED, entries: [{...LISTED.entries[0], kind: "gemini", switch: saved}]};
	const sidecar = await host(context, () => restarts(listed));
	const {call} = await machine(context, sidecar.port, {});
	assert.deepEqual(await call(notBack()), {text: JSON.stringify([listed]), isError: false});
});

void test("previous_conversation_read uses the caller pane over /lane, rejects extra fields and refuses on shared MCP", async context => {
	const page = {kind: "page", items: [], cursor: "c-end", reachedEnd: true};
	const sidecar = await host(context, frame => frame.type !== agentPreviousConversationRequestSchema.shape.type.value ? undefined : ({type: agentPreviousConversationResultSchema.shape.type.value, requestId: frame.requestId, result: frame.cursor === "bad" ? {kind: "error", code: "no-predecessor", detail: "You did not take over from another agent."} : page}));
	const {call} = await machine(context, sidecar.port, {HERDR_PANE_ID: PANE}, () => Promise.resolve(undefined));
	const ok = await call({name: "previous_conversation_read", arguments: {cursor: "p1"}});
	assert.deepEqual([ok.isError, JSON.parse(ok.text)], [false, page]);
	assert.deepEqual(await call({name: "previous_conversation_read", arguments: {cursor: "bad"}}), {isError: true, text: "[no-predecessor] You did not take over from another agent."});
	assert.equal((await call({name: "previous_conversation_read", arguments: {sessionId: "other"}})).isError, true);
	const shared = await machine(context, sidecar.port, {HERDR_PANE_ID: PANE, MCPMUX_ENGINE: "1"});
	assert.deepEqual(await shared.call({name: "previous_conversation_read", arguments: {cursor: "page $HOME"}}), {isError: true, text: "[pane-proof-needed] Run cairn agent previous-conversation '--cursor=page $HOME' from your pane."});
});
