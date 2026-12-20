import {mkdir, mkdtemp, rm, writeFile} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join} from "node:path";

import {Client} from "@modelcontextprotocol/sdk/client/index.js";
import {InMemoryTransport} from "@modelcontextprotocol/sdk/inMemory.js";
import {McpServer} from "@modelcontextprotocol/sdk/server/mcp.js";
import {afterEach, beforeEach, describe, expect, it} from "vitest";

import {clearCorpusCache} from "./corpus.ts";
import {resolveAidbRoot} from "./aidb-root.ts";
import {registerCorpusTools} from "./register-tools.ts";

const FIXTURE_PATH = "_global/response-fixture.md";
const FIXTURE_CONTENT = "# Snapshot response fixture\n\nA searchable response fixture.\n";

let aidbRoot: string;
let priorAidbRoot: string | undefined;
let priorCorpusConfig: string | undefined;
let priorDenseSetting: string | undefined;
let client: Client | undefined;

beforeEach(async () => {
	priorAidbRoot = process.env.AIDB_ROOT;
	priorCorpusConfig = process.env.AIDB_CORPUS_CONFIG;
	priorDenseSetting = process.env.CAIRN_DISABLE_DENSE;
	aidbRoot = await mkdtemp(join(tmpdir(), "cairn-response-test-"));
	process.env.AIDB_ROOT = aidbRoot;
	process.env.CAIRN_DISABLE_DENSE = "1";
	delete process.env.AIDB_CORPUS_CONFIG;
	clearCorpusCache();
});

afterEach(async () => {
	await client?.close();
	client = undefined;
	clearCorpusCache();
	await rm(aidbRoot, {recursive: true, force: true});
	if (priorAidbRoot === undefined) delete process.env.AIDB_ROOT;
	else process.env.AIDB_ROOT = priorAidbRoot;
	if (priorCorpusConfig === undefined) delete process.env.AIDB_CORPUS_CONFIG;
	else process.env.AIDB_CORPUS_CONFIG = priorCorpusConfig;
	if (priorDenseSetting === undefined) delete process.env.CAIRN_DISABLE_DENSE;
	else process.env.CAIRN_DISABLE_DENSE = priorDenseSetting;
});

async function prepareCorpus(): Promise<void> {
	await mkdir(join(aidbRoot, "_global"), {recursive: true});
	await writeFile(join(aidbRoot, FIXTURE_PATH), FIXTURE_CONTENT);
	clearCorpusCache();
}

async function connectCorpusTools(): Promise<Client> {
	const server = new McpServer({name: "cairn-aidb", version: "0.0.0+test"});
	registerCorpusTools(server, {buildHash: "test", buildTime: "test", resolveReadRoot: () => Promise.resolve({root: resolveAidbRoot(), source: "test"})});
	const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
	client = new Client({name: "response-test", version: "1"});
	await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
	return client;
}

function isTextBlock(item: unknown): item is {type: "text"; text: string} {
	if (typeof item !== "object" || item === null) return false;
	const block = item as {type?: unknown; text?: unknown};
	return block.type === "text" && typeof block.text === "string";
}

async function callToolText(
	connected: Client,
	name: string,
	arguments_: Record<string, unknown>,
): Promise<string> {
	const response = await connected.callTool({name, arguments: arguments_});
	if (!Array.isArray(response.content)) throw new Error(`${name} returned no content array`);
	const textBlock = response.content.find(isTextBlock);
	if (textBlock === undefined) throw new Error(`${name} returned no text block`);
	return textBlock.text;
}

describe("corpus MCP response metadata", () => {

	it("frames exact HTML once in a single block and keeps the read-root footer outside it", async () => {
		const path = "artifact-notes.html";
		const content = '\uFEFF<!doctype html>\r\n<title>Écho</title><meta name="aidb:kind" content="notes"><p>雪 &amp; ink</p>\r\n';
		await writeFile(join(aidbRoot, path), content);
		const connected = await connectCorpusTools();
		const get = (include_typed: boolean) => connected.callTool({name: "aidb_get", arguments: {relative_path: path, include_typed}});
		const formatted = await get(false);
		expect(formatted.content).toHaveLength(1);
		const block = (formatted.content as unknown[])[0];
		if (!isTextBlock(block)) throw new Error("Expected one HTML text block");
		const [version, header] = block.text.split("\n", 2);
		expect(version).toBe("AIDB HTML 1");
		const {visibleTextBytes, sourceBytes} = JSON.parse(header) as {visibleTextBytes: number; sourceBytes: number};
		const payload = Buffer.from(block.text.slice(version.length + header.length + 2));
		expect(payload.subarray(0, visibleTextBytes).toString()).toBe("雪 & ink");
		expect(payload.subarray(visibleTextBytes, visibleTextBytes + sourceBytes)).toEqual(Buffer.from(content));
		expect(payload.subarray(visibleTextBytes + sourceBytes).toString()).toBe("\n\nread root: test");
		const typed = await get(true);
		expect(typed.structuredContent).toMatchObject({path, content});
		expect(typed.structuredContent).not.toHaveProperty("html");
		expect(typed.content).toHaveLength(1);
		const typedBlock = (typed.content as unknown[])[0];
		if (!isTextBlock(typedBlock)) throw new Error("Expected one typed HTML text block");
		expect(typedBlock.text).toMatch(/"visibleTextBytes":9,"sourceBytes":0\}\n雪 & ink\n\nread root: test$/u);
	});

	it("aidb_search names keyword-only mode when the embedding index is disabled", async () => {
		await prepareCorpus();
		const connected = await connectCorpusTools();
		const response = await callToolText(connected, "aidb_search", {query: "searchable"});
		expect(response).toContain("search mode: keyword-only");
	});

	it("aidb_search names the regex mode when regex matching is requested", async () => {
		await prepareCorpus();
		const connected = await connectCorpusTools();
		const response = await callToolText(connected, "aidb_search", {query: "searchable", regex: true});
		expect(response).toContain("snapshot commit: none (authoring tree)");
		expect(response).toContain("search mode: regex");
	});

	it("aidb_search reports authoring tree and mode when there are no matches", async () => {
		await prepareCorpus();
		const connected = await connectCorpusTools();
		const response = await callToolText(connected, "aidb_search", {query: "absent-token"});
		expect(response).toContain("No matches for \"absent-token\".");
		expect(response).toContain("snapshot commit: none (authoring tree)");
		expect(response).toContain("search mode: keyword-only");
	});

	it("aidb_get and aidb_search explicitly identify the authoring tree", async () => {
		await prepareCorpus();
		const connected = await connectCorpusTools();
		const readResponse = await callToolText(connected, "aidb_get", {relative_path: FIXTURE_PATH});
		const searchResponse = await callToolText(connected, "aidb_search", {query: "searchable"});
		expect(readResponse).toContain("snapshot commit: none (authoring tree)");
		expect(searchResponse).toContain("snapshot commit: none (authoring tree)");
	});

	it("aidb_get only returns redacted structured data on opt-in", async () => {
		await prepareCorpus();
		const secret = "gh" + "p_" + "a".repeat(36);
		await writeFile(join(aidbRoot, FIXTURE_PATH), FIXTURE_CONTENT + secret);
		const connected = await connectCorpusTools();
		const read = (opts = {}) => connected.callTool({name: "aidb_get", arguments: {relative_path: FIXTURE_PATH, ...opts}});
		const ordinary = await read();
		expect(ordinary.structuredContent).toBeUndefined();
		expect(await read({include_typed: false})).toEqual(ordinary);
		const typed = await read({include_typed: true});
		expect(typed.structuredContent).toMatchObject({
			path: FIXTURE_PATH, content: FIXTURE_CONTENT + "‹redacted:GitHub personal access token›",
			redactions: 1, provenance: {review: {state: "unknown"}},
		});
		expect(JSON.stringify(typed)).not.toContain(secret);
	});

	it("matches pinned typed corpus redactions and quarantine refusal", async () => {
		await prepareCorpus();
		const pem = ["-----BEGIN " + "PRIVATE KEY-----", "password = " + "a".repeat(20),
			"-----END " + "PRIVATE KEY-----"].join("\n");
		const connected = await connectCorpusTools();
		const read = (relative_path: string) => connected.callTool({name: "aidb_get", arguments: {relative_path, include_typed: true}});
		await writeFile(join(aidbRoot, FIXTURE_PATH), FIXTURE_CONTENT + pem);
		expect((await read(FIXTURE_PATH)).structuredContent).toMatchObject({
			content: FIXTURE_CONTENT + "‹redacted:PEM private key block›", redactions: 1,
		});
		await mkdir(join(aidbRoot, "_inbox"));
		await writeFile(join(aidbRoot, "_inbox", "quarantined.md"), FIXTURE_CONTENT);
		expect(await read("_inbox/quarantined.md")).toEqual({isError: true, content: [{type: "text",
			text: "[IS_INBOX] _inbox/ is the untrusted staging quarantine and is never served"}]});
	});

});
