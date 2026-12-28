import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { connectCorpus } from "../src/seat-corpus.ts";

/** A corpus server that refuses every read with the text given in its environment. */
const REFUSING_SERVER = `
let buffered = "";
process.stdin.on("data", (chunk) => {
  buffered += chunk;
  for (let end = buffered.indexOf("\\n"); end >= 0; end = buffered.indexOf("\\n")) {
    const request = JSON.parse(buffered.slice(0, end));
    buffered = buffered.slice(end + 1);
    if (request.id === undefined) continue;
    const result = request.method === "initialize"
      ? { protocolVersion: request.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: "refusing", version: "1" } }
      : { isError: true, content: [{ type: "text", text: process.env.REFUSAL }] };
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: request.id, result }) + "\\n");
  }
});
`;

void test("a review seat's refused corpus read says what the corpus said", { timeout: 60_000 }, async (context) => {
  const root = await mkdtemp(join(tmpdir(), "cairn-seat-corpus-"));
  const server = join(root, "server.mjs");
  await writeFile(server, REFUSING_SERVER);
  for (const refusal of ["[host-corpus-restarting] Corpus reader on host is restarting", "[host-unreachable] Corpus host host is unreachable"]) {
    const corpus = connectCorpus(server, { cwd: root, env: { ...process.env, REFUSAL: refusal }, signal: context.signal });
    await assert.rejects(corpus.callTool("aidb_search", { query: "anything" }), { message: refusal });
    corpus.close();
  }
  await rm(root, { recursive: true, force: true });
});
