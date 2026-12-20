/** The model independently predicts root selection across config, canonical and snapshot states,
 * explicit overrides and configured authoring trees. */
import assert from "node:assert/strict";
import {mkdir, mkdtemp, realpath, stat, symlink, writeFile} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {test} from "node:test";

import {CorpusReadRefusedError, ReadError} from "@cairn/corpus-core/errors";

import {resolveReadRoot} from "../src/read-root.ts";
import {cairnConfig} from "./support.mts";

const SENTINEL = "sentinel7f3e9a1c5b2d4e6f8a0b1c2d3e4f5a6b";

async function snapshotCorpusHome(): Promise<string> {
	const corpusHome = await mkdtemp(join(tmpdir(), "cairn-mcp-model-corpus-"));
	const snapshotDirectory = join(corpusHome, "snapshots", "0123456789abcdef0123456789abcdef01234567");
	await mkdir(snapshotDirectory, {recursive: true});
	if (process.platform === "win32") {
		await writeFile(join(corpusHome, "current.json"), JSON.stringify({snapshot: snapshotDirectory, commit: "0123456789abcdef0123456789abcdef01234567"}), "utf8");
	} else {
		await symlink(snapshotDirectory, join(corpusHome, "current"), "dir");
	}
	return corpusHome;
}

function configWithSecret(options: Parameters<typeof cairnConfig>[0]): Record<string, unknown> {
	const config = cairnConfig(options);
	return {...config, sidecar: {...(config.sidecar as Record<string, unknown>), authToken: `${SENTINEL}-auth-token`}};
}

type ConfigState = "absent" | "directory" | "empty" | "truncated" | "invalid" | "loads";
type Canonical = "unnamed" | "this-machine" | "another-machine";
type AidbRootState = "unset" | "valid" | "missing" | "file" | "snapshot-store";
type ModelState = {config: ConfigState; canonical: Canonical; snapshot: boolean; aidbRoot: AidbRootState; configuredTree: boolean};
type Expected = {kind: "refused"; code: string} | {kind: "served"; root: string; source: string};
// The served authoring roots are link-resolved, so the fixture records each root as the filesystem resolves it.
type Fixture = {corpusHome: string; realAuthoringTree: string; realAidbRoot: string | undefined; configRoot: string; environment: Record<string, string>};

/** Written from the requirement rather than the resolver: the reading every state must produce. */
function expectedReading(state: ModelState, fixture: Fixture): Expected {
	const refused = (code: string): Expected => ({kind: "refused", code});
	if (state.config === "absent") return refused("CONFIG_MISSING");
	if (state.config === "directory") return refused("CONFIG_UNREADABLE");
	if (state.config === "empty" || state.config === "truncated") return refused("CONFIG_MALFORMED");
	if (state.config === "invalid") return refused("CONFIG_INVALID");
	if (state.canonical === "unnamed") return refused("NO_CORPUS");
	if (state.canonical === "another-machine") {
		return refused("AUTHORING_ROOT_INVALID");
	}
	if (state.aidbRoot === "unset") {
		return state.configuredTree ? {kind: "served", root: fixture.realAuthoringTree, source: "canonical-authoring"} : refused("AUTHORING_ROOT_INVALID");
	}
	if (state.aidbRoot === "valid" && fixture.realAidbRoot !== undefined) {
		return {kind: "served", root: fixture.realAidbRoot, source: "canonical-authoring (AIDB_ROOT)"};
	}
	return refused("AUTHORING_ROOT_INVALID");
}

function allStates(): ModelState[] {
	const configs: ConfigState[] = ["absent", "directory", "empty", "truncated", "invalid", "loads"];
	const canonicals: Canonical[] = ["unnamed", "this-machine", "another-machine"];
	const aidbRoots: AidbRootState[] = ["unset", "valid", "missing", "file", "snapshot-store"];
	return configs.flatMap((config) =>
		canonicals.flatMap((canonical) =>
			[true, false].flatMap((snapshot) =>
				aidbRoots.flatMap((aidbRoot) => [true, false].map((configuredTree) => ({config, canonical, snapshot, aidbRoot, configuredTree}))),
			),
		),
	);
}

async function writeConfigState(configFile: string, state: ConfigState, loads: Record<string, unknown>): Promise<void> {
	const contents: Record<ConfigState, string | undefined> = {
		absent: undefined,
		directory: undefined,
		empty: "",
		truncated: JSON.stringify(loads).slice(0, 200),
		invalid: JSON.stringify({...loads, lease: {ttlMilliseconds: SENTINEL}}),
		loads: JSON.stringify(loads),
	};
	if (state === "directory") await mkdir(configFile);
	const text = contents[state];
	if (text !== undefined) await writeFile(configFile, text, "utf8");
}

async function buildFixture(state: ModelState): Promise<Fixture> {
	const home = await mkdtemp(join(tmpdir(), `cairn-mcp-model-home-${SENTINEL}-`));
	const authoringTree = join(home, "authoring");
	if (state.configuredTree) await mkdir(authoringTree, {recursive: true});
	const corpusHome = state.snapshot ? await snapshotCorpusHome() : await mkdtemp(join(tmpdir(), "cairn-mcp-model-corpus-"));
	const scratch = await mkdtemp(join(tmpdir(), `cairn-mcp-model-aidb-${SENTINEL}-`));
	const aidbRoot = {
		unset: undefined,
		valid: scratch,
		missing: join(scratch, "missing"),
		file: join(scratch, "file"),
		"snapshot-store": join(corpusHome, "snapshots"),
	}[state.aidbRoot];
	if (state.aidbRoot === "file") await writeFile(join(scratch, "file"), "", "utf8");
	if (state.aidbRoot === "snapshot-store") await mkdir(join(corpusHome, "snapshots"), {recursive: true});

	const nodes = {
		unnamed: {nodeId: "canonical-node"},
		"this-machine": {nodeId: "canonical-node", canonicalNodeId: "canonical-node"},
		"another-machine": {nodeId: "member-node", canonicalNodeId: "canonical-node"},
	}[state.canonical];
	const configRoot = await mkdtemp(join(tmpdir(), `cairn-mcp-model-config-${SENTINEL}-`));
	await mkdir(join(configRoot, "cairn"), {recursive: true});
	await writeConfigState(join(configRoot, "cairn", "config.json"), state.config, configWithSecret({...nodes, sidecarPort: 8420, corpusRoot: corpusHome, authoringRoot: authoringTree}));

	const environment: Record<string, string> = {HOME: home, XDG_CONFIG_HOME: configRoot};
	if (aidbRoot !== undefined) environment.AIDB_ROOT = aidbRoot;
	const realAuthoringTree = join(await realpath(home), "authoring");
	const realAidbRoot = state.aidbRoot === "valid" ? await realpath(scratch) : undefined;
	return {corpusHome, realAuthoringTree, realAidbRoot, configRoot, environment};
}

async function compareReading(state: ModelState): Promise<void> {
	const fixture = await buildFixture(state);
	const expected = expectedReading(state, fixture);
	const label = JSON.stringify(state);
	let selection: Awaited<ReturnType<typeof resolveReadRoot>>;
	try {
		selection = await resolveReadRoot(fixture.environment);
	} catch (error) {
		assert.ok(error instanceof ReadError, `${label}: ${String(error)}`);
		const code = error instanceof CorpusReadRefusedError ? error.reason : error.code;
		assert.deepEqual({kind: "refused", code}, expected, `${label}: ${error.message}`);
		assert.equal(error.message.includes(SENTINEL), false, `${label}: ${error.message}`);
		assert.equal(error.message.includes(fixture.configRoot), false, `${label}: ${error.message}`);
		return;
	}
	const {rootIdentity, ...visibleSelection} = selection;
	assert.deepEqual({kind: "served", ...visibleSelection}, expected, label);
	const {dev, ino} = await stat(selection.root, {bigint: true});
	assert.deepEqual(rootIdentity, {dev, ino}, label);
}

void test("model comparison: every config state selects the canonical authoring tree or refuses a local read", async () => {
	const states = allStates();
	assert.equal(states.length, 6 * 3 * 2 * 5 * 2);
	for (const state of states) await compareReading(state);
});
