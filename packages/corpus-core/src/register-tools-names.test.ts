/*
 * The launcher hides CORPUS_MCP_TOOL_NAMES on every other corpus-capable server, so the list must be
 * exactly what the host registers: a missing name leaves a duplicate tool visible to a lane (CAI-2070).
 */
import {mkdtempSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";

import {CORPUS_MCP_TOOL_NAMES} from "@cairn/contract";
import {Client} from "@modelcontextprotocol/sdk/client/index.js";
import {InMemoryTransport} from "@modelcontextprotocol/sdk/inMemory.js";
import {McpServer} from "@modelcontextprotocol/sdk/server/mcp.js";
import {afterEach, beforeEach, expect, it} from "vitest";

import {registerCorpusTools} from "./register-tools.ts";

let client: Client | undefined;

beforeEach(() => {
	process.env.AIDB_ROOT = mkdtempSync(join(tmpdir(), "cairn-tool-names-root-"));
	process.env.CAIRN_DISABLE_DENSE = "1";
});

afterEach(async () => {
	await client?.close();
	client = undefined;
	delete process.env.AIDB_ROOT;
	delete process.env.CAIRN_DISABLE_DENSE;
});

it("CORPUS_MCP_TOOL_NAMES is exactly the set of tools registerCorpusTools registers", async () => {
	const server = new McpServer({name: "cairn-aidb", version: "0.0.0+test"});
	registerCorpusTools(server, {buildHash: "test", buildTime: "test", resolveReadRoot: () => Promise.reject(new Error("listing reads nothing"))});
	const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
	client = new Client({name: "tool-names-test", version: "1"});
	await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);

	const listed = (await client.listTools()).tools.map((tool) => tool.name).sort();

	expect(listed).toEqual([...CORPUS_MCP_TOOL_NAMES].sort());
});
