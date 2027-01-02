import assert from "node:assert/strict";
import {rm, writeFile} from "node:fs/promises";
import {join} from "node:path";
import {test, type TestContext} from "node:test";
import {readFleetRoster} from "@cairn/contract/fleet";
import {buildMemberInstallConfig} from "@cairn/contract/install-config";
import {Client} from "@modelcontextprotocol/sdk/client/index.js";
import {InMemoryTransport} from "@modelcontextprotocol/sdk/inMemory.js";
import {McpServer} from "@modelcontextprotocol/sdk/server/mcp.js";
import {lookupPaneRoleFromRoster, resolveCallerIdentity, runWithCallerContext, type CallerContext} from "../src/caller-context.ts";
import {registerDirectorTools} from "../src/director-tools.ts";
import {exchangeCorpusReadOnce} from "../src/forward/relay-client.ts";
import {resolveReadRoute} from "../src/read-root.ts";
import {createToolRegistrar} from "../src/tool-registrar.ts";
import {cairnConfig, configHome, fakeRelay, fakeSidecar, LOOPBACK_HOST, SIDECAR_AUTH_TOKEN} from "./support.mts";

async function memberConfig(context: TestContext, port: number, nodeId: string) {
	const home = await configHome();
	const config = buildMemberInstallConfig({nodeId, uplinkUrl: `ws://${LOOPBACK_HOST}:${String(port)}/connector`, repositoryRoot: home.XDG_CONFIG_HOME, environment: {HOME: home.XDG_CONFIG_HOME}, nodeProgram: process.execPath, connectorLabel: "fixture"});
	config.connector!.uplink.credentialPath = join(home.XDG_CONFIG_HOME, "credential.json");
	await writeFile(config.connector!.uplink.credentialPath, JSON.stringify({nodeId, secret: SIDECAR_AUTH_TOKEN}), {mode: 0o600});
	const configured = await configHome(config);
	context.after(() => Promise.all([rm(home.XDG_CONFIG_HOME, {recursive: true, force: true}), rm(configured.XDG_CONFIG_HOME, {recursive: true, force: true})]));
	return {HOME: home.XDG_CONFIG_HOME, XDG_CONFIG_HOME: configured.XDG_CONFIG_HOME};
}

void test("CAI-8395: resolves authoritative role from roster when env vars are stripped and refuses CLAUDE_JOB_DIR", async () => {
	const roster = readFleetRoster([
		{type: "agent.feed.status", nodeId: "m1", status: "feed-available", rosterComplete: true},
		{type: "agent.state", nodeId: "m1", agentId: "a1", occurrenceId: "o1", name: "build-lane", sessionId: "s1", paneId: "w1:p1", parentAgentId: null, questionId: null, state: "running", agentKind: "codex", role: "lane"},
		{type: "agent.state", nodeId: "m1", agentId: "a2", occurrenceId: "o2", name: "cairn-director", sessionId: "s2", paneId: "w1:p2", parentAgentId: null, questionId: null, state: "waiting", agentKind: "muse", role: "director"},
	], "m1");
	const checked: [string, number | undefined][] = [], checkPane = (paneId: string, opts?: {targetPid?: number}) => { checked.push([paneId, opts?.targetPid]); return Promise.resolve(undefined); }, lookupPaneRole = (paneId: string) => Promise.resolve(lookupPaneRoleFromRoster(roster, "m1", paneId));
	assert.deepEqual(await resolveCallerIdentity({paneId: "w1:p1", targetPid: 4100, environment: {}}, {checkPane, lookupPaneRole}), {ok: true, paneId: "w1:p1", role: "lane"});
	assert.deepEqual(await resolveCallerIdentity({targetPid: 4200, environment: {}}, {checkPane, lookupPaneRole, lookupPidPane: pid => Promise.resolve(pid === 4200 ? {paneId: "w1:p2"} : undefined)}), {ok: true, paneId: "w1:p2", role: "director"});
	assert.deepEqual(checked, [["w1:p1", 4100], ["w1:p2", 4200]]);
	assert.deepEqual(await resolveCallerIdentity({paneId: "w1:p2", targetPid: 4200, environment: {CLAUDE_JOB_DIR: "/tmp/job"}}, {checkPane, lookupPaneRole}), {ok: false, refusal: "background-session", role: undefined});
});

void test("CAI-8395: concurrent callers isolate role tool lists, caller identity, config cache, and per-request cancellation", async context => {
	const seen: [string, number | undefined][] = [], signals: AbortSignal[] = [], queuedCallers: CallerContext[] = [];
	let markSlowArrived!: () => void;
	const slowArrived = new Promise<void>(resolve => { markSlowArrived = resolve; });
	const sidecar = await fakeSidecar(frame => frame.type !== "tracked-work.director.request" ? undefined : frame.paneId === "w1:p1" ? (markSlowArrived(), undefined) : {type: "tracked-work.director.result", result: {kind: "directed-crews", crews: ["fast-crew"]}});
	context.after(() => sidecar.close());
	const [envOne, envTwo] = await Promise.all([memberConfig(context, sidecar.port, "member-a"), memberConfig(context, sidecar.port, "member-b")]);
	const server = new McpServer({name: "shared-test", version: "1"}), client = new Client({name: "shared-client", version: "1"}), [near, far] = InMemoryTransport.createLinkedPair();
	registerDirectorTools(createToolRegistrar(server, {}, {resolveCaller: () => queuedCallers.shift()!}), {environment: {}, checkPane: (paneId, opts) => { seen.push([paneId, opts?.targetPid]); if (opts?.signal) signals.push(opts.signal); return Promise.resolve(undefined); }});
	await server.connect(far); await client.connect(near); context.after(() => client.close());
	queuedCallers.push({paneId: "w1:p1", role: "lane", targetPid: 5001, environment: envOne, clientName: "codex"}, {paneId: "w1:p2", role: "director", targetPid: 5002, environment: envTwo, clientName: "claude"});
	assert.deepEqual([await client.listTools(), await client.listTools()].map(list => list.tools.some(tool => tool.name === "director_agent_stop")), [false, true]);
	const cancelA = new AbortController();
	queuedCallers.push({paneId: "w1:p1", role: "director", targetPid: 5001, environment: envOne, clientName: "codex"}, {paneId: "w1:p2", role: "director", targetPid: 5002, environment: envTwo, clientName: "claude"});
	const reqA = client.callTool({name: "directed_crews_read", arguments: {}}, undefined, {signal: cancelA.signal}).catch((error: unknown) => ({cancelled: String(error)}));
	await slowArrived;
	const resB = await client.callTool({name: "directed_crews_read", arguments: {}});
	cancelA.abort(); const resA = await reqA;
	assert.deepEqual(resB.content, [{type: "text", text: JSON.stringify(["fast-crew"])}]);
	assert.ok("cancelled" in resA && signals[0]?.aborted === true && signals[1]?.aborted === false);
	assert.deepEqual(seen, [["w1:p1", 5001], ["w1:p2", 5002]]);
	const relay = await fakeRelay(() => new Promise(() => undefined)); context.after(() => relay.close());
	const cfgs = await Promise.all(["a", "b"].map(suffix => configHome(cairnConfig({nodeId: `node-${suffix}`, canonicalNodeId: `canon-${suffix}`, sidecarPort: 8420, connectorStateRoot: relay.stateRoot}))));
	context.after(() => Promise.all(cfgs.map(cfg => rm(cfg.XDG_CONFIG_HOME, {recursive: true, force: true}))));
	const routes = await Promise.all(cfgs.map(cfg => runWithCallerContext({environment: {HOME: cfg.XDG_CONFIG_HOME, XDG_CONFIG_HOME: cfg.XDG_CONFIG_HOME}}, () => resolveReadRoute())));
	assert.deepEqual(routes.map(route => route.route === "forward" ? route.target.canonicalNodeId : undefined), ["canon-a", "canon-b"]);
	const relayCancel = new AbortController(); relayCancel.abort();
	assert.equal(routes[0]?.route, "forward");
	assert.deepEqual(await exchangeCorpusReadOnce(routes[0].target, {relay: 1, type: `${"connector"}.${"corpus"}.read`, requestId: "req-1", canonicalNodeId: "canon-a", tool: "aidb_topics", arguments: {}}, undefined, undefined, relayCancel.signal), {ok: false, sent: false, code: "request-cancelled", message: "The request was cancelled"});
});
