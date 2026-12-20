import assert from "node:assert/strict";
import {copyFile, link, mkdtemp, rm, symlink, unlink, writeFile} from "node:fs/promises";
import {tmpdir} from "node:os";
import {dirname, join} from "node:path";
import {test} from "node:test";
import {fileURLToPath} from "node:url";

import type {CorpusReadLocalReply, CorpusReadLocalRequest, CorpusRelayLocalReply, CorpusRelayLocalRequest} from "@cairn/contract/fleet";
import {buildMemberInstallConfig} from "@cairn/contract/install-config";
import {Client} from "@modelcontextprotocol/sdk/client/index.js";
import {StdioClientTransport} from "@modelcontextprotocol/sdk/client/stdio.js";

import {cairnConfig, configHome, fakeRelay, LOOPBACK_HOST, publishedBundle} from "./support.mts";

function written(request: CorpusRelayLocalRequest, stagedRelativePath = "_inbox/probe.md"): CorpusRelayLocalReply {
	return {relay: 1, operationId: request.operationId, sent: true, result: {
		outcome: "written", written: {kind: "write", stagedRelativePath, promotesTo: "probe.md", bytesWritten: 5, contentSha256: "a".repeat(64), writeResult: {}, updateResult: null, handoffResult: null},
	}};
}

void test("a member's join origin links live relay results and omits URLs from staged and error replies", async context => {
	const browserOrigin = `https://${["browser", "example", "test"].join(".")}`;
	let phase: "staged" | "live" | "error" = "staged";
	const relay = await fakeRelay<CorpusRelayLocalRequest | CorpusReadLocalRequest, CorpusRelayLocalReply | CorpusReadLocalReply>(request => {
		if ("requestId" in request) return {relay: 1, type: `${request.type}.reply`, requestId: request.requestId, result: {
			outcome: "answered", isError: phase !== "live", text: phase === "live" ? "Published probe" : "[NOT_FOUND] probe.md",
		}};
		if (phase === "error") return {relay: 1, operationId: request.operationId, sent: true, result: {outcome: "error", code: "internal", message: "Write refused"}};
		return written(request, phase === "live" ? "probe.md" : "_inbox/probe.md");
	});
	context.after(() => relay.close());
	const scratch = await mkdtemp(join(tmpdir(), "mcp-member-origin-"));
	context.after(() => rm(scratch, {recursive: true, force: true}));
	const environment = {HOME: scratch, USERPROFILE: scratch, PATH: process.env.PATH ?? "", CAIRN_DISABLE_DENSE: "1"};
	const config = buildMemberInstallConfig({nodeId: "member", uplinkUrl: `ws://${LOOPBACK_HOST}:4200/connector`, environment, repositoryRoot: scratch, nodeProgram: process.execPath, connectorLabel: "fixture", browserOrigin});
	assert.ok(config.connector);
	config.connector.paths.stateRoot = relay.stateRoot;
	config.corpus = {...config.corpus, canonicalNodeId: "canonical", writeTimeoutMilliseconds: 2_000};
	const home = await configHome(config);
	context.after(() => rm(home.XDG_CONFIG_HOME, {recursive: true, force: true}));
	const client = new Client({name: "mcp-member-origin-test", version: "1"});
	const transport = new StdioClientTransport({command: process.execPath, args: [fileURLToPath(new URL("../dist/server.mjs", import.meta.url))], env: {...environment, XDG_CONFIG_HOME: home.XDG_CONFIG_HOME}, stderr: "pipe"});
	transport.stderr?.on("data", () => undefined);
	context.after(() => client.close());
	await client.connect(transport);
	const write = () => client.callTool({name: "aidb_write", arguments: {relative_path: "probe.md", content: "probe"}});
	const get = (relative_path = "probe.md") => client.callTool({name: "aidb_get", arguments: {relative_path}});
	const staged = await write();
	assert.notEqual(staged.isError, true, JSON.stringify(staged));
	assert.partialDeepStrictEqual(staged.structuredContent, {stagedRelativePath: "_inbox/probe.md"});
	assert.equal(Object.hasOwn(staged, "url"), false);
	phase = "live";
	const url = `${browserOrigin}/corpus?relativePath=probe.md`;
	const live = await write();
	assert.partialDeepStrictEqual(live.structuredContent, {stagedRelativePath: "probe.md"});
	assert.equal(live.url, url);
	assert.deepEqual((live.content as unknown[]).at(-1), {type: "text", text: `Corpus: ${url}`});
	const linkedPath = new URL(live.url).searchParams.get("relativePath");
	assert.ok(linkedPath);
	assert.deepEqual(await get(linkedPath), {url, content: [{type: "text", text: "Published probe"}, {type: "text", text: `Corpus: ${url}`}]});
	for (const invalidOrigin of [undefined, "invalid", browserOrigin.replace("https:", "http:")]) {
		await writeFile(home.configPath, JSON.stringify({...config, connector: {...config.connector, uplink: {...config.connector.uplink, browserOrigin: invalidOrigin}}}));
		assert.deepEqual(await get(), {content: [{type: "text", text: "Published probe"}]});
	}
	await writeFile(home.configPath, JSON.stringify(config));
	phase = "error";
	for (const result of [await write(), await get()]) {
		assert.equal(result.isError, true, JSON.stringify(result));
		assert.equal(Object.hasOwn(result, "url"), false);
		assert.doesNotMatch(JSON.stringify(result.content), /\/corpus\?relativePath=/u);
	}
});

void test("one attached MCP child survives relay loss, recovery and bundle publication", async (context) => {
	let drop = false;
	const relay = await fakeRelay(request => drop ? "close" : written(request));
	context.after(() => relay.close());
	const scratch = await mkdtemp(join(tmpdir(), "mcp-lifetime-"));
	const published = new URL("../dist/server.mjs", import.meta.url);
	const bundleName = await publishedBundle(dirname(fileURLToPath(published)));
	const loadedPath = join(scratch, bundleName);
	const entryPath = join(scratch, "server.mjs");
	await copyFile(new URL(bundleName, published), loadedPath);
	const publish = (target: string) => process.platform === "win32" ? link(target, entryPath) : symlink(target, entryPath);
	await publish(loadedPath);
	const config = await configHome(cairnConfig({nodeId: "member", canonicalNodeId: "canonical", sidecarPort: 8420, connectorStateRoot: relay.stateRoot}));
	const transport = new StdioClientTransport({command: process.execPath, args: [entryPath], env: {
		PATH: process.env.PATH ?? "", HOME: scratch, USERPROFILE: scratch, XDG_CONFIG_HOME: config.XDG_CONFIG_HOME, CAIRN_DISABLE_DENSE: "1",
	}, stderr: "pipe"});
	const client = new Client({name: "mcp-lifetime-test", version: "1"});
	let requestNumber = 0;
	const write = () => client.callTool({name: "aidb_write", arguments: {relative_path: "probe.md", content: "probe", operation_id: `lifetime:operation-${String(++requestNumber)}`}});
	const assertWritten = async (): Promise<void> => {
		const result = await write();
		assert.notEqual(result.isError, true);
		assert.deepEqual(result.structuredContent, {
			type: "corpus.written", kind: "write", stagedRelativePath: "_inbox/probe.md", promotesTo: "probe.md",
			bytesWritten: 5, contentSha256: "a".repeat(64), writeResult: {}, updateResult: null, handoffResult: null,
			operationId: `lifetime:operation-${String(requestNumber)}`,
		});
	};
	try {
		await client.connect(transport);
		const originalPid = transport.pid;
		const originalServer = client.getServerVersion();
		assert.ok(originalPid !== null);
		assert.ok(originalServer?.version);
		assert.ok(transport.stderr);
		let stderr = "";
		transport.stderr.on("data", chunk => {stderr += String(chunk);});
		const stderrClosed = new Promise<void>(resolve => transport.stderr!.once("close", resolve));
		await assertWritten();
		context.diagnostic("Control: an attached client completed the initial forwarded call");
		drop = true;
		assert.match(JSON.stringify(await write()), /delivery-unconfirmed/u);
		assert.equal(relay.requests.length, 2);
		context.diagnostic("Control: the mid-call drop settled without resending");
		await relay.stop();
		assert.match(JSON.stringify(await write()), /connector-relay-down/u);
		assert.match(JSON.stringify(await write()), /connector-relay-down/u);
		assert.equal(relay.requests.length, 2);
		context.diagnostic("Control: two already-down calls settled without reaching the relay");
		drop = false;
		await relay.start();
		await assertWritten();
		assert.equal(relay.requests.length, 3);
		context.diagnostic("Control: the same client completed the first call after relay recovery");
		await unlink(entryPath);
		await assertWritten();
		context.diagnostic("Control: an unresolved bundle entry did not close the client");
		await symlink(entryPath, entryPath, process.platform === "win32" ? "junction" : "file");
		await assertWritten();
		context.diagnostic("Control: a cyclic bundle entry did not close the client");
		await rm(entryPath, {recursive: true});
		await publish(loadedPath);
		await assertWritten();
		context.diagnostic("Control: resetting the bundle entry restored the current identity");
		await unlink(entryPath);
		const nextBundle = join(scratch, "server-published.mjs");
		await copyFile(loadedPath, nextBundle);
		await publish(nextBundle);
		await assertWritten();
		context.diagnostic("Regression: a new bundle entry was published and the first response arrived");
		await assertWritten();
		await assertWritten();
		assert.equal(transport.pid, originalPid);
		assert.deepEqual(client.getServerVersion(), originalServer);
		assert.equal(relay.requests.length, 9);
		await client.close();
		await stderrClosed;
		context.diagnostic(JSON.stringify({event: "warning-control", stderr}));
		const warning = "[cairn-mcp] Cairn was updated. Run /mcp to reconnect.";
		assert.deepEqual(stderr.split("\n").filter(line => line === warning), [warning], stderr);
	} finally {
		await client.close();
		await rm(scratch, {recursive: true, force: true});
		await rm(dirname(config.configPath), {recursive: true, force: true});
	}
});
