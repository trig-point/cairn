/*
 * The four document writes consult the host's forwarder before the local publisher and use
 * the same reply format on either machine.
 */
import {mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, statSync, writeFileSync} from "node:fs";
import filesystem from "node:fs/promises";
import {syncBuiltinESMExports} from "node:module";
import {tmpdir} from "node:os";
import {join} from "node:path";

import {Client} from "@modelcontextprotocol/sdk/client/index.js";
import {InMemoryTransport} from "@modelcontextprotocol/sdk/inMemory.js";
import {McpServer} from "@modelcontextprotocol/sdk/server/mcp.js";
import {afterEach, beforeEach, describe, expect, it, vi} from "vitest";

import {authorizeRoot} from "./corpus-write-guard.fixture.ts";
import {registerCorpusTools} from "./register-tools.ts";
import type {CorpusWriteToolName, ForwardOutcome, ForwardWrite} from "./write-forwarding.ts";

const WRITTEN_REPLY = {
	type: "corpus.written",
	requestId: "mcp-corpus-write-1",
	kind: "write",
	stagedRelativePath: "_inbox/_global/personal/cairn/2026-09-23-forwarded-notes.md",
	promotesTo: "_global/personal/cairn/2026-09-23-forwarded-notes.md",
	bytesWritten: 42,
	contentSha256: "c".repeat(64),
	writeResult: {},
	updateResult: null,
	handoffResult: null,
};

let aidbRoot: string;
let client: Client | undefined;
let calls: {tool: CorpusWriteToolName; args: Readonly<Record<string, unknown>>}[];
let readCalls: string[];

function getResponseText(response: unknown): string {
	if (typeof response !== "object" || response === null || !("content" in response)) {
		throw new Error("MCP tool response has no content");
	}
	const content = response.content;
	if (!Array.isArray(content)) throw new Error("MCP tool response content is not an array");
	const textBlocks: string[] = [];
	for (const block of content as unknown[]) {
		if (typeof block === "object" && block !== null && "text" in block && typeof block.text === "string") {
			textBlocks.push(block.text);
		}
	}
	return textBlocks.join("\n");
}

beforeEach(() => {
	aidbRoot = mkdtempSync(join(tmpdir(), "cairn-forwarding-root-"));
	process.env.AIDB_ROOT = aidbRoot;
	process.env.CAIRN_DISABLE_DENSE = "1";
	calls = [];
	readCalls = [];
});

afterEach(async () => {
	await client?.close();
	client = undefined;
	delete process.env.AIDB_ROOT;
	delete process.env.CAIRN_DISABLE_DENSE;
	vi.unstubAllEnvs();
});

async function connect(outcome: ForwardOutcome | ForwardWrite): Promise<Client> {
	const server = new McpServer({name: "cairn-aidb", version: "0.0.0+test"});
	registerCorpusTools(server, {
		buildHash: "test",
		buildTime: "test",
		resolveReadRoot: () => Promise.resolve({root: aidbRoot, source: "test"}),
		forwardRead: (tool) => {readCalls.push(tool); return Promise.resolve({outcome: "local"});},
		forwardWrite: async (tool, args) => {
			calls.push({tool, args});
			return typeof outcome === "function" ? outcome(tool, args) : outcome;
		},
	});
	const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
	client = new Client({name: "forwarding-test", version: "1"});
	await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
	return client;
}

const WRITE_CALLS: readonly {name: CorpusWriteToolName; arguments: Record<string, unknown>; forwarded: Record<string, unknown>}[] = [
	{
		name: "aidb_write",
		arguments: {relative_path: "_global/personal/cairn/2026-09-23-forwarded-notes.md", content: "# Notes\n"},
		forwarded: {
			operation_id: undefined,
			relative_path: "_global/personal/cairn/2026-09-23-forwarded-notes.md",
			content: "# Notes\n",
			source: "mcp:unknown",
			allow_secrets: undefined,
			topics: undefined,
			create: undefined,
			status: undefined,
		},
	},
	{
		name: "aidb_update",
		arguments: {relative_path: "_global/personal/cairn/notes.md", mode: "append_section", content: "more", section: "Summary"},
		forwarded: {
			operation_id: undefined,
			relative_path: "_global/personal/cairn/notes.md",
			mode: "append_section",
			content: "more",
			section: "Summary",
			source: "mcp:unknown",
			allow_secrets: undefined,
			topics: undefined,
			create: undefined,
			status: undefined,
			clear_status: undefined,
		},
	},
	{
		name: "aidb_propose_topic",
		arguments: {slug: "forwarded-topic", title: "Forwarded topic"},
		forwarded: {slug: "forwarded-topic", title: "Forwarded topic", description: undefined, seed_docs: undefined, source: "mcp:unknown", operation_id: undefined},
	},
	{
		name: "create_handoff",
		arguments: {relative_path: "_global/personal/cairn/handoffs/2026-09-23-x-handoff.md", content: "# H\n", scope: "repo", summary: "s"},
		forwarded: {
			operation_id: undefined,
			relative_path: "_global/personal/cairn/handoffs/2026-09-23-x-handoff.md",
			content: "# H\n",
			scope: "repo",
			summary: "s",
			status: undefined,
			source: "mcp:unknown",
			allow_secrets: undefined,
		},
	},
];

describe("write tools and the host's forwarder", () => {
	it.each(WRITE_CALLS)("errno-shaped operation ID: $name keeps the ID while sanitizing refusal details", async (call) => {
		const operationId = "EIO:2026-10-01";
		const message = "EIO: write failed at /private/corpus/document.md";
		const connected = await connect({outcome: "failed", code: "delivery-unconfirmed", message, reply: {code: "delivery-unconfirmed", message, operationId, nested: {detail: message}}});
		const response = await connected.callTool({name: call.name, arguments: {...call.arguments, operation_id: operationId}});
		expect(response.isError).toBe(true);
		expect(response.structuredContent).toEqual({code: "delivery-unconfirmed", message: "Filesystem operation failed.", operationId, nested: {detail: "Filesystem operation failed."}});
		expect(getResponseText(response)).not.toContain("/private/corpus");
	});

	it.each(WRITE_CALLS)("errno-shaped operation ID: $name retains the ID after a thrown forwarder", async (call) => {
		const operationId = "EIO:2026-10-01";
		const connected = await connect(() => { throw new Error("EIO: write failed at /private/corpus/document.md"); });
		const response = await connected.callTool({name: call.name, arguments: {...call.arguments, operation_id: operationId}});
		expect(response.isError).toBe(true);
		expect(response.structuredContent).toEqual({code: "IO_ERROR", message: "Filesystem operation failed.", operationId});
	});

	it.each(WRITE_CALLS)("operation registration: $name forwards its caller ID and retains it in structured content", async (call) => {
		const operationId = `caller:registration:${call.name}`;
		const connected = await connect((_tool, args): Promise<ForwardOutcome> => {
			expect(args.operation_id).toBe(operationId);
			return Promise.resolve({outcome: "failed", code: "operation-conflict", message: "Different arguments", reply: {code: "operation-conflict", operationId}});
		});
		const response = await connected.callTool({name: call.name, arguments: {...call.arguments, operation_id: operationId}});
		expect(response.isError).toBe(true);
		expect(response.structuredContent).toEqual({code: "operation-conflict", operationId});
	});

	it("operation registration: a thrown forwarder preserves the caller ID", async () => {
		const operationId = "caller:registration:throw";
		const connected = await connect(() => { throw new Error("Forwarding failed"); });
		const response = await connected.callTool({name: "aidb_write", arguments: {...WRITE_CALLS[0]?.arguments, operation_id: operationId}});
		expect(response.structuredContent).toMatchObject({code: "IO_ERROR", operationId});
	});

	it.each(WRITE_CALLS)("$name hands its parsed arguments to the forwarder", async (call) => {
		const connected = await connect({outcome: "failed", code: "internal", message: "stop here"});
		await connected.callTool({name: call.name, arguments: call.arguments});
		expect(calls).toEqual([{tool: call.name, args: call.forwarded}]);
		expect(readCalls).toEqual([]);
	});

	it("a forwarded write returns the local write's text and the wire reply, and stages nothing here", async () => {
		const connected = await connect({
			outcome: "written",
			reply: WRITTEN_REPLY,
			written: {
				stagedRelativePath: WRITTEN_REPLY.stagedRelativePath,
				promotesTo: WRITTEN_REPLY.promotesTo,
				bytesWritten: 42,
				contentSha256: WRITTEN_REPLY.contentSha256,
			},
		});
		const result = await connected.callTool({name: "aidb_write", arguments: WRITE_CALLS[0]?.arguments ?? {}});
		expect(result.isError).toBeUndefined();
		expect(result.content).toEqual([
			{
				type: "text",
				text:
					"Staged to _inbox/_global/personal/cairn/2026-09-23-forwarded-notes.md (42 bytes). " +
					`Promote to _global/personal/cairn/2026-09-23-forwarded-notes.md to make it live. sha256=${"c".repeat(64)}.`,
			},
		]);
		expect(result.structuredContent).toEqual(WRITTEN_REPLY);
		expect(readdirSync(aidbRoot)).toEqual([]);
	});

	it("a forwarded live handoff update says the handoff is live, not staged", async () => {
		const handoffPath = "_global/personal/cairn/handoffs/2026-09-23-x-handoff.md";
		const reply = {
			...WRITTEN_REPLY,
			kind: "update",
			stagedRelativePath: handoffPath,
			promotesTo: handoffPath,
			writeResult: null,
			updateResult: {baseSha256: "b".repeat(64), inPlace: true},
		};
		const connected = await connect({
			outcome: "written",
			reply,
			written: {
				stagedRelativePath: handoffPath,
				promotesTo: handoffPath,
				bytesWritten: 42,
				contentSha256: "c".repeat(64),
				baseSha256: "b".repeat(64),
				inPlace: true,
			},
		});
		const result = await connected.callTool({
			name: "aidb_update",
			arguments: {relative_path: handoffPath, mode: "replace", content: "# H\n"},
		});
		expect(result.isError).toBeUndefined();
		expect(result.content).toEqual([
			{
				type: "text",
				text: `Handoff updated live at ${handoffPath} (42 bytes). sha256=${"c".repeat(64)}. base_sha256=${"b".repeat(64)}.`,
			},
		]);
		expect(readdirSync(aidbRoot)).toEqual([]);
	});

	it.each([
		["the approval on", "_inbox/_global/personal/cairn/notes.md", false, `Staged update to _inbox/_global/personal/cairn/notes.md`],
		["the approval off", "_global/personal/cairn/notes.md", true, "Updated live at _global/personal/cairn/notes.md"],
		["an _inbox/ path", "_inbox/_global/personal/cairn/notes.md", true, "Edited staged doc _inbox/_global/personal/cairn/notes.md in place"],
	])("a member words an update from the host's reply alone: %s", async (_name, stagedRelativePath, inPlace, opening) => {
		const promotesTo = "_global/personal/cairn/notes.md";
		const written = {stagedRelativePath, promotesTo, bytesWritten: 42, contentSha256: "c".repeat(64), baseSha256: "b".repeat(64), inPlace};
		const connected = await connect({outcome: "written", reply: {...WRITTEN_REPLY, kind: "update"}, written});
		const result = await connected.callTool({name: "aidb_update", arguments: {relative_path: promotesTo, mode: "append_section", content: "x"}});
		expect(getResponseText(result).startsWith(opening)).toBe(true);
	});

	it.each([
		["live", "_topics/macro.md", "A proposal for this topic still waits.\n\nPublished topic to _topics/macro.md"],
		["staged", "_inbox/_topics/macro.md", "A proposal for this topic still waits.\n\nStaged new-topic proposal to _inbox/_topics/macro.md"],
	])("a member words a topic answer from the host's reply alone: %s", async (_name, stagedRelativePath, opening) => {
		const written = {stagedRelativePath, promotesTo: "_topics/macro.md", bytesWritten: 42, contentSha256: "c".repeat(64), topicWarning: "A proposal for this topic still waits."};
		const connected = await connect({outcome: "written", reply: {...WRITTEN_REPLY, kind: "topic-proposal"}, written});
		const result = await connected.callTool({name: "aidb_propose_topic", arguments: {slug: "macro", title: "Macro"}});
		expect(getResponseText(result).startsWith(opening)).toBe(true);
	});

	it("publishes a proposed topic through the tool when the policy admits it", async () => {
		vi.stubEnv("AIDB_CORPUS_CONFIG", join(aidbRoot, "publisher.json"));
		await authorizeRoot(aidbRoot);
		vi.stubEnv("CAIRN_CORPUS_WRITE_LOCK_DB", join(aidbRoot, "corpus-write-lock.db"));
		const root = realpathSync.native(aidbRoot);
		mkdirSync(join(root, "_global/personal/cairn"), {recursive: true});
		writeFileSync(join(root, "_global/personal/cairn/notes.md"), "# Notes\n");
		const server = new McpServer({name: "cairn-aidb", version: "0.0.0+test"});
		const {dev, ino} = statSync(root, {bigint: true});
		registerCorpusTools(server, {buildHash: "test", buildTime: "test", resolveReadRoot: () => Promise.resolve({root, source: "test"}),
			admitDirectPublish: () => Promise.resolve({root, identity: {dev, ino}})});
		const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
		const host = new Client({name: "forwarding-test", version: "1"});
		await Promise.all([server.connect(serverTransport), host.connect(clientTransport)]);

		const result = await host.callTool({name: "aidb_propose_topic", arguments: {slug: "macro", title: "Macro", seed_docs: ["_global/personal/cairn/notes.md"]}});

		expect(getResponseText(result)).toContain("Published topic to _topics/macro.md");
		await host.close();
	});

	it.each([
		["aidb_write", {relative_path: "waits.md", content: "# Waits\n"}, "Staged "],
		["aidb_propose_topic", {slug: "waits", title: "Waits"}, "Staged "],
		["aidb_update", {relative_path: "live.md", mode: "replace", content: "# Live\n\nsecond\n"}, "Staged update "],
		["aidb_update", {relative_path: "_inbox/queued.md", mode: "replace", content: "# Queued\n\nsecond\n"}, "Edited staged doc "],
	])("%s says in its staged answer why approval was not off", async (name, args, staged) => {
		writeFileSync(join(aidbRoot, "live.md"), "# Live\n\nfirst\n");
		mkdirSync(join(aidbRoot, "_inbox"), {recursive: true});
		writeFileSync(join(aidbRoot, "_inbox", "queued.md"), "# Queued\n\nfirst\n");
		vi.stubEnv("AIDB_CORPUS_CONFIG", join(aidbRoot, "publisher.json"));
		await authorizeRoot(aidbRoot);
		vi.stubEnv("CAIRN_CORPUS_WRITE_LOCK_DB", join(aidbRoot, "corpus-write-lock.db"));
		vi.stubEnv("AIDB_ROOT", realpathSync.native(aidbRoot));
		const server = new McpServer({name: "cairn-aidb", version: "0.0.0+test"});
		registerCorpusTools(server, {buildHash: "test", buildTime: "test",
			resolveReadRoot: () => Promise.resolve({root: aidbRoot, source: "test"}),
			admitDirectPublish: (refused) => { refused("rights unproven"); return Promise.resolve(undefined); }});
		const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
		const host = new Client({name: "forwarding-test", version: "1"});
		await Promise.all([server.connect(serverTransport), host.connect(clientTransport)]);

		const result = await host.callTool({name, arguments: args});

		expect(getResponseText(result)).toContain("could not confirm that approval is off: rights unproven");
		expect(getResponseText(result)).toContain(staged);
		await host.close();
	});

	it.each([
		["a Windows path", String.raw`Another account can change D:\homes\ann smith`, "Another account can change [path redacted]"],
		["a macOS path", "The policy directory is not private: /Volumes/Ann Smith", "The policy directory is not private: [path redacted]"],
		["a system error", "ENOENT: no such file or directory, lstat '/Volumes/Ann Smith/policy'", "Filesystem operation failed."],
		["very long", "x".repeat(900), "x".repeat(200)],
		["empty", "", "No reason was given"],
	])("a staged answer carries no host details for %s", async (_name, raw, shown) => {
		vi.stubEnv("AIDB_CORPUS_CONFIG", join(aidbRoot, "publisher.json"));
		await authorizeRoot(aidbRoot);
		vi.stubEnv("CAIRN_CORPUS_WRITE_LOCK_DB", join(aidbRoot, "corpus-write-lock.db"));
		vi.stubEnv("AIDB_ROOT", realpathSync.native(aidbRoot));
		const server = new McpServer({name: "cairn-aidb", version: "0.0.0+test"});
		registerCorpusTools(server, {buildHash: "test", buildTime: "test",
			resolveReadRoot: () => Promise.resolve({root: aidbRoot, source: "test"}),
			admitDirectPublish: (refused) => { refused(raw); return Promise.resolve(undefined); }});
		const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
		const host = new Client({name: "forwarding-test", version: "1"});
		await Promise.all([server.connect(serverTransport), host.connect(clientTransport)]);

		const text = getResponseText(await host.callTool({name: "aidb_write", arguments: {relative_path: "shown.md", content: "# Shown\n"}}));

		expect(text.split("\n")[0]).toBe(`Waiting for approval, because Cairn could not confirm that approval is off: ${shown}`);
		await host.close();
	});

	it.skipIf(process.platform === "win32")("says a topic may have been written when its save is unconfirmed", async () => {
		vi.stubEnv("AIDB_CORPUS_CONFIG", join(aidbRoot, "publisher.json"));
		await authorizeRoot(aidbRoot);
		vi.stubEnv("CAIRN_CORPUS_WRITE_LOCK_DB", join(aidbRoot, "corpus-write-lock.db"));
		const root = realpathSync.native(aidbRoot);
		mkdirSync(join(root, "_topics"), {recursive: true});
		writeFileSync(join(root, "notes.md"), "# Notes\n");
		const server = new McpServer({name: "cairn-aidb", version: "0.0.0+test"});
		const {dev, ino} = statSync(root, {bigint: true});
		registerCorpusTools(server, {buildHash: "test", buildTime: "test", resolveReadRoot: () => Promise.resolve({root, source: "test"}),
			admitDirectPublish: () => Promise.resolve({root, identity: {dev, ino}})});
		const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
		const host = new Client({name: "forwarding-test", version: "1"});
		await Promise.all([server.connect(serverTransport), host.connect(clientTransport)]);
		const open = filesystem.open;
		vi.spyOn(filesystem, "open").mockImplementation(async (...args) => {
			if (String(args[0]).endsWith(join("/", "_topics"))) throw Object.assign(new Error("refused"), {code: "EIO"});
			return open(...args);
		});
		syncBuiltinESMExports();

		const result = await host.callTool({name: "aidb_propose_topic", arguments: {slug: "macro", title: "Macro", seed_docs: ["notes.md"]}});
		vi.restoreAllMocks();
		syncBuiltinESMExports();

		expect(getResponseText(result)).toBe("[delivery-unconfirmed] The topic may have been written. Check it before retrying.");
		await host.close();
	});

	it.each([["formatted", false], ["typed", true]])("accepts a sha256 from a %s read through a member in the host's update", async (_name, typed) => {
		vi.stubEnv("AIDB_CORPUS_CONFIG", join(aidbRoot, "publisher.json"));
		await authorizeRoot(aidbRoot);
		vi.stubEnv("CAIRN_CORPUS_WRITE_LOCK_DB", join(aidbRoot, "corpus-write-lock.db"));
		const root = realpathSync.native(aidbRoot);
		const path = "_global/personal/cairn/notes.md";
		mkdirSync(join(root, "_global/personal/cairn"), {recursive: true});
		writeFileSync(join(root, path), "---\ntitle: Notes\n---\n# Notes\n\nold\n");
		const connectTo = async (deps: Partial<Parameters<typeof registerCorpusTools>[1]>) => {
			const server = new McpServer({name: "cairn-aidb", version: "0.0.0+test"});
			registerCorpusTools(server, {buildHash: "test", buildTime: "test", resolveReadRoot: () => Promise.resolve({root, source: "test"}), ...deps});
			const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
			const connected = new Client({name: "forwarding-test", version: "1"});
			await Promise.all([server.connect(serverTransport), connected.connect(clientTransport)]);
			return connected;
		};
		const {dev, ino} = statSync(root, {bigint: true});
		const host = await connectTo({admitDirectPublish: () => Promise.resolve({root, identity: {dev, ino}})});
		const member = await connectTo({forwardRead: async (tool, args) =>
			({outcome: "forward", result: await host.callTool({name: tool, arguments: {...args}}) as never})});

		const read = await member.callTool({name: "aidb_get", arguments: {relative_path: path, include_typed: typed}});
		const expected = typed ? (read.structuredContent as {sha256?: string} | undefined)?.sha256
			: /^sha256: ([0-9a-f]{64})$/mu.exec(getResponseText(read))?.[1];
		expect(expected).toBeDefined();
		const updated = await host.callTool({name: "aidb_update", arguments: {relative_path: path, mode: "replace", content: "# Notes\n\nnew\n", expected_sha256: expected}});

		expect(getResponseText(updated)).toContain(`Updated live at ${path}`);
		expect(readFileSync(join(root, path), "utf8")).toContain("new");
		await Promise.all([host.close(), member.close()]);
	});

	it("a refusal is an error naming the code and the refusal reason", async () => {
		const reply = {type: "error", code: "corpus-write-refused", message: "refused", corpusWriteRefusal: "not-canonical-host"};
		const connected = await connect({outcome: "failed", code: "corpus-write-refused", refusal: "not-canonical-host", message: "refused", reply});
		const result = await connected.callTool({name: "create_handoff", arguments: WRITE_CALLS[3]?.arguments ?? {}});
		expect(result.isError).toBe(true);
		expect(result.content).toEqual([{type: "text", text: "[corpus-write-refused: not-canonical-host] refused"}]);
		expect(result.structuredContent).toEqual(reply);
	});

	it("forwarded config refusals keep their code and reason without paths in text or structured content", async () => {
		const sentinelPath = join(tmpdir(), "CAI-2073-sentinel", "config.json");
		const diagnostic = `the Cairn config at ${sentinelPath} does not load, so the write was not sent: SyntaxError: Unexpected token in ${sentinelPath}`;
		const connected = await connect({
			outcome: "failed",
			code: "config-invalid",
			message: diagnostic,
			reply: {type: "error", code: "config-invalid", message: diagnostic},
		});
		for (const call of WRITE_CALLS) {
			const result = await connected.callTool({name: call.name, arguments: call.arguments});
			const resultText = getResponseText(result);
			const structuredText = JSON.stringify(result.structuredContent);
			expect(result.isError).toBe(true);
			expect(resultText).toContain("[config-invalid]");
			expect(resultText).toContain("does not load");
			expect(resultText).not.toContain("CAI-2073-sentinel");
			expect(resultText).not.toContain("SyntaxError:");
			expect(structuredText).toContain("config-invalid");
			expect(structuredText).not.toContain("CAI-2073-sentinel");
			expect(structuredText).not.toContain("SyntaxError:");
		}
	});

	it("a thrown forwarding error returns a named refusal without filesystem details", async () => {
		const sentinelPath = join(tmpdir(), "CAI-2073-sentinel", "config.json");
		const connected = await connect(() => {
			throw new Error(`forwarding config lookup failed at ${sentinelPath}: ENOENT: no such file or directory`);
		});
		const result = await connected.callTool({name: "aidb_write", arguments: WRITE_CALLS[0]?.arguments ?? {}});
		const resultText = getResponseText(result);
		expect(result.isError).toBe(true);
		expect(resultText).toContain("[IO_ERROR]");
		expect(resultText).toContain("forwarding config lookup failed");
		expect(resultText).not.toContain("CAI-2073-sentinel");
		expect(resultText).not.toContain("ENOENT:");
	});

	it("a local outcome runs this machine's publisher", async () => {
		const connected = await connect({outcome: "local"});
		const result = await connected.callTool({name: "aidb_write", arguments: WRITE_CALLS[0]?.arguments ?? {}});
		expect(calls).toHaveLength(1);
		// The test home has no publisher config, so the local guard answers; that answer is the proof it ran.
		expect(result.isError).toBe(true);
		expect(result.content).toEqual([
			{
				type: "text",
				text: "[CORPUS_WRITE_REFUSED] no canonical configuration on this host: expected a canonical block in [path redacted]",
			},
		]);
	});

	it("a member's knowledge read is answered by the forwarder and never reads a local folder", async () => {
		let localReads = 0;
		const server = new McpServer({name: "cairn-aidb", version: "0.0.0+test"});
		registerCorpusTools(server, {
			buildHash: "test",
			buildTime: "test",
			resolveReadRoot: () => {localReads += 1; return Promise.resolve({root: aidbRoot, source: "test"});},
			forwardRead: (tool, args) => Promise.resolve({outcome: "forward", result: {content: [{type: "text", text: JSON.stringify({tool, args})}]}}),
		});
		const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
		client = new Client({name: "forwarding-test", version: "1"});
		await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
		const result = await client.callTool({name: "knowledge_read", arguments: {topic: {name: "Raft"}}});
		expect(getResponseText(result)).toBe(JSON.stringify({tool: "knowledge_read", args: {topic: {name: "Raft"}}}));
		expect(localReads).toBe(0);
	});

	it("refuses a knowledge read with an unknown key by naming it, before any forward", async () => {
		const connected = await connect({outcome: "local"});
		const result = await connected.callTool({name: "knowledge_read", arguments: {topic: {name: "Raft"}, term: "quorum"}});
		expect(result.isError).toBe(true);
		expect(getResponseText(result)).toContain('"term"');
		expect(readCalls).toEqual([]);
	});

	it("the knowledge write tools consult the write forwarder and reads do not", async () => {
		vi.stubEnv("AIDB_CORPUS_CONFIG", join(aidbRoot, "absent-publisher.json"));
		const connected = await connect({outcome: "failed", code: "internal", message: "unexpected write forwarding"});
		const {tools} = await connected.listTools();
		const writes = new Set<string>([...WRITE_CALLS.map((call) => call.name), "knowledge_record", "knowledge_name_topic"]);
		const readsAndLocalPickup = tools.filter((tool) => !writes.has(tool.name));
		expect(readsAndLocalPickup).toHaveLength(14);
		const readArguments = new Map<string, Record<string, unknown>>(Object.entries({
			aidb_search: {query: "anything"},
			aidb_get: {path: "_global/x.md"},
			aidb_backlinks: {path: "_global/x.md"},
			aidb_graph: {path: "_global/x.md"},
			aidb_recurrence: {symptom: "anything"},
			aidb_disposition_lookup: {dedupe_key: "anything"},
			cockpit_handoff: {summary: "s", cwd: aidbRoot},
			knowledge_read: {topic: {corpus_slug: "raft"}},
		}));
		for (const tool of readsAndLocalPickup) {
			await connected.callTool({name: tool.name, arguments: readArguments.get(tool.name) ?? {}});
		}
		const recorded = await connected.callTool({name: "knowledge_record", arguments: {
			subject: {kind: "topic", topic: {corpus_slug: "raft"}},
			event: "attested", level: "follows", evidence: "I can follow Raft.",
			context: {kind: "conversation-session", reference: "codex:confirmed-session"},
		}});
		expect(recorded.structuredContent).toMatchObject({code: "internal", message: "unexpected write forwarding"});
		await connected.callTool({name: "knowledge_name_topic", arguments: {name: "Raft", operator_confirmed: true, new_topic_confirmed: true}});
		expect(calls.map(call => call.tool)).toEqual(["knowledge_record", "knowledge_name_topic"]);
		expect(readCalls).not.toContain("cockpit_handoff");
		expect(readCalls).toContain("knowledge_read");
		expect(readCalls).not.toContain("knowledge_record");
	});
});

describe("aidb_conventions while the corpus host cannot answer", () => {
	it.each([
		["its reading process is down", "[host-corpus-restarting] Corpus reader on host is restarting"],
		["its connector is stopped", "[host-unreachable] Corpus host host is unreachable"],
	])("lists the document kinds when %s", async (_state, refusal) => {
		const server = new McpServer({name: "cairn-aidb", version: "0.0.0+test"});
		registerCorpusTools(server, {
			buildHash: "test",
			buildTime: "test",
			resolveReadRoot: () => Promise.resolve({root: aidbRoot, source: "test"}),
			forwardRead: () => Promise.resolve({outcome: "refuse", result: {isError: true, content: [{type: "text", text: refusal}]}}),
		});
		const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
		client = new Client({name: "conventions-test", version: "1"});
		await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
		const listed = await client.callTool({name: "aidb_conventions", arguments: {}});
		expect(listed.isError).not.toBe(true);
		expect(getResponseText(listed)).toContain("orchestration-report");
	});
});

describe("index_status server build identity on forwarded and refused replies", () => {
	it("puts this server's build line first and renames the reader's build line when forwarded", async () => {
		const server = new McpServer({name: "cairn-aidb", version: "0.0.0+server-new"});
		registerCorpusTools(server, {
			buildHash: "server-new",
			buildTime: "2026-12-29T10:00:00.000Z",
			resolveReadRoot: () => Promise.resolve({root: aidbRoot, source: "test"}),
			forwardRead: () => Promise.resolve({
				outcome: "forward",
				result: {content: [{type: "text", text: "build: reader-old @ 2026-12-28T09:00:00.000Z\nengine: hybrid\ndocs: 12"}]},
			}),
		});
		const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
		client = new Client({name: "status-forward-test", version: "1"});
		await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
		const status = await client.callTool({name: "index_status", arguments: {}});
		expect(status.isError).not.toBe(true);
		expect(getResponseText(status)).toBe(
			"build: server-new @ 2026-12-29T10:00:00.000Z\nreader build: reader-old @ 2026-12-28T09:00:00.000Z\nengine: hybrid\ndocs: 12",
		);
	});

	it("puts this server's build line first when the connector is stopped", async () => {
		const server = new McpServer({name: "cairn-aidb", version: "0.0.0+server-new"});
		registerCorpusTools(server, {
			buildHash: "server-new",
			buildTime: "2026-12-29T10:00:00.000Z",
			resolveReadRoot: () => Promise.resolve({root: aidbRoot, source: "test"}),
			forwardRead: () => Promise.resolve({
				outcome: "refuse",
				result: {isError: true, content: [{type: "text", text: "[connector-relay-down] The connector on host is not running. Nothing was sent."}]},
			}),
		});
		const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
		client = new Client({name: "status-down-test", version: "1"});
		await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
		const status = await client.callTool({name: "index_status", arguments: {}});
		expect(status.isError).toBe(true);
		expect(getResponseText(status)).toBe(
			"build: server-new @ 2026-12-29T10:00:00.000Z\n[connector-relay-down] The connector on host is not running. Nothing was sent.",
		);
	});
});
