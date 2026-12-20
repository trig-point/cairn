import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, request as httpRequest, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { runCommand } from "../src/benchmark/benchmark-command.ts";
import { agreementReport, runBenchmark, type RowResult, type RunRecord } from "../src/benchmark/benchmark-run.ts";
import { DECISIONS, readFrozenSet, type Decision } from "../src/benchmark/frozen-set.ts";
import { CALL_TIMEOUT_MS, type LiquidTransport } from "../src/benchmark/liquid-adapter.ts";

const sentinelKey = "sentinel-key-7f3a9c";

function row(id: string, finding: string, readerLabel: string, hisLabel = "") {
  return JSON.stringify({
    id, finding_text: finding, evidence_text: `evidence for ${finding}`, his_label: hisLabel,
    source: { file: "src/a.ts", repo: "example/repo", pr: 1, round: 1, pr_title: "Example" },
    reader_label: readerLabel, pr_kind: "feature", label_sheet_number: 1,
  });
}

const setText = [
  row("F001", "null deref", "BLOCKS"), row("F002", "null deref", "BLOCKS"),
  row("F003", "typo", "SMALL", "SMALL"), row("F004", "maybe race", "UNSURE"), row("F005", "flaky wait", "TEST"),
].join("\n") + "\n";
const setSha256 = createHash("sha256").update(setText).digest("hex");

function verdict(choice: string, block: number, cost?: number) {
  return { answers: { verdict: { choice, probabilities: { "block": block, "do not block": 1 - block }, confidence: 0.8 } },
    ...(cost === undefined ? {} : { usage: { cost } }) };
}

type Reply = { status: number; body: unknown; stall?: boolean };

async function workspace(context: TestContext, replies: (index: number) => Reply, keyMode = 0o600) {
  const directory = mkdtempSync(join(tmpdir(), "decision-bench-"));
  context.after(() => rmSync(directory, { recursive: true, force: true }));
  const paths = { set: join(directory, "set.jsonl"), bar: join(directory, "bar.md"), key: join(directory, "key"),
    out: join(directory, "record.json"), probe: join(directory, "probe.json") };
  writeFileSync(paths.set, setText);
  writeFileSync(paths.bar, "Block only what breaks behaviour.\n");
  writeFileSync(paths.key, `${sentinelKey}\n`);
  chmodSync(paths.key, keyMode);
  const received: string[] = [], bodies: unknown[] = [];
  const server = createServer((incoming: IncomingMessage, response: ServerResponse) => {
    received.push(String(incoming.headers.authorization));
    const reply = replies(received.length - 1);
    const chunks: Buffer[] = [];
    incoming.on("data", (chunk: Buffer) => chunks.push(chunk));
    incoming.on("end", () => {
      bodies.push(JSON.parse(Buffer.concat(chunks).toString("utf8")));
      response.writeHead(reply.status, { "content-type": "application/json" });
      if (reply.stall) response.write("{"); else response.end(JSON.stringify(reply.body));
    });
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  context.after(() => server.close());
  const endpoint = `http://127.0.0.1:${(server.address() as AddressInfo).port}/decisions/v1/systemone`;
  const transport: LiquidTransport = { request: httpRequest, timeoutMs: CALL_TIMEOUT_MS };
  const output = { stdout: "", stderr: "" };
  const run = (argv: string[], override: LiquidTransport = transport, endpointArgs = ["--endpoint", endpoint]) => runCommand(
    [...argv, "--set", paths.set, "--set-sha256", setSha256, "--bar", paths.bar, "--out", paths.out, "--key-file", paths.key, ...endpointArgs],
    { env: {}, stdout: text => { output.stdout += text; }, stderr: text => { output.stderr += text; }, transport: override });
  return { paths, received, bodies, output, run, transport };
}

function writeProbe(path: string, costUsd: number, choices: Array<string | null> = ["block", "block", "block"]) {
  writeFileSync(path, JSON.stringify({
    mode: "probe", callsSent: 3, setSha256, barSha256: createHash("sha256").update("Block only what breaks behaviour.\n").digest("hex"),
    adapter: { model: "d1.3-ultra" }, rows: choices.map(choice => ({ costUsd, answer: choice === null ? null : { choice } })),
  }));
}

function runSet(lines: number, mode: "probe" | "full", cap: number | null, onCall: (record: string) => void = () => {}) {
  const text = setText.split("\n").slice(0, lines).join("\n"), writes: string[] = [];
  const answer = { choice: "block" as const, probabilities: {}, blockProbability: null, confidence: null };
  const decide = () => Promise.resolve((onCall(writes.at(-1)!), { costUsd: 0.1, failure: null, answer, httpStatus: null }));
  return runBenchmark({ mode, set: readFrozenSet(Buffer.from(text), createHash("sha256").update(text).digest("hex")), bar: { text: "bar", sha256: "" },
    adapter: { name: "fake", model: "fake", settings: {}, decide }, capUsd: cap, perCallEstimateUsd: cap && 0.1,
    writeRecord: record => writes.push(JSON.stringify(record)), log: () => {} });
}

void test("identical finding-and-evidence rows score once and a set with another hash is refused", () => {
  const set = readFrozenSet(Buffer.from(setText), setSha256);
  assert.equal(set.rowCount, 5);
  assert.deepEqual(set.items.map(item => [item.id, item.duplicateIds]), [["F001", ["F002"]], ["F003", []], ["F004", []], ["F005", []]]);
  assert.throws(() => readFrozenSet(Buffer.from(setText), "0".repeat(64)), { message: "set_hash_mismatch" });
});

void test("reader and operator labels are reported separately, each with its own eligible denominator and classes", () => {
  const set = readFrozenSet(Buffer.from(setText), setSha256);
  const answered = (choice: Decision, block: number): RowResult => ({ id: "", duplicateIds: [], status: "answered",
    answer: { choice, probabilities: { block }, blockProbability: block, confidence: null }, costUsd: 0.01, errorCode: null, httpStatus: null });
  const rows = [answered("block", 0.8), answered("block", 0.6), answered("insufficient context", 0.4),
    { ...answered("block", 0), status: "failed" as const, answer: null }];
  const reader = agreementReport(set.items, rows, "reader_label");
  assert.equal(reader.note, "one reader's class, not the operator's");
  assert.deepEqual(reader.byChoice, { eligible: 3, agree: 1, disagree: 1, abstained: 0, unanswered: 1 });
  assert.deepEqual(reader.byCutoff["0.7"], { eligible: 3, agree: 2, disagree: 0, abstained: 0, unanswered: 1 });
  assert.deepEqual(reader.perClass.UNSURE, { rows: 1, expected: null, agree: null,
    choices: { "block": 0, "do not block": 0, "insufficient context": 1, unanswered: 0 } });
  const his = agreementReport(set.items, rows, "his_label");
  assert.equal(his.note, undefined);
  assert.deepEqual(his.byChoice, { eligible: 1, agree: 0, disagree: 1, abstained: 0, unanswered: 0 });
});

void test("the probe makes exactly three calls and prints each call's reported cost", { skip: process.platform === "win32" }, async context => {
  const bench = await workspace(context, index => ({ status: 200, body: verdict("block", 0.9, 0.011 + index / 1000) }));
  assert.equal(await bench.run(["probe"]), 0);
  assert.equal(bench.received.length, 3);
  for (const body of bench.bodies) {
    const question = (body as { questions: { verdict: { type: string; criteria: unknown } } }).questions.verdict;
    assert.equal(question.type, "choice");
    assert.deepEqual(question.criteria, Object.fromEntries(DECISIONS.map(decision => [decision, null])));
  }
  assert.match(bench.output.stdout, /F001: cost \$0\.011.*\n.*F003: cost \$0\.012.*\n.*F004: cost \$0\.013/u);
});

void test("a run whose estimate passes the cap is refused before the first call", async context => {
  const bench = await workspace(context, () => ({ status: 200, body: verdict("block", 0.9, 0.01) }));
  writeProbe(bench.paths.probe, 0.01);
  assert.equal(await bench.run(["run", "--cap-usd", "0.03", "--probe-record", bench.paths.probe]), 1);
  assert.equal(bench.output.stderr, "error: cap_exceeded_estimate\n");
  assert.equal(bench.received.length, 0);
});

void test("a call with no cost data stops the run at once and is counted as of unknown charge", { skip: process.platform === "win32" }, async context => {
  const bench = await workspace(context, () => ({ status: 200, body: verdict("block", 0.9) }));
  writeProbe(bench.paths.probe, 0.01);
  assert.equal(await bench.run(["run", "--cap-usd", "1", "--probe-record", bench.paths.probe]), 1);
  const record = JSON.parse(readFileSync(bench.paths.out, "utf8")) as RunRecord;
  assert.equal(bench.received.length, 1);
  assert.deepEqual(record.stopped, { code: "cost_missing", id: "F001" });
  assert.deepEqual([record.spentUsd, record.callsChargeUnknown], [0, 1]);
  assert.match(bench.output.stdout, /known spend: \$0, calls with unknown charge: 1\n/u);
  assert.deepEqual(record.rows.map((result: RowResult) => [result.status, result.errorCode]),
    [["answered", "cost_missing"], ["skipped", null], ["skipped", null], ["skipped", null]]);
});

void test("a reply with cost but no usable decision stops the run, counts as spent and exits non-zero", { skip: process.platform === "win32" }, async context => {
  const bench = await workspace(context, () => ({ status: 200, body: verdict("maybe", 0.9, 0.02) }));
  assert.equal(await bench.run(["probe"]), 1);
  const record = JSON.parse(readFileSync(bench.paths.out, "utf8")) as RunRecord;
  assert.equal(bench.received.length, 1);
  assert.deepEqual(record.stopped, { code: "decision_invalid", id: "F001" });
  assert.equal(record.callsSent, 1);
  assert.equal(record.spentUsd, 0.02);
  assert.deepEqual(record.rows.map((result: RowResult) => [result.status, result.errorCode]),
    [["failed", "decision_invalid"], ["skipped", null], ["skipped", null]]);
});

void test("a full run refuses a probe record with fewer usable decisions than calls", async context => {
  const bench = await workspace(context, () => ({ status: 200, body: verdict("block", 0.9, 0.01) }));
  writeProbe(bench.paths.probe, 0.01, ["block", null, "do not block"]);
  assert.equal(await bench.run(["run", "--cap-usd", "1", "--probe-record", bench.paths.probe]), 1);
  assert.equal(bench.output.stderr, "error: probe_record_invalid\n");
  assert.equal(bench.received.length, 0);
});

void test("the key never reaches stdout, stderr or the record when a response or exception echoes it", { skip: process.platform === "win32" }, async context => {
  const echoes: Array<[string, (index: number) => Reply, ((transport: LiquidTransport) => LiquidTransport) | null]> = [
    ["error body", () => ({ status: 500, body: { error: `bad key ${sentinelKey}` } }), null],
    ["answer field", () => ({ status: 200, body: { ...verdict(sentinelKey, 0.5, 0.01), detail: sentinelKey } }), null],
    ["thrown exception", () => ({ status: 200, body: {} }), transport => ({ ...transport, request: () => {
      throw new Error(`refused ${sentinelKey}`);
    } })],
  ];
  for (const [name, replies, override] of echoes) {
    const bench = await workspace(context, replies);
    await bench.run(["probe"], override ? override(bench.transport) : bench.transport);
    const record = readFileSync(bench.paths.out, "utf8");
    for (const [stream, text] of [["stdout", bench.output.stdout], ["stderr", bench.output.stderr], ["record", record]]) {
      assert.ok(!text!.includes(sentinelKey), `${name}: key reached ${stream}`);
    }
    if (!override) assert.equal(bench.received[0], `Bearer ${sentinelKey}`);
  }
});

void test("a run with no endpoint, or one carrying userinfo, is refused before any call", async context => {
  const bench = await workspace(context, () => ({ status: 200, body: verdict("block", 0.9, 0.01) }));
  assert.equal(await bench.run(["probe"], bench.transport, []), 1);
  assert.equal(bench.output.stderr, "error: endpoint_missing\n");
  assert.equal(await bench.run(["probe"], bench.transport, ["--endpoint", "https://user:secret@127.0.0.1/"]), 1);
  assert.equal(bench.output.stderr, "error: endpoint_missing\nerror: endpoint_invalid\n");
  assert.equal(bench.received.length, 0);
});

void test("a probe of a set with fewer distinct findings than its calls is refused before the first call", async () => {
  await assert.rejects(runSet(3, "probe", null, () => assert.fail("called")), { message: "set_too_small_for_probe" });
});

void test("three $0.10 calls fit a $0.30 cap exactly", async () => {
  assert.deepEqual(await runSet(4, "full", 0.3).then(record => [record.stopped, record.callsSent, record.spentUsd]), [null, 3, 0.3]);
});

void test("a call is in the record as sent, pending and of unknown charge before it is dispatched", async () => {
  const seen: RunRecord[] = [];
  await runSet(4, "probe", null, record => seen.push(JSON.parse(record) as RunRecord));
  assert.deepEqual([seen[0]!.callsSent, seen[0]!.callsChargeUnknown, seen[0]!.rows.map(result => result.status)], [1, 1, ["pending", "skipped", "skipped"]]);
});

void test("a key file readable by others is refused before any call", async context => {
  const bench = await workspace(context, () => ({ status: 200, body: verdict("block", 0.9, 0.01) }), 0o644);
  assert.equal(await bench.run(["probe"]), 1);
  assert.equal(bench.output.stderr, "error: key_file_unsafe\n");
  assert.equal(bench.received.length, 0);
});

void test("a 500 then a 200 on one row decides that row after one retry and the run completes", { skip: process.platform === "win32" }, async context => {
  const bench = await workspace(context, index => index === 0 ? { status: 500, body: {} } : { status: 200, body: verdict("block", 0.9, 0.01) });
  assert.equal(await bench.run(["probe"]), 0);
  const record = JSON.parse(readFileSync(bench.paths.out, "utf8")) as RunRecord;
  assert.equal(bench.received.length, 4);
  assert.deepEqual([record.stopped, record.callsSent, record.callsRetried, record.rowsFailed, record.callsChargeUnknown], [null, 4, 1, 0, 1]);
  assert.deepEqual(record.rows.map((result: RowResult) => result.status), ["answered", "answered", "answered"]);
  assert.match(bench.output.stdout, /calls retried: 1, rows failed: 0\n/u);
});

void test("two 500s on one row record it as failed with its status and the run moves to the next row", { skip: process.platform === "win32" }, async context => {
  const bench = await workspace(context, index => index < 2 ? { status: 500, body: {} } : { status: 200, body: verdict("block", 0.9, 0.01) });
  writeProbe(bench.paths.probe, 0.01);
  assert.equal(await bench.run(["run", "--cap-usd", "1", "--probe-record", bench.paths.probe]), 0);
  const record = JSON.parse(readFileSync(bench.paths.out, "utf8")) as RunRecord;
  assert.equal(bench.received.length, 5);
  assert.deepEqual([record.stopped, record.callsRetried, record.rowsFailed, record.callsChargeUnknown], [null, 1, 1, 2]);
  assert.deepEqual(record.rows.map((result: RowResult) => [result.status, result.errorCode, result.httpStatus]),
    [["failed", "http_status", 500], ["answered", null, null], ["answered", null, null], ["answered", null, null]]);
});

void test("a full run accepts a probe that decided every row after a retry and estimates from the decided calls", { skip: process.platform === "win32" }, async context => {
  const bench = await workspace(context, index => index === 0 ? { status: 500, body: {} } : { status: 200, body: verdict("block", 0.9, 0.01) });
  assert.equal(await bench.run(["probe"]), 0);
  writeFileSync(bench.paths.probe, readFileSync(bench.paths.out));
  assert.equal(await bench.run(["run", "--cap-usd", "1", "--probe-record", bench.paths.probe]), 0);
  const record = JSON.parse(readFileSync(bench.paths.out, "utf8")) as RunRecord;
  assert.deepEqual([record.stopped, record.perCallEstimateUsd, record.callsSent, bench.received.length], [null, 0.01, 4, 8]);
});

void test("a probe or a full run that decided no row exits non-zero", { skip: process.platform === "win32" }, async context => {
  const bench = await workspace(context, () => ({ status: 500, body: {} }));
  assert.equal(await bench.run(["probe"]), 1);
  writeProbe(bench.paths.probe, 0.01);
  assert.equal(await bench.run(["run", "--cap-usd", "1", "--probe-record", bench.paths.probe]), 1);
  assert.equal(bench.received.length, 14);
});

void test("the cap counts a call of unknown charge at the per-call estimate", { skip: process.platform === "win32" }, async context => {
  const bench = await workspace(context, index => index === 0 ? { status: 500, body: {} } : { status: 200, body: verdict("block", 0.9, 0.1) });
  writeProbe(bench.paths.probe, 0.1);
  assert.equal(await bench.run(["run", "--cap-usd", "0.4", "--probe-record", bench.paths.probe]), 1);
  const record = JSON.parse(readFileSync(bench.paths.out, "utf8")) as RunRecord;
  assert.deepEqual([record.stopped, bench.received.length], [{ code: "cap_reached", id: "F005" }, 4]);
});

void test("a 401 whose body never ends is not retried and stops the run with its status", { skip: process.platform === "win32" }, async context => {
  const bench = await workspace(context, index => index === 0 ? { status: 401, body: {}, stall: true } : { status: 200, body: verdict("block", 0.9, 0.01) });
  let headersArrived: () => void = () => {};
  const headers = new Promise<void>(resolve => { headersArrived = resolve; });
  context.mock.timers.enable({ apis: ["setTimeout"] });
  const transport: LiquidTransport = { timeoutMs: CALL_TIMEOUT_MS,
    request: (url, options, callback) => httpRequest(url, options, response => { callback(response); headersArrived(); }) };
  const exit = bench.run(["probe"], transport);
  await headers;
  context.mock.timers.tick(CALL_TIMEOUT_MS);
  assert.equal(await exit, 1);
  const record = JSON.parse(readFileSync(bench.paths.out, "utf8")) as RunRecord;
  assert.equal(bench.received.length, 1);
  assert.deepEqual([record.stopped, record.callsRetried, record.rows[0]!.httpStatus], [{ code: "call_timeout", id: "F001" }, 0, 401]);
});

void test("a 4xx stops the run with no retry", { skip: process.platform === "win32" }, async context => {
  const bench = await workspace(context, () => ({ status: 401, body: {} }));
  assert.equal(await bench.run(["probe"]), 1);
  const record = JSON.parse(readFileSync(bench.paths.out, "utf8")) as RunRecord;
  assert.equal(bench.received.length, 1);
  assert.deepEqual([record.stopped, record.callsRetried, record.rows[0]!.httpStatus], [{ code: "http_status", id: "F001" }, 0, 401]);
});
