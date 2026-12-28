import assert from "node:assert/strict";
import {mkdtemp, rm} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {test} from "node:test";
import {fileURLToPath} from "node:url";

import {AGENT_ROLES} from "@cairn/contract";
import {agentInstructions, guideList, GUIDES} from "@cairn/contract/guides";
import {Client} from "@modelcontextprotocol/sdk/client/index.js";
import {StdioClientTransport} from "@modelcontextprotocol/sdk/client/stdio.js";
import {InMemoryTransport} from "@modelcontextprotocol/sdk/inMemory.js";
import {McpServer} from "@modelcontextprotocol/sdk/server/mcp.js";

import {registerGuideTool} from "../src/guide-tool.ts";
import {createToolRegistrar} from "../src/tool-registrar.ts";

void test("guide_read serves every role the guide it names, read-only", async () => {
	for (const role of AGENT_ROLES) {
		const server = new McpServer({name: "guide-test", version: "1"});
		registerGuideTool(createToolRegistrar(server, {CAIRN_AGENT_KIND: role}));
		const client = new Client({name: "guide-test", version: "1"});
		const [near, far] = InMemoryTransport.createLinkedPair();
		await server.connect(far);
		await client.connect(near);
		const {tools} = await client.listTools();
		assert.equal(tools.find((tool) => tool.name === "guide_read")?.annotations?.readOnlyHint, true, role);
		assert.ok(tools.find((tool) => tool.name === "guide_read")?.description?.endsWith(`\n${guideList()}`), role);
		for (const {name, text} of GUIDES) {
			const read = await client.callTool({name: "guide_read", arguments: {name}});
			assert.deepEqual(read.content, [{type: "text", text}], `${role} ${name}`);
		}
		const unknown = await client.callTool({name: "guide_read", arguments: {name: "nothing"}});
		assert.equal(unknown.isError, true, role);
		await client.close();
		await server.close();
	}
});

void test("the built server sends an agent the start text and the publishing child none", async (context) => {
	const home = await mkdtemp(join(tmpdir(), "mcp-guides-"));
	context.after(() => rm(home, {recursive: true, force: true}));
	const environment = {HOME: home, USERPROFILE: home, XDG_CONFIG_HOME: join(home, "config"), XDG_STATE_HOME: join(home, "state"),
		PATH: process.env.PATH ?? "", CAIRN_DISABLE_DENSE: "1"};
	const started = async (extra: Record<string, string>) => {
		const client = new Client({name: "guide-test", version: "1"});
		context.after(() => client.close());
		await client.connect(new StdioClientTransport({command: process.execPath, args: [fileURLToPath(new URL("../dist/server.mjs", import.meta.url))],
			env: {...environment, ...extra}, stderr: "ignore"}));
		return client.getInstructions();
	};
	assert.equal(await started({}), agentInstructions());
	assert.equal(await started({CAIRN_PUBLISHER_LIFETIME_FD: "3"}), undefined);
});
