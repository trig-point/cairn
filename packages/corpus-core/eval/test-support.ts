/*
 * Shared by the harness tests: a scratch corpus, and the corpus tools' real registration over an
 * in-memory MCP pair, so a test reads the same `aidb_search` text the spawned server sends.
 */
import {mkdir, mkdtemp, writeFile} from "node:fs/promises";
import {tmpdir} from "node:os";
import {dirname, join} from "node:path";
import {Client} from "@modelcontextprotocol/sdk/client/index.js";
import {InMemoryTransport} from "@modelcontextprotocol/sdk/inMemory.js";
import {McpServer} from "@modelcontextprotocol/sdk/server/mcp.js";

import {registerCorpusTools} from "../src/register-tools.ts";

import {searchClientOver, type SearchClient} from "./mcp.ts";

export const TEST_READ_ROOT = "eval-test";

export const SCRATCH_DOCS: Readonly<Record<string, string>> = {
	"_global/storage/2026-01-01-vector-cache-notes.md": "# Vector cache\n\nThe vector cache lives in SQLite, keyed by content hash.\n",
	"_global/storage/2026-01-02-fsync-policy-notes.md": "# Fsync policy\n\nThe indexer calls fsync after every generation build, so a crash loses nothing.\n",
	"_global/tickets/2026-01-03-gpu-run-notes.md": "# GPU run\n\nCAI-221 tracked the embedding run on the GPU node; the vector dimension was 384.\n",
};

export async function scratchCorpus(docs: Readonly<Record<string, string>> = SCRATCH_DOCS): Promise<string> {
	const root = await mkdtemp(join(tmpdir(), "cairn-eval-corpus-"));
	for (const [path, content] of Object.entries(docs)) {
		await mkdir(dirname(join(root, path)), {recursive: true});
		await writeFile(join(root, path), content, "utf8");
	}
	return root;
}

export async function inMemorySearchClient(corpusRoot: string): Promise<SearchClient> {
	const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
	const client = new Client({name: "eval-test", version: "1"});
	const server = new McpServer({name: "cairn-aidb-eval-test", version: "0"});
	registerCorpusTools(server, {buildHash: "test", buildTime: "test", resolveReadRoot: () => Promise.resolve({root: corpusRoot, source: TEST_READ_ROOT})});
	await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
	return searchClientOver(client, {command: "in-memory", readRoot: TEST_READ_ROOT}, () => "");
}
