import assert from "node:assert/strict";
import {mkdtemp, readFile, rm} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {test} from "node:test";
import {fileURLToPath} from "node:url";

import {AGENT_ROLES, CAIRN_TOOLS, CORPUS_READER_MCP_CLIENT_NAME} from "@cairn/contract";
import {processReleaseBuild} from "@cairn/contract/config";
import {agentInstructions, guideList, GUIDES, guideWithVersion} from "@cairn/contract/guides";
import {registerCorpusTools} from "@cairn/corpus-core";
import {Client} from "@modelcontextprotocol/sdk/client/index.js";
import {StdioClientTransport} from "@modelcontextprotocol/sdk/client/stdio.js";
import {InMemoryTransport} from "@modelcontextprotocol/sdk/inMemory.js";
import {McpServer} from "@modelcontextprotocol/sdk/server/mcp.js";

import {registerGuideTool} from "../src/guide-tool.ts";
import {registerDirectorTools} from "../src/director-tools.ts";
import {createToolRegistrar} from "../src/tool-registrar.ts";

void test("the command page lists exactly the tools registered for agents and the corpus reader", async () => {
	const registered = new Set<string>();
	for (const name of ["command-reference-test", CORPUS_READER_MCP_CLIENT_NAME]) {
		const server = new McpServer({name: "command-reference-test", version: "1"});
		const registrar = createToolRegistrar(server, {});
		registerCorpusTools(server, {buildHash: "test", buildTime: "test", resolveReadRoot: () => Promise.reject(new Error("listing reads nothing"))});
		registerDirectorTools(registrar, {environment: {}});
		registerGuideTool(registrar);
		const client = new Client({name, version: "1"});
		const [near, far] = InMemoryTransport.createLinkedPair();
		await server.connect(far);
		await client.connect(near);
		for (const tool of (await client.listTools()).tools) registered.add(tool.name);
		await client.close();
		await server.close();
	}
	const page = await readFile(new URL("../../../docs/wiki/commands.md", import.meta.url), "utf8");
	const section = page.split("## MCP tools\n")[1]?.split("\n## Used by Cairn itself")[0];
	assert.ok(section);
	const names = section.split("\n").flatMap(line => /^\| `([^`]+)` \|/u.exec(line)?.[1] ?? []);
	const internal = page.split("## Used by Cairn itself\n")[1];
	assert.ok(internal);
	for (const line of internal.split("\n")) {
		const name = /^- `([^`]+)`:/u.exec(line)?.[1];
		if (name !== undefined && !name.startsWith("cairn ")) names.push(name);
	}
	assert.deepEqual(names.sort(), [...registered].sort());
	assert.deepEqual(Object.keys(CAIRN_TOOLS).sort(), [...registered].sort());
});

void test("the listed sessions match real tool registrations", async () => {
	const page = await readFile(new URL("../../../docs/wiki/commands.md", import.meta.url), "utf8");
	const section = page.split("## MCP tools\n")[1]?.split("\n## Used by Cairn itself")[0];
	assert.ok(section);
	const rows = section.split("\n").filter(line => line.startsWith("| `"));
	for (const role of [...AGENT_ROLES, "no role", "other role"] as const) {
		const environment = role === "no role" ? {} : {CAIRN_AGENT_KIND: role};
		const server = new McpServer({name: "visibility-test", version: "1"});
		const registrar = createToolRegistrar(server, environment);
		registerCorpusTools(server, {buildHash: "test", buildTime: "test", resolveReadRoot: () => Promise.reject(new Error("listing reads nothing"))});
		registerDirectorTools(registrar, {environment});
		registerGuideTool(registrar);
		const client = new Client({name: "visibility-test", version: "1"});
		const [near, far] = InMemoryTransport.createLinkedPair();
		await server.connect(far);
		await client.connect(near);
		try {
			const listed = new Set((await client.listTools()).tools.map(tool => tool.name));
			for (const row of rows) {
				const columns = row.split("|").map(column => column.trim());
				const name = columns[1]?.replaceAll("`", "");
				assert.ok(name);
				assert.equal(columns[4]?.split(", ").includes(role), listed.has(name), `${name}: ${role}`);
			}
		} finally {
			await client.close();
			await server.close();
		}
	}
});

void test("the director stop registration describes its full target scope", async () => {
	const server = new McpServer({name: "stop-description-test", version: "1"});
	registerDirectorTools(createToolRegistrar(server, {CAIRN_AGENT_KIND: "director"}), {environment: {}});
	const client = new Client({name: "stop-description-test", version: "1"});
	const [near, far] = InMemoryTransport.createLinkedPair();
	await server.connect(far);
	await client.connect(near);
	try {
		const tool = (await client.listTools()).tools.find(entry => entry.name === "director_agent_stop");
		assert.equal(tool?.title, "Stop an agent");
		assert.match(tool?.description ?? "", /Closes an agent's pane/u);
	} finally {
		await client.close();
		await server.close();
	}
});

void test("guide_read serves every role the guide it names with version and reread guidance, read-only", async () => {
	const build = processReleaseBuild();
	for (const role of AGENT_ROLES) {
		const server = new McpServer({name: "guide-test", version: "1"});
		registerGuideTool(createToolRegistrar(server, {CAIRN_AGENT_KIND: role}));
		const client = new Client({name: "guide-test", version: "1"});
		const [near, far] = InMemoryTransport.createLinkedPair();
		await server.connect(far);
		await client.connect(near);
		const {tools} = await client.listTools();
		const guideTool = tools.find((tool) => tool.name === "guide_read");
		assert.equal(guideTool?.annotations?.readOnlyHint, true, role);
		assert.ok(guideTool?.description?.includes("Read again after a restart or a shortened conversation"), role);
		assert.ok(guideTool?.description?.endsWith(`\n${guideList()}`), role);
		for (const guide of GUIDES) {
			const read = await client.callTool({name: "guide_read", arguments: {name: guide.name}});
			assert.deepEqual(read.content, [{type: "text", text: guideWithVersion(guide, build)}], `${role} ${guide.name}`);
		}
		const unknown = await client.callTool({name: "guide_read", arguments: {name: "nothing"}});
		assert.equal(unknown.isError, true, role);
		await client.close();
		await server.close();
	}
});

void test("guide_read ends with Cairn version unknown for unknown or unreadable builds and prints a real build", async () => {
	const commit = "d".repeat(40);
	const orchestrator = GUIDES.find((guide) => guide.name === "orchestrator");
	assert.ok(orchestrator);
	for (const [build, expected] of [["unknown", "Cairn version unknown"], ["unreadable", "Cairn version unknown"], [commit, `Cairn version ${commit}`]] as const) {
		const server = new McpServer({name: "guide-test", version: "1"});
		registerGuideTool(createToolRegistrar(server, {CAIRN_AGENT_KIND: "orchestrator"}), build);
		const client = new Client({name: "guide-test", version: "1"});
		const [near, far] = InMemoryTransport.createLinkedPair();
		await server.connect(far);
		await client.connect(near);
		const read = await client.callTool({name: "guide_read", arguments: {name: "orchestrator"}});
		assert.deepEqual(read.content, [{type: "text", text: `${orchestrator.text.trimEnd()}\n\n${expected}\n`}], build);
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
