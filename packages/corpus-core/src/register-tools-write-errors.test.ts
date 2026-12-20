import {mkdtemp, rm} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {Client} from "@modelcontextprotocol/sdk/client/index.js";
import {InMemoryTransport} from "@modelcontextprotocol/sdk/inMemory.js";
import {McpServer} from "@modelcontextprotocol/sdk/server/mcp.js";
import {afterEach, beforeEach, describe, expect, it, vi} from "vitest";
import {WriteError} from "./errors.ts";

const aidbWriteMock = vi.hoisted(() => vi.fn());
const createHandoffMock = vi.hoisted(() => vi.fn());

vi.mock("./write.ts", () => ({aidbWrite: aidbWriteMock}));
vi.mock("./handoff.ts", () => ({createHandoff: createHandoffMock}));

const {registerCorpusTools, takePublisherDeadline} = await import("./register-tools.ts");
let root: string;

async function callTool(
	name: "aidb_write" | "create_handoff",
	arguments_: Record<string, unknown>,
	publisherEnvironment?: NodeJS.ProcessEnv,
): Promise<{isError?: boolean; text: string}> {
	const server = new McpServer({name: "cairn-aidb", version: "0.0.0+test"});
	registerCorpusTools(server, {
		buildHash: "test",
		buildTime: "test",
		resolveReadRoot: () => Promise.resolve({root, source: "test"}),
		...(publisherEnvironment === undefined ? {} : {publisherEnvironment}),
	});
	const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
	const client = new Client({name: "write-error-test", version: "1"});
	await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
	try {
		const response = await client.callTool({name, arguments: arguments_});
		const content: unknown = response.content;
		const entries: unknown[] = Array.isArray(content) ? content : [];
		const block = entries.find((entry) => typeof entry === "object" && entry !== null && "type" in entry && entry.type === "text");
		if (typeof block !== "object" || block === null || !("text" in block) || typeof block.text !== "string") {
			throw new Error(`${name} returned no text error`);
		}
		return {isError: response.isError === true, text: block.text};
	} finally {
		await client.close();
	}
}

describe("publisher errors through MCP tools", () => {
	beforeEach(async () => {
		root = await mkdtemp(join(tmpdir(), "cairn-write-error-test-"));
		aidbWriteMock.mockReset();
		createHandoffMock.mockReset();
	});
	afterEach(async () => {
		await rm(root, {recursive: true, force: true});
	});

	it.each([
		["aidb_write", "DURABILITY_UNCONFIRMED"],
		["aidb_write", "PUBLISHER_ORPHANED"],
		["create_handoff", "DURABILITY_UNCONFIRMED"],
		["create_handoff", "PUBLISHER_ORPHANED"],
		["create_handoff", "DEADLINE_EXCEEDED"],
	] as const)("preserves %s %s in the MCP reply", async (tool, code) => {
		const failure = new WriteError(code, `injected ${code}`);
		const target = tool === "aidb_write" ? aidbWriteMock : createHandoffMock;
		target.mockRejectedValue(failure);
		const arguments_ =
			tool === "aidb_write"
				? {relative_path: "_global/personal/test/2026-10-03-errors-notes.md", content: "# Test", source: "mcp:test"}
				: {
					relative_path: "_global/personal/test/handoffs/2026-10-03-errors-handoff.md",
					content: "# Handoff",
					scope: "topic:test",
					summary: "test",
					source: "mcp:test",
				};
		const response = await callTool(tool, arguments_);
		expect(response.isError).toBe(true);
		expect(response.text).toBe(`[${code}] injected ${code}`);
	});
});

describe("the connector's write budget in a publisher child", () => {
	const HANDOFF_ARGUMENTS = {
		relative_path: "_global/personal/test/handoffs/2026-10-03-budget-handoff.md",
		content: "# Handoff",
		scope: "topic:test",
		summary: "test",
		source: "mcp:test",
	};

	beforeEach(async () => {
		root = await mkdtemp(join(tmpdir(), "cairn-write-budget-test-"));
		createHandoffMock.mockReset();
		createHandoffMock.mockRejectedValue(new WriteError("STALE_INDEX", "stop here"));
	});
	afterEach(async () => {
		await rm(root, {recursive: true, force: true});
	});

	it("is read on the child's own clock, taken out of its environment, and only in a publisher child", () => {
		const publisher: NodeJS.ProcessEnv = {CAIRN_PUBLISHER_LIFETIME_FD: "3", CAIRN_PUBLISHER_BUDGET_MS: "1500"};
		expect(takePublisherDeadline(publisher, () => 400)?.remainingMs()).toBe(1100);
		expect(publisher).toEqual({CAIRN_PUBLISHER_LIFETIME_FD: "3"});
		expect(takePublisherDeadline({CAIRN_PUBLISHER_LIFETIME_FD: "3"})).toBeUndefined();
		const interactive: NodeJS.ProcessEnv = {CAIRN_PUBLISHER_BUDGET_MS: "0"};
		expect(takePublisherDeadline(interactive)).toBeUndefined();
		expect(interactive).toEqual({CAIRN_PUBLISHER_BUDGET_MS: "0"});
	});

	it.each(["", "1.5", "-1", "01", "1e3", " 5", "9007199254740993"])("refuses a malformed budget %j", (raw) => {
		expect(() => takePublisherDeadline({CAIRN_PUBLISHER_LIFETIME_FD: "3", CAIRN_PUBLISHER_BUDGET_MS: raw})).toThrow(RangeError);
	});

	it("reaches create_handoff from the environment, and deadline-named tool arguments are ignored", async () => {
		const deadlineArguments = {...HANDOFF_ARGUMENTS, deadline: 0, deadline_ms: 0, budget_ms: 0, remaining_ms: 0};
		await callTool("create_handoff", deadlineArguments);
		expect(createHandoffMock.mock.calls[0]?.[0]).not.toHaveProperty("deadline");
		await callTool("create_handoff", deadlineArguments, {CAIRN_PUBLISHER_LIFETIME_FD: "3", CAIRN_PUBLISHER_BUDGET_MS: "3600000"});
		const request = createHandoffMock.mock.calls[1]?.[0] as {deadline?: {remainingMs(): number}} | undefined;
		expect(request?.deadline?.remainingMs()).toBeGreaterThan(3_600_000 - performance.now() - 1);
		expect(Object.keys(request ?? {})).not.toEqual(expect.arrayContaining(["deadline_ms", "budget_ms", "remaining_ms"]));
	});
});
