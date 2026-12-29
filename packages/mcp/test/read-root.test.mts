import assert from "node:assert/strict";
import {mkdir, mkdtemp, readdir, symlink, writeFile} from "node:fs/promises";
import {hostname, tmpdir} from "node:os";
import {dirname, join, resolve} from "node:path";
import {test} from "node:test";
import {fileURLToPath} from "node:url";

import {Client} from "@modelcontextprotocol/sdk/client/index.js";
import {StdioClientTransport} from "@modelcontextprotocol/sdk/client/stdio.js";

import {CORPUS_READ_TOOL_NAMES, CORPUS_READER_MCP_CLIENT_NAME, SUGGEST_TOPICS_INTERNAL_READ} from "@cairn/contract";
import {aidbWrite, PENDING_TOPIC_SUGGESTIONS_LINE} from "@cairn/corpus-core";
import {createHostReadRelay} from "../scripts/smoke-support.mts";
import {
	CORPUS_MEMBER_READ_DEADLINE_MS,
	CORPUS_READER_WAIT_MS,
	CORPUS_RELAY_READINESS_WAIT_MS,
	CORPUS_RELAY_REPLY_MARGIN_MS,
	type CorpusReadLocalReply,
	type CorpusReadLocalRequest,
} from "@cairn/contract/fleet";
import {READ_RELAY_MIN_TIMEOUT_MILLISECONDS, resolveReadRoute} from "../src/read-root.ts";
import {cairnConfig, configHome, fakeRelay} from "./support.mts";

// The built host, so the read runs through the same bundle a codex lane starts.
const SERVER_PATH = resolve(dirname(fileURLToPath(import.meta.url)), "..", "dist", "server.mjs");
const DOC_PATH = "_global/personal/fixture/2026-09-24-read-root-fixture.md";
// Planted in config values, config locations and AIDB_ROOT paths; no refusal may repeat it.
const SENTINEL = "sentinel7f3e9a1c5b2d4e6f8a0b1c2d3e4f5a6b";

async function writeDoc(root: string, marker: string): Promise<void> {
	const docPath = join(root, DOC_PATH);
	await mkdir(dirname(docPath), {recursive: true});
	await writeFile(docPath, `---\ntitle: "Read root fixture"\n---\n# Read root fixture\n${marker}\n`, "utf8");
}

/** A corpus home as the installer leaves it: one snapshot and the platform's current pointer. */
async function snapshotCorpusHome(marker: string): Promise<string> {
	const corpusHome = await mkdtemp(join(tmpdir(), "cairn-mcp-corpus-home-"));
	const commit = "0123456789abcdef0123456789abcdef01234567";
	const snapshotDirectory = join(corpusHome, "snapshots", commit);
	await writeDoc(snapshotDirectory, marker);
	if (process.platform === "win32") {
		await writeFile(join(corpusHome, "current.json"), JSON.stringify({snapshot: snapshotDirectory, commit}), "utf8");
	} else {
		await symlink(snapshotDirectory, join(corpusHome, "current"), "dir");
	}
	return corpusHome;
}

/** A config home whose cairn/config.json holds exactly `contents`, under a path carrying the sentinel. */
async function rawConfigHome(contents: string): Promise<string> {
	const home = await mkdtemp(join(tmpdir(), `cairn-mcp-config-${SENTINEL}-`));
	await mkdir(join(home, "cairn"), {recursive: true});
	await writeFile(join(home, "cairn", "config.json"), contents, "utf8");
	return home;
}

function configWithSecret(options: Parameters<typeof cairnConfig>[0]): Record<string, unknown> {
	const config = cairnConfig(options);
	return {...config, sidecar: {...(config.sidecar as Record<string, unknown>), authToken: `${SENTINEL}-auth-token`}};
}

async function callTool(
	name: string,
	environment: Record<string, string>,
	toolArguments: Record<string, unknown> = name === "aidb_get" ? {relative_path: DOC_PATH} : {},
	clientName = "read-root-test",
): Promise<{isError: boolean; text: string; stderr: string}> {
	const scratch = await mkdtemp(join(tmpdir(), "cairn-mcp-host-cache-"));
	const transport = new StdioClientTransport({
		command: process.execPath,
		args: [SERVER_PATH],
		env: {
			PATH: process.env.PATH ?? "",
			CAIRN_DISABLE_DENSE: "1",
			CAIRN_VEC_DB: join(scratch, "vec.db"),
			CAIRN_FASTEMBED_CACHE: join(scratch, "fastembed"),
			...environment,
		},
		stderr: "pipe",
	});
	let stderr = "";
	const stderrClosed = transport.stderr
		? new Promise<void>((resolveClosed) => { transport.stderr!.once("close", () => resolveClosed()); })
		: Promise.resolve();
	transport.stderr?.on("data", (chunk: Buffer) => { stderr += chunk.toString("utf8"); });
	const client = new Client({name: clientName, version: "0"});
	await client.connect(transport);
	let result: Awaited<ReturnType<Client["callTool"]>>;
	try {
		result = await client.callTool({name, arguments: toolArguments});
	} finally {
		await client.close();
		await stderrClosed;
	}
	const content = result.content as {type: string; text?: string}[];
	return {isError: result.isError === true, text: content.map((part) => part.text ?? "").join("\n"), stderr};
}

const callAidbGet = (environment: Record<string, string>, clientName?: string) =>
	callTool("aidb_get", environment, {relative_path: DOC_PATH}, clientName);

async function emptyHome(): Promise<string> {
	return mkdtemp(join(tmpdir(), `cairn-mcp-home-${SENTINEL}-`));
}

function assertRefusal(result: {isError: boolean; text: string}, reason: string): void {
	assert.equal(result.isError, true, result.text);
	assert.match(result.text, /\[READ_ROOT_REFUSED\]/u);
	assert.match(result.text, new RegExp(reason, "u"));
	assert.doesNotMatch(result.text, /read root:/u);
	assert.equal(result.text.includes(SENTINEL), false, result.text);
	assertNotNoCorpus(result);
}

// A broken config is a fault to fix, so it must never read as the no-corpus state a new install starts in.
function assertNotNoCorpus(result: {text: string}): void {
	assert.doesNotMatch(result.text, /NO_CORPUS|No corpus is configured/u);
}

function assertNoCorpus(result: {isError: boolean; text: string}): void {
	assert.equal(result.isError, true, result.text);
	assert.match(result.text, /^\[NO_CORPUS\] No corpus is configured for this Cairn deployment\./u);
	assert.match(result.text, /`cairn corpus init`/u);
	assert.match(result.text, /installed host.*private empty repository.*write deploy key/u);
	assert.doesNotMatch(result.text, /READ_ROOT_REFUSED|CORPUS_WRITE_REFUSED|read root:/u);
	assert.equal(result.text.includes(SENTINEL), false, result.text);
}

const READ_ARGUMENTS = new Map<string, Record<string, unknown>>(Object.entries({
	aidb_backlinks: {relative_path: DOC_PATH}, aidb_get: {relative_path: DOC_PATH}, aidb_graph: {doc: DOC_PATH},
	aidb_search: {query: "fixture"}, aidb_recurrence: {query: "fixture"}, aidb_disposition_lookup: {dedupe_key: "fixture"},
	aidb_find_duplicates: {relative_path: DOC_PATH}, aidb_suggest_labels: {relative_path: DOC_PATH},
	knowledge_read: {topic: {name: "Raft"}},
}));

void test("the member reads preserve host answers and errors without reading a snapshot; conventions are answered locally", async () => {
	const hostReads = CORPUS_READ_TOOL_NAMES.filter((name) => name !== "aidb_conventions");
	assert.equal(hostReads.length, 12);
	const corpusHome = await snapshotCorpusHome("snapshot-marker-4471");
	const home = await mkdtemp(join(tmpdir(), "cairn-mcp-home-"));
	let fail = false;
	const relay = await fakeRelay<CorpusReadLocalRequest, CorpusReadLocalReply>((request) => ({relay: 1,
		type: "connector.corpus.read.reply", requestId: request.requestId,
		result: {outcome: "answered", isError: fail, text: `host:${request.tool}\nread root: canonical-authoring`}}));
	try {
		const config = await configHome(cairnConfig({nodeId: "member-node", canonicalNodeId: "canonical-node", sidecarPort: 8420, corpusRoot: corpusHome, connectorStateRoot: relay.stateRoot}));
		for (const name of hostReads) {
			for (fail of [false, true]) {
				const answer = await callTool(name, {HOME: home, USERPROFILE: home, XDG_CONFIG_HOME: config.XDG_CONFIG_HOME}, READ_ARGUMENTS.get(name) ?? {});
				assert.equal(answer.isError, fail, answer.text);
				if (name === "index_status") {
					assert.match(answer.text, /^build: \S+ @ \S+\nhost:index_status\nread root: canonical-authoring$/u);
				} else {
					assert.equal(answer.text, `host:${name}\nread root: canonical-authoring`);
				}
			}
		}
		fail = true;
		const kinds = await callTool("aidb_conventions", {HOME: home, USERPROFILE: home, XDG_CONFIG_HOME: config.XDG_CONFIG_HOME}, {});
		assert.equal(kinds.isError, false, kinds.text);
		assert.match(kinds.text, /orchestration-report/u);
		assert.deepEqual(relay.requests.map((request) => request.tool), hostReads.flatMap((name) => [name, name]));
	} finally { await relay.close(); }
});

void test("ordinary host clients forward reads through the connector relay while the reader and publisher read locally", async () => {
	const hostReads = CORPUS_READ_TOOL_NAMES.filter((name) => name !== "aidb_conventions");
	const corpusHome = await snapshotCorpusHome("snapshot-marker-host-relay");
	const authoringRoot = await mkdtemp(join(tmpdir(), "canonical-host-relay-"));
	await writeDoc(authoringRoot, "canonical-local-marker");
	const home = await mkdtemp(join(tmpdir(), "cairn-mcp-home-"));
	const relay = await fakeRelay<CorpusReadLocalRequest, CorpusReadLocalReply>((request) => ({
		relay: 1,
		type: "connector.corpus.read.reply",
		requestId: request.requestId,
		result: {outcome: "answered", isError: false, text: `relayed:${request.tool}\nread root: canonical-authoring`},
	}));
	try {
		const config = await configHome(cairnConfig({
			nodeId: "canonical-node",
			canonicalNodeId: "canonical-node",
			sidecarPort: 8420,
			corpusRoot: corpusHome,
			authoringRoot,
			connectorStateRoot: relay.stateRoot,
			corpusPublisher: {nodePath: process.execPath, serverPath: SERVER_PATH},
		}));
		const baseEnvironment = {HOME: home, USERPROFILE: home, XDG_CONFIG_HOME: config.XDG_CONFIG_HOME};
		for (const name of hostReads) {
			const answer = await callTool(name, baseEnvironment, READ_ARGUMENTS.get(name) ?? {});
			assert.equal(answer.isError, false, answer.text);
			if (name === "index_status") {
				assert.match(answer.text, /^build: \S+ @ \S+\nrelayed:index_status\nread root: canonical-authoring$/u);
			} else {
				assert.equal(answer.text, `relayed:${name}\nread root: canonical-authoring`);
			}
			assert.doesNotMatch(answer.stderr, /\[cairn-mcp search\]|\[cairn-mcp\] search:/u);
		}
		const conventions = await callTool("aidb_conventions", baseEnvironment, {});
		assert.equal(conventions.isError, false, conventions.text);
		assert.match(conventions.text, /orchestration-report/u);
		assert.deepEqual(relay.requests.map((request) => request.tool), hostReads);
		assert.ok(relay.requests.every((request) => request.canonicalNodeId === "canonical-node"));

		// The connector's reader and publisher keep reading locally and never forward through the relay.
		const beforeLocalCount = relay.requests.length;
		for (const [clientName, extraEnvironment] of [
			[CORPUS_READER_MCP_CLIENT_NAME, {}],
			["cairn-connector", {CAIRN_PUBLISHER_LIFETIME_FD: "3"}],
		] as const) {
			const localRead = await callAidbGet({...baseEnvironment, ...extraEnvironment}, clientName);
			assert.equal(localRead.isError, false, localRead.text);
			assert.match(localRead.text, /canonical-local-marker/u);
			assert.doesNotMatch(localRead.text, /relayed:/u);
		}
		assert.equal(relay.requests.length, beforeLocalCount);
	} finally { await relay.close(); }
});

void test("each host outage answers its named status without loading an index, while local writes still work", async () => {
	const corpusHome = await snapshotCorpusHome("snapshot-marker-outage");
	const authoringRoot = await mkdtemp(join(tmpdir(), "canonical-host-outage-"));
	await writeDoc(authoringRoot, "outage-local-secret-marker");
	const home = await mkdtemp(join(tmpdir(), "cairn-mcp-home-"));
	const publisherConfig = join(home, "publisher.json");
	await writeFile(publisherConfig, JSON.stringify({
		corpusHome,
		remoteUrl: "file:///unused-outage-remote",
		fetchIntervalMinutes: 5,
		freshnessWindowMinutes: 15,
		canonical: {host: hostname().split(".")[0], authoringRoot},
	}), "utf8");

	const assertNoLocalIndex = (result: {isError: boolean; text: string; stderr: string}, expectedCode: RegExp) => {
		assert.equal(result.isError, true, result.text);
		assert.match(result.text, expectedCode);
		assert.doesNotMatch(result.text, /outage-local-secret-marker|Read root fixture/u);
		assert.doesNotMatch(result.stderr, /\[cairn-mcp search\]|\[cairn-mcp\] search:/u);
	};

	// 1. Host without a reader in its connector's configuration refuses by name without reading locally.
	const relay = await fakeRelay<CorpusReadLocalRequest, CorpusReadLocalReply>((request) => ({
		relay: 1,
		type: "connector.corpus.read.reply",
		requestId: request.requestId,
		result: {outcome: "refused", refusal: "host-corpus-restarting", message: "Corpus reader on canonical-node is restarting"},
	}));
	try {
		const noReaderConfig = await configHome(cairnConfig({
			nodeId: "canonical-node",
			canonicalNodeId: "canonical-node",
			sidecarPort: 8420,
			corpusRoot: corpusHome,
			authoringRoot,
			connectorStateRoot: relay.stateRoot,
		}));
		assertNoLocalIndex(
			await callTool("aidb_search", {HOME: home, USERPROFILE: home, XDG_CONFIG_HOME: noReaderConfig.XDG_CONFIG_HOME}, {query: "outage-local-secret-marker"}),
			/^\[config-invalid\] .*no corpus reader configured/u,
		);
		assert.equal(relay.requests.length, 0);

		// 2. Reading process restarting returns host-corpus-restarting without reading locally.
		const hostConfig = await configHome(cairnConfig({
			nodeId: "canonical-node",
			canonicalNodeId: "canonical-node",
			sidecarPort: 8420,
			corpusRoot: corpusHome,
			authoringRoot,
			connectorStateRoot: relay.stateRoot,
			corpusPublisher: {nodePath: process.execPath, serverPath: SERVER_PATH},
		}));
		const hostEnvironment = {
			HOME: home,
			USERPROFILE: home,
			XDG_CONFIG_HOME: hostConfig.XDG_CONFIG_HOME,
			AIDB_CORPUS_CONFIG: publisherConfig,
		};
		assertNoLocalIndex(
			await callTool("aidb_search", hostEnvironment, {query: "outage-local-secret-marker"}),
			/^\[host-corpus-restarting\] Corpus reader on canonical-node is restarting$/u,
		);

		// 3. Connector stopped returns connector-relay-down without reading locally, while local writes still work.
		await relay.stop();
		assertNoLocalIndex(
			await callTool("aidb_search", hostEnvironment, {query: "outage-local-secret-marker"}),
			/^\[connector-relay-down\] The connector on canonical-node is not running\. Nothing was sent\.$/u,
		);
		const outageWriteStart = performance.now();
		const writeDuringOutage = await callTool("aidb_write", hostEnvironment, {
			relative_path: "_global/personal/fixture/2026-12-29-outage-write-notes.md",
			content: "---\ntitle: \"Outage write\"\ntopics: [fixture]\n---\n# Outage write\nWritten while connector is stopped.\n",
			source: "read-root-test",
		});
		assert.equal(writeDuringOutage.isError, false, writeDuringOutage.text);
		assert.ok(writeDuringOutage.text.includes(PENDING_TOPIC_SUGGESTIONS_LINE), writeDuringOutage.text);
		assert.ok(performance.now() - outageWriteStart < 4_500, "write during connector outage did not retry for 15 s");
		assert.ok((await readdir(join(authoringRoot, "_inbox", "_global", "personal", "fixture"))).includes("2026-12-29-outage-write-notes.md"));
	} finally { await relay.close(); }
});

void test("a config copied from the canonical machine never reads a member snapshot or authoring tree", async () => {
	for (const snapshotPresent of [true, false]) {
		const corpusHome = snapshotPresent
			? await snapshotCorpusHome("copied-config-snapshot-marker")
			: await mkdtemp(join(tmpdir(), "cairn-mcp-empty-corpus-home-"));
		const home = await mkdtemp(join(tmpdir(), "cairn-mcp-home-"));
		await writeDoc(join(home, "Developer", "AIDB"), "authoring-marker-should-not-appear");
		const override = await mkdtemp(join(tmpdir(), "cairn-mcp-aidb-root-"));
		await writeDoc(override, "authoring-marker-should-not-appear");
		// The canonical machine's config, unchanged except for this machine's own daemon node id.
		const config = await configHome(cairnConfig({nodeId: "member-node", canonicalNodeId: "canonical-node", sidecarPort: 8420, corpusRoot: corpusHome}));
		for (const withOverride of [false, true]) {
			const environment: Record<string, string> = {HOME: home, USERPROFILE: home, XDG_CONFIG_HOME: config.XDG_CONFIG_HOME};
			if (withOverride) environment.AIDB_ROOT = override;
			const result = await callAidbGet(environment);
			assert.doesNotMatch(result.text, /authoring-marker-should-not-appear|canonical-authoring/u);
			assert.equal(result.isError, true, result.text);
			assert.doesNotMatch(result.text, /copied-config-snapshot-marker/u);
		}
	}
});

void test("a missing config on a fleet machine refuses every read, even with AIDB_ROOT set, and the server stays up", async () => {
	const home = await emptyHome();
	await writeDoc(join(home, "Developer", "AIDB"), "authoring-marker-should-not-appear");
	const override = await mkdtemp(join(tmpdir(), `cairn-mcp-aidb-root-${SENTINEL}-`));
	await writeDoc(override, "authoring-marker-should-not-appear");
	const configRoot = await mkdtemp(join(tmpdir(), `cairn-mcp-no-config-${SENTINEL}-`));
	const environments: Record<string, string>[] = [
		{HOME: home, USERPROFILE: home, XDG_CONFIG_HOME: configRoot},
		{HOME: home, USERPROFILE: home, XDG_CONFIG_HOME: configRoot, AIDB_ROOT: override},
	];
	for (const environment of environments) {
		const read = await callAidbGet(environment);
		assertRefusal(read, "CONFIG_MISSING");
		assert.doesNotMatch(read.text, /authoring-marker-should-not-appear/u);
		const status = await callTool("index_status", environment);
		assertRefusal(status, "CONFIG_MISSING");
		assert.match(status.text, /^build: /u);
	}
});

void test("an invalid config refuses, naming the key but not its value", async () => {
	const home = await emptyHome();
	const invalid = {...configWithSecret({nodeId: "canonical-node", canonicalNodeId: "canonical-node", sidecarPort: 8420}), lease: {ttlMilliseconds: SENTINEL}};
	const configRoot = await rawConfigHome(JSON.stringify(invalid));
	const result = await callAidbGet({HOME: home, USERPROFILE: home, XDG_CONFIG_HOME: configRoot});
	assertRefusal(result, "CONFIG_INVALID");
	assert.match(result.text, /lease\.ttlMilliseconds/u);
});

void test("with no corpus configured, the write tools answer the same refusal and stage nothing", async () => {
	const home = await emptyHome();
	const authoringRoot = await mkdtemp(join(tmpdir(), "cairn-mcp-no-corpus-authoring-"));
	const configRoot = await rawConfigHome(JSON.stringify(configWithSecret({nodeId: "canonical-node", sidecarPort: 8420})));
	const environment = {HOME: home, USERPROFILE: home, XDG_CONFIG_HOME: configRoot, AIDB_ROOT: authoringRoot};
	const result = await callTool("aidb_write", environment, {
		relative_path: "_global/personal/fixture/2026-09-28-no-corpus-notes.md",
		content: "---\ntitle: \"No corpus\"\n---\n# No corpus\n",
		source: "read-root-test",
	});
	assertNoCorpus(result);
	assert.deepEqual(await readdir(authoringRoot), []);
});

// The no-corpus answer comes before any tree is chosen: a valid snapshot and a valid authoring tree are both here to be read.
void test("with no corpus configured, a read never touches the authoring tree or a snapshot", async () => {
	const corpusHome = await snapshotCorpusHome("snapshot-marker-should-not-appear");
	const home = await emptyHome();
	await writeDoc(join(home, "Developer", "AIDB"), "authoring-marker-should-not-appear");
	const override = await mkdtemp(join(tmpdir(), "cairn-mcp-no-corpus-override-"));
	await writeDoc(override, "authoring-marker-should-not-appear");
	const configRoot = await rawConfigHome(JSON.stringify(configWithSecret({nodeId: "canonical-node", sidecarPort: 8420, corpusRoot: corpusHome})));
	for (const aidbRoot of [undefined, override]) {
		const environment: Record<string, string> = {HOME: home, USERPROFILE: home, XDG_CONFIG_HOME: configRoot};
		if (aidbRoot !== undefined) environment.AIDB_ROOT = aidbRoot;
		const result = await callAidbGet(environment);
		assertNoCorpus(result);
		assert.doesNotMatch(result.text, /(?:authoring|snapshot)-marker-should-not-appear/u);
	}
});

void test("a broken config still refuses by its own name for reads and writes, never as no corpus", async () => {
	const home = await emptyHome();
	const invalid = {...configWithSecret({nodeId: "canonical-node", sidecarPort: 8420}), lease: {ttlMilliseconds: SENTINEL}};
	const brokenConfigs: [string, string][] = [["", "CONFIG_MALFORMED"], [JSON.stringify(invalid), "CONFIG_INVALID"]];
	for (const [contents, reason] of brokenConfigs) {
		const environment = {HOME: home, USERPROFILE: home, XDG_CONFIG_HOME: await rawConfigHome(contents)};
		assertRefusal(await callAidbGet(environment), reason);
		const write = await callTool("aidb_write", environment, {relative_path: "_global/personal/fixture/2026-09-28-broken.md", content: "# Broken\n"});
		assert.equal(write.isError, true, write.text);
		assert.match(write.text, /^\[config-invalid\]/u);
		assertNotNoCorpus(write);
	}
	const missingConfig = {HOME: home, USERPROFILE: home, XDG_CONFIG_HOME: await mkdtemp(join(tmpdir(), "cairn-mcp-no-config-"))};
	assertRefusal(await callAidbGet(missingConfig), "CONFIG_MISSING");
});

void test("AIDB_ROOT into the snapshot store, at a missing path, or at a regular file refuses AUTHORING_ROOT_INVALID", async () => {
	const corpusHome = await snapshotCorpusHome("snapshot-marker-should-not-appear");
	const home = await emptyHome();
	const configRoot = await rawConfigHome(JSON.stringify(configWithSecret({nodeId: "canonical-node", canonicalNodeId: "canonical-node", sidecarPort: 8420, corpusRoot: corpusHome})));
	const scratch = await mkdtemp(join(tmpdir(), `cairn-mcp-aidb-root-${SENTINEL}-`));
	const regularFile = join(scratch, "not-a-directory");
	await writeFile(regularFile, "", "utf8");
	const linkIntoSnapshots = join(scratch, "link-into-snapshots");
	await symlink(join(corpusHome, "snapshots"), linkIntoSnapshots, process.platform === "win32" ? "junction" : "dir");
	for (const aidbRoot of [corpusHome, join(corpusHome, "current"), linkIntoSnapshots, join(scratch, "missing"), regularFile]) {
		const result = await callAidbGet({HOME: home, USERPROFILE: home, XDG_CONFIG_HOME: configRoot, AIDB_ROOT: aidbRoot}, CORPUS_READER_MCP_CLIENT_NAME);
		assertRefusal(result, "AUTHORING_ROOT_INVALID");
		assert.doesNotMatch(result.text, /snapshot-marker-should-not-appear/u);
	}
});

void test("changing the config file between two reads in one server takes effect on the second read", async () => {
	const home = await emptyHome();
	const corpusHome = await snapshotCorpusHome("config-change-snapshot");
	const relayA = await fakeRelay<CorpusReadLocalRequest, CorpusReadLocalReply>((request) => ({
		relay: 1,
		type: "connector.corpus.read.reply",
		requestId: request.requestId,
		result: {outcome: "answered", isError: false, text: "from-relay-a"},
	}));
	const relayB = await fakeRelay<CorpusReadLocalRequest, CorpusReadLocalReply>((request) => ({
		relay: 1,
		type: "connector.corpus.read.reply",
		requestId: request.requestId,
		result: {outcome: "answered", isError: false, text: "from-relay-b"},
	}));
	const config = await configHome(cairnConfig({
		nodeId: "canonical-node",
		canonicalNodeId: "canonical-node",
		sidecarPort: 8420,
		corpusRoot: corpusHome,
		connectorStateRoot: relayA.stateRoot,
		corpusPublisher: {nodePath: process.execPath, serverPath: SERVER_PATH},
	}));
	const transport = new StdioClientTransport({
		command: process.execPath,
		args: [SERVER_PATH],
		env: {PATH: process.env.PATH ?? "", HOME: home, USERPROFILE: home, XDG_CONFIG_HOME: config.XDG_CONFIG_HOME, CAIRN_DISABLE_DENSE: "1"},
		stderr: "ignore",
	});
	const client = new Client({name: "config-change-test", version: "0"});
	await client.connect(transport);
	const readText = async () => {
		const reply = await client.callTool({name: "aidb_get", arguments: {relative_path: DOC_PATH}});
		const parts = reply.content as {type: string; text?: string}[];
		return {isError: reply.isError === true, text: parts.map((part) => part.text ?? "").join("\n")};
	};
	try {
		assert.deepEqual(await readText(), {isError: false, text: "from-relay-a"});
		await writeFile(config.configPath, JSON.stringify(cairnConfig({
			nodeId: "canonical-node",
			canonicalNodeId: "canonical-node",
			sidecarPort: 8420,
			corpusRoot: corpusHome,
			connectorStateRoot: relayB.stateRoot,
			corpusPublisher: {nodePath: process.execPath, serverPath: SERVER_PATH},
		})), "utf8");
		assert.deepEqual(await readText(), {isError: false, text: "from-relay-b"});
		await writeFile(config.configPath, JSON.stringify(cairnConfig({
			nodeId: "canonical-node",
			canonicalNodeId: "canonical-node",
			sidecarPort: 8420,
			corpusRoot: corpusHome,
			connectorStateRoot: relayB.stateRoot,
		})), "utf8");
		const refused = await readText();
		assert.equal(refused.isError, true, refused.text);
		assert.match(refused.text, /^\[config-invalid\] .*no corpus reader configured/u);
	} finally {
		await client.close();
		await relayA.close();
		await relayB.close();
	}
});

void test("the read relay timeout floor covers the longer readiness or reader-startup wait plus the read deadline", async () => {
	assert.equal(
		READ_RELAY_MIN_TIMEOUT_MILLISECONDS,
		Math.max(CORPUS_READER_WAIT_MS, CORPUS_RELAY_READINESS_WAIT_MS) + CORPUS_MEMBER_READ_DEADLINE_MS + CORPUS_RELAY_REPLY_MARGIN_MS,
	);
	assert.ok(READ_RELAY_MIN_TIMEOUT_MILLISECONDS > CORPUS_READER_WAIT_MS + CORPUS_MEMBER_READ_DEADLINE_MS);
	const home = await emptyHome();
	const corpusHome = await snapshotCorpusHome("timeout-floor-snapshot");
	const stateRoot = await mkdtemp(join(tmpdir(), "cairn-timeout-floor-state-"));
	const base = cairnConfig({
		nodeId: "canonical-node",
		canonicalNodeId: "canonical-node",
		sidecarPort: 8420,
		corpusRoot: corpusHome,
		connectorStateRoot: stateRoot,
		corpusPublisher: {nodePath: process.execPath, serverPath: SERVER_PATH},
	});
	// A short write timeout produces a smaller raw relay timeout than READ_RELAY_MIN_TIMEOUT_MILLISECONDS.
	const shortWrite = {...base, corpus: {...(base.corpus as Record<string, unknown>), writeTimeoutMilliseconds: 5_000}};
	const config = await configHome(shortWrite);
	const route = await resolveReadRoute({HOME: home, XDG_CONFIG_HOME: config.XDG_CONFIG_HOME});
	assert.equal(route.route, "forward");
	assert.equal(route.target.replyTimeoutMilliseconds, READ_RELAY_MIN_TIMEOUT_MILLISECONDS);
});

void test("a member write asks the warm reading process end to end through createHostReadRelay", async () => {
	const corpusHome = await snapshotCorpusHome("member-e2e-snapshot");
	const authoringRoot = await mkdtemp(join(tmpdir(), "member-e2e-authoring-"));
	await mkdir(join(authoringRoot, "_topics"), {recursive: true});
	await writeFile(join(authoringRoot, "_topics", "home.md"), "---\ntitle: Home\ndocs: []\ntickets: []\n---\n", "utf8");
	const home = await emptyHome();
	const publisherConfig = join(home, "publisher.json");
	await writeFile(publisherConfig, JSON.stringify({
		corpusHome,
		remoteUrl: "file:///unused-member-remote",
		fetchIntervalMinutes: 5,
		freshnessWindowMinutes: 15,
		canonical: {host: hostname().split(".")[0], authoringRoot},
	}), "utf8");
	const relay = await createHostReadRelay(async (writeRequest) => {
		if (writeRequest.payload.kind !== "write") throw new Error("expected write payload");
		const previousConfig = process.env.AIDB_CORPUS_CONFIG;
		const previousLock = process.env.CAIRN_CORPUS_WRITE_LOCK_DB;
		process.env.AIDB_CORPUS_CONFIG = publisherConfig;
		process.env.CAIRN_CORPUS_WRITE_LOCK_DB = join(home, "lock.db");
		try {
			const staged = await aidbWrite({
				relativePath: writeRequest.payload.relativePath,
				content: writeRequest.payload.content,
				source: "member-node",
				aidbRoot: authoringRoot,
			});
			return {
				relay: 1,
				operationId: writeRequest.operationId,
				sent: true,
				result: {
					outcome: "written",
					written: {
						kind: "write",
						stagedRelativePath: staged.stagedRelativePath,
						promotesTo: staged.promotesTo,
						bytesWritten: staged.bytesWritten,
						contentSha256: staged.contentSha256,
						writeResult: staged.topicWarning === undefined ? {} : {topicWarning: staged.topicWarning},
						updateResult: null,
						handoffResult: null,
					},
				},
			};
		} finally {
			if (previousConfig === undefined) delete process.env.AIDB_CORPUS_CONFIG;
			else process.env.AIDB_CORPUS_CONFIG = previousConfig;
			if (previousLock === undefined) delete process.env.CAIRN_CORPUS_WRITE_LOCK_DB;
			else process.env.CAIRN_CORPUS_WRITE_LOCK_DB = previousLock;
		}
	});
	try {
		const hostConfig = await configHome(cairnConfig({
			nodeId: "canonical-node",
			canonicalNodeId: "canonical-node",
			sidecarPort: 8420,
			corpusRoot: corpusHome,
			authoringRoot,
			connectorStateRoot: relay.stateRoot,
			corpusPublisher: relay.corpusPublisher,
		}));
		await relay.startReader({
			PATH: process.env.PATH ?? "",
			HOME: home,
			USERPROFILE: home,
			XDG_CONFIG_HOME: hostConfig.XDG_CONFIG_HOME,
			AIDB_ROOT: authoringRoot,
			CAIRN_DISABLE_DENSE: "1",
		});
		const memberConfig = await configHome(cairnConfig({
			nodeId: "member-node",
			canonicalNodeId: "canonical-node",
			sidecarPort: 8420,
			corpusRoot: corpusHome,
			connectorStateRoot: relay.stateRoot,
		}));
		const result = await callTool("aidb_write", {
			HOME: home,
			USERPROFILE: home,
			XDG_CONFIG_HOME: memberConfig.XDG_CONFIG_HOME,
		}, {
			relative_path: "_global/personal/fixture/2026-12-29-member-e2e-notes.md",
			content: "# Member E2E\n\nBody written from member.\n",
			source: "mcp:member",
		});
		assert.equal(result.isError, false, result.text);
		assert.match(result.text, /Staged to _inbox\/_global\/personal\/fixture\/2026-12-29-member-e2e-notes\.md/u);
		// Real reader answered (with CAIRN_DISABLE_DENSE=1 it reports embedder/index unavailable), replacing the placeholder.
		assert.doesNotMatch(result.text, new RegExp(PENDING_TOPIC_SUGGESTIONS_LINE.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&"), "u"));
		assert.match(result.text, /Ranked topic suggestions: unavailable\. Topic suggestions are unavailable because the embedder or dense index did not load\./u);
		assert.ok(result.text.includes("`home` | Home"), result.text);
		assert.equal(SUGGEST_TOPICS_INTERNAL_READ, "aidb_suggest_topics_for_content");
	} finally {
		await relay.close();
	}
});
