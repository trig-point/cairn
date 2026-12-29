import assert from "node:assert/strict";
import {createHash} from "node:crypto";
import {appendFileSync} from "node:fs";
import {copyFile, link, lstat, mkdir, readFile, readdir, readlink, rename, rm, stat, symlink, writeFile} from "node:fs/promises";
import {join} from "node:path";
import {test, type TestContext} from "node:test";

import {CORPUS_READER_MCP_CLIENT_NAME, CORPUS_READER_MEMORY_META_KEY, corpusDocumentHref, typedCorpusDocumentSchema} from "@cairn/contract";
import type {CairnConfigInput} from "@cairn/contract/config";
import type {CorpusReadLocalReply, CorpusReadLocalRequest} from "@cairn/contract/fleet";
import {Client} from "@modelcontextprotocol/sdk/client/index.js";
import {StdioClientTransport} from "@modelcontextprotocol/sdk/client/stdio.js";

import {scratchPublisher} from "../scripts/smoke-support.mts";
import {cairnConfig, fakeRelay} from "./support.mts";

const SEED_PATH = "_global/personal/fixture/2026-10-14-canonical-notes.md";
const SEED_BODY = "# Canonical fixture\n\nOwned read marker cai2731-local-guard.\n";
const BROWSER_ORIGIN = `https://${["browser", "example", "test"].join(".")}`;

function observe(context: TestContext, event: Record<string, unknown>): void {
	const line = JSON.stringify(event);
	context.diagnostic(line);
	if (process.env.CAI2731_EVENTS_FILE) appendFileSync(process.env.CAI2731_EVENTS_FILE, line + "\n");
}

function handoffContent(): string {
	return "---\nConventionVersion: 3\nAuthor: Operator\nWritten: 2026-10-14\nBranch: main @ abc1234\nPR: n/a\nVerified: 2026-10-14\nExpires: 2026-11-14\nModality: ai-to-ai\nSupersedes: none\nSupersededBy: none\nAuthoritativeSrc: code\nDataClass: internal\n---\n# Handoff\n\nAgentRuntime: Tool=claude-code Model=fixture WorkingDir=/owned MCPServers=[] Skills=[] StateRestore=n/a\n\nOwned scratch handoff.\n";
}

function writerArguments(name: string, label: string): Record<string, unknown> {
	if (name === "aidb_write") return {relative_path: `_global/personal/fixture/2026-10-14-${label}-notes.md`, content: `# ${label}\nOwned scratch document.\n`};
	if (name === "aidb_update") return {relative_path: `_global/personal/fixture/2026-10-14-${label}-update-notes.md`, mode: "replace", content: `${SEED_BODY}\n${label} update.\n`};
	if (name === "aidb_propose_topic") return {slug: `cai2731-${label}`, title: `Owned ${label} topic`};
	if (name === "create_handoff") return {relative_path: `_global/personal/fixture/handoffs/2026-10-14-${label}-handoff.md`, content: handoffContent(), scope: "repo", summary: label};
	if (name === "knowledge_record") return {
		subject: {kind: "topic", topic: {name: `Consensus ${label}`, new_topic_confirmed: true}},
		event: "attested", level: "follows", evidence: "I can follow a consensus protocol.",
		context: {kind: "conversation-session", reference: "codex:staleness-test-session"},
	};
	throw new Error(`unexpected writer: ${name}`);
}

async function corpusBytes(root: string, relativePath = ""): Promise<Record<string, string>> {
	const files = Object.create(null) as Record<string, string>;
	for (const entry of await readdir(join(root, relativePath), {withFileTypes: true})) {
		const childPath = join(relativePath, entry.name);
		if (entry.isDirectory()) Object.assign(files, await corpusBytes(root, childPath));
		else files[childPath] = (await readFile(join(root, childPath))).toString("base64");
	}
	return files;
}

function corpusHashes(files: Record<string, string>): Record<string, string> {
	return Object.fromEntries(Object.entries(files).map(([path, bytes]) => [path, createHash("sha256").update(Buffer.from(bytes, "base64")).digest("hex")]));
}

async function fixture(context: TestContext, publication: "symlink" | "hardlink", browserOrigin?: string, clientName = "stale-local-write-test") {
	const publisher = await scratchPublisher("cai2731-local-write");
	const runtime = join(publisher.directory, "runtime");
	await mkdir(runtime);
	const sourceEntry = new URL("../dist/server.mjs", import.meta.url);
	const sourceIdentity = await stat(sourceEntry, {bigint: true});
	let bundleName: string | undefined;
	if ((await lstat(sourceEntry)).isSymbolicLink()) bundleName = await readlink(sourceEntry);
	else {
		for (const name of await readdir(new URL("../dist/", import.meta.url))) {
			if (!name.startsWith("server-") || !name.endsWith(".mjs")) continue;
			const candidate = await stat(new URL(`../dist/${name}`, import.meta.url), {bigint: true});
			if (candidate.dev === sourceIdentity.dev && candidate.ino === sourceIdentity.ino) bundleName = name;
		}
	}
	assert.ok(bundleName, "the stable entry must retain its named bundle");
	const loadedPath = join(runtime, bundleName);
	await copyFile(new URL(bundleName, sourceEntry), loadedPath);
	const entryPath = join(runtime, "server.mjs");
	const linkEntry = (target: string, destination: string) => publication === "hardlink" ? link(join(runtime, target), destination) : symlink(target, destination);
	await linkEntry(bundleName, entryPath);
	const configHome = join(publisher.directory, "config-home");
	await mkdir(join(configHome, "cairn"), {recursive: true});
	const configPath = join(configHome, "cairn", "config.json");
	await mkdir(join(publisher.authoringRoot, "_global", "personal", "fixture"), {recursive: true});
	await writeFile(join(publisher.authoringRoot, SEED_PATH), SEED_BODY);
	for (const label of ["current", "first-stale", "later-stale"]) {
		await writeFile(join(publisher.authoringRoot, `_global/personal/fixture/2026-10-14-${label}-update-notes.md`), SEED_BODY);
	}
	let readerClient: Client | undefined;
	let relay: Awaited<ReturnType<typeof fakeRelay<CorpusReadLocalRequest, CorpusReadLocalReply>>> | undefined;
	if (clientName !== CORPUS_READER_MCP_CLIENT_NAME) {
		// Stand in for the host connector relay so ordinary host clients forward reads to a real reader child.
		relay = await fakeRelay<CorpusReadLocalRequest, CorpusReadLocalReply>(async (request) => {
			const result = await readerClient!.callTool({name: request.tool, arguments: {...request.arguments}});
			const parts = Array.isArray(result.content) ? result.content as {type?: unknown; text?: unknown}[] : [];
			const text = parts.filter((part) => part.type === "text" && typeof part.text === "string").map((part) => part.text as string).join("\n");
			return {
				relay: 1,
				type: "connector.corpus.read.reply",
				requestId: request.requestId,
				result: {
					outcome: "answered",
					isError: result.isError === true,
					text,
					...(result.structuredContent !== undefined ? {structuredContent: result.structuredContent as never} : {}),
				},
			};
		});
	}
	const config = cairnConfig({
		nodeId: "canonical",
		canonicalNodeId: "canonical",
		sidecarPort: 8420,
		corpusRoot: join(publisher.directory, "corpus-home"),
		...(relay === undefined ? {} : {
			connectorStateRoot: relay.stateRoot,
			corpusPublisher: {nodePath: process.execPath, serverPath: entryPath},
		}),
		browserOrigin,
	});
	await writeFile(configPath, JSON.stringify(config));
	if (relay !== undefined) {
		const readerTransport = new StdioClientTransport({
			command: process.execPath,
			args: [entryPath],
			env: {PATH: process.env.PATH ?? "", XDG_CONFIG_HOME: configHome, ...publisher.environment},
			stderr: "ignore",
		});
		readerClient = new Client({name: CORPUS_READER_MCP_CLIENT_NAME, version: "1"});
		await readerClient.connect(readerTransport);
	}
	const transport = new StdioClientTransport({command: process.execPath, args: [entryPath], env: {PATH: process.env.PATH ?? "", XDG_CONFIG_HOME: configHome, ...publisher.environment}, stderr: "pipe"});
	const client = new Client({name: clientName, version: "1"});
	let stderr = "";
	assert.ok(transport.stderr);
	transport.stderr.on("data", chunk => {stderr += String(chunk);});
	const stderrClosed = new Promise<void>(resolve => transport.stderr!.once("close", resolve));
	await client.connect(transport);
	const originalPid = transport.pid;
	const originalServer = client.getServerVersion();
	assert.ok(originalPid);
	observe(context, {event: "attached", scratch: publisher.directory, originalPid, originalServer, bundleSha256: createHash("sha256").update(await readFile(loadedPath)).digest("hex")});
	const call = (name: string, label: string) => client.callTool({name, arguments: {...writerArguments(name, label), operation_id: `cai2731:${name}:${label}`}});
	const read = async () => {
		const result = await client.callTool({name: "aidb_get", arguments: {relative_path: SEED_PATH}});
		assert.notEqual(result.isError, true, JSON.stringify(result));
		assert.ok(JSON.stringify(result).includes("cai2731-local-guard"), JSON.stringify(result));
		assert.equal(transport.pid, originalPid);
		assert.deepEqual(client.getServerVersion(), originalServer);
		observe(context, {event: "read-same-child", pid: transport.pid, result});
	};
	const replaceEntry = async (target: string) => {
		const stagedEntry = join(runtime, "entry-next");
		await linkEntry(target, stagedEntry);
		await rename(stagedEntry, entryPath);
	};
	return {
		client, call, read, publisher,
		log: () => stderr,
		logged: (pattern: RegExp) => new Promise<void>(resolve => {
			const look = () => { if (pattern.test(stderr)) resolve(); };
			transport.stderr!.on("data", look);
			look();
		}), runtime, entryPath, bundleName, loadedPath, replaceEntry, configPath,
		close: async () => {
			await client.close();
			await stderrClosed;
			await readerClient?.close();
			await relay?.close();
			observe(context, {event: "closed", stderr});
			if (process.env.CAI2731_RETAIN_SCRATCH !== "1") await rm(publisher.directory, {recursive: true, force: true});
		},
	};
}

void test("staged create and update omit corpus URLs while live reads see only published content", async context => {
	const host = await fixture(context, "hardlink", BROWSER_ORIGIN);
	const get = (relative_path: string) => host.client.callTool({name: "aidb_get", arguments: {relative_path, include_typed: true}});
	try {
		for (const name of ["aidb_write", "aidb_update"]) {
			await context.test(name, async () => {
				const path = String(writerArguments(name, "current").relative_path);
				const result = await host.call(name, "current");
				assert.notEqual(result.isError, true, JSON.stringify(result));
				assert.ok(await readFile(join(host.publisher.authoringRoot, "_inbox", path), "utf8"));
				const live = await get(path);
				if (name === "aidb_write") {
					assert.equal(live.isError, true);
					assert.match(JSON.stringify(live.content), /\[NOT_FOUND\]/u);
					assert.equal(Object.hasOwn(live, "url"), false);
				} else {
					assert.partialDeepStrictEqual(live.structuredContent, {path, content: SEED_BODY});
				}
				assert.equal(Object.hasOwn(result, "url"), false, JSON.stringify(result));
				assert.doesNotMatch(JSON.stringify(result.content), /\/corpus\?relativePath=/u);
			});
		}
	} finally {
		await host.close();
	}
});

void test("live document URLs appear in MCP text and resolve to the returned content", async context => {
	const host = await fixture(context, "hardlink", BROWSER_ORIGIN);
	const get = (relative_path: string) => host.client.callTool({name: "aidb_get", arguments: {relative_path, include_typed: true}});
	const assertReadback = async (result: Awaited<ReturnType<typeof get>>, path: string, content: string) => {
		assert.notEqual(result.isError, true, JSON.stringify(result));
		const url = `${BROWSER_ORIGIN}/corpus?relativePath=${encodeURIComponent(path)}`;
		assert.equal(result.url, url);
		assert.deepEqual((result.content as unknown[]).at(-1), {type: "text", text: `Corpus: ${url}`});
		const linkedPath = new URL(result.url).searchParams.get("relativePath");
		assert.ok(linkedPath);
		const linked = await get(linkedPath);
		assert.notEqual(linked.isError, true, JSON.stringify(linked));
		const doc = typedCorpusDocumentSchema.parse(linked.structuredContent);
		assert.equal(doc.path, path);
		assert.ok(doc.content.includes(content), JSON.stringify(linked));
	};
	try {
		await assertReadback(await get(`./${SEED_PATH}`), SEED_PATH, SEED_BODY);
		const handoffPath = String(writerArguments("create_handoff", "current").relative_path);
		await assertReadback(await host.call("create_handoff", "current"), handoffPath, "Owned scratch handoff.");
		const updateContent = handoffContent().replace("Owned scratch handoff.", "Updated scratch handoff.");
		const update = await host.client.callTool({name: "aidb_update", arguments: {relative_path: handoffPath, mode: "replace", content: updateContent}});
		await assertReadback(update, handoffPath, "Updated scratch handoff.");
		await context.test("direct aidb_write under the host publish policy", {skip: process.platform === "win32"}, async () => {
			await writeFile(join(host.publisher.directory, "corpus-publish-policy.json"), JSON.stringify({
				version: 1, authoringRoot: host.publisher.authoringRoot, approvalRequired: false,
			}), {mode: 0o600});
			const path = String(writerArguments("aidb_write", "current").relative_path);
			await assertReadback(await host.call("aidb_write", "current"), path, "Owned scratch document.");
		});
	} finally {
		await host.close();
	}
});

void test("MCP links local documents and omits URLs for HTML and invalid or ambiguous public origins", async context => {
	const host = await fixture(context, "hardlink", BROWSER_ORIGIN);
	const get = (relative_path: string) => host.client.callTool({name: "aidb_get", arguments: {relative_path, include_typed: true}});
	const config = JSON.parse(await readFile(host.configPath, "utf8")) as CairnConfigInput;
	try {
		const htmlPath = "artifact.html";
		const html = '<!doctype html><title>Artifact</title><meta name="aidb:kind" content="notes"><p>Basalt</p>';
		await writeFile(join(host.publisher.authoringRoot, htmlPath), html);
		const result = await get(htmlPath);
		assert.notEqual(result.isError, true, JSON.stringify(result));
		assert.partialDeepStrictEqual(result.structuredContent, {path: htmlPath, content: html});
		assert.equal(Object.hasOwn(result, "url"), false);
		const localhost = `http://localhost:${config.sidecar.port}${corpusDocumentHref(SEED_PATH)}`;
		const access = { teamDomain: new URL(BROWSER_ORIGIN).hostname, audienceTag: "a".repeat(64) };
		for (const [hostname, allowedOrigins, accessConfig, expectedUrl] of [
			[undefined, [BROWSER_ORIGIN], undefined, localhost],
			[config.tunnel.browserHostname, [BROWSER_ORIGIN], undefined, localhost],
			[config.tunnel.browserHostname, [BROWSER_ORIGIN], access, BROWSER_ORIGIN + corpusDocumentHref(SEED_PATH)],
			[`${new URL(BROWSER_ORIGIN).hostname}/bad`, [BROWSER_ORIGIN], access],
			[config.tunnel.browserHostname, [`${BROWSER_ORIGIN}/bad`], access],
			[config.tunnel.browserHostname, [BROWSER_ORIGIN.replace("https:", "http:")], access],
			[config.tunnel.browserHostname, [BROWSER_ORIGIN, `${BROWSER_ORIGIN}:8443`], access],
		] as const) {
			await writeFile(host.configPath, JSON.stringify({
				...config, tunnel: {...config.tunnel, browserHostname: hostname}, sidecar: {
					...config.sidecar, allowedOrigins, access: accessConfig,
					fleet: {machines: [{nodeId: config.daemon.nodeId, credentialPath: join(host.publisher.directory, "host-credential.json")}]},
				},
			}));
			const read = await get(SEED_PATH);
			assert.notEqual(read.isError, true, JSON.stringify(read));
			assert.equal(read.url, expectedUrl, JSON.stringify({hostname, allowedOrigins, read}));
			// Only the connector's reader is told the memory size.
			assert.equal(read._meta?.[CORPUS_READER_MEMORY_META_KEY], undefined);
		}
	} finally {
		await host.close();
	}
});

void test("the connector reader receives one text block even with a configured browser origin", async context => {
	const host = await fixture(context, "hardlink", BROWSER_ORIGIN, CORPUS_READER_MCP_CLIENT_NAME);
	try {
		const result = await host.client.callTool({name: "aidb_get", arguments: {relative_path: SEED_PATH, include_typed: true}});
		assert.notEqual(result.isError, true, JSON.stringify(result));
		assert.deepEqual(result.content, [{type: "text", text: "Document read\n\nread root: canonical-authoring (AIDB_ROOT)"}]);
		assert.partialDeepStrictEqual(result.structuredContent, {path: SEED_PATH, content: SEED_BODY});
		assert.equal(Object.hasOwn(result, "url"), false);
		assert.equal(typeof result._meta?.[CORPUS_READER_MEMORY_META_KEY], "number", JSON.stringify(result._meta));
		// Backlinks come from the kept copy of the corpus, so a page written now shows only if this read compares the files.
		const linking = "_global/personal/fixture/2026-10-14-written-a-moment-ago-notes.md";
		const links = () => host.client.callTool({name: "aidb_backlinks", arguments: {relative_path: SEED_PATH}});
		assert.doesNotMatch(JSON.stringify((await links()).content), /written-a-moment-ago/u);
		await writeFile(join(host.publisher.authoringRoot, linking), `# Linking\n\n[[${SEED_PATH}]]\n`);
		assert.match(JSON.stringify((await links()).content), /written-a-moment-ago/u);
	} finally {
		await host.close();
	}
});

for (const publication of process.platform === "win32" ? ["hardlink"] as const : ["symlink", "hardlink"] as const) {
	for (const name of ["aidb_write", "aidb_update", "aidb_propose_topic", "create_handoff", "knowledge_record"]) {
		void test(`${publication}: ${name} refuses its first and later stale local calls without changing the canonical corpus`, async context => {
			const host = await fixture(context, publication);
			try {
				const initial = await corpusBytes(host.publisher.authoringRoot);
				const current = await host.call(name, "current");
				assert.notEqual(current.isError, true, JSON.stringify(current));
				const before = await corpusBytes(host.publisher.authoringRoot);
				assert.notDeepEqual(before, initial);
				observe(context, {event: "current-local-write-control", name, result: current, before: corpusHashes(initial), corpus: corpusHashes(before)});
				await host.read();
				await copyFile(host.loadedPath, join(host.runtime, "server-published.mjs"));
				await host.replaceEntry("server-published.mjs");
				for (const label of ["first-stale", "later-stale"]) {
					const result = await host.call(name, label);
					const after = await corpusBytes(host.publisher.authoringRoot);
					observe(context, {event: label, name, result, before: corpusHashes(before), after: corpusHashes(after), corpusBytes: after});
					assert.equal(result.isError, true, JSON.stringify(result));
					assert.partialDeepStrictEqual(result.structuredContent, {code: "stale-bundle", operationId: `cai2731:${name}:${label}`});
					assert.deepEqual(after, before);
					assert.partialDeepStrictEqual(result.structuredContent, {message: "Cairn was updated. Run /mcp to reconnect, then retry. If it repeats, rerun cairn setup."});
					assert.deepEqual(result.content, [{type: "text", text: "[stale-bundle] Cairn was updated. Run /mcp to reconnect, then retry. If it repeats, rerun cairn setup."}]);
				}
				await host.read();
			} finally {
				await host.close();
			}
		});
	}

}

void test("an ordinary client's server on the host forwards search without loading an index", async context => {
	const host = await fixture(context, "hardlink");
	try {
		const result = await host.client.callTool({name: "aidb_search", arguments: {query: "cai2731-local-guard"}});
		assert.ok(JSON.stringify(result.content).includes(SEED_PATH), JSON.stringify(result));
	} finally {
		await host.close();
	}
	assert.doesNotMatch(host.log(), /\[cairn-mcp\] search: /u);
	assert.doesNotMatch(host.log(), /\[cairn-mcp search\] /u);
});

void test("the connector reader's server checks search by itself at its start", async context => {
	const host = await fixture(context, "hardlink", undefined, CORPUS_READER_MCP_CLIENT_NAME);
	try {
		await host.logged(/\[cairn-mcp\] search: \S+ ready \(\d+ docs/u);
	} finally {
		await host.close();
	}
});
