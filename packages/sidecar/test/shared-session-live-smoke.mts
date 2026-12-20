#!/usr/bin/env node
// Live crossing for CAI-2431: the real herdr feed and real pane writes, two panes on one Claude session.
// Exits 1 unless every write reaches its own pane, the twin never shows it, and a session-only write is refused.
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { homedir } from "node:os";
import { promisify } from "node:util";
import type { ServerMessage } from "@cairn/contract";
import { HerdrSocketFeedSource } from "@cairn/herdr-client";
import { FeedConsumer } from "../src/feed/index.ts";
import { SessionInputHandler, type DaemonInputPort, type InputAdmissionValidator, type PaneObserver } from "../src/input/index.ts";
import { LeaseRegistry } from "../src/lease/index.ts";

const run = promisify(execFile);
const NODE_ID = "mac";
const OWNER_ID = "smoke-operator";
const [sessionId, ...terminalIds] = process.argv.slice(2);
if (sessionId === undefined || terminalIds.length !== 2) {
  throw new Error("usage: shared-session-live-smoke.mts <session-id> <terminal-a> <terminal-b>");
}

async function herdr(argumentsList: readonly string[]): Promise<string> {
  return (await run("herdr", [...argumentsList], { windowsHide: true })).stdout;
}

async function screenOf(paneId: string): Promise<string> {
  return await herdr(["pane", "read", paneId, "--lines", "40"]);
}

function admitted(admission: InputAdmissionValidator): void {
  const verdict = admission.admit();
  if (verdict.kind !== "ok") {
    throw Object.assign(new Error(`admission refused: ${verdict.kind}`), { admissionVerdict: verdict });
  }
}

const herdrPanes: DaemonInputPort & PaneObserver = {
  async sendText(_nodeId, paneId, text, admission) {
    admitted(admission);
    await herdr(["pane", "send-text", paneId, text]);
  },
  async sendKeys(_nodeId, paneId, keys, admission) {
    admitted(admission);
    await herdr(["pane", "send-keys", paneId, ...keys]);
  },
  async submitPrompt(_nodeId, paneId, prompt, admission) {
    admitted(admission);
    await herdr(["pane", "send-text", paneId, prompt]);
    await herdr(["pane", "send-keys", paneId, "enter"]);
  },
  async readRecent(_nodeId, paneId, lines) {
    return await herdr(["pane", "read", paneId, "--lines", String(lines)]);
  },
};

const consumer = new FeedConsumer([new HerdrSocketFeedSource({
  nodeId: NODE_ID,
  stateFeedUrl: `unix://${homedir()}/.config/herdr/herdr.sock`,
  heartbeatIntervalMs: 5_000,
  agentListTimeoutMs: 10_000,
  maxReconnectAttempts: 3,
})], { heartbeatSilenceMs: 60_000 });

const occurrences = await new Promise<Map<string, { occurrenceId: string; paneId: string }>>((resolve) => {
  const found = new Map<string, { occurrenceId: string; paneId: string }>();
  const stop = consumer.subscribe(({ message }) => {
    if (message.type === "agent.state" && terminalIds.includes(message.agentId) && message.sessionId === sessionId) {
      found.set(message.agentId, { occurrenceId: message.occurrenceId, paneId: message.paneId });
      if (found.size === terminalIds.length) {
        stop();
        resolve(found);
      }
    }
  });
});

const leases = new LeaseRegistry({ ttlMs: 120_000 });
const grant = leases.claim({ nodeId: NODE_ID, sessionId }, OWNER_ID, "smoke-claim");
if (grant.type !== "lease.granted") {
  throw new Error(`lease refused: ${JSON.stringify(grant)}`);
}
const handler = new SessionInputHandler({
  leases,
  locator: consumer,
  occurrenceLocator: consumer,
  port: herdrPanes,
  observer: herdrPanes,
  deliveryTimeoutMs: 30_000,
  pollIntervalMs: 250,
  observationLines: 40,
});

const misses: string[] = [];
function expect(passed: boolean, claim: string): void {
  console.log(`${passed ? "PASS" : "MISS"} ${claim}`);
  if (!passed) {
    misses.push(claim);
  }
}

function summary(reply: ServerMessage): string {
  return reply.type === "error" ? `error ${reply.code}: ${reply.message}` : reply.type;
}

const targets = [...occurrences.values()];
for (const [index, target] of targets.entries()) {
  const twin = targets[1 - index];
  if (twin === undefined) {
    throw new Error("two occurrences are required");
  }
  const base = { nodeId: NODE_ID, sessionId, epoch: grant.epoch };

  const sessionOnly = await handler.deliverKeys({ type: "session.keys", requestId: `base-${target.paneId}`, ...base, data: "\u0015" }, OWNER_ID, "operator");
  expect(
    sessionOnly.type === "error" && sessionOnly.message.includes("has no pane locator"),
    `${target.paneId}: a session-only write is refused (${summary(sessionOnly)})`,
  );

  const marker = `cai2431-${randomUUID().slice(0, 8)}`;
  const input = await handler.handleClientMessage({ type: "session.input", requestId: `input-${target.paneId}`, ...base, occurrenceId: target.occurrenceId, data: marker }, OWNER_ID, undefined, undefined, undefined, "operator");
  expect(input.type === "input.accepted", `${target.paneId}: typed input is accepted (${summary(input)})`);
  expect((await screenOf(target.paneId)).includes(marker), `${target.paneId}: the marker shows in its own pane`);
  expect(!(await screenOf(twin.paneId)).includes(marker), `${twin.paneId}: the twin never shows ${target.paneId}'s marker`);

  const cleared = await handler.deliverKeys({ type: "session.keys", requestId: `clear-${target.paneId}`, ...base, occurrenceId: target.occurrenceId, data: "\u0015" }, OWNER_ID, "operator");
  expect(cleared.type === "keys.accepted", `${target.paneId}: ctrl-u is accepted (${summary(cleared)})`);
  expect(!(await screenOf(target.paneId)).includes(marker), `${target.paneId}: ctrl-u cleared the marker from its own input`);

  const answer = `pane-${marker}`;
  const prompt = await handler.handleClientMessage({ type: "session.prompt", requestId: `prompt-${target.paneId}`, ...base, occurrenceId: target.occurrenceId, prompt: `Reply with only the text ${answer}` }, OWNER_ID, undefined, undefined, undefined, "operator");
  expect(prompt.type === "prompt.accepted", `${target.paneId}: the prompt is accepted (${summary(prompt)})`);
  await run("herdr", ["agent", "wait", target.paneId, "--until", "idle", "--until", "done", "--timeout", "90000"], { windowsHide: true }).catch(() => undefined);
  const answerLine = `⏺ ${answer}`;
  expect((await screenOf(target.paneId)).includes(answerLine), `${target.paneId}: its own Claude answered ${answer}`);
  expect(!(await screenOf(twin.paneId)).includes(answer), `${twin.paneId}: the twin never shows ${target.paneId}'s prompt or answer`);
}

consumer.close();
console.log(misses.length === 0 ? "SMOKE PASS" : `SMOKE FAIL: ${String(misses.length)} miss(es)`);
process.exit(misses.length === 0 ? 0 : 1);
