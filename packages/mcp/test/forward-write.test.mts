import assert from "node:assert/strict";
import {mkdtempSync, readdirSync} from "node:fs";
import {rm} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {Socket} from "node:net";
import {after, test} from "node:test";

import {MAX_CORPUS_READ_REPLY_BYTES, type CorpusReadLocalRequest, type CorpusRelayLocalReply, type CorpusRelayLocalRequest} from "@cairn/contract/fleet";
import {registerCorpusTools} from "@cairn/corpus-core";
import {Client} from "@modelcontextprotocol/sdk/client/index.js";
import {InMemoryTransport} from "@modelcontextprotocol/sdk/inMemory.js";
import {McpServer} from "@modelcontextprotocol/sdk/server/mcp.js";

import {createForwardWrite} from "../src/forward/forward-write.ts";
import {SUGGEST_TOPICS_INTERNAL_READ} from "@cairn/contract";
import {createForwardRead} from "../src/forward/forward-read.ts";
import {exchangeCorpusReadOnce, exchangeCorpusReadRelay, exchangeCorpusRelay, type RelayTimer} from "../src/forward/relay-client.ts";
import {resolveWriteRoute} from "../src/forward/route.ts";
import {cairnConfig, configHome, fakeRelay} from "./support.mts";

const WRITTEN_FACTS = {
	stagedRelativePath: "_inbox/_global/personal/cairn/2026-09-23-forwarded-notes.md",
	promotesTo: "_global/personal/cairn/2026-09-23-forwarded-notes.md",
	bytesWritten: 42,
	contentSha256: "c".repeat(64),
};
const KNOWLEDGE_RECEIPT = {topicId: "11111111-1111-4111-8111-111111111111", sourceId: "22222222-2222-4222-8222-222222222222",
	calibration: "exited", alreadyRecorded: false} as const;

const NAME_RECEIPT = {topicId: KNOWLEDGE_RECEIPT.topicId, alreadyRecorded: false};

// The host's reply when the canonical machine has no open control leg, copied from its handler.
const CANONICAL_UNREACHABLE_MESSAGE =
	"The canonical corpus machine unreachable-canonical could not be sent this write (no open control connection), so nothing was written. Retry once its connector is connected; if it stays unreachable, the fleet screen shows why.";

function errorReply(request: CorpusRelayLocalRequest, code: string, message: string, extra: Record<string, unknown> = {}): CorpusRelayLocalReply {
	return {relay: 1, operationId: request.operationId, sent: true, result: {outcome: "error", code, message, ...extra} as never};
}

const relay = await fakeRelay((request) => {
	const nodeId = request.canonicalNodeId;
	if (nodeId === "unreachable-canonical") return errorReply(request, "canonical-unreachable", CANONICAL_UNREACHABLE_MESSAGE);
	if (nodeId === "refuse-me") return errorReply(request, "corpus-write-refused", "the canonical host refused", {corpusWriteRefusal: "not-canonical-host"});
	if (nodeId === "not-canonical") return errorReply(request, "not-canonical-machine", "not-canonical is not the canonical corpus node");
	if (nodeId === "silent") return undefined;
	if (nodeId === "stopping") return "close";
	const kind = request.payload.kind;
	if (kind === "knowledge-record" && !("event" in request.payload.statement)) return {relay: 1, operationId: request.operationId,
		sent: true, result: {outcome: "knowledge-topic-named", receipt: NAME_RECEIPT}};
	if (kind === "knowledge-record") return {relay: 1, operationId: request.operationId, sent: true,
		result: {outcome: "knowledge-recorded", receipt: KNOWLEDGE_RECEIPT}};
	return {
		relay: 1,
		operationId: request.operationId,
		sent: true,
		result: {
			outcome: "written",
			written: {
				kind,
				...WRITTEN_FACTS,
				writeResult: kind === "write" ? {topicWarning: "unknown topic: nope"} : null,
				updateResult: kind === "update" ? {baseSha256: "b".repeat(64), inPlace: false} : null,
				handoffResult: kind === "handoff-create" ? {indexPath: "_global/personal/cairn/handoffs/INDEX.md", supersedes: null} : null,
			},
		},
	};
});
after(() => relay.close());

async function forwarderFor(options: {nodeId: string; canonicalNodeId?: string; extra?: Record<string, unknown>; stateRoot?: string | null}) {
	const stateRoot = options.stateRoot === null ? undefined : (options.stateRoot ?? relay.stateRoot);
	const home = await configHome({...cairnConfig({...options, sidecarPort: 8420, ...(stateRoot === undefined ? {} : {connectorStateRoot: stateRoot})}), ...options.extra});
	const logged: string[] = [];
	const forward = createForwardWrite({
		resolveRoute: () => resolveWriteRoute({XDG_CONFIG_HOME: home.XDG_CONFIG_HOME}),
		exchange: (target, request) => exchangeCorpusRelay(target, request),
		log: (line) => logged.push(line),
	}, () => ({kind: "current"}));
	const forwardWrite: typeof forward = (tool, args) => forward(tool, {operation_id: "caller:operation-001", ...args});
	return {forwardWrite, home, logged};
}

function lastRequest(): CorpusRelayLocalRequest {
	const request = relay.requests.at(-1);
	assert.ok(request, "no request reached the relay");
	return request;
}

function relayed(payload: Record<string, unknown>): CorpusRelayLocalRequest {
	return {relay: 1, operationId: "caller:operation-001", canonicalNodeId: "mac", payload, ...(payload.kind === "write" || payload.kind === "update" || payload.kind === "topic-proposal" ? {directWriteReceipts: true} : {})} as CorpusRelayLocalRequest;
}

void test("knowledge_record returns a typed receipt and keeps the operation ID outside the statement", async () => {
	const {forwardWrite, home} = await forwarderFor({nodeId: "member", canonicalNodeId: "mac"});
	const statement = {subject: {kind: "topic", topic: {name: "Consensus"}}, event: "attested", level: "follows",
		evidence: "I can follow it.", context: {kind: "conversation-session", reference: "codex:session-id"}};
	try {
		const outcome = await forwardWrite("knowledge_record", statement);
		assert.deepEqual(lastRequest(), relayed({kind: "knowledge-record", statement}));
		assert.deepEqual(outcome, {outcome: "knowledge-recorded", receipt: KNOWLEDGE_RECEIPT,
			reply: {...KNOWLEDGE_RECEIPT, operationId: "caller:operation-001"}});
	} finally {
		await rm(home.XDG_CONFIG_HOME, {recursive: true, force: true});
	}
});

void test("knowledge_name_topic relays the naming and returns the host's identity receipt", async () => {
	const statement = {name: "Raft", operator_confirmed: true, new_topic_confirmed: true};
	const {forwardWrite, home} = await forwarderFor({nodeId: "member", canonicalNodeId: "mac"});
	try {
		const outcome = await forwardWrite("knowledge_name_topic", statement);
		assert.deepEqual(lastRequest(), relayed({kind: "knowledge-record", statement}));
		assert.deepEqual(outcome, {outcome: "knowledge-topic-named", receipt: NAME_RECEIPT,
			reply: {...NAME_RECEIPT, operationId: "caller:operation-001"}});
	} finally {
		await rm(home.XDG_CONFIG_HOME, {recursive: true, force: true});
	}
});

void test("an unconfirmed naming says to re-submit the name", async () => {
	const {forwardWrite, home} = await forwarderFor({nodeId: "member", canonicalNodeId: "stopping"});
	try {
		const outcome = await forwardWrite("knowledge_name_topic", {name: "Raft", operator_confirmed: true, new_topic_confirmed: true});
		assert.ok(outcome.outcome === "failed" && outcome.code === "delivery-unconfirmed");
		assert.match(outcome.message, /\. Re-submit the same name with a new operation_id\.$/u);
	} finally {
		await rm(home.XDG_CONFIG_HOME, {recursive: true, force: true});
	}
});

void test("aidb_write off the canonical machine sends one request to this machine's connector relay", async () => {
	const {forwardWrite} = await forwarderFor({nodeId: "gpu-box", canonicalNodeId: "mac"});
	const outcome = await forwardWrite("aidb_write", {
		relative_path: "_global/personal/cairn/2026-09-23-forwarded-notes.md",
		content: "# Forwarded\n",
		source: "mcp:unknown",
		allow_secrets: undefined,
		topics: ["cairn"],
		create: undefined,
		status: "Idea",
	});
	assert.deepEqual(lastRequest(), relayed({
		kind: "write",
		relativePath: "_global/personal/cairn/2026-09-23-forwarded-notes.md",
		content: "# Forwarded\n",
		topics: ["cairn"],
		status: "Idea",
	}));
	assert.ok(outcome.outcome === "written");
	assert.deepEqual(outcome.written, {...WRITTEN_FACTS, topicWarning: "unknown topic: nope"});
	assert.equal(outcome.reply.type, "corpus.written");
	assert.equal(outcome.reply.operationId, "caller:operation-001");
});

void test("aidb_update relays with its mode in kebab case", async () => {
	const {forwardWrite} = await forwarderFor({nodeId: "gpu-box", canonicalNodeId: "mac"});
	const outcome = await forwardWrite("aidb_update", {
		relative_path: "_global/personal/cairn/notes.md",
		mode: "replace_section",
		content: "new body",
		section: "Summary",
		source: "mcp:unknown",
		clear_status: true,
		expected_sha256: "a".repeat(64),
		allow_wipe: true,
	});
	assert.deepEqual(lastRequest(), relayed({
		kind: "update",
		relativePath: "_global/personal/cairn/notes.md",
		mode: "replace-section",
		content: "new body",
		section: "Summary",
		clearStatus: true,
		expectedSha256: "a".repeat(64),
		allowWipe: true,
	}));
	assert.ok(outcome.outcome === "written");
	assert.equal(outcome.written.baseSha256, "b".repeat(64));
	assert.equal(outcome.written.inPlace, false);
});

void test("create_handoff relays as handoff-create", async () => {
	const {forwardWrite} = await forwarderFor({nodeId: "gpu-box", canonicalNodeId: "mac"});
	const outcome = await forwardWrite("create_handoff", {
		relative_path: "_global/personal/cairn/handoffs/2026-09-23-lane-handoff.md",
		content: "# Handoff\n",
		scope: "repo",
		summary: "one line",
		status: "active",
		source: "mcp:unknown",
		allow_secrets: false,
	});
	assert.deepEqual(lastRequest(), relayed({
		kind: "handoff-create",
		relativePath: "_global/personal/cairn/handoffs/2026-09-23-lane-handoff.md",
		content: "# Handoff\n",
		scope: "repo",
		summary: "one line",
		status: "active",
	}));
	assert.ok(outcome.outcome === "written");
	assert.equal(outcome.written.indexPath, "_global/personal/cairn/handoffs/INDEX.md");
	assert.equal(outcome.written.supersedes, null);
});

void test("aidb_propose_topic relays as topic-proposal, and an empty description is treated as none", async () => {
	const {forwardWrite} = await forwarderFor({nodeId: "gpu-box", canonicalNodeId: "mac"});
	const outcome = await forwardWrite("aidb_propose_topic", {
		slug: "forwarded-topic",
		title: "Forwarded topic",
		description: "",
		seed_docs: ["_global/personal/cairn/notes.md"],
		source: "mcp:unknown",
	});
	assert.deepEqual(lastRequest(), relayed({
		kind: "topic-proposal",
		slug: "forwarded-topic",
		title: "Forwarded topic",
		seedDocs: ["_global/personal/cairn/notes.md"],
	}));
	assert.equal(outcome.outcome, "written");
});

void test("allow_secrets is refused off the canonical machine, and nothing reaches the relay", async () => {
	const before = relay.requests.length;
	const {forwardWrite} = await forwarderFor({nodeId: "gpu-box", canonicalNodeId: "mac"});
	const outcome = await forwardWrite("aidb_write", {relative_path: "x.md", content: "x", allow_secrets: true});
	assert.ok(outcome.outcome === "failed");
	assert.equal(outcome.code, "validation-failed");
	assert.match(outcome.message, /Nothing was sent\.$/u);
	assert.equal(relay.requests.length, before);
});

void test("a connector that is not running answers connector-relay-down, nothing sent", async () => {
	const {forwardWrite} = await forwarderFor({nodeId: "gpu-box", canonicalNodeId: "mac", stateRoot: mkdtempSync(join(tmpdir(), "mcp-norelay-"))});
	const outcome = await forwardWrite("aidb_write", {relative_path: "x.md", content: "x"});
	assert.ok(outcome.outcome === "failed");
	assert.equal(outcome.code, "connector-relay-down");
	assert.equal(outcome.message, "The connector on gpu-box is not running. Nothing was sent.");
	assert.equal(outcome.reply?.operationId, "caller:operation-001");
});

void test("a connector that stops after taking the request is unconfirmed, and the reply says to retry the same ID", async () => {
	const {forwardWrite} = await forwarderFor({nodeId: "gpu-box", canonicalNodeId: "stopping"});
	const outcome = await forwardWrite("aidb_write", {relative_path: "x.md", content: "x"});
	assert.ok(outcome.outcome === "failed");
	assert.equal(outcome.code, "delivery-unconfirmed");
	assert.match(outcome.message, /Retry with the same operation_id/u);
	assert.equal(outcome.reply?.operationId, "caller:operation-001");
});

void test("a publisher refusal comes back as a failure carrying the refusal reason", async () => {
	const {forwardWrite} = await forwarderFor({nodeId: "gpu-box", canonicalNodeId: "refuse-me"});
	const outcome = await forwardWrite("aidb_write", {relative_path: "x.md", content: "x", source: "mcp:unknown"});
	assert.ok(outcome.outcome === "failed");
	assert.equal(outcome.code, "corpus-write-refused");
	assert.equal(outcome.refusal, "not-canonical-host");
	assert.equal(outcome.message, "the canonical host refused");
});

void test("a write to an unreachable canonical machine is an MCP error that says to retry, and nothing is staged", async () => {
	const {forwardWrite} = await forwarderFor({nodeId: "gpu-box", canonicalNodeId: "unreachable-canonical"});
	const localRoot = mkdtempSync(join(tmpdir(), "cairn-unreachable-root-"));
	const server = new McpServer({name: "cairn-aidb", version: "0.0.0+test"});
	registerCorpusTools(server, {
		buildHash: "test",
		buildTime: "test",
		resolveReadRoot: () => Promise.resolve({root: localRoot, source: "test"}),
		forwardWrite,
	});
	const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
	const client = new Client({name: "unreachable-test", version: "1"});
	await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
	try {
		const result = await client.callTool({
			name: "aidb_write",
			arguments: {relative_path: "_global/personal/cairn/2026-09-28-unreachable.md", content: "# Notes\n", operation_id: "caller:unreachable-canonical"},
		});
		assert.equal(result.isError, true);
		assert.deepEqual(result.content, [{type: "text", text: `[canonical-unreachable] ${CANONICAL_UNREACHABLE_MESSAGE}`}]);
		assert.match(JSON.stringify(result.content), /nothing was written\. Retry once/u);
		assert.equal((result.structuredContent as Record<string, unknown>).code, "canonical-unreachable");
		assert.equal(readdirSync(localRoot).length, 0);
	} finally {
		await client.close();
	}
});

// The one duration this file carries: a hang ceiling, so a poll that never succeeds fails instead of spinning.
const HANG_CEILING_MILLISECONDS = 60_000;

/** Polls each turn, and stops once the hang ceiling passes so a failing run can exit. */
async function waitUntil(check: () => boolean, label: string): Promise<void> {
	let expired = false;
	const ceiling = setTimeout(() => {
		expired = true;
	}, HANG_CEILING_MILLISECONDS);
	try {
		while (!check()) {
			if (expired) throw new Error(`${label} did not happen within ${String(HANG_CEILING_MILLISECONDS)} ms`);
			await new Promise((turn) => setImmediate(turn));
		}
	} finally {
		clearTimeout(ceiling);
	}
}

/** A timer the test fires by hand, so the reply wait never runs on the clock. */
function steppedTimer(): {timer: RelayTimer; fire: () => void; armed: () => boolean} {
	let pending: (() => void) | undefined;
	return {
		timer: (callback) => {
			pending = callback;
			return () => {
				pending = undefined;
			};
		},
		fire: () => pending?.(),
		armed: () => pending !== undefined,
	};
}

void test("a request the connector took but never answered is reported as sent and unconfirmed", async () => {
	const stepped = steppedTimer();
	const before = relay.requests.length;
	const request = {relay: 1, operationId: "caller:operation-002", canonicalNodeId: "silent", payload: {kind: "write", relativePath: "x.md", content: "x"}} as CorpusRelayLocalRequest;
	const pending = exchangeCorpusRelay({socketPath: relay.socketPath, nodeId: "member-node", canonicalNodeId: "silent", replyTimeoutMilliseconds: 30_000}, request, stepped.timer);
	await waitUntil(() => relay.requests.length > before && stepped.armed(), "the relayed request");
	stepped.fire();
	assert.deepEqual(await pending, {ok: false, sent: true, message: "no reply from this machine's connector within 30000 ms"});
});

void test("a connection the connector never accepts ends at the reply timeout as unsent", async () => {
	const stepped = steppedTimer();
	const request = {relay: 1, operationId: "caller:operation-003", canonicalNodeId: "mac", payload: {kind: "write", relativePath: "x.md", content: "x"}} as CorpusRelayLocalRequest;
	const pending = exchangeCorpusRelay({socketPath: relay.socketPath, nodeId: "member-node", canonicalNodeId: "mac", replyTimeoutMilliseconds: 30_000}, request, stepped.timer, () => new Socket());
	assert.equal(stepped.armed(), true, "the reply timer is not armed before the connection completes");
	stepped.fire();
	assert.deepEqual(await pending, {ok: false, sent: false, code: "connector-relay-down", message: "The connector on member-node did not accept the connection. Nothing was sent."});
});

void test("a read the connector refused is sent again once it accepts, and a read it took is never resent", async () => {
	const target = {socketPath: "unused", nodeId: "member-node", canonicalNodeId: "canonical-node", replyTimeoutMilliseconds: 30_000};
	const request: CorpusReadLocalRequest = {relay: 1,
		type: "connector.corpus.read", requestId: "read-retry", canonicalNodeId: target.canonicalNodeId, tool: "aidb_get", arguments: {relative_path: "x.md"}};
	const answer = {relay: 1,
		type: "connector.corpus.read.reply", requestId: request.requestId, result: {outcome: "answered", isError: false, text: "x"}};
	const waits: number[] = [];
	const clock = {now: () => waits.reduce((total, wait) => total + wait, 0), wait: (milliseconds: number) => { waits.push(milliseconds); return Promise.resolve(); }};
	const connector = (behaviour: (attempt: number, socket: Socket) => void) => {
		let attempts = 0;
		return {attempts: () => attempts, connectTo: () => {
			const socket = new Socket();
			socket.write = () => true;
			const attempt = ++attempts;
			setImmediate(() => behaviour(attempt, socket));
			return socket;
		}};
	};
	const restarting = connector((attempt, socket) => {
		if (attempt <= 2) socket.emit("error", Object.assign(new Error("connect ECONNREFUSED"), {code: "ECONNREFUSED"}));
		else { socket.emit("connect"); socket.emit("data", Buffer.from(JSON.stringify(answer))); socket.emit("end"); }
	});
	assert.deepEqual(await exchangeCorpusReadRelay(target, request, () => () => undefined, restarting.connectTo, clock), {ok: true, reply: answer.result});
	assert.deepEqual([restarting.attempts(), waits], [3, [250, 500]]);

	waits.length = 0;
	const dropping = connector((_attempt, socket) => { socket.emit("connect"); socket.emit("close"); });
	assert.deepEqual(await exchangeCorpusReadRelay(target, request, () => () => undefined, dropping.connectTo, clock),
		{ok: false, sent: true, code: "connector-relay-down", message: "The connection to the connector on member-node was lost during the read"});
	assert.deepEqual([dropping.attempts(), waits], [1, []]);
});

// The listener's reply to a connection over its limit, sent before it reads the request.
const OVERLOADED = {relay: 1, sent: false, result: {outcome: "error", code: "input-overloaded",
	message: "Too many corpus requests are waiting on this machine. Nothing was sent."}};

/** A connector that refuses its first `refusals` connections, and a clock that only waiting moves. */
function busyConnector(refusals: number, answer?: unknown) {
	let attempts = 0;
	const waits: number[] = [];
	const elapsed = () => waits.reduce((total, wait) => total + wait, 0);
	return {
		waits,
		elapsed,
		attempts: () => attempts,
		clock: {now: elapsed, wait: (milliseconds: number) => { waits.push(milliseconds); return Promise.resolve(); }},
		connectTo: () => {
			const socket = new Socket();
			socket.write = () => true;
			const reply = ++attempts <= refusals ? OVERLOADED : answer;
			setImmediate(() => { socket.emit("connect"); socket.emit("data", Buffer.from(`${JSON.stringify(reply)}\n`)); socket.emit("end"); });
			return socket;
		},
	};
}

const BUSY_TARGET = {socketPath: "unused", nodeId: "member-node", canonicalNodeId: "canonical-node", replyTimeoutMilliseconds: 30_000};
const BUSY_READ: CorpusReadLocalRequest = {relay: 1,
	type: "connector.corpus.read", requestId: "read-busy", canonicalNodeId: "canonical-node", tool: "aidb_get", arguments: {relative_path: "x.md"}};

void test("a read refused because every connection is taken waits and then answers", async () => {
	const answer = {relay: 1,
		type: "connector.corpus.read.reply", requestId: BUSY_READ.requestId, result: {outcome: "answered", isError: false, text: "x"}};
	const busy = busyConnector(2, answer);
	assert.deepEqual(await exchangeCorpusReadRelay(BUSY_TARGET, BUSY_READ, () => () => undefined, busy.connectTo, busy.clock), {ok: true, reply: answer.result});
	assert.deepEqual([busy.attempts(), busy.waits], [3, [250, 500]]);
});

void test("a read still refused when its time ends fails with the refusal's message", async () => {
	const busy = busyConnector(Number.POSITIVE_INFINITY);
	assert.deepEqual(await exchangeCorpusReadRelay(BUSY_TARGET, BUSY_READ, () => () => undefined, busy.connectTo, busy.clock),
		{ok: false, sent: false, code: "input-overloaded", message: "The connector on member-node stayed full while the read waited. Nothing was sent."});
	assert.equal(busy.elapsed(), 15_000);
	assert.equal(busy.attempts(), busy.waits.length + 1);
});

void test("a write refused because every connection is taken is not sent again", async () => {
	const busy = busyConnector(Number.POSITIVE_INFINITY);
	const request: CorpusRelayLocalRequest = {relay: 1, operationId: "caller:operation-busy", canonicalNodeId: "canonical-node",
		payload: {kind: "write", relativePath: "x.md", content: "x"}};
	assert.deepEqual(await exchangeCorpusRelay(BUSY_TARGET, request, () => () => undefined, busy.connectTo),
		{ok: true, reply: {type: "error", code: "input-overloaded", message: OVERLOADED.result.message}});
	assert.equal(busy.attempts(), 1);
});

void test("a refusal that was read is not sent although the connection then fails, and a cut-off one stays sent", async () => {
	const request: CorpusRelayLocalRequest = {relay: 1, operationId: "caller:operation-eof", canonicalNodeId: "canonical-node",
		payload: {kind: "write", relativePath: "x.md", content: "x"}};
	const line = `${JSON.stringify(OVERLOADED)}\n`;
	for (const {received, expected} of [
		{received: line, expected: {ok: true, reply: {type: "error", code: "input-overloaded", message: OVERLOADED.result.message}}},
		{received: line.slice(0, 20), expected: {ok: false, sent: true, message: "write EOF"}},
	]) {
		const socket = new Socket();
		socket.write = () => true;
		const pending = exchangeCorpusRelay(BUSY_TARGET, request, () => () => undefined, () => socket);
		socket.emit("connect"); socket.emit("data", Buffer.from(received)); socket.emit("error", new Error("write EOF"));
		assert.deepEqual(await pending, expected);
	}
});

void test("local read failures retain refusal codes, enforce the final byte cap and redact socket paths", async () => {
	const target = {socketPath: "unused", nodeId: "member-node", canonicalNodeId: "canonical-node", replyTimeoutMilliseconds: 30_000};
	const request: CorpusReadLocalRequest = {relay: 1,
		type: "connector.corpus.read", requestId: "read-fixture", canonicalNodeId: target.canonicalNodeId, tool: "aidb_get", arguments: {relative_path: "x.md"}};
	const localError = {code: "validation-failed", message: "local validation-failed"};
	const failures = [{payload: Buffer.from(JSON.stringify({relay: 1, sent: false, result: {outcome: "error", ...localError}})), expected: {ok: false, sent: false, ...localError}}];
	const oversized = {ok: false, sent: true, code: "reply-too-large", message: "The connector reply exceeds the corpus read cap"};
	const unreadable = {ok: false, sent: true, message: "this machine's connector closed the relay without a readable reply"};
	const named = {outcome: "refused", refusal: "host-unreachable", canonicalNodeId: target.canonicalNodeId, message: `Corpus host ${target.canonicalNodeId} is unreachable`};
	const answer = {relay: 1,
		type: "connector.corpus.read.reply", requestId: request.requestId, result: {outcome: "answered", isError: false, text: ""}};
	answer.result.text = "x".repeat(MAX_CORPUS_READ_REPLY_BYTES - Buffer.byteLength(JSON.stringify(answer)));
	for (const {payload, expected} of [...failures,
		{payload: Buffer.from(JSON.stringify({...answer, result: named})), expected: {ok: true, reply: named}},
		{payload: Buffer.alloc(MAX_CORPUS_READ_REPLY_BYTES + 1, 32), expected: oversized},
		{payload: Buffer.from(`${JSON.stringify(answer)}\n`), expected: {ok: true, reply: answer.result}},
		{payload: Buffer.from(JSON.stringify({...answer, requestId: "wrong-id", result: {...answer.result, text: "wrong reply"}})), expected: unreadable},
		{payload: Buffer.from(JSON.stringify({relay: 1, operationId: "write-fixture", sent: false, result: {outcome: "error", code: "internal", message: "write error"}})), expected: unreadable},
	]) {
		const socket = new Socket();
		socket.write = () => true;
		const pending = exchangeCorpusReadRelay(target, request, () => () => undefined, () => socket);
		socket.emit("connect"); socket.emit("data", payload); socket.emit("end");
		assert.deepEqual(await pending, expected);
	}
	const namedForward = createForwardRead(() => Promise.resolve({route: "forward", target}), () => Promise.resolve({ok: true, reply: named}));
	assert.deepEqual(await namedForward("aidb_get", {}), {outcome: "forward", result: {isError: true, content: [{type: "text", text: `[host-unreachable] ${named.message}`}]}});
	const down = "The connector on member-node is not running. Nothing was sent.";
	for (const {message, code, expected} of [
		{message: "connect EACCES /private/member-secret/socket", expected: "[corpus-read-failed] connect EACCES [path redacted]"},
		{message: "EACCES: connect /private/member-secret/socket", expected: "[corpus-read-failed] Filesystem operation failed."},
		{message: down, code: "connector-relay-down", expected: `[connector-relay-down] ${down}`},
	]) {
		const forward = createForwardRead(() => Promise.resolve({route: "forward", target}), () => Promise.resolve({ok: false, sent: false, code, message}));
		const outcome = await forward("aidb_get", {});
		assert.ok(outcome.outcome !== "local");
		assert.deepEqual(outcome.result.content, [{type: "text", text: expected}]);
	}
});

void test("the direct receipt flag falls back only after a known pre-dispatch legacy refusal", async () => {
	const legacyRelay = await fakeRelay((request) => request.directWriteReceipts === true
		? {relay: 1, sent: false, result: {outcome: "error", code: "validation-failed", message: "Corpus relay request field directWriteReceipts is not allowed. Nothing was sent."}}
		: errorReply(request, "validation-failed", "legacy request reached the relay"));
	try {
		const {forwardWrite, home} = await forwarderFor({nodeId: "member-node", canonicalNodeId: "canonical-node", stateRoot: legacyRelay.stateRoot});
		try {
			const result = await forwardWrite("aidb_write", {relative_path: "note.md", content: "note"});
			assert.equal(result.outcome, "failed");
			assert.match(result.outcome === "failed" ? result.message : "", /legacy request reached/);
			assert.deepEqual(legacyRelay.requests.map((request) => request.directWriteReceipts), [true, undefined]);
			assert.equal(new Set(legacyRelay.requests.map((request) => request.operationId)).size, 1);
		} finally {
			await rm(home.XDG_CONFIG_HOME, {recursive: true, force: true});
		}
	} finally {
		await legacyRelay.close();
	}
});

void test("an older connector on this machine turns a knowledge read into an upgrade status", async () => {
	const request: CorpusReadLocalRequest = {relay: 1,
		type: "connector.corpus.read", requestId: "knowledge", canonicalNodeId: "canonical-node", tool: "knowledge_read", arguments: {}};
	// The reply main's connector listener sends for an unknown tool name.
	const older = {relay: 1, sent: false, result: {outcome: "error", code: "validation-failed",
		message: "Uplink corpus read frame field tool is not one of aidb_backlinks, aidb_conventions. Nothing was sent."}};
	const socket = new Socket();
	socket.write = () => true;
	const pending = exchangeCorpusReadRelay({socketPath: "unused", nodeId: "member-node", canonicalNodeId: "canonical-node", replyTimeoutMilliseconds: 1}, request,
		() => () => undefined, () => socket);
	socket.emit("connect"); socket.emit("data", Buffer.from(`${JSON.stringify(older)}\n`)); socket.emit("end");
	assert.deepEqual(await pending, {ok: false, sent: false, code: "knowledge-read-upgrade-required",
		message: "Upgrade this machine's connector to read knowledge. Nothing was sent."});
});

void test("non-retried post-write suggestion reads make one connection attempt and cap the relay timeout", async () => {
	const request: CorpusReadLocalRequest = {
		relay: 1,
		type: "connector.corpus.read",
		requestId: "suggest-once-1",
		canonicalNodeId: "canonical-node",
		tool: SUGGEST_TOPICS_INTERNAL_READ,
		arguments: {embed_text: "# Note\n"},
	};
	let attempts = 0;
	const down = await exchangeCorpusReadOnce(
		{socketPath: "unused", nodeId: "canonical-node", canonicalNodeId: "canonical-node", replyTimeoutMilliseconds: 5_000},
		request,
		() => () => undefined,
		() => {
			attempts += 1;
			const socket = new Socket();
			queueMicrotask(() => socket.emit("error", Object.assign(new Error("connect ENOENT"), {code: "ENOENT"})));
			return socket;
		},
	);
	assert.equal(attempts, 1);
	assert.equal(down.ok, false);
	assert.equal(down.code, "connector-relay-down");

	let seenTimeoutMs: number | undefined;
	let seenRetry: boolean | undefined;
	const forward = createForwardRead(
		() => Promise.resolve({
			route: "forward",
			target: {socketPath: "unused", nodeId: "canonical-node", canonicalNodeId: "canonical-node", replyTimeoutMilliseconds: 65_000},
		}),
		(target, _req, options) => {
			seenTimeoutMs = target.replyTimeoutMilliseconds;
			seenRetry = options?.retry;
			return Promise.resolve({ok: false, sent: false, code: "connector-relay-down", message: "down"});
		},
	);
	await forward(SUGGEST_TOPICS_INTERNAL_READ, {embed_text: "# Note\n"}, {timeoutMs: 5_000, retry: false});
	assert.equal(seenRetry, false);
	assert.ok(seenTimeoutMs !== undefined && seenTimeoutMs > 0 && seenTimeoutMs <= 5_000);
});

void test("an older connector on this machine turns a topic naming into an upgrade refusal", async () => {
	const request: CorpusRelayLocalRequest = {relay: 1, operationId: "knowledge:name", canonicalNodeId: "canonical-node", payload: {
		kind: "knowledge-record", statement: {name: "Raft", operator_confirmed: true, new_topic_confirmed: true}}};
	// The replies older connector listeners send for a statement or a kind their schema rejects.
	for (const message of ["Invalid knowledge statement. Nothing was sent.",
		"Uplink corpus relay payload field kind is not one of write, update, handoff-create, topic-proposal. Nothing was sent."]) {
		const older = {relay: 1, sent: false, result: {outcome: "error", code: "validation-failed", message}};
		const socket = new Socket();
		socket.write = () => true;
		const pending = exchangeCorpusRelay({socketPath: "unused", nodeId: "member-node", canonicalNodeId: "canonical-node", replyTimeoutMilliseconds: 1}, request,
			() => () => undefined, () => socket);
		socket.emit("connect"); socket.emit("data", Buffer.from(`${JSON.stringify(older)}\n`)); socket.emit("end");
		assert.deepEqual(await pending, {ok: false, sent: false, code: "knowledge-record-upgrade-required",
			message: "Upgrade this machine's connector to record knowledge. Nothing was sent."});
	}
});

void test("an older connector on this machine turns a quiz answer into an upgrade refusal", async () => {
	const request: CorpusRelayLocalRequest = {relay: 1, operationId: "knowledge:quiz", canonicalNodeId: "canonical-node", payload: {
		kind: "knowledge-record", statement: {subject: {kind: "topic", topic: {name: "Consensus"}}, event: "answered-question",
			level: "new", evidence: {question: "What is a quorum?", answer: "I do not know.", reason: "No answer."},
			context: {kind: "calibration-run", reference: "codex:session-id"}}}};
	// The reply that main's connector listener sends for a statement its schema rejects.
	const older = {relay: 1, sent: false, result: {outcome: "error", code: "validation-failed",
		message: "Invalid knowledge statement. Nothing was sent."}};
	const socket = new Socket();
	socket.write = () => true;
	const pending = exchangeCorpusRelay({socketPath: "unused", nodeId: "member-node", canonicalNodeId: "canonical-node", replyTimeoutMilliseconds: 1}, request,
		() => () => undefined, () => socket);
	socket.emit("connect"); socket.emit("data", Buffer.from(`${JSON.stringify(older)}\n`)); socket.emit("end");
	assert.deepEqual(await pending, {ok: false, sent: false, code: "knowledge-record-upgrade-required",
		message: "Upgrade this machine's connector to record knowledge. Nothing was sent."});
});
