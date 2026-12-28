import assert from "node:assert/strict";
import {test} from "node:test";

import {AGENT_ROLES} from "@cairn/contract";
import {GUIDES} from "@cairn/contract/guides";
import {Client} from "@modelcontextprotocol/sdk/client/index.js";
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
		const read = await client.callTool({name: "guide_read", arguments: {name: "ask"}});
		assert.deepEqual(read.content, [{type: "text", text: GUIDES[0].text}], role);
		const unknown = await client.callTool({name: "guide_read", arguments: {name: "nothing"}});
		assert.equal(unknown.isError, true, role);
		await client.close();
		await server.close();
	}
});
