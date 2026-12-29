import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer, type AddressInfo, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { CORPUS_READER_MCP_CLIENT_NAME } from "../packages/contract/src/corpus-mcp-tools.ts";
import {
  MAX_SERVER_MEMORY_BYTES,
  MEASURE_CLIENT_NAME,
  evaluateMeasurement,
  evaluateMixedMeasurement,
  measureCorpusServer,
  measureCorpusServerMixedScratch,
  parsePsRssBytes,
  parseTasklistMemoryBytes,
} from "./measure-corpus-server.mts";

void test("parsePsRssBytes parses kilobytes and rejects malformed output", () => {
  assert.equal(parsePsRssBytes("  68432 \n"), 68432 * 1024);
  assert.throws(() => parsePsRssBytes(""), /Unexpected ps rss output/u);
  assert.throws(() => parsePsRssBytes("0"), /Invalid ps rss value/u);
  assert.throws(() => parsePsRssBytes("RSS\n68432"), /Unexpected ps rss output/u);
});

void test("parseTasklistMemoryBytes parses Windows CSV memory for the matching PID", () => {
  assert.equal(parseTasklistMemoryBytes('"node.exe","4321","Console","1","68,432 K"\r\n', 4321), 68432 * 1024);
  assert.equal(parseTasklistMemoryBytes('"node.exe","99","Services","0","120.500 K"\n', 99), 120500 * 1024);
  assert.throws(() => parseTasklistMemoryBytes("INFO: No tasks are running which match the specified criteria.\r\n", 4321), /did not contain PID 4321/u);
  assert.throws(() => parseTasklistMemoryBytes('"node.exe","1111","Console","1","68,432 K"\r\n', 4321), /did not contain PID 4321/u);
});

void test("evaluateMeasurement fails above 200 MB or when search or status fails", () => {
  const ok = { isError: false, text: "ok", elapsedMs: 12 };
  const fail = { isError: true, text: "[connector-relay-down]", elapsedMs: 12 };
  assert.deepEqual(evaluateMeasurement(ok, ok, 60 * 1024 * 1024, MAX_SERVER_MEMORY_BYTES), { passed: true });
  assert.equal(evaluateMeasurement(ok, ok, 60 * 1024 * 1024, MAX_SERVER_MEMORY_BYTES + 1).passed, false);
  assert.equal(evaluateMeasurement(ok, fail, 60 * 1024 * 1024, 60 * 1024 * 1024).passed, false);
  assert.equal(evaluateMeasurement(fail, ok, 60 * 1024 * 1024, 60 * 1024 * 1024).passed, false);
});

void test("evaluateMixedMeasurement fails when a loaded model ranks 0 of 20 writes and passes without a model", () => {
  const base = { totalCalls: 100, writeCalls: 20, failedCalls: 0, peakMemoryBytes: 180 * 1024 * 1024 };
  assert.deepEqual(evaluateMixedMeasurement({ ...base, rankedWrites: 20, modelLoaded: true }), { passed: true });
  const unrankedWithModel = evaluateMixedMeasurement({ ...base, rankedWrites: 0, modelLoaded: true });
  assert.equal(unrankedWithModel.passed, false);
  assert.match(unrankedWithModel.failureReason ?? "", /0 of 20 topicless writes/u);
  assert.deepEqual(evaluateMixedMeasurement({ ...base, rankedWrites: 0, modelLoaded: false }), { passed: true });
  assert.equal(evaluateMixedMeasurement({ ...base, rankedWrites: 20, modelLoaded: true, peakMemoryBytes: MAX_SERVER_MEMORY_BYTES + 1 }).passed, false);
});

void test("measureCorpusServer uses an ordinary client name, calls index_status and aidb_search, and refuses the reader name", async () => {
  assert.notEqual(MEASURE_CLIENT_NAME, CORPUS_READER_MCP_CLIENT_NAME);
  await assert.rejects(
    measureCorpusServer("/unused/bundle.mjs", { clientName: CORPUS_READER_MCP_CLIENT_NAME }),
    /reading process client name/u,
  );
  const scratch = await mkdtemp(join(tmpdir(), "cairn-measure-script-"));
  try {
    const serverPath = join(scratch, "stub-server.mjs");
    await writeFile(serverPath, [
      'import { createInterface } from "node:readline";',
      "let seenClient = '';",
      "const seenTools = [];",
      'createInterface({ input: process.stdin }).on("line", (line) => {',
      "  const message = JSON.parse(line);",
      "  if (message.id === undefined) return;",
      '  if (message.method === "initialize") {',
      "    seenClient = message.params?.clientInfo?.name ?? '';",
      '    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: message.id, result: { protocolVersion: "2025-06-18", capabilities: {}, serverInfo: { name: "stub", version: "1" } } }) + "\\n");',
      "    return;",
      "  }",
      '  if (message.method === "tools/call") {',
      "    seenTools.push(message.params.name);",
      '    const failSearch = process.env.STUB_FAIL_SEARCH === "1" && message.params.name === "aidb_search";',
      '    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: message.id, result: { isError: failSearch, content: [{ type: "text", text: `${seenClient}:${seenTools.join(",")}` }] } }) + "\\n");',
      "  }",
      "});",
    ].join("\n"), "utf8");

    const passed = await measureCorpusServer(serverPath, { query: "test" });
    assert.equal(passed.passed, true, passed.failureReason);
    assert.equal(passed.clientName, MEASURE_CLIENT_NAME);
    assert.equal(passed.indexStatus.text, `${MEASURE_CLIENT_NAME}:index_status`);
    assert.equal(passed.aidbSearch.text, `${MEASURE_CLIENT_NAME}:index_status,aidb_search`);
    assert.ok(passed.memoryAfterStatusBytes > 0 && passed.memoryAfterStatusBytes <= MAX_SERVER_MEMORY_BYTES);
    assert.ok(passed.memoryAfterSearchBytes > 0 && passed.memoryAfterSearchBytes <= MAX_SERVER_MEMORY_BYTES);

    const failedSearch = await measureCorpusServer(serverPath, {
      query: "test",
      environment: { ...process.env, STUB_FAIL_SEARCH: "1" },
    });
    assert.equal(failedSearch.passed, false);
    assert.match(failedSearch.failureReason ?? "", /aidb_search failed/u);

    const overLimit = await measureCorpusServer(serverPath, {
      query: "test",
      readMemory: () => Promise.resolve(MAX_SERVER_MEMORY_BYTES + 1024),
    });
    assert.equal(overLimit.passed, false);
    assert.match(overLimit.failureReason ?? "", /exceeded 200\.0 MB/u);

    const progressLines: string[] = [];
    const slowPath = join(scratch, "slow-server.mjs");
    // The child holds each tool reply on a local gate socket until the parent sees a progress line.
    await writeFile(slowPath, [
      'import { createConnection } from "node:net";',
      'import { createInterface } from "node:readline";',
      "const gatePort = Number(process.env.PROGRESS_GATE_PORT);",
      'createInterface({ input: process.stdin }).on("line", (line) => {',
      "  const message = JSON.parse(line);",
      "  if (message.id === undefined) return;",
      '  if (message.method === "initialize") {',
      '    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: message.id, result: { protocolVersion: "2025-06-18", capabilities: {}, serverInfo: { name: "stub", version: "1" } } }) + "\\n");',
      "    return;",
      "  }",
      '  if (message.method === "tools/call") {',
      '    const gate = createConnection({ host: "127.0.0.1", port: gatePort });',
      '    gate.once("close", () => {',
      '      process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: message.id, result: { isError: false, content: [{ type: "text", text: "ok" }] } }) + "\\n");',
      "    });",
      "  }",
      "});",
    ].join("\n"), "utf8");
    const waitingSockets: Socket[] = [];
    let gateOpened = false;
    const gateServer = createServer((socket) => {
      if (gateOpened) socket.end();
      else waitingSockets.push(socket);
    });
    await new Promise<void>((resolveListen) => { gateServer.listen(0, "127.0.0.1", resolveListen); });
    const gatePort = (gateServer.address() as AddressInfo).port;
    try {
      const reported = await measureCorpusServer(slowPath, {
        query: "test",
        progressIntervalMs: 10,
        environment: { ...process.env, PROGRESS_GATE_PORT: String(gatePort) },
        onProgress: (line) => {
          progressLines.push(line);
          if (/cairn: Calling index_status \(\d+s\)/u.test(line)) {
            gateOpened = true;
            for (const socket of waitingSockets.splice(0)) socket.end();
          }
        },
      });
      assert.equal(reported.passed, true);
      assert.ok(progressLines.some((line) => /cairn: Calling index_status \(\d+s\)/u.test(line)), JSON.stringify(progressLines));
    } finally {
      for (const socket of waitingSockets.splice(0)) socket.destroy();
      await new Promise<void>((resolveClose) => { gateServer.close(() => resolveClose()); });
    }
    await assert.rejects(
      measureCorpusServerMixedScratch("/unused/bundle.mjs", { clientName: CORPUS_READER_MCP_CLIENT_NAME }),
      /reading process client name/u,
    );
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
});
