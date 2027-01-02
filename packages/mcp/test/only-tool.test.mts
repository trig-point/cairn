import assert from "node:assert/strict";
import {mkdtemp, rm} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {test} from "node:test";
import {fileURLToPath} from "node:url";

import type {CorpusReadLocalReply, CorpusReadLocalRequest} from "@cairn/contract/fleet";
import {Client} from "@modelcontextprotocol/sdk/client/index.js";
import {StdioClientTransport} from "@modelcontextprotocol/sdk/client/stdio.js";

import {parseOnlyToolArg} from "../src/tool-registrar.ts";
import {cairnConfig, configHome, fakeRelay} from "./support.mts";

const SERVER_BUNDLE = fileURLToPath(new URL("../dist/server.mjs", import.meta.url));

void test("--only-tool=index_status lists only index_status and refuses other tools even under env -i", async (context) => {
	const seen: string[] = [];
	const relay = await fakeRelay<CorpusReadLocalRequest, CorpusReadLocalReply>((request) => {
		seen.push(request.type);
		return {relay: 1, type: `${request.type}.reply`, requestId: request.requestId, result: {
			outcome: "answered", isError: false, text: "engine: bm25\ndocs: 1",
		}};
	});
	context.after(() => relay.close());
	const scratch = await mkdtemp(join(tmpdir(), "mcp-only-tool-"));
	context.after(() => rm(scratch, {recursive: true, force: true}));
	const config = await configHome(cairnConfig({
		nodeId: "member", canonicalNodeId: "host", sidecarPort: 8420, connectorStateRoot: relay.stateRoot,
	}));
	context.after(() => rm(config.XDG_CONFIG_HOME, {recursive: true, force: true}));
	const env = {
		PATH: process.env.PATH ?? "", HOME: scratch, USERPROFILE: scratch,
		XDG_CONFIG_HOME: config.XDG_CONFIG_HOME, CAIRN_DISABLE_DENSE: "1",
	};
	const launch = process.platform === "win32"
		? {command: process.execPath, args: [SERVER_BUNDLE, "--only-tool=index_status"]}
		: {
			command: "/usr/bin/env",
			args: [
				"-i", `HOME=${scratch}`, `XDG_CONFIG_HOME=${config.XDG_CONFIG_HOME}`,
				"CAIRN_DISABLE_DENSE=1", process.execPath, SERVER_BUNDLE, "--only-tool=index_status",
			],
		};
	const transport = new StdioClientTransport({...launch, env, stderr: "pipe"});
	transport.stderr?.on("data", () => undefined);
	const client = new Client({name: "only-tool-test", version: "1"});
	context.after(() => client.close());
	await client.connect(transport);
	assert.deepEqual((await client.listTools()).tools.map((tool) => tool.name), ["index_status"]);
	for (const blocked of [
		{name: "aidb_get", arguments: {relative_path: "note.md"}},
		{name: "guide_read", arguments: {name: "lane"}},
	]) {
		const reply = await client.callTool(blocked);
		assert.equal(reply.isError, true, JSON.stringify(reply));
		assert.match(JSON.stringify(reply.content), /not found/iu);
	}
	assert.deepEqual(seen, []);
	const status = await client.callTool({name: "index_status", arguments: {}});
	assert.notEqual(status.isError, true, JSON.stringify(status));
	assert.match(JSON.stringify(status.content), /engine: bm25/u);
	assert.throws(() => parseOnlyToolArg(["--only-tool=aidb_write"]), /Unsupported --only-tool/u);
	assert.throws(() => parseOnlyToolArg(["--only-tool"]), /Unsupported --only-tool/u);
});
