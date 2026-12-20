/*
 * CAI-2065: the read serves the directory the authoring check verified. A link retargeted between
 * the check and the read must not carry the read into the snapshot store.
 */
import assert from "node:assert/strict";
import {mkdir, mkdtemp, rename, rm, symlink, writeFile} from "node:fs/promises";
import {tmpdir} from "node:os";
import {dirname, join} from "node:path";
import {test} from "node:test";

import {clearCorpusCache} from "@cairn/corpus-core/corpus";
import {getDoc} from "@cairn/corpus-core/read";

import {resolveReadRoot} from "../src/read-root.ts";
import {cairnConfig, configHome} from "./support.mts";

const DOC_PATH = "_global/personal/fixture/2026-09-27-link-swap-fixture.md";
const SNAPSHOT_COMMIT = "89abcdef0123456789abcdef0123456789abcdef";

async function writeDoc(root: string, marker: string): Promise<void> {
	const docPath = join(root, DOC_PATH);
	await mkdir(dirname(docPath), {recursive: true});
	await writeFile(docPath, `---\ntitle: "Link swap fixture"\n---\n# Link swap fixture\n${marker}\n`, "utf8");
}

// Windows cannot rename over an existing junction.
async function retarget(link: string, target: string): Promise<void> {
	const staged = `${link}.next`;
	await symlink(target, staged, process.platform === "win32" ? "junction" : "dir");
	if (process.platform === "win32") await rm(link, {recursive: true});
	await rename(staged, link);
}

async function canonicalFixture(): Promise<{authoring: string; snapshot: string; config: Awaited<ReturnType<typeof configHome>>}> {
	const authoring = await mkdtemp(join(tmpdir(), "cairn-mcp-link-swap-authoring-"));
	await writeDoc(authoring, "authoring-marker-4417");
	const corpusHome = await mkdtemp(join(tmpdir(), "cairn-mcp-link-swap-corpus-"));
	const snapshot = join(corpusHome, "snapshots", SNAPSHOT_COMMIT);
	await writeDoc(snapshot, "snapshot-marker-should-not-appear");
	const config = await configHome(cairnConfig({nodeId: "canonical-node", canonicalNodeId: "canonical-node", sidecarPort: 8420, corpusRoot: corpusHome}));
	return {authoring, snapshot, config};
}

async function readThroughSelection(root: string): Promise<string> {
	clearCorpusCache();
	const doc = await getDoc({relativePath: DOC_PATH, corpus: {aidbRoot: root}});
	return doc.content;
}

void test("an AIDB_ROOT link retargeted into the snapshot store after resolution still reads the verified authoring tree", async () => {
	const {authoring, snapshot, config} = await canonicalFixture();
	const link = join(await mkdtemp(join(tmpdir(), "cairn-mcp-link-swap-links-")), "aidb-root");
	await symlink(authoring, link, process.platform === "win32" ? "junction" : "dir");
	const home = await mkdtemp(join(tmpdir(), "cairn-mcp-home-"));

	const selection = await resolveReadRoot({HOME: home, XDG_CONFIG_HOME: config.XDG_CONFIG_HOME, AIDB_ROOT: link});
	assert.equal(selection.source, "canonical-authoring (AIDB_ROOT)");
	await retarget(link, snapshot);
	const content = await readThroughSelection(selection.root);

	assert.match(content, /authoring-marker-4417/u);
	assert.doesNotMatch(content, /snapshot-marker-should-not-appear/u);
});
