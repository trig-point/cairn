#!/usr/bin/env node
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { readFileSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { promisify } from "node:util";
import type { ServerMessage } from "@cairn/contract";
import { parseInteraction, QuestionAnswerHandler, type AnswerWriteRequest, type DaemonAnswerPort } from "../src/answer/index.ts";
import type { DaemonAgentStatus } from "../src/feed/types.ts";
import { LeaseRegistry } from "../src/lease/index.ts";

const run = promisify(execFile);
const [paneId, name, sessionId, scratchDirectory, answerPath, evidenceDirectory, mode] = process.argv.slice(2);
assert.ok(paneId && name && sessionId && scratchDirectory && answerPath && evidenceDirectory, "Expected pane, name, session, scratch directory, answer file and evidence directory");
assert.equal(process.env.HERDR_ENV, "1");
assert.ok(name.startsWith("cai2737-"), "Use an owned CAI-2737 scratch agent");
const supplied = readFileSync(answerPath, "utf8");
assert.ok(supplied.endsWith("\n"), "The acceptance answer must end in a newline");
mkdirSync(evidenceDirectory, { recursive: true });
const started = performance.now();
const writes: unknown[] = [];
const reads: string[] = [];
let current: { paneId: string; sessionId: string; status: DaemonAgentStatus; agentKind: "claude"; inputState: "question" | undefined } | undefined;
const leases = new LeaseRegistry({ ttlMs: 240_000 });
const leaseKey = { nodeId: "mac-answer-smoke", sessionId };
const ownerId = "cai2737-smoke";
const claim = leases.claim(leaseKey, ownerId, "smoke-claim");
assert.ok(claim.type === "lease.granted");

async function herdr(args: string[]): Promise<string> {
  const result = await run("herdr", args, { timeout: 240_000, maxBuffer: 4 * 1024 * 1024, windowsHide: true });
  return result.stdout;
}

async function identity(): Promise<void> {
  const decoded = JSON.parse(await herdr(["agent", "get", paneId!])) as {
    result: { agent: { pane_id: string; name: string; agent_session: { value: string }; cwd: string; agent: string; agent_status: DaemonAgentStatus } };
  };
  const record = decoded.result.agent;
  assert.equal(record.pane_id, paneId);
  assert.equal(record.name, name);
  assert.equal(record.agent_session.value, sessionId);
  assert.equal(record.cwd, scratchDirectory);
  assert.equal(record.agent, "claude");
  current = { paneId: paneId!, sessionId: sessionId!, status: record.agent_status, agentKind: "claude", inputState: current?.inputState };
  writeFileSync(join(evidenceDirectory!, "agent.json"), JSON.stringify(record, null, 2) + "\n");
}

async function read(): Promise<string> {
  await identity();
  const screen = await herdr(["pane", "read", paneId!, "--source", "visible", "--format", "ansi", "--lines", "200"]);
  reads.push(screen);
  if (current !== undefined && parseInteraction(screen, "claude") !== undefined) current.inputState = "question";
  return screen;
}

async function write(request: AnswerWriteRequest, kind: "keys" | "text", value: string | readonly string[]) {
  await identity();
  const verdict = request.admission.admit();
  if (verdict.kind !== "ok") return { kind: "admission-refused" as const, verdict };
  const args = kind === "text" ? ["pane", "send-text", paneId!, value as string] : ["pane", "send-keys", paneId!, ...value as readonly string[]];
  const output = await herdr(args);
  writes.push([kind, value]);
  process.stdout.write(JSON.stringify({ kind, value, output }) + "\n");
  return { kind: "written" as const };
}

const port: DaemonAnswerPort = {
  readPane: async () => await read(),
  sendKeys: async (request, keys) => await write(request, "keys", keys),
  sendText: async (request, text) => await write(request, "text", text),
  submitPrompt: () => Promise.reject(new Error("The free-text answer must not use agent.prompt")),
};
try {
  let result: ServerMessage;
  if (mode === "verify-echo") {
    await identity();
    const saved = JSON.parse(readFileSync(join(evidenceDirectory, "delivery.json"), "utf8")) as { supplied: string; result: ServerMessage; writes: unknown[] };
    assert.equal(saved.supplied, supplied);
    result = saved.result;
    writes.push(...saved.writes);
  } else {
    let screen = await read();
    while (parseInteraction(screen, "claude") === undefined) {
      assert.ok(performance.now() - started < 240_000, "The scratch agent never opened its question");
      screen = await read();
    }
    writeFileSync(join(evidenceDirectory, "before.txt"), screen);
    const handler = new QuestionAnswerHandler({ reader: { current: () => current }, leases, port, confirmationTimeoutMs: 30_000 });
    const questionId = await handler.questionIdFor(leaseKey.nodeId, name);
    assert.ok(questionId);
    result = await handler.handleClientMessage({ type: "agent.question.answer", requestId: "cai2737-live", nodeId: leaseKey.nodeId, sessionId, epoch: claim.epoch, agentId: name, questionId, answer: supplied, freeText: true }, ownerId);
    writeFileSync(join(evidenceDirectory, "delivery.json"), JSON.stringify({ supplied, result, writes }, null, 2) + "\n");
  }
  assert.equal(result.type === "question.answer.accepted" ? result.outcome : result.type, "written");
  assert.deepEqual(writes, [["keys", ["Down", "Down"]], ["text", supplied], ["keys", ["Enter"]]]);
  let terminal = "";
  let echo: { terminalJson: string; unwrappedJson: string; echoed: unknown } | undefined;
  do {
    assert.ok(performance.now() - started < 240_000, "The scratch agent never echoed its answer");
    terminal = await herdr(["pane", "read", paneId, "--source", "recent-unwrapped", "--format", "text", "--lines", "200"]);
    const match = [...terminal.matchAll(/ANSWER_JSON=("(?:\\.|[^"\\])*")/gu)].at(-1);
    if (match !== undefined && terminal.slice(match.index + match[0].length).includes("ECHO_DONE")) {
      const terminalJson = match[1]!;
      const unwrappedJson = terminalJson.replace(/\r?\n {2}/gu, " ");
      echo = { terminalJson, unwrappedJson, echoed: JSON.parse(unwrappedJson) as unknown };
    }
  } while (echo?.echoed !== supplied);
  writeFileSync(join(evidenceDirectory, "after.txt"), terminal);
  const exact = echo.echoed === supplied;
  writeFileSync(join(evidenceDirectory, "echo.json"), JSON.stringify({ supplied, ...echo, exact }, null, 2) + "\n");
  process.stdout.write(JSON.stringify({ mode: mode ?? "deliver-and-echo", result, supplied, echoed: echo.echoed, exact }) + "\n");
  assert.ok(exact, "Claude's echo differs from the supplied answer");
} finally {
  if (mode !== "verify-echo") writeFileSync(join(evidenceDirectory, "reads.json"), JSON.stringify(reads, null, 2) + "\n");
  if (claim.type === "lease.granted") leases.release(leaseKey, ownerId, claim.epoch, "smoke-release");
}
