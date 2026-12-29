import assert from "node:assert/strict";
import {mkdir, mkdtemp, readdir, symlink, writeFile} from "node:fs/promises";
import {tmpdir} from "node:os";
import {dirname, join, resolve} from "node:path";
import {test} from "node:test";
import {fileURLToPath} from "node:url";

import {Client} from "@modelcontextprotocol/sdk/client/index.js";
import {StdioClientTransport} from "@modelcontextprotocol/sdk/client/stdio.js";

import {CORPUS_READ_TOOL_NAMES} from "@cairn/contract";
import type {CorpusReadLocalRequest, CorpusReadLocalReply} from "@cairn/contract/fleet";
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
): Promise<{isError: boolean; text: string}> {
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
		stderr: "ignore",
	});
	const client = new Client({name: "read-root-test", version: "0"});
	await client.connect(transport);
	try {
		const result = await client.callTool({name, arguments: toolArguments});
		const content = result.content as {type: string; text?: string}[];
		return {isError: result.isError === true, text: content.map((part) => part.text ?? "").join("\n")};
	} finally {
		await client.close();
	}
}

const callAidbGet = (environment: Record<string, string>) => callTool("aidb_get", environment);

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
				assert.deepEqual(await callTool(name, {HOME: home, USERPROFILE: home, XDG_CONFIG_HOME: config.XDG_CONFIG_HOME}, READ_ARGUMENTS.get(name) ?? {}),
					{isError: fail, text: `host:${name}\nread root: canonical-authoring`});
			}
		}
		fail = true;
		const kinds = await callTool("aidb_conventions", {HOME: home, USERPROFILE: home, XDG_CONFIG_HOME: config.XDG_CONFIG_HOME}, {});
		assert.equal(kinds.isError, false, kinds.text);
		assert.match(kinds.text, /orchestration-report/u);
		assert.deepEqual(relay.requests.map((request) => request.tool), hostReads.flatMap((name) => [name, name]));
		const authoringRoot = await mkdtemp(join(tmpdir(), "member-read-host-"));
		await writeDoc(authoringRoot, "canonical-local-marker");
		const localConfig = await configHome(cairnConfig({nodeId: "canonical-node", canonicalNodeId: "canonical-node", sidecarPort: 8420, corpusRoot: corpusHome, authoringRoot}));
		for (const name of CORPUS_READ_TOOL_NAMES) {
			const result = await callTool(name, {HOME: home, USERPROFILE: home, XDG_CONFIG_HOME: localConfig.XDG_CONFIG_HOME}, READ_ARGUMENTS.get(name) ?? {});
			assert.doesNotMatch(result.text, /host:|snapshot-marker|connector-relay/u);
			if (name === "aidb_get") assert.match(result.text, /canonical-local-marker/u);
		}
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
		const result = await callAidbGet({HOME: home, USERPROFILE: home, XDG_CONFIG_HOME: configRoot, AIDB_ROOT: aidbRoot});
		assertRefusal(result, "AUTHORING_ROOT_INVALID");
		assert.doesNotMatch(result.text, /snapshot-marker-should-not-appear/u);
	}
});
