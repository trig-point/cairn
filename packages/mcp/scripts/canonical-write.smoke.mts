#!/usr/bin/env node
/*
 * Smoke (a): the built bundle on the canonical machine runs aidb_write through its own publisher.
 * The Cairn config names this node canonical; the publisher config names this host canonical over
 * a scratch authoring root. A warm reader must find the directly published document.
 * Usage: node scripts/canonical-write.smoke.mts (after `node build.mjs`)
 */
import assert from "node:assert/strict";
import {createHash} from "node:crypto";
import {access, mkdir, readFile, rm, writeFile} from "node:fs/promises";
import {dirname, join} from "node:path";

import {cairnConfig} from "../test/support.mts";
import {bundlePath, connectBundle, createHostReadRelay, report, scratchPublisher} from "./smoke-support.mts";

const RELATIVE_PATH = "_global/personal/cairn/2026-09-23-cai-1903-canonical-smoke-notes.md";

const publisher = await scratchPublisher("canonical-smoke");
const relay = await createHostReadRelay();
const configHome = join(publisher.directory, "config-home");
await mkdir(join(configHome, "cairn"), {recursive: true});
await writeFile(join(configHome, "cairn", "config.json"), JSON.stringify({
	...cairnConfig({
		nodeId: "mac",
		canonicalNodeId: "mac",
		sidecarPort: 8420,
		connectorStateRoot: relay.stateRoot,
		corpusPublisher: relay.corpusPublisher,
	}),
	paths: {sessionRoot: join(publisher.directory, "sessions"), corpusRoot: join(publisher.directory, "corpus-snapshots")},
}), "utf8");
report("BUNDLE", bundlePath);
report("CAIRN CONFIG", {daemonNodeId: "mac", canonicalNodeId: "mac"});

const environment = {
	PATH: process.env.PATH ?? "",
	HOME: publisher.directory,
	XDG_CONFIG_HOME: configHome,
	...publisher.environment,
};
await relay.startReader(environment);
const client = await connectBundle(environment);
const reader = await connectBundle(environment);
try {
	const result = await client.callTool({
		name: "aidb_write",
		arguments: {
			relative_path: RELATIVE_PATH,
			content: "# CAI-1903 canonical smoke\n\n## Summary\n\nStaged by the cairn bundle's own publisher on the canonical machine.\n",
			source: "mcp:cai-1903-smoke",
		},
	});
	report("TOOL RESULT", result);
	const staged = join(publisher.authoringRoot, "_inbox", RELATIVE_PATH);
	const bytes = await readFile(staged);
	report("STAGED FILE", staged);
	report("STAGED SHA256", createHash("sha256").update(bytes).digest("hex"));
	report("STAGED CONTENT", bytes.toString("utf8"));
	assert.equal(result.isError, undefined);
	assert.match(JSON.stringify(result.content), /Staged to _inbox/);
	await assert.rejects(access(join(publisher.authoringRoot, RELATIVE_PATH)), {code: "ENOENT"});
	if (process.platform !== "win32") {
		const directPath = "_global/personal/cairn/2026-09-23-direct-smoke-notes.md";
		const phrase = "juniper-astronomy-4362";
		const search = async () => JSON.stringify((await reader.callTool({
			name: "aidb_search", arguments: {query: phrase, regex: true},
		})).content);
		await mkdir(dirname(join(publisher.authoringRoot, directPath)), {recursive: true});
		assert.match(await search(), /No matches/);
		await writeFile(join(publisher.directory, "corpus-publish-policy.json"), JSON.stringify({
			version: 1, authoringRoot: publisher.authoringRoot, approvalRequired: false,
		}), {mode: 0o600});
		const direct = await client.callTool({name: "aidb_write", arguments: {
			relative_path: directPath, content: `# Direct publication\n\n## Summary\n\n${phrase}\n`,
			source: "mcp:direct-smoke",
		}});
		assert.equal(direct.isError, undefined);
		assert.match(JSON.stringify(direct.content), /Published to /);
		assert.match(await readFile(join(publisher.authoringRoot, directPath), "utf8"), /source: mcp:direct-smoke/);
		await assert.rejects(access(join(publisher.authoringRoot, "_inbox", directPath)), {code: "ENOENT"});
		const deadline = AbortSignal.timeout(15_000);
		let hits = await search();
		while (!hits.includes(directPath)) {
			deadline.throwIfAborted();
			hits = await search();
		}
		report("DIRECT RECEIPT", direct.content);
		report("WARM SEARCH HIT", hits);
	}
	report("RESULT", "PASS");
} finally {
	await Promise.all([client.close(), reader.close()]);
	await relay.close();
	await rm(publisher.directory, {recursive: true, force: true});
}
