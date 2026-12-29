import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { CORPUS_MEMBER_READ_DEADLINE_MS, CORPUS_READER_WAIT_MS, CORPUS_RELAY_READINESS_WAIT_MS } from "@cairn/contract/fleet";
import { CONNECT_RETRY_BUDGET_MILLISECONDS } from "@cairn/contract/connect-retry";
import { createToolRuntime } from "../src/core/tool-runtime.ts";
import { connectCorpus, SEAT_CORPUS_CALL_TIMEOUT_MS } from "../src/seat-corpus.ts";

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

const REFUSALS = [
  ["[host-corpus-restarting] Corpus reader on host is restarting", "[host-corpus-restarting] Corpus reader on host is restarting"],
  ["[host-unreachable] Corpus host host did not answer", "[host-unreachable] Corpus host host did not answer"],
  ["[CORPUS_INCOMPLETE] read refused: _global/private/plan.md", "corpus read failed"],
] as const;

void test("a review agent is told when the corpus cannot be reached, and no other refusal's text", { timeout: 60_000 }, async (context) => {
  const root = await mkdtemp(join(tmpdir(), "cairn-seat-corpus-"));
  const server = join(root, "server.mjs");
  await writeFile(server, REFUSING_SERVER);
  for (const [refusal, told] of REFUSALS) {
    const runtime = createToolRuntime(root, {
      createCairn: () => connectCorpus(server, { cwd: root, env: { ...process.env, REFUSAL: refusal }, signal: context.signal }),
      runRepoTool: () => "", grepOutputCap: 1_000, fileReadCap: 1_000,
    });
    assert.equal(await runtime.run("cairn_search", { query: "anything" }), `cairn cairn_search unavailable (${told}); proceed with code tools`);
    runtime.close();
  }
  await rm(root, { recursive: true, force: true });
});

void test("a review agent's corpus call outlasts the retries, the wait for the link or host reader and the host's limit", () => {
  assert.ok(SEAT_CORPUS_CALL_TIMEOUT_MS > CONNECT_RETRY_BUDGET_MILLISECONDS + Math.max(CORPUS_RELAY_READINESS_WAIT_MS, CORPUS_READER_WAIT_MS) + CORPUS_MEMBER_READ_DEADLINE_MS);
  assert.ok(SEAT_CORPUS_CALL_TIMEOUT_MS > CONNECT_RETRY_BUDGET_MILLISECONDS + CORPUS_READER_WAIT_MS + CORPUS_MEMBER_READ_DEADLINE_MS);
});
