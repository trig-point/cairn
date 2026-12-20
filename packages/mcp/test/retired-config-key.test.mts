import assert from "node:assert/strict";
import {once} from "node:events";
import {mkdir, mkdtemp, symlink, writeFile} from "node:fs/promises";
import {tmpdir} from "node:os";
import {dirname, join, resolve} from "node:path";
import {after, test} from "node:test";
import {fileURLToPath} from "node:url";

import {Client} from "@modelcontextprotocol/sdk/client/index.js";
import {StdioClientTransport} from "@modelcontextprotocol/sdk/client/stdio.js";
import type {CorpusReadLocalRequest, CorpusReadLocalReply} from "@cairn/contract/fleet";

import {cairnConfig, configHome, fakeRelay, fakeSidecar} from "./support.mts";

// The built host, because the once-per-process warning holds only if both call sites share one bundle.
const SERVER_PATH = resolve(dirname(fileURLToPath(import.meta.url)), "..", "dist", "server.mjs");
const DOC_PATH = "_global/personal/fixture/2026-09-27-retired-key-fixture.md";
const STORE_PATH_SENTINEL = "sentinel-store-path-3b9d41";

// The publication axis still asks the sidecar; nothing on it answers a write.
const sidecar = await fakeSidecar(() => undefined);
after(() => sidecar.close());
const relay = await fakeRelay<CorpusReadLocalRequest, CorpusReadLocalReply>((request) => ({
	relay: 1,
	type: "connector.corpus.read.reply",
	requestId: request.requestId,
	result: {outcome: "answered", isError: false, text: "host-marker-8812\nread root: canonical-authoring"},
}));
after(() => relay.close());

/** A non-canonical machine's corpus home: one snapshot and the platform's current pointer. */
async function snapshotCorpusHome(marker: string): Promise<string> {
	const corpusHome = await mkdtemp(join(tmpdir(), "cairn-mcp-corpus-home-"));
	const commit = "0123456789abcdef0123456789abcdef01234567";
	const snapshotDirectory = join(corpusHome, "snapshots", commit);
	const docPath = join(snapshotDirectory, DOC_PATH);
	await mkdir(dirname(docPath), {recursive: true});
	await writeFile(docPath, `---\ntitle: "Retired key fixture"\n---\n# Retired key fixture\n${marker}\n`, "utf8");
	if (process.platform === "win32") {
		await writeFile(join(corpusHome, "current.json"), JSON.stringify({snapshot: snapshotDirectory, commit}), "utf8");
	} else {
		await symlink(snapshotDirectory, join(corpusHome, "current"), "dir");
	}
	return corpusHome;
}

async function startServer(marker: string): Promise<{client: Client; configPath: string; stderr: () => Promise<string>}> {
	const corpusHome = await snapshotCorpusHome(marker);
	const home = await mkdtemp(join(tmpdir(), "cairn-mcp-home-"));
	const scratch = await mkdtemp(join(tmpdir(), "cairn-mcp-host-cache-"));
	const config = await configHome({
		...cairnConfig({nodeId: "gpu-box", canonicalNodeId: "mac", sidecarPort: sidecar.port, corpusRoot: corpusHome, connectorStateRoot: relay.stateRoot}),
		agentRuntimeCredentials: {storePath: STORE_PATH_SENTINEL},
	});
	const transport = new StdioClientTransport({
		command: process.execPath,
		args: [SERVER_PATH],
		env: {
			PATH: process.env.PATH ?? "",
			HOME: home,
			USERPROFILE: home,
			XDG_CONFIG_HOME: config.XDG_CONFIG_HOME,
			CAIRN_DISABLE_DENSE: "1",
			CAIRN_VEC_DB: join(scratch, "vec.db"),
			CAIRN_FASTEMBED_CACHE: join(scratch, "fastembed"),
		},
		stderr: "pipe",
	});
	const stderrStream = transport.stderr;
	assert.ok(stderrStream, "the transport exposes no stderr");
	let collected = "";
	const stderrEnded = once(stderrStream, "end");
	stderrStream.on("data", (chunk: Buffer) => {
		collected += chunk.toString("utf8");
	});
	const client = new Client({name: "retired-config-key-test", version: "0"});
	await client.connect(transport);
	return {
		client,
		configPath: config.configPath,
		stderr: async () => {
			await client.close();
			await stderrEnded;
			return collected;
		},
	};
}

async function readDoc(client: Client): Promise<{isError: boolean; text: string}> {
	const result = await client.callTool({name: "aidb_get", arguments: {relative_path: DOC_PATH}});
	const content = result.content as {type: string; text?: string}[];
	return {isError: result.isError === true, text: content.map((part) => part.text ?? "").join("\n")};
}

void test("a member whose config still names agentRuntimeCredentials reads the host without a snapshot fallback", async () => {
	const server = await startServer("snapshot-marker-8812");
	try {
		const result = await readDoc(server.client);
		assert.equal(result.isError, false, result.text);
		assert.equal(result.text, "host-marker-8812\nread root: canonical-authoring");
	} finally {
		await server.stderr();
	}
});
